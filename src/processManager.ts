import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { CHILD_ENV, killTree } from "./childProcess.js";
import { config } from "./config.js";
import { findDestructiveMatch } from "./confirm.js";
import { normalizeConversationId } from "./conversation.js";
import { detectConsoleEncoding } from "./encoding.js";
import { log } from "./log.js";
import { resolveWorkingDirectory, stripAnsi } from "./powershell.js";
import { fail, ok, type ToolResult } from "./toolResult.js";
import { toFailure, toPosix } from "./toolCommon.js";

export const MAX_CONCURRENT_PROCESSES = 8;
const MAX_RETAINED_TASKS = 32;
const MAX_BUFFER_CHARS = 256 * 1024;
const DEFAULT_TTL_MINUTES = 30;
const MIN_TTL_MINUTES = 1;
const MAX_TTL_MINUTES = 120;
const COMMAND_PREVIEW_CHARS = 160;
const EXITED_TASK_TTL_MS = 60 * 60_000;

/**
 * Decodes child output chunk by chunk: strict UTF-8 first, and once that fails the
 * console code page, which is what pwsh writes when its output is redirected.
 */
class StreamDecoder {
  private decoder: TextDecoder;
  private fallback = false;

  constructor(private readonly fallbackLabel: string | undefined) {
    this.decoder = new TextDecoder("utf-8", { fatal: true });
  }

  write(chunk: Buffer): string {
    if (!this.fallback) {
      try {
        return this.decoder.decode(chunk, { stream: true });
      } catch {
        this.fallback = true;
        this.decoder = this.fallbackDecoder();
        return this.decoder.decode(chunk, { stream: true });
      }
    }
    return this.decoder.decode(chunk, { stream: true });
  }

  end(): string {
    try {
      return this.decoder.decode();
    } catch {
      return "";
    }
  }

  private fallbackDecoder(): TextDecoder {
    try {
      return new TextDecoder(this.fallbackLabel ?? "utf-8");
    } catch {
      return new TextDecoder("utf-8");
    }
  }
}

interface ManagedProcess {
  taskId: string;
  command: string;
  cwd: string;
  conversationId?: string;
  child: ChildProcess;
  startedAt: number;
  exitedAt?: number;
  exitCode: number | null;
  signal: string | null;
  /** The most recent output; baseOffset counts the characters dropped before it. */
  buffer: string;
  baseOffset: number;
  ttlMinutes: number;
  ttlExpired: boolean;
  stopRequested: boolean;
  timer?: NodeJS.Timeout;
  out: StreamDecoder;
  err: StreamDecoder;
}

/** Module-level, so tasks outlive the per-request server instances of stateless mode. */
const tasks = new Map<string, ManagedProcess>();

function appendOutput(task: ManagedProcess, text: string): void {
  const clean = stripAnsi(text);
  if (clean === "") return;
  task.buffer += clean;
  if (task.buffer.length > MAX_BUFFER_CHARS) {
    const drop = task.buffer.length - MAX_BUFFER_CHARS;
    task.buffer = task.buffer.slice(drop);
    task.baseOffset += drop;
  }
}

function preview(command: string): string {
  const flat = command.replace(/\s+/g, " ").trim();
  return flat.length > COMMAND_PREVIEW_CHARS ? flat.slice(0, COMMAND_PREVIEW_CHARS) + "..." : flat;
}

function countRunning(): number {
  let count = 0;
  for (const task of tasks.values()) if (task.exitedAt === undefined) count += 1;
  return count;
}

/** Finished tasks are kept for reading, but not forever and never without a bound. */
function pruneTasks(): void {
  const now = Date.now();
  for (const [taskId, task] of tasks) {
    if (task.exitedAt !== undefined && now - task.exitedAt > EXITED_TASK_TTL_MS) tasks.delete(taskId);
  }
  while (tasks.size > MAX_RETAINED_TASKS) {
    let oldestId: string | undefined;
    let oldestAt = Number.POSITIVE_INFINITY;
    for (const [taskId, task] of tasks) {
      if (task.exitedAt !== undefined && task.exitedAt < oldestAt) {
        oldestAt = task.exitedAt;
        oldestId = taskId;
      }
    }
    if (oldestId === undefined) break;
    tasks.delete(oldestId);
  }
}

