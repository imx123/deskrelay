import { AsyncLocalStorage } from "node:async_hooks";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { createInterface } from "node:readline";
import { config } from "./config.js";
import { log } from "./log.js";
import { randomToken } from "./tokenStore.js";
import { consoleUi, INPUT_GUARD_MS, type PromptDetails } from "./consoleUi.js";

// Used when config/destructive-patterns.txt is absent. Each line is a regular
// expression matched against the lower-cased command with quotes and backticks removed.
const DEFAULT_PATTERNS = [
  "remove-item|\\bri\\b|\\brm\\b|\\bdel\\b|\\berase\\b|\\brd\\b|\\brmdir\\b",
  "clear-content|clear-item|clear-recyclebin|clear-disk|clear-eventlog",
  "format-volume|format-disk|format\\.com|format\\.exe",
  "remove-partition|remove-volume|initialize-disk|remove-physicaldisk|diskpart",
  "stop-computer|restart-computer|\\bshutdown\\b|\\blogoff\\b",
  "stop-process|taskkill|stop-service|restart-service",
  "remove-itemproperty|remove-variable|remove-psdrive|remove-service|remove-localuser|remove-localgroup|remove-aduser|remove-adgroup",
  "reg(\\.exe)?\\s+delete",
  "git\\s+reset\\s+--hard|git\\s+clean\\s+-[a-z]*f|git\\s+push\\b.*(--force|-f)\\b|git\\s+checkout\\s+--\\s+\\.|git\\s+restore\\s+--staged\\s+\\.",
  "drop\\s+table|drop\\s+database|truncate\\s+table|delete\\s+from",
  "uninstall-[a-z]+|winget\\s+uninstall|choco\\s+uninstall|npm\\s+uninstall|pip\\s+uninstall",
  "set-executionpolicy|disable-netadapter|remove-netadapter|remove-netfirewallrule",
  "cipher\\s+\\/w",
];

const MAX_PENDING = 200;
const PROMPT_MARKER = "输入 yes 并回车批准执行";

let patterns: RegExp[] | undefined;

function loadPatterns(): RegExp[] {
  if (patterns !== undefined) return patterns;

  let sources = DEFAULT_PATTERNS;
  if (existsSync(config.destructivePatternsFile)) {
    const lines = readFileSync(config.destructivePatternsFile, "utf8")
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line !== "" && !line.startsWith("#"));
    if (lines.length > 0) {
      sources = lines;
      log("info", `destructive patterns: ${lines.length} loaded from ${config.destructivePatternsFile}`);
    }
  }

  patterns = [];
  for (const source of sources) {
    try {
      patterns.push(new RegExp(source, "i"));
    } catch (error) {
      log("warn", `ignoring invalid destructive pattern "${source}": ${(error as Error).message}`);
    }
  }
  return patterns;
}

