#!/usr/bin/env node
// End-to-end check against a running server: auth rejection, MCP handshake, tool
// invocation, output guards, timeout handling, the destructive-command confirmation
// flow and session teardown.
//   node scripts/smoke-test.mjs
//   SMOKE_BASE_URL=https://host.tailnet.ts.net:10000 node scripts/smoke-test.mjs
//   SMOKE_TEST_RATE_LIMIT=1 node scripts/smoke-test.mjs   # also exercises the 429 path
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const envFile = resolve(process.cwd(), ".env");
if (existsSync(envFile)) process.loadEnvFile(envFile);

const token = process.env.MCP_AUTH_TOKEN;
if (!token) {
  console.error("MCP_AUTH_TOKEN is not set (environment or .env).");
  process.exit(2);
}

const base = (process.env.SMOKE_BASE_URL ?? `http://127.0.0.1:${process.env.MCP_PORT ?? 8080}`).replace(/\/+$/, "");
const mcpUrl = `${base}/mcp`;

let failures = 0;

function check(name, ok, detail = "") {
  if (ok) {
    console.log(`PASS  ${name}`);
  } else {
    failures += 1;
    console.log(`FAIL  ${name}${detail ? ` -- ${detail}` : ""}`);
  }
}

/** Handles both JSON responses and the SSE framing used when MCP_SSE_RESPONSES=1. */
function parseBody(text) {
  const trimmed = text.trim();
  if (trimmed.startsWith("{")) return JSON.parse(trimmed);
  const messages = trimmed
    .split(/\r?\n/)
    .filter((line) => line.startsWith("data:"))
    .map((line) => JSON.parse(line.slice(5).trim()));
  return messages.length > 0 ? messages[messages.length - 1] : null;
}

let nextId = 1;

async function post(body, { auth = token, sessionId, protocolVersion } = {}) {
  const headers = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
  };
  if (auth) headers.authorization = `Bearer ${auth}`;
  if (sessionId) headers["mcp-session-id"] = sessionId;
  if (protocolVersion) headers["mcp-protocol-version"] = protocolVersion;

  const response = await fetch(mcpUrl, { method: "POST", headers, body: JSON.stringify(body) });
  const text = await response.text();
  let json = null;
  try {
    json = text === "" ? null : parseBody(text);
  } catch {
    json = null;
  }
  return { status: response.status, headers: response.headers, text, json };
}

function request(method, params) {
  return { jsonrpc: "2.0", id: nextId++, method, ...(params ? { params } : {}) };
}

const toolText = (response) => response.json?.result?.content?.[0]?.text ?? "";

// 1. health endpoint is reachable without a token
const health = await fetch(`${base}/healthz`);
check("GET /healthz without token -> 200", health.status === 200, `got ${health.status}`);

// 2. auth rejections
const initialize = request("initialize", {
  protocolVersion: "2025-06-18",
  capabilities: {},
  clientInfo: { name: "smoke-test", version: "1.0.0" },
});
const noAuth = await post(initialize, { auth: null });
check("POST /mcp without token -> 401", noAuth.status === 401, `got ${noAuth.status}`);

const badToken = await post(initialize, { auth: `${token.slice(0, -1)}x` });
check("POST /mcp with wrong token -> 401", badToken.status === 401, `got ${badToken.status}`);

if (process.env.SMOKE_TEST_RATE_LIMIT === "1") {
  let last = badToken;
  for (let i = 0; i < 30 && last.status !== 429; i += 1) {
    last = await post(request("tools/list"), { auth: `wrong-${i}` });
  }
  check("repeated wrong tokens -> 429", last.status === 429, `got ${last.status}`);
  if (last.status === 429) {
    console.log("      rate limit is now active for this client address; wait for the window to pass");
    process.exit(failures === 0 ? 0 : 1);
  }
}

// 3. unknown path
const wrongPath = await fetch(`${base}/nope`, { headers: { authorization: `Bearer ${token}` } });
check("GET /nope -> 404", wrongPath.status === 404, `got ${wrongPath.status}`);

