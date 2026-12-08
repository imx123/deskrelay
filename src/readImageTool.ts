import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { stat } from "node:fs/promises";
import { extname, join } from "node:path";
import { CHILD_ENV, killTree } from "./childProcess.js";
import { decodeOutput } from "./encoding.js";
import { log } from "./log.js";
import { fail, okImage, type ToolResult } from "./toolResult.js";
import { checkInt, toFailure, toPosix } from "./toolCommon.js";
import { resolveWorkspacePath } from "./workspace.js";

/** Formats System.Drawing can open. WebP depends on the codecs installed on the machine. */
const SUPPORTED_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".webp", ".bmp", ".gif"]);
const MAX_SOURCE_BYTES = 20 * 1024 * 1024;
const CONVERT_TIMEOUT_MS = 60_000;
const RETURNED_MIME_TYPE = "image/jpeg";

export const READ_IMAGE_DEFAULT_MAX_DIMENSION = 1568;
export const READ_IMAGE_MIN_MAX_DIMENSION = 256;
export const READ_IMAGE_MAX_MAX_DIMENSION = 4096;
export const READ_IMAGE_DEFAULT_QUALITY = 82;
export const READ_IMAGE_MIN_QUALITY = 30;
export const READ_IMAGE_MAX_QUALITY = 95;

/**
 * Resize and JPEG-encode in memory with Windows PowerShell and System.Drawing.
 * The file path and the two numbers travel in environment variables, so nothing
 * from the caller ends up in the command text.
 */
const CONVERT_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "Add-Type -AssemblyName System.Drawing",
  "$path = $env:READ_IMAGE_PATH",
  "$maxDim = [int]$env:READ_IMAGE_MAX",
  "$quality = [long]$env:READ_IMAGE_QUALITY",
  "$img = $null",
  "$bmp = $null",
  "$g = $null",
  "$ms = $null",
  "try {",
  "  $img = [System.Drawing.Image]::FromFile($path)",
  "  $ow = $img.Width",
  "  $oh = $img.Height",
  "  $scale = [Math]::Min($maxDim / [double]$ow, $maxDim / [double]$oh)",
  "  if ($scale -gt 1) { $scale = 1 }",
  "  $nw = [int][Math]::Max(1, [Math]::Round($ow * $scale))",
  "  $nh = [int][Math]::Max(1, [Math]::Round($oh * $scale))",
  "  $bmp = New-Object System.Drawing.Bitmap($nw, $nh)",
  "  $g = [System.Drawing.Graphics]::FromImage($bmp)",
  "  $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic",
  "  $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality",
  "  $g.Clear([System.Drawing.Color]::White)",
  "  $rect = New-Object System.Drawing.Rectangle(0, 0, $nw, $nh)",
  "  $g.DrawImage($img, $rect, 0, 0, $ow, $oh, [System.Drawing.GraphicsUnit]::Pixel)",
  "  $g.Dispose()",
  "  $g = $null",
  "  $codec = [System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq 'image/jpeg' } | Select-Object -First 1",
  "  $ep = New-Object System.Drawing.Imaging.EncoderParameters(1)",
  "  $ep.Param[0] = New-Object System.Drawing.Imaging.EncoderParameter([System.Drawing.Imaging.Encoder]::Quality, $quality)",
  "  $ms = New-Object System.IO.MemoryStream",
  "  $bmp.Save($ms, $codec, $ep)",
  "  $b64 = [Convert]::ToBase64String($ms.ToArray())",
  "  $out = @{ ok = $true; ow = $ow; oh = $oh; w = $nw; h = $nh; jpeg = $ms.Length; b64 = $b64 }",
  "  [Console]::Out.Write(($out | ConvertTo-Json -Compress))",
  "} catch {",
  "  $out = @{ ok = $false; code = 'decode_failed'; message = $_.Exception.Message }",
  "  [Console]::Out.Write(($out | ConvertTo-Json -Compress))",
  "} finally {",
  "  if ($g -ne $null) { $g.Dispose() }",
  "  if ($bmp -ne $null) { $bmp.Dispose() }",
  "  if ($img -ne $null) { $img.Dispose() }",
  "  if ($ms -ne $null) { $ms.Dispose() }",
  "}",
].join("\n");

interface ConverterOutput {
  ok?: boolean;
  ow?: number;
  oh?: number;
  w?: number;
  h?: number;
  jpeg?: number;
  b64?: string;
  code?: string;
  message?: string;
}

interface ConvertRun {
  stdout: Buffer;
  stderr: Buffer;
  timedOut: boolean;
  spawnError?: string;
}

/** Windows PowerShell 5.1, which ships with Windows and carries System.Drawing. */
function converterPath(): string {
  const root = process.env.SystemRoot ?? "C:\\Windows";
  const full = join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  return existsSync(full) ? full : "powershell.exe";
}

