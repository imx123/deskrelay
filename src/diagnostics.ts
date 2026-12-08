import type { IncomingMessage } from "node:http";
import { config } from "./config.js";
import { normalizeConversationId, noteConversation } from "./conversation.js";
import { log } from "./log.js";

const MAX_VALUE_CHARS = 300;

/** Headers that say who is calling, never what they are allowed to do. */
const ALLOWED_HEADERS = new Set([
  "user-agent",
  "accept",
  "accept-language",
  "accept-encoding",
  "host",
  "origin",
  "referer",
  "content-type",
  "mcp-session-id",
  "mcp-protocol-version",
  "x-forwarded-for",
  "x-forwarded-proto",
  "x-forwarded-host",
  "x-real-ip",
  "x-request-id",
  "x-client-id",
  "traceparent",
  "tracestate",
]);

/** Prefixes for identity and tracing headers a client or proxy may add. */
const ALLOWED_PREFIXES = ["x-goog", "tailscale-", "x-mcp-", "x-client-", "x-request-", "x-trace-", "x-correlation-"];

/** Belt and braces: anything that smells like a credential is dropped even if allow-listed. */
const DENIED = /authorization|cookie|token|secret|key|password|credential|signature/i;

function clean(value: string): string {
  const flat = value.replace(/[\u0000-\u001f\u007f]+/g, " ").trim();
  return flat.length > MAX_VALUE_CHARS ? flat.slice(0, MAX_VALUE_CHARS) + "...(truncated)" : flat;
}

/** The request headers that are safe to record, with control characters removed. */
export function safeHeaders(req: IncomingMessage): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [rawName, rawValue] of Object.entries(req.headers)) {
    const name = rawName.toLowerCase();
    if (DENIED.test(name)) continue;
    if (!ALLOWED_HEADERS.has(name) && !ALLOWED_PREFIXES.some((prefix) => name.startsWith(prefix))) continue;
    const value = Array.isArray(rawValue) ? rawValue.join(", ") : rawValue;
    if (typeof value !== "string" || value === "") continue;
    out[name] = clean(value);
  }
  return out;
}

function firstMessage(body: unknown): Record<string, unknown> | undefined {
  const candidate = Array.isArray(body) ? body[0] : body;
  if (typeof candidate !== "object" || candidate === null) return undefined;
  return candidate as Record<string, unknown>;
}

function text(value: unknown): string {
  if (typeof value === "string") return value;
  if (value === undefined || value === null) return "";
  return clean(JSON.stringify(value) ?? "");
}

function quoted(value: string): string {
  return JSON.stringify(value);
}

/**
 * One log line per MCP request: the JSON-RPC method, what initialize says about the
 * client, the tool name for tools/call, and the safe request headers. This is what
 * shows whether a client sends anything that could tell two conversations apart.
 * Authorization, cookies and anything credential-shaped are never written.
 */
export function logMcpRequest(req: IncomingMessage, body: unknown): void {
  if (!config.diagnosticLog) return;

  const message = firstMessage(body);
  const method = typeof message?.method === "string" ? message.method : "(none)";
  const params = (message?.params ?? {}) as Record<string, unknown>;
  const parts = ["mcp request method=" + method];

  if (method === "initialize") {
    const clientInfo = (params.clientInfo ?? {}) as Record<string, unknown>;
    parts.push("client=" + quoted(text(clientInfo.name)) + "/" + quoted(text(clientInfo.version)));
    if (clientInfo.title !== undefined) parts.push("client_title=" + quoted(text(clientInfo.title)));
    parts.push("protocol=" + quoted(text(params.protocolVersion)));
    if (params.capabilities !== undefined) parts.push("capabilities=" + quoted(text(params.capabilities)));
  }
  if (method === "tools/call") {
    const toolName = text(params.name);
    const toolArguments = (params.arguments ?? {}) as Record<string, unknown>;
    const conversation = normalizeConversationId(toolArguments.id);
    parts.push("tool=" + quoted(toolName));
    parts.push("id=" + quoted(conversation.id ?? "(missing)"));
    if (conversation.state === "sanitized") parts.push("id_sanitized=true");
    noteConversation(conversation.id, toolName);
  }
  if (params._meta !== undefined) parts.push("meta=" + quoted(text(params._meta)));

  for (const [name, value] of Object.entries(safeHeaders(req))) parts.push(name + "=" + quoted(value));
  log("info", parts.join(" "));
}
