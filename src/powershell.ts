import { spawn } from "node:child_process";
import { stat } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";
import { CHILD_ENV, killTree } from "./childProcess.js";
import { config } from "./config.js";
import { decodeOutput } from "./encoding.js";

export interface PowerShellRunOptions {
  command: string;
  timeoutMs: number;
  cwd: string;
}

export interface PowerShellRunResult {
  exitCode: number | null;
  signal: string | null;
  timedOut: boolean;
  durationMs: number;
  stdout: string;
  stderr: string;
  truncated: boolean;
  spawnError?: string;
}

// CSI / OSC / two-character escape sequences that PowerShell emits for styled output.
const ANSI_PATTERN = /\u001B(?:[@-Z\\-_]|\[[0-?]*[ -\/]*[@-~]|\][^\u0007]*(?:\u0007|\u001B\\))/g;

export const stripAnsi = (text: string): string => text.replace(ANSI_PATTERN, "");


class BoundedBuffer {
  private readonly chunks: Buffer[] = [];
  private bytes = 0;
  truncated = false;

  constructor(private readonly limit: number) {}

  push(chunk: Buffer): void {
    if (this.bytes >= this.limit) {
      this.truncated = true;
      return;
    }
    const remaining = this.limit - this.bytes;
    if (chunk.length > remaining) {
      this.chunks.push(chunk.subarray(0, remaining));
      this.bytes = this.limit;
      this.truncated = true;
      return;
    }
    this.chunks.push(chunk);
    this.bytes += chunk.length;
  }

  toBuffer(): Buffer {
    return Buffer.concat(this.chunks);
  }
}


function isInside(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/**
 * Resolves the working directory for a call. Without a cwd argument this is the
 * locked default directory; with one it must stay inside that directory while
 * MCP_LOCK_CWD is on.
 */
export async function resolveWorkingDirectory(cwd: string | undefined): Promise<string> {
  const requested = cwd?.trim();
  if (requested !== undefined && requested !== "" && !isAbsolute(requested)) {
    throw new Error(`cwd must be an absolute path (got "${cwd}")`);
  }
  const target = requested === undefined || requested === "" ? config.defaultCwd : resolve(requested);
  if (config.lockCwd && !isInside(config.defaultCwd, target)) {
    throw new Error(
      `cwd is outside the locked working directory (${config.defaultCwd}). Set MCP_LOCK_CWD=0 to allow other directories.`,
    );
  }
  const info = await stat(target);
  if (!info.isDirectory()) throw new Error(`cwd is not a directory: ${target}`);
  return target;
}

/**
 * Runs a PowerShell script in a fresh pwsh process. The script is handed over as
 * -EncodedCommand (UTF-16LE base64), so quoting in the command text cannot change
 * how the process is started.
 */
export async function runPowerShell(options: PowerShellRunOptions): Promise<PowerShellRunResult> {
  const startedAt = Date.now();
  const encoded = Buffer.from(options.command, "utf16le").toString("base64");
  const args = ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded];

  return new Promise<PowerShellRunResult>((resolvePromise) => {
    const stdout = new BoundedBuffer(config.maxOutputBytes);
    const stderr = new BoundedBuffer(config.maxOutputBytes);
    let timedOut = false;
    let settled = false;
    let forceTimer: NodeJS.Timeout | undefined;

    const child = spawn(config.pwshPath, args, {
      cwd: options.cwd,
      env: CHILD_ENV,
      windowsHide: true,
      // stdin is closed: a command that waits for input fails fast instead of hanging.
      stdio: ["ignore", "pipe", "pipe"],
    });

    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child);
      forceTimer = setTimeout(() => void finish(null, null), 5_000);
    }, options.timeoutMs);

    async function finish(exitCode: number | null, signal: string | null, spawnError?: string): Promise<void> {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (forceTimer !== undefined) clearTimeout(forceTimer);

      const durationMs = Date.now() - startedAt;
      const outBuffer = stdout.toBuffer();
      const errBuffer = stderr.toBuffer();
      let outText = outBuffer.toString("utf8");
      let errText = errBuffer.toString("utf8");
      try {
        [outText, errText] = await Promise.all([
          decodeOutput(outBuffer, stdout.truncated),
          decodeOutput(errBuffer, stderr.truncated),
        ]);
      } catch {
        /* keep the lossy UTF-8 text */
      }

      resolvePromise({
        exitCode,
        signal,
        timedOut,
        durationMs,
        stdout: stripAnsi(outText),
        stderr: stripAnsi(errText),
        truncated: stdout.truncated || stderr.truncated,
        ...(spawnError === undefined ? {} : { spawnError }),
      });
    }

    child.stdout?.on("data", (chunk: Buffer) => stdout.push(chunk));
    child.stderr?.on("data", (chunk: Buffer) => stderr.push(chunk));
    child.on("error", (error: Error) => void finish(null, null, error.message));
    child.on("close", (code, signal) => void finish(code, signal ?? null));
  });
}
