import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { config } from "./config.js";
import {
  askConsoleConfirmation,
  consumeApproved,
  createPending,
  findDestructiveMatch,
  getPending,
  getRequestSignal,
  recordConsoleApproval,
} from "./confirm.js";
import { newConversationId, normalizeConversationId } from "./conversation.js";
import { gitInspectTool } from "./gitTool.js";
import { listTool } from "./listTool.js";
import { log } from "./log.js";
import {
  subagentCancelTool,
  subagentCheckTool,
  subagentCreateTool,
} from "./subagentTool.js";
import { applyPatchTool } from "./patchTool.js";
import { resolveWorkingDirectory, runPowerShell, type PowerShellRunResult } from "./powershell.js";
import { READ_FILE_DEFAULT_LIMIT, READ_FILE_MAX_LIMIT, readFileTool } from "./readFileTool.js";
import {
  READ_IMAGE_DEFAULT_MAX_DIMENSION,
  READ_IMAGE_DEFAULT_QUALITY,
  READ_IMAGE_MAX_MAX_DIMENSION,
  READ_IMAGE_MAX_QUALITY,
  READ_IMAGE_MIN_MAX_DIMENSION,
  READ_IMAGE_MIN_QUALITY,
  readImageTool,
} from "./readImageTool.js";
import { globTool, grepTool } from "./searchTools.js";
import { readProcessOutputTool, startProcessTool, stopProcessTool } from "./processManager.js";
import { ok } from "./toolResult.js";
import { getWorkspaceInfoTool } from "./workspaceInfoTool.js";
import { writeFileTool } from "./writeFileTool.js";

/** Windows caps a command line at 32,767 characters; -EncodedCommand (UTF-16LE base64) leaves room for about 12,200. */
const MAX_COMMAND_CHARS = 12_000;

const ID_USAGE = "Pass this id in the id argument of every other tool call in this conversation.";
const ID_HINT = " Pass the id from get_id in the id argument on every call.";

const ID_SCHEMA = z
  .string()
  .max(128)
  .optional()
  .describe(
    "Conversation id from get_id. Call get_id once at the start of the conversation and pass its id on every call.",
  );

function confirmationUrl(id: string): string {
  const origin = config.publicUrl ?? "http://" + config.host + ":" + config.port;
  return origin + "/confirm/" + id;
}

function formatResult(result: PowerShellRunResult): string {
  const header = ["exit_code: " + (result.exitCode ?? "null"), "duration_ms: " + result.durationMs];
  if (result.timedOut) header.push("timed_out: true");
  if (result.truncated) {
    header.push(
      "output_truncated: true (每路输出最多保留 " +
        config.maxOutputBytes +
        " 字节，请缩小输出范围，例如 Select-Object -First 20)",
    );
  }
  if (result.signal !== null) header.push("signal: " + result.signal);
  if (result.spawnError !== undefined) header.push("spawn_error: " + result.spawnError);

  const sections = [header.join("\n")];
  if (result.stdout.trim() !== "") sections.push("--- stdout ---\n" + result.stdout);
  if (result.stderr.trim() !== "") sections.push("--- stderr ---\n" + result.stderr);
  if (result.stdout.trim() === "" && result.stderr.trim() === "") sections.push("(no output)");
  return sections.join("\n\n");
}

function toolError(message: string): { content: Array<{ type: "text"; text: string }>; isError: true } {
  return { content: [{ type: "text", text: message }], isError: true };
}

function toolText(text: string): { content: Array<{ type: "text"; text: string }>; isError: false } {
  return { content: [{ type: "text", text }], isError: false };
}

function runResult(result: PowerShellRunResult): { content: Array<{ type: "text"; text: string }>; isError: boolean } {
  return {
    content: [{ type: "text", text: formatResult(result) }],
    isError: result.spawnError !== undefined || result.timedOut || result.exitCode !== 0,
  };
}

