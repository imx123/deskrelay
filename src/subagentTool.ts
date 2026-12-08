import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { CHILD_ENV } from "./childProcess.js";
import { log } from "./log.js";
import { resolveWorkingDirectory } from "./powershell.js";
import { claudeBinaryProblem, isValidModelId, listConfiguredModels, resolveClaudeBinary } from "./subagentShared.js";
import {
  type SubagentBackend,
  type SubagentEffort,
  type SubagentMeta,
  type SubagentMode,
} from "./subagentWorker.js";
import { toFailure, toPosix } from "./toolCommon.js";
import { fail, failWith, ok, type ToolResult } from "./toolResult.js";

const DEFAULT_EFFORT: SubagentEffort = "high";
const MAX_CONCURRENT_SUBAGENTS = 6;
const MAX_RETURN_CHARS = 16_000;

const MODULE_DIR = dirname(fileURLToPath(import.meta.url));
const WORKER_SCRIPT = resolve(MODULE_DIR, "subagentWorker.js");

function tasksRootDir(): string {
  return join(process.cwd(), "logs", "subagent-tasks");
}

function isPidAlive(pid: number | undefined): boolean {
  if (pid === undefined || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    // EPERM means process exists but owned by another user/elevation
    return code === "EPERM";
  }
}

function killPidTree(pid: number): Promise<void> {
  return new Promise((resolveKill) => {
    if (process.platform === "win32") {
      const killer = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], {
        windowsHide: true,
        stdio: "ignore",
      });
      killer.on("error", () => resolveKill());
      killer.on("close", () => resolveKill());
    } else {
      try {
        process.kill(-pid, "SIGTERM");
      } catch {
        try {
          process.kill(pid, "SIGTERM");
        } catch {
          /* ignore */
        }
      }
      resolveKill();
    }
  });
}

async function writeMetaAtomic(metaPath: string, meta: SubagentMeta): Promise<void> {
  const tmpPath = `${metaPath}.tmp.${process.pid}`;
  await writeFile(tmpPath, JSON.stringify(meta, null, 2), "utf-8");
  await rename(tmpPath, metaPath);
}

async function readAndReconcileMeta(taskDir: string): Promise<SubagentMeta | null> {
  const metaPath = join(taskDir, "meta.json");
  try {
    const raw = await readFile(metaPath, "utf-8");
    const meta = JSON.parse(raw) as SubagentMeta;

    if (meta.status === "starting" || meta.status === "running") {
      const workerAlive = isPidAlive(meta.worker_pid);
      const childAlive = isPidAlive(meta.child_pid);
      // Grace period of 5s for starting processes before declaring dead
      const ageMs = Date.now() - meta.created_at;
      if (!workerAlive && !childAlive && ageMs > 5_000) {
        meta.status = "failed";
        meta.finished_at = meta.finished_at ?? Date.now();
        meta.exit_code = meta.exit_code ?? -1;
        meta.error = meta.error ?? "Worker process exited unexpectedly before updating status.";
        await writeMetaAtomic(metaPath, meta).catch(() => {});
      }
    }
    return meta;
  } catch {
    return null;
  }
}

async function listAllMetas(): Promise<SubagentMeta[]> {
  const root = tasksRootDir();
  if (!existsSync(root)) return [];
  const entries = await readdir(root, { withFileTypes: true });
  const metas: SubagentMeta[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith("sa-")) continue;
    const meta = await readAndReconcileMeta(join(root, entry.name));
    if (meta) metas.push(meta);
  }
  metas.sort((a, b) => b.created_at - a.created_at);
  return metas;
}

function buildPrompt(args: {
  objective: string;
  mode: SubagentMode;
  target_files?: string[];
  verify_command?: string;
}): string {
  const lines = [
    "You are a focused engineering worker executing a delegated task.",
    `Mode: ${args.mode}`,
    "",
    "## Objective",
    args.objective,
  ];
  if (args.target_files && args.target_files.length > 0) {
    lines.push("", "## Target Files / Scope", ...args.target_files.map((f) => `- ${f}`));
  }
  if (args.mode === "read_only") {
    lines.push(
      "",
      "## Constraints",
      "- Do NOT modify any files or run shell commands.",
      "- Provide concrete file paths, line numbers, and actionable findings in your final response.",
    );
  } else {
    lines.push(
      "",
      "## Constraints",
      "- Implement the requested changes cleanly within the workspace directory.",
      args.verify_command
        ? `- Before finishing, run \`${args.verify_command}\` and fix any errors until it passes.`
        : "- Verify your changes compile/pass basic checks before finishing.",
      "- End with a concise summary of modified files and verification results.",
    );
  }
  return lines.join("\n");
}

