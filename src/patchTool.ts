import type { Stats } from "node:fs";
import { lstat, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { config } from "./config.js";
import { normalizeConversationId } from "./conversation.js";
import {
  askConsoleConfirmation,
  consumeApproved,
  createPending,
  getPending,
  getRequestSignal,
  recordConsoleApproval,
} from "./confirm.js";
import { decodeFileBuffer, encodeFileText } from "./encoding.js";
import { log } from "./log.js";
import { confirmationRequired, denied, fail, failWith, ok, type ToolResult } from "./toolResult.js";
import { dominantEol, joinLines, splitLines, toPosix, type Line } from "./toolCommon.js";
import { resolveWorkspacePath, workspaceRoot, WorkspaceError } from "./workspace.js";

const MAX_PATCH_CHARS = 200_000;
const WRITABLE_ENCODINGS = new Set(["utf-8", "utf-8-bom", "utf-16le", "utf-16be"]);
const SECTION_PATTERN = /^\*\*\* (Update File|Add File|Delete File): (.+)$/;

class PatchError extends Error {
  constructor(
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "PatchError";
  }
}

class PatchApplyError extends Error {
  constructor(
    message: string,
    public readonly restoreFailures: string[],
  ) {
    super(message);
    this.name = "PatchApplyError";
  }
}

interface HunkLine {
  marker: " " | "-" | "+";
  text: string;
}

interface Hunk {
  anchor: string;
  lines: HunkLine[];
  atEndOfFile: boolean;
}

type Operation =
  | { kind: "add"; path: string; lines: string[] }
  | { kind: "delete"; path: string }
  | { kind: "update"; path: string; moveTo?: string; hunks: Hunk[] };

interface PlannedFile {
  action: "add" | "update" | "delete" | "move";
  path: string;
  from?: string;
  real: string;
  sourceReal?: string;
  content?: Buffer;
  original?: Buffer;
  added: number;
  removed: number;
}

interface JournalEntry {
  real: string;
  shown: string;
  existed: boolean;
  original?: Buffer;
}

// ------------------------------------------------------------------ parsing

function isSectionLine(line: string | undefined): boolean {
  if (line === undefined) return false;
  const trimmed = line.trim();
  return trimmed === "*** End Patch" || SECTION_PATTERN.test(trimmed);
}

function isBoundary(line: string | undefined): boolean {
  return line === undefined || isSectionLine(line);
}

/**
 * Parses the Codex patch envelope. A blank line right before a section header is
 * treated as a separator; anywhere else it is a real empty line, which is what an
 * empty context or content line means.
 */
function parsePatch(text: string): { operations: Operation[]; eol: string } {
  const rawLines = text.split(/\r\n|\n|\r/);
  const eol = text.includes("\r\n") ? "\r\n" : "\n";

  let index = 0;
  while (index < rawLines.length && rawLines[index].trim() === "") index += 1;
  if (index >= rawLines.length || rawLines[index].trim() !== "*** Begin Patch") {
    throw new PatchError("invalid_patch", "the patch must start with '*** Begin Patch'");
  }
  index += 1;

  const operations: Operation[] = [];
  let closed = false;

  while (index < rawLines.length) {
    const trimmed = rawLines[index].trim();
    if (trimmed === "*** End Patch") {
      closed = true;
      index += 1;
      break;
    }
    if (trimmed === "") {
      index += 1;
      continue;
    }
    const header = SECTION_PATTERN.exec(trimmed);
    if (header === null) {
      throw new PatchError("invalid_patch", "line " + (index + 1) + " is not a patch section header: " + rawLines[index]);
    }
    const kind = header[1];
    const path = header[2].trim();
    index += 1;

    if (kind === "Add File") {
      const lines: string[] = [];
      while (index < rawLines.length && !isSectionLine(rawLines[index])) {
        const current = rawLines[index];
        if (current === "" && isBoundary(rawLines[index + 1])) {
          index += 1;
          continue;
        }
        if (current === "") {
          lines.push("");
          index += 1;
          continue;
        }
        if (!current.startsWith("+")) {
          throw new PatchError(
            "invalid_patch",
            "line " + (index + 1) + " in '*** Add File: " + path + "' must start with '+': " + current,
          );
        }
        lines.push(current.slice(1));
        index += 1;
      }
      operations.push({ kind: "add", path, lines });
      continue;
    }

    if (kind === "Delete File") {
      operations.push({ kind: "delete", path });
      continue;
    }

    let moveTo: string | undefined;
    const moveMatch = /^\*\*\* Move to: (.+)$/.exec((rawLines[index] ?? "").trim());
    if (moveMatch !== null) {
      moveTo = moveMatch[1].trim();
      index += 1;
    }

    const hunks: Hunk[] = [];
    while (index < rawLines.length && !isSectionLine(rawLines[index])) {
      const current = rawLines[index];
      if (current.trim() === "") {
        index += 1;
        continue;
      }
      if (!current.startsWith("@@")) {
        throw new PatchError(
          "invalid_patch",
          "line " + (index + 1) + " in '*** Update File: " + path + "' must start with '@@': " + current,
        );
      }
      const anchor = current.slice(2).trim();
      index += 1;

      const lines: HunkLine[] = [];
      let atEndOfFile = false;
      while (index < rawLines.length && !isSectionLine(rawLines[index]) && !rawLines[index].startsWith("@@")) {
        const hunkLine = rawLines[index];
        if (hunkLine.trim() === "*** End of File") {
          atEndOfFile = true;
          index += 1;
          break;
        }
        if (hunkLine === "") {
          if (isBoundary(rawLines[index + 1])) {
            index += 1;
            break;
          }
          lines.push({ marker: " ", text: "" });
          index += 1;
          continue;
        }
        const marker = hunkLine.charAt(0);
        const body = hunkLine.slice(1);
        if (marker === " ") lines.push({ marker: " ", text: body });
        else if (marker === "-") lines.push({ marker: "-", text: body });
        else if (marker === "+") lines.push({ marker: "+", text: body });
        else {
          throw new PatchError(
            "invalid_patch",
            "line " +
              (index + 1) +
              " in '*** Update File: " +
              path +
              "' must start with ' ', '-' or '+': " +
              hunkLine,
          );
        }
        index += 1;
      }

      if (lines.length === 0) {
        throw new PatchError("invalid_patch", "the '@@' hunk at line " + index + " in " + path + " is empty");
      }
      if (lines.every((item) => item.marker === "+")) {
        throw new PatchError(
          "invalid_patch",
          "the hunk in " + path + " only adds lines; add context so it can be placed in the file",
        );
      }
      hunks.push({ anchor, lines, atEndOfFile });
    }

    if (hunks.length === 0 && moveTo === undefined) {
      throw new PatchError("invalid_patch", "'*** Update File: " + path + "' has no hunks");
    }
    operations.push({ kind: "update", path, moveTo, hunks });
  }

  if (!closed) throw new PatchError("invalid_patch", "the patch must end with '*** End Patch'");
  if (operations.length === 0) throw new PatchError("invalid_patch", "the patch contains no file sections");
  return { operations, eol };
}

// ------------------------------------------------------------------ hunks

function findAll(lines: Line[], wanted: string[]): number[] {
  const found: number[] = [];
  const last = lines.length - wanted.length;
  for (let start = 0; start <= last; start += 1) {
    let equal = true;
    for (let i = 0; i < wanted.length; i += 1) {
      if (lines[start + i].text !== wanted[i]) {
        equal = false;
        break;
      }
    }
    if (equal) found.push(start);
  }
  return found;
}

function hunkPreview(hunk: Hunk): string {
  for (const item of hunk.lines) {
    if (item.marker === "+") continue;
    return item.text.length > 80 ? item.text.slice(0, 80) + "..." : item.text;
  }
  return "";
}

/**
 * Applies every hunk to the file's lines. A hunk must match exactly one place:
 * first after the previous hunk, then anywhere in the file. Ambiguous or missing
 * context is an error, never a guess.
 */
function applyHunks(lines: Line[], hunks: Hunk[], shown: string): { lines: Line[]; added: number; removed: number } {
  let current = lines;
  let searchFrom = 0;
  let added = 0;
  let removed = 0;
  const preview = "";

  for (const hunk of hunks) {
    const oldLines = hunk.lines.filter((item) => item.marker !== "+").map((item) => item.text);
    const matches = findAll(current, oldLines);
    const later = matches.filter((start) => start >= searchFrom);
    const label = "'" + hunkPreview(hunk) + "'";

    let start: number;
    if (later.length === 1) start = later[0];
    else if (later.length > 1) {
      throw new PatchError(
        "ambiguous_context",
        "the hunk starting with " + label + " matches " + later.length + " places in " + shown + "; add context lines so it matches exactly one",
      );
    } else if (matches.length === 1) start = matches[0];
    else if (matches.length > 1) {
      throw new PatchError(
        "ambiguous_context",
        "the hunk starting with " + label + " matches " + matches.length + " places in " + shown + "; add context lines so it matches exactly one",
      );
    } else {
      throw new PatchError(
        "context_not_found",
        "the hunk starting with " + label + " does not match " + shown + "; read the file again and rebuild the patch against its current contents",
      );
    }

    if (hunk.atEndOfFile && start + oldLines.length !== current.length) {
      throw new PatchError("context_not_found", "the hunk marked '*** End of File' does not match the end of " + shown);
    }

    const eol = dominantEol(current);
    const replacement: Line[] = [];
    let oldIndex = 0;
    for (const item of hunk.lines) {
      if (item.marker === "+") {
        replacement.push({ text: item.text, eol });
        added += 1;
      } else {
        // Context lines keep their own terminator; removed lines are dropped.
        if (item.marker === " ") replacement.push({ text: item.text, eol: current[start + oldIndex].eol });
        else removed += 1;
        oldIndex += 1;
      }
    }
    current = current.slice(0, start).concat(replacement, current.slice(start + oldLines.length));
    searchFrom = start + replacement.length;
  }

  // A line that used to be last without a terminator needs one once lines follow it.
  const hadFinalEol = lines.length > 0 && lines[lines.length - 1].eol !== "";
  const fallback = dominantEol(lines);
  for (let i = 0; i < current.length - 1; i += 1) {
    if (current[i].eol === "") current[i].eol = fallback;
  }
  if (!hadFinalEol && current.length > 0) current[current.length - 1].eol = "";

  return { lines: current, added, removed };
}

// ------------------------------------------------------------------ planning

async function statOrUndefined(path: string): Promise<Stats | undefined> {
  try {
    return await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

async function resolvePatchPath(input: string): Promise<{ real: string; relative: string }> {
  try {
    return await resolveWorkspacePath(input);
  } catch (error) {
    if (error instanceof WorkspaceError) throw new PatchError(error.code, error.message);
    throw error;
  }
}

/** Reads and checks everything the patch touches without writing a single byte. */
async function buildPlan(operations: Operation[], eol: string): Promise<PlannedFile[]> {
  const plan: PlannedFile[] = [];
  const seen = new Set<string>();

  for (const operation of operations) {
    const target = await resolvePatchPath(operation.path);
    const shown = toPosix(target.relative);
    if (seen.has(target.real)) {
      throw new PatchError("duplicate_path", shown + " appears more than once in the patch");
    }
    seen.add(target.real);

    if (operation.kind === "add") {
      if ((await statOrUndefined(target.real)) !== undefined) {
        throw new PatchError("file_exists", shown + " already exists; use '*** Update File:' to change it");
      }
      const text = operation.lines.length === 0 ? "" : operation.lines.join(eol) + eol;
      plan.push({
        action: "add",
        path: shown,
        real: target.real,
        content: Buffer.from(text, "utf8"),
        added: operation.lines.length,
        removed: 0,
      });
      continue;
    }

    if (operation.kind === "delete") {
      const info = await statOrUndefined(target.real);
      if (info === undefined) throw new PatchError("not_found", shown + " does not exist");
      if (!info.isFile()) throw new PatchError("not_a_file", shown + " is not a regular file");
      plan.push({ action: "delete", path: shown, real: target.real, original: await readFile(target.real), added: 0, removed: 0 });
      continue;
    }

    const info = await statOrUndefined(target.real);
    if (info === undefined) {
      throw new PatchError("not_found", shown + " does not exist; use '*** Add File:' to create it");
    }
    if (!info.isFile()) throw new PatchError("not_a_file", shown + " is not a regular file");

    const original = await readFile(target.real);
    const decoded = await decodeFileBuffer(original);
    if (decoded.binary) throw new PatchError("binary_file", shown + " looks like a binary file");
    if (!WRITABLE_ENCODINGS.has(decoded.encoding)) {
      throw new PatchError(
        "unsupported_encoding",
        shown + " is " + decoded.encoding + "; apply_patch only writes utf-8, utf-8-bom, utf-16le and utf-16be files",
      );
    }

    const applied = applyHunks(splitLines(decoded.text), operation.hunks, shown);
    const changed = operation.hunks.length > 0;
    const content = changed ? encodeFileText(joinLines(applied.lines), decoded.encoding) : original;

    if (operation.moveTo === undefined) {
      plan.push({
        action: "update",
        path: shown,
        real: target.real,
        content,
        original,
        added: applied.added,
        removed: applied.removed,
      });
      continue;
    }

    const destination = await resolvePatchPath(operation.moveTo);
    const destinationShown = toPosix(destination.relative);
    if (destination.real === target.real) {
      throw new PatchError("invalid_patch", "'*** Move to:' for " + shown + " points at the same file");
    }
    if (seen.has(destination.real)) {
      throw new PatchError("duplicate_path", destinationShown + " appears more than once in the patch");
    }
    seen.add(destination.real);
    if ((await statOrUndefined(destination.real)) !== undefined) {
      throw new PatchError("target_exists", destinationShown + " already exists; a move never overwrites a file");
    }
    plan.push({
      action: "move",
      path: destinationShown,
      from: shown,
      real: destination.real,
      sourceReal: target.real,
      content,
      original,
      added: applied.added,
      removed: applied.removed,
    });
  }

  return plan;
}

function confirmationSummary(plan: PlannedFile[]): { summary: string; rule: string } {
  const lines: string[] = [];
  const parts: string[] = [];
  for (const item of plan) {
    if (item.action === "delete") {
      lines.push("apply_patch: delete " + item.path);
      if (!parts.includes("delete")) parts.push("delete");
    } else if (item.action === "move") {
      lines.push("apply_patch: move " + (item.from ?? "?") + " -> " + item.path);
      if (!parts.includes("move")) parts.push("move");
    }
  }
  return { summary: lines.join("\n"), rule: "apply_patch " + parts.join("+") };
}

// ------------------------------------------------------------------ applying

async function ensureParent(dir: string, created: string[]): Promise<void> {
  const missing: string[] = [];
  let current = dir;
  for (let depth = 0; depth < 64; depth += 1) {
    try {
      await stat(current);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      missing.push(current);
      const parent = dirname(current);
      if (parent === current) break;
      current = parent;
    }
  }
  for (let i = missing.length - 1; i >= 0; i -= 1) {
    await mkdir(missing[i]);
    created.push(missing[i]);
  }
}

/** Writes the planned files. Any failure puts every touched file back. */
async function applyPlan(plan: PlannedFile[]): Promise<void> {
  const journal: JournalEntry[] = [];
  const createdDirs: string[] = [];

  try {
    for (const item of plan) {
      if (item.action === "delete") {
        journal.push({ real: item.real, shown: item.path, existed: true, original: item.original });
        await rm(item.real);
        continue;
      }

      await ensureParent(dirname(item.real), createdDirs);
      if (item.action === "move") {
        const source = item.sourceReal as string;
        journal.push({ real: source, shown: item.from ?? source, existed: true, original: item.original });
        journal.push({ real: item.real, shown: item.path, existed: false });
        await writeFile(item.real, item.content as Buffer);
        await rm(source);
      } else {
        journal.push({
          real: item.real,
          shown: item.path,
          existed: item.action === "update",
          original: item.original,
        });
        await writeFile(item.real, item.content as Buffer);
      }
    }
  } catch (error) {
    const failures: string[] = [];
    for (let i = journal.length - 1; i >= 0; i -= 1) {
      const entry = journal[i];
      try {
        if (entry.existed && entry.original !== undefined) await writeFile(entry.real, entry.original);
        else await rm(entry.real, { force: true });
      } catch (restoreError) {
        failures.push(entry.shown + ": " + (restoreError as Error).message);
      }
    }
    for (let i = createdDirs.length - 1; i >= 0; i -= 1) {
      try {
        await rm(createdDirs[i], { recursive: false });
      } catch {
        /* still holds files, or already gone */
      }
    }
    throw new PatchApplyError(error instanceof Error ? error.message : String(error), failures);
  }
}

function describeResult(item: PlannedFile): Record<string, unknown> {
  const out: Record<string, unknown> = { path: item.path, action: item.action };
  if (item.from !== undefined) out.from = item.from;
  if (item.action !== "delete") {
    out.added = item.added;
    out.removed = item.removed;
  }
  return out;
}

function rollbackReport(plan: PlannedFile[]): Array<{ path: string; status: string }> {
  const out: Array<{ path: string; status: string }> = [];
  for (const item of plan) {
    if (item.action === "add" || item.action === "move") out.push({ path: item.path, status: "not_created" });
    if (item.from !== undefined) out.push({ path: item.from, status: "unchanged" });
    else if (item.action !== "add") out.push({ path: item.path, status: "unchanged" });
  }
  return out;
}

// ------------------------------------------------------------------ tool

export interface ApplyPatchArgs {
  patch: string;
  dry_run?: boolean;
  confirmation_id?: string;
  id?: string;
}

export async function applyPatchTool(args: ApplyPatchArgs, signal?: AbortSignal): Promise<ToolResult> {
  const text = args.patch ?? "";
  if (text.trim() === "") return fail("invalid_argument", "patch must not be empty");
  if (text.length > MAX_PATCH_CHARS) {
    return fail("invalid_argument", "patch is " + text.length + " characters; the limit is " + MAX_PATCH_CHARS);
  }
  const conversationId = normalizeConversationId(args.id).id;

  try {
    const parsed = parsePatch(text);
    const confirmationId = args.confirmation_id;

    // Checked before the patch itself, so an id that was already used reports
    // that instead of a file that the earlier call deleted.
    const approved = confirmationId === undefined ? undefined : getPending(confirmationId);
    if (confirmationId !== undefined && (approved === undefined || approved.approvedAt === undefined)) {
      return fail("invalid_confirmation", "confirmation_id is unknown, expired, not approved yet, or already used");
    }

    const plan = await buildPlan(parsed.operations, parsed.eol);
    const { summary, rule } = confirmationSummary(plan);

    if (args.dry_run === true) {
      return ok({
        applied: false,
        dry_run: true,
        needs_confirmation: summary !== "",
        files: plan.map(describeResult),
      });
    }

    if (summary !== "") {
      if (confirmationId !== undefined) {
        if (approved?.command !== summary) {
          return fail("invalid_confirmation", "confirmation_id belongs to a different patch; send the same patch again");
        }
        if (consumeApproved(confirmationId) === undefined) {
          return fail("invalid_confirmation", "confirmation_id is unknown, expired, not approved yet, or already used");
        }
      } else {
        const requestSignal = getRequestSignal();
        const signals = [signal, requestSignal].filter((item): item is AbortSignal => item !== undefined);
        const combined = signals.length === 0 ? undefined : signals.length === 1 ? signals[0] : AbortSignal.any(signals);
        const decision = await askConsoleConfirmation({ command: summary, cwd: await workspaceRoot(), match: rule, signal: combined });
        if (decision === "approved") {
          recordConsoleApproval({ command: summary, cwd: await workspaceRoot(), conversationId });
        } else if (decision === "unavailable") {
          const root = await workspaceRoot();
          const pending = createPending({
            command: summary,
            cwd: root,
            timeoutMs: config.defaultTimeoutMs,
            conversationId,
          });
          const origin = config.publicUrl ?? "http://" + config.host + ":" + config.port;
          return confirmationRequired({
            confirmation_id: pending.id,
            confirmation_url: origin + "/confirm/" + pending.id,
            summary,
            ttl_minutes: Math.round(config.confirmTtlMs / 60_000),
          });
        } else {
          const reason =
            decision === "timed_out"
              ? "the confirmation timed out"
              : decision === "aborted"
                ? "the client disconnected"
                : "the user did not approve";
          return denied("Nothing was changed: " + reason + ". Do not retry or rewrite the patch to avoid the confirmation.");
        }
      }
    }

    try {
      await applyPlan(plan);
    } catch (error) {
      if (error instanceof PatchApplyError) {
        const clean = error.restoreFailures.length === 0;
        log("error", "apply_patch failed" + (clean ? " and was rolled back" : " and could not be fully rolled back") + ": " + error.message);
        return failWith(
          "patch_failed",
          clean
            ? "the patch was not applied and every touched file is back to its original state: " + error.message
            : "the patch failed and some files could not be restored: " + error.message,
          {
            rolled_back: clean,
            files: rollbackReport(plan),
            ...(clean ? {} : { restore_failures: error.restoreFailures }),
          },
        );
      }
      throw error;
    }

    for (const item of plan) {
      log("info", "apply_patch " + item.action + " " + (item.from === undefined ? item.path : item.from + " -> " + item.path));
    }
    return ok({ applied: true, files: plan.map(describeResult) });
  } catch (error) {
    if (error instanceof PatchError) return fail(error.code, error.message);
    if (error instanceof WorkspaceError) return fail(error.code, error.message);
    return fail("internal_error", error instanceof Error ? error.message : String(error));
  }
}
