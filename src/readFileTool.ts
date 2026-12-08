import { readFile, stat } from "node:fs/promises";
import { decodeFileBuffer } from "./encoding.js";
import { fail, ok, type ToolResult } from "./toolResult.js";
import { checkInt, splitLines, toFailure, toPosix, type Line } from "./toolCommon.js";
import { resolveWorkspacePath } from "./workspace.js";

export const READ_FILE_DEFAULT_LIMIT = 500;
export const READ_FILE_MAX_LIMIT = 5000;

const MAX_FILE_BYTES = 32 * 1024 * 1024;
const MAX_CONTENT_CHARS = 200_000;

export interface ReadFileArgs {
  path: string;
  offset?: number;
  limit?: number;
  id?: string;
}

function lineEndingName(lines: Line[]): string {
  const kinds = new Set<string>();
  for (const line of lines) {
    if (line.eol !== "") kinds.add(line.eol);
  }
  if (kinds.size === 0) return "none";
  if (kinds.size > 1) return "mixed";
  const only = kinds.values().next().value as string;
  if (only === "\r\n") return "crlf";
  if (only === "\n") return "lf";
  return "cr";
}

/**
 * Reads a slice of a text file as plain lines. The text comes back exactly as it
 * is on disk (no line numbers), so it can be fed straight into apply_patch.
 */
export async function readFileTool(args: ReadFileArgs): Promise<ToolResult> {
  const offset = args.offset ?? 1;
  const limit = args.limit ?? READ_FILE_DEFAULT_LIMIT;
  const badOffset = checkInt("offset", offset, 1, Number.MAX_SAFE_INTEGER);
  if (badOffset !== undefined) return badOffset;
  const badLimit = checkInt("limit", limit, 1, READ_FILE_MAX_LIMIT);
  if (badLimit !== undefined) return badLimit;

  try {
    const target = await resolveWorkspacePath(args.path);
    const shown = toPosix(target.relative);
    const info = await stat(target.real);
    if (info.isDirectory()) return fail("not_a_file", shown + " is a directory; use list_directory");
    if (!info.isFile()) return fail("not_a_file", shown + " is not a regular file");
    if (info.size > MAX_FILE_BYTES) {
      return fail("file_too_large", shown + " is " + info.size + " bytes; the limit is " + MAX_FILE_BYTES);
    }

    const decoded = await decodeFileBuffer(await readFile(target.real));
    if (decoded.binary) return fail("binary_file", shown + " looks like a binary file");

    const lines = splitLines(decoded.text);
    const totalLines = lines.length;
    if (totalLines > 0 && offset > totalLines) {
      return fail(
        "offset_out_of_range",
        "offset " + offset + " is past the last line; " + shown + " has " + totalLines + " line(s)",
      );
    }

    const selected: string[] = [];
    let chars = 0;
    let endLine = offset - 1;
    let contentTruncated = false;
    for (let index = offset - 1; index < totalLines && selected.length < limit; index += 1) {
      const text = lines[index].text;
      const room = MAX_CONTENT_CHARS - chars;
      if (room <= 0) break;
      if (text.length > room) {
        selected.push(text.slice(0, room));
        endLine = index + 1;
        contentTruncated = true;
        break;
      }
      selected.push(text);
      chars += text.length + 1;
      endLine = index + 1;
    }

    const truncated = contentTruncated || endLine < totalLines;
    return ok(
      {
        path: shown,
        encoding: decoded.encoding,
        line_ending: lineEndingName(lines),
        total_lines: totalLines,
        start_line: totalLines === 0 ? 0 : offset,
        end_line: endLine,
        content: selected.join("\n"),
        ...(contentTruncated ? { content_truncated: true } : {}),
      },
      { truncated, next_offset: truncated ? endLine + 1 : null },
    );
  } catch (error) {
    return toFailure(error);
  }
}
