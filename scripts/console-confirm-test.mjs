#!/usr/bin/env node
// Drives both confirmation channels end to end with temporary server instances.
//   console: stdin is piped and MCP_CONFIRM_CHANNEL=console, so the test types the
//            answers the way a person would
//   web:     MCP_CONFIRM_CHANNEL=web, approval goes through the confirmation page
//   node scripts/console-confirm-test.mjs
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";

const envFile = resolve(process.cwd(), ".env");
if (existsSync(envFile)) process.loadEnvFile(envFile);

const token = process.env.MCP_AUTH_TOKEN;
if (!token) {
  console.error("MCP_AUTH_TOKEN is not set (environment or .env).");
  process.exit(2);
}

const MARKER = "输入 yes 并回车批准执行";
const workDir = mkdtempSync(join(tmpdir(), "mcp-confirm-"));
const sleep = (ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms));

let failures = 0;

function check(name, ok, detail = "") {
  if (ok) {
    console.log(`PASS  ${name}`);
  } else {
    failures += 1;
    console.log(`FAIL  ${name}${detail ? ` -- ${detail}` : ""}`);
  }
}

async function startInstance(extraEnv) {
  const port = 18000 + Math.floor(Math.random() * 2000);
  const child = spawn(process.execPath, ["dist/server.js"], {
    cwd: process.cwd(),
    env: { ...process.env, MCP_PORT: String(port), MCP_LOG_FILE: "", MCP_OAUTH_PERSIST: "0", ...extraEnv },
    stdio: ["pipe", "pipe", "pipe"],
  });

  const decoder = new StringDecoder("utf8");
  const state = { stdout: "", stderr: "", cursor: 0 };
  child.stdout.on("data", (chunk) => {
    state.stdout += decoder.write(chunk);
  });
  child.stderr.on("data", (chunk) => {
    state.stderr += chunk.toString("utf8");
  });

  const base = `http://127.0.0.1:${port}`;
  let healthy = false;
  for (let attempt = 0; attempt < 60 && !healthy; attempt += 1) {
    try {
      const response = await fetch(`${base}/healthz`);
      healthy = response.ok;
    } catch {
      healthy = false;
    }
    if (!healthy) await sleep(100);
  }
  if (!healthy) throw new Error(`server did not start on port ${port}:\n${state.stderr}`);
  return { child, state, base };
}

/** Waits for the next prompt marker after the cursor, then moves the cursor past it. */
function waitForPrompt(state, timeoutMs = 15_000) {
  return new Promise((resolveWait) => {
    const started = Date.now();
    const timer = setInterval(() => {
      const index = state.stdout.indexOf(MARKER, state.cursor);
      if (index >= 0) {
        state.cursor = index + MARKER.length;
        clearInterval(timer);
        resolveWait(true);
      } else if (Date.now() - started > timeoutMs) {
        clearInterval(timer);
        resolveWait(false);
      }
    }, 50);
  });
}

