import { spawn } from "node:child_process";
import { stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, relative } from "node:path";
import { CHILD_ENV, killTree } from "./childProcess.js";
import { globMatches, isSkippedPath, matchesAny } from "./globMatch.js";
import { fail, ok, type ToolResult } from "./toolResult.js";
import { checkInt, toFailure, toPosix } from "./toolCommon.js";
import { resolveWorkspacePath, workspaceRoot } from "./workspace.js";

const RG = process.env.MCP_RG_PATH?.trim() || "rg";
const SEARCH_TIMEOUT_MS = 60_000;
const MAX_LINE_CHARS = 2000;
const MAX_OUTPUT_CHARS = 200_000;
const MAX_BUFFER_CHARS = 4_000_000;
const MAX_RESULTS = 1000;
const DEFAULT_MAX_RESULTS = 100;
const MAX_OFFSET = 10_000;
const MAX_CONTEXT = 10;
const MAX_GLOB_ENTRIES = 200_000;
const MAX_GLOB_RESULTS = 2000;
const DEFAULT_GLOB_RESULTS = 200;

// Exclusion globs are the only kind handed to ripgrep: a whitelist --glob overrides
// its ignore logic, an exclusion one does not.
const GIT_EXCLUDES = ["!.git/**", "!**/.git/**"];

interface RgResult {
  code: number | null;
  stderr: string;
  spawnError?: string;
  timedOut: boolean;
  stopped: boolean;
}

/**
 * Runs ripgrep from an argv array, never a shell string, so nothing in a pattern
 * can be interpreted as a command. onLine sees every stdout line and returns
 * false to stop the search early.
 */
function runRipgrep(options: {
  args: string[];
  cwd: string;
  onLine: (line: string) => boolean;
}): Promise<RgResult> {
  return new Promise<RgResult>((resolvePromise) => {
    const child = spawn(RG, options.args, {
      cwd: options.cwd,
      env: CHILD_ENV,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stderr = "";
    let pending = "";
    let stopped = false;
    let timedOut = false;
    let settled = false;

    const finish = (code: number | null, spawnError?: string): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolvePromise({ code, stderr: stderr.trim(), spawnError, timedOut, stopped });
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child);
    }, SEARCH_TIMEOUT_MS);

    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      if (stopped) return;
      pending += chunk;
      let index = pending.indexOf("\n");
      while (index >= 0) {
        const line = pending.slice(0, index);
        pending = pending.slice(index + 1);
        if (options.onLine(line) === false) {
          stopped = true;
          killTree(child);
          return;
        }
        index = pending.indexOf("\n");
      }
    });
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      if (stderr.length < 8_000) stderr += chunk;
    });
    child.on("error", (error: Error) => finish(null, error.message));
    child.on("close", (code) => finish(code));
  });
}

interface RgEvent {
  type?: string;
  data?: {
    path?: { text?: string };
    lines?: { text?: string };
    line_number?: number;
  };
}

function parseEvent(line: string): RgEvent | undefined {
  if (line === "" || line.charCodeAt(0) !== 0x7b) return undefined;
  try {
    return JSON.parse(line) as RgEvent;
  } catch {
    return undefined;
  }
}

/** A path ripgrep printed, relative to its working directory, in POSIX form. */
function normalizeRelative(fromRg: string): string {
  const path = toPosix(fromRg);
  return path.startsWith("./") ? path.slice(2) : path;
}

function joinDisplay(base: string, relativePath: string): string {
  if (base === "") return relativePath;
  return relativePath === "." ? base : base + "/" + relativePath;
}

function searchFailure(result: RgResult, found: number): ToolResult | undefined {
  if (result.spawnError !== undefined) {
    return fail("rg_unavailable", "could not start " + RG + ": " + result.spawnError);
  }
  if (result.stopped || result.timedOut) return undefined;
  if (result.code === 2) {
    if (found > 0) return undefined;
    return fail("search_failed", result.stderr === "" ? "ripgrep exited with code 2" : result.stderr);
  }
  if (result.code !== 0 && result.code !== 1 && result.code !== null) {
    return fail(
      "search_failed",
      "ripgrep exited with code " + result.code + (result.stderr === "" ? "" : ": " + result.stderr),
    );
  }
  return undefined;
}

// ------------------------------------------------------------------ grep

export interface GrepArgs {
  pattern: string;
  path?: string;
  include?: string;
  exclude?: string;
  regex?: boolean;
  case_sensitive?: boolean;
  context?: number;
  max_results?: number;
  offset?: number;
  include_hidden?: boolean;
  include_ignored?: boolean;
  id?: string;
}

interface RawEntry {
  line: number;
  text: string;
  isMatch: boolean;
  index: number;
  textTruncated: boolean;
  binary: boolean;
}

interface RawFile {
  path: string;
  entries: RawEntry[];
}

interface GrepMatch {
  line: number;
  text: string;
  context?: boolean;
  text_truncated?: boolean;
  binary?: boolean;
}

interface GrepFile {
  path: string;
  matches: GrepMatch[];
}

