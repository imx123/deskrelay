import { lstat, mkdir, open, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { detectBom, encodeFileText } from "./encoding.js";
import { fail, ok, type ToolResult } from "./toolResult.js";
import { splitLines, toFailure, toPosix } from "./toolCommon.js";
import { resolveWorkspacePath } from "./workspace.js";

export interface WriteFileArgs {
  path: string;
  content: string;
  overwrite?: boolean;
  create_dirs?: boolean;
  eol?: "keep" | "lf" | "crlf";
  id?: string;
}

/** Encodings an overwrite may keep. Anything else would be silently corrupted by a UTF-8 write. */
const WRITABLE_ENCODINGS = new Set(["utf-8", "utf-8-bom", "utf-16le", "utf-16be"]);

/** The encoding an existing file uses, read from its first bytes; UTF-8 when it has no BOM. */
async function existingEncoding(real: string): Promise<string> {
  const handle = await open(real, "r");
  try {
    const head = Buffer.alloc(4);
    const { bytesRead } = await handle.read(head, 0, head.length, 0);
    return detectBom(head.subarray(0, bytesRead))?.encoding ?? "utf-8";
  } finally {
    await handle.close();
  }
}

/**
 * Writes a whole file. An existing file is only replaced when overwrite is true,
 * so a mistaken path can never destroy content; small edits belong in apply_patch.
 */
export async function writeFileTool(args: WriteFileArgs): Promise<ToolResult> {
  try {
    const resolved = await resolveWorkspacePath(args.path);
    const overwrite = args.overwrite ?? false;
    const createDirs = args.create_dirs ?? true;
    const shown = toPosix(resolved.relative);

    let existed = false;
    let encoding = "utf-8";
    try {
      const info = await lstat(resolved.real);
      if (info.isDirectory()) return fail("not_a_file", "Target is a directory: " + shown);
      existed = true;
      encoding = await existingEncoding(resolved.real);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }

    if (existed && !overwrite) {
      return fail("file_exists", "File already exists: " + shown + ". Set overwrite: true or use apply_patch.");
    }
    if (existed && !WRITABLE_ENCODINGS.has(encoding)) {
      return fail(
        "unsupported_encoding",
        "Cannot overwrite " + shown + ": it is " + encoding + " and only UTF-8 and UTF-16 files are written.",
      );
    }

    if (createDirs) await mkdir(dirname(resolved.real), { recursive: true });

    let text = args.content;
    if (args.eol === "lf") text = text.replace(/\r\n/g, "\n");
    else if (args.eol === "crlf") text = text.replace(/\r?\n/g, "\r\n");

    const buffer = encodeFileText(text, encoding);
    await writeFile(resolved.real, buffer);

    return ok({
      path: shown,
      created: !existed,
      overwritten: existed,
      bytes_written: buffer.byteLength,
      lines: splitLines(text).length,
      encoding,
      eol: args.eol ?? "keep",
    });
  } catch (error) {
    return toFailure(error);
  }
}
