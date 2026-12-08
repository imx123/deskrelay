#!/usr/bin/env node
// Generates a 256-bit bearer token. Prints it to stdout; with --write it also
// stores it as MCP_AUTH_TOKEN in ./.env (replacing any existing value).
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

const token = randomBytes(32).toString("base64url");

if (process.argv.includes("--write")) {
  const file = resolve(process.cwd(), ".env");
  const existing = existsSync(file) ? readFileSync(file, "utf8") : "";
  const lines = existing.split(/\r?\n/);
  const line = `MCP_AUTH_TOKEN=${token}`;
  const index = lines.findIndex((item) => /^\s*MCP_AUTH_TOKEN\s*=/.test(item));

  if (index >= 0) {
    lines[index] = line;
  } else {
    while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
    lines.push(line, "");
  }

  writeFileSync(file, lines.join("\n"), { mode: 0o600 });
  console.error(`Wrote MCP_AUTH_TOKEN to ${file}. Restart the server to pick it up.`);
}

console.log(token);
