#!/usr/bin/env node
// Protocol-level checks for the file, git, background-process, workspace, image
// and subagent tools. A temporary server instance runs with its workspace
// pointed at a fixture directory inside this project, so nothing outside the
// project is read or written. No check starts a real delegation.
//   node scripts/harness-test.mjs
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, rmdirSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { pathToFileURL } from "node:url";

const envFile = resolve(process.cwd(), ".env");
if (existsSync(envFile)) process.loadEnvFile(envFile);

const token = process.env.MCP_AUTH_TOKEN;
if (!token) {
  console.error("MCP_AUTH_TOKEN is not set (environment or .env).");
  process.exit(2);
}

const MARKER = "输入 yes 并回车批准执行";
const fixture = resolve(process.cwd(), ".harness-fixture");
const outsideTarget = resolve(process.cwd(), "src");
const serverEntry = resolve(process.cwd(), "dist", "server.js");
const sleep = (ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
const toPosix = (value) => value.replace(/\\/g, "/");

let failures = 0;
let checks = 0;

function check(name, ok, detail = "") {
  checks += 1;
  if (ok) {
    console.log("PASS  " + name);
  } else {
    failures += 1;
    console.log("FAIL  " + name + (detail ? " -- " + detail : ""));
  }
}

function section(title) {
  console.log("\n== " + title + " ==");
}

async function runSection(name, fn) {
  try {
    await fn();
  } catch (error) {
    failures += 1;
    console.log("FAIL  " + name + " crashed -- " + (error instanceof Error ? error.message : String(error)));
  }
}

// ------------------------------------------------------------------ fixture

function writeFixtureFile(relative, content) {
  const full = join(fixture, relative);
  mkdirSync(join(full, ".."), { recursive: true });
  writeFileSync(full, content);
  return full;
}

const A_TS = [
  "export const a = 1;",
  "export const b = 2;",
  "export const c = 3;",
  "export const d = 4;",
  "export const e = 5;",
].join("\n") + "\n";

function buildFixture() {
  rmSync(fixture, { recursive: true, force: true });
  mkdirSync(join(fixture, ".git"), { recursive: true });

  writeFixtureFile("src/a.ts", A_TS);
  writeFixtureFile("src/b.ts", ["// needle one", "const x = 1;", "const y = 2;", "// needle two", "const z = 3;"].join("\n") + "\n");
  writeFixtureFile("src/notes.md", "# notes\nneedle in markdown\n");
  writeFixtureFile("src/.hidden.ts", "// hidden-marker\n");
  writeFixtureFile("ignored.log", "ignored-marker\n");
  writeFixtureFile(".gitignore", "ignored.log\n");
  writeFixtureFile("lit.txt", "a.b\naxb\n");
  writeFixtureFile("dup.txt", "alpha\nbeta\nalpha\nbeta\n");
  writeFixtureFile("crlf.txt", "one\r\ntwo\r\nthree\r\n");
  writeFixtureFile("bom.txt", Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("bom line\nsecond\n", "utf8")]));
  writeFixtureFile("utf16.txt", Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("中文一\n中文二\n", "utf16le")]));
  writeFixtureFile("gbk.txt", Buffer.from([0xd6, 0xd0, 0xce, 0xc4, 0x0a]));
  writeFixtureFile("binary.bin", Buffer.from([0x00, 0x01, 0x02, 0x00, 0xff]));
  writeFixtureFile("deep/level2/level3/deep.txt", "deep needle\n");
  writeFixtureFile("node_modules/pkg/index.js", "module.exports = 1;\n");
  writeFixtureFile("big.txt", Array.from({ length: 600 }, (_, index) => "line " + (index + 1)).join("\n") + "\n");
  writeFixtureFile("delete-me.txt", "to be deleted\n");
  writeFixtureFile("move-me.txt", "move one\nmove two\n");
  writeFixtureFile("web-delete.txt", "web one\n");
  writeFixtureFile("web-delete2.txt", "web two\n");
  writeFixtureFile("conv-delete.txt", "conversation delete\n");
  writeFixtureFile("utf32.txt", Buffer.from([0xff, 0xfe, 0x00, 0x00, 0x78, 0x00, 0x00, 0x00, 0x0a, 0x00, 0x00, 0x00]));
  writeFixtureFile("repo/track.txt", "tracked one\n");
  writeFixtureFile("repo/second.txt", "second file\n");
  writeFixtureFile("repo/untracked.txt", "untracked file\n");

  const gitReady = initGitRepo();
  const imageReady = createImageFixture();

  try {
    symlinkSync(outsideTarget, join(fixture, "outside-link"), "junction");
    symlinkSync(join(fixture, "deep"), join(fixture, "inside-link"), "junction");
    return { junctionReady: true, gitReady, imageReady };
  } catch (error) {
    console.log("SKIP  junction fixture -- " + error.message);
    return { junctionReady: false, gitReady, imageReady };
  }
}

/** One flat-colour PNG, made with the same System.Drawing the tool uses. */
function createPng(relative, width, height) {
  const full = join(fixture, relative);
  mkdirSync(join(full, ".."), { recursive: true });
  const target = full.replace(/'/g, "''");
  const script =
    "Add-Type -AssemblyName System.Drawing; " +
    "$bmp = New-Object System.Drawing.Bitmap(" + width + ", " + height + "); " +
    "$g = [System.Drawing.Graphics]::FromImage($bmp); " +
    "$g.Clear([System.Drawing.Color]::FromArgb(255, 30, 90, 200)); " +
    "$g.Dispose(); " +
    "$bmp.Save('" + target + "', [System.Drawing.Imaging.ImageFormat]::Png); " +
    "$bmp.Dispose()";
  execFileSync(
    "powershell.exe",
    ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script],
    { cwd: fixture, stdio: "ignore" },
  );
}

/** Images for read_image: two real PNG files and one file that is only too big. */
function createImageFixture() {
  mkdirSync(join(fixture, "img"), { recursive: true });
  writeFileSync(join(fixture, "img", "huge.png"), Buffer.alloc(21 * 1024 * 1024));
  try {
    createPng("img/small.png", 200, 100);
    createPng("img/wide.png", 800, 400);
    return true;
  } catch (error) {
    console.log("SKIP  image fixture -- " + (error instanceof Error ? error.message : String(error)));
    return false;
  }
}


/** A real repository inside the fixture, so git_inspect has something to read. */
function initGitRepo() {
  const repo = join(fixture, "repo");
  const git = (args) => execFileSync("git", args, { cwd: repo, stdio: "ignore" });
  try {
    git(["init", "-b", "main"]);
    git(["config", "user.name", "harness-test"]);
    git(["config", "user.email", "harness@example.invalid"]);
    git(["config", "core.autocrlf", "false"]);
    git(["config", "commit.gpgsign", "false"]);
    git(["add", "track.txt"]);
    git(["commit", "-m", "initial commit"]);
    git(["add", "second.txt"]);
    git(["commit", "-m", "second commit"]);
    return true;
  } catch (error) {
    console.log("SKIP  git fixture -- " + (error instanceof Error ? error.message : String(error)));
    return false;
  }
}

function removeFixture() {
  for (const name of ["outside-link", "inside-link"]) {
    try {
      rmdirSync(join(fixture, name));
    } catch {
      /* no junction to remove */
    }
  }
  rmSync(fixture, { recursive: true, force: true });
}

// ------------------------------------------------------------------ server and client

async function startInstance(extraEnv) {
  const port = 18000 + Math.floor(Math.random() * 2000);
  const child = spawn(process.execPath, [serverEntry], {
    cwd: fixture,
    env: {
      ...process.env,
      MCP_PORT: String(port),
      MCP_DEFAULT_CWD: fixture,
      MCP_LOG_FILE: "",
      MCP_OAUTH_PERSIST: "0",
      MCP_STATELESS: "1",
      MCP_OAUTH_ENABLED: "0",
      ...extraEnv,
    },
    stdio: ["pipe", "pipe", "pipe"],
  });

  const decoder = new StringDecoder("utf8");
  const state = { stdout: "", stderr: "", cursor: 0 };
  child.stdout.on("data", (chunk) => {
    state.stdout += decoder.write(chunk);
  });
  child.stderr.on("data", (chunk) => {
    state.stderr += decoder.write(chunk);
  });

  const base = "http://127.0.0.1:" + port;
  let healthy = false;
  for (let attempt = 0; attempt < 80 && !healthy; attempt += 1) {
    try {
      const response = await fetch(base + "/healthz");
      healthy = response.ok;
    } catch {
      healthy = false;
    }
    if (!healthy) await sleep(100);
  }
  if (!healthy) throw new Error("server did not start on port " + port + ":\n" + state.stderr);
  return { child, state, base };
}

function waitForPrompt(state, timeoutMs = 15000) {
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

/** Handles both JSON bodies and the SSE framing used when MCP_SSE_RESPONSES=1. */
function parseBody(text) {
  const trimmed = text.trim();
  if (trimmed.startsWith("{")) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return null;
    }
  }
  const messages = trimmed
    .split(/\r?\n/)
    .filter((line) => line.startsWith("data:"))
    .map((line) => {
      try {
        return JSON.parse(line.slice(5).trim());
      } catch {
        return null;
      }
    })
    .filter((item) => item !== null);
  return messages.length > 0 ? messages[messages.length - 1] : null;
}

