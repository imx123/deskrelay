#!/usr/bin/env node
// Prints the Client ID and Client secret to paste into Gemini's
// "Connect to an MCP server" dialog. Both are derived from MCP_AUTH_TOKEN.
import { createHmac } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";

const envFile = resolve(process.cwd(), ".env");
if (existsSync(envFile)) process.loadEnvFile(envFile);

const token = process.env.MCP_AUTH_TOKEN;
if (!token) {
  console.error("MCP_AUTH_TOKEN is not set (environment or .env).");
  process.exit(2);
}

const derive = (label) => createHmac("sha256", token).update(label, "utf8").digest("base64url");
const clientId = process.env.MCP_OAUTH_CLIENT_ID?.trim() || `psmcp_${derive("oauth-client-id").slice(0, 32)}`;
const clientSecret = process.env.MCP_OAUTH_CLIENT_SECRET?.trim() || derive("oauth-client-secret");

console.log(`Client ID     : ${clientId}`);
console.log(`Client secret : ${clientSecret}`);
console.log("");
console.log("MCP Server URL: <your funnel origin>/mcp");
