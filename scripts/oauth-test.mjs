#!/usr/bin/env node
// End-to-end check of the OAuth layer: discovery, consent, PKCE token exchange,
// an MCP call with the access token, refresh, revocation and dynamic registration.
//   node scripts/oauth-test.mjs
//   SMOKE_BASE_URL=https://host:10000 node scripts/oauth-test.mjs
import { createHash, createHmac, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";

const envFile = resolve(process.cwd(), ".env");
if (existsSync(envFile)) process.loadEnvFile(envFile);

const masterToken = process.env.MCP_AUTH_TOKEN;
if (!masterToken) {
  console.error("MCP_AUTH_TOKEN is not set (environment or .env).");
  process.exit(2);
}

const base = (process.env.SMOKE_BASE_URL ?? `http://127.0.0.1:${process.env.MCP_PORT ?? 8080}`).replace(/\/+$/, "");

let failures = 0;

function check(name, ok, detail = "") {
  if (ok) {
    console.log(`PASS  ${name}`);
  } else {
    failures += 1;
    console.log(`FAIL  ${name}${detail ? ` -- ${detail}` : ""}`);
  }
}

const derive = (label) => createHmac("sha256", masterToken).update(label, "utf8").digest("base64url");
const clientId = process.env.MCP_OAUTH_CLIENT_ID?.trim() || `psmcp_${derive("oauth-client-id").slice(0, 32)}`;
const clientSecret = process.env.MCP_OAUTH_CLIENT_SECRET?.trim() || derive("oauth-client-secret");

const redirectUri = "https://oauth-redirect.googleusercontent.com/r/oauth-test";
const newVerifier = () => randomBytes(32).toString("base64url");
const challengeOf = (verifier) => createHash("sha256").update(verifier, "ascii").digest("base64url");
const basic = (id, secret) => `Basic ${Buffer.from(`${id}:${secret}`, "utf8").toString("base64")}`;

async function getJson(path) {
  const response = await fetch(base + path);
  const text = await response.text();
  let body = null;
  try {
    body = text === "" ? null : JSON.parse(text);
  } catch {
    body = null;
  }
  return { status: response.status, headers: response.headers, body, text };
}

async function postForm(path, form, headers = {}) {
  const response = await fetch(base + path, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", ...headers },
    body: new URLSearchParams(form).toString(),
    redirect: "manual",
  });
  const text = await response.text();
  let body = null;
  try {
    body = text === "" ? null : JSON.parse(text);
  } catch {
    body = null;
  }
  return { status: response.status, headers: response.headers, body, text };
}

function authorizeUrl(verifier, extra = {}) {
  const params = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: redirectUri,
    state: "state-123",
    code_challenge: challengeOf(verifier),
    code_challenge_method: "S256",
    scope: "mcp",
    ...extra,
  });
  return `${base}/oauth/authorize?${params.toString()}`;
}

/** Runs the consent page like a browser would and returns the authorization code. */
async function grantCode(verifier) {
  const page = await fetch(authorizeUrl(verifier), { redirect: "manual" });
  const html = await page.text();
  const request = /name="request" value="([^"]+)"/.exec(html)?.[1];
  if (page.status !== 200 || request === undefined) return { error: `consent page status ${page.status}` };

  const decision = await postForm("/oauth/authorize", { request, password: masterToken });
  const location = decision.headers.get("location");
  if (decision.status !== 302 || location === null) return { error: `consent post status ${decision.status}` };

  const target = new URL(location);
  return {
    code: target.searchParams.get("code"),
    state: target.searchParams.get("state"),
    iss: target.searchParams.get("iss"),
    location,
  };
}

const mcpHeaders = (token, sessionId) => ({
  "content-type": "application/json",
  accept: "application/json, text/event-stream",
  authorization: `Bearer ${token}`,
  ...(sessionId ? { "mcp-session-id": sessionId } : {}),
});

const mcpPost = (token, body, sessionId) =>
  fetch(`${base}/mcp`, { method: "POST", headers: mcpHeaders(token, sessionId), body: JSON.stringify(body) });

// 1. discovery documents
const as = await getJson("/.well-known/oauth-authorization-server");
const issuer = as.body?.issuer;
check("AS metadata -> 200 with issuer", as.status === 200 && typeof issuer === "string", `got ${as.status}`);
check("AS metadata has authorization_endpoint", String(as.body?.authorization_endpoint).endsWith("/oauth/authorize"));
check("AS metadata has token_endpoint", String(as.body?.token_endpoint).endsWith("/oauth/token"));
check("AS metadata has registration_endpoint", String(as.body?.registration_endpoint).endsWith("/oauth/register"));
check("response_types_supported contains code", Array.isArray(as.body?.response_types_supported) && as.body.response_types_supported.includes("code"));
check("code_challenge_methods_supported contains S256", Array.isArray(as.body?.code_challenge_methods_supported) && as.body.code_challenge_methods_supported.includes("S256"));
check(
  "grant_types_supported has authorization_code and refresh_token",
  Array.isArray(as.body?.grant_types_supported) &&
    as.body.grant_types_supported.includes("authorization_code") &&
    as.body.grant_types_supported.includes("refresh_token"),
);