function createClient(base) {
  let nextId = 1;
  let sessionId;
  let protocolVersion;

  const rpc = async (body) => {
    const headers = {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: "Bearer " + token,
    };
    if (sessionId) headers["mcp-session-id"] = sessionId;
    if (protocolVersion) headers["mcp-protocol-version"] = protocolVersion;
    const response = await fetch(base + "/mcp", { method: "POST", headers, body: JSON.stringify(body) });
    const text = await response.text();
    const json = text === "" ? null : parseBody(text);
    return { status: response.status, headers: response.headers, json, raw: text };
  };

  const init = async () => {
    const response = await rpc({
      jsonrpc: "2.0",
      id: nextId++,
      method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "harness-test", version: "1.0.0" } },
    });
    sessionId = response.headers.get("mcp-session-id") ?? undefined;
    protocolVersion = response.json?.result?.protocolVersion;
    await rpc({ jsonrpc: "2.0", method: "notifications/initialized" });
  };

  const listTools = async () => {
    const response = await rpc({ jsonrpc: "2.0", id: nextId++, method: "tools/list" });
    return response.json?.result?.tools ?? [];
  };

  const call = async (name, args) => {
    const response = await rpc({ jsonrpc: "2.0", id: nextId++, method: "tools/call", params: { name, arguments: args } });
    const text = response.json?.result?.content?.[0]?.text ?? "";
    let payload = null;
    try {
      payload = text === "" ? null : JSON.parse(text);
    } catch {
      payload = null;
    }
    return {
      isError: response.json?.result?.isError === true,
      payload,
      text,
      rpcError: response.json?.error ?? null,
      httpStatus: response.status,
      raw: response.raw,
    };
  };

  return { init, listTools, call };
}

const errCode = (result) => result.payload?.error?.code ?? result.rpcError?.message ?? "";
const data = (result) => result.payload?.data ?? {};
const paths = (result) => (data(result).entries ?? []).map((item) => item.path);
const fileList = (result) => data(result).files ?? [];

function patch(lines) {
  return ["*** Begin Patch", ...lines, "*** End Patch"].join("\n");
}

// ------------------------------------------------------------------ read_file

async function readFileChecks(api, junctionReady) {
  section("read_file");

  const full = await api.call("read_file", { path: "src/a.ts" });
  check(
    "read_file returns the whole file",
    full.payload?.success === true &&
      data(full).content === A_TS.trimEnd() &&
      data(full).total_lines === 5 &&
      data(full).encoding === "utf-8" &&
      data(full).line_ending === "lf" &&
      data(full).start_line === 1 &&
      data(full).end_line === 5 &&
      full.payload?.truncated === false &&
      full.payload?.next_offset === null,
    full.text.slice(0, 240),
  );

  const page = await api.call("read_file", { path: "src/a.ts", offset: 2, limit: 2 });
  check(
    "offset and limit page through lines",
    page.payload?.success === true &&
      data(page).content === "export const b = 2;\nexport const c = 3;" &&
      data(page).start_line === 2 &&
      data(page).end_line === 3 &&
      page.payload?.truncated === true &&
      page.payload?.next_offset === 4,
    page.text.slice(0, 240),
  );

  const tail = await api.call("read_file", { path: "src/a.ts", offset: 4 });
  check(
    "next_offset continues to the end",
    tail.payload?.success === true &&
      data(tail).content === "export const d = 4;\nexport const e = 5;" &&
      tail.payload?.truncated === false,
    tail.text.slice(0, 240),
  );

  const past = await api.call("read_file", { path: "src/a.ts", offset: 99 });
  check("offset past the end is rejected", past.isError && errCode(past) === "offset_out_of_range", past.text.slice(0, 240));

  const schema = await api.call("read_file", { path: "src/a.ts", limit: 0 });
  // The SDK reports a schema violation as a tool error whose text carries the
  // JSON-RPC code, not as a JSON-RPC error object.
  check(
    "schema rejects limit: 0",
    schema.isError === true && /-32602/.test(schema.text) && /limit/.test(schema.text),
    "status=" + schema.httpStatus + " text=" + schema.text.slice(0, 240),
  );

  const crlf = await api.call("read_file", { path: "crlf.txt" });
  check(
    "CRLF file reports crlf and normalizes the text",
    crlf.payload?.success === true && data(crlf).line_ending === "crlf" && data(crlf).content === "one\ntwo\nthree",
    crlf.text.slice(0, 240),
  );

  const bom = await api.call("read_file", { path: "bom.txt" });
  check(
    "UTF-8 BOM is detected and stripped",
    bom.payload?.success === true && data(bom).encoding === "utf-8-bom" && data(bom).content === "bom line\nsecond",
    bom.text.slice(0, 240),
  );

  const utf16 = await api.call("read_file", { path: "utf16.txt" });
  check(
    "UTF-16 file is decoded",
    utf16.payload?.success === true && data(utf16).encoding === "utf-16le" && data(utf16).content === "中文一\n中文二",
    utf16.text.slice(0, 240),
  );

  const binary = await api.call("read_file", { path: "binary.bin" });
  check("binary file is rejected", binary.isError && errCode(binary) === "binary_file", binary.text.slice(0, 240));

  const dir = await api.call("read_file", { path: "src" });
  check("directory is rejected", dir.isError && errCode(dir) === "not_a_file", dir.text.slice(0, 240));

  const missing = await api.call("read_file", { path: "nope.txt" });
  check("missing file is rejected", missing.isError && errCode(missing) === "not_found", missing.text.slice(0, 240));

  const outside = await api.call("read_file", { path: "../README.md" });
  check("path outside the workspace is rejected", outside.isError && errCode(outside) === "outside_workspace", outside.text.slice(0, 240));

  const absolute = await api.call("read_file", { path: join(fixture, "src", "a.ts") });
  check(
    "absolute path inside the workspace works",
    absolute.payload?.success === true && data(absolute).path === "src/a.ts",
    absolute.text.slice(0, 240),
  );

  const big = await api.call("read_file", { path: "big.txt", limit: 100 });
  check(
    "large file pages with next_offset",
    big.payload?.success === true &&
      data(big).total_lines === 600 &&
      data(big).end_line === 100 &&
      big.payload?.truncated === true &&
      big.payload?.next_offset === 101,
    big.text.slice(0, 200),
  );

  if (junctionReady) {
    const viaLink = await api.call("read_file", { path: "outside-link/config.ts" });
    check(
      "junction cannot be used to leave the workspace",
      viaLink.isError && errCode(viaLink) === "outside_workspace",
      viaLink.text.slice(0, 240),
    );
  }
}

// ------------------------------------------------------------------ grep

async function grepChecks(api) {
  section("grep");

  const all = await api.call("grep", { pattern: "needle" });
  const bFile = fileList(all).find((item) => item.path === "src/b.ts");
  check(
    "regex search groups matches by file",
    all.payload?.success === true &&
      data(all).match_count === 4 &&
      data(all).file_count === 3 &&
      bFile !== undefined &&
      bFile.matches.length === 2 &&
      bFile.matches[0].line === 1 &&
      bFile.matches[0].text === "// needle one" &&
      bFile.matches[1].line === 4,
    all.text.slice(0, 400),
  );

  const literal = await api.call("grep", { pattern: "a.b", regex: false });
  check(
    "regex:false searches a literal string",
    literal.payload?.success === true &&
      data(literal).match_count === 1 &&
      fileList(literal)[0]?.path === "lit.txt" &&
      fileList(literal)[0]?.matches[0]?.line === 1,
    literal.text.slice(0, 240),
  );

  const regex = await api.call("grep", { pattern: "a.b" });
  check(
    "regex:true treats the pattern as a regular expression",
    regex.payload?.success === true && data(regex).match_count === 2,
    regex.text.slice(0, 240),
  );

  const insensitive = await api.call("grep", { pattern: "NEEDLE" });
  check(
    "search is case-insensitive by default",
    insensitive.payload?.success === true && data(insensitive).match_count === 4,
    insensitive.text.slice(0, 240),
  );

  const sensitive = await api.call("grep", { pattern: "NEEDLE", case_sensitive: true });
  check(
    "case_sensitive:true finds nothing",
    sensitive.payload?.success === true && data(sensitive).match_count === 0 && sensitive.payload?.truncated === false,
    sensitive.text.slice(0, 240),
  );

  const included = await api.call("grep", { pattern: "needle", include: "*.md" });
  check(
    "include glob narrows the search",
    included.payload?.success === true && data(included).file_count === 1 && fileList(included)[0]?.path === "src/notes.md",
    included.text.slice(0, 240),
  );

  const excluded = await api.call("grep", { pattern: "needle", exclude: "*.ts" });
  check(
    "exclude glob removes files",
    excluded.payload?.success === true && data(excluded).match_count === 2 && data(excluded).file_count === 2,
    excluded.text.slice(0, 240),
  );

  const hidden = await api.call("grep", { pattern: "hidden-marker" });
  const hiddenOn = await api.call("grep", { pattern: "hidden-marker", include_hidden: true });
  check(
    "hidden files are skipped unless include_hidden",
    hidden.payload?.success === true &&
      data(hidden).match_count === 0 &&
      hiddenOn.payload?.success === true &&
      data(hiddenOn).match_count === 1 &&
      fileList(hiddenOn)[0]?.path === "src/.hidden.ts",
    hidden.text.slice(0, 160) + " | " + hiddenOn.text.slice(0, 160),
  );

  const ignored = await api.call("grep", { pattern: "ignored-marker" });
  const ignoredOn = await api.call("grep", { pattern: "ignored-marker", include_ignored: true });
  check(
    "gitignored files are skipped unless include_ignored",
    ignored.payload?.success === true &&
      data(ignored).match_count === 0 &&
      ignoredOn.payload?.success === true &&
      data(ignoredOn).match_count === 1 &&
      fileList(ignoredOn)[0]?.path === "ignored.log",
    ignored.text.slice(0, 160) + " | " + ignoredOn.text.slice(0, 160),
  );

  const single = await api.call("grep", { pattern: "needle", path: "src/b.ts" });
  check(
    "path can be a single file",
    single.payload?.success === true &&
      data(single).match_count === 2 &&
      data(single).file_count === 1 &&
      data(single).path === "src/b.ts" &&
      fileList(single)[0]?.path === "src/b.ts",
    single.text.slice(0, 240),
  );

  const first = await api.call("grep", { pattern: "needle", max_results: 1 });
  check(
    "max_results truncates and reports next_offset",
    first.payload?.success === true &&
      data(first).match_count === 1 &&
      first.payload?.truncated === true &&
      first.payload?.next_offset === 1 &&
      data(first).stopped === "max_results",
    first.text.slice(0, 240),
  );

  const second = await api.call("grep", { pattern: "needle", max_results: 1, offset: 1 });
  check(
    "offset returns the next page",
    second.payload?.success === true &&
      data(second).match_count === 1 &&
      fileList(second)[0]?.path === "src/b.ts" &&
      fileList(second)[0]?.matches[0]?.line === 1,
    second.text.slice(0, 240),
  );

  const context = await api.call("grep", { pattern: "needle", context: 1, path: "src/b.ts" });
  const contextEntries = fileList(context)[0]?.matches ?? [];
  check(
    "context adds neighbouring lines",
    context.payload?.success === true &&
      data(context).match_count === 2 &&
      contextEntries.length === 5 &&
      contextEntries.filter((item) => item.context === true).length === 3,
    context.text.slice(0, 400),
  );

  const bad = await api.call("grep", { pattern: "(" });
  check("invalid regex is a tool error", bad.isError && errCode(bad) === "search_failed", bad.text.slice(0, 240));

  const outside = await api.call("grep", { pattern: "needle", path: "../" });
  check("search outside the workspace is rejected", outside.isError && errCode(outside) === "outside_workspace", outside.text.slice(0, 240));

  const none = await api.call("grep", { pattern: "zzz-not-here" });
  check(
    "no match is a success with zero matches",
    none.payload?.success === true && data(none).match_count === 0 && none.payload?.truncated === false,
    none.text.slice(0, 240),
  );
}