export async function grepTool(args: GrepArgs): Promise<ToolResult> {
  const pattern = args.pattern ?? "";
  if (pattern === "") return fail("invalid_argument", "pattern must not be empty");

  const maxResults = args.max_results ?? DEFAULT_MAX_RESULTS;
  const offset = args.offset ?? 0;
  const context = args.context ?? 0;
  const includeHidden = args.include_hidden === true;
  const includeIgnored = args.include_ignored === true;
  const include = args.include?.trim() ?? "";
  const exclude = args.exclude?.trim() ?? "";

  const badMax = checkInt("max_results", maxResults, 1, MAX_RESULTS);
  if (badMax !== undefined) return badMax;
  const badOffset = checkInt("offset", offset, 0, MAX_OFFSET);
  if (badOffset !== undefined) return badOffset;
  const badContext = checkInt("context", context, 0, MAX_CONTEXT);
  if (badContext !== undefined) return badContext;

  try {
    const root = await workspaceRoot();
    const target = await resolveWorkspacePath(args.path ?? ".");
    const searched = target.relative === "" ? "." : toPosix(target.relative);
    const info = await stat(target.real);

    // ripgrep runs inside the searched directory, so globs and reported paths are
    // relative to the path argument, not to the workspace root.
    let cwd: string;
    let searchPath: string;
    let base: string;
    if (info.isDirectory()) {
      cwd = target.real;
      searchPath = ".";
      base = toPosix(target.relative);
    } else if (info.isFile()) {
      cwd = dirname(target.real);
      searchPath = basename(target.real);
      base = toPosix(relative(root, cwd));
    } else {
      return fail("not_a_file", searched + " is neither a file nor a directory");
    }

    const rgArgs: string[] = ["--json", "--color", "never", "--sort", "path"];
    if (args.regex === false) rgArgs.push("--fixed-strings");
    if (args.case_sensitive !== true) rgArgs.push("--ignore-case");
    if (context > 0) rgArgs.push("--context", String(context));
    if (includeHidden) rgArgs.push("--hidden");
    if (includeIgnored) rgArgs.push("--no-ignore");
    for (const glob of GIT_EXCLUDES) rgArgs.push("--glob", glob);
    rgArgs.push("-e", pattern, "--", searchPath);

    const rawFiles: RawFile[] = [];
    let current: RawFile | undefined;
    let seen = 0;
    let bufferedChars = 0;
    let stopReason = "end";
    let resumeAt: number | null = null;

    const onLine = (line: string): boolean => {
      const event = parseEvent(line);
      if (event === undefined) return true;

      if (event.type === "begin") {
        const text = event.data?.path?.text;
        if (typeof text !== "string") {
          current = undefined;
          return true;
        }
        const absolute = isAbsolute(text);
        const relativePath = absolute ? toPosix(relative(root, text)) : normalizeRelative(text);
        const keep =
          !isSkippedPath(relativePath, includeIgnored) &&
          (include === "" || globMatches(include, relativePath)) &&
          (exclude === "" || !matchesAny([exclude], relativePath));
        current = keep ? { path: absolute ? relativePath : joinDisplay(base, relativePath), entries: [] } : undefined;
        if (current !== undefined) rawFiles.push(current);
        return true;
      }
      if (event.type !== "match" && event.type !== "context") return true;
      if (current === undefined) return true;

      const isMatch = event.type === "match";
      const index = isMatch ? seen : -1;
      if (isMatch) {
        seen += 1;
        if (seen > offset + maxResults) {
          stopReason = "max_results";
          return false;
        }
      }

      const raw = event.data?.lines?.text;
      const binary = typeof raw !== "string";
      let text = "";
      if (typeof raw === "string") text = raw.replace(/(\r\n|\n)$/, "");
      let textTruncated = false;
      if (text.length > MAX_LINE_CHARS) {
        text = text.slice(0, MAX_LINE_CHARS);
        textTruncated = true;
      }

      current.entries.push({
        line: event.data?.line_number ?? 0,
        text,
        isMatch,
        index,
        textTruncated,
        binary,
      });
      bufferedChars += text.length;
      if (bufferedChars > MAX_BUFFER_CHARS) {
        stopReason = "output_limit";
        resumeAt = seen;
        return false;
      }
      return true;
    };

    const result = await runRipgrep({ args: rgArgs, cwd, onLine });
    if (result.timedOut) {
      stopReason = "timeout";
      if (resumeAt === null) resumeAt = seen;
    }

    const files: GrepFile[] = [];
    let matchCount = 0;
    let outputChars = 0;
    let outputLimitHit = false;

    for (const raw of rawFiles) {
      const entries = raw.entries;
      const previous: Array<RawEntry | undefined> = new Array(entries.length);
      const following: Array<RawEntry | undefined> = new Array(entries.length);
      let neighbour: RawEntry | undefined;
      for (let i = 0; i < entries.length; i += 1) {
        previous[i] = neighbour;
        if (entries[i].isMatch) neighbour = entries[i];
      }
      neighbour = undefined;
      for (let i = entries.length - 1; i >= 0; i -= 1) {
        following[i] = neighbour;
        if (entries[i].isMatch) neighbour = entries[i];
      }

      const inWindow = (candidate: RawEntry | undefined, line: number): boolean =>
        candidate !== undefined &&
        candidate.index >= offset &&
        candidate.index < offset + maxResults &&
        Math.abs(candidate.line - line) <= context;

      const matches: GrepMatch[] = [];
      for (let i = 0; i < entries.length; i += 1) {
        const entry = entries[i];
        const keep = entry.isMatch
          ? entry.index >= offset && entry.index < offset + maxResults
          : inWindow(previous[i], entry.line) || inWindow(following[i], entry.line);
        if (!keep) continue;

        if (entry.isMatch) matchCount += 1;
        const item: GrepMatch = { line: entry.line, text: entry.text };
        if (!entry.isMatch) item.context = true;
        if (entry.textTruncated) item.text_truncated = true;
        if (entry.binary) item.binary = true;
        matches.push(item);
        outputChars += entry.text.length + 40;
        if (outputChars > MAX_OUTPUT_CHARS) {
          outputLimitHit = true;
          break;
        }
      }
      if (matches.length > 0) files.push({ path: raw.path, matches });
      if (outputLimitHit) break;
    }

    if (outputLimitHit) {
      stopReason = "output_limit";
      resumeAt = offset + matchCount;
    }

    const problem = searchFailure(result, matchCount);
    if (problem !== undefined) return problem;

    const warnings: string[] = [];
    if (result.code === 2 && result.stderr !== "") warnings.push(result.stderr);

    const truncated = stopReason !== "end";
    return ok(
      {
        pattern,
        path: searched,
        match_count: matchCount,
        file_count: files.length,
        files,
        stopped: stopReason,
        ...(warnings.length > 0 ? { warnings } : {}),
      },
      { truncated, next_offset: truncated ? (resumeAt ?? offset + matchCount) : null },
    );
  } catch (error) {
    return toFailure(error);
  }
}