// 4. handshake
const init = await post(initialize);
const sessionId = init.headers.get("mcp-session-id") ?? undefined;
const protocolVersion = init.json?.result?.protocolVersion;
const stateless = sessionId === undefined;
check("initialize -> 200", init.status === 200 && init.json?.result !== undefined, `got ${init.status} ${init.text.slice(0, 120)}`);
if (stateless) {
  console.log("SKIP  initialize returns a session id (server runs in stateless mode)");
} else {
  check("initialize returns a session id", typeof sessionId === "string" && sessionId.length > 0);
}
check(
  "initialize returns server instructions",
  typeof init.json?.result?.instructions === "string" && init.json.result.instructions.length > 0,
);

const ready = await post({ jsonrpc: "2.0", method: "notifications/initialized" }, { sessionId, protocolVersion });
check("notifications/initialized -> 202", ready.status === 202, `got ${ready.status}`);

// 5. tool listing
const list = await post(request("tools/list"), { sessionId, protocolVersion });
const tool = list.json?.result?.tools?.find((item) => item.name === "run_powershell");
check("tools/list exposes run_powershell", tool !== undefined, list.text.slice(0, 160));
check("run_powershell accepts command and confirmation_id", tool?.inputSchema?.properties?.command !== undefined && tool?.inputSchema?.properties?.confirmation_id !== undefined);
check(
  "tool description states environment, working directory and output limit",
  typeof tool?.description === "string" &&
    tool.description.includes("Windows") &&
    tool.description.includes("工作目录") &&
    tool.description.includes("截断"),
  (tool?.description ?? "").slice(0, 160),
);

const call = (command, extra = {}) => {
  const args = { ...extra };
  if (command !== undefined) args.command = command;
  return post(request("tools/call", { name: "run_powershell", arguments: args }), { sessionId, protocolVersion });
};

// 6. successful call
const version = await call("$PSVersionTable.PSVersion.ToString()");
check("pwsh version call exits 0", version.json?.result?.isError === false && toolText(version).includes("exit_code: 0"), toolText(version).slice(0, 200));
check("pwsh version call returns a version string", /\d+\.\d+\.\d+/.test(toolText(version)), toolText(version).slice(0, 200));

// 7. non-ASCII output survives the -EncodedCommand path
const unicode = await call("Write-Output '中文测试'");
check("non-ASCII output round-trips", toolText(unicode).includes("中文测试"), toolText(unicode).slice(0, 200));

// 8. native command output is decoded without corruption
const native = await call('Write-Output "CP=$([Console]::OutputEncoding.CodePage)"; ipconfig');
const nativeText = toolText(native);
const codePage = Number(/CP=(\d+)/.exec(nativeText)?.[1] ?? 0);
check("native command output has no replacement characters", !nativeText.includes("\uFFFD"), nativeText.slice(0, 200));
if (codePage === 936 || codePage === 65001) {
  check("native command output keeps its localized text", nativeText.includes("配置"), nativeText.slice(0, 300));
}

// 9. non-zero exit code is surfaced as a tool error
const failing = await call("Write-Output 'out'; exit 3");
check("exit 3 -> isError and exit_code 3", failing.json?.result?.isError === true && toolText(failing).includes("exit_code: 3"), toolText(failing).slice(0, 200));

// 10. stderr is captured
const stderrCall = await call("Write-Error 'boom'");
check("stderr is captured", toolText(stderrCall).includes("--- stderr ---") && toolText(stderrCall).includes("boom"), toolText(stderrCall).slice(0, 200));

// 11. oversized output is truncated
const big = await call("1..3000 | ForEach-Object { 'x' * 20 }");
check("oversized output is truncated", toolText(big).includes("output_truncated: true"), toolText(big).slice(0, 200));

// 12. timeout kills the process tree
const started = Date.now();
const timedOut = await call("Start-Sleep -Seconds 30", { timeout_ms: 1500 });
const elapsed = Date.now() - started;
check("timeout is enforced", timedOut.json?.result?.isError === true && toolText(timedOut).includes("timed_out: true"), toolText(timedOut).slice(0, 200));
check("timeout returns promptly", elapsed < 15_000, `took ${elapsed} ms`);

// 13. working directory guard
const badCwd = await call("Get-Location", { cwd: "Z:\\definitely-not-here" });
check("invalid cwd -> tool error", badCwd.json?.result?.isError === true && toolText(badCwd).includes("Failed to run PowerShell"), toolText(badCwd).slice(0, 200));