// ------------------------------------------------------------------ glob

async function globChecks(api) {
  section("glob");

  const ts = await api.call("glob", { pattern: "**/*.ts" });
  check(
    "glob lists matching files in sorted order",
    ts.payload?.success === true && data(ts).total === 2 && fileList(ts).join(",") === "src/a.ts,src/b.ts",
    ts.text.slice(0, 240),
  );

  const hidden = await api.call("glob", { pattern: "**/*.ts", include_hidden: true });
  check(
    "include_hidden adds dot files",
    hidden.payload?.success === true && data(hidden).total === 3 && fileList(hidden)[0] === "src/.hidden.ts",
    hidden.text.slice(0, 240),
  );

  const scoped = await api.call("glob", { pattern: "*.ts", path: "src" });
  check(
    "pattern and path are relative to the search directory",
    scoped.payload?.success === true && fileList(scoped).join(",") === "src/a.ts,src/b.ts" && data(scoped).path === "src",
    scoped.text.slice(0, 240),
  );

  const none = await api.call("glob", { pattern: "**/*.zzz" });
  check(
    "no match returns an empty list",
    none.payload?.success === true && data(none).total === 0 && fileList(none).length === 0,
    none.text.slice(0, 240),
  );

  const page = await api.call("glob", { pattern: "**/*", max_results: 2 });
  check(
    "max_results pages the list",
    page.payload?.success === true &&
      fileList(page).length === 2 &&
      page.payload?.truncated === true &&
      page.payload?.next_offset === 2 &&
      fileList(page)[0] === "big.txt",
    page.text.slice(0, 240),
  );

  const base = await api.call("glob", { pattern: "**/*" });
  const ignored = await api.call("glob", { pattern: "**/*", include_ignored: true });
  check(
    "include_ignored adds gitignored and dependency files",
    base.payload?.success === true &&
      ignored.payload?.success === true &&
      data(ignored).total === data(base).total + 2 &&
      fileList(ignored).includes("ignored.log") &&
      fileList(ignored).includes("node_modules/pkg/index.js") &&
      !fileList(base).includes("ignored.log") &&
      !fileList(base).includes("node_modules/pkg/index.js"),
    base.text.slice(0, 120) + " | " + ignored.text.slice(0, 240),
  );

  const file = await api.call("glob", { pattern: "**/*.ts", path: "src/a.ts" });
  check("glob on a file is rejected", file.isError && errCode(file) === "not_a_directory", file.text.slice(0, 240));

  const outside = await api.call("glob", { pattern: "**/*.ts", path: "../" });
  check("glob outside the workspace is rejected", outside.isError && errCode(outside) === "outside_workspace", outside.text.slice(0, 240));
}

// ------------------------------------------------------------------ list_directory

async function listChecks(api, junctionReady) {
  section("list_directory");

  const root = await api.call("list_directory", { path: "." });
  const entries = data(root).entries ?? [];
  const byPath = new Map(entries.map((item) => [item.path, item]));
  check(
    "root listing has the expected entries",
    root.payload?.success === true &&
      entries.length === 22 &&
      byPath.get("src")?.type === "directory" &&
      byPath.get("big.txt")?.type === "file" &&
      typeof byPath.get("big.txt")?.size === "number" &&
      byPath.get(".git") === undefined,
    root.text.slice(0, 400),
  );
  check(
    "node_modules is listed but not entered",
    byPath.get("node_modules")?.contents_skipped === true,
    JSON.stringify(byPath.get("node_modules")),
  );
  if (junctionReady) {
    check(
      "a link inside the workspace reports its target type",
      byPath.get("inside-link")?.type === "symlink" && byPath.get("inside-link")?.target_type === "directory",
      JSON.stringify(byPath.get("inside-link")),
    );
    check(
      "a link that leaves the workspace is listed but not inspected",
      byPath.get("outside-link")?.type === "symlink" &&
        byPath.get("outside-link")?.target_type === undefined &&
        String(byPath.get("outside-link")?.link_target).includes("src"),
      JSON.stringify(byPath.get("outside-link")),
    );
  }

  const hidden = await api.call("list_directory", { path: ".", include_hidden: true });
  const hiddenPaths = paths(hidden);
  check(
    "include_hidden lists dot entries",
    hidden.payload?.success === true && hiddenPaths.includes(".gitignore") && hiddenPaths.includes(".git"),
    hidden.text.slice(0, 240),
  );

  const shallow = await api.call("list_directory", { path: "src" });
  const deep = await api.call("list_directory", { path: "deep", depth: 10 });
  check(
    "depth controls recursion",
    paths(shallow).join(",") === "src/a.ts,src/b.ts,src/notes.md" &&
      paths(deep).join(",") === "deep/level2,deep/level2/level3,deep/level2/level3/deep.txt",
    shallow.text.slice(0, 200) + " | " + deep.text.slice(0, 240),
  );

  const tree = await api.call("list_directory", { path: ".", depth: 3 });
  const treePaths = paths(tree);
  check(
    "skipped and linked directories stay closed",
    treePaths.includes("src/a.ts") &&
      treePaths.includes("deep/level2/level3") &&
      !treePaths.some((item) => item.startsWith("node_modules/")) &&
      !treePaths.some((item) => item.startsWith("outside-link/")) &&
      !treePaths.some((item) => item.startsWith("inside-link/")),
    tree.text.slice(0, 400),
  );

  const page = await api.call("list_directory", { path: ".", max_entries: 3 });
  check(
    "max_entries pages the list",
    page.payload?.success === true &&
      data(page).entries.length === 3 &&
      page.payload?.truncated === true &&
      page.payload?.next_offset === 3,
    page.text.slice(0, 240),
  );

  const file = await api.call("list_directory", { path: "src/a.ts" });
  check("listing a file is rejected", file.isError && errCode(file) === "not_a_directory", file.text.slice(0, 240));

  const missing = await api.call("list_directory", { path: "nope" });
  check("listing a missing directory is rejected", missing.isError && errCode(missing) === "not_found", missing.text.slice(0, 240));

  const outside = await api.call("list_directory", { path: "../" });
  check("listing outside the workspace is rejected", outside.isError && errCode(outside) === "outside_workspace", outside.text.slice(0, 240));
}

// ------------------------------------------------------------------ apply_patch

