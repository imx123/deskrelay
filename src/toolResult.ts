export interface ToolError {
  code: string;
  message: string;
}

export interface ToolEnvelope<T> {
  success: boolean;
  data?: T;
  error?: ToolError;
  truncated: boolean;
  next_cursor: string | null;
  next_offset: number | null;
}

/** One content block of a tool result: JSON text, or an image as Base64. */
export type ToolContent = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };

export interface ToolResult {
  // The SDK's CallToolResult has an index signature; interfaces do not get an
  // implicit one, so declare it here to stay assignable.
  [key: string]: unknown;
  content: ToolContent[];
  isError: boolean;
}

export interface Paging {
  truncated?: boolean;
  next_cursor?: string | null;
  next_offset?: number | null;
}

function textResult(value: unknown, isError: boolean): ToolResult {
  return { content: [{ type: "text", text: JSON.stringify(value) }], isError };
}

/** Success envelope: one JSON object, no second serialization layer. */
export function ok<T>(data: T, paging: Paging = {}): ToolResult {
  const envelope: ToolEnvelope<T> = {
    success: true,
    data,
    truncated: paging.truncated ?? false,
    next_cursor: paging.next_cursor ?? null,
    next_offset: paging.next_offset ?? null,
  };
  return textResult(envelope, false);
}

/**
 * Success envelope for a multimodal result: one text block with the JSON envelope
 * (the metadata) and one image block with the pixels as Base64.
 */
export function okImage(meta: Record<string, unknown>, base64Data: string, mimeType: string): ToolResult {
  const envelope: ToolEnvelope<Record<string, unknown>> = {
    success: true,
    data: meta,
    truncated: false,
    next_cursor: null,
    next_offset: null,
  };
  return {
    content: [
      { type: "text", text: JSON.stringify(envelope) },
      { type: "image", data: base64Data, mimeType },
    ],
    isError: false,
  };
}

/** Failure envelope; `isError` makes the client treat it as a failed call. */
export function fail(code: string, message: string): ToolResult {
  return textResult({ success: false, error: { code, message } }, true);
}

/** Failure envelope with extra fields, for example the state of files after a rollback. */
export function failWith(code: string, message: string, details: Record<string, unknown> = {}): ToolResult {
  return textResult(
    { success: false, error: { code, message }, ...details, truncated: false, next_cursor: null, next_offset: null },
    true,
  );
}

/** Nothing ran yet: the user has to approve first. Not a tool failure. */
export function confirmationRequired(details: {
  confirmation_id: string;
  confirmation_url: string;
  summary: string;
  ttl_minutes: number;
}): ToolResult {
  return textResult({ success: false, status: "confirmation_required", ...details }, false);
}

/** A human said no. Not a tool failure: the model must not retry. */
export function denied(message: string): ToolResult {
  return textResult({ success: false, status: "confirmation_denied", message }, false);
}
