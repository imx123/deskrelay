import { writeSync } from "node:fs";

/**
 * Full-screen console for the server window: server logs scroll in the top
 * region and the destructive-command approval stays pinned at the bottom, so
 * there is one place to look instead of a log window plus a prompt window.
 *
 * Active only when stdin and stdout are both a TTY and MCP_UI is not 0; the
 * plain prompt in confirm.ts is used otherwise. Chrome is plain ASCII and every
 * line is truncated to the terminal width, so no line can wrap into the panel.
 */

const ESC = "\u001B";
const ALT_SCREEN_ON = `${ESC}[?1049h`;
const ALT_SCREEN_OFF = `${ESC}[?1049l`;
const RESET_REGION = `${ESC}[r`;
const CLEAR_SCREEN = `${ESC}[2J${ESC}[H`;
const CLEAR_LINE = `${ESC}[2K`;
const cursorTo = (row: number, col: number): string => `${ESC}[${row};${col}H`;

type Level = "info" | "warn" | "error";

/** Input typed for a prompt that already settled is dropped for this long. */
export const INPUT_GUARD_MS = 1_500;

const PANEL_ROWS = 10;
const MIN_ROWS = PANEL_ROWS + 8;
const LOG_HISTORY = 500;
const MAX_INPUT = 64;
const COMMAND_LINES = 3;
const INPUT_PREFIX = "> ";

export interface PromptDetails {
  rule: string;
  cwd: string;
  command: string;
  /** Pre-rendered prompt for the plain console. */
  question: string;
}

export interface ConsoleUiOptions {
  log: (level: Level, message: string) => void;
  onInterrupt: () => void;
  onInputClosed: () => void;
}

const paint = (code: string, text: string): string => `${ESC}[${code}m${text}${ESC}[0m`;
const bold = (text: string): string => paint("1", text);
const dim = (text: string): string => paint("2", text);
const yellow = (text: string): string => paint("33", text);
const red = (text: string): string => paint("31", text);
const cyan = (text: string): string => paint("36", text);

function charWidth(code: number): number {
  if (code === 0) return 0;
  if (code >= 0x1100 && code <= 0x115f) return 2;
  if (code >= 0x2e80 && code <= 0xa4cf) return 2;
  if (code >= 0xac00 && code <= 0xd7a3) return 2;
  if (code >= 0xf900 && code <= 0xfaff) return 2;
  if (code >= 0xfe30 && code <= 0xfe6f) return 2;
  if (code >= 0xff00 && code <= 0xff60) return 2;
  if (code >= 0xffe0 && code <= 0xffe6) return 2;
  if (code >= 0x20000 && code <= 0x3fffd) return 2;
  return 1;
}

/** Terminal columns a string occupies; CJK and full-width characters count as two. */
export function visibleWidth(text: string): number {
  let width = 0;
  for (const char of text) width += charWidth(char.codePointAt(0) ?? 0);
  return width;
}

/** Truncates to a column budget and marks the cut with an ASCII ellipsis. */
export function fit(text: string, max: number): string {
  if (visibleWidth(text) <= max) return text;
  let width = 0;
  let out = "";
  for (const char of text) {
    const columns = charWidth(char.codePointAt(0) ?? 0);
    if (width + columns > max - 3) break;
    out += char;
    width += columns;
  }
  return `${out}...`;
}

/** Control characters would move the cursor and break the layout. */
function sanitize(text: string): string {
  return text.replace(/[\u0000-\u001F\u007F]/g, " ");
}

function colorize(level: Level, line: string): string {
  const paintLevel = level === "error" ? red : level === "warn" ? yellow : cyan;
  return line.replace(` [${level}] `, ` ${paintLevel(`[${level}]`)} `);
}

class ConsoleUi {
  private active = false;
  private inputClosed = false;
  private rows = 30;
  private cols = 100;
  private readonly history: Array<{ level: Level; line: string }> = [];
  private prompt: { details: PromptDetails; deadlineAt: number; typed: string } | undefined;
  private pending: { resolve: (answer: string | null) => void } | undefined;
  private ignoreUntil = 0;
  private escapeLeft = 0;
  private tick: NodeJS.Timeout | undefined;
  private options: ConsoleUiOptions | undefined;

  get isActive(): boolean {
    return this.active;
  }

  get isInputClosed(): boolean {
    return this.inputClosed;
  }

  /** Buffers a log line; draws it when the full-screen console is running. */
  write(level: Level, line: string): void {
    this.history.push({ level, line });
    if (this.history.length > LOG_HISTORY) this.history.shift();
    if (!this.active) return;
    this.appendToRegion(this.renderLog({ level, line }));
  }

