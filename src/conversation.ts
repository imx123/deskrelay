import { randomBytes } from "node:crypto";
import { log } from "./log.js";

/** Issued ids look like c-4f1c9a0b7d2e6f38: short enough to copy, long enough to be unique. */
const ID_PATTERN = /^[A-Za-z0-9_-]{4,64}$/;
const MAX_TRACKED = 5000;

export interface NormalizedId {
  id?: string;
  /** "ok" when the id is well formed, "sanitized" when it had to be cleaned, "missing" when there was none. */
  state: "ok" | "sanitized" | "missing";
}

export function newConversationId(): string {
  return "c-" + randomBytes(8).toString("hex");
}

export function isWellFormedId(value: unknown): value is string {
  return typeof value === "string" && ID_PATTERN.test(value.trim());
}

/**
 * Turns whatever the client sent into an id that is safe to log and to group by.
 * A malformed id is cleaned rather than rejected, so a bad id never blocks a call.
 */
export function normalizeConversationId(value: unknown): NormalizedId {
  if (typeof value !== "string") return { state: "missing" };
  const trimmed = value.trim();
  if (trimmed === "") return { state: "missing" };
  if (ID_PATTERN.test(trimmed)) return { id: trimmed, state: "ok" };
  const sanitized = trimmed.replace(/[^A-Za-z0-9_-]+/g, "_").slice(0, 64);
  return sanitized === "" ? { state: "missing" } : { id: sanitized, state: "sanitized" };
}

const tracked = new Map<string, { firstSeen: string; lastSeen: string; calls: number }>();

/** Logs the first time an id is used, so the log shows where each conversation starts. */
export function noteConversation(id: string | undefined, tool: string): void {
  if (id === undefined) return;
  const now = new Date().toISOString();
  const entry = tracked.get(id);
  if (entry !== undefined) {
    entry.calls += 1;
    entry.lastSeen = now;
    return;
  }
  if (tracked.size >= MAX_TRACKED) {
    const oldest = tracked.keys().next();
    if (oldest.done !== true) tracked.delete(oldest.value);
  }
  tracked.set(id, { firstSeen: now, lastSeen: now, calls: 1 });
  log("info", "conversation first seen id=" + id + " tool=" + tool);
}