export interface StartProcessArgs {
  command: string;
  cwd?: string;
  ttl_minutes?: number;
  id?: string;
}

export async function startProcessTool(args: StartProcessArgs): Promise<ToolResult> {
  try {
    const match = findDestructiveMatch(args.command);
    if (match !== undefined) {
      return fail(
        "destructive_blocked",
        "Command matched destructive rule (" + match + "). Run it via run_powershell so the user can confirm it.",
      );
    }

    pruneTasks();
    if (countRunning() >= MAX_CONCURRENT_PROCESSES) {
      return fail(
        "too_many_processes",
        "Limit of " + MAX_CONCURRENT_PROCESSES + " concurrent background processes reached. Stop one with stop_process first.",
      );
    }

    let cwd: string;
    try {
      cwd = await resolveWorkingDirectory(args.cwd);
    } catch (error) {
      return fail("invalid_cwd", error instanceof Error ? error.message : String(error));
    }

    const ttlMinutes = Math.min(Math.max(args.ttl_minutes ?? DEFAULT_TTL_MINUTES, MIN_TTL_MINUTES), MAX_TTL_MINUTES);
    const taskId = "bg-" + randomBytes(6).toString("hex");
    const conversationId = normalizeConversationId(args.id).id;
    const fallbackLabel = await detectConsoleEncoding();
    const encoded = Buffer.from(args.command, "utf16le").toString("base64");

    const child = spawn(
      config.pwshPath,
      ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded],
      { cwd, env: CHILD_ENV, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] },
    );

    const task: ManagedProcess = {
      taskId,
      command: args.command,
      cwd,
      ...(conversationId === undefined ? {} : { conversationId }),
      child,
      startedAt: Date.now(),
      exitCode: null,
      signal: null,
      buffer: "",
      baseOffset: 0,
      ttlMinutes,
      ttlExpired: false,
      stopRequested: false,
      out: new StreamDecoder(fallbackLabel),
      err: new StreamDecoder(fallbackLabel),
    };

    // Handlers are attached before anything is awaited, so a process that exits
    // immediately is still seen to exit.
    let spawnFailed: Error | undefined;
    let signalReady: () => void = () => {};
    const ready = new Promise<void>((resolveReady) => {
      signalReady = resolveReady;
    });
    const guard = setTimeout(() => signalReady(), 5_000);
    guard.unref();

    const finish = (code: number | null, signal: string | null): void => {
      if (task.exitedAt !== undefined) return;
      task.exitCode = code;
      task.signal = signal;
      task.exitedAt = Date.now();
      if (task.timer !== undefined) clearTimeout(task.timer);
      appendOutput(task, task.out.end());
      appendOutput(task, task.err.end());
    };

    child.stdout?.on("data", (chunk: Buffer) => appendOutput(task, task.out.write(chunk)));
    child.stderr?.on("data", (chunk: Buffer) => appendOutput(task, task.err.write(chunk)));
    child.on("error", (error: Error) => {
      spawnFailed = error;
      appendOutput(task, "\n[process_manager] " + error.message + "\n");
      finish(null, null);
      clearTimeout(guard);
      signalReady();
    });
    child.on("spawn", () => {
      clearTimeout(guard);
      signalReady();
    });
    child.on("close", (code, signal) => {
      clearTimeout(guard);
      finish(code ?? null, signal ?? null);
      signalReady();
    });

    await ready;
    if (spawnFailed !== undefined) {
      return fail("spawn_failed", "Could not start " + config.pwshPath + ": " + spawnFailed.message);
    }

    if (task.exitedAt === undefined) {
      task.timer = setTimeout(() => {
        if (task.exitedAt !== undefined) return;
        task.ttlExpired = true;
        appendOutput(task, "\n[process_manager] TTL of " + ttlMinutes + " minute(s) expired; killing the process tree.\n");
        killTree(child);
      }, ttlMinutes * 60_000);
      task.timer.unref();
    }

    tasks.set(taskId, task);
    log("info", "background process started task=" + taskId + " pid=" + (child.pid ?? "?") + " ttl_minutes=" + ttlMinutes);

    return ok({
      task_id: taskId,
      pid: child.pid ?? null,
      cwd: toPosix(cwd),
      ttl_minutes: ttlMinutes,
      running: task.exitedAt === undefined,
    });
  } catch (error) {
    return toFailure(error);
  }
}