  /** One-line notice for the operator, drawn in the log region. */
  notice(text: string): void {
    this.write("info", `[${text}]`);
  }

  start(options: ConsoleUiOptions): void {
    if (this.active || this.inputClosed) return;
    if (["0", "false", "no", "off"].includes(process.env.MCP_UI?.trim().toLowerCase() ?? "")) return;

    const input = process.stdin;
    const output = process.stdout;
    if (input.isTTY !== true || output.isTTY !== true) return;

    this.rows = output.rows ?? 30;
    this.cols = output.columns ?? 100;
    if (this.rows < MIN_ROWS) return;

    try {
      input.setRawMode(true);
    } catch {
      return;
    }

    this.options = options;
    this.active = true;
    input.setEncoding("utf8");
    input.resume();
    input.on("data", this.onData);
    input.on("end", this.onInputEnd);
    input.on("close", this.onInputEnd);
    output.on("resize", this.onResize);
    process.on("exit", this.onExit);

    this.redrawScreen();
    options.log(
      "info",
      "console ui on: logs scroll above, approvals are answered at the bottom (MCP_UI=0 turns it off)",
    );
  }

  stop(): void {
    if (!this.active) return;
    this.active = false;
    this.stopTick();
    this.prompt = undefined;
    this.pending = undefined;

    const input = process.stdin;
    input.off("data", this.onData);
    input.off("end", this.onInputEnd);
    input.off("close", this.onInputEnd);
    process.stdout.off("resize", this.onResize);
    process.off("exit", this.onExit);
    try {
      input.setRawMode(false);
    } catch {
      /* stdin is gone */
    }
    input.pause();
    try {
      // Synchronous, so the sequence survives an immediate process exit.
      writeSync(process.stdout.fd, RESET_REGION + ALT_SCREEN_OFF);
    } catch {
      /* stdout is gone */
    }
  }

  /**
   * Pins the prompt at the bottom and resolves with the typed answer. `register`
   * hands back the cancel function the caller uses when it gives up, so a late
   * answer can never be delivered to the next prompt.
   */
  present(details: PromptDetails, timeoutMs: number, register: (cancel: () => void) => void): Promise<string | null> {
    return new Promise<string | null>((resolve) => {
      const entry = { resolve };
      this.pending = entry;
      this.prompt = { details, deadlineAt: Date.now() + timeoutMs, typed: "" };
      this.startTick();
      this.drawPanel();
      register(() => {
        if (this.pending === entry) this.pending = undefined;
        this.prompt = undefined;
        this.ignoreUntil = Date.now() + INPUT_GUARD_MS;
        this.stopTick();
        this.drawPanel();
        resolve(null);
      });
    });
  }

  private readonly onData = (chunk: string): void => {
    for (const char of chunk) {
      const code = char.codePointAt(0) ?? 0;
      if (code === 0x03) {
        this.options?.onInterrupt();
        return;
      }
      if (this.escapeLeft > 0) {
        this.escapeLeft -= 1;
        continue;
      }
      if (code === 0x1b) {
        this.escapeLeft = 2;
        continue;
      }
      if (code === 0x0d || code === 0x0a) {
        this.submit();
        continue;
      }
      if (code === 0x7f || code === 0x08) {
        this.backspace();
        continue;
      }
      if (code < 0x20) continue;
      this.type(char);
    }
  };

  private readonly onInputEnd = (): void => {
    if (!this.active) return;
    this.inputClosed = true;
    const entry = this.pending;
    this.pending = undefined;
    entry?.resolve(null);
    this.options?.onInputClosed();
  };

  private readonly onResize = (): void => {
    const output = process.stdout;
    this.rows = Math.max(MIN_ROWS, output.rows ?? this.rows);
    this.cols = Math.max(24, output.columns ?? this.cols);
    this.redrawScreen();
  };

  private readonly onExit = (): void => {
    this.stop();
  };

  private type(char: string): void {
    const prompt = this.prompt;
    if (prompt === undefined || Date.now() < this.ignoreUntil) return;
    if (prompt.typed.length >= MAX_INPUT) return;
    prompt.typed += char;
    this.drawPanel();
  }

  private backspace(): void {
    const prompt = this.prompt;
    if (prompt === undefined || Date.now() < this.ignoreUntil) return;
    prompt.typed = [...prompt.typed].slice(0, -1).join("");
    this.drawPanel();
  }

  private submit(): void {
    if (Date.now() < this.ignoreUntil) {
      this.options?.log("info", "console input ignored (previous prompt already settled)");
      return;
    }
    const entry = this.pending;
    if (entry === undefined) {
      this.options?.log("info", "console input ignored (no confirmation pending)");
      return;
    }
    this.pending = undefined;
    entry.resolve(this.prompt?.typed ?? "");
  }

