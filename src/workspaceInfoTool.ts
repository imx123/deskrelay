import { spawn } from "node:child_process";
import { readdir, readFile, realpath, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { CHILD_ENV, killTree } from "./childProcess.js";
import { config } from "./config.js";
import { listProcesses } from "./processManager.js";
import { ok, type ToolResult } from "./toolResult.js";
import { toFailure, toPosix } from "./toolCommon.js";
import { isInsideRoot, workspaceRoot } from "./workspace.js";

const MAX_DIRECTORIES = 500;
const PROBE_TIMEOUT_MS = 2_000;

interface GitState {
  is_repo: boolean;
  branch: string | null;
}

/**
 * Whether a directory is a git repository and which branch it is on, read from
 * .git/HEAD without starting git. A linked worktree points its .git file at a
 * git directory elsewhere; that is only followed while it stays inside the workspace.
 */
async function readGitState(dir: string, root: string): Promise<GitState> {
  const gitPath = join(dir, ".git");
  const info = await stat(gitPath).catch(() => undefined);
  if (info === undefined) return { is_repo: false, branch: null };

  let headPath: string | undefined;
  if (info.isDirectory()) {
    headPath = join(gitPath, "HEAD");
  } else {
    try {
      const text = (await readFile(gitPath, "utf8")).trim();
      const match = /^gitdir:\s*(.+)$/i.exec(text);
      if (match !== null) {
        const gitDir = resolve(dir, match[1].trim());
        const real = await realpath(gitDir).catch(() => gitDir);
        if (isInsideRoot(root, gitDir) && isInsideRoot(root, real)) headPath = join(gitDir, "HEAD");
      }
    } catch {
      /* unreadable .git file: report the repository without a branch */
    }
  }
  if (headPath === undefined) return { is_repo: true, branch: null };

  try {
    const head = (await readFile(headPath, "utf8")).trim();
    const ref = /^ref:\s*refs\/heads\/(.+)$/.exec(head);
    return { is_repo: true, branch: ref !== null ? ref[1] : head.slice(0, 8) };
  } catch {
    return { is_repo: true, branch: null };
  }
}

function firstLine(text: string): string {
  for (const line of text.replace(/\u0000/g, "").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed !== "") return trimmed;
  }
  return "";
}

/** Version of one CLI tool, or null when it is missing, fails or does not answer in time. */
function probeVersion(command: string, args: string[]): Promise<string | null> {
  return new Promise((resolveProbe) => {
    let settled = false;
    let output = "";
    let timer: NodeJS.Timeout | undefined;

    const child = spawn(command, args, { env: CHILD_ENV, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });

    const settle = (value: string | null): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      resolveProbe(value);
    };

    timer = setTimeout(() => {
      killTree(child);
      settle(null);
    }, PROBE_TIMEOUT_MS);

    child.stdout?.on("data", (chunk: Buffer) => {
      output += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      output += chunk.toString("utf8");
    });
    child.on("error", () => settle(null));
    child.on("close", (code) => settle(code === 0 ? firstLine(output) || null : null));
  });
}

/** Orientation snapshot: workspace root, top-level directories with git state, toolchains, background tasks. */
export async function getWorkspaceInfoTool(): Promise<ToolResult> {
  try {
    const root = await workspaceRoot();
    const entries = await readdir(root, { withFileTypes: true });
    const directories = entries
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
      .map((entry) => entry.name)
      .sort();
    const listed = directories.slice(0, MAX_DIRECTORIES);

    const projects = await Promise.all(
      listed.map(async (name) => {
        const git = await readGitState(join(root, name), root);
        return { name, is_git_repo: git.is_repo, git_branch: git.branch };
      }),
    );

    const [node, pwsh, git, python, rg] = await Promise.all([
      probeVersion("node", ["-v"]),
      probeVersion(config.pwshPath, [
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "$PSVersionTable.PSVersion.ToString()",
      ]),
      probeVersion("git", ["--version"]),
      probeVersion("python", ["--version"]),
      probeVersion("rg", ["--version"]),
    ]);

    return ok(
      {
        workspace_root: toPosix(root),
        platform: process.platform,
        arch: process.arch,
        toolchains: { node, pwsh, git, python, rg },
        top_level_directories: projects,
        background_processes: listProcesses(),
      },
      { truncated: directories.length > listed.length },
    );
  } catch (error) {
    return toFailure(error);
  }
}
