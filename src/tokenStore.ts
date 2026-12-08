import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { log } from "./log.js";

const MAX_CLIENTS = 100;
const MAX_CODES = 500;
const MAX_TOKENS = 2_000;

const digest = (value: string): Buffer => createHash("sha256").update(value, "utf8").digest();

/** Tokens and codes are kept as SHA-256 keys, so a memory dump does not hand over usable tokens. */
export const hashToken = (value: string): string => digest(value).toString("base64url");

export const randomToken = (bytes = 32): string => randomBytes(bytes).toString("base64url");

export function constantTimeEquals(a: string, b: string): boolean {
  return timingSafeEqual(digest(a), digest(b));
}

export interface OAuthClient {
  clientId: string;
  clientSecretHash: string;
  clientName: string;
  createdAt: number;
}

export interface AuthorizationCodeRecord {
  clientId: string;
  redirectUri: string;
  scope: string;
  codeChallenge: string;
  expiresAt: number;
}

export interface TokenRecord {
  kind: "access" | "refresh";
  clientId: string;
  scope: string;
  /** Shared by an access token and the refresh token it was issued with. */
  pairId: string;
  expiresAt: number;
}

const clients = new Map<string, OAuthClient>();
const codes = new Map<string, AuthorizationCodeRecord>();
const tokens = new Map<string, TokenRecord>();

interface PersistedState {
  version: 1;
  /** Ties the file to the current master token, so rotating it drops every stored token. */
  fingerprint: string;
  clients: OAuthClient[];
  tokens: Array<{ hash: string; record: TokenRecord }>;
}

let storeFile: string | undefined;

/**
 * Restores clients and tokens from disk, so restarting the server does not force every
 * Gemini client to authorize again. Only hashes are stored; the file never contains a
 * usable token. A file written for another master token is ignored.
 */
export function loadPersistedState(file: string | undefined, tokenFingerprint: string): { clients: number; tokens: number } {
  storeFile = file;
  fingerprint = tokenFingerprint;
  if (file === undefined || !existsSync(file)) return { clients: 0, tokens: 0 };

  let loadedClients = 0;
  let loadedTokens = 0;
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as Partial<PersistedState>;
    if (parsed.fingerprint !== tokenFingerprint) return { clients: 0, tokens: 0 };
    const now = Date.now();

    for (const client of Array.isArray(parsed.clients) ? parsed.clients : []) {
      if (
        typeof client?.clientId === "string" &&
        client.clientId !== "" &&
        typeof client.clientSecretHash === "string" &&
        client.clientSecretHash !== "" &&
        typeof client.clientName === "string" &&
        typeof client.createdAt === "number"
      ) {
        clients.set(client.clientId, {
          clientId: client.clientId,
          clientSecretHash: client.clientSecretHash,
          clientName: client.clientName,
          createdAt: client.createdAt,
        });
        loadedClients += 1;
      }
    }

    for (const item of Array.isArray(parsed.tokens) ? parsed.tokens : []) {
      const record = item?.record;
      if (
        typeof item?.hash === "string" &&
        item.hash !== "" &&
        record !== undefined &&
        (record.kind === "access" || record.kind === "refresh") &&
        typeof record.clientId === "string" &&
        typeof record.scope === "string" &&
        typeof record.pairId === "string" &&
        typeof record.expiresAt === "number" &&
        record.expiresAt > now
      ) {
        tokens.set(item.hash, {
          kind: record.kind,
          clientId: record.clientId,
          scope: record.scope,
          pairId: record.pairId,
          expiresAt: record.expiresAt,
        });
        loadedTokens += 1;
      }
    }
  } catch {
    /* a corrupt store must never stop the server */
  }
  return { clients: loadedClients, tokens: loadedTokens };
}

let fingerprint = "";

const sleepBuffer = new Int32Array(new SharedArrayBuffer(4));

function sleepSync(ms: number): void {
  Atomics.wait(sleepBuffer, 0, 0, ms);
}

function renameWithRetry(from: string, to: string): void {
  const retryDelaysMs = [25, 75, 150];
  for (let attempt = 0; ; attempt += 1) {
    try {
      renameSync(from, to);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      const retryable = code === "EPERM" || code === "EBUSY" || code === "EACCES";
      if (!retryable || attempt >= retryDelaysMs.length) throw error;
      sleepSync(retryDelaysMs[attempt]);
    }
  }
}

function persist(): void {
  if (storeFile === undefined) return;
  try {
    const state: PersistedState = {
      version: 1,
      fingerprint,
      clients: [...clients.values()],
      tokens: [...tokens.entries()].map(([hash, record]) => ({ hash, record })),
    };
    mkdirSync(dirname(storeFile), { recursive: true });
    const temp = `${storeFile}.tmp`;
    writeFileSync(temp, JSON.stringify(state), { mode: 0o600 });
    renameWithRetry(temp, storeFile);
  } catch (error) {
    log("warn", `could not persist oauth state to ${storeFile}: ${(error as Error).message}`);
  }
}

function evictOldest<T>(map: Map<string, T>, limit: number): void {
  while (map.size >= limit) {
    const oldest = map.keys().next();
    if (oldest.done === true) break;
    map.delete(oldest.value);
  }
}

export function putClient(client: OAuthClient): void {
  evictOldest(clients, MAX_CLIENTS);
  clients.set(client.clientId, client);
  persist();
}

export function getClient(clientId: string): OAuthClient | undefined {
  return clients.get(clientId);
}

export function clientSecretMatches(client: OAuthClient, secret: string): boolean {
  return constantTimeEquals(client.clientSecretHash, hashToken(secret));
}

export function putAuthorizationCode(code: string, record: AuthorizationCodeRecord): void {
  evictOldest(codes, MAX_CODES);
  codes.set(hashToken(code), record);
}

/** Single use: the record is removed on the first read, valid or not. */
export function takeAuthorizationCode(code: string): AuthorizationCodeRecord | undefined {
  const key = hashToken(code);
  const record = codes.get(key);
  codes.delete(key);
  if (record === undefined) return undefined;
  return record.expiresAt > Date.now() ? record : undefined;
}

export function putToken(token: string, record: TokenRecord): void {
  evictOldest(tokens, MAX_TOKENS);
  tokens.set(hashToken(token), record);
  persist();
}

export function findToken(token: string, kind: "access" | "refresh"): TokenRecord | undefined {
  const key = hashToken(token);
  const record = tokens.get(key);
  if (record === undefined || record.kind !== kind) return undefined;
  if (record.expiresAt <= Date.now()) {
    tokens.delete(key);
    return undefined;
  }
  return record;
}

export function extendToken(token: string, expiresAt: number): void {
  const key = hashToken(token);
  const record = tokens.get(key);
  if (record !== undefined) {
    record.expiresAt = expiresAt;
    // Refresh insertion order so active refresh tokens are not evicted first.
    tokens.delete(key);
    tokens.set(key, record);
    persist();
  }
}

/** Revokes a token together with the token it was issued with. */
export function revokeToken(token: string): boolean {
  const key = hashToken(token);
  const record = tokens.get(key);
  if (record === undefined) return false;
  for (const [otherKey, other] of tokens) {
    if (other.pairId === record.pairId) tokens.delete(otherKey);
  }
  persist();
  return true;
}

export function pruneExpired(now = Date.now()): void {
  let removed = 0;
  for (const [id, record] of codes) {
    if (record.expiresAt <= now) {
      codes.delete(id);
      removed += 1;
    }
  }
  for (const [key, record] of tokens) {
    if (record.expiresAt <= now) {
      tokens.delete(key);
      removed += 1;
    }
  }
  if (removed > 0) persist();
}
