import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { CHILD_ENV, killTree } from "./childProcess.js";

/**
 * Helpers shared by the subagent tool (server process) and the detached worker.
 * This module must stay free of side effects: the worker module runs itself on
 * import, so the server may only ever import types from it.
 */

/** Model ids reach the CLI verbatim; keep them free of anything a shell could interpret. */
const MODEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._\-[\]/:]{0,127}$/;

export function isValidModelId(value: string): boolean {
  return MODEL_PATTERN.test(value);
}

/** Environment variable that points at the Claude Code CLI executable. */
const CLAUDE_BIN_ENV = "MCP_CLAUDE_BIN";

/**
 * The CLI is started without a shell. On Windows the npm shim (claude.cmd) hands the
 * whole command line to cmd.exe, which does not quote arguments: a path containing a
 * space is split apart and metacharacters such as & start extra commands, and Node
 * refuses to start a .cmd file without a shell anyway. So on Windows there is no safe
 * default and MCP_CLAUDE_BIN has to point at the native executable (claude.exe);
 * elsewhere the CLI on PATH can be started directly.
 */
export function claudeBinaryCandidates(env: NodeJS.ProcessEnv = process.env): string[] {
  const configured = env[CLAUDE_BIN_ENV]?.trim();
  if (configured !== undefined && configured !== "") return [configured];
  return process.platform === "win32" ? [] : ["claude"];
}

export function resolveClaudeBinary(env: NodeJS.ProcessEnv = process.env): string | null {
  for (const candidate of claudeBinaryCandidates(env)) {
    // "claude" is a PATH lookup, which cannot be checked without starting a process.
    if (candidate === "claude" && process.platform !== "win32") return candidate;
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

/** Why the CLI cannot be started, for backend_unavailable errors. */
export function claudeBinaryProblem(env: NodeJS.ProcessEnv = process.env): string {
  const candidates = claudeBinaryCandidates(env);
  if (candidates.length === 0) {
    return (
      CLAUDE_BIN_ENV +
      " is not set. Point it at the Claude Code CLI executable (on Windows the native claude.exe, not the claude.cmd shim)."
    );
  }
  return "The Claude Code CLI binary was not found at " + candidates.join(", ") + ".";
}

/** Environment variables Claude Code reads a model id from. */
const MODEL_ENV_PATTERN =
  /^(ANTHROPIC_MODEL|ANTHROPIC_SMALL_FAST_MODEL|ANTHROPIC_DEFAULT_[A-Z]+_MODEL|CLAUDE_CODE_SUBAGENT_MODEL)$/;

function addModelId(models: Set<string>, seenLower: Set<string>, value: unknown): void {
  if (typeof value !== "string") return;
  for (const part of value.split(",")) {
    const candidate = part.trim();
    if (candidate === "" || !isValidModelId(candidate)) continue;
    const key = candidate.toLowerCase();
    if (seenLower.has(key)) continue;
    seenLower.add(key);
    models.add(candidate);
  }
}

function addSettingsModels(file: string, models: Set<string>, seenLower: Set<string>): void {
  if (!existsSync(file)) return;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, "utf-8"));
  } catch {
    return;
  }
  if (parsed === null || typeof parsed !== "object") return;
  const settings = parsed as Record<string, unknown>;
  addModelId(models, seenLower, settings.model);
  const settingsEnv = settings.env;
  if (settingsEnv !== null && typeof settingsEnv === "object") {
    for (const [name, value] of Object.entries(settingsEnv as Record<string, unknown>)) {
      if (MODEL_ENV_PATTERN.test(name)) addModelId(models, seenLower, value);
    }
  }
  const modelSettings = settings.modelSettings;
  if (modelSettings !== null && typeof modelSettings === "object") {
    for (const name of Object.keys(modelSettings as Record<string, unknown>)) {
      addModelId(models, seenLower, name);
    }
  }
}

/**
 * Model ids Claude Code is configured with on this host: the model field, the model
 * environment variables and the per-model settings of its user and project settings
 * files, plus the same variables from the environment the CLI starts in. The
 * ANTHROPIC_DEFAULT_*_MODEL_NAME variables are left out: they carry the untiered
 * display name, not an id that can be passed to --model. Read-only: nothing is
 * executed and no credential is read.
 */
export function listConfiguredModels(env: NodeJS.ProcessEnv = process.env): string[] {
  const models = new Set<string>();
  const seenLower = new Set<string>();

  const home = env.USERPROFILE ?? env.HOME ?? homedir();
  for (const root of [join(home, ".claude"), join(process.cwd(), ".claude")]) {
    addSettingsModels(join(root, "settings.json"), models, seenLower);
    addSettingsModels(join(root, "settings.local.json"), models, seenLower);
  }

  for (const [name, value] of Object.entries(env)) {
    if (MODEL_ENV_PATTERN.test(name)) addModelId(models, seenLower, value);
  }

  return [...models];
}

const GIT_SUMMARY_MAX_CHARS = 4_000;

/** One read-only git command; null when it fails, times out or the directory is not a repository. */
function runGitQuiet(args: string[], cwd: string, emptyLabel: string, timeoutMs: number): Promise<string | null> {
  return new Promise((resolveGit) => {
    const child = spawn("git", args, {
      cwd,
      // GIT_OPTIONAL_LOCKS=0 keeps git from refreshing or writing the user's index.
      env: { ...CHILD_ENV, GIT_OPTIONAL_LOCKS: "0" },
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"],
    });
    let out = "";
    let settled = false;
    const settle = (value: string | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolveGit(value);
    };
    const timer = setTimeout(() => {
      killTree(child);
      settle(null);
    }, timeoutMs);
    child.stdout?.on("data", (chunk: Buffer) => {
      if (out.length < GIT_SUMMARY_MAX_CHARS) out += chunk.toString("utf8");
    });
    child.on("error", () => settle(null));
    child.on("close", (code) => settle(code === 0 ? out.trim() || emptyLabel : null));
  });
}

export interface GitSummary {
  status: string | null;
  diffStat: string | null;
}

/**
 * Short status and diffstat of the working tree a subagent worked in, for the result
 * of a finished task. Read-only, bounded and never throws: a missing git, a directory
 * that is not a repository or a slow repository simply yields nulls.
 */
export async function collectGitSummary(cwd: string, timeoutMs = 4_000): Promise<GitSummary> {
  try {
    const [status, diffStat] = await Promise.all([
      runGitQuiet(["status", "--short"], cwd, "(clean)", timeoutMs),
      runGitQuiet(["diff", "--stat"], cwd, "(no unstaged changes)", timeoutMs),
    ]);
    return { status, diffStat };
  } catch {
    return { status: null, diffStat: null };
  }
}
