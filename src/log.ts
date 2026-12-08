import { appendFileSync } from "node:fs";
import { consoleUi } from "./consoleUi.js";

export type LogLevel = "info" | "warn" | "error";

/** Logs go to stderr so stdout stays free for the confirmation prompt. */
export function log(level: LogLevel, message: string): void {
  const line = `${new Date().toISOString()} [${level}] ${message}`;
  // The full-screen console draws its own copy; a second raw copy on the same
  // terminal would corrupt the layout.
  if (!(consoleUi.isActive && process.stderr.isTTY === true)) console.error(line);
  consoleUi.write(level, line);

  const file = process.env.MCP_LOG_FILE?.trim();
  if (file !== undefined && file !== "") {
    try {
      appendFileSync(file, `${line}\n`, "utf8");
    } catch {
      /* logging must never break the server */
    }
  }
}