function createClient(base) {
  let nextId = 1;
  let sessionId;
  let protocolVersion;

  const rpc = async (body) => {
    const headers = {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${token}`,
    };
    if (sessionId) headers["mcp-session-id"] = sessionId;
    if (protocolVersion) headers["mcp-protocol-version"] = protocolVersion;
    const response = await fetch(`${base}/mcp`, { method: "POST", headers, body: JSON.stringify(body) });
    const text = await response.text();
    return { status: response.status, headers: response.headers, json: text === "" ? null : JSON.parse(text) };
  };

  const init = async () => {
    const response = await rpc({
      jsonrpc: "2.0",
      id: nextId++,
      method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "confirm-test", version: "1.0.0" } },
    });
    sessionId = response.headers.get("mcp-session-id") ?? undefined;
    protocolVersion = response.json?.result?.protocolVersion;
    await rpc({ jsonrpc: "2.0", method: "notifications/initialized" });
  };

  const call = (command, extra = {}) => {
    const args = { ...extra };
    if (command !== undefined) args.command = command;
    return rpc({ jsonrpc: "2.0", id: nextId++, method: "tools/call", params: { name: "run_powershell", arguments: args } });
  };

  const text = (response) => response.json?.result?.content?.[0]?.text ?? "";
  return { init, call, text };
}

const file = (name) => join(workDir, name);
const removeCommand = (name) => `Remove-Item -LiteralPath '${file(name)}' -Force`;

async function runConsoleCases() {
  const { child, state, base } = await startInstance({ MCP_CONFIRM_CHANNEL: "console", MCP_CONFIRM_TIMEOUT_MS: "8000" });
  const api = createClient(base);
  try {
    await api.init();
    const health = await (await fetch(`${base}/healthz`)).json();
    check("healthz reports the console channel", health.confirm_channel === "console", JSON.stringify(health));

    const create = async (name) => api.text(await api.call(`New-Item -ItemType File -Path '${file(name)}' | Out-Null; Test-Path '${file(name)}'`)).includes("True");
    const exists = async (name) => api.text(await api.call(`Test-Path '${file(name)}'`)).includes("True");

    // 1. yes approves
    await create("a.txt");
    const pending1 = api.call(removeCommand("a.txt"));
    check("destructive command prints a prompt", await waitForPrompt(state));
    check("prompt shows the full command", state.stdout.includes(removeCommand("a.txt")));
    child.stdin.write("yes\n");
    const result1 = await pending1;
    check("yes approves and runs the command", api.text(result1).includes("exit_code: 0"), api.text(result1).slice(0, 200));
    check("approved command deleted the file", !(await exists("a.txt")));

    // 2. anything else denies
    await create("b.txt");
    const pending2 = api.call(removeCommand("b.txt"));
    await waitForPrompt(state);
    child.stdin.write("no\n");
    const result2 = await pending2;
    check("no denies the command", api.text(result2).includes("status: confirmation_denied") && api.text(result2).includes("命令没有执行"), api.text(result2).slice(0, 200));
    check("denied command left the file alone", await exists("b.txt"));

    // 3. case and spacing do not matter
    await create("c.txt");
    const pending3 = api.call(removeCommand("c.txt"));
    await waitForPrompt(state);
    child.stdin.write("  YeS  \n");
    const result3 = await pending3;
    check("' YeS ' is accepted", api.text(result3).includes("exit_code: 0") && !(await exists("c.txt")));

    // 4. no answer times out; a late yes must not approve the next prompt
    await create("d.txt");
    const pending4 = api.call(removeCommand("d.txt"));
    await waitForPrompt(state);
    const result4 = await pending4;
    check("no answer times out and denies", api.text(result4).includes("status: confirmation_denied"), api.text(result4).slice(0, 200));
    check("timed-out command left the file alone", await exists("d.txt"));

    child.stdin.write("yes\n");
    await sleep(500);
    check("late input is discarded", state.stderr.includes("console input ignored"));

    await create("e.txt");
    const pending5 = api.call(removeCommand("e.txt"));
    await waitForPrompt(state);
    child.stdin.write("no\n");
    const result5 = await pending5;
    check("a late yes does not approve the next prompt", api.text(result5).includes("status: confirmation_denied") && (await exists("e.txt")));

    // 5. queued prompts are answered one by one
    await create("f.txt");
    await create("g.txt");
    const pending6 = api.call(removeCommand("f.txt"));
    const pending7 = api.call(removeCommand("g.txt"));
    await waitForPrompt(state);
    child.stdin.write("yes\n");
    await waitForPrompt(state);
    child.stdin.write("yes\n");
    const [result6, result7] = await Promise.all([pending6, pending7]);
    check("two queued prompts both run when approved", api.text(result6).includes("exit_code: 0") && api.text(result7).includes("exit_code: 0"));

    // 6. a non-destructive command never prompts
    const before = state.cursor;
    const result8 = await api.call("Write-Output 'hi'");
    await sleep(300);
    check("non-destructive command runs without a prompt", api.text(result8).includes("exit_code: 0") && !state.stdout.slice(before).includes(MARKER));

    // 7. approvals are audited
    check("console approvals are logged", state.stderr.includes("confirm approved on console"));
  } finally {
    child.stdin.end();
    child.kill();
  }
}

async function runWebCases() {
  const { child, base } = await startInstance({ MCP_CONFIRM_CHANNEL: "web" });
  const api = createClient(base);
  try {
    await api.init();
    const health = await (await fetch(`${base}/healthz`)).json();
    check("forced web channel is reported", health.confirm_channel === "web", JSON.stringify(health));

    const create = async (name) => api.text(await api.call(`New-Item -ItemType File -Path '${file(name)}' | Out-Null; Test-Path '${file(name)}'`)).includes("True");
    const exists = async (name) => api.text(await api.call(`Test-Path '${file(name)}'`)).includes("True");

    await create("w.txt");
    const held = await api.call(removeCommand("w.txt"));
    const id = /确认编号：(\S+)/.exec(api.text(held))?.[1];
    check("web channel returns a confirmation link", api.text(held).includes("status: confirmation_required") && id !== undefined, api.text(held).slice(0, 200));
    check("web channel did not run the command", await exists("w.txt"));

    const unapproved = await api.call(undefined, { confirmation_id: id ?? "missing" });
    check("unapproved confirmation_id is rejected", api.text(unapproved).includes("confirmation_id 无效"));

    const post = (password) =>
      fetch(`${base}/confirm/${id}`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ password }).toString(),
        redirect: "manual",
      });
    const wrong = await post(`${token}x`);
    check("approval with a wrong password -> 401", wrong.status === 401, `got ${wrong.status}`);
    const approved = await post(token);
    check("approval with the master token -> 200", approved.status === 200, `got ${approved.status}`);

    const executed = await api.call(undefined, { confirmation_id: id });
    check("approved command runs", api.text(executed).includes("exit_code: 0") && !(await exists("w.txt")), api.text(executed).slice(0, 200));
    const again = await api.call(undefined, { confirmation_id: id });
    check("confirmation_id is single use", api.text(again).includes("confirmation_id 无效"));
  } finally {
    child.stdin.end();
    child.kill();
  }
}

try {
  await runConsoleCases();
  await runWebCases();
} catch (error) {
  failures += 1;
  console.log(`FAIL  test run crashed -- ${error instanceof Error ? error.message : String(error)}`);
} finally {
  rmSync(workDir, { recursive: true, force: true });
}

console.log(failures === 0 ? "\nAll confirmation checks passed." : `\n${failures} check(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
