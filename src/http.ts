import type { IncomingMessage, ServerResponse } from "node:http";
import { config } from "./config.js";

export function headerValue(req: IncomingMessage, name: string): string | undefined {
  const value = req.headers[name];
  return Array.isArray(value) ? value[0] : value;
}

/**
 * The origin clients see. Behind Tailscale Funnel that is the public https://host:port,
 * which the proxy reports through X-Forwarded-Proto and X-Forwarded-Host.
 */
export function publicOrigin(req: IncomingMessage): string {
  if (config.publicUrl !== undefined) return config.publicUrl;
  if (config.trustProxy) {
    const host = headerValue(req, "x-forwarded-host")?.split(",")[0]?.trim() ?? headerValue(req, "host");
    if (host !== undefined && host !== "") {
      const proto = headerValue(req, "x-forwarded-proto")?.split(",")[0]?.trim();
      return `${proto === "http" ? "http" : "https"}://${host}`;
    }
  }
  return `http://${config.host}:${config.port}`;
}

export function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  headers?: Record<string, string>,
): void {
  if (res.headersSent) {
    res.end();
    return;
  }
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(payload),
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    ...headers,
  });
  res.end(payload);
}

export function sendJsonRpcError(res: ServerResponse, status: number, code: number, message: string): void {
  sendJson(res, status, { jsonrpc: "2.0", error: { code, message }, id: null });
}

export function sendHtml(res: ServerResponse, status: number, html: string): void {
  if (res.headersSent) {
    res.end();
    return;
  }
  res.writeHead(status, {
    "content-type": "text/html; charset=utf-8",
    "content-length": Buffer.byteLength(html),
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "x-frame-options": "DENY",
    "referrer-policy": "no-referrer",
  });
  res.end(html);
}

export function sendRedirect(res: ServerResponse, location: string): void {
  res.writeHead(302, { location, "cache-control": "no-store", "content-length": "0" });
  res.end();
}

export class BodyTooLargeError extends Error {}

export class BodyParseError extends Error {}

/** Reads the body with a byte cap, draining the stream so the response is never truncated. */
export async function readRawBody(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  let tooLarge = false;
  const hardCap = maxBytes * 16;

  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > maxBytes) {
      tooLarge = true;
      chunks.length = 0;
      if (size > hardCap) {
        req.destroy();
        break;
      }
      continue;
    }
    chunks.push(chunk);
  }

  if (tooLarge) throw new BodyTooLargeError();
  if (size === 0) throw new BodyParseError("empty request body");
  return Buffer.concat(chunks);
}

export async function readJsonBody(req: IncomingMessage, maxBytes: number): Promise<unknown> {
  const raw = await readRawBody(req, maxBytes);
  try {
    return JSON.parse(raw.toString("utf8"));
  } catch {
    throw new BodyParseError("invalid JSON");
  }
}

export async function readFormBody(req: IncomingMessage, maxBytes: number): Promise<Record<string, string>> {
  const raw = await readRawBody(req, maxBytes);
  const result: Record<string, string> = {};
  for (const [key, value] of new URLSearchParams(raw.toString("utf8"))) {
    result[key] = value;
  }
  return result;
}