  private startTick(): void {
    this.stopTick();
    this.tick = setInterval(() => this.drawPanel(), 1_000);
  }

  private stopTick(): void {
    if (this.tick !== undefined) {
      clearInterval(this.tick);
      this.tick = undefined;
    }
  }

  private regionBottom(): number {
    return Math.max(1, this.rows - PANEL_ROWS);
  }

  private panelTop(): number {
    return this.regionBottom() + 1;
  }

  private inputRow(): number {
    return this.rows - 1;
  }

  private inputColumn(): number {
    const typed = this.prompt?.typed ?? "";
    return Math.min(this.cols, visibleWidth(INPUT_PREFIX + typed) + 2);
  }

  private renderLog(entry: { level: Level; line: string }): string {
    return colorize(entry.level, fit(sanitize(entry.line), this.cols - 1));
  }

  private appendToRegion(text: string): void {
    process.stdout.write(cursorTo(this.regionBottom(), 1) + CLEAR_LINE + text + "\r\n" + this.parkCursor());
  }

  private parkCursor(): string {
    return cursorTo(this.inputRow(), this.inputColumn());
  }

  private bar(title: string): string {
    const head = title === "" ? "" : `- ${title} `;
    const fill = "-".repeat(Math.max(0, this.cols - 1 - visibleWidth(head)));
    return bold(head) + dim(fill);
  }

  private commandLines(command: string): string[] {
    const width = Math.max(8, this.cols - 2);
    const flat = sanitize(command);
    const lines: string[] = [];
    for (let offset = 0; offset < flat.length && lines.length < COMMAND_LINES; offset += width) {
      lines.push(flat.slice(offset, offset + width));
    }
    if (flat.length > width * COMMAND_LINES && lines.length > 0) {
      const last = lines[lines.length - 1];
      lines[lines.length - 1] = `${last.slice(0, Math.max(0, width - 3))}...`;
    }
    while (lines.length < COMMAND_LINES) lines.push("");
    return lines;
  }

  private buildPanel(): string[] {
    const prompt = this.prompt;
    const body: Array<{ text: string; paint?: (value: string) => string }> = [];

    if (prompt === undefined) {
      body.push({ text: "状态：空闲，没有待确认的命令" });
      body.push({ text: "破坏性命令会显示在这里，输入 yes 并回车批准。" });
      body.push({ text: "按 Ctrl+C 停止服务；服务日志在上面滚动。" });
    } else {
      const left = Math.max(0, Math.ceil((prompt.deadlineAt - Date.now()) / 1000));
      body.push({ text: `命中规则：${prompt.details.rule}` });
      body.push({ text: `工作目录：${prompt.details.cwd}` });
      body.push({ text: "命令：" });
      for (const line of this.commandLines(prompt.details.command)) body.push({ text: line });
      body.push({
        text: `输入 yes 批准，其他输入拒绝（剩余 ${left} 秒）`,
        paint: left <= 20 ? red : yellow,
      });
    }
    while (body.length < PANEL_ROWS - 3) body.push({ text: "" });

    const title = prompt === undefined ? "PowerShell MCP console" : "需要确认的破坏性命令";
    const lines: string[] = [this.bar(title)];
    for (const item of body.slice(0, PANEL_ROWS - 3)) {
      const fitted = fit(item.text, this.cols - 1);
      lines.push(item.paint === undefined ? fitted : item.paint(fitted));
    }
    const typed = prompt?.typed ?? "";
    const inputBudget = Math.max(1, this.cols - 1 - visibleWidth(INPUT_PREFIX) - 1);
    lines.push(dim(INPUT_PREFIX) + fit(typed, inputBudget) + "_");
    lines.push(this.bar(""));
    return lines;
  }

  private panelSequence(): string {
    const lines = this.buildPanel();
    const top = this.panelTop();
    let out = "";
    for (let index = 0; index < lines.length; index += 1) {
      out += cursorTo(top + index, 1) + CLEAR_LINE + lines[index];
    }
    return out + this.parkCursor();
  }

  private drawPanel(): void {
    if (!this.active) return;
    process.stdout.write(this.panelSequence());
  }

  private redrawScreen(): void {
    const regionBottom = this.regionBottom();
    const tail = this.history.slice(-Math.max(1, regionBottom - 1));
    let out = ALT_SCREEN_ON + RESET_REGION + CLEAR_SCREEN + `${ESC}[1;${regionBottom}r`;
    tail.forEach((entry, index) => {
      out += cursorTo(index + 1, 1) + CLEAR_LINE + this.renderLog(entry);
    });
    process.stdout.write(out + this.panelSequence());
  }
}

export const consoleUi = new ConsoleUi();