const outside = await call("Get-Location", { cwd: "C:\\Windows" });
check(
  "cwd outside the locked directory is rejected",
  outside.json?.result?.isError === true && toolText(outside).includes("outside the locked working directory"),
  toolText(outside).slice(0, 200),
);

// 14. destructive command waits for a human approval (web channel only; the console
// channel is covered by console-confirm-test.mjs)
const healthInfo = await fetch(`${base}/healthz`).then((response) => response.json()).catch(() => null);
if (healthInfo?.confirm_channel !== "web") {
  console.log("SKIP  destructive-command web flow (server uses the console channel)");
} else {
const probeFile = join(tmpdir(), `mcp-smoke-${randomBytes(6).toString("hex")}.txt`);
const created = await call(`New-Item -ItemType File -Path '${probeFile}' | Out-Null; Test-Path '${probeFile}'`);
check("probe file is created", toolText(created).includes("True"), toolText(created).slice(0, 200));

const destructive = await call(`Remove-Item -LiteralPath '${probeFile}' -Force`);
const pendingId = /确认编号：(\S+)/.exec(toolText(destructive))?.[1];
check(
  "destructive command is held for confirmation",
  destructive.json?.result?.isError === false &&
    toolText(destructive).includes("status: confirmation_required") &&
    pendingId !== undefined,
  toolText(destructive).slice(0, 240),
);
check("held command did not run", toolText(await call(`Test-Path '${probeFile}'`)).includes("True"));

const unapproved = await call(undefined, { confirmation_id: pendingId ?? "missing" });
check(
  "unapproved confirmation_id is rejected",
  unapproved.json?.result?.isError === true && toolText(unapproved).includes("confirmation_id 无效"),
  toolText(unapproved).slice(0, 200),
);

const confirmUrl = `${base}/confirm/${pendingId}`;
const page = await fetch(confirmUrl);
const pageHtml = await page.text();
check("confirmation page -> 200", page.status === 200, `got ${page.status}`);
check(
  "confirmation page shows the command and posts to the right place",
  pageHtml.includes("<pre>") &&
    pageHtml.includes("Remove-Item -LiteralPath") &&
    pageHtml.includes(`action="/confirm/${pendingId}"`) &&
    pageHtml.includes('name="password"'),
  pageHtml.slice(0, 200),
);

const form = (password) => ({
  method: "POST",
  headers: { "content-type": "application/x-www-form-urlencoded" },
  body: new URLSearchParams({ password }).toString(),
  redirect: "manual",
});
const wrongApproval = await fetch(confirmUrl, form(`${token}x`));
check("approval with a wrong password -> 401", wrongApproval.status === 401, `got ${wrongApproval.status}`);

const approved = await fetch(confirmUrl, form(token));
check("approval with the master token -> 200", approved.status === 200, `got ${approved.status}`);

const executed = await call(undefined, { confirmation_id: pendingId });
check("approved command runs", toolText(executed).includes("exit_code: 0"), toolText(executed).slice(0, 200));
check("probe file is gone", toolText(await call(`Test-Path '${probeFile}'`)).includes("False"));

const again = await call(undefined, { confirmation_id: pendingId });
check(
  "confirmation_id is single use",
  again.json?.result?.isError === true && toolText(again).includes("confirmation_id 无效"),
  toolText(again).slice(0, 200),
);
}

// 15. session teardown
if (sessionId) {
  const del = await fetch(mcpUrl, { method: "DELETE", headers: { authorization: `Bearer ${token}`, "mcp-session-id": sessionId } });
  check("DELETE /mcp -> 2xx", del.status >= 200 && del.status < 300, `got ${del.status}`);

  const afterDelete = await post(request("tools/list"), { sessionId, protocolVersion });
  check("closed session -> 404", afterDelete.status === 404, `got ${afterDelete.status}`);
}

// 16. non-initialize request without a session id
const noSession = await post(request("tools/list"));
if (stateless) {
  check("stateless server answers tools/list without a session id", noSession.status === 200, `got ${noSession.status}`);
} else {
  check("tools/list without session -> 400", noSession.status === 400, `got ${noSession.status}`);
}

console.log(failures === 0 ? "\nAll checks passed." : `\n${failures} check(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
