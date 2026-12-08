import { spawn } from "node:child_process";
import { createWriteStream } from "node:fs";
import { readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { CHILD_ENV, killTree } from "./childProcess.js";
import { claudeBinaryProblem, isValidModelId, resolveClaudeBinary } from "./subagentShared.js";

export type SubagentBackend = "claude_code";
export type SubagentMode = "read_only" | "implement";
export type SubagentEffort = "low" | "medium" | "high" | "xhigh" | "max";
export type SubagentStatus = "starting" | "running" | "completed" | "failed" | "timed_out" | "cancelled";

export interface SubagentMeta {
  task_id: string;
  status: SubagentStatus;
  backend: SubagentBackend;
  mode: SubagentMode;
  model: string;
  effort: SubagentEffort;
  cwd: string;
  timeout_minutes: number;
  created_at: number;
  started_at?: number;
  finished_at?: number;
  worker_pid?: number;
  child_pid?: number;
  exit_code: number | null;
  error?: string;
}

async function writeMetaAtomic(metaPath: string, meta: SubagentMeta): Promise<void> {
  const tmpPath = `${metaPath}.tmp.${process.pid}`;
  await writeFile(tmpPath, JSON.stringify(meta, null, 2), "utf-8");
  await rename(tmpPath, metaPath);
}

/** Records the refusal in meta.json and stops before any process is started. */
async function failEarly(metaPath: string, meta: SubagentMeta, message: string): Promise<void> {
  meta.status = "failed";
  meta.finished_at = Date.now();
  meta.exit_code = -1;
  meta.error = message;
  await writeMetaAtomic(metaPath, meta);
  process.exit(0);
}

async function runWorker(): Promise<void> {
  const taskDir = process.argv[2];
  if (!taskDir) {
    process.exit(2);
  }

  const metaPath = join(taskDir, "meta.json");
  const promptPath = join(taskDir, "prompt.txt");
  const stdoutPath = join(taskDir, "stdout.log");
  const stderrPath = join(taskDir, "stderr.log");

  const rawMeta = await readFile(metaPath, "utf-8");
  const meta = JSON.parse(rawMeta) as SubagentMeta;
  const promptText = await readFile(promptPath, "utf-8");

  if (typeof meta.model !== "string" || meta.model.trim() === "") {
    await failEarly(metaPath, meta, "Refusing to start: no model was recorded for this task.");
    return;
  }

  if (!isValidModelId(meta.model)) {
    await failEarly(metaPath, meta, "Refusing to start: model id " + JSON.stringify(meta.model) + " contains unsupported characters.");
    return;
  }

  const claudeBin = resolveClaudeBinary();
  if (claudeBin === null) {
    await failEarly(metaPath, meta, "Refusing to start: " + claudeBinaryProblem());
    return;
  }

  meta.worker_pid = process.pid;
  meta.started_at = Date.now();
  meta.status = "running";
  await writeMetaAtomic(metaPath, meta);

  const allowedTools =
    meta.mode === "read_only"
      ? "Read,Glob,Grep,TodoWrite"
      : "Read,Write,Edit,MultiEdit,Glob,Grep,Bash,TodoWrite";

  const cliArgs = [
    "-p",
    "--model",
    meta.model,
    "--effort",
    meta.effort,
    "--output-format",
    "text",
    "--permission-mode",
    meta.mode === "read_only" ? "default" : "acceptEdits",
    "--allowedTools",
    allowedTools,
    "--strict-mcp-config",
    "--disable-slash-commands",
    "--add-dir",
    meta.cwd,
  ];

  const outStream = createWriteStream(stdoutPath, { flags: "a", encoding: "utf-8" });
  const errStream = createWriteStream(stderrPath, { flags: "a", encoding: "utf-8" });

  let timedOut = false;

  // Align Claude Code's auto-compact window with whether the requested model ID carries a [1M] suffix,
  // so a 200K model never overflows because settings.json sets a 1M window for another model.
  const childEnv: NodeJS.ProcessEnv = {
    ...CHILD_ENV,
    CLAUDE_CODE_AUTO_COMPACT_WINDOW: /\[1m\]/i.test(meta.model) ? "1000000" : "200000",
  };
  const child = spawn(claudeBin, cliArgs, {
    cwd: meta.cwd,
    env: childEnv,
    windowsHide: true,
    stdio: ["pipe", "pipe", "pipe"],
  });

  if (child.pid !== undefined) {
    meta.child_pid = child.pid;
    await writeMetaAtomic(metaPath, meta);
  }

  child.stdin.write(promptText, "utf-8");
  child.stdin.end();

  child.stdout.pipe(outStream);
  child.stderr.pipe(errStream);

  const ttlMs = Math.min(Math.max(meta.timeout_minutes * 60_000, 60_000), 45 * 60_000);
  const timer = setTimeout(() => {
    timedOut = true;
    errStream.write(`\n[subagent_worker] Timeout (${meta.timeout_minutes}m) reached, killing process tree.\n`);
    killTree(child);
  }, ttlMs);

  const finish = async (code: number | null, errMessage?: string) => {
    clearTimeout(timer);
    await new Promise<void>((r) => outStream.end(() => r()));
    await new Promise<void>((r) => errStream.end(() => r()));

    // Re-read meta in case external cancel updated it
    try {
      const latest = JSON.parse(await readFile(metaPath, "utf-8")) as SubagentMeta;
      if (latest.status === "cancelled") {
        latest.finished_at = latest.finished_at ?? Date.now();
        latest.exit_code = code ?? latest.exit_code;
        await writeMetaAtomic(metaPath, latest);
        process.exit(0);
      }
    } catch {
      /* ignore */
    }

    meta.exit_code = code ?? -1;
    meta.finished_at = Date.now();
    if (errMessage) {
      meta.error = errMessage;
    }
    if (timedOut) {
      meta.status = "timed_out";
    } else if (meta.exit_code === 0) {
      meta.status = "completed";
    } else {
      meta.status = "failed";
    }
    await writeMetaAtomic(metaPath, meta);
    process.exit(0);
  };

  child.on("error", (err) => {
    errStream.write(`\n[spawn_error] ${err.message}\n`);
    void finish(-1, err.message);
  });

  child.on("close", (code) => {
    void finish(code);
  });
}

void runWorker().catch((err: unknown) => {
  process.stderr.write(`[subagent_worker fatal] ${(err as Error).stack ?? String(err)}\n`);
  process.exit(1);
});