const TOOL_DESCRIPTION = [
  "在这台 Windows 电脑上执行 PowerShell 并返回 stdout、stderr 和退出码。",
  "环境：Windows，pwsh 非交互模式（-NonInteractive，stdin 已关闭，不加载用户配置），每次调用都是一个新进程。",
  "工作目录：" + config.defaultCwd + (config.lockCwd ? "（cwd 参数只能指向它或它的子目录）" : "") + "。",
  "不要运行常驻、等待输入或需要 [Y/N] 确认的命令（例如 ping -t、交互式脚本）：超过 timeout_ms（默认 " +
    config.defaultTimeoutMs +
    " 毫秒）会杀掉整个进程树并返回超时，被杀掉的也包括它启动的后台进程。",
  "预计会跑很久的命令（构建、全量测试、下载、启动服务或 watcher）不要用默认超时碰运气：",
  "要么显式传更大的 timeout_ms（最大 " +
    config.maxTimeoutMs +
    " 毫秒），要么用 start_process 放到后台（立刻返回 task_id），再用 read_process_output 读输出、stop_process 结束。",
  "输出会截断：每路最多保留 " +
    config.maxOutputBytes +
    " 字节（保留头部和尾部，中间丢弃并标注丢了多少）。请主动缩小输出，例如 Select-Object -First 20、Out-String -Width 200，避免 Get-ChildItem -Recurse 这类大输出。",
  "单条命令最长 " + MAX_COMMAND_CHARS + " 字符（Windows 命令行长度上限）；更长的脚本请分步执行，或写成文件再运行。",
  "会话 id：每个对话开始时先调用 get_id，之后每次调用都带上它返回的 id。",
  "破坏性命令（删除、格式化、关机或重启、结束进程或服务、git reset --hard 等）不会直接执行：",
  "服务在命令行窗口运行时，命令会显示在窗口里，等待用户输入 yes；用户批准后这次调用才会执行并返回结果。",
  "如果服务没有可用的命令行窗口，工具会返回 status: confirmation_required 和一个确认链接；此时把链接交给用户，批准后带上 confirmation_id 再调用本工具。",
  "返回 status: confirmation_denied 表示用户没有批准，命令没有执行。不要重试，也不要改写命令来绕过确认。",
].join("\n");

const INSTRUCTIONS = [
  "这个 MCP 服务把一台 Windows 电脑的 PowerShell 暴露出来。",
  "环境是 pwsh 非交互模式，工作目录是 " + config.defaultCwd + "。",
  "每个对话开始时先调用 get_id 拿到会话 id，之后每次调用其他工具都把这个 id 放进 id 参数，这样调用才能归属到具体对话。",
  "读写文件优先用 read_file、grep、glob、list_directory、write_file 和 apply_patch，不要为了同样的事拼 PowerShell 命令；看仓库状态用 git_inspect，看环境用 get_workspace_info，看图片用 read_image。",
  "优先执行只读、输出精简的命令；不要用 run_powershell 运行常驻或交互式命令。",
  "预计超过 timeout_ms 的命令（构建、全量测试、下载、启动服务或 watcher）用 start_process 放到后台，再用 read_process_output 读输出、stop_process 结束；或者给 run_powershell 显式传更大的 timeout_ms。",
  "涉及删除、格式化、关机、结束进程等破坏性操作时，工具会等用户在命令行输入 yes，或在确认页批准；用户拒绝时不要重试或绕过。",
].join("\n");

