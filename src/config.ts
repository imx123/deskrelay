import { existsSync, readFileSync } from "node:fs";
import { isIP } from "node:net";
import { resolve } from "node:path";
import { log } from "./log.js";

const MIN_TOKEN_LENGTH = 32;

// Load a local .env file when present, so the token does not have to live in the
// shell environment. Variables already set in the environment take precedence.
const envFile = resolve(process.cwd(), ".env");
if (existsSync(envFile)) {
  try {
    process.loadEnvFile(envFile);
  } catch (error) {
    log("warn", `could not read ${envFile}: ${(error as Error).message}`);
  }
}

function parseList(value: string | undefined): string[] {
  return (value ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

function intEnv(name: string, fallback: number, min: number, max: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max} (got "${raw}")`);
  }
  return value;
}

function boolEnv(name: string, fallback: boolean): boolean {
  const raw = process.env[name]?.trim().toLowerCase();
  if (raw === undefined || raw === "") return fallback;
  if (["1", "true", "yes", "on"].includes(raw)) return true;
  if (["0", "false", "no", "off"].includes(raw)) return false;
  throw new Error(`${name} must be a boolean such as 1 or 0 (got "${raw}")`);
}

export function isLoopbackHost(host: string): boolean {
  const normalized = host.trim().replace(/^\[|\]$/g, "").toLowerCase();
  if (normalized === "localhost" || normalized === "::1") return true;
  return isIP(normalized) === 4 && normalized.startsWith("127.");
}

function enumEnv<T extends string>(name: string, fallback: T, allowed: readonly T[]): T {
  const raw = process.env[name]?.trim().toLowerCase();
  if (raw === undefined || raw === "") return fallback;
  if ((allowed as readonly string[]).includes(raw)) return raw as T;
  throw new Error(`${name} must be one of ${allowed.join(", ")} (got "${raw}")`);
}

function loadToken(): string {
  let token = process.env.MCP_AUTH_TOKEN?.trim();
  const tokenFile = process.env.MCP_AUTH_TOKEN_FILE?.trim();

  if (!token && tokenFile) {
    try {
      token = readFileSync(tokenFile, "utf8").trim();
    } catch (error) {
      throw new Error(`cannot read MCP_AUTH_TOKEN_FILE "${tokenFile}": ${(error as Error).message}`);
    }
  }

  if (!token) {
    throw new Error("MCP_AUTH_TOKEN is not set. Generate one with: npm run gen-token -- --write");
  }
  if (token.length < MIN_TOKEN_LENGTH) {
    throw new Error(
      `MCP_AUTH_TOKEN must be at least ${MIN_TOKEN_LENGTH} characters (got ${token.length}). ` +
        "Generate one with: npm run gen-token -- --write",
    );
  }
  if (!/^[\x21-\x7e]+$/.test(token)) {
    throw new Error("MCP_AUTH_TOKEN must be printable ASCII without whitespace (base64url is ideal)");
  }
  return token;
}

function loadPublicUrl(): string | undefined {
  const value = process.env.MCP_PUBLIC_URL?.trim().replace(/\/+$/, "");
  if (value === undefined || value === "") return undefined;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`MCP_PUBLIC_URL must be an absolute URL (got "${value}")`);
  }
  if (url.protocol !== "https:") {
    throw new Error("MCP_PUBLIC_URL must use https, because Tailscale Funnel terminates TLS");
  }
  return value;
}

function loadDefaultCwd(): string {
  const raw = process.env.MCP_DEFAULT_CWD?.trim();
  const value = raw === undefined || raw === "" ? process.cwd() : resolve(raw);
  if (!existsSync(value)) {
    throw new Error(`MCP_DEFAULT_CWD does not exist: ${value}`);
  }
  return value;
}

const host = process.env.MCP_HOST?.trim() || "127.0.0.1";

export const config = {
  host,
  port: intEnv("MCP_PORT", 8080, 1, 65535),
  token: loadToken(),
  publicUrl: loadPublicUrl(),
  pwshPath: process.env.MCP_PWSH_PATH?.trim() || "pwsh",
  defaultCwd: loadDefaultCwd(),
  lockCwd: boolEnv("MCP_LOCK_CWD", true),
  defaultTimeoutMs: intEnv("MCP_DEFAULT_TIMEOUT_MS", 30_000, 1_000, 3_600_000),
  // Ceiling for any single command. The model may raise its own timeout up to this,
  // which defaults to 10 minutes; lower it in .env to tighten the limit.
  maxTimeoutMs: intEnv("MCP_MAX_TIMEOUT_MS", 600_000, 1_000, 3_600_000),
  maxOutputBytes: intEnv("MCP_MAX_OUTPUT_BYTES", 8_192, 1_024, 16 * 1024 * 1024),
  maxBodyBytes: intEnv("MCP_MAX_BODY_BYTES", 1024 * 1024, 1_024, 16 * 1024 * 1024),
  authFailureLimit: intEnv("MCP_AUTH_FAILURE_LIMIT", 10, 1, 10_000),
  authWindowMs: intEnv("MCP_AUTH_WINDOW_MS", 300_000, 1_000, 86_400_000),
  allowedHosts: parseList(process.env.MCP_ALLOWED_HOSTS),
  allowedOrigins: parseList(process.env.MCP_ALLOWED_ORIGINS),
  corsOrigins: parseList(process.env.MCP_CORS_ORIGINS),
  // One log line per MCP request with the client identity and safe headers, to see
  // whether a client sends anything that tells conversations apart. Never logs credentials.
  diagnosticLog: boolEnv("MCP_DIAGNOSTIC_LOG", true),
  stateless: boolEnv("MCP_STATELESS", false),
  sseResponses: boolEnv("MCP_SSE_RESPONSES", false),
  // Behind Tailscale Funnel every request arrives from loopback, so the proxy's
  // X-Forwarded-For is the only way to see the real client address. It is trusted
  // only while the listener itself stays loopback-only.
  trustProxy: boolEnv("MCP_TRUST_PROXY", isLoopbackHost(host)),

  oauthEnabled: boolEnv("MCP_OAUTH_ENABLED", true),
  oauthClientId: process.env.MCP_OAUTH_CLIENT_ID?.trim() || undefined,
  oauthClientSecret: process.env.MCP_OAUTH_CLIENT_SECRET?.trim() || undefined,
  oauthExtraRedirectUris: parseList(process.env.MCP_OAUTH_EXTRA_REDIRECT_URIS),
  oauthAccessTokenTtlMs: intEnv("MCP_OAUTH_ACCESS_TOKEN_TTL_MS", 3_600_000, 60_000, 86_400_000),
  oauthRefreshTokenTtlMs: intEnv("MCP_OAUTH_REFRESH_TOKEN_TTL_MS", 7_776_000_000, 3_600_000, 31_536_000_000),
  // Keeps issued tokens across restarts, so Gemini does not have to authorize again.
  // Only SHA-256 hashes are written; rotating MCP_AUTH_TOKEN drops the whole file.
  oauthPersist: boolEnv("MCP_OAUTH_PERSIST", true),
  oauthStoreFile: process.env.MCP_OAUTH_STORE_FILE?.trim() || resolve(process.cwd(), "state", "oauth-store.json"),

  confirmTtlMs: intEnv("MCP_CONFIRM_TTL_MS", 600_000, 60_000, 3_600_000),
  confirmTimeoutMs: intEnv("MCP_CONFIRM_TIMEOUT_MS", 120_000, 1_000, 3_600_000),
  confirmChannel: enumEnv("MCP_CONFIRM_CHANNEL", "auto", ["auto", "console", "web"] as const),
  destructivePatternsFile:
    process.env.MCP_DESTRUCTIVE_PATTERNS_FILE?.trim() ||
    resolve(process.cwd(), "config", "destructive-patterns.txt"),
} as const;
