import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import { AuthFailureLimiter, authorize, clientIp } from "./auth.js";
import { config, isLoopbackHost } from "./config.js";
import {
  approvePending,
  closeConsoleConfirmation,
  currentConfirmChannel,
  getPending,
  resetConsoleReader,
  runWithRequestSignal,
} from "./confirm.js";
import { renderConfirmDonePage, renderConfirmPage, renderErrorPage } from "./consentPage.js";
import { consoleUi } from "./consoleUi.js";
import { logMcpRequest } from "./diagnostics.js";
import {
  BodyParseError,
  BodyTooLargeError,
  headerValue,
  publicOrigin,
  readFormBody,
  readJsonBody,
  sendHtml,
  sendJson,
  sendJsonRpcError,
} from "./http.js";
import { log } from "./log.js";
import { createMcpServer } from "./mcp.js";
import { cleanupAllProcesses } from "./processManager.js";
import {
  authorizationServerMetadata,
  handleAuthorizeGet,
  handleAuthorizePost,
  handleRegister,
  handleRevoke,
  handleToken,
  initOAuth,
  protectedResourceMetadata,
} from "./oauth.js";
import { constantTimeEquals, hashToken, loadPersistedState, pruneExpired } from "./tokenStore.js";

const MCP_PATH = "/mcp";
const HEALTH_PATH = "/healthz";

interface Session {
  server: McpServer;
  transport: StreamableHTTPServerTransport;
}

const sessions = new Map<string, Session>();
const limiter = new AuthFailureLimiter(config.authFailureLimit, config.authWindowMs);

function transportOptions(sessionIdGenerator: (() => string) | undefined) {
  const hostProtection = config.allowedHosts.length > 0 || config.allowedOrigins.length > 0;
  return {
    sessionIdGenerator,
    enableJsonResponse: !config.sseResponses,
    ...(config.allowedHosts.length > 0 ? { allowedHosts: config.allowedHosts } : {}),
    ...(config.allowedOrigins.length > 0 ? { allowedOrigins: config.allowedOrigins } : {}),
    enableDnsRebindingProtection: hostProtection,
  };
}

async function handlePost(req: IncomingMessage, res: ServerResponse, body: unknown): Promise<void> {
  const sessionId = headerValue(req, "mcp-session-id");
  const disconnectController = new AbortController();
  res.on("close", () => {
    if (!res.writableEnded) disconnectController.abort();
  });

  if (config.stateless) {
    const server = createMcpServer();
    const transport = new StreamableHTTPServerTransport(transportOptions(undefined));
    res.on("close", () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    await runWithRequestSignal(disconnectController.signal, () => transport.handleRequest(req, res, body));
    return;
  }

  if (sessionId !== undefined) {
    const session = sessions.get(sessionId);
    if (session === undefined) {
      sendJsonRpcError(res, 404, -32001, "Session not found");
      return;
    }
    await runWithRequestSignal(disconnectController.signal, () => session.transport.handleRequest(req, res, body));
    return;
  }

  if (!isInitializeRequest(body)) {
    sendJsonRpcError(res, 400, -32000, "Bad Request: missing mcp-session-id header and not an initialize request");
    return;
  }

  const server = createMcpServer();
  const transport = new StreamableHTTPServerTransport({
    ...transportOptions(() => randomUUID()),
    onsessioninitialized: (id) => {
      sessions.set(id, { server, transport });
      log("info", `session opened id=${id.slice(0, 8)} total=${sessions.size}`);
    },
    onsessionclosed: (id) => {
      sessions.delete(id);
      log("info", `session closed id=${id.slice(0, 8)} total=${sessions.size}`);
    },
  });
  transport.onclose = () => {
    if (transport.sessionId !== undefined) sessions.delete(transport.sessionId);
  };

  await server.connect(transport);
  await transport.handleRequest(req, res, body);
}

async function handleSessionRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (config.stateless) {
    sendJsonRpcError(res, 405, -32000, "Method not allowed in stateless mode");
    return;
  }
  const sessionId = headerValue(req, "mcp-session-id");
  if (sessionId === undefined) {
    sendJsonRpcError(res, 400, -32000, "Bad Request: missing mcp-session-id header");
    return;
  }
  const session = sessions.get(sessionId);
  if (session === undefined) {
    sendJsonRpcError(res, 404, -32001, "Session not found");
    return;
  }
  await session.transport.handleRequest(req, res);
}