async function patchChecks(api, state, child) {
  section("apply_patch");

  const addPatch = patch(["*** Add File: new/added.txt", "+hello", "+world"]);
  const dry = await api.call("apply_patch", { patch: addPatch, dry_run: true });
  check(
    "dry_run reports without writing",
    dry.payload?.success === true &&
      data(dry).applied === false &&
      data(dry).dry_run === true &&
      data(dry).files[0]?.action === "add" &&
      !existsSync(join(fixture, "new", "added.txt")),
    dry.text.slice(0, 240),
  );

  const added = await api.call("apply_patch", { patch: addPatch });
  check(
    "add creates the file with its parent directory",
    added.payload?.success === true &&
      data(added).applied === true &&
      readFileSync(join(fixture, "new", "added.txt"), "utf8") === "hello\nworld\n",
    added.text.slice(0, 240),
  );

  const again = await api.call("apply_patch", { patch: addPatch });
  check("adding an existing file is rejected", again.isError && errCode(again) === "file_exists", again.text.slice(0, 240));

  const update = patch([
    "*** Update File: src/a.ts",
    "@@",
    " export const b = 2;",
    "-export const c = 3;",
    "+export const c = 30;",
    "+export const c2 = 31;",
    " export const d = 4;",
  ]);
  const updated = await api.call("apply_patch", { patch: update });
  const aAfter = readFileSync(join(fixture, "src", "a.ts"), "utf8");
  check(
    "update replaces the targeted lines",
    updated.payload?.success === true &&
      data(updated).files[0]?.action === "update" &&
      data(updated).files[0]?.added === 2 &&
      data(updated).files[0]?.removed === 1 &&
      aAfter ===
        [
          "export const a = 1;",
          "export const b = 2;",
          "export const c = 30;",
          "export const c2 = 31;",
          "export const d = 4;",
          "export const e = 5;",
        ].join("\n") + "\n",
    updated.text.slice(0, 240) + " | " + JSON.stringify(aAfter),
  );

  const eof = patch(["*** Update File: src/a.ts", "@@", " export const e = 5;", "+export const f = 6;", "*** End of File"]);
  const eofResult = await api.call("apply_patch", { patch: eof });
  check(
    "'*** End of File' hunk appends at the end",
    eofResult.payload?.success === true &&
      readFileSync(join(fixture, "src", "a.ts"), "utf8").endsWith("export const e = 5;\nexport const f = 6;\n"),
    eofResult.text.slice(0, 240),
  );

  const dupBefore = readFileSync(join(fixture, "dup.txt"), "utf8");
  const ambiguous = await api.call("apply_patch", {
    patch: patch(["*** Update File: dup.txt", "@@", " alpha", "-beta", "+gamma"]),
  });
  check(
    "ambiguous hunk is rejected and the file is untouched",
    ambiguous.isError && errCode(ambiguous) === "ambiguous_context" && readFileSync(join(fixture, "dup.txt"), "utf8") === dupBefore,
    ambiguous.text.slice(0, 240),
  );

  const missingContext = await api.call("apply_patch", {
    patch: patch(["*** Update File: dup.txt", "@@", " alpha", "-not-there", "+gamma"]),
  });
  check(
    "hunk that does not match is rejected",
    missingContext.isError &&
      errCode(missingContext) === "context_not_found" &&
      readFileSync(join(fixture, "dup.txt"), "utf8") === dupBefore,
    missingContext.text.slice(0, 240),
  );

  const crlf = await api.call("apply_patch", {
    patch: patch(["*** Update File: crlf.txt", "@@", " one", "-two", "+TWO", " three"]),
  });
  check(
    "CRLF line endings are preserved",
    crlf.payload?.success === true && readFileSync(join(fixture, "crlf.txt")).equals(Buffer.from("one\r\nTWO\r\nthree\r\n", "utf8")),
    crlf.text.slice(0, 240),
  );

  const bom = await api.call("apply_patch", {
    patch: patch(["*** Update File: bom.txt", "@@", "-bom line", "+BOM line", " second"]),
  });
  check(
    "UTF-8 BOM is preserved",
    bom.payload?.success === true &&
      readFileSync(join(fixture, "bom.txt")).equals(
        Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("BOM line\nsecond\n", "utf8")]),
      ),
    bom.text.slice(0, 240),
  );

  const utf16 = await api.call("apply_patch", {
    patch: patch(["*** Update File: utf16.txt", "@@", " 中文一", "-中文二", "+中文二改"]),
  });
  check(
    "UTF-16 encoding is preserved",
    utf16.payload?.success === true &&
      readFileSync(join(fixture, "utf16.txt")).equals(
        Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("中文一\n中文二改\n", "utf16le")]),
      ),
    utf16.text.slice(0, 240),
  );

  const gbk = await api.call("apply_patch", { patch: patch(["*** Update File: gbk.txt", "@@", "-x", "+y"]) });
  check("legacy encoding is refused", gbk.isError && errCode(gbk) === "unsupported_encoding", gbk.text.slice(0, 240));

  const binary = await api.call("apply_patch", { patch: patch(["*** Update File: binary.bin", "@@", "-x", "+y"]) });
  check("binary file is refused", binary.isError && errCode(binary) === "binary_file", binary.text.slice(0, 240));

  const noBegin = await api.call("apply_patch", { patch: "*** Update File: src/a.ts\n@@\n-x\n+y\n" });
  check("patch without the Begin marker is rejected", noBegin.isError && errCode(noBegin) === "invalid_patch", noBegin.text.slice(0, 240));

  const noContext = await api.call("apply_patch", { patch: patch(["*** Update File: src/a.ts", "@@", "+only added"]) });
  check("hunk without context is rejected", noContext.isError && errCode(noContext) === "invalid_patch", noContext.text.slice(0, 240));

  const aBefore = readFileSync(join(fixture, "src", "a.ts"), "utf8");
  const partial = await api.call("apply_patch", {
    patch: patch([
      "*** Update File: src/a.ts",
      "@@",
      " export const a = 1;",
      "-export const b = 2;",
      "+export const b = 200;",
      "*** Delete File: does-not-exist.txt",
    ]),
  });
  check(
    "a failing section leaves earlier sections unwritten",
    partial.isError && errCode(partial) === "not_found" && readFileSync(join(fixture, "src", "a.ts"), "utf8") === aBefore,
    partial.text.slice(0, 240),
  );

  const rolled = await api.call("apply_patch", {
    patch: patch([
      "*** Update File: src/a.ts",
      "@@",
      " export const a = 1;",
      "-export const b = 2;",
      "+export const b = 2000;",
      "*** Add File: newdir",
      "+placeholder",
      "*** Add File: newdir/child.txt",
      "+nested",
    ]),
  });
  check(
    "a write failure rolls every file back",
    rolled.isError &&
      errCode(rolled) === "patch_failed" &&
      rolled.payload?.rolled_back === true &&
      readFileSync(join(fixture, "src", "a.ts"), "utf8") === aBefore &&
      !existsSync(join(fixture, "newdir")),
    rolled.text.slice(0, 400),
  );

  const deletePatch = patch(["*** Delete File: delete-me.txt"]);
  const cursor = state.cursor;
  const dryDelete = await api.call("apply_patch", { patch: deletePatch, dry_run: true });
  await sleep(300);
  check(
    "dry_run delete needs no confirmation",
    dryDelete.payload?.success === true &&
      data(dryDelete).needs_confirmation === true &&
      !state.stdout.slice(cursor).includes(MARKER) &&
      existsSync(join(fixture, "delete-me.txt")),
    dryDelete.text.slice(0, 240),
  );

  const deniedCall = api.call("apply_patch", { patch: deletePatch });
  const prompted = await waitForPrompt(state);
  child.stdin.write("no\n");
  const deniedResult = await deniedCall;
  check(
    "typing something other than yes denies the delete",
    prompted &&
      deniedResult.payload?.status === "confirmation_denied" &&
      deniedResult.isError === false &&
      existsSync(join(fixture, "delete-me.txt")),
    deniedResult.text.slice(0, 240),
  );

  const approvedCall = api.call("apply_patch", { patch: deletePatch });
  const promptedAgain = await waitForPrompt(state);
  child.stdin.write("yes\n");
  const approvedResult = await approvedCall;
  check(
    "typing yes deletes the file",
    promptedAgain &&
      approvedResult.payload?.success === true &&
      data(approvedResult).files[0]?.action === "delete" &&
      !existsSync(join(fixture, "delete-me.txt")),
    approvedResult.text.slice(0, 240),
  );

  const moveCall = api.call("apply_patch", {
    patch: patch([
      "*** Update File: move-me.txt",
      "*** Move to: moved/move-me.txt",
      "@@",
      " move one",
      "-move two",
      "+move two moved",
    ]),
  });
  const movePrompt = await waitForPrompt(state);
  child.stdin.write("yes\n");
  const moved = await moveCall;
  check(
    "move waits for yes, then moves and edits",
    movePrompt &&
      moved.payload?.success === true &&
      data(moved).files[0]?.action === "move" &&
      data(moved).files[0]?.from === "move-me.txt" &&
      !existsSync(join(fixture, "move-me.txt")) &&
      readFileSync(join(fixture, "moved", "move-me.txt"), "utf8") === "move one\nmove two moved\n",
    moved.text.slice(0, 300),
  );

  const moveExists = await api.call("apply_patch", {
    patch: patch(["*** Update File: src/a.ts", "*** Move to: dup.txt"]),
  });
  check(
    "move onto an existing file is rejected",
    moveExists.isError && errCode(moveExists) === "target_exists" && existsSync(join(fixture, "src", "a.ts")),
    moveExists.text.slice(0, 240),
  );

  const deleteDir = await api.call("apply_patch", { patch: patch(["*** Delete File: src"]) });
  check("deleting a directory is rejected", deleteDir.isError && errCode(deleteDir) === "not_a_file", deleteDir.text.slice(0, 240));
}

// ------------------------------------------------------------------ write_file