const oidc = await getJson("/.well-known/openid-configuration");
check("openid-configuration -> 200 with same issuer", oidc.status === 200 && oidc.body?.issuer === issuer, `got ${oidc.status}`);

const prm = await getJson("/.well-known/oauth-protected-resource");
check("protected-resource metadata -> 200", prm.status === 200, `got ${prm.status}`);
check("PRM points at the authorization server", prm.body?.authorization_servers?.[0] === issuer);
check("PRM resource is the MCP endpoint", prm.body?.resource === `${issuer}/mcp`, String(prm.body?.resource));

// 2. an unauthenticated MCP request advertises where to authenticate
const noAuth = await fetch(`${base}/mcp`, {
  method: "POST",
  headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
  body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
});
const challengeHeader = noAuth.headers.get("www-authenticate") ?? "";
check("MCP without token -> 401", noAuth.status === 401, `got ${noAuth.status}`);
check("401 carries resource_metadata", challengeHeader.includes("resource_metadata=") && challengeHeader.includes("/.well-known/oauth-protected-resource"), challengeHeader);

// 3. consent page and password check
const verifier = newVerifier();
const page = await fetch(authorizeUrl(verifier), { redirect: "manual" });
const html = await page.text();
const request = /name="request" value="([^"]+)"/.exec(html)?.[1];
check(
  "authorize page -> 200 HTML form",
  page.status === 200 && (page.headers.get("content-type") ?? "").includes("text/html") && request !== undefined,
  `got ${page.status}`,
);
const wrongPassword = await postForm("/oauth/authorize", { request: request ?? "", password: `${masterToken}x` });
check("wrong password is rejected", wrongPassword.status === 401, `got ${wrongPassword.status}`);

// 4. code grant
const granted = await grantCode(verifier);
check("consent redirects with a code", typeof granted.code === "string" && granted.code.length > 20, granted.error ?? "");
check("state is echoed", granted.state === "state-123");
check("iss is present (RFC 9207)", granted.iss === issuer, `iss=${granted.iss} issuer=${issuer}`);
check("redirect stays on the Google host", (granted.location ?? "").startsWith(redirectUri), granted.location ?? "");

// 5. token exchange
const exchanged = await postForm(
  "/oauth/token",
  { grant_type: "authorization_code", code: granted.code ?? "", redirect_uri: redirectUri, code_verifier: verifier },
  { authorization: basic(clientId, clientSecret) },
);
const accessToken = exchanged.body?.access_token;
const refreshToken = exchanged.body?.refresh_token;
check("token exchange -> 200", exchanged.status === 200 && typeof accessToken === "string", exchanged.text.slice(0, 160));
check("token response has Bearer type and expiry", exchanged.body?.token_type === "Bearer" && Number(exchanged.body?.expires_in) > 0);
check("token response has a refresh token", typeof refreshToken === "string");

const reused = await postForm(
  "/oauth/token",
  { grant_type: "authorization_code", code: granted.code ?? "", redirect_uri: redirectUri, code_verifier: verifier },
  { authorization: basic(clientId, clientSecret) },
);
check("authorization code is single use", reused.status === 400 && reused.body?.error === "invalid_grant", `got ${reused.status} ${reused.body?.error}`);

const verifier2 = newVerifier();
const granted2 = await grantCode(verifier2);
const badPkce = await postForm(
  "/oauth/token",
  { grant_type: "authorization_code", code: granted2.code ?? "", redirect_uri: redirectUri, code_verifier: newVerifier() },
  { authorization: basic(clientId, clientSecret) },
);
check("wrong PKCE verifier is rejected", badPkce.status === 400 && badPkce.body?.error === "invalid_grant", `got ${badPkce.status} ${badPkce.body?.error}`);

const wrongSecret = await postForm(
  "/oauth/token",
  { grant_type: "authorization_code", code: "bogus", redirect_uri: redirectUri, code_verifier: newVerifier() },
  { authorization: basic(clientId, "wrong-secret") },
);
check("wrong client secret -> 401 invalid_client", wrongSecret.status === 401 && wrongSecret.body?.error === "invalid_client", `got ${wrongSecret.status}`);

const verifier3 = newVerifier();
const granted3 = await grantCode(verifier3);
const postAuth = await postForm("/oauth/token", {
  grant_type: "authorization_code",
  code: granted3.code ?? "",
  redirect_uri: redirectUri,
  code_verifier: verifier3,
  client_id: clientId,
  client_secret: clientSecret,
});
check("client_secret_post authentication works", postAuth.status === 200 && typeof postAuth.body?.access_token === "string", `got ${postAuth.status}`);