/** Opt-in CORS for browser-based MCP clients. Only configured origins are echoed back. */
function applyCors(req: IncomingMessage, res: ServerResponse): boolean {
  const origin = headerValue(req, "origin");
  if (origin === undefined || !config.corsOrigins.includes(origin)) return false;
  res.setHeader("Access-Control-Allow-Origin", origin);
  res.setHeader("Vary", "Origin");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
  res.setHeader(
    "Access-Control-Allow-Headers",
    "Authorization, Content-Type, mcp-session-id, Last-Event-ID, MCP-Protocol-Version",
  );
  res.setHeader("Access-Control-Expose-Headers", "mcp-session-id");
  res.setHeader("Access-Control-Max-Age", "600");
  return req.method === "OPTIONS";
}

function parseRequestUrl(rawUrl: string | undefined): URL | undefined {
  try {
    return new URL(rawUrl ?? "/", "http://localhost");
  } catch {
    return undefined;
  }
}

async function handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Cache-Control", "no-store");

  const method = req.method ?? "GET";
  const url = parseRequestUrl(req.url);
  if (url === undefined) {
    sendJson(res, 400, { error: "bad_request" });
    return;
  }
  const pathname = url.pathname;

  if (applyCors(req, res) && method === "OPTIONS") {
    res.writeHead(204);
    res.end();
    return;
  }

  if (pathname === HEALTH_PATH) {
    if (method !== "GET" && method !== "HEAD") {
      sendJson(res, 405, { error: "method_not_allowed" });
      return;
    }
    sendJson(res, 200, { status: "ok", confirm_channel: currentConfirmChannel() });
    return;
  }

  // Human approval for destructive commands. Reached from the link the tool returns.
  if (pathname.startsWith("/confirm/")) {
    let id: string;
    try {
      id = decodeURIComponent(pathname.slice("/confirm/".length));
    } catch {
      id = "";
    }
    const record = getPending(id);
    if (record === undefined) {
      sendHtml(res, 404, renderErrorPage("确认请求不存在、已过期或已经执行。"));
      return;
    }

    if (method === "GET") {
      sendHtml(
        res,
        200,
        record.approvedAt === undefined
          ? renderConfirmPage({ id, command: record.command, cwd: record.cwd })
          : renderConfirmDonePage(id),
      );
      return;
    }

    if (method === "POST") {
      let form: Record<string, string>;
      try {
        form = await readFormBody(req, 16 * 1024);
      } catch {
        sendHtml(res, 400, renderErrorPage("请求格式错误。"));
        return;
      }

      const ip = clientIp(req);
      if (limiter.isBlocked(ip)) {
        sendHtml(res, 429, renderErrorPage("失败次数过多，请几分钟后再试。"));
        return;
      }
      if (!constantTimeEquals(form.password ?? "", config.token)) {
        limiter.recordFailure(ip);
        log("warn", `confirm failed ip=${ip} id=${id.slice(0, 8)}`);
        sendHtml(
          res,
          401,
          renderConfirmPage({ id, command: record.command, cwd: record.cwd, error: "访问口令不正确。" }),
        );
        return;
      }

      limiter.clear(ip);
      approvePending(id, ip);
      log("info", `confirm approved ip=${ip} id=${id.slice(0, 8)}`);
      sendHtml(res, 200, renderConfirmDonePage(id));
      return;
    }

    sendJson(res, 405, { error: "method_not_allowed" });
    return;
  }

  if (config.oauthEnabled) {
    const origin = publicOrigin(req);

    // Discovery documents. Gemini uses the first well-known URL that answers at all,
    // so both the OAuth and the OIDC path must return 200.
    if (method === "GET" && (pathname === "/.well-known/oauth-authorization-server" || pathname === "/.well-known/openid-configuration")) {
      sendJson(res, 200, authorizationServerMetadata(origin));
      return;
    }
    if (
      method === "GET" &&
      (pathname === "/.well-known/oauth-protected-resource" || pathname === "/.well-known/oauth-protected-resource/mcp")
    ) {
      sendJson(res, 200, protectedResourceMetadata(origin));
      return;
    }

    if (pathname === "/oauth/authorize") {
      if (method === "GET") {
        handleAuthorizeGet(req, res, url);
      } else if (method === "POST") {
        await handleAuthorizePost(req, res, limiter);
      } else {
        sendJson(res, 405, { error: "method_not_allowed" });
      }
      return;
    }
    if (method === "POST" && pathname === "/oauth/token") {
      await handleToken(req, res, limiter);
      return;
    }
    if (method === "POST" && pathname === "/oauth/revoke") {
      await handleRevoke(req, res, limiter);
      return;
    }
    if (method === "POST" && pathname === "/oauth/register") {
      await handleRegister(req, res);
      return;
    }
  }

  if (pathname !== MCP_PATH) {
    sendJson(res, 404, { error: "not_found" });
    return;
  }

  if (!authorize(req, res, limiter)) return;

  if (method === "POST") {
    let body: unknown;
    try {
      body = await readJsonBody(req, config.maxBodyBytes);
    } catch (error) {
      if (error instanceof BodyTooLargeError) {
        sendJsonRpcError(res, 413, -32600, "Request body too large");
      } else if (error instanceof BodyParseError) {
        sendJsonRpcError(res, 400, -32700, `Parse error: ${error.message}`);
      } else {
        throw error;
      }
      return;
    }
    logMcpRequest(req, body);
    await handlePost(req, res, body);
    return;
  }

  if (method === "GET" || method === "DELETE") {
    await handleSessionRequest(req, res);
    return;
  }

  sendJson(res, 405, { error: "method_not_allowed" });
}

