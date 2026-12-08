import { createHash, createHmac, randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { type AuthFailureLimiter, clientIp } from "./auth.js";
import { config } from "./config.js";
import { renderConsentPage, renderErrorPage } from "./consentPage.js";
import { headerValue, publicOrigin, readFormBody, readJsonBody, sendHtml, sendJson, sendRedirect } from "./http.js";
import { log } from "./log.js";
import {
  clientSecretMatches,
  constantTimeEquals,
  extendToken,
  findToken,
  getClient,
  hashToken,
  putAuthorizationCode,
  putClient,
  putToken,
  randomToken,
  revokeToken,
  takeAuthorizationCode,
} from "./tokenStore.js";

export const OAUTH_SCOPE = "mcp";

const CODE_TTL_MS = 5 * 60_000;
const CONSENT_TTL_MS = 10 * 60_000;
const consentKey = randomBytes(32);

// Redirect targets the Google Connected Apps platform is allowed to use.
const GOOGLE_REDIRECT_HOSTS = new Set([
  "oauth-redirect.googleusercontent.com",
  "oauth-redirect-sandbox.googleusercontent.com",
  "oauth-redirect-test.googleusercontent.com",
]);

export function isAllowedRedirectUri(value: string): boolean {
  if (config.oauthExtraRedirectUris.includes(value)) return true;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  return (
    url.protocol === "https:" &&
    url.port === "" &&
    url.username === "" &&
    url.password === "" &&
    url.hash === "" &&
    GOOGLE_REDIRECT_HOSTS.has(url.hostname) &&
    /^\/(r|a)\/.+/.test(url.pathname)
  );
}

/**
 * Client credentials for the manual flow. They are derived from the master token with
 * HMAC-SHA256, so they survive a restart without being stored anywhere, and rotating
 * the master token rotates them as well.
 */
export function derivedClientCredentials(): { clientId: string; clientSecret: string } {
  if (config.oauthClientId !== undefined && config.oauthClientSecret !== undefined) {
    return { clientId: config.oauthClientId, clientSecret: config.oauthClientSecret };
  }
  const derive = (label: string): string => createHmac("sha256", config.token).update(label, "utf8").digest("base64url");
  return {
    clientId: `psmcp_${derive("oauth-client-id").slice(0, 32)}`,
    clientSecret: derive("oauth-client-secret"),
  };
}

/** Registers the manual client. Returns its client id; the secret is never logged. */
export function initOAuth(): string {
  const { clientId, clientSecret } = derivedClientCredentials();
  putClient({
    clientId,
    clientSecretHash: hashToken(clientSecret),
    clientName: "Gemini（手动填写的 Client ID）",
    createdAt: Date.now(),
  });
  return clientId;
}

export function authorizationServerMetadata(origin: string): Record<string, unknown> {
  return {
    issuer: origin,
    authorization_endpoint: `${origin}/oauth/authorize`,
    token_endpoint: `${origin}/oauth/token`,
    registration_endpoint: `${origin}/oauth/register`,
    revocation_endpoint: `${origin}/oauth/revoke`,
    response_types_supported: ["code"],
    response_modes_supported: ["query"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["client_secret_basic", "client_secret_post"],
    scopes_supported: [OAUTH_SCOPE],
    authorization_response_iss_parameter_supported: true,
  };
}

export function protectedResourceMetadata(origin: string): Record<string, unknown> {
  return {
    resource: `${origin}/mcp`,
    authorization_servers: [origin],
    scopes_supported: [OAUTH_SCOPE],
    bearer_methods_supported: ["header"],
  };
}

interface ConsentRequest {
  clientId: string;
  redirectUri: string;
  state?: string;
  scope: string;
  challenge: string;
  issuedAt: number;
}

function signConsentRequest(payload: Omit<ConsentRequest, "issuedAt">): string {
  const body = Buffer.from(JSON.stringify({ ...payload, issuedAt: Date.now() }), "utf8").toString("base64url");
  const mac = createHmac("sha256", consentKey).update(body).digest("base64url");
  return `${body}.${mac}`;
}

function verifyConsentRequest(value: string): ConsentRequest | undefined {
  const separator = value.indexOf(".");
  if (separator <= 0) return undefined;
  const body = value.slice(0, separator);
  const mac = value.slice(separator + 1);
  const expected = createHmac("sha256", consentKey).update(body).digest("base64url");
  if (!constantTimeEquals(mac, expected)) return undefined;

  try {
    const parsed = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as Partial<ConsentRequest>;
    if (
      typeof parsed.clientId !== "string" ||
      typeof parsed.redirectUri !== "string" ||
      typeof parsed.scope !== "string" ||
      typeof parsed.challenge !== "string" ||
      typeof parsed.issuedAt !== "number" ||
      Date.now() - parsed.issuedAt > CONSENT_TTL_MS
    ) {
      return undefined;
    }
    if (parsed.state !== undefined && typeof parsed.state !== "string") return undefined;
    return parsed as ConsentRequest;
  } catch {
    return undefined;
  }
}

function redirectWithError(
  res: ServerResponse,
  redirectUri: string,
  error: string,
  description: string,
  state: string | undefined,
  issuer: string,
): void {
  const target = new URL(redirectUri);
  target.searchParams.set("error", error);
  target.searchParams.set("error_description", description);
  if (state !== undefined) target.searchParams.set("state", state);
  target.searchParams.set("iss", issuer);
  sendRedirect(res, target.toString());
}

/** Step 1: Gemini sends the browser here. A login form is shown; nothing is granted yet. */
export function handleAuthorizeGet(req: IncomingMessage, res: ServerResponse, url: URL): void {
  const clientId = url.searchParams.get("client_id") ?? "";
  const redirectUri = url.searchParams.get("redirect_uri") ?? "";
  const state = url.searchParams.get("state") ?? undefined;

  const client = getClient(clientId);
  if (client === undefined) {
    sendHtml(res, 400, renderErrorPage("未知的 client_id。"));
    return;
  }
  if (!isAllowedRedirectUri(redirectUri)) {
    sendHtml(res, 400, renderErrorPage("redirect_uri 不在允许列表内。"));
    return;
  }

  const issuer = publicOrigin(req);
  if (url.searchParams.get("response_type") !== "code") {
    redirectWithError(res, redirectUri, "unsupported_response_type", "only the code response type is supported", state, issuer);
    return;
  }
  const challenge = url.searchParams.get("code_challenge") ?? "";
  const challengeMethod = url.searchParams.get("code_challenge_method") ?? "";
  if (challenge === "" || challengeMethod !== "S256") {
    redirectWithError(res, redirectUri, "invalid_request", "PKCE with code_challenge_method=S256 is required", state, issuer);
    return;
  }

  const scope = url.searchParams.get("scope")?.trim() || OAUTH_SCOPE;
  const request = signConsentRequest({ clientId, redirectUri, state, scope, challenge });
  sendHtml(res, 200, renderConsentPage({ clientName: client.clientName, scope, request }));
}

/** Step 2: the user enters the master token, which grants one authorization code. */
export async function handleAuthorizePost(
  req: IncomingMessage,
  res: ServerResponse,
  limiter: AuthFailureLimiter,
): Promise<void> {
  let form: Record<string, string>;
  try {
    form = await readFormBody(req, 16 * 1024);
  } catch {
    sendHtml(res, 400, renderErrorPage("请求格式错误。"));
    return;
  }

  const request = verifyConsentRequest(form.request ?? "");
  if (request === undefined) {
    sendHtml(res, 400, renderErrorPage("授权请求已过期或无效，请回到 Gemini 重新发起连接。"));
    return;
  }
  const client = getClient(request.clientId);
  if (client === undefined || !isAllowedRedirectUri(request.redirectUri)) {
    sendHtml(res, 400, renderErrorPage("授权请求无效。"));
    return;
  }

  const ip = clientIp(req);
  if (limiter.isBlocked(ip)) {
    sendHtml(res, 429, renderErrorPage("失败次数过多，请几分钟后再试。"));
    return;
  }
  if (!constantTimeEquals(form.password ?? "", config.token)) {
    limiter.recordFailure(ip);
    log("warn", `oauth consent failed ip=${ip} client=${request.clientId}`);
    sendHtml(
      res,
      401,
      renderConsentPage({ clientName: client.clientName, scope: request.scope, request: form.request ?? "", error: "访问口令不正确。" }),
    );
    return;
  }
  limiter.clear(ip);

  const code = randomToken(32);
  putAuthorizationCode(code, {
    clientId: request.clientId,
    redirectUri: request.redirectUri,
    scope: request.scope,
    codeChallenge: request.challenge,
    expiresAt: Date.now() + CODE_TTL_MS,
  });

  const target = new URL(request.redirectUri);
  target.searchParams.set("code", code);
  if (request.state !== undefined) target.searchParams.set("state", request.state);
  target.searchParams.set("iss", publicOrigin(req));
  log("info", `oauth code issued ip=${ip} client=${request.clientId}`);
  sendRedirect(res, target.toString());
}

function tokenError(
  res: ServerResponse,
  status: number,
  error: string,
  description: string,
  challenge = false,
): void {
  sendJson(
    res,
    status,
    { error, error_description: description },
    challenge ? { "www-authenticate": 'Basic realm="oauth"' } : undefined,
  );
}

function readClientCredentials(
  req: IncomingMessage,
  form: Record<string, string>,
): { clientId: string; clientSecret: string } | undefined {
  const authorization = headerValue(req, "authorization");
  if (authorization !== undefined) {
    const match = /^Basic[ \t]+(\S+)$/i.exec(authorization.trim());
    if (match?.[1] !== undefined) {
      try {
        const decoded = Buffer.from(match[1], "base64").toString("utf8");
        const separator = decoded.indexOf(":");
        if (separator > 0) {
          return {
            clientId: decodeURIComponent(decoded.slice(0, separator)),
            clientSecret: decodeURIComponent(decoded.slice(separator + 1)),
          };
        }
      } catch {
        return undefined;
      }
    }
  }
  if (form.client_id !== undefined && form.client_secret !== undefined) {
    return { clientId: form.client_id, clientSecret: form.client_secret };
  }
  return undefined;
}

function pkceMatches(verifier: string, challenge: string): boolean {
  if (verifier.length < 43 || verifier.length > 128) return false;
  const computed = createHash("sha256").update(verifier, "ascii").digest("base64url");
  return constantTimeEquals(computed, challenge);
}

function issueTokens(res: ServerResponse, clientId: string, scope: string): void {
  const pairId = randomToken(16);
  const accessToken = randomToken(32);
  const refreshToken = randomToken(32);
  const now = Date.now();
  putToken(accessToken, {
    kind: "access",
    clientId,
    scope,
    pairId,
    expiresAt: now + config.oauthAccessTokenTtlMs,
  });
  putToken(refreshToken, {
    kind: "refresh",
    clientId,
    scope,
    pairId,
    expiresAt: now + config.oauthRefreshTokenTtlMs,
  });
  sendJson(res, 200, {
    access_token: accessToken,
    token_type: "Bearer",
    expires_in: Math.floor(config.oauthAccessTokenTtlMs / 1000),
    refresh_token: refreshToken,
    scope,
  });
}

/** Step 3: Gemini's backend exchanges the code (with the PKCE verifier) or a refresh token. */
export async function handleToken(req: IncomingMessage, res: ServerResponse, limiter: AuthFailureLimiter): Promise<void> {
  let form: Record<string, string>;
  try {
    form = await readFormBody(req, 64 * 1024);
  } catch {
    tokenError(res, 400, "invalid_request", "request body must be form-encoded");
    return;
  }

  const credentials = readClientCredentials(req, form);
  if (credentials === undefined) {
    tokenError(res, 401, "invalid_client", "client authentication is required", true);
    return;
  }
  const ip = clientIp(req);
  const client = getClient(credentials.clientId);
  if (client === undefined || !clientSecretMatches(client, credentials.clientSecret)) {
    limiter.recordFailure(ip);
    log("warn", `oauth token auth failed ip=${ip} client=${credentials.clientId}`);
    tokenError(res, 401, "invalid_client", "invalid client credentials", true);
    return;
  }
  limiter.clear(ip);

  if (form.grant_type === "authorization_code") {
    const record = takeAuthorizationCode(form.code ?? "");
    if (record === undefined) {
      tokenError(res, 400, "invalid_grant", "authorization code is invalid, expired or already used");
      return;
    }
    if (record.clientId !== client.clientId || (form.redirect_uri ?? "") !== record.redirectUri) {
      tokenError(res, 400, "invalid_grant", "authorization code was issued for another client or redirect_uri");
      return;
    }
    if (!pkceMatches(form.code_verifier ?? "", record.codeChallenge)) {
      tokenError(res, 400, "invalid_grant", "PKCE verification failed");
      return;
    }
    issueTokens(res, client.clientId, record.scope);
    return;
  }

  if (form.grant_type === "refresh_token") {
    const presented = form.refresh_token ?? "";
    const record = findToken(presented, "refresh");
    if (record === undefined || record.clientId !== client.clientId) {
      tokenError(res, 400, "invalid_grant", "refresh token is invalid or expired");
      return;
    }
    // Persistent linking: hand back the same refresh token and extend its lifetime.
    extendToken(presented, Date.now() + config.oauthRefreshTokenTtlMs);
    const accessToken = randomToken(32);
    putToken(accessToken, {
      kind: "access",
      clientId: client.clientId,
      scope: record.scope,
      pairId: record.pairId,
      expiresAt: Date.now() + config.oauthAccessTokenTtlMs,
    });
    sendJson(res, 200, {
      access_token: accessToken,
      token_type: "Bearer",
      expires_in: Math.floor(config.oauthAccessTokenTtlMs / 1000),
      refresh_token: presented,
      scope: record.scope,
    });
    return;
  }

  tokenError(res, 400, "unsupported_grant_type", "supported grants: authorization_code, refresh_token");
}

/** Called when the user disconnects the app in Gemini. */
export async function handleRevoke(req: IncomingMessage, res: ServerResponse, limiter: AuthFailureLimiter): Promise<void> {
  let form: Record<string, string>;
  try {
    form = await readFormBody(req, 16 * 1024);
  } catch {
    tokenError(res, 400, "invalid_request", "request body must be form-encoded");
    return;
  }

  const credentials = readClientCredentials(req, form);
  if (credentials !== undefined) {
    const client = getClient(credentials.clientId);
    if (client === undefined || !clientSecretMatches(client, credentials.clientSecret)) {
      limiter.recordFailure(clientIp(req));
      tokenError(res, 401, "invalid_client", "invalid client credentials", true);
      return;
    }
  }

  const token = form.token ?? "";
  const revoked = token !== "" && revokeToken(token);
  log("info", `oauth revoke ${revoked ? "ok" : "unknown-token"}`);
  res.writeHead(200, { "cache-control": "no-store", "content-length": "0" });
  res.end();
}

const isStringArray = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === "string");

/** Dynamic Client Registration (RFC 7591); Gemini requires the endpoint to exist. */
export async function handleRegister(req: IncomingMessage, res: ServerResponse): Promise<void> {
  let body: unknown;
  try {
    body = await readJsonBody(req, 32 * 1024);
  } catch {
    sendJson(res, 400, { error: "invalid_client_metadata", error_description: "body must be a JSON object" });
    return;
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    sendJson(res, 400, { error: "invalid_client_metadata", error_description: "body must be a JSON object" });
    return;
  }
  const metadata = body as Record<string, unknown>;

  const redirectUris = isStringArray(metadata.redirect_uris) ? metadata.redirect_uris : [];
  if (redirectUris.length === 0 || !redirectUris.every(isAllowedRedirectUri)) {
    sendJson(res, 400, {
      error: "invalid_redirect_uri",
      error_description: "redirect_uris must use the Google Connected Apps redirect hosts",
    });
    return;
  }

  const grantTypes = isStringArray(metadata.grant_types)
    ? metadata.grant_types
    : ["authorization_code", "refresh_token"];
  if (!grantTypes.every((grant) => grant === "authorization_code" || grant === "refresh_token")) {
    sendJson(res, 400, { error: "invalid_client_metadata", error_description: "unsupported grant_types" });
    return;
  }

  const responseTypes = isStringArray(metadata.response_types) ? metadata.response_types : ["code"];
  if (!responseTypes.every((type) => type === "code")) {
    sendJson(res, 400, { error: "invalid_client_metadata", error_description: "unsupported response_types" });
    return;
  }

  const authMethod = metadata.token_endpoint_auth_method;
  if (authMethod !== undefined && authMethod !== "client_secret_basic" && authMethod !== "client_secret_post") {
    sendJson(res, 400, { error: "invalid_client_metadata", error_description: "unsupported token_endpoint_auth_method" });
    return;
  }

  const clientName =
    typeof metadata.client_name === "string" && metadata.client_name.trim() !== ""
      ? metadata.client_name.trim().slice(0, 80)
      : "Gemini（动态注册客户端）";
  const clientId = `psmcp_dcr_${randomToken(16)}`;
  const clientSecret = randomToken(32);
  putClient({ clientId, clientSecretHash: hashToken(clientSecret), clientName, createdAt: Date.now() });
  log("info", `oauth client registered id=${clientId} name=${JSON.stringify(clientName)}`);

  sendJson(res, 201, {
    client_id: clientId,
    client_secret: clientSecret,
    client_id_issued_at: Math.floor(Date.now() / 1000),
    client_secret_expires_at: 0,
    client_name: clientName,
    redirect_uris: redirectUris,
    grant_types: grantTypes,
    response_types: responseTypes,
    token_endpoint_auth_method: authMethod ?? "client_secret_basic",
  });
}