async function writeFileChecks(api) {
  section("write_file");

  const created = await api.call("write_file", { path: "written/new.txt", content: "first line\nsecond line\n" });
  check(
    "write_file creates a file and its parent directories",
    created.payload?.success === true &&
      data(created).path === "written/new.txt" &&
      data(created).created === true &&
      data(created).overwritten === false &&
      data(created).lines === 2 &&
      data(created).encoding === "utf-8" &&
      data(created).bytes_written === 23 &&
      readFileSync(join(fixture, "written", "new.txt"), "utf8") === "first line\nsecond line\n",
    created.text.slice(0, 300),
  );

  const guarded = await api.call("write_file", { path: "written/new.txt", content: "replaced\n" });
  check(
    "an existing file is not replaced without overwrite",
    guarded.isError &&
      errCode(guarded) === "file_exists" &&
      readFileSync(join(fixture, "written", "new.txt"), "utf8") === "first line\nsecond line\n",
    guarded.text.slice(0, 240),
  );

  const replaced = await api.call("write_file", { path: "written/new.txt", content: "replaced\n", overwrite: true });
  check(
    "overwrite: true replaces the file",
    replaced.payload?.success === true &&
      data(replaced).created === false &&
      data(replaced).overwritten === true &&
      readFileSync(join(fixture, "written", "new.txt"), "utf8") === "replaced\n",
    replaced.text.slice(0, 240),
  );

  const roundTrip = await api.call("read_file", { path: "written/new.txt" });
  check(
    "read_file sees what write_file wrote",
    roundTrip.payload?.success === true && data(roundTrip).content === "replaced",
    roundTrip.text.slice(0, 240),
  );

  const crlf = await api.call("write_file", { path: "written/crlf.txt", content: "one\ntwo\n", eol: "crlf" });
  check(
    "eol: crlf writes CRLF line endings",
    crlf.payload?.success === true && readFileSync(join(fixture, "written", "crlf.txt"), "utf8") === "one\r\ntwo\r\n",
    crlf.text.slice(0, 240),
  );

  const lf = await api.call("write_file", { path: "written/lf.txt", content: "one\r\ntwo\r\n", eol: "lf" });
  check(
    "eol: lf writes LF line endings",
    lf.payload?.success === true && readFileSync(join(fixture, "written", "lf.txt"), "utf8") === "one\ntwo\n",
    lf.text.slice(0, 240),
  );

  const noDirs = await api.call("write_file", { path: "missing-dir/file.txt", content: "x", create_dirs: false });
  check(
    "create_dirs: false does not create the parent",
    noDirs.isError && errCode(noDirs) === "not_found" && !existsSync(join(fixture, "missing-dir")),
    noDirs.text.slice(0, 240),
  );

  const dir = await api.call("write_file", { path: "src", content: "x" });
  check("writing to a directory is rejected", dir.isError && errCode(dir) === "not_a_file", dir.text.slice(0, 240));

  const outside = await api.call("write_file", { path: "../escape.txt", content: "x" });
  check(
    "writing outside the workspace is rejected",
    outside.isError && errCode(outside) === "outside_workspace" && !existsSync(resolve(process.cwd(), "escape.txt")),
    outside.text.slice(0, 240),
  );

  const utf16 = await api.call("write_file", { path: "utf16.txt", content: "新内容\n", overwrite: true });
  const utf16Bytes = readFileSync(join(fixture, "utf16.txt"));
  const utf16Read = await api.call("read_file", { path: "utf16.txt" });
  check(
    "overwriting a UTF-16 file keeps its encoding",
    utf16.payload?.success === true &&
      data(utf16).encoding === "utf-16le" &&
      utf16Bytes[0] === 0xff &&
      utf16Bytes[1] === 0xfe &&
      utf16Read.payload?.success === true &&
      data(utf16Read).encoding === "utf-16le" &&
      data(utf16Read).content === "新内容",
    utf16.text.slice(0, 240),
  );

  const bom = await api.call("write_file", { path: "bom.txt", content: "bom changed\n", overwrite: true });
  const bomBytes = readFileSync(join(fixture, "bom.txt"));
  check(
    "overwriting a UTF-8 BOM file keeps the BOM",
    bom.payload?.success === true &&
      data(bom).encoding === "utf-8-bom" &&
      bomBytes[0] === 0xef &&
      bomBytes[1] === 0xbb &&
      bomBytes[2] === 0xbf,
    bom.text.slice(0, 240),
  );

  const utf32 = await api.call("write_file", { path: "utf32.txt", content: "x\n", overwrite: true });
  check(
    "overwriting a file in an unsupported encoding is refused",
    utf32.isError && errCode(utf32) === "unsupported_encoding",
    utf32.text.slice(0, 240),
  );
}

// ------------------------------------------------------------------ git_inspect

async function gitChecks(api, gitReady) {
  section("git_inspect");
  if (!gitReady) {
    console.log("SKIP  git_inspect checks -- git is not available");
    return;
  }

  const outerRepo = existsSync(resolve(process.cwd(), ".git"));
  const rootRepo = await api.call("git_inspect", { path: "." });
  check(
    outerRepo
      ? "a directory whose repository lies outside the workspace is refused"
      : "a directory without a repository is refused",
    rootRepo.isError && errCode(rootRepo) === (outerRepo ? "outside_workspace" : "not_a_repository"),
    rootRepo.text.slice(0, 240),
  );

  writeFileSync(join(fixture, "repo", "track.txt"), "tracked two\n");

  const status = await api.call("git_inspect", { path: "repo" });
  check(
    "status shows the branch, the modified file and the untracked file",
    status.payload?.success === true &&
      data(status).action === "status" &&
      data(status).repo_path === "repo" &&
      data(status).repo_root === "repo" &&
      data(status).output.includes("## main") &&
      data(status).output.includes("track.txt") &&
      data(status).output.includes("?? untracked.txt"),
    status.text.slice(0, 400),
  );

  const diff = await api.call("git_inspect", { path: "repo", action: "diff" });
  check(
    "diff shows the unstaged change",
    diff.payload?.success === true &&
      data(diff).staged === false &&
      data(diff).output.includes("-tracked one") &&
      data(diff).output.includes("+tracked two"),
    diff.text.slice(0, 400),
  );

  const scoped = await api.call("git_inspect", { path: "repo", action: "diff", target: "second.txt" });
  check(
    "target limits the diff to one path",
    scoped.payload?.success === true && data(scoped).target === "second.txt" && data(scoped).output === "",
    scoped.text.slice(0, 240),
  );

  execFileSync("git", ["add", "track.txt"], { cwd: join(fixture, "repo"), stdio: "ignore" });
  const staged = await api.call("git_inspect", { path: "repo", action: "diff", staged: true });
  const unstaged = await api.call("git_inspect", { path: "repo", action: "diff" });
  check(
    "staged: true shows the index and the working tree diff is then empty",
    staged.payload?.success === true &&
      data(staged).staged === true &&
      data(staged).output.includes("+tracked two") &&
      unstaged.payload?.success === true &&
      data(unstaged).output === "",
    staged.text.slice(0, 300) + " | " + unstaged.text.slice(0, 200),
  );

  const log = await api.call("git_inspect", { path: "repo", action: "log" });
  const one = await api.call("git_inspect", { path: "repo", action: "log", max_commits: 1 });
  check(
    "log lists the commits and honours max_commits",
    log.payload?.success === true &&
      data(log).output.includes("initial commit") &&
      data(log).output.includes("second commit") &&
      one.payload?.success === true &&
      one.payload?.data?.output.trim().split(/\r?\n/).length === 1 &&
      data(one).output.includes("second commit"),
    log.text.slice(0, 300) + " | " + one.text.slice(0, 240),
  );

  const badCommits = await api.call("git_inspect", { path: "repo", action: "log", max_commits: 0 });
  check(
    "max_commits below 1 is rejected by the schema",
    badCommits.isError === true && /-32602/.test(badCommits.text),
    badCommits.text.slice(0, 240),
  );

  const escape = await api.call("git_inspect", { path: "repo", action: "status", target: "../src" });
  check("a target with .. is rejected", escape.isError && errCode(escape) === "outside_workspace", escape.text.slice(0, 240));

  const absolute = await api.call("git_inspect", {
    path: "repo",
    action: "status",
    target: join(fixture, "repo", "track.txt"),
  });
  check("an absolute target is rejected", absolute.isError && errCode(absolute) === "invalid_argument", absolute.text.slice(0, 240));

  const notDir = await api.call("git_inspect", { path: "repo/track.txt" });
  check("a file path is rejected", notDir.isError && errCode(notDir) === "not_a_directory", notDir.text.slice(0, 240));

  const outside = await api.call("git_inspect", { path: "../" });
  check("a path outside the workspace is rejected", outside.isError && errCode(outside) === "outside_workspace", outside.text.slice(0, 240));
}

// ------------------------------------------------------------------ background processes

