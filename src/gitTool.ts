import { spawn } from "node:child_process";
import { realpath, stat } from "node:fs/promises";
import { isAbsolute, relative } from "node:path";
import { CHILD_ENV, killTree } from "./childProcess.js";
import { config } from "./config.js";
import { fail, ok, type ToolResult } from "./toolResult.js";
import { toFailure, toPosix } from "./toolCommon.js";
import { isInsideRoot, resolveWorkspacePath, workspaceRoot } from "./workspace.js";

const GIT_TIMEOUT_MS = 20_000;
const MAX_COMMITS = 50;

export interface GitInspectArgs {
  path?: string;
  action?: "status" | "diff" | "log";
  staged?: boolean;
  target?: string;
  max_commits?: number;
  id?: string;
}

interface GitRun {
  code: number;
  stdout: string;
  stderr: string;
  truncated: boolean;
  timedOut: boolean;
  spawnError?: string;
}

function firstLine(text: string): string {
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed !== "") return trimmed;
  }
  return "";
}

/** git is started from an argv array, never through a shell, so no path can become a command. */
function runGit(args: string[], cwd: string, limitBytes: number): Promise<GitRun> {
  return new Promise<GitRun>((resolveRun) => {
    const child = spawn("git", args, {
      cwd,
      // No index refresh, no credential prompt, no pager: the call stays read-only.
      env: { ...CHILD_ENV, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0", GIT_PAGER: "cat" },
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });

    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let outBytes = 0;
    let truncated = false;
    let timedOut = false;
    let settled = false;
    let timer: NodeJS.Timeout | undefined;

    const finish = (code: number, spawnError?: string): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      resolveRun({
        code,
        stdout: Buffer.concat(out).toString("utf8"),
        stderr: Buffer.concat(err).toString("utf8"),
        truncated,
        timedOut,
        ...(spawnError === undefined ? {} : { spawnError }),
      });
    };

    timer = setTimeout(() => {
      timedOut = true;
      killTree(child);
      setTimeout(() => finish(-1), 2_000).unref();
    }, GIT_TIMEOUT_MS);

    child.stdout?.on("data", (chunk: Buffer) => {
      if (outBytes >= limitBytes) {
        truncated = true;
        return;
      }
      const remaining = limitBytes - outBytes;
      if (chunk.length > remaining) {
        out.push(chunk.subarray(0, remaining));
        outBytes = limitBytes;
        truncated = true;
        return;
      }
      out.push(chunk);
      outBytes += chunk.length;
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      if (err.length < 64) err.push(chunk);
    });
    child.on("error", (error: Error) => finish(-1, error.message));
    child.on("close", (code) => finish(code ?? -1));
  });
}

/**
 * Read-only git: status, diff or log. The repository root has to be inside the
 * workspace, and a pathspec may not climb out with "..", so a repository that
 * reaches beyond the workspace cannot be inspected through it.
 */
export async function gitInspectTool(args: GitInspectArgs): Promise<ToolResult> {
  try {
    const resolved = await resolveWorkspacePath(args.path ?? ".");
    const info = await stat(resolved.real);
    if (!info.isDirectory()) {
      return fail("not_a_directory", "Not a directory: " + (toPosix(resolved.relative) || "."));
    }

    const action = args.action ?? "status";
    const target = args.target?.trim();
    const hasTarget = target !== undefined && target !== "";
    if (hasTarget) {
      if (isAbsolute(target) || target.includes(":") || target.startsWith("-")) {
        return fail("invalid_argument", "target must be a relative path inside the repository");
      }
      if (target.split(/[\\/]/).includes("..")) {
        return fail("outside_workspace", "target must not contain '..'");
      }
    }

    const top = await runGit(["rev-parse", "--show-toplevel"], resolved.real, 4_096);
    if (top.spawnError !== undefined) return fail("git_unavailable", top.spawnError);
    if (top.timedOut) return fail("timeout", "git did not answer within " + GIT_TIMEOUT_MS + " ms");
    if (top.code !== 0) return fail("not_a_repository", firstLine(top.stderr) || "not a git repository");

    const root = await workspaceRoot();
    const topText = top.stdout.trim();
    let topReal = topText;
    try {
      topReal = await realpath(topText);
    } catch {
      /* keep the path git reported */
    }
    if (!isInsideRoot(root, topReal)) {
      return fail("outside_workspace", "the git repository root is outside the workspace: " + toPosix(topText));
    }

    const gitArgs = ["--no-pager", "-c", "core.fsmonitor=false"];
    if (action === "status") {
      gitArgs.push("status", "--short", "--branch");
    } else if (action === "diff") {
      // External diff drivers and textconv filters are repo config that can run programs.
      gitArgs.push("diff", "--no-ext-diff", "--no-textconv");
      if (args.staged === true) gitArgs.push("--staged");
    } else {
      const limit = Math.min(Math.max(args.max_commits ?? 10, 1), MAX_COMMITS);
      gitArgs.push("log", "-n", String(limit), "--oneline", "--decorate", "--no-show-signature");
    }
    if (hasTarget) gitArgs.push("--", target);

    const run = await runGit(gitArgs, resolved.real, config.maxOutputBytes);
    if (run.spawnError !== undefined) return fail("git_unavailable", run.spawnError);
    if (run.timedOut) return fail("timeout", "git " + action + " did not finish within " + GIT_TIMEOUT_MS + " ms");
    if (run.code !== 0) return fail("git_error", firstLine(run.stderr) || "git exited with code " + run.code);

    return ok(
      {
        repo_path: toPosix(resolved.relative) || ".",
        repo_root: toPosix(relative(root, topReal)) || ".",
        action,
        ...(action === "diff" ? { staged: args.staged === true } : {}),
        ...(hasTarget ? { target } : {}),
        output: run.stdout,
        ...(run.stderr.trim() === "" ? {} : { stderr: run.stderr }),
      },
      { truncated: run.truncated },
    );
  } catch (error) {
    return toFailure(error);
  }
}
