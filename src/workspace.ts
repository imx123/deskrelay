import { realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, relative, resolve } from "node:path";
import { config } from "./config.js";

export class WorkspaceError extends Error {
  constructor(
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "WorkspaceError";
  }
}

let rootReal: Promise<string> | undefined;

/** The workspace root with symlinks and junctions resolved. */
export function workspaceRoot(): Promise<string> {
  rootReal ??= realpath(config.defaultCwd);
  return rootReal;
}

export function isInsideRoot(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/** Real path of a target that may not exist yet: resolve the nearest existing ancestor. */
async function realpathOfNearestExisting(target: string): Promise<string> {
  const missing: string[] = [];
  let current = target;
  for (let depth = 0; depth < 64; depth += 1) {
    try {
      const real = await realpath(current);
      return missing.length === 0 ? real : resolve(real, ...missing.reverse());
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
      const parent = dirname(current);
      if (parent === current) throw error;
      missing.push(basename(current));
      current = parent;
    }
  }
  throw new WorkspaceError("invalid_path", `path is too deep to resolve: ${target}`);
}

export interface ResolvedPath {
  /** Absolute path as requested, normalized but with links intact. */
  path: string;
  /** Canonical path used for I/O; verified to be inside the workspace. */
  real: string;
  /** Path relative to the workspace root. */
  relative: string;
}

/**
 * Resolves a tool path against the workspace root. Relative paths are taken from
 * `base` (itself inside the workspace) or from the root. Both the requested path
 * and its real target must stay inside the root, so `..`, symlinks and directory
 * junctions cannot be used to reach outside.
 */
export async function resolveWorkspacePath(input: string, base?: string): Promise<ResolvedPath> {
  const requested = input?.trim() ?? "";
  if (requested === "") throw new WorkspaceError("invalid_path", "path must not be empty");
  if (requested.includes("\u0000")) throw new WorkspaceError("invalid_path", "path must not contain NUL bytes");

  const root = await workspaceRoot();
  const rootLogical = resolve(config.defaultCwd);

  let start = rootLogical;
  if (base !== undefined && base.trim() !== "") {
    try {
      start = resolve(rootLogical, base.trim());
    } catch {
      throw new WorkspaceError("invalid_path", `cwd cannot be resolved: ${base}`);
    }
    if (!isInsideRoot(rootLogical, start) && !isInsideRoot(root, start)) {
      throw new WorkspaceError("outside_workspace", `cwd is outside the workspace root (${rootLogical}): ${start}`);
    }
  }

  let logical: string;
  try {
    logical = isAbsolute(requested) ? resolve(requested) : resolve(start, requested);
  } catch {
    throw new WorkspaceError("invalid_path", `path cannot be resolved: ${requested}`);
  }
  if (!isInsideRoot(rootLogical, logical) && !isInsideRoot(root, logical)) {
    throw new WorkspaceError("outside_workspace", `path is outside the workspace root (${rootLogical}): ${logical}`);
  }

  const real = await realpathOfNearestExisting(logical);
  if (!isInsideRoot(root, real)) {
    throw new WorkspaceError(
      "outside_workspace",
      `path resolves outside the workspace root (${root}): ${logical} -> ${real}`,
    );
  }
  return { path: logical, real, relative: relative(root, real) };
}