/** A fresh server instance per session (or per request in stateless mode). */
export function createMcpServer(): McpServer {
  const server = new McpServer(
    { name: "tailscale-powershell-mcp", version: "1.0.0" },
    { instructions: INSTRUCTIONS },
  );

  const root = config.defaultCwd;

  server.registerTool(
    "get_id",
    {
      title: "Get conversation id",
      description:
        "Returns the id that identifies this conversation. Call it once at the very start of the conversation, before any other tool, and then pass the returned id in the id argument of every other tool call in this conversation. Calls that carry the same id belong to the same conversation. Do not invent an id and do not call this tool again; if an id was already obtained, pass it in id and the same id is returned unchanged.",
      inputSchema: {
        id: z
          .string()
          .max(128)
          .optional()
          .describe("An id you already have. Pass it to get the same id back instead of a new one."),
      },
      annotations: {
        title: "Get conversation id",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ id }) => {
      const existing = normalizeConversationId(id);
      if (existing.state === "ok" && existing.id !== undefined) {
        return ok({ id: existing.id, reused: true, workspace: root, usage: ID_USAGE });
      }
      const issued = newConversationId();
      log("info", "conversation id issued id=" + issued);
      return ok({ id: issued, reused: false, workspace: root, usage: ID_USAGE });
    },
  );

  server.registerTool(
    "run_powershell",
    {
      title: "Run PowerShell",
      description: TOOL_DESCRIPTION,
      inputSchema: {
        command: z
          .string()
          .min(1)
          .max(MAX_COMMAND_CHARS)
          .optional()
          .describe(
            "要执行的 PowerShell 脚本文本，最长 " +
              MAX_COMMAND_CHARS +
              " 字符。带 confirmation_id 时可以省略，省略时执行已批准的那条命令。",
          ),
        confirmation_id: z
          .string()
          .optional()
          .describe("仅在没有命令行窗口、用户已在确认页批准时使用。带它调用时执行确认页上显示的那条命令，且只能执行一次。"),
        timeout_ms: z
          .number()
          .int()
          .min(1_000)
          .max(config.maxTimeoutMs)
          .optional()
          .describe("超时后杀掉整个进程树。默认 " + config.defaultTimeoutMs + "，最大 " + config.maxTimeoutMs + "。"),
        cwd: z
          .string()
          .optional()
          .describe(
            "工作目录的绝对路径。默认 " + config.defaultCwd + (config.lockCwd ? "，且只能指向它或它的子目录" : "") + "。",
          ),
        id: ID_SCHEMA,
      },
      annotations: {
        title: "Run PowerShell",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async ({ command, confirmation_id, timeout_ms, cwd, id }, extra) => {
      try {
        const conversationId = normalizeConversationId(id).id;

        if (confirmation_id !== undefined) {
          const record = getPending(confirmation_id);
          if (record === undefined || record.approvedAt === undefined) {
            return toolError("confirmation_id 无效：不存在、已过期、尚未获得用户确认，或已经执行过。");
          }
          if (command !== undefined && command !== record.command) {
            return toolError("confirmation_id 对应的是另一条命令。请省略 command，或原样传入确认页上显示的命令。");
          }
          const approved = consumeApproved(confirmation_id);
          if (approved === undefined) {
            return toolError("confirmation_id 无效：不存在、已过期、尚未获得用户确认，或已经执行过。");
          }
          return runResult(
            await runPowerShell({ command: approved.command, timeoutMs: approved.timeoutMs, cwd: approved.cwd }),
          );
        }

        if (command === undefined) {
          return toolError("必须提供 command；只有对已批准的命令才改用 confirmation_id。");
        }

        const workingDirectory = await resolveWorkingDirectory(cwd);
        const timeoutMs = Math.min(timeout_ms ?? config.defaultTimeoutMs, config.maxTimeoutMs);

        const match = findDestructiveMatch(command);
        if (match !== undefined) {
          if (config.confirmChannel !== "web") {
            const reqSignal = getRequestSignal();
            const signals = [extra.signal, reqSignal].filter((s): s is AbortSignal => s !== undefined);
            const signal = signals.length === 0 ? undefined : signals.length === 1 ? signals[0] : AbortSignal.any(signals);
            const decision = await askConsoleConfirmation({ command, cwd: workingDirectory, match, signal });
            if (decision === "approved") {
              recordConsoleApproval({ command, cwd: workingDirectory, conversationId });
              return runResult(await runPowerShell({ command, timeoutMs, cwd: workingDirectory }));
            }
            if (decision === "denied" || decision === "timed_out" || decision === "aborted") {
              const reason =
                decision === "timed_out"
                  ? "等待超时自动拒绝。"
                  : decision === "aborted"
                    ? "客户端已断开连接，审批已取消。"
                    : "用户在命令行没有批准（输入不是 yes）。";
              return toolText(
                [
                  "status: confirmation_denied",
                  "命令没有执行：" + reason,
                  "不要重试，也不要改写命令来绕过确认。",
                ].join("\n"),
              );
            }
          }

          const pending = createPending({ command, cwd: workingDirectory, timeoutMs, conversationId });
          return toolText(
            [
              "status: confirmation_required",
              "命令没有执行。",
              "命中破坏性规则：" + match,
              "确认链接：" + confirmationUrl(pending.id),
              "确认编号：" + pending.id,
              "有效期：" + Math.round(config.confirmTtlMs / 60_000) + " 分钟",
              "",
              "请把确认链接交给用户。用户打开后会看到完整命令，输入访问口令即批准。",
              "批准后带上 confirmation_id 再次调用本工具（不要再修改命令内容）。",
            ].join("\n"),
          );
        }

        return runResult(await runPowerShell({ command, timeoutMs, cwd: workingDirectory }));
      } catch (error) {
        return toolError("Failed to run PowerShell: " + (error as Error).message);
      }
    },
  );

  server.registerTool(
    "read_file",
    {
      title: "Read file",
      description:
        "Read a text file from the workspace as plain lines. path is relative to the workspace root (" +
        root +
        "); absolute paths inside the root also work. offset is the 1-based first line (default 1) and limit the number of lines (default " +
        READ_FILE_DEFAULT_LIMIT +
        ", maximum " +
        READ_FILE_MAX_LIMIT +
        "). When truncated is true, call again with next_offset to continue. Binary files are rejected. The text comes back without line numbers, exactly as stored, so it can be used to build an apply_patch." +
        ID_HINT,
      inputSchema: {
        path: z.string().min(1).max(4096).describe("File path, relative to the workspace root or absolute inside it."),
        offset: z.number().int().min(1).optional().describe("1-based number of the first line to return. Default 1."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(READ_FILE_MAX_LIMIT)
          .optional()
          .describe(
            "Maximum number of lines to return. Default " + READ_FILE_DEFAULT_LIMIT + ", maximum " + READ_FILE_MAX_LIMIT + ".",
          ),
        id: ID_SCHEMA,
      },
      annotations: {
        title: "Read file",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args) => readFileTool(args),
  );

  server.registerTool(
    "grep",
    {
      title: "Search file contents",
      description:
        "Search file contents with ripgrep. pattern is a regular expression unless regex is false (then it is a literal string). Results are grouped by file with 1-based line numbers and the matching line text. path limits the search to a directory or a single file (default: workspace root). include and exclude are glob filters such as '*.ts' or '**/*.test.ts'. Hidden files and .gitignore'd files are skipped unless include_hidden or include_ignored is true. context adds that many lines around each match. max_results (default 100, maximum 1000) and offset page through the matches; when truncated is true, call again with next_offset." +
        ID_HINT,
      inputSchema: {
        pattern: z.string().min(1).max(2000).describe("Text or regular expression to search for."),
        path: z
          .string()
          .min(1)
          .max(4096)
          .optional()
          .describe("Directory or file to search, relative to the workspace root. Default: the root."),
        include: z.string().min(1).max(500).optional().describe("Glob a file must match to be searched, e.g. '*.ts'."),
        exclude: z.string().min(1).max(500).optional().describe("Glob that removes files from the search."),
        regex: z.boolean().optional().describe("true (default) treats pattern as a regular expression, false as a literal string."),
        case_sensitive: z.boolean().optional().describe("true matches case exactly. Default false."),
        context: z.number().int().min(0).max(10).optional().describe("Lines of context around each match. Default 0."),
        max_results: z.number().int().min(1).max(1000).optional().describe("Matches to return per call. Default 100."),
        offset: z.number().int().min(0).max(10000).optional().describe("Matches to skip, for paging. Default 0."),
        include_hidden: z.boolean().optional().describe("Also search dot-prefixed files and folders. .git stays excluded."),
        include_ignored: z.boolean().optional().describe("Also search files that .gitignore excludes."),
        id: ID_SCHEMA,
      },
      annotations: {
        title: "Search file contents",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args) => grepTool(args),
  );

  server.registerTool(
    "glob",
    {
      title: "Find files by pattern",
      description:
        "List files whose path matches a glob pattern, using ripgrep --files. Patterns such as '**/*.ts' or 'src/**/*.test.ts' are matched against paths relative to path (default: workspace root). Returns workspace-relative file paths in sorted order. Directories are not listed; use list_directory for them. Hidden and .gitignore'd files are skipped unless include_hidden or include_ignored is true. max_results (default 200, maximum 2000) and offset page through the list." +
        ID_HINT,
      inputSchema: {
        pattern: z.string().min(1).max(500).describe("Glob pattern, e.g. '**/*.ts' or 'src/**/*.test.ts'."),
        path: z
          .string()
          .min(1)
          .max(4096)
          .optional()
          .describe("Directory to search in, relative to the workspace root. Default: the root."),
        include_hidden: z.boolean().optional().describe("Also list dot-prefixed files and folders. .git stays excluded."),
        include_ignored: z.boolean().optional().describe("Also list files that .gitignore excludes."),
        max_results: z.number().int().min(1).max(2000).optional().describe("Paths to return per call. Default 200."),
        offset: z.number().int().min(0).max(10000).optional().describe("Paths to skip, for paging. Default 0."),
        id: ID_SCHEMA,
      },
      annotations: {
        title: "Find files by pattern",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args) => globTool(args),
  );

  server.registerTool(
    "list_directory",
    {
      title: "List directory",
      description:
        "List the entries of a directory in the workspace. depth is how many levels to recurse (default 1 = direct children only, maximum 10). Every entry has a workspace-relative path, a type (file, directory, symlink or other), size for files and link_target for links. .git, node_modules, .venv, __pycache__, .mypy_cache and .pytest_cache are listed but not entered, and links are never followed. Dot-prefixed names are skipped unless include_hidden is true. max_entries (default 500, maximum 5000) and offset page through the flattened list." +
        ID_HINT,
      inputSchema: {
        path: z
          .string()
          .min(1)
          .max(4096)
          .optional()
          .describe("Directory to list, relative to the workspace root. Default: the root."),
        depth: z.number().int().min(1).max(10).optional().describe("Levels to recurse. Default 1."),
        include_hidden: z.boolean().optional().describe("Also list dot-prefixed names. Default false."),
        max_entries: z.number().int().min(1).max(5000).optional().describe("Entries to return per call. Default 500."),
        offset: z.number().int().min(0).max(100000).optional().describe("Entries to skip, for paging. Default 0."),
        id: ID_SCHEMA,
      },
      annotations: {
        title: "List directory",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args) => listTool(args),
  );

  server.registerTool(
    "apply_patch",
    {
      title: "Apply patch",
      description:
        "Apply a patch to files in the workspace. The patch starts with '*** Begin Patch' and ends with '*** End Patch' and contains sections: '*** Update File: <path>' (optionally followed by '*** Move to: <path>'), '*** Add File: <path>' (every line starts with '+') and '*** Delete File: <path>'. An update section holds one or more '@@' hunks; each hunk line starts with ' ' (context), '-' (removed) or '+' (added), and a hunk may end with '*** End of File'. Every hunk must match exactly one place in the file, otherwise the patch is rejected and nothing changes. The whole patch is validated before any file is written, and all files are restored if a step fails. Use dry_run: true to see what would change without touching anything. Deleting or moving a file waits for the user to type yes in the server console; when that is not possible the call returns status confirmation_required with a link, and the same patch must be sent again with confirmation_id after the user approves." +
        ID_HINT,
      inputSchema: {
        patch: z.string().min(1).max(200000).describe("The patch text, including the Begin and End markers."),
        dry_run: z.boolean().optional().describe("Validate and report the changes without writing anything. Default false."),
        confirmation_id: z
          .string()
          .optional()
          .describe("Only after a delete or move returned confirmation_required and the user approved the link."),
        id: ID_SCHEMA,
      },
      annotations: {
        title: "Apply patch",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (args, extra) => applyPatchTool(args, extra.signal),
  );

  server.registerTool(
    "write_file",
    {
      title: "Write file",
      description:
        "Create a new text file or overwrite an existing one in the workspace. The file is written as UTF-8, or in the encoding it already has (UTF-8 BOM, UTF-16). An existing file is never replaced unless overwrite: true; without it the call fails with file_exists and nothing changes. Missing parent directories are created unless create_dirs: false. eol sets the line endings: lf, crlf or keep (default, the text is written as given). For a small edit to an existing file use apply_patch instead." +
        ID_HINT,
      inputSchema: {
        path: z.string().min(1).max(4096).describe("File path, relative to the workspace root or absolute inside it."),
        content: z.string().max(1_000_000).describe("The whole file content."),
        overwrite: z.boolean().optional().describe("Replace the file when it already exists. Default false."),
        create_dirs: z.boolean().optional().describe("Create missing parent directories. Default true."),
        eol: z.enum(["keep", "lf", "crlf"]).optional().describe("Line endings to write. Default keep."),
        id: ID_SCHEMA,
      },
      annotations: {
        title: "Write file",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args) => writeFileTool(args),
  );

  server.registerTool(
    "git_inspect",
    {
      title: "Git inspect",
      description:
        "Run a read-only git command in a workspace directory: action status (short status with the branch), diff (the working tree, or the index with staged: true) or log (one line per commit, max_commits default 10, maximum 50). path is the directory to run in (default: the workspace root) and has to be inside a repository that is itself inside the workspace. target limits the command to one path or pathspec, relative to path and without '..'. Nothing is written: no index refresh, no external diff or textconv driver, no pager. Output is cut at the per-stream limit and truncated tells you when." +
        ID_HINT,
      inputSchema: {
        path: z
          .string()
          .min(1)
          .max(4096)
          .optional()
          .describe("Directory to run git in, relative to the workspace root. Default: the root."),
        action: z.enum(["status", "diff", "log"]).optional().describe("What to show. Default status."),
        staged: z.boolean().optional().describe("For diff: show the staged changes instead of the working tree. Default false."),
        target: z.string().min(1).max(1024).optional().describe("Limit the command to this path or pathspec, relative to path."),
        max_commits: z.number().int().min(1).max(50).optional().describe("For log: how many commits to show. Default 10, maximum 50."),
        id: ID_SCHEMA,
      },
      annotations: {
        title: "Git inspect",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args) => gitInspectTool(args),
  );

  server.registerTool(
    "start_process",
    {
      title: "Start background process",
      description:
        "Start a PowerShell command in the background and return a task_id immediately, without waiting for it to finish. Use it for anything that can outlast the run_powershell timeout: servers, watchers, builds, full test runs, downloads. Do not start such a command with run_powershell and hope it finishes in time: a timeout kills the whole process tree, including whatever the command started. For a command that finishes quickly keep using run_powershell. stdin is closed, so a command that waits for input fails instead of hanging. A command that matches a destructive rule is refused: run it through run_powershell so the user can confirm it. At most 8 processes run at once, and each one is killed after ttl_minutes (default 30, maximum 120). Read the output with read_process_output (pass the previous next_offset to get only what is new) and end it with stop_process." +
        ID_HINT,
      inputSchema: {
        command: z
          .string()
          .min(1)
          .max(MAX_COMMAND_CHARS)
          .describe("PowerShell script to run in the background, at most " + MAX_COMMAND_CHARS + " characters."),
        cwd: z.string().optional().describe("Absolute working directory inside " + root + ". Default " + root + "."),
        ttl_minutes: z
          .number()
          .int()
          .min(1)
          .max(120)
          .optional()
          .describe("Kill the process tree after this many minutes. Default 30, maximum 120."),
        id: ID_SCHEMA,
      },
      annotations: {
        title: "Start background process",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (args) => startProcessTool(args),
  );

  server.registerTool(
    "read_process_output",
    {
      title: "Read background process output",
      description:
        "Read the output of a task started with start_process. The output of a task is one stream with character offsets: pass the next_offset of the previous call as offset to get only what is new, or leave offset out to get everything still kept (the last 256 KiB). One call returns at most " +
        config.maxOutputBytes +
        " characters; when truncated is true, call again with next_offset. running is false once the process has exited and exit_code then holds its code." +
        ID_HINT,
      inputSchema: {
        task_id: z.string().min(1).max(64).describe("Task id returned by start_process."),
        offset: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe("Character offset to read from. Default: the oldest output still kept."),
        id: ID_SCHEMA,
      },
      annotations: {
        title: "Read background process output",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args) => readProcessOutputTool(args),
  );

  server.registerTool(
    "stop_process",
    {
      title: "Stop background process",
      description:
        "Kill the process tree of a task started with start_process. The task stays readable with read_process_output afterwards. The kill is asynchronous, so a read right after this call can still report running: true." +
        ID_HINT,
      inputSchema: {
        task_id: z.string().min(1).max(64).describe("Task id returned by start_process."),
        id: ID_SCHEMA,
      },
      annotations: {
        title: "Stop background process",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args) => stopProcessTool(args),
  );

  server.registerTool(
    "get_workspace_info",
    {
      title: "Get workspace info",
      description:
        "Get a snapshot of the workspace: its root, the top-level directories with whether each one is a git repository and which branch it is on, the versions of node, pwsh, git, python and rg that are installed, and the background tasks started with start_process. No file content is read and nothing is written." +
        ID_HINT,
      inputSchema: { id: ID_SCHEMA },
      annotations: {
        title: "Get workspace info",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => getWorkspaceInfoTool(),
  );

  server.registerTool(
    "subagent_create",
    {
      title: "Create asynchronous subagent task",
      description:
        "Spawn an asynchronous subagent worker (defaults to claude_code backend) inside a workspace directory. Supports overriding model and reasoning effort. Returns a task_id immediately; poll with subagent_check." +
        ID_HINT,
      inputSchema: {
        objective: z
          .string()
          .min(1)
          .max(50_000)
          .describe("Clear task objective and acceptance criteria."),
        cwd: z
          .string()
          .min(1)
          .max(4096)
          .describe("Working directory inside the workspace root."),
        backend: z
          .enum(["claude_code"])
          .optional()
          .describe("Subagent CLI backend. Defaults to claude_code."),
        mode: z
          .enum(["read_only", "implement"])
          .optional()
          .describe(
            "read_only (default) restricts to Read/Glob/Grep; implement allows editing files and running Bash.",
          ),
        model: z
          .string()
          .min(1)
          .max(128)
          .optional()
          .describe(
            "Model ID the subagent runs with. Required: omitting it fails with the list of models configured for Claude Code on this host. Letters, digits and . _ - [ ] / : only.",
          ),
        effort: z
          .enum(["low", "medium", "high", "xhigh", "max"])
          .optional()
          .describe("Reasoning effort level passed to the subagent (--effort). Defaults to high."),
        target_files: z
          .array(z.string().min(1).max(1024))
          .max(50)
          .optional()
          .describe("Optional relative paths to focus on."),
        verify_command: z
          .string()
          .min(1)
          .max(1024)
          .optional()
          .describe("Verification command the worker must pass before finishing (implement mode)."),
        timeout_minutes: z
          .number()
          .int()
          .min(1)
          .max(45)
          .optional()
          .describe("Kill worker after this many minutes. Default 15, max 45."),
        id: ID_SCHEMA,
      },
      annotations: {
        title: "Create asynchronous subagent task",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (args) => subagentCreateTool(args),
  );

  server.registerTool(
    "subagent_check",
    {
      title: "Check subagent task status",
      description:
        "Check status and retrieve output of an asynchronous subagent task started with subagent_create. Omit task_id to list recent tasks. Pass wait_seconds to wait for a running task to reach a terminal state instead of returning immediately." +
        ID_HINT,
      inputSchema: {
        task_id: z.string().min(1).max(64).optional().describe("Task id returned by subagent_create. Omit to list recent tasks."),
        limit: z.number().int().min(1).max(50).optional().describe("Max tasks to return when listing (default 15)."),
        wait_seconds: z
          .number()
          .int()
          .min(0)
          .max(25)
          .optional()
          .describe(
            "Long poll: wait up to this many seconds for the task to finish, checking every 500 ms, and return as soon as it reaches a terminal state. Default 0 (return immediately). Capped at 25 to stay inside one tool call.",
          ),
        id: ID_SCHEMA,
      },
      annotations: {
        title: "Check subagent task status",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args, extra) => subagentCheckTool(args, extra.signal),
  );

  server.registerTool(
    "subagent_cancel",
    {
      title: "Cancel subagent task",
      description:
        "Terminate a running asynchronous subagent task tree by task_id." + ID_HINT,
      inputSchema: {
        task_id: z.string().min(1).max(64).describe("Task id returned by subagent_create."),
        id: ID_SCHEMA,
      },
      annotations: {
        title: "Cancel subagent task",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args) => subagentCancelTool(args),
  );

  server.registerTool(
    "read_image",
    {
      title: "Read image",
      description:
        "Read an image file from the workspace (.png, .jpg, .jpeg, .webp, .bmp, .gif, up to 20 MB) and return it as an image content block. The picture is scaled down so that neither side exceeds max_dimension (default " +
        READ_IMAGE_DEFAULT_MAX_DIMENSION +
        ", " +
        READ_IMAGE_MIN_MAX_DIMENSION +
        " to " +
        READ_IMAGE_MAX_MAX_DIMENSION +
        "; a smaller image is never scaled up) and encoded as JPEG with quality (default " +
        READ_IMAGE_DEFAULT_QUALITY +
        ", " +
        READ_IMAGE_MIN_QUALITY +
        " to " +
        READ_IMAGE_MAX_QUALITY +
        "), so a large screenshot or photo comes back small enough to look at. The text block of the result carries the metadata: path, original_size, returned_size, mime_type and payload_bytes. What comes back is a re-encoded JPEG, not the original bytes." +
        ID_HINT,
      inputSchema: {
        path: z.string().min(1).max(4096).describe("Image file path, relative to the workspace root or absolute inside it."),
        max_dimension: z
          .number()
          .int()
          .min(READ_IMAGE_MIN_MAX_DIMENSION)
          .max(READ_IMAGE_MAX_MAX_DIMENSION)
          .optional()
          .describe("Longest side of the returned image in pixels. Default " + READ_IMAGE_DEFAULT_MAX_DIMENSION + "."),
        quality: z
          .number()
          .int()
          .min(READ_IMAGE_MIN_QUALITY)
          .max(READ_IMAGE_MAX_QUALITY)
          .optional()
          .describe("JPEG quality. Default " + READ_IMAGE_DEFAULT_QUALITY + "."),
        id: ID_SCHEMA,
      },
      annotations: {
        title: "Read image",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args) => readImageTool(args),
  );

  return server;
}


