import { fail, type ToolResult } from "./toolResult.js";
import { WorkspaceError } from "./workspace.js";

/** Windows separators become forward slashes, so every tool reports the same path shape. */
export function toPosix(path: string): string {
  return path.replace(/\\/g, "/");
}

export interface Line {
  text: string;
  /** The terminator that followed the text; "" for a final line that has none. */
  eol: string;
}

/** Splits text into lines and remembers each terminator, so edits can write them back. */
export function splitLines(text: string): Line[] {
  const lines: Line[] = [];
  let start = 0;
  let index = 0;
  while (index < text.length) {
    const char = text[index];
    if (char !== "\r" && char !== "\n") {
      index += 1;
      continue;
    }
    const eol = char === "\r" && text[index + 1] === "\n" ? "\r\n" : char;
    lines.push({ text: text.slice(start, index), eol });
    index += eol.length;
    start = index;
  }
  if (start < text.length) lines.push({ text: text.slice(start), eol: "" });
  return lines;
}

export function joinLines(lines: Line[]): string {
  let out = "";
  for (const line of lines) out += line.text + line.eol;
  return out;
}

/** The terminator most lines use; LF when the file has none. */
export function dominantEol(lines: Line[]): string {
  const counts = new Map<string, number>();
  for (const line of lines) {
    if (line.eol === "") continue;
    counts.set(line.eol, (counts.get(line.eol) ?? 0) + 1);
  }
  let best = "\n";
  let bestCount = 0;
  for (const [eol, count] of counts) {
    if (count > bestCount) {
      best = eol;
      bestCount = count;
    }
  }
  return best;
}

/** Maps an exception to a failure envelope with a stable error code. */
export function toFailure(error: unknown): ToolResult {
  if (error instanceof WorkspaceError) return fail(error.code, error.message);
  const code = (error as NodeJS.ErrnoException | null)?.code;
  const message = error instanceof Error ? error.message : String(error);
  if (code === "ENOENT") return fail("not_found", message);
  if (code === "EACCES" || code === "EPERM") return fail("permission_denied", message);
  if (code === "EISDIR") return fail("not_a_file", message);
  if (code === "ENOTDIR") return fail("not_a_directory", message);
  return fail("internal_error", message);
}

/** Returns a failure envelope when value is not an integer inside [min, max]. */
export function checkInt(name: string, value: number, min: number, max: number): ToolResult | undefined {
  if (!Number.isInteger(value) || value < min || value > max) {
    return fail(
      "invalid_argument",
      name + " must be an integer between " + min + " and " + max + " (got " + value + ")",
    );
  }
  return undefined;
}