/** Lower-cases and strips backticks and quotes, so `Remove-`Item and 'rm' -rf are seen through. */
function normalize(command: string): string {
  return command.toLowerCase().replace(/[`'"]/g, "").replace(/\s+/g, " ");
}

/** Returns the matched fragment when the command looks destructive. This is a guardrail, not a sandbox. */
export function findDestructiveMatch(command: string): string | undefined {
  const text = normalize(command);
  for (const pattern of loadPatterns()) {
    const match = pattern.exec(text);
    if (match !== null) return match[0];
  }
  return undefined;
}

interface AuditEntry {
  at: string;
  source: "console" | "web";
  id: string | null;
  ip: string | null;
  cwd: string;
  command: string;
  conversation_id: string | null;
}

function audit(entry: AuditEntry): void {
  const file = resolve(process.cwd(), "logs", "destructive.log");
  try {
    mkdirSync(dirname(file), { recursive: true });
    appendFileSync(file, `${JSON.stringify(entry)}\n`, "utf8");
  } catch (error) {
    log("warn", `could not write the destructive-command audit log: ${(error as Error).message}`);
  }
}

// ---------------------------------------------------------------- request abort context

const requestSignalStore = new AsyncLocalStorage<AbortSignal>();

/** Associates an HTTP request's disconnect AbortSignal with the async execution context. */
export function runWithRequestSignal<T>(signal: AbortSignal, fn: () => T): T {
  return requestSignalStore.run(signal, fn);
}

export function getRequestSignal(): AbortSignal | undefined {
  return requestSignalStore.getStore();
}

// ---------------------------------------------------------------- console channel

type ConsoleAskOutcome = "approved" | "denied" | "timed_out" | "aborted";

interface ConsoleReader {
  /** Shows the prompt and resolves with the next answer, or null once input is gone. */
  present(details: PromptDetails, timeoutMs: number, register: (cancel: () => void) => void): Promise<string | null>;
  /** One-line notice for the operator (timeout, client disconnect). */
  notice(text: string): void;
  close(): void;
}

let reader: ConsoleReader | undefined;

const sleep = (ms: number): Promise<void> => new Promise((resolveSleep) => setTimeout(resolveSleep, ms));

/**
 * Plain console: readline in cooked mode, so Ctrl+C still reaches the process and
 * the console itself does the line editing. terminal:false keeps it out of raw mode.
 */
function createPlainReader(): ConsoleReader {
  const line = createInterface({ input: process.stdin, terminal: false });
  const waiters: Array<(answer: string | null) => void> = [];
  let ignoreUntil = 0;

  line.on("line", (answer) => {
    if (Date.now() < ignoreUntil) {
      log("info", "console input ignored (previous prompt already settled)");
      return;
    }
    const waiter = waiters.shift();
    if (waiter === undefined) {
      log("info", "console input ignored (no confirmation pending)");
      return;
    }
    waiter(answer);
  });
  line.on("close", () => {
    reader = undefined;
    while (waiters.length > 0) waiters.shift()?.(null);
    log("warn", "console input closed; confirmations fall back to the web link");
  });

  return {
    present(details, _timeoutMs, register) {
      process.stdout.write(details.question);
      return new Promise<string | null>((resolveAnswer) => {
        const waiter = (answer: string | null): void => resolveAnswer(answer);
        waiters.push(waiter);
        register(() => {
          const index = waiters.indexOf(waiter);
          if (index >= 0) waiters.splice(index, 1);
          ignoreUntil = Date.now() + INPUT_GUARD_MS;
          resolveAnswer(null);
        });
      });
    },
    notice(text) {
      process.stdout.write(`\n[${text}]\n`);
    },
    close() {
      line.close();
    },
  };
}

/** Full-screen console: the same answers, typed into the pinned panel. */
function createUiReader(): ConsoleReader {
  return {
    present: (details, timeoutMs, register) => consoleUi.present(details, timeoutMs, register),
    notice: (text) => consoleUi.notice(text),
    close: () => consoleUi.stop(),
  };
}

function getReader(): ConsoleReader | undefined {
  if (reader !== undefined) return reader;
  if (config.confirmChannel === "web") return undefined;

  const input = process.stdin;
  if (input.destroyed || input.readableEnded || consoleUi.isInputClosed) return undefined;
  if (config.confirmChannel === "auto" && input.isTTY !== true) return undefined;

  reader = consoleUi.isActive ? createUiReader() : createPlainReader();
  return reader;
}

/** The full-screen console lost its input stream; fall back to the web link. */
export function resetConsoleReader(): void {
  reader = undefined;
}

export function currentConfirmChannel(): "console" | "web" {
  return getReader() === undefined ? "web" : "console";
}

export function closeConsoleConfirmation(): void {
  reader?.close();
  reader = undefined;
}

export type ConsoleDecision = "approved" | "denied" | "timed_out" | "aborted" | "unavailable";

// Prompts are answered strictly one at a time. The next prompt only appears after
// the previous one settled and the guard window has passed, so a late "yes" typed
// for an expired prompt can never approve the command behind it.
let promptChain: Promise<unknown> = Promise.resolve();
let guardUntil = 0;

function readAnswer(
  console_: ConsoleReader,
  details: PromptDetails,
  timeoutMs: number,
  signal: AbortSignal | undefined,
): Promise<ConsoleAskOutcome> {
  return new Promise<ConsoleAskOutcome>((resolveAnswer) => {
    let settled = false;
    let cancel: () => void = () => {};

    const finish = (outcome: ConsoleAskOutcome): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      cancel();
      resolveAnswer(outcome);
    };

    const onAbort = (): void => {
      console_.notice("客户端已断开，审批已取消");
      finish("aborted");
    };

    const timer = setTimeout(() => {
      console_.notice(`已超时（${Math.round(timeoutMs / 1000)} 秒），自动拒绝`);
      finish("timed_out");
    }, timeoutMs);

    signal?.addEventListener("abort", onAbort, { once: true });

    console_
      .present(details, timeoutMs, (cancelPrompt) => {
        if (settled) cancelPrompt();
        else cancel = cancelPrompt;
      })
      .then(
        (answer) => finish(answer === null ? "denied" : answer.trim().toLowerCase() === "yes" ? "approved" : "denied"),
        () => finish("denied"),
      );
  });
}

/** Prints the command on the server console and waits for an exact yes. */
export async function askConsoleConfirmation(details: {
  command: string;
  cwd: string;
  match: string;
  signal?: AbortSignal;
}): Promise<ConsoleDecision> {
  const console_ = getReader();
  if (console_ === undefined) return "unavailable";

  if (details.signal?.aborted) {
    log("info", "confirm aborted before prompt (client disconnected)");
    return "aborted";
  }

  const question = [
    "",
    "==== 需要确认的破坏性命令 ====",
    `工作目录：${details.cwd}`,
    `命中规则：${details.match}`,
    "命令：",
    details.command,
    "--------------------------------",
    `${PROMPT_MARKER}，其他任何输入拒绝（${Math.round(config.confirmTimeoutMs / 1000)} 秒无响应自动拒绝）: `,
  ].join("\n");
  const promptDetails: PromptDetails = {
    rule: details.match,
    cwd: details.cwd,
    command: details.command,
    question,
  };

  const run = async (): Promise<ConsoleAskOutcome> => {
    const wait = guardUntil - Date.now();
    if (wait > 0) await sleep(wait);
    if (details.signal?.aborted) return "aborted";
    log("info", `confirm prompt shown on console (rule=${details.match})`);
    return readAnswer(console_, promptDetails, config.confirmTimeoutMs, details.signal);
  };

  const armGuard = (): void => {
    guardUntil = Date.now() + INPUT_GUARD_MS;
  };
  const result = promptChain.then(run, run);
  promptChain = result.then(armGuard, armGuard);
  const outcome = await result;

  if (outcome === "approved") {
    log("info", "confirm approved on console");
  } else if (outcome === "timed_out") {
    log("info", "confirm timed out on console");
  } else if (outcome === "aborted") {
    log("info", "confirm aborted on console (client disconnected)");
  } else {
    log("info", "confirm denied on console");
  }
  return outcome;
}

export function recordConsoleApproval(details: { command: string; cwd: string; conversationId?: string }): void {
  audit({
    at: new Date().toISOString(),
    source: "console",
    id: null,
    ip: null,
    cwd: details.cwd,
    command: details.command,
    conversation_id: details.conversationId ?? null,
  });
}

// ---------------------------------------------------------------- web channel

export interface PendingCommand {
  id: string;
  command: string;
  cwd: string;
  timeoutMs: number;
  createdAt: number;
  expiresAt: number;
  approvedAt?: number;
  approvedByIp?: string;
  conversationId?: string;
}

const pending = new Map<string, PendingCommand>();

function prune(): void {
  const now = Date.now();
  for (const [id, record] of pending) {
    if (record.expiresAt <= now) pending.delete(id);
  }
}

export function createPending(input: {
  command: string;
  cwd: string;
  timeoutMs: number;
  conversationId?: string;
}): PendingCommand {
  prune();
  while (pending.size >= MAX_PENDING) {
    const oldest = pending.keys().next();
    if (oldest.done === true) break;
    pending.delete(oldest.value);
  }
  const now = Date.now();
  const record: PendingCommand = {
    id: randomToken(24),
    command: input.command,
    cwd: input.cwd,
    timeoutMs: input.timeoutMs,
    createdAt: now,
    expiresAt: now + config.confirmTtlMs,
    conversationId: input.conversationId,
  };
  pending.set(record.id, record);
  return record;
}

export function getPending(id: string): PendingCommand | undefined {
  const record = pending.get(id);
  if (record === undefined) return undefined;
  if (record.expiresAt <= Date.now()) {
    pending.delete(id);
    return undefined;
  }
  return record;
}

/** Marks a pending command as approved by the human. Already approved records are returned unchanged. */
export function approvePending(id: string, ip: string): PendingCommand | undefined {
  const record = getPending(id);
  if (record === undefined) return undefined;
  if (record.approvedAt === undefined) {
    record.approvedAt = Date.now();
    record.approvedByIp = ip;
    record.expiresAt = record.approvedAt + config.confirmTtlMs;
    audit({
      at: new Date(record.approvedAt).toISOString(),
      source: "web",
      id: record.id,
      ip,
      cwd: record.cwd,
      command: record.command,
      conversation_id: record.conversationId ?? null,
    });
  }
  return record;
}

/** Single use: an approved command can be executed exactly once. */
export function consumeApproved(id: string): PendingCommand | undefined {
  const record = getPending(id);
  if (record === undefined || record.approvedAt === undefined) return undefined;
  pending.delete(id);
  return record;
}