const httpServer = createServer((req, res) => {
  const method = req.method ?? "GET";
  const pathname = parseRequestUrl(req.url)?.pathname ?? (req.url ?? "/");
  res.on("finish", () => {
    log("info", `${method} ${pathname} -> ${res.statusCode} ip=${clientIp(req)}`);
  });
  void handleRequest(req, res).catch((error: unknown) => {
    log("error", `unhandled error: ${(error as Error).stack ?? String(error)}`);
    if (!res.headersSent) {
      sendJson(res, 500, { error: "internal_error" });
    } else {
      res.end();
    }
  });
});

function shutdown(signal: string): void {
  log("info", `${signal} received, closing ${sessions.size} session(s)`);
  cleanupAllProcesses();
  closeConsoleConfirmation();
  consoleUi.stop();
  httpServer.close();
  for (const session of sessions.values()) {
    void session.transport.close();
    void session.server.close();
  }
  sessions.clear();
  setTimeout(() => process.exit(0), 500).unref();
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));

// Full-screen console when stdin and stdout are a TTY; a no-op otherwise.
consoleUi.start({
  log,
  onInterrupt: () => shutdown("SIGINT"),
  onInputClosed: () => resetConsoleReader(),
});

if (config.oauthEnabled) {
  const restored = loadPersistedState(
    config.oauthPersist ? config.oauthStoreFile : undefined,
    hashToken(config.token),
  );
  log(
    "info",
    config.oauthPersist
      ? `oauth store: ${config.oauthStoreFile} (restored ${restored.clients} client(s), ${restored.tokens} token(s))`
      : "oauth store: memory only (a restart invalidates every token)",
  );
}

const oauthClientId = config.oauthEnabled ? initOAuth() : undefined;
if (config.oauthEnabled) {
  setInterval(() => pruneExpired(), 5 * 60_000).unref();
}

httpServer.listen(config.port, config.host, () => {
  log("info", `listening on http://${config.host}:${config.port}${MCP_PATH}`);
  if (oauthClientId !== undefined) {
    log("info", `oauth=on client_id=${oauthClientId} (client secret: npm run oauth-client)`);
    log("info", `oauth issuer=${config.publicUrl ?? "(derived from request headers)"}`);
  }
  log(
    "info",
    `auth=bearer-token sessions=${config.stateless ? "stateless" : "stateful"} ` +
      `responses=${config.sseResponses ? "sse" : "json"} pwsh=${config.pwshPath}`,
  );
  log("info", `limits: timeout ${config.defaultTimeoutMs}/${config.maxTimeoutMs} ms, output ${config.maxOutputBytes} B/stream`);
  log("info", `destructive commands: confirm channel=${currentConfirmChannel()}, console wait ${config.confirmTimeoutMs} ms`);
  if (!isLoopbackHost(config.host)) {
    log("warn", "listener is not loopback-only: it is reachable from the LAN, not just through Tailscale Funnel");
  }
});