export async function subagentCreateTool(args: {
  objective: string;
  cwd: string;
  backend?: SubagentBackend;
  mode?: SubagentMode;
  model?: string;
  effort?: SubagentEffort;
  target_files?: string[];
  verify_command?: string;
  timeout_minutes?: number;
  id?: string;
}): Promise<ToolResult> {
  try {
    const existing = await listAllMetas();
    const runningCount = existing.filter((m) => m.status === "starting" || m.status === "running").length;
    if (runningCount >= MAX_CONCURRENT_SUBAGENTS) {
      return fail(
        "too_many_tasks",
        `Already running ${runningCount} subagent tasks (limit ${MAX_CONCURRENT_SUBAGENTS}).`,
      );
    }

    const cwd = await resolveWorkingDirectory(args.cwd);
    const backend: SubagentBackend = args.backend ?? "claude_code";
    const mode: SubagentMode = args.mode ?? "read_only";
    const model = args.model?.trim() ?? "";
    if (model === "") {
      const availableModels = listConfiguredModels();
      return failWith(
        "model_required",
        "model is required. Models configured for Claude Code on this host: " +
          (availableModels.length > 0
            ? availableModels.join(", ")
            : "(none found in ~/.claude/settings.json, .claude/settings.json or the environment)"),
        { available_models: availableModels },
      );
    }
    if (!isValidModelId(model)) {
      return fail(
        "invalid_argument",
        "model may only contain letters, digits and the characters . _ - [ ] / : (no spaces, quotes or shell metacharacters).",
      );
    }
    const claudeBin = resolveClaudeBinary();
    if (claudeBin === null) {
      return fail(
        "backend_unavailable",
        claudeBinaryProblem() + " subagent_create never falls back to a shell launcher.",
      );
    }
    const effort: SubagentEffort = args.effort ?? DEFAULT_EFFORT;
    const timeoutMinutes = Math.min(Math.max(args.timeout_minutes ?? 15, 1), 45);
    const taskId = "sa-" + randomBytes(5).toString("hex");

    const taskDir = join(tasksRootDir(), taskId);
    await mkdir(taskDir, { recursive: true });

    const metaPath = join(taskDir, "meta.json");
    const promptPath = join(taskDir, "prompt.txt");
    const stdoutPath = join(taskDir, "stdout.log");
    const stderrPath = join(taskDir, "stderr.log");

    const promptText = buildPrompt({
      objective: args.objective,
      mode,
      target_files: args.target_files,
      verify_command: args.verify_command,
    });

    const meta: SubagentMeta = {
      task_id: taskId,
      status: "starting",
      backend,
      mode,
      model,
      effort,
      cwd,
      timeout_minutes: timeoutMinutes,
      created_at: Date.now(),
      exit_code: null,
    };

    await writeFile(promptPath, promptText, "utf-8");
    await writeFile(stdoutPath, "", "utf-8");
    await writeFile(stderrPath, "", "utf-8");
    await writeMetaAtomic(metaPath, meta);

    const worker = spawn(process.execPath, [WORKER_SCRIPT, taskDir], {
      cwd: process.cwd(),
      // CHILD_ENV strips every MCP_* variable; the worker needs this one to find the CLI.
      env: { ...CHILD_ENV, MCP_CLAUDE_BIN: claudeBin },
      detached: true,
      windowsHide: true,
      stdio: "ignore",
    });

    if (worker.pid !== undefined) {
      meta.worker_pid = worker.pid;
      await writeMetaAtomic(metaPath, meta);
    }

    worker.unref();

    log(
      "info",
      `subagent ${taskId} spawned detached worker_pid=${worker.pid ?? "unknown"} backend=${backend} mode=${mode} model=${model} effort=${effort} cwd=${cwd}`,
    );

    return ok({
      task_id: taskId,
      status: "running",
      detached: true,
      backend,
      mode,
      model,
      effort,
      cwd: toPosix(cwd),
      worker_pid: worker.pid ?? null,
      task_dir: toPosix(taskDir),
      output_file: toPosix(stdoutPath),
    });
  } catch (error) {
    return toFailure(error);
  }
}

