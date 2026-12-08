import { spawn } from "node:child_process";
import { CHILD_ENV, killTree } from "./childProcess.js";
import { config } from "./config.js";

// Windows code page -> label understood by TextDecoder (WHATWG encoding names).
export const CODEPAGE_LABELS: Record<number, string> = {
  866: "ibm866",
  874: "windows-874",
  932: "shift_jis",
  936: "gbk",
  949: "euc-kr",
  950: "big5",
  1250: "windows-1250",
  1251: "windows-1251",
  1252: "windows-1252",
  1253: "windows-1253",
  1254: "windows-1254",
  1255: "windows-1255",
  1256: "windows-1256",
  1257: "windows-1257",
  1258: "windows-1258",
  54936: "gb18030",
  65001: "utf-8",
};

let consoleEncoding: Promise<string | undefined> | undefined;

/**
 * With stdout redirected to a pipe, pwsh writes bytes in the console output code
 * page, not UTF-8. The probe runs once and is cached; it uses the same stdio shape
 * as a real command, so the answer matches what the command processes will use.
 */
export function detectConsoleEncoding(): Promise<string | undefined> {
  consoleEncoding ??= new Promise<string | undefined>((resolvePromise) => {
    let done = false;
    let output = "";

    const probe = spawn(
      config.pwshPath,
      ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", "[Console]::OutputEncoding.CodePage"],
      { windowsHide: true, env: CHILD_ENV, stdio: ["ignore", "pipe", "ignore"] },
    );

    const settle = (value: string | undefined): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolvePromise(value);
    };

    const timer = setTimeout(() => {
      killTree(probe);
      settle(undefined);
    }, 10_000);

    probe.stdout?.on("data", (chunk: Buffer) => {
      output += chunk.toString("latin1");
    });
    probe.on("error", () => settle(undefined));
    probe.on("close", () => settle(CODEPAGE_LABELS[Number.parseInt(output.trim(), 10)]));
  });
  return consoleEncoding;
}

/**
 * UTF-8 when the bytes are valid UTF-8, otherwise the console code page. cutAt says
 * which end a byte-limit cut sliced a multi-byte sequence at, so those bytes can be
 * skipped instead of failing the whole decode.
 */
export async function decodeOutput(
  buffer: Buffer,
  truncated: boolean,
  cutAt: "end" | "start" = "end",
): Promise<string> {
  if (buffer.length === 0) return "";

  const strictUtf8 = new TextDecoder("utf-8", { fatal: true });
  for (let drop = 0; drop <= (truncated ? 3 : 0); drop += 1) {
    const start = cutAt === "start" ? drop : 0;
    const end = cutAt === "start" ? buffer.length : buffer.length - drop;
    if (end <= start) break;
    try {
      return strictUtf8.decode(buffer.subarray(start, end));
    } catch {
      /* not UTF-8 */
    }
  }

  const fallback = await detectConsoleEncoding();
  if (fallback !== undefined && fallback !== "utf-8") {
    try {
      return new TextDecoder(fallback).decode(buffer);
    } catch {
      /* this Node build does not know the label */
    }
  }
  return buffer.toString("utf8");
}

// ------------------------------------------------------------------ files

const BINARY_SCAN_BYTES = 8_192;

/** NUL bytes or a flood of control characters mean the file is not text. */
export function looksBinary(buffer: Buffer): boolean {
  const end = Math.min(buffer.length, BINARY_SCAN_BYTES);
  if (end === 0) return false;
  let control = 0;
  for (let index = 0; index < end; index += 1) {
    const byte = buffer[index];
    if (byte === 0x00) return true;
    if ((byte >= 0x01 && byte <= 0x08) || (byte >= 0x0e && byte <= 0x1f)) control += 1;
  }
  return control / end > 0.3;
}

export interface Bom {
  encoding: string;
  skip: number;
}

export function detectBom(buffer: Buffer): Bom | undefined {
  if (buffer.length >= 4) {
    if (buffer[0] === 0xff && buffer[1] === 0xfe && buffer[2] === 0x00 && buffer[3] === 0x00) {
      return { encoding: "utf-32le", skip: 4 };
    }
    if (buffer[0] === 0x00 && buffer[1] === 0x00 && buffer[2] === 0xfe && buffer[3] === 0xff) {
      return { encoding: "utf-32be", skip: 4 };
    }
  }
  if (buffer.length >= 3 && buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf) {
    return { encoding: "utf-8-bom", skip: 3 };
  }
  if (buffer.length >= 2 && buffer[0] === 0xff && buffer[1] === 0xfe) return { encoding: "utf-16le", skip: 2 };
  if (buffer.length >= 2 && buffer[0] === 0xfe && buffer[1] === 0xff) return { encoding: "utf-16be", skip: 2 };
  return undefined;
}

function decodeUtf32(buffer: Buffer, littleEndian: boolean): string {
  const usable = buffer.length - (buffer.length % 4);
  let out = "";
  for (let index = 0; index < usable; index += 4) {
    const code = littleEndian ? buffer.readUInt32LE(index) : buffer.readUInt32BE(index);
    out += code <= 0x10ffff ? String.fromCodePoint(code) : "\uFFFD";
  }
  return out;
}

export interface DecodedFile {
  text: string;
  encoding: string;
  binary: boolean;
}

/**
 * Decodes a whole file: BOM first (UTF-8, UTF-16, UTF-32), then strict UTF-8, then
 * the console code page for legacy ANSI text.
 */
export async function decodeFileBuffer(buffer: Buffer): Promise<DecodedFile> {
  const bom = detectBom(buffer);
  if (bom !== undefined) {
    const body = buffer.subarray(bom.skip);
    let text: string;
    if (bom.encoding === "utf-32le") text = decodeUtf32(body, true);
    else if (bom.encoding === "utf-32be") text = decodeUtf32(body, false);
    else if (bom.encoding === "utf-8-bom") text = new TextDecoder("utf-8").decode(body);
    else text = new TextDecoder(bom.encoding).decode(body);
    return { text, encoding: bom.encoding, binary: text.includes("\u0000") };
  }

  if (looksBinary(buffer)) return { text: "", encoding: "binary", binary: true };

  try {
    return { text: new TextDecoder("utf-8", { fatal: true }).decode(buffer), encoding: "utf-8", binary: false };
  } catch {
    const fallback = await detectConsoleEncoding();
    if (fallback !== undefined && fallback !== "utf-8") {
      try {
        return { text: new TextDecoder(fallback).decode(buffer), encoding: fallback, binary: false };
      } catch {
        /* this Node build does not know the label */
      }
    }
    return { text: buffer.toString("utf8"), encoding: "utf-8-lossy", binary: false };
  }
}

/** Encodings apply_patch can write back without changing the file on disk. */
export function encodeFileText(text: string, encoding: string): Buffer {
  switch (encoding) {
    case "utf-8":
      return Buffer.from(text, "utf8");
    case "utf-8-bom":
      return Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(text, "utf8")]);
    case "utf-16le":
      return Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, "utf16le")]);
    case "utf-16be": {
      const little = Buffer.from(text, "utf16le");
      const big = Buffer.alloc(little.length);
      for (let index = 0; index < little.length; index += 2) {
        big[index] = little[index + 1];
        big[index + 1] = little[index];
      }
      return Buffer.concat([Buffer.from([0xfe, 0xff]), big]);
    }
    default:
      throw new Error(`cannot write ${encoding} files`);
  }
}
