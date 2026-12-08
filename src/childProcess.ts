import { spawn, type ChildProcess } from "node:child_process";

/**
 * PowerShell 7.6 can abort at startup while drawing its "update available" banner
 * when the console reports a width of 0. Command children must never take that
 * code path.
 *
 * MCP_* variables are stripped so server secrets loaded from .env are not exposed
 * to child commands.
 */
function buildChildEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (key.toUpperCase().startsWith("MCP_")) continue;
    env[key] = value;
  }
  env.POWERSHELL_UPDATECHECK = "Off";
  return env;
}

export const CHILD_ENV: NodeJS.ProcessEnv = buildChildEnv();

/** Kills a child process together with everything it started. */
export function killTree(child: ChildProcess): void {
  const pid = child.pid;
  if (pid === undefined) return;
  try {
    const killer = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
    killer.on("error", () => {
      try {
        child.kill();
      } catch {
        /* already gone */
      }
    });
  } catch {
    try {
      child.kill();
    } catch {
      /* already gone */
    }
  }
}