async function processChecks(api) {
  section("background processes");

  const blocked = await api.call("start_process", { command: "Remove-Item -Recurse -Force build" });
  check(
    "a destructive command is refused in the background",
    blocked.isError && errCode(blocked) === "destructive_blocked",
    blocked.text.slice(0, 240),
  );

  const started = await api.call("start_process", {
    command: "Write-Output 'started'; Write-Output '中文输出'; Start-Sleep -Seconds 30",
    ttl_minutes: 1,
  });
  const taskId = data(started).task_id;
  check(
    "start_process returns a task id and a pid",
    started.payload?.success === true &&
      typeof taskId === "string" &&
      /^bg-[0-9a-f]{12}$/.test(taskId) &&
      typeof data(started).pid === "number" &&
      data(started).running === true &&
      data(started).ttl_minutes === 1,
    started.text.slice(0, 300),
  );

  let read = null;
  for (let attempt = 0; attempt < 50; attempt += 1) {
    read = await api.call("read_process_output", { task_id: taskId });
    const output = data(read).output;
    if (typeof output === "string" && output.includes("started") && output.includes("中文输出")) break;
    await sleep(200);
  }
  check(
    "read_process_output returns the decoded output of a running task",
    read?.payload?.success === true &&
      data(read).running === true &&
      data(read).output.includes("started") &&
      data(read).output.includes("中文输出") &&
      typeof read.payload?.next_offset === "number" &&
      data(read).dropped_chars === 0,
    (read?.text ?? "").slice(0, 400),
  );

  const cursor = read?.payload?.next_offset;
  const again = await api.call("read_process_output", { task_id: taskId, offset: cursor });
  check(
    "reading from next_offset returns only what is new",
    again.payload?.success === true && data(again).output === "" && again.payload?.next_offset === cursor,
    again.text.slice(0, 240),
  );

  const unknown = await api.call("read_process_output", { task_id: "bg-000000000000" });
  check("an unknown task id is rejected", unknown.isError && errCode(unknown) === "not_found", unknown.text.slice(0, 240));

  const badOffset = await api.call("read_process_output", { task_id: taskId, offset: -1 });
  check(
    "a negative offset is rejected by the schema",
    badOffset.isError === true && /-32602/.test(badOffset.text),
    badOffset.text.slice(0, 240),
  );

  const stopped = await api.call("stop_process", { task_id: taskId });
  let afterStop = null;
  for (let attempt = 0; attempt < 50; attempt += 1) {
    afterStop = await api.call("read_process_output", { task_id: taskId });
    if (data(afterStop).running === false) break;
    await sleep(200);
  }
  check(
    "stop_process kills the tree and the task stays readable",
    stopped.payload?.success === true &&
      data(stopped).was_running === true &&
      afterStop?.payload?.success === true &&
      data(afterStop).running === false &&
      data(afterStop).stop_requested === true &&
      data(afterStop).output.includes("stop_process"),
    stopped.text.slice(0, 240) + " | " + (afterStop?.text ?? "").slice(0, 300),
  );

  const stoppedAgain = await api.call("stop_process", { task_id: taskId });
  check(
    "stopping a finished task is harmless",
    stoppedAgain.payload?.success === true && data(stoppedAgain).was_running === false,
    stoppedAgain.text.slice(0, 240),
  );

  const relativeCwd = await api.call("start_process", { command: "Write-Output x", cwd: "relative/path" });
  check("a relative cwd is rejected", relativeCwd.isError && errCode(relativeCwd) === "invalid_cwd", relativeCwd.text.slice(0, 240));

  const outsideCwd = await api.call("start_process", { command: "Write-Output x", cwd: resolve(process.cwd(), "src") });
  check(
    "a cwd outside the workspace is rejected",
    outsideCwd.isError && errCode(outsideCwd) === "invalid_cwd",
    outsideCwd.text.slice(0, 240),
  );

  const ids = [];
  for (let index = 0; index < 8; index += 1) {
    const begun = await api.call("start_process", { command: "Start-Sleep -Seconds 60", ttl_minutes: 1 });
    if (begun.payload?.success === true) ids.push(data(begun).task_id);
  }
  const overflow = await api.call("start_process", { command: "Start-Sleep -Seconds 60" });
  check(
    "the ninth concurrent process is refused",
    ids.length === 8 && overflow.isError && errCode(overflow) === "too_many_processes",
    "started=" + ids.length + " " + overflow.text.slice(0, 240),
  );
  for (const id of ids) await api.call("stop_process", { task_id: id });
}

// ------------------------------------------------------------------ get_workspace_info

async function workspaceInfoChecks(api, gitReady) {
  section("get_workspace_info");

  const info = await api.call("get_workspace_info", {});
  const dirs = data(info).top_level_directories ?? [];
  const src = dirs.find((item) => item.name === "src");
  const repo = dirs.find((item) => item.name === "repo");
  const expectedRoot = toPosix(realpathSync(fixture)).toLowerCase();

  check(
    "workspace info reports the root, the directories and the toolchains",
    info.payload?.success === true &&
      String(data(info).workspace_root).toLowerCase() === expectedRoot &&
      data(info).platform === "win32" &&
      src !== undefined &&
      src.is_git_repo === false &&
      typeof data(info).toolchains?.node === "string" &&
      data(info).toolchains.node.startsWith("v") &&
      typeof data(info).toolchains?.pwsh === "string" &&
      typeof data(info).toolchains?.git === "string" &&
      Array.isArray(data(info).background_processes),
    info.text.slice(0, 500),
  );

  if (gitReady) {
    check(
      "a git repository directory reports its branch",
      repo !== undefined && repo.is_git_repo === true && repo.git_branch === "main",
      JSON.stringify(repo),
    );
  }
}

// ------------------------------------------------------------------ subagent retention

/** Builds task directories on disk and prunes them with the built tool module. */
async function retentionChecks() {
  section("subagent retention");

  const root = join(fixture, "prune-tasks");
  rmSync(root, { recursive: true, force: true });

  const base = Date.now() - 3_600_000;
  const meta = (id, status, createdAt) => ({
    task_id: id,
    status,
    backend: "claude_code",
    mode: "read_only",
    model: "test-model",
    effort: "low",
    cwd: fixture,
    timeout_minutes: 1,
    created_at: createdAt,
    exit_code: null,
  });
  const write = (id, status, createdAt) => {
    const dir = join(root, id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "meta.json"), JSON.stringify(meta(id, status, createdAt)), "utf8");
  };

  // 50 finished tasks, oldest first, then two that are still running.
  for (let index = 0; index < 50; index += 1) {
    write("sa-finished" + String(index).padStart(2, "0"), "completed", base + index * 1000);
  }
  write("sa-running-a", "running", base + 100_000);
  write("sa-running-b", "starting", base + 101_000);

  // Two directories without meta.json: one just created, one left behind long ago.
  mkdirSync(join(root, "sa-orphan-fresh"), { recursive: true });
  const stale = join(root, "sa-orphan-stale");
  mkdirSync(stale, { recursive: true });
  const longAgo = new Date(Date.now() - 7_200_000);
  utimesSync(stale, longAgo, longAgo);

  const mod = await import(pathToFileURL(join(process.cwd(), "dist", "subagentTool.js")).href);
  const first = await mod.pruneOldTasks(root);
  const second = await mod.pruneOldTasks(root);

  const left = readdirSync(root).filter((name) => name.startsWith("sa-"));
  const has = (name) => existsSync(join(root, name));

  check(
    "retention keeps 50 task directories",
    left.length === 50 && first === 4,
    "left=" + left.length + " removed=" + first,
  );
  check(
    "the oldest finished tasks are the ones removed",
    !has("sa-orphan-stale") &&
      !has("sa-finished00") &&
      !has("sa-finished01") &&
      !has("sa-finished02") &&
      has("sa-finished03"),
    left.slice(0, 6).join(","),
  );
  check(
    "running tasks and a directory still being created are kept",
    has("sa-running-a") && has("sa-running-b") && has("sa-orphan-fresh"),
    "running=" + has("sa-running-a") + " starting=" + has("sa-running-b") + " fresh=" + has("sa-orphan-fresh"),
  );
  check(
    "a second prune with 50 directories removes nothing",
    second === 0 && readdirSync(root).length === 50,
    "second=" + second,
  );

  rmSync(root, { recursive: true, force: true });
}

// ------------------------------------------------------------------ run_powershell output

async function shellOutputChecks(api) {
  section("run_powershell output");

  const big = await api.call("run_powershell", {
    command: "1..4000 | ForEach-Object { 'LINE-' + $_ }",
    timeout_ms: 30000,
  });
  check(
    "a long output keeps the head and the tail",
    /output_truncated: true/.test(big.text) &&
      /--- stdout ---\r?\nLINE-1\r?\n/.test(big.text) &&
      /LINE-4000\r?\s*$/.test(big.text) &&
      /\.\.\.\[truncated: \d+ bytes dropped\]\.\.\./.test(big.text),
    big.text.slice(0, 240),
  );

  const short = await api.call("run_powershell", { command: "Write-Output small", timeout_ms: 30000 });
  check(
    "a short output is not marked as truncated",
    !/output_truncated/.test(short.text) && short.text.includes("small"),
    short.text.slice(0, 240),
  );
}

// ------------------------------------------------------------------ subagent tools

