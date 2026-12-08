import { lstat, readdir, readlink, realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve as resolvePath } from "node:path";
import { fail, ok, type ToolResult } from "./toolResult.js";
import { checkInt, toFailure, toPosix } from "./toolCommon.js";
import { isInsideRoot, resolveWorkspacePath, workspaceRoot } from "./workspace.js";

/** Directories that are listed but never entered: version control and dependency trees. */
const SKIPPED_DIRS = new Set([".git", "node_modules", ".venv", "__pycache__", ".mypy_cache", ".pytest_cache"]);

const MAX_DEPTH = 10;
const DEFAULT_DEPTH = 1;
const MAX_ENTRIES = 5000;
const DEFAULT_MAX_ENTRIES = 500;
const MAX_OFFSET = 100_000;
const WALK_ENTRY_CAP = 20_000;

export interface ListArgs {
  path?: string;
  depth?: number;
  include_hidden?: boolean;
  max_entries?: number;
  offset?: number;
  id?: string;
}

interface Entry {
  path: string;
  type: "file" | "directory" | "symlink" | "other";
  size?: number;
  link_target?: string;
  /** "directory", "file", "other" or "missing"; omitted when the link leaves the workspace. */
  target_type?: string;
  contents_skipped?: boolean;
}

function compareNames(a: string, b: string): number {
  const lowerA = a.toLowerCase();
  const lowerB = b.toLowerCase();
  if (lowerA < lowerB) return -1;
  if (lowerA > lowerB) return 1;
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * What a link points at, without inspecting anything outside the workspace:
 * Node reports Windows junctions as symbolic links and does not expose the reparse
 * tag, so a junction is listed as a symlink too.
 */
async function describeLinkTarget(full: string, target: string): Promise<string | undefined> {
  if (target === "") return undefined;
  const root = await workspaceRoot();
  const absolute = isAbsolute(target) ? target : resolvePath(dirname(full), target);
  let real: string;
  try {
    real = await realpath(absolute);
  } catch {
    return "missing";
  }
  if (!isInsideRoot(root, real)) return undefined;
  const info = await stat(real);
  if (info.isDirectory()) return "directory";
  if (info.isFile()) return "file";
  return "other";
}

async function describe(full: string, relativePath: string): Promise<Entry> {
  const info = await lstat(full);
  const entry: Entry = { path: relativePath, type: "other" };
  if (info.isSymbolicLink()) {
    let target = "";
    try {
      target = await readlink(full);
    } catch {
      /* the link target cannot be read */
    }
    entry.type = "symlink";
    entry.link_target = target;
    const targetType = await describeLinkTarget(full, target);
    if (targetType !== undefined) entry.target_type = targetType;
  } else if (info.isDirectory()) {
    entry.type = "directory";
  } else if (info.isFile()) {
    entry.type = "file";
    entry.size = info.size;
  }
  return entry;
}

/** Depth-first walk in name order. Returns false when the entry cap stopped it. */
async function walk(
  dir: string,
  base: string,
  depth: number,
  maxDepth: number,
  includeHidden: boolean,
  entries: Entry[],
  warnings: string[],
): Promise<boolean> {
  let names: string[];
  try {
    names = (await readdir(dir)).sort(compareNames);
  } catch (error) {
    warnings.push("could not read " + (base === "" ? "." : base) + ": " + (error as Error).message);
    return true;
  }

  for (const name of names) {
    if (!includeHidden && name.startsWith(".")) continue;
    const full = join(dir, name);
    const relativePath = base === "" ? name : base + "/" + name;

    let entry: Entry;
    try {
      entry = await describe(full, relativePath);
    } catch (error) {
      warnings.push("could not stat " + relativePath + ": " + (error as Error).message);
      continue;
    }
    if (entry.type === "directory" && SKIPPED_DIRS.has(name)) entry.contents_skipped = true;

    entries.push(entry);
    if (entries.length >= WALK_ENTRY_CAP) return false;

    // Links are never followed: they could leave the workspace or loop back.
    if (entry.type === "directory" && entry.contents_skipped !== true && depth < maxDepth) {
      const complete = await walk(full, relativePath, depth + 1, maxDepth, includeHidden, entries, warnings);
      if (!complete) return false;
    }
  }
  return true;
}

export async function listTool(args: ListArgs): Promise<ToolResult> {
  const depth = args.depth ?? DEFAULT_DEPTH;
  const maxEntries = args.max_entries ?? DEFAULT_MAX_ENTRIES;
  const offset = args.offset ?? 0;
  const includeHidden = args.include_hidden === true;

  const badDepth = checkInt("depth", depth, 1, MAX_DEPTH);
  if (badDepth !== undefined) return badDepth;
  const badMax = checkInt("max_entries", maxEntries, 1, MAX_ENTRIES);
  if (badMax !== undefined) return badMax;
  const badOffset = checkInt("offset", offset, 0, MAX_OFFSET);
  if (badOffset !== undefined) return badOffset;

  try {
    const target = await resolveWorkspacePath(args.path ?? ".");
    const searched = target.relative === "" ? "." : toPosix(target.relative);
    const info = await lstat(target.real);
    if (!info.isDirectory()) return fail("not_a_directory", searched + " is not a directory");

    const entries: Entry[] = [];
    const warnings: string[] = [];
    const complete = await walk(target.real, toPosix(target.relative), 1, depth, includeHidden, entries, warnings);

    const total = entries.length;
    const slice = entries.slice(offset, offset + maxEntries);
    const truncated = !complete || offset + slice.length < total;
    return ok(
      {
        path: searched,
        depth,
        total,
        entries: slice,
        stopped: complete ? "end" : "output_limit",
        ...(warnings.length > 0 ? { warnings } : {}),
      },
      { truncated, next_offset: truncated ? offset + slice.length : null },
    );
  } catch (error) {
    return toFailure(error);
  }
}