function convert(real: string, maxDimension: number, quality: number): Promise<ConvertRun> {
  return new Promise<ConvertRun>((resolveRun) => {
    const child = spawn(
      converterPath(),
      [
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-EncodedCommand",
        Buffer.from(CONVERT_SCRIPT, "utf16le").toString("base64"),
      ],
      {
        cwd: process.cwd(),
        env: {
          ...CHILD_ENV,
          READ_IMAGE_PATH: real,
          READ_IMAGE_MAX: String(maxDimension),
          READ_IMAGE_QUALITY: String(quality),
        },
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );

    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let timedOut = false;
    let settled = false;
    let timer: NodeJS.Timeout | undefined;

    const finish = (spawnError?: string): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      resolveRun({
        stdout: Buffer.concat(out),
        stderr: Buffer.concat(err),
        timedOut,
        ...(spawnError === undefined ? {} : { spawnError }),
      });
    };

    timer = setTimeout(() => {
      timedOut = true;
      killTree(child);
      setTimeout(() => finish(), 2_000).unref();
    }, CONVERT_TIMEOUT_MS);

    child.stdout?.on("data", (chunk: Buffer) => out.push(chunk));
    child.stderr?.on("data", (chunk: Buffer) => {
      if (err.length < 32) err.push(chunk);
    });
    child.on("error", (error: Error) => finish(error.message));
    child.on("close", () => finish());
  });
}

export interface ReadImageArgs {
  path: string;
  max_dimension?: number;
  quality?: number;
  id?: string;
}

/**
 * Reads an image from the workspace and returns it as a JPEG image content block,
 * scaled down so that neither side exceeds max_dimension. The original bytes are
 * never returned: what comes back is a re-encoded JPEG that is small enough to look at.
 */
export async function readImageTool(args: ReadImageArgs): Promise<ToolResult> {
  try {
    const resolved = await resolveWorkspacePath(args.path);
    const shown = toPosix(resolved.relative);

    const maxDimension = args.max_dimension ?? READ_IMAGE_DEFAULT_MAX_DIMENSION;
    const badDimension = checkInt(
      "max_dimension",
      maxDimension,
      READ_IMAGE_MIN_MAX_DIMENSION,
      READ_IMAGE_MAX_MAX_DIMENSION,
    );
    if (badDimension !== undefined) return badDimension;

    const quality = args.quality ?? READ_IMAGE_DEFAULT_QUALITY;
    const badQuality = checkInt("quality", quality, READ_IMAGE_MIN_QUALITY, READ_IMAGE_MAX_QUALITY);
    if (badQuality !== undefined) return badQuality;

    const info = await stat(resolved.real);
    if (!info.isFile()) return fail("not_a_file", "Not a file: " + shown);

    const extension = extname(resolved.real).toLowerCase();
    if (!SUPPORTED_EXTENSIONS.has(extension)) {
      return fail(
        "unsupported_format",
        "Unsupported image format " +
          (extension === "" ? "(no extension)" : extension) +
          " for " +
          shown +
          ". Supported: .png, .jpg, .jpeg, .webp, .bmp, .gif.",
      );
    }
    if (info.size > MAX_SOURCE_BYTES) {
      return fail(
        "file_too_large",
        shown + " is " + info.size + " bytes; the limit is " + MAX_SOURCE_BYTES + " bytes (20 MB).",
      );
    }

    const run = await convert(resolved.real, maxDimension, quality);
    if (run.spawnError !== undefined) {
      return fail("converter_unavailable", "Could not start powershell.exe: " + run.spawnError);
    }
    if (run.timedOut) {
      return fail("timeout", "Converting " + shown + " did not finish within " + CONVERT_TIMEOUT_MS + " ms.");
    }

    // Windows PowerShell writes in the console code page, so a localized exception
    // message is not UTF-8; decodeOutput falls back to that code page.
    const output = await decodeOutput(run.stdout, false);
    let parsed: ConverterOutput;
    try {
      parsed = JSON.parse(output) as ConverterOutput;
    } catch {
      const stderr = await decodeOutput(run.stderr, false);
      return fail(
        "internal_error",
        "Unexpected converter output: " + output.slice(0, 200) + (stderr.trim() === "" ? "" : " | stderr: " + stderr.slice(0, 200)),
      );
    }

    if (parsed.ok !== true) {
      const detail = parsed.message ?? "The image could not be decoded.";
      const hint =
        extension === ".webp"
          ? " System.Drawing (GDI+) has no WebP decoder of its own; this format only works when the machine provides one."
          : "";
      return fail(parsed.code ?? "decode_failed", detail + hint);
    }

    const base64 = typeof parsed.b64 === "string" ? parsed.b64 : "";
    if (base64 === "" || !/^[A-Za-z0-9+/]+={0,2}$/.test(base64)) {
      return fail("internal_error", "The converter returned data that is not Base64.");
    }

    const originalWidth = Number(parsed.ow);
    const originalHeight = Number(parsed.oh);
    const width = Number(parsed.w);
    const height = Number(parsed.h);
    const jpegBytes = Number(parsed.jpeg);
    const sizes = [originalWidth, originalHeight, width, height, jpegBytes];
    if (!sizes.every((value) => Number.isFinite(value) && value > 0)) {
      return fail("internal_error", "The converter returned invalid dimensions.");
    }

    log(
      "info",
      "read_image " +
        shown +
        " " +
        originalWidth +
        "x" +
        originalHeight +
        " -> " +
        width +
        "x" +
        height +
        " payload_bytes=" +
        base64.length,
    );

    return okImage(
      {
        path: shown,
        original_size: { width: originalWidth, height: originalHeight },
        returned_size: { width, height },
        mime_type: RETURNED_MIME_TYPE,
        payload_bytes: base64.length,
        original_bytes: info.size,
        jpeg_bytes: jpegBytes,
        source_format: extension,
        max_dimension: maxDimension,
        quality,
        resized: width !== originalWidth || height !== originalHeight,
      },
      base64,
      RETURNED_MIME_TYPE,
    );
  } catch (error) {
    return toFailure(error);
  }
}