export interface ReadProcessOutputArgs {
  task_id: string;
  offset?: number;
  id?: string;
}

export function readProcessOutputTool(args: ReadProcessOutputArgs): ToolResult {
  const task = tasks.get(args.task_id);
  if (task === undefined) return fail("not_found", "Unknown background task_id: " + args.task_id);

  const requested = args.offset ?? task.baseOffset;
  if (!Number.isInteger(requested) || requested < 0) {
    return fail("invalid_argument", "offset must be a non-negative integer");
  }

  const start = Math.max(requested, task.baseOffset);
  const available = task.buffer.slice(start - task.baseOffset);
  const slice = available.length > config.maxOutputBytes ? available.slice(0, config.maxOutputBytes) : available;

  return ok(
    {
      task_id: task.taskId,
      pid: task.child.pid ?? null,
      running: task.exitedAt === undefined,
      exit_code: task.exitCode,
      signal: task.signal,
      ttl_expired: task.ttlExpired,
      stop_requested: task.stopRequested,
      started_at: new Date(task.startedAt).toISOString(),
      uptime_ms: (task.exitedAt ?? Date.now()) - task.startedAt,
      cwd: toPosix(task.cwd),
      command: preview(task.command),
      command_length: task.command.length,
      dropped_chars: requested < task.baseOffset ? task.baseOffset - requested : 0,
      output: slice,
    },
    { truncated: slice.length < available.length, next_offset: start + slice.length },
  );
}

export interface StopProcessArgs {
  task_id: string;
  id?: string;
}

export function stopProcessTool(args: StopProcessArgs): ToolResult {
  const task = tasks.get(args.task_id);
  if (task === undefined) return fail("not_found", "Unknown background task_id: " + args.task_id);

  const wasRunning = task.exitedAt === undefined;
  if (wasRunning) {
    task.stopRequested = true;
    if (task.timer !== undefined) clearTimeout(task.timer);
    appendOutput(task, "\n[process_manager] stop_process: killing the process tree.\n");
    killTree(task.child);
  }

  return ok({
    task_id: task.taskId,
    was_running: wasRunning,
    running: task.exitedAt === undefined,
    exit_code: task.exitCode,
  });
}

export interface ProcessSummary {
  task_id: string;
  pid: number | null;
  running: boolean;
  exit_code: number | null;
  started_at: string;
  uptime_ms: number;
  command: string;
  conversation_id: string | null;
}

export function listProcesses(): ProcessSummary[] {
  return [...tasks.values()].map((task) => ({
    task_id: task.taskId,
    pid: task.child.pid ?? null,
    running: task.exitedAt === undefined,
    exit_code: task.exitCode,
    started_at: new Date(task.startedAt).toISOString(),
    uptime_ms: (task.exitedAt ?? Date.now()) - task.startedAt,
    command: preview(task.command),
    conversation_id: task.conversationId ?? null,
  }));
}

/** Called when the server shuts down, so no background process outlives it. */
export function cleanupAllProcesses(): void {
  let killed = 0;
  for (const task of tasks.values()) {
    if (task.timer !== undefined) clearTimeout(task.timer);
    if (task.exitedAt === undefined) {
      killTree(task.child);
      killed += 1;
    }
  }
  if (killed > 0) log("info", "background processes killed on shutdown: " + killed);
  tasks.clear();
}