export async function subagentCheckTool(args: {
  task_id?: string;
  limit?: number;
  id?: string;
}): Promise<ToolResult> {
  try {
    // If task_id is omitted, return a summary list of recent subagent tasks
    if (!args.task_id || args.task_id.trim() === "") {
      const limit = Math.min(Math.max(args.limit ?? 15, 1), 50);
      const metas = await listAllMetas();
      const items = metas.slice(0, limit).map((m) => ({
        task_id: m.task_id,
        status: m.status,
        backend: m.backend,
        mode: m.mode,
        model: m.model,
        effort: m.effort,
        cwd: toPosix(m.cwd),
        elapsed_seconds: Math.round(((m.finished_at ?? Date.now()) - m.created_at) / 1000),
        exit_code: m.exit_code,
      }));
      return ok({
        total: metas.length,
        running: metas.filter((m) => m.status === "starting" || m.status === "running").length,
        tasks: items,
      });
    }

    const taskId = args.task_id.trim();
    if (!/^sa-[a-f0-9]{10}$/.test(taskId)) {
      return fail("invalid_argument", `Invalid task_id format: ${taskId}`);
    }

    const taskDir = join(tasksRootDir(), taskId);
    const meta = await readAndReconcileMeta(taskDir);
    if (!meta) {
      return fail("not_found", `Unknown subagent task_id: ${taskId}`);
    }

    const stdoutPath = join(taskDir, "stdout.log");
    const stderrPath = join(taskDir, "stderr.log");

    const stdout = existsSync(stdoutPath) ? await readFile(stdoutPath, "utf-8") : "";
    const stderr = existsSync(stderrPath) ? await readFile(stderrPath, "utf-8") : "";
    const elapsedSec = Math.round(((meta.finished_at ?? Date.now()) - meta.created_at) / 1000);

    if (meta.status === "starting" || meta.status === "running") {
      return ok({
        task_id: meta.task_id,
        status: meta.status,
        backend: meta.backend,
        mode: meta.mode,
        model: meta.model,
        effort: meta.effort,
        worker_pid: meta.worker_pid ?? null,
        child_pid: meta.child_pid ?? null,
        elapsed_seconds: elapsedSec,
        stdout_bytes: Buffer.byteLength(stdout, "utf-8"),
        tail_stdout: stdout.slice(-3000),
        tail_stderr: stderr.slice(-1000),
      });
    }

    let gitSummary: string | null = null;
    if (meta.mode === "implement" && existsSync(meta.cwd)) {
      gitSummary = await new Promise<string | null>((resolveGit) => {
        const g = spawn("git", ["status", "--short"], {
          cwd: meta.cwd,
          env: CHILD_ENV,
          windowsHide: true,
        });
        let out = "";
        g.stdout.on("data", (d: Buffer) => (out += d.toString("utf-8")));
        g.on("error", () => resolveGit(null));
        g.on("close", (code) => resolveGit(code === 0 ? out.trim() || "(clean)" : null));
      });
    }

    const truncated = stdout.length > MAX_RETURN_CHARS;
    return ok(
      {
        task_id: meta.task_id,
        status: meta.status,
        backend: meta.backend,
        mode: meta.mode,
        model: meta.model,
        effort: meta.effort,
        exit_code: meta.exit_code,
        elapsed_seconds: elapsedSec,
        git_status: gitSummary,
        output_file: toPosix(stdoutPath),
        result: truncated
          ? stdout.slice(0, MAX_RETURN_CHARS) +
            "\n...[truncated, read output_file for full text]"
          : stdout,
        stderr: stderr.trim() || null,
        error: meta.error ?? null,
      },
      { truncated },
    );
  } catch (error) {
    return toFailure(error);
  }
}

export async function subagentCancelTool(args: { task_id: string; id?: string }): Promise<ToolResult> {
  try {
    const taskId = args.task_id.trim();
    if (!/^sa-[a-f0-9]{10}$/.test(taskId)) {
      return fail("invalid_argument", `Invalid task_id format: ${taskId}`);
    }

    const taskDir = join(tasksRootDir(), taskId);
    const meta = await readAndReconcileMeta(taskDir);
    if (!meta) {
      return fail("not_found", `Unknown subagent task_id: ${taskId}`);
    }

    const wasRunning = meta.status === "starting" || meta.status === "running";
    if (wasRunning) {
      meta.status = "cancelled";
      meta.finished_at = Date.now();
      await writeMetaAtomic(join(taskDir, "meta.json"), meta);

      if (meta.child_pid !== undefined && isPidAlive(meta.child_pid)) {
        await killPidTree(meta.child_pid);
      }
      if (meta.worker_pid !== undefined && isPidAlive(meta.worker_pid)) {
        await killPidTree(meta.worker_pid);
      }
      log("info", `subagent ${taskId} cancelled`);
    }

    return ok({
      task_id: meta.task_id,
      was_running: wasRunning,
      status: meta.status,
      exit_code: meta.exit_code,
    });
  } catch (error) {
    return toFailure(error);
  }
}