// ------------------------------------------------------------------ glob

export interface GlobArgs {
  pattern: string;
  path?: string;
  include_hidden?: boolean;
  include_ignored?: boolean;
  max_results?: number;
  offset?: number;
  id?: string;
}

function comparePaths(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export async function globTool(args: GlobArgs): Promise<ToolResult> {
  const pattern = args.pattern ?? "";
  if (pattern.trim() === "") return fail("invalid_argument", "pattern must not be empty");

  const maxResults = args.max_results ?? DEFAULT_GLOB_RESULTS;
  const offset = args.offset ?? 0;
  const includeHidden = args.include_hidden === true;
  const includeIgnored = args.include_ignored === true;

  const badMax = checkInt("max_results", maxResults, 1, MAX_GLOB_RESULTS);
  if (badMax !== undefined) return badMax;
  const badOffset = checkInt("offset", offset, 0, MAX_OFFSET);
  if (badOffset !== undefined) return badOffset;

  try {
    const root = await workspaceRoot();
    const target = await resolveWorkspacePath(args.path ?? ".");
    const searched = target.relative === "" ? "." : toPosix(target.relative);
    const info = await stat(target.real);
    if (!info.isDirectory()) return fail("not_a_directory", searched + " is not a directory");

    const base = toPosix(target.relative);
    const rgArgs: string[] = ["--files", "--color", "never"];
    if (includeHidden) rgArgs.push("--hidden");
    if (includeIgnored) rgArgs.push("--no-ignore");
    for (const glob of GIT_EXCLUDES) rgArgs.push("--glob", glob);
    rgArgs.push("--", ".");

    const paths: string[] = [];
    let capped = false;
    const result = await runRipgrep({
      args: rgArgs,
      cwd: target.real,
      onLine: (line) => {
        if (line === "") return true;
        const absolute = isAbsolute(line);
        const relativePath = absolute ? toPosix(relative(root, line)) : normalizeRelative(line);
        if (isSkippedPath(relativePath, includeIgnored)) return true;
        if (!globMatches(pattern, relativePath)) return true;
        if (paths.length >= MAX_GLOB_ENTRIES) {
          capped = true;
          return false;
        }
        paths.push(absolute ? relativePath : joinDisplay(base, relativePath));
        return true;
      },
    });

    const problem = searchFailure(result, paths.length);
    if (problem !== undefined) return problem;

    const warnings: string[] = [];
    if (result.code === 2 && result.stderr !== "") warnings.push(result.stderr);

    // Sorting here keeps paging stable no matter which order ripgrep walked in.
    paths.sort(comparePaths);
    const total = paths.length;
    const slice = paths.slice(offset, offset + maxResults);
    const truncated = capped || result.timedOut || offset + slice.length < total;
    return ok(
      {
        pattern,
        path: searched,
        total,
        files: slice,
        stopped: result.timedOut ? "timeout" : capped ? "output_limit" : "end",
        ...(warnings.length > 0 ? { warnings } : {}),
      },
      { truncated, next_offset: truncated ? offset + slice.length : null },
    );
  } catch (error) {
    return toFailure(error);
  }
}