// 6. the access token works on /mcp
const init = await mcpPost(accessToken, {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "oauth-test", version: "1.0.0" } },
});
const sessionId = init.headers.get("mcp-session-id") ?? undefined;
check("MCP initialize with access token -> 200", init.status === 200, `got ${init.status}`);

const call = await mcpPost(
  accessToken,
  { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "run_powershell", arguments: { command: "$PSVersionTable.PSVersion.ToString()" } } },
  sessionId,
);
const callText = await call.text();
check("tool call with access token succeeds", call.status === 200 && callText.includes("exit_code: 0"), callText.slice(0, 160));
if (sessionId) {
  await fetch(`${base}/mcp`, { method: "DELETE", headers: { authorization: `Bearer ${accessToken}`, "mcp-session-id": sessionId } });
}

// 7. refresh: new access token, same refresh token
const refreshed = await postForm("/oauth/token", { grant_type: "refresh_token", refresh_token: refreshToken ?? "" }, { authorization: basic(clientId, clientSecret) });
const accessToken2 = refreshed.body?.access_token;
check(
  "refresh -> 200 with a new access token",
  refreshed.status === 200 && typeof accessToken2 === "string" && accessToken2 !== accessToken,
  refreshed.text.slice(0, 160),
);
check("refresh token is not rotated", refreshed.body?.refresh_token === refreshToken);

const init2 = await mcpPost(accessToken2, {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "oauth-test", version: "1.0.0" } },
});
check("refreshed access token works on /mcp", init2.status === 200, `got ${init2.status}`);
const sessionId2 = init2.headers.get("mcp-session-id");
if (sessionId2) {
  await fetch(`${base}/mcp`, { method: "DELETE", headers: { authorization: `Bearer ${accessToken2}`, "mcp-session-id": sessionId2 } });
}

// 8. revocation
const revoked = await postForm("/oauth/revoke", { token: refreshToken ?? "" }, { authorization: basic(clientId, clientSecret) });
check("revoke -> 200", revoked.status === 200, `got ${revoked.status}`);

const afterRevoke = await postForm("/oauth/token", { grant_type: "refresh_token", refresh_token: refreshToken ?? "" }, { authorization: basic(clientId, clientSecret) });
check("refresh after revoke -> invalid_grant", afterRevoke.status === 400 && afterRevoke.body?.error === "invalid_grant", `got ${afterRevoke.status}`);

const mcpAfterRevoke = await mcpPost(accessToken2, { jsonrpc: "2.0", id: 1, method: "tools/list" });
check("access token is rejected after revoke", mcpAfterRevoke.status === 401, `got ${mcpAfterRevoke.status}`);

// 9. redirect allowlist and PKCE enforcement
const foreign = await fetch(authorizeUrl(newVerifier(), { redirect_uri: "https://evil.example.com/cb" }), { redirect: "manual" });
check("foreign redirect_uri -> 400 without redirect", foreign.status === 400 && foreign.headers.get("location") === null, `got ${foreign.status}`);

const noPkce = await fetch(authorizeUrl(newVerifier(), { code_challenge: "", code_challenge_method: "" }), { redirect: "manual" });
check(
  "missing PKCE -> error redirect",
  noPkce.status === 302 && (noPkce.headers.get("location") ?? "").includes("error=invalid_request"),
  `got ${noPkce.status}`,
);

// 10. dynamic client registration
const registered = await fetch(`${base}/oauth/register`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({
    client_name: "oauth-test",
    redirect_uris: [redirectUri],
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "client_secret_basic",
  }),
});
const registeredBody = await registered.json().catch(() => null);
check(
  "DCR -> 201 with credentials",
  registered.status === 201 && typeof registeredBody?.client_id === "string" && typeof registeredBody?.client_secret === "string",
  `got ${registered.status}`,
);

const dcrToken = await postForm(
  "/oauth/token",
  { grant_type: "authorization_code", code: "bogus", redirect_uri: redirectUri, code_verifier: newVerifier() },
  { authorization: basic(registeredBody?.client_id ?? "", registeredBody?.client_secret ?? "") },
);
check(
  "DCR client authenticates at the token endpoint",
  dcrToken.status === 400 && dcrToken.body?.error === "invalid_grant",
  `got ${dcrToken.status} ${dcrToken.body?.error}`,
);

const badDcr = await fetch(`${base}/oauth/register`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ redirect_uris: ["https://evil.example.com/cb"] }),
});
check("DCR rejects foreign redirect_uris", badDcr.status === 400, `got ${badDcr.status}`);

console.log(failures === 0 ? "\nAll OAuth checks passed." : `\n${failures} check(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