/** Only the paths that fail before a worker is started are exercised. */
async function subagentChecks(api) {
  section("subagent tools");

  const tasksRoot = join(fixture, "logs", "subagent-tasks");
  const workDir = join(fixture, "src");

  const unknownCheck = await api.call("subagent_check", { task_id: "sa-0000000000" });
  check(
    "subagent_check rejects an unknown task id",
    unknownCheck.isError && errCode(unknownCheck) === "not_found",
    unknownCheck.text.slice(0, 240),
  );

  const malformed = await api.call("subagent_check", { task_id: "mm-0000000000" });
  check(
    "subagent_check rejects a task id from the old delegate tools",
    malformed.isError && errCode(malformed) === "invalid_argument",
    malformed.text.slice(0, 240),
  );

  const unknownCancel = await api.call("subagent_cancel", { task_id: "sa-0000000000" });
  check(
    "subagent_cancel rejects an unknown task id",
    unknownCancel.isError && errCode(unknownCancel) === "not_found",
    unknownCancel.text.slice(0, 240),
  );

  const recent = await api.call("subagent_check", {});
  check(
    "subagent_check without a task id lists recent tasks",
    recent.payload?.success === true &&
      data(recent).total === 0 &&
      data(recent).running === 0 &&
      Array.isArray(data(recent).tasks) &&
      data(recent).tasks.length === 0,
    recent.text.slice(0, 240),
  );

  const badCwd = await api.call("subagent_create", { objective: "probe", cwd: "relative/path", model: "claude-sonnet-4-6" });
  check(
    "subagent_create refuses a cwd that is not absolute and starts nothing",
    badCwd.isError === true && !existsSync(tasksRoot),
    badCwd.text.slice(0, 240),
  );

  const missingCwd = await api.call("subagent_create", { objective: "probe" });
  check(
    "subagent_create requires cwd",
    missingCwd.isError === true && /-32602/.test(missingCwd.text),
    missingCwd.text.slice(0, 240),
  );

  const badEffort = await api.call("subagent_create", { objective: "probe", cwd: workDir, effort: "ultra" });
  check(
    "subagent_create rejects an unknown effort level",
    badEffort.isError === true && /-32602/.test(badEffort.text),
    badEffort.text.slice(0, 240),
  );

  const noModel = await api.call("subagent_create", { objective: "probe", cwd: workDir });
  check(
    "subagent_create requires a model and lists the configured ones",
    noModel.isError === true &&
      errCode(noModel) === "model_required" &&
      Array.isArray(noModel.payload?.available_models) &&
      !existsSync(tasksRoot),
    noModel.text.slice(0, 240),
  );
  const injectedModel = await api.call("subagent_create", { objective: "probe", cwd: workDir, model: "MiniMax-M4 & calc" });
  check(
    "subagent_create rejects a model id carrying shell metacharacters",
    injectedModel.isError === true && errCode(injectedModel) === "invalid_argument" && !existsSync(tasksRoot),
    injectedModel.text.slice(0, 240),
  );

  check("no subagent task directory was created", !existsSync(tasksRoot), tasksRoot);

  // Long polling on fabricated task directories: no worker and no CLI are started.
  const finishedId = "sa-1111111111";
  const runningId = "sa-2222222222";
  const finishedDir = join(tasksRoot, finishedId);
  const runningDir = join(tasksRoot, runningId);
  mkdirSync(finishedDir, { recursive: true });
  mkdirSync(runningDir, { recursive: true });
  const now = Date.now();
  writeFileSync(
    join(finishedDir, "meta.json"),
    JSON.stringify({
      task_id: finishedId,
      status: "completed",
      backend: "claude_code",
      mode: "read_only",
      model: "probe-model",
      effort: "high",
      cwd: workDir,
      timeout_minutes: 15,
      created_at: now - 10_000,
      finished_at: now - 1_000,
      exit_code: 0,
    }),
  );
  writeFileSync(join(finishedDir, "stdout.log"), "done\n");
  writeFileSync(
    join(runningDir, "meta.json"),
    JSON.stringify({
      task_id: runningId,
      status: "running",
      backend: "claude_code",
      mode: "read_only",
      model: "probe-model",
      effort: "high",
      cwd: workDir,
      timeout_minutes: 15,
      created_at: now - 1_000,
      worker_pid: process.pid,
      child_pid: process.pid,
      exit_code: null,
    }),
  );
  writeFileSync(join(runningDir, "stdout.log"), "working\n");

  const startedFinished = Date.now();
  const waitedFinished = await api.call("subagent_check", { task_id: finishedId, wait_seconds: 5 });
  const finishedMs = Date.now() - startedFinished;
  check(
    "subagent_check with wait_seconds returns a finished task at once",
    waitedFinished.payload?.success === true &&
      data(waitedFinished).status === "completed" &&
      data(waitedFinished).result === "done\n" &&
      finishedMs < 3_000,
    waitedFinished.text.slice(0, 240) + " (" + finishedMs + " ms)",
  );

  const startedRunning = Date.now();
  const waitedRunning = await api.call("subagent_check", { task_id: runningId, wait_seconds: 2 });
  const runningMs = Date.now() - startedRunning;
  check(
    "subagent_check with wait_seconds waits and then returns the running task",
    waitedRunning.payload?.success === true &&
      data(waitedRunning).status === "running" &&
      runningMs >= 1_500 &&
      runningMs < 6_000,
    waitedRunning.text.slice(0, 240) + " (" + runningMs + " ms)",
  );

  const startedUnknown = Date.now();
  const waitedUnknown = await api.call("subagent_check", { task_id: "sa-3333333333", wait_seconds: 5 });
  const unknownMs = Date.now() - startedUnknown;
  check(
    "subagent_check with wait_seconds does not wait for an unknown task",
    waitedUnknown.isError && errCode(waitedUnknown) === "not_found" && unknownMs < 3_000,
    waitedUnknown.text.slice(0, 240) + " (" + unknownMs + " ms)",
  );

  const listWithWait = await api.call("subagent_check", { wait_seconds: 5 });
  check(
    "subagent_check ignores wait_seconds when listing",
    listWithWait.payload?.success === true && data(listWithWait).total === 2,
    listWithWait.text.slice(0, 240),
  );

  rmSync(tasksRoot, { recursive: true, force: true });
}

// ------------------------------------------------------------------ read_image

function contentBlocks(result) {
  return parseBody(result.raw)?.result?.content ?? [];
}

async function readImageChecks(api, imageReady) {
  section("read_image");
  if (!imageReady) {
    console.log("SKIP  read_image checks -- the PNG fixture could not be created");
    return;
  }

  const small = await api.call("read_image", { path: "img/small.png" });
  const smallBlocks = contentBlocks(small);
  const smallImage = smallBlocks[1];
  check(
    "read_image returns a metadata text block and a JPEG image block",
    small.payload?.success === true &&
      data(small).path === "img/small.png" &&
      data(small).mime_type === "image/jpeg" &&
      data(small).original_size?.width === 200 &&
      data(small).original_size?.height === 100 &&
      data(small).returned_size?.width === 200 &&
      data(small).returned_size?.height === 100 &&
      data(small).resized === false &&
      smallBlocks.length === 2 &&
      smallImage?.type === "image" &&
      smallImage?.mimeType === "image/jpeg" &&
      typeof smallImage?.data === "string" &&
      /^[A-Za-z0-9+/]+={0,2}$/.test(smallImage?.data ?? "") &&
      data(small).payload_bytes === smallImage?.data.length,
    small.text.slice(0, 300),
  );

  const wide = await api.call("read_image", { path: "img/wide.png", max_dimension: 400 });
  check(
    "max_dimension scales the long side down and keeps the aspect ratio",
    wide.payload?.success === true &&
      data(wide).original_size?.width === 800 &&
      data(wide).original_size?.height === 400 &&
      data(wide).returned_size?.width === 400 &&
      data(wide).returned_size?.height === 200 &&
      data(wide).resized === true &&
      data(wide).max_dimension === 400,
    wide.text.slice(0, 300),
  );

  const low = await api.call("read_image", { path: "img/wide.png", max_dimension: 400, quality: 30 });
  const high = await api.call("read_image", { path: "img/wide.png", max_dimension: 400, quality: 95 });
  check(
    "quality changes the size of the payload",
    low.payload?.success === true &&
      high.payload?.success === true &&
      data(low).quality === 30 &&
      data(high).quality === 95 &&
      data(low).payload_bytes < data(high).payload_bytes,
    "low=" + data(low).payload_bytes + " high=" + data(high).payload_bytes,
  );

  const text = await api.call("read_image", { path: "lit.txt" });
  check("a text file is refused", text.isError && errCode(text) === "unsupported_format", text.text.slice(0, 240));

  const dir = await api.call("read_image", { path: "src" });
  check("a directory is refused", dir.isError && errCode(dir) === "not_a_file", dir.text.slice(0, 240));

  const missing = await api.call("read_image", { path: "img/nope.png" });
  check("a missing file is refused", missing.isError && errCode(missing) === "not_found", missing.text.slice(0, 240));

  const huge = await api.call("read_image", { path: "img/huge.png" });
  check("a file above 20 MB is refused", huge.isError && errCode(huge) === "file_too_large", huge.text.slice(0, 240));

  const outside = await api.call("read_image", { path: "../README.md" });
  check("a path outside the workspace is refused", outside.isError && errCode(outside) === "outside_workspace", outside.text.slice(0, 240));

  const schema = await api.call("read_image", { path: "img/small.png", max_dimension: 100 });
  check(
    "the schema rejects max_dimension below 256",
    schema.isError === true && /-32602/.test(schema.text),
    schema.text.slice(0, 240),
  );
}

// ------------------------------------------------------------------ conversation ids

function lastAuditEntry() {
  try {
    const lines = readFileSync(join(fixture, "logs", "destructive.log"), "utf8")
      .split(/\r?\n/)
      .filter((line) => line.trim() !== "");
    return lines.length === 0 ? null : JSON.parse(lines[lines.length - 1]);
  } catch {
    return null;
  }
}

