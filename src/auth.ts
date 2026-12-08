import { createHash, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { config } from "./config.js";
import { headerValue, publicOrigin, sendJson } from "./http.js";
import { log } from "./log.js";
import { findToken } from "./tokenStore.js";

const digest = (value: string): Buffer => createHash("sha256").update(value, "utf8").digest();

/** Constant-time comparison over fixed-length digests, so neither length nor prefix leaks. */
export function tokenMatches(provided: string): boolean {
  return timingSafeEqual(digest(provided), digest(config.token));
}

export function extractBearerToken(req: IncomingMessage): string | null {
  const header = headerValue(req, "authorization");
  if (!header) return null;
  const match = /^Bearer[ \t]+(\S+)[ \t]*$/i.exec(header);
  return match?.[1] ?? null;
}

/** Per-IP failed-attempt counter that blocks brute force against the token. */
export class AuthFailureLimiter {
  private readonly entries = new Map<string, { count: number; resetAt: number }>();

  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
  ) {}

  isBlocked(ip: string, now = Date.now()): boolean {
    const entry = this.entries.get(ip);
    return entry !== undefined && entry.resetAt > now && entry.count >= this.limit;
  }

  recordFailure(ip: string, now = Date.now()): void {
    const entry = this.entries.get(ip);
    if (entry === undefined || entry.resetAt <= now) {
      this.entries.set(ip, { count: 1, resetAt: now + this.windowMs });
    } else {
      entry.count += 1;
    }
    if (this.entries.size > 5_000) this.prune(now);
  }

  clear(ip: string): void {
    this.entries.delete(ip);
  }

  private prune(now: number): void {
    for (const [ip, entry] of this.entries) {
      if (entry.resetAt <= now) this.entries.delete(ip);
    }
    // Still oversized: every tracked IP is actively failing, so drop the map rather
    // than let it grow without bound.
    if (this.entries.size > 5_000) this.entries.clear();
  }
}

export function clientIp(req: IncomingMessage): string {
  if (config.trustProxy) {
    const forwarded = headerValue(req, "x-forwarded-for")?.split(",")[0]?.trim();
    if (forwarded) return forwarded;
  }
  return req.socket.remoteAddress ?? "unknown";
}

/**
 * Accepts the static token and, when OAuth is enabled, access tokens issued by
 * /oauth/token. Returns true when the request may proceed; otherwise the response
 * has already been sent.
 */
export function authorize(req: IncomingMessage, res: ServerResponse, limiter: AuthFailureLimiter): boolean {
  const ip = clientIp(req);

  if (limiter.isBlocked(ip)) {
    log("warn", `auth blocked ip=${ip} (too many failed attempts)`);
    sendJson(res, 429, { error: "too_many_failed_attempts" });
    return false;
  }

  const token = extractBearerToken(req);
  const granted =
    token !== null && (tokenMatches(token) || (config.oauthEnabled && findToken(token, "access") !== undefined));

  if (!granted) {
    limiter.recordFailure(ip);
    log("warn", `auth failed ip=${ip} reason=${token === null ? "missing_token" : "bad_token"}`);
    // With OAuth on, the challenge points MCP clients at the protected-resource
    // metadata, which is how they find the authorization server.
    const headers = config.oauthEnabled
      ? { "www-authenticate": `Bearer resource_metadata="${publicOrigin(req)}/.well-known/oauth-protected-resource"` }
      : undefined;
    sendJson(res, 401, { error: "unauthorized" }, headers);
    return false;
  }

  limiter.clear(ip);
  return true;
}