async function conversationChecks(api, state, child) {
  section("get_id and conversation ids");

  const first = await api.call("get_id", {});
  const second = await api.call("get_id", {});
  const id = first.payload?.data?.id;
  check(
    "get_id issues a new id on every call",
    first.payload?.success === true &&
      second.payload?.success === true &&
      typeof id === "string" &&
      /^[A-Za-z0-9_-]{4,64}$/.test(id) &&
      id !== second.payload?.data?.id,
    first.text.slice(0, 240),
  );
  check(
    "get_id tells the model how to use the id",
    typeof first.payload?.data?.usage === "string" && first.payload?.data?.usage.includes("id"),
    first.text.slice(0, 240),
  );

  const echo = await api.call("get_id", { id });
  check(
    "get_id returns an id it was given unchanged",
    echo.payload?.success === true && echo.payload?.data?.id === id && echo.payload?.data?.reused === true,
    echo.text.slice(0, 240),
  );

  const withId = await api.call("read_file", { path: "src/a.ts", id });
  const withIdLine = lastLine(state, 'tool="read_file"');
  check(
    "a call with an id succeeds and the id is logged",
    withId.payload?.success === true && withIdLine.includes('id="' + id + '"'),
    withIdLine.slice(0, 300),
  );
  check("the first use of an id is announced", state.stderr.includes("conversation first seen id=" + id), "");

  const shell = await api.call("run_powershell", { command: "Write-Output ok", id });
  const shellLine = lastLine(state, 'tool="run_powershell"');
  check(
    "run_powershell accepts the id too",
    shell.text.includes("exit_code: 0") && shellLine.includes('id="' + id + '"'),
    shellLine.slice(0, 300),
  );

  const without = await api.call("read_file", { path: "src/a.ts" });
  const withoutLine = lastLine(state, 'tool="read_file"');
  check(
    "a call without an id still works and is marked missing",
    without.payload?.success === true && withoutLine.includes('id="(missing)"'),
    withoutLine.slice(0, 300),
  );

  const weird = await api.call("read_file", { path: "src/a.ts", id: "my id!" });
  const weirdLine = lastLine(state, 'tool="read_file"');
  check(
    "a malformed id is cleaned instead of rejected",
    weird.payload?.success === true && weirdLine.includes('id="my_id_"') && weirdLine.includes("id_sanitized=true"),
    weirdLine.slice(0, 300),
  );

  const del = api.call("apply_patch", { patch: patch(["*** Delete File: conv-delete.txt"]), id });
  const prompted = await waitForPrompt(state);
  child.stdin.write("yes\n");
  const deleted = await del;
  const audit = lastAuditEntry();
  check(
    "a confirmed delete records the conversation id in the audit log",
    prompted && deleted.payload?.success === true && audit?.conversation_id === id,
    JSON.stringify(audit).slice(0, 300),
  );
}

// ------------------------------------------------------------------ diagnostics

function lastLine(state, needle) {
  const lines = state.stderr.split(/\r?\n/).filter((line) => line.includes(needle));
  return lines.length > 0 ? lines[lines.length - 1] : "";
}

async function diagnosticsChecks(state, base) {
  section("diagnostic log");

  const initLine = lastLine(state, "mcp request method=initialize");
  check(
    "initialize is logged with clientInfo",
    initLine.includes('client="harness-test"/"1.0.0"') && initLine.includes('protocol="2025-06-18"'),
    initLine.slice(0, 300),
  );

  const toolLine = lastLine(state, "mcp request method=tools/call");
  check("tools/call is logged with the tool name", toolLine.includes('tool="'), toolLine.slice(0, 300));

  await fetch(base + "/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: "Bearer " + token,
      "user-agent": "diag-probe/1.0",
      "x-goog-test-header": "probe-value",
      "x-goog-api-key": "must-not-appear",
      cookie: "session=must-not-appear",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 9999, method: "tools/list" }),
  });
  await sleep(300);

  const headerLine = lastLine(state, "mcp request method=tools/list");
  check(
    "safe headers are logged",
    headerLine.includes('x-goog-test-header="probe-value"') && headerLine.includes("user-agent="),
    headerLine.slice(0, 400),
  );
  check(
    "credentials and cookies are never logged",
    !headerLine.includes("must-not-appear") &&
      !/authorization|cookie/i.test(headerLine) &&
      !state.stderr.includes(token),
    headerLine.slice(0, 400),
  );
}

// ------------------------------------------------------------------ web channel

async function webChecks() {
  section("apply_patch on the web confirmation channel");

  const { child, base } = await startInstance({ MCP_CONFIRM_CHANNEL: "web" });
  const api = createClient(base);
  try {
    await api.init();
    const health = await (await fetch(base + "/healthz")).json();
    check("forced web channel is reported", health.confirm_channel === "web", JSON.stringify(health));

    const deletePatch = patch(["*** Delete File: web-delete.txt"]);
    const held = await api.call("apply_patch", { patch: deletePatch });
    const id = held.payload?.confirmation_id;
    check(
      "delete returns a confirmation link",
      held.payload?.status === "confirmation_required" &&
        typeof id === "string" &&
        typeof held.payload?.confirmation_url === "string" &&
        existsSync(join(fixture, "web-delete.txt")),
      held.text.slice(0, 300),
    );

    const unapproved = await api.call("apply_patch", { patch: deletePatch, confirmation_id: id ?? "missing" });
    check(
      "unapproved confirmation_id is rejected",
      unapproved.isError && errCode(unapproved) === "invalid_confirmation" && existsSync(join(fixture, "web-delete.txt")),
      unapproved.text.slice(0, 240),
    );

    const approve = (password) =>
      fetch(base + "/confirm/" + id, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ password }).toString(),
        redirect: "manual",
      });
    const wrong = await approve(token + "x");
    check("approval with a wrong password -> 401", wrong.status === 401, "got " + wrong.status);
    const approved = await approve(token);
    check("approval with the master token -> 200", approved.status === 200, "got " + approved.status);

    const other = await api.call("apply_patch", {
      patch: patch(["*** Delete File: web-delete2.txt"]),
      confirmation_id: id,
    });
    check(
      "confirmation_id is bound to its own patch",
      other.isError && errCode(other) === "invalid_confirmation" && existsSync(join(fixture, "web-delete2.txt")),
      other.text.slice(0, 240),
    );

    const executed = await api.call("apply_patch", { patch: deletePatch, confirmation_id: id });
    check(
      "approved patch is applied",
      executed.payload?.success === true && !existsSync(join(fixture, "web-delete.txt")),
      executed.text.slice(0, 240),
    );

    const reuse = await api.call("apply_patch", { patch: deletePatch, confirmation_id: id });
    check("confirmation_id is single use", reuse.isError && errCode(reuse) === "invalid_confirmation", reuse.text.slice(0, 240));
  } finally {
    child.stdin.end();
    child.kill();
  }
}

// ------------------------------------------------------------------ running service

async function liveCheck() {
  section("running service");

  const base = "http://127.0.0.1:" + (process.env.MCP_PORT ?? "8080");
  try {
    const response = await fetch(base + "/healthz");
    if (!response.ok) throw new Error("health " + response.status);
  } catch {
    console.log("SKIP  running service is not reachable on " + base);
    return;
  }

  const api = createClient(base);
  await api.init();
  const names = (await api.listTools()).map((item) => item.name).sort().join(",");
  check(
    "the running service exposes every tool",
    names === "apply_patch,get_id,get_workspace_info,git_inspect,glob,grep,list_directory,read_file,read_image,read_process_output,run_powershell,start_process,stop_process,subagent_cancel,subagent_check,subagent_create,write_file",
    names,
  );
}

// ------------------------------------------------------------------ main

let junctionReady = false;
let gitReady = false;
let imageReady = false;
try {
  const built = buildFixture();
  junctionReady = built.junctionReady;
  gitReady = built.gitReady;
  imageReady = built.imageReady;

  const { child, state, base } = await startInstance({ MCP_CONFIRM_CHANNEL: "console", MCP_CONFIRM_TIMEOUT_MS: "8000" });
  const api = createClient(base);
  try {
    await api.init();

    section("tool list");
    const tools = await api.listTools();
    const names = tools.map((item) => item.name).sort().join(",");
    check(
      "tools/list exposes every tool",
      names === "apply_patch,get_id,get_workspace_info,git_inspect,glob,grep,list_directory,read_file,read_image,read_process_output,run_powershell,start_process,stop_process,subagent_cancel,subagent_check,subagent_create,write_file",
      names,
    );
    const described = tools
      .filter((item) => item.name !== "run_powershell")
      .every(
        (item) =>
          typeof item.description === "string" &&
          item.description.length > 80 &&
          !/[\u4e00-\u9fff]/.test(item.description),
      );
    check(
      "new tool descriptions are English",
      described,
      tools.map((item) => item.name + ":" + String(item.description ?? "").length).join(" "),
    );

    await runSection("read_file", () => readFileChecks(api, junctionReady));
    await runSection("grep", () => grepChecks(api));
    await runSection("glob", () => globChecks(api));
    await runSection("list_directory", () => listChecks(api, junctionReady));
    await runSection("apply_patch", () => patchChecks(api, state, child));
    await runSection("write_file", () => writeFileChecks(api));
    await runSection("git_inspect", () => gitChecks(api, gitReady));
    await runSection("background processes", () => processChecks(api));
    await runSection("workspace info", () => workspaceInfoChecks(api, gitReady));
    await runSection("subagent tools", () => subagentChecks(api));
    await runSection("subagent retention", () => retentionChecks());
    await runSection("run_powershell output", () => shellOutputChecks(api));
    await runSection("read_image", () => readImageChecks(api, imageReady));
    await runSection("conversation ids", () => conversationChecks(api, state, child));
    await runSection("diagnostics", () => diagnosticsChecks(state, base));
  } finally {
    child.stdin.end();
    child.kill();
  }

  await runSection("web channel", () => webChecks());
  await runSection("running service", () => liveCheck());
} catch (error) {
  failures += 1;
  console.log("FAIL  test run crashed -- " + (error instanceof Error ? (error.stack ?? error.message) : String(error)));
} finally {
  removeFixture();
  check("the junction target survived cleanup", existsSync(join(outsideTarget, "config.ts")), outsideTarget);
}

console.log(
  failures === 0
    ? "\nAll " + checks + " harness checks passed."
    : "\n" + failures + " of " + checks + " harness checks failed.",
);
process.exit(failures === 0 ? 0 : 1);
