# deskrelay

一个本地 MCP 服务：把本机 PowerShell（pwsh）作为一个 MCP 工具暴露出去，通过 Tailscale Funnel 对外提供 HTTPS 访问。
鉴权有两层：OAuth 2.1（给 Gemini 这类只填 Client ID / Client secret 的客户端）和静态 Bearer Token（给能自定义请求头的客户端）。

## 先读这段：实际风险

这个服务把**一台 Windows 机器的 shell** 放到了公网上。下面是它真实的安全边界，不是免责声明：

- **拿到访问令牌等于拿到这台机器的 shell。** `run_powershell` 能执行任意 PowerShell 命令，也能读写工作区之外的任何路径。唯一的门是 `.env` 里的 `MCP_AUTH_TOKEN`（OAuth 授权页也用它当口令）。用 `npm run gen-token` 生成，不要复用其他服务的密钥，泄露后立刻轮换。
- **它不是沙箱。** 工作区锁定只约束工具的 `cwd` / `path` 参数；`config/destructive-patterns.txt` 是正则护栏，只能拦住写得直白的破坏性命令，拼接或编码过的命令可以绕过。真正兜底的是鉴权和人工确认。
- **subagent 的 `implement` 模式绕过破坏性命令确认**，而且每次委派都消耗 Claude 额度。`read_only` 模式没有这个问题。
- **Funnel 是公网可达的**：请求经 Tailscale 的中继服务器转发，TLS 在本机终止。如果只有你自己的设备需要访问，把 Funnel 换成 `tailscale serve`（仅 tailnet 内可达）会安全得多，见下文“配置 Tailscale Funnel”。
- **只支持 Windows**：pwsh、`taskkill`、System.Drawing 图片处理、WinRT 桌面通知都是 Windows 专有路径，Linux / macOS 上没有验证过。
- **个人项目**：MIT 许可、无担保、不承诺支持，也没有 CI。安全问题请不要在公开 issue 里贴可直接利用的细节，见“许可与安全上报”。

## 现状

下表是这套部署的形态；带 `<>` 的是需要按自己环境填的占位符。

| 项目 | 值 |
| --- | --- |
| MCP 端点 | `https://<machine>.<tailnet>.ts.net:10000/mcp` |
| 本机监听 | `127.0.0.1:8080`（仅回环，只能被 Funnel 访问） |
| Funnel | 公网 10000 → `127.0.0.1:8080` |
| 工作区根 | `<工作区根>`（`MCP_DEFAULT_CWD`；`MCP_LOCK_CWD=1` 时 `cwd` 只能指向它或它的子目录） |
| 工具 | 17 个：`get_id`、`run_powershell`、`read_file`、`grep`、`glob`、`list_directory`、`apply_patch`、`write_file`、`git_inspect`、`start_process`、`read_process_output`、`stop_process`、`get_workspace_info`、`subagent_create`、`subagent_check`、`subagent_cancel`、`read_image` |
| 传输 | MCP Streamable HTTP，**无状态**（`.env` 里 `MCP_STATELESS=1`；每个请求独立处理，不发 `mcp-session-id`） |
| 鉴权 | OAuth 2.1 授权码 + PKCE（S256，带刷新令牌、撤销端点、动态客户端注册）+ 静态 Bearer Token |
| 后台委派 | Claude Code CLI（`claude_code`），detached worker，状态落盘到 `logs/subagent-tasks/` |
| 自检 | `node scripts/harness-test.mjs`：162 项全通过（临时实例 + 夹具目录，不动真实项目，不启动真实委派） |

## 环境要求

- **Node.js 20.12+**（`.env` 的自动加载用的是 `process.loadEnvFile`；本项目在 Node 26 上验证）
- **PowerShell 7**（`pwsh`；执行器用它起非交互进程）
- **Tailscale**（只有要通过 Funnel 对外暴露时才需要）
- **ripgrep**（`grep` / `glob` 用，可用 `MCP_RG_PATH` 指定路径）
- **Claude Code CLI**（只有 subagent 工具需要）。Windows 上必须把 `MCP_CLAUDE_BIN` 指向原生可执行文件 `claude.exe`，不能用 npm 的 `claude.cmd` 转发脚本：它会把整条命令行交给 cmd.exe，路径里的空格会被拆开、`&` 这类元字符会被执行，而本服务启动 CLI 时不带 shell。

## 快速开始

```powershell
git clone https://github.com/imx123/deskrelay.git
cd deskrelay
npm install
npm run gen-token -- --write     # 生成 256-bit token 并写入 .env
npm start                        # 构建并启动，监听 127.0.0.1:8080
.\scripts\setup-funnel.ps1      # Funnel：公网 10000 -> 127.0.0.1:8080（详见下一节）
```

要使用破坏性命令的窗口确认，请改用 `.\scripts\start-console.ps1` 启动（见"运维"）。

## 配置 Tailscale Funnel

Funnel 把本机的 `127.0.0.1:8080` 以 `https://<机器名>.<tailnet>.ts.net:<公网端口>` 的形式暴露到公网：Tailscale 签发证书并在本机终止 TLS，再把请求转发到回环端口。

**前置条件**（缺一条 Funnel 就起不来）：

- Tailscale 客户端 v1.38.3 或更新，并且已登录（`tailscale status` 正常）。
- tailnet 已开启 MagicDNS 和 HTTPS 证书。
- tailnet 策略文件里有 `funnel` 节点属性。用 CLI 首次启用 Funnel 时 Tailscale 会自动加上；也可以在管理后台的 Access controls 里手动加：

  ```json
  {
    "nodeAttrs": [
      { "target": ["autogroup:member"], "attr": ["funnel"] }
    ]
  }
  ```

- Windows 上要用**管理员**控制台运行 `tailscale` 命令。

**限制**：

- 公网端口只能是 **443、8443、10000** 之一（本项目默认用 10000）；本机目标端口不受限。
- 同一个端口不能同时是 Serve（仅 tailnet）和 Funnel（公网），最后执行的那条命令决定它是私有还是公开。
- 公网 DNS 记录最长要 10 分钟才生效；Funnel 流量经过 Tailscale 中继，有不可配置的带宽限制。

**用仓库自带脚本**（只动 `-HttpsPort` 这一条映射；端口已被别的映射占用时直接拒绝执行）：

```powershell
.\scripts\setup-funnel.ps1                      # 公网 10000 -> 127.0.0.1:8080
.\scripts\setup-funnel.ps1 -Port 9000           # 公网 10000 -> 127.0.0.1:9000
.\scripts\setup-funnel.ps1 -HttpsPort 443       # 443 已被占用时会拒绝执行
.\scripts\setup-funnel.ps1 -Status              # 查看当前 Funnel 状态
.\scripts\setup-funnel.ps1 -Off                 # 只关掉这一条 Funnel
```

等价的原生命令：

```powershell
tailscale funnel --https=10000 --bg --yes 127.0.0.1:8080
tailscale funnel status
tailscale funnel --https=10000 off
```

**不要用 `tailscale funnel reset`**：它会清掉这台机器上所有 Serve / Funnel 映射，包括本服务之外的。要停本服务只用 `-Off`。

**配完还要做两件事**：

1. 把 `.env` 里的 `MCP_PUBLIC_URL` 填成 Funnel 的完整地址（带端口，例如 `https://<机器名>.<tailnet>.ts.net:10000`）。它用作 OAuth issuer 和破坏性命令确认链接的域名；不填时从请求头推导，填错会让授权页和确认链接指向错误地址。
2. 从**公网**验证一次：手机关掉 Wi-Fi 和 Tailscale，用移动网络访问 `https://<机器名>.<tailnet>.ts.net:10000/healthz`，应返回 `{"status":"ok","confirm_channel":"console"|"web"}`。在 tailnet 内能访问只能说明 Serve 那条路通，不能证明 Funnel 生效。

**只在 tailnet 内用**（更安全）：把 Funnel 换成 Serve，地址和证书一样，但公网访问不到。

```powershell
tailscale serve --bg --https=10000 http://127.0.0.1:8080
tailscale serve --https=10000 off
```

查看 token（不要贴到聊天或提交到仓库）：

```powershell
Get-Content .env
```

自检（本地或公网地址都可以）：

```powershell
node scripts/smoke-test.mjs
$env:SMOKE_BASE_URL='https://<machine>.<tailnet>.ts.net:10000'; node scripts/smoke-test.mjs
node scripts/oauth-test.mjs
node scripts/console-confirm-test.mjs      # 破坏性命令的两条确认通道
node scripts/harness-test.mjs              # 文件、Git、后台进程、工作区、图片与 subagent 工具的协议层自检（临时实例 + 夹具目录，不动真实项目，不启动真实委派）
```

## 在 Gemini 里接入

1. Gemini → 设置 → 已连接的应用 → 连接 MCP 服务器。
2. **MCP Server URL** 填 `https://<machine>.<tailnet>.ts.net:10000/mcp`。
3. **Client ID** 和 **Client secret** 用下面这条命令得到，粘进对应的框：

   ```powershell
   npm run oauth-client
   ```

   这两个值由 `MCP_AUTH_TOKEN` 经 HMAC-SHA256 推导，不落盘；轮换 token 时它们会一起变。
4. 点 Next，浏览器会打开本服务的授权页。输入访问口令（`.env` 里的 `MCP_AUTH_TOKEN`）并点"授权"。
5. 之后 Gemini 用 access token 调用 `/mcp`。access token 1 小时过期，Gemini 会用 refresh token 自动换新。

注意：

- 令牌（access / refresh）和已注册的客户端会持久化到 `state/oauth-store.json`，**重启服务不会让 Gemini 重新授权**。文件里只存 SHA-256 摘要，不含可用令牌；轮换 `MCP_AUTH_TOKEN` 或删掉这个文件会让所有令牌失效。
- access token 1 小时过期，Gemini 用 refresh token 自动换新（refresh token 默认 90 天，每次刷新顺延）。
- 在 Gemini 里断开这个应用时，它会调用撤销端点，对应的 access token 和 refresh token 一起作废。
- 建议跑在**无状态**模式（`.env` 里 `MCP_STATELESS=1`）：响应里没有 `mcp-session-id`，任何请求都不依赖会话，所以服务重启后 Gemini 不会因为 session id 过期而报 404。如果某个客户端要求有状态，把 `.env` 里这一行改成 `MCP_STATELESS=0` 并重启即可，令牌已持久化、不需要重新授权。
- 回调地址只接受 `https://oauth-redirect[-sandbox|-test].googleusercontent.com/{r,a}/*`，其他地址一律拒绝。

其他客户端如果能自定义请求头，直接用静态 token 即可：

```json
{
  "mcpServers": {
    "powershell": {
      "type": "http",
      "url": "https://<machine>.<tailnet>.ts.net:10000/mcp",
      "headers": { "Authorization": "Bearer <.env 里的 MCP_AUTH_TOKEN>" }
    }
  }
}
```

## 工具：run_powershell

| 参数 | 必填 | 说明 |
| --- | --- | --- |
| `command` | 是 | 要执行的 PowerShell 脚本文本，和在 pwsh 提示符下输入一样。最长 12000 字符（Windows 命令行上限），更长的脚本请分步执行或写成文件再运行 |
| `confirmation_id` | 否 | 用户已在确认页批准的编号。带它调用时执行确认页上那条命令，且只能执行一次 |
| `timeout_ms` | 否 | 超时后杀掉整个进程树，默认 30000，最大 600000 |
| `cwd` | 否 | 工作目录的绝对路径，默认是锁定目录，且只能指向它或它的子目录 |

返回文本包含 `exit_code`、`duration_ms`，以及 `--- stdout ---` / `--- stderr ---` 段。
退出码非 0、超时或启动失败时，结果标记为 `isError: true`，输出内容仍然保留。

## 文件与仓库工具

这些工具都在**工作区根目录**（`MCP_DEFAULT_CWD`，部署时在 `.env` 里填自己的工作区根目录）内工作：相对路径按它解析，绝对路径必须在它之内。
逻辑路径和真实路径都必须留在工作区内，所以 `..`、符号链接和目录联接（junction）都读不到工作区外的文件。
没有新增 npm 依赖（只有 `@modelcontextprotocol/sdk` 和 `zod`）；改完代码后重新构建并重启服务，Gemini 侧断开再连接一次就能看到新工具（令牌已持久化，不需要重新授权）。

返回值统一是紧凑 JSON（`content[0].text`）：

```json
{"success":true,"data":{...},"truncated":false,"next_cursor":null,"next_offset":null}
```

失败时是 `{"success":false,"error":{"code":"...","message":"..."}}` 并标记 `isError: true`；`truncated` 为 true 时用 `next_offset` 续取下一页（`next_cursor` 恒为 `null`）。
常见错误码：`not_found`、`not_a_file`、`not_a_directory`、`binary_file`、`file_too_large`、`offset_out_of_range`、`outside_workspace`、`invalid_argument`、`search_failed`、`rg_unavailable`、`invalid_patch`、`context_not_found`、`ambiguous_context`、`file_exists`、`target_exists`、`unsupported_encoding`、`duplicate_path`、`patch_failed`、`invalid_confirmation`、`not_a_repository`、`git_error`、`git_unavailable`、`timeout`、`destructive_blocked`、`too_many_processes`、`invalid_cwd`、`spawn_failed`、`too_many_tasks`、`unsupported_format`、`decode_failed`、`converter_unavailable`。
subagent 工具另外会用 `model_required` 和 `backend_unavailable`（见"subagent 工具"）。

### 会话 id（get_id + id 参数）

区分对话不再依赖客户端内部 header（那些随时可能变），改成**服务端发 id、模型每次调用带 id**：

1. 每个对话开始时先调用 `get_id`，它返回一个新的 id（形如 `c-4f1c9a0b7d2e6f38`）。
2. 之后每次调用其他工具，都把这个 id 放进 `id` 参数。
3. 已经有 id 时再调用 `get_id` 并把 id 传进去，会原样返回同一个 id（`reused: true`），不会发新的。

除 `get_id` 外的所有工具都接受可选的 `id` 参数（`get_id` 的 `id` 用来取回已有 id）：

- 不带 id 的调用照常执行，日志里记成 `id="(missing)"`。
- id 格式不对（含空格、特殊字符或超长）不会让调用失败：服务端清洗成只含 `A-Za-z0-9_-` 的形式（最长 64 字符），并在日志里加 `id_sanitized=true`。
- 同一个 id 的调用属于同一个对话。某个 id 第一次出现时服务端写一行 `conversation first seen id=…`，`get_id` 发号时写 `conversation id issued id=…`。
- 破坏性命令的审计日志 `logs/destructive.log` 多了 `conversation_id` 字段，命令行确认和网页确认两条路径都会记录。

### read_file

按行读文本文件。`data.content` 是不带行号的原文，可以直接拿去写 `apply_patch`。

| 参数 | 必填 | 说明 |
| --- | --- | --- |
| `path` | 是 | 文件路径 |
| `offset` | 否 | 起始行号（1 起），默认 1 |
| `limit` | 否 | 返回行数，默认 500，最大 5000 |

`data` 里有 `path`、`encoding`（`utf-8`、`utf-8-bom`、`utf-16le`、`utf-16be`、`gbk` 等）、`line_ending`（`lf` / `crlf` / `cr` / `mixed` / `none`）、`total_lines`、`start_line`、`end_line`、`content`。
编码按 BOM → 严格 UTF-8 → 控制台代码页的顺序判定；二进制文件报 `binary_file`；单文件上限 32 MiB，单次返回上限 200000 字符（超出时 `data.content_truncated` 为 true）。

### read_image

读工作区里的图片，以 MCP 标准 `image` content block 返回（JPEG Base64），外加一段 `text` JSON 元数据。

| 参数 | 必填 | 说明 |
| --- | --- | --- |
| `path` | 是 | 图片路径 |
| `max_dimension` | 否 | 返回图片最长边的像素上限，默认 1568，范围 256–4096；比它小的图不会放大 |
| `quality` | 否 | JPEG 质量，默认 82，范围 30–95 |

支持 `.png`、`.jpg`、`.jpeg`、`.webp`、`.bmp`、`.gif`，源文件上限 20 MB。
`data` 里有 `path`、`original_size`（`{width, height}`）、`returned_size`（`{width, height}`）、`mime_type`（`image/jpeg`）、`payload_bytes`（Base64 字符串长度），另外还有 `original_bytes`、`jpeg_bytes`、`source_format`、`max_dimension`、`quality`、`resized`。
结果有两块：`content[0]` 是上面这段 JSON 的 `text` 块，`content[1]` 是 `{ type: "image", data, mimeType }`。
缩放和编码用 Windows 自带的 `powershell.exe` + `System.Drawing` 在内存里完成（`HighQualityBicubic`），不落临时文件、不新增 npm 依赖；文件路径和两个数字通过环境变量传给子进程，不进命令文本。
错误码：`not_a_file`、`not_found`、`unsupported_format`、`file_too_large`、`outside_workspace`、`decode_failed`（图片损坏，或本机编解码器不认识这种格式）、`converter_unavailable`、`timeout`（60 秒）、`invalid_argument`。

### grep

用 ripgrep 搜文件内容，结果按文件分组。

| 参数 | 必填 | 说明 |
| --- | --- | --- |
| `pattern` | 是 | 搜索内容 |
| `path` | 否 | 目录或单个文件，默认工作区根 |
| `include` / `exclude` | 否 | glob 过滤，例如 `*.ts`、`**/*.test.ts` |
| `regex` | 否 | 默认 `true`（正则）；`false` 时按字面量搜 |
| `case_sensitive` | 否 | 默认 `false` |
| `context` | 否 | 每条匹配前后附带的行数，0–10，默认 0 |
| `max_results` / `offset` | 否 | 每页条数（默认 100，最大 1000）与跳过条数（最大 10000） |
| `include_hidden` | 否 | `true` 时也搜点前缀文件（`.git` 仍然排除） |
| `include_ignored` | 否 | `true` 时也搜 `.gitignore` 和依赖目录里的文件 |

`data.files[].matches[]` 每项有 `line`（1 起）和 `text`；上下文行带 `context: true`，单行超过 2000 字符会截断并标记 `text_truncated`。
`data.stopped` 说明为什么停：`end`（搜完）、`max_results`（还有更多，见 `next_offset`）、`output_limit`、`timeout`（60 秒）。
没有匹配是成功结果（`match_count: 0`）；正则写错才是 `search_failed`。

### glob

用 `ripgrep --files` 列文件，返回工作区相对路径，按字典序排序，所以分页稳定。只列文件，目录请用 `list_directory`。

| 参数 | 必填 | 说明 |
| --- | --- | --- |
| `pattern` | 是 | glob，例如 `**/*.ts`、`src/**/*.test.ts` |
| `path` | 否 | 搜索目录，默认工作区根 |
| `include_hidden` / `include_ignored` | 否 | 同 `grep` |
| `max_results` / `offset` | 否 | 每页条数（默认 200，最大 2000）与跳过条数 |

### glob 语法与忽略规则（grep 和 glob 共用）

`include`、`exclude` 和 `glob` 的 `pattern` 按 **.gitignore 规则**匹配，匹配对象是相对 `path` 参数的路径：

- 不含 `/` 的模式匹配任意层级上的名字：`*.ts` 匹配 `src/a.ts`，`build` 匹配 `build/` 下的所有文件
- 含 `/` 的模式锚定在搜索目录：`src/*.ts` 不匹配 `src/deep/a.ts`，`/root.ts` 只匹配根部的 `root.ts`
- `*` 和 `?` 不跨目录分隔符，`**` 跨目录（`**/` 也可以匹配零层目录）；支持 `[abc]`、`[!abc]`、`{a,b}`
- Windows 上大小写不敏感

默认行为：遵守 `.gitignore`、跳过点前缀文件、排除 `.git` 和依赖目录（`node_modules`、`.venv`、`__pycache__`、`.mypy_cache`、`.pytest_cache`）。
`include_ignored: true` 会同时关掉 `.gitignore` 和依赖目录这两层过滤；`include_hidden: true` 只放开点前缀文件。

过滤在 Node 端做，ripgrep 只收到 `!.git/**` 这类**排除型** glob。
原因是 ripgrep 的 `--glob` 白名单会覆盖它自己的忽略逻辑（官方文档：*This always overrides any other ignore logic*），交给它就等于把隐藏文件和被忽略的文件放回来。
代价是 `include` 过滤发生在结果上：ripgrep 仍然会遍历并搜索那些最终会被丢弃的文件。

### list_directory

| 参数 | 必填 | 说明 |
| --- | --- | --- |
| `path` | 否 | 目录，默认工作区根 |
| `depth` | 否 | 递归层数，默认 1（只列直接子项），最大 10 |
| `include_hidden` | 否 | `true` 时也列出点前缀名字 |
| `max_entries` / `offset` | 否 | 每页条数（默认 500，最大 5000）与跳过条数 |

每项有 `path`（工作区相对路径）、`type`（`file`、`directory`、`symlink`、`other`）、文件的 `size`、链接的 `link_target` 和 `target_type`。
`target_type` 只在链接目标位于工作区内时给出；指向工作区外的链接只列出、不检查。
`.git` 和依赖目录会被列出但不进入（`contents_skipped: true`），链接一律不跟随。
Windows 的隐藏属性读不到，`include_hidden` 只控制点前缀名字。
Node 不暴露重解析点类型，所以 Windows 的目录联接（junction）也报成 `symlink`。

### apply_patch

补丁格式（Codex 风格）：

```text
*** Begin Patch
*** Update File: src/a.ts
*** Move to: src/b.ts          # 可选，只出现在 Update 段里
@@
 上下文行
-删除的行
+新增的行
*** Add File: src/new.ts
+新文件的每一行
*** Delete File: src/old.ts
*** End Patch
```

| 参数 | 必填 | 说明 |
| --- | --- | --- |
| `patch` | 是 | 完整补丁文本（含 Begin / End 标记），最长 200000 字符 |
| `dry_run` | 否 | `true` 时只校验并报告要改什么，不写文件、不弹确认 |
| `confirmation_id` | 否 | 只在返回 `confirmation_required` 且用户已批准后使用 |

- 整份补丁**先全部校验再写**：任何一个文件不通过，整份补丁都不生效。
- 每个 `@@` 段必须在文件里**唯一匹配**（先在上一段之后找，找不到再全文找）：0 处匹配报 `context_not_found`，多处报 `ambiguous_context`，都要求重读文件再改补丁。
- `@@` 后面的文字只是注释，不参与匹配；段尾可以写 `*** End of File` 表示必须匹配到文件末尾。
- 只含 `+`、没有上下文或删除行的段无法定位，报 `invalid_patch`。
- 写回时保留原编码（UTF-8 / UTF-8 BOM / UTF-16LE / UTF-16BE）和每行原来的换行符；GBK 等其他编码和二进制文件直接拒绝（`unsupported_encoding` / `binary_file`）。
- 新建文件用 UTF-8，换行符跟随补丁文本（补丁是 CRLF 就用 CRLF，否则 LF），并自动创建缺失的父目录。
- 移动用"写新路径 + 删旧路径"实现，目标已存在时报 `target_exists`，不会覆盖。
- 写入中途失败时所有动过的文件回滚到原状，返回 `patch_failed` 和每个文件的最终状态（`rolled_back`、`files`）。
- **删除和移动需要人工确认**，走和破坏性命令同一条通道：服务在命令行窗口时等你在窗口里输入 `yes`；没有窗口时返回 `status: confirmation_required` 和确认链接，批准后带 `confirmation_id` 再发一次同样的补丁（编号只能用一次，并且绑定这份补丁）。普通修改和新建不需要确认。

### write_file

整文件写入：新建或覆盖一个文本文件。改已有文件的小改动请继续用 `apply_patch`。

| 参数 | 必填 | 说明 |
| --- | --- | --- |
| `path` | 是 | 文件路径 |
| `content` | 是 | 完整文件内容，schema 上限 1000000 字符 |
| `overwrite` | 否 | 默认 `false`：目标已存在时报 `file_exists`，什么都不改 |
| `create_dirs` | 否 | 默认 `true`：自动创建缺失的父目录；`false` 时父目录不存在报 `not_found` |
| `eol` | 否 | `keep`（默认，按传入文本原样写）、`lf`、`crlf` |

`data` 里有 `path`、`created`、`overwritten`、`bytes_written`、`lines`、`encoding`、`eol`。
新文件写 UTF-8；覆盖已有文件时沿用它原来的 BOM（UTF-8 BOM / UTF-16LE / UTF-16BE），避免把 UTF-16 文件悄悄改成 UTF-8。其他编码（UTF-32、GBK 等）拒绝覆盖，报 `unsupported_encoding`。
目标是目录报 `not_a_file`，越出工作区报 `outside_workspace`。
**覆盖已有文件不会弹人工确认**，只有 `overwrite: true` 这一道显式开关。

### git_inspect

只读 Git：`status`、`diff`、`log` 三种动作，不写任何东西。

| 参数 | 必填 | 说明 |
| --- | --- | --- |
| `path` | 否 | 在哪个目录里跑 git，默认工作区根 |
| `action` | 否 | `status`（默认，`--short --branch`）、`diff`、`log`（`--oneline --decorate`） |
| `staged` | 否 | 仅 `diff`：看暂存区而不是工作区 |
| `target` | 否 | 限定到一个路径或 pathspec，相对 `path`，不允许 `..`、绝对路径或含 `:` |
| `max_commits` | 否 | 仅 `log`：默认 10，最大 50 |

`data` 里有 `repo_path`、`repo_root`、`action`、`output`（`diff` 时多一个 `staged` 字段）；输出超过 `MCP_MAX_OUTPUT_BYTES` 时 `truncated` 为 true。
防护：

- 先用 `git rev-parse --show-toplevel` 找仓库根，**仓库根必须在工作区内**，否则报 `outside_workspace`——否则可以借一个跨越工作区边界的仓库读到外面的文件。
- 只读：`GIT_OPTIONAL_LOCKS=0`（不刷新索引）、`--no-pager`、`--no-ext-diff`、`--no-textconv`（仓库配置里的外部 diff / textconv 会执行程序）、`core.fsmonitor=false`、`--no-show-signature`。
- git 用 argv 数组启动，不经过 shell；单次调用 20 秒超时（`timeout`）。
- 错误码：`not_a_repository`、`git_error`、`git_unavailable`、`not_a_directory`、`invalid_argument`、`outside_workspace`。

## 后台进程工具

常驻命令和预计会跑很久的命令（开发服务器、watcher、构建、全量测试、下载）用这三个工具，不要用 `run_powershell` 碰运气：它到点会杀掉整棵进程树，连带命令启动的后台进程。确实要同步等结果，就给 `run_powershell` 传更大的 `timeout_ms`。

### start_process

| 参数 | 必填 | 说明 |
| --- | --- | --- |
| `command` | 是 | 要在后台运行的 PowerShell 脚本，最长 12000 字符 |
| `cwd` | 否 | 绝对路径，默认锁定目录，且必须在它或它的子目录内 |
| `ttl_minutes` | 否 | 存活时间，默认 30，范围 1–120，到点杀掉整个进程树 |

返回 `task_id`（`bg-` + 12 位 hex）、`pid`、`cwd`、`ttl_minutes`、`running`。

- 命中破坏性规则的命令**直接拒绝**（`destructive_blocked`），必须走 `run_powershell` 让人工确认。
- 最多 8 个并发（`too_many_processes`）；`cwd` 不合法报 `invalid_cwd`；pwsh 起不来报 `spawn_failed`。
- 和 `run_powershell` 同样的启动方式：`-NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass`，stdin 关闭，环境里剥掉 `MCP_*`。
- 任务表在模块级，无状态模式下跨请求存活。

### read_process_output

| 参数 | 必填 | 说明 |
| --- | --- | --- |
| `task_id` | 是 | `start_process` 返回的编号 |
| `offset` | 否 | 从哪个字符偏移开始读，默认从还保留的最早输出开始 |

`data` 里有 `running`、`exit_code`、`signal`、`ttl_expired`、`stop_requested`、`started_at`、`uptime_ms`、`cwd`、`command`（前 160 字符预览）、`command_length`、`dropped_chars`、`output`；`next_offset` 是这次读到哪里的偏移。

- 增量读：把上一次的 `next_offset` 当 `offset` 传进来，只拿新输出。
- 单次最多返回 `MCP_MAX_OUTPUT_BYTES` 个字符，超出时 `truncated` 为 true，用 `next_offset` 续读。
- 每个任务只保留最近 256 KiB 输出，更早的部分被丢弃；`offset` 落在被丢弃区间时 `dropped_chars` 告诉你丢了多少字符。
- 输出按 UTF-8 解码，不合法时按控制台代码页解码（和 `run_powershell` 一致）。

### stop_process

| 参数 | 必填 | 说明 |
| --- | --- | --- |
| `task_id` | 是 | 要结束的编号 |

杀掉整个进程树（`taskkill /T /F`），任务之后仍可用 `read_process_output` 读。杀进程是异步的，紧接着读可能仍是 `running: true`。已经结束的任务再停一次是成功（`was_running: false`）。
服务收到 `SIGINT` / `SIGTERM` 退出时会杀掉所有还在跑的后台进程。

### get_workspace_info

除 `id` 外无参数。一次性给一份环境快照：

- `workspace_root`、`platform`、`arch`
- `toolchains`：`node`、`pwsh`、`git`、`python`、`rg` 的版本；没装或 2 秒内没回答就是 `null`
- `top_level_directories`：工作区一级目录（跳过点前缀，最多 500 个），每项有 `name`、`is_git_repo`、`git_branch`（直接读 `.git/HEAD`，不启动 git；游离 HEAD 给 8 位 sha）
- `background_processes`：`start_process` 留下的任务摘要（`task_id`、`pid`、`running`、`exit_code`、`started_at`、`uptime_ms`、`command` 预览、`conversation_id`）

## subagent 工具（后台 Claude Code worker）

把一个任务交给后台的 Claude Code CLI 异步执行，立刻返回 `task_id`，之后轮询。
worker 是 **detached 进程**（`node dist/subagentWorker.js <任务目录>`），任务状态写在磁盘上，所以**服务重启不会打断在跑的委派**，服务退出时也不再清理它们。

### subagent_create

| 参数 | 必填 | 说明 |
| --- | --- | --- |
| `objective` | 是 | 任务目标和验收标准，1–50000 字符 |
| `cwd` | 是 | 工作目录，**必须是绝对路径**且在锁定目录内 |
| `backend` | 否 | 只有 `claude_code`，默认就是它 |
| `mode` | 否 | `read_only`（默认，worker 只给 `Read,Glob,Grep,TodoWrite`）或 `implement`（`Read,Write,Edit,MultiEdit,Glob,Grep,Bash,TodoWrite`） |
| `model` | 是 | 模型 ID。**不传会失败**（`model_required`），错误里附本机 Claude Code 配置的模型列表；只允许字母、数字和 `. _ - [ ] / :`，最长 128 字符 |
| `effort` | 否 | `low` / `medium` / `high`（默认）/ `xhigh` / `max`，作为 `--effort` 传给 CLI |
| `target_files` | 否 | 相对路径数组（最多 50 个），写进 prompt 让 worker 聚焦 |
| `verify_command` | 否 | `implement` 模式下 worker 结束前必须跑通的命令，写进 prompt |
| `timeout_minutes` | 否 | 默认 15，范围 1–45，超时杀进程树 |

`model` 在 schema 里是可选的、在工具层是必填的：这样缺参数时能返回 `model_required` 并带上可用模型列表，而不是一个笼统的校验错误。
校验顺序：先数在跑的任务（≥ 6 个报 `too_many_tasks`）→ 解析 `cwd` → 检查 `model`（缺失 `model_required`，含非法字符 `invalid_argument`）→ 找 Claude CLI 二进制（找不到 `backend_unavailable`，**绝不回退到 shell 启动器**）→ 建任务目录、起 worker。

返回 `task_id`（`sa-` + 10 位 hex）、`status: running`、`detached: true`、`backend`、`mode`、`model`、`effort`、`cwd`、`worker_pid`、`task_dir`、`output_file`。

任务目录是 `logs/subagent-tasks/<task_id>/`（`logs/` 已在 `.gitignore` 里）：

| 文件 | 内容 |
| --- | --- |
| `meta.json` | 状态机：`starting` → `running` → `completed` / `failed` / `timed_out` / `cancelled`，外加 model、effort、cwd、pid、退出码、错误 |
| `prompt.txt` | 发给 worker 的完整 prompt（目标、聚焦文件、约束、验收命令） |
| `stdout.log` | worker 的 stdout（`subagent_check` 的 `result` 和 `tail_stdout` 来自这里） |
| `stderr.log` | worker 的 stderr |

worker 启动后先读 `meta.json` 和 `prompt.txt`：没有 model、model 非法或找不到二进制时把 meta 写成 `failed` 并直接退出，**不启动任何进程**。
通过后才 spawn `MCP_CLAUDE_BIN` 指向的 CLI 可执行文件（Windows 上是原生 `claude.exe`；没设这个变量时 Windows 直接报 `backend_unavailable`，非 Windows 回退到 PATH 里的 `claude`），**不带 shell**，参数以 argv 数组原样送达：

```text
-p --model <model> --effort <effort> --output-format text
--permission-mode <default | acceptEdits> --allowedTools <上面那张表里的工具列表>
--strict-mcp-config --disable-slash-commands --add-dir <cwd>
```

prompt 从 stdin 写入，stdout / stderr 追加到任务目录，超时按 `timeout_minutes` 杀进程树。`meta.json` 用"写临时文件再 rename"原子更新。磁盘上最多保留 50 个任务目录：每次 `subagent_create` 成功后如果超过 50 个，就按创建时间从早到晚删掉已结束的任务目录（`starting` / `running` 的不删），所以列表模式给 `limit: 50` 就能看到全部。
读取时会**对账**：状态还是 `starting` / `running`、worker 和子进程两个 pid 都已不存在、且任务创建超过 5 秒，就改写成 `failed`（"Worker process exited unexpectedly before updating status."），所以 worker 崩掉不会永远停在 running。

**模型列表从哪来**：`subagent_create` 只读扫描 Claude Code 的用户级和项目级配置（`~/.claude/settings.json`、`settings.local.json`、`<项目>/.claude/` 下同名文件）里的 `model` 字段、`env` 里的 `ANTHROPIC_MODEL` / `ANTHROPIC_SMALL_FAST_MODEL` / `ANTHROPIC_DEFAULT_*_MODEL` / `CLAUDE_CODE_SUBAGENT_MODEL`、`modelSettings` 的键，再加上进程环境里的同名变量；`*_MODEL_NAME`（显示名）不算，大小写去重，只保留通过白名单的 id。不执行任何东西，也不读凭据。
列表内容取决于部署机器上 Claude Code 的配置，形如 `<model-id>[1M]`、`<model-id>`。

**1M 后缀**：worker 按 `model` 是否带 `[1M]`（忽略大小写）给子进程设 `CLAUDE_CODE_AUTO_COMPACT_WINDOW`：带后缀 `1000000`，否则 `200000`。后缀本身对自定义 id 没有语义：Claude Code 只对自家 `sonnet` / `opus` / `fable` 别名解释 `[1m]`，实测结论见下文"风险"一节。

### subagent_check

| 参数 | 必填 | 说明 |
| --- | --- | --- |
| `task_id` | 否 | 省略时列出最近的任务；给了就必须匹配 `sa-` + 10 位小写 hex，否则 `invalid_argument` |
| `limit` | 否 | 列表模式每页条数，默认 15，最大 50 |
| `wait_seconds` | 否 | 长轮询：任务还在跑时最多等这么多秒（每 500ms 查一次），进终态立刻返回，窗口到了就返回当前进度。默认 0（立刻返回），上限 25。列表模式下忽略这个参数 |

- **运行中**返回 `task_id`、`status`、`backend`、`mode`、`model`、`effort`、`worker_pid`、`child_pid`、`elapsed_seconds`、`stdout_bytes`、`tail_stdout`（最后 3000 字符）、`tail_stderr`（最后 1000 字符）。
- **结束后**返回 `exit_code`、`elapsed_seconds`、`git_status` 与 `git_diff_stat`（仅 `implement`；worker 收尾时在任务目录里跑 `git status --short` 和 `git diff --stat`，带短超时、报错忽略，所以反映的是子 Agent 离开时的树）、`output_file`、`result`（超过 16000 字符时截断并把 `truncated` 置 true，完整内容在 `output_file`）、`stderr`、`error`。
- **列表模式**（不给 `task_id`）返回 `total`、`running`、`tasks[]`，每项有 `task_id`、`status`、`backend`、`mode`、`model`、`effort`、`cwd`、`elapsed_seconds`、`exit_code`。
- 未知编号报 `not_found`。

### subagent_cancel

| 参数 | 必填 | 说明 |
| --- | --- | --- |
| `task_id` | 是 | 要结束的编号 |

运行中的任务先把 meta 写成 `cancelled`，再依次杀子进程树和 worker 进程树；已结束的任务返回 `was_running: false`。未知编号报 `not_found`。

### 结束通知

任务进入终态（`completed` / `failed` / `timed_out` / `cancelled`）后，worker 在写完 `meta.json` 之后发一条 Windows Toast 通知，内容是工作目录名、模式、耗时、模型和目标开头；`MCP_NOTIFY=0` 关掉。
实现用 Windows PowerShell 5.1（`powershell.exe`）加载 WinRT 通知类型，标题和正文通过环境变量传给它，不拼进脚本；最多等 5 秒，失败静默，不影响任务结果。Toast 需要交互式桌面会话，服务以无界面方式运行时不会显示。
配了 `MCP_NOTIFY_WEBHOOK_URL` 时再顺手 POST 一条 JSON（`task_id`、`status`、`mode`、`model`、`effort`、`cwd`、`elapsed_seconds`、`exit_code`、`error`、`objective_preview`），5 秒超时，失败静默。
通知是给人看的：MCP 没有服务端主动推送工具结果的通道，模型仍然要靠 `subagent_check` 取结果。

### 风险（务必先读）

- **`implement` 模式绕过本服务的破坏性命令确认**：worker 以 `--permission-mode acceptEdits` 加 `Bash` 启动，可以改文件、跑 shell 命令，但不会经过 `config/destructive-patterns.txt` 匹配和窗口输入 `yes` 那条通道。服务经 Funnel 公网可达，拿到令牌的人就能触发它。`read_only` 模式没有这个问题。
- **每次委派都消耗 Claude 额度**，自检不启动 CLI：`scripts/harness-test.mjs` 只验证工具注册、参数校验、`not_found`、`model_required`、带 shell 元字符的 model 被拒、不建任务目录。真实委派已人工跑过多次（`read_only` 完成、exit 0；`implement` 有 248 秒完成的，也有跑到 1200 秒超时的）。
- **带 `[1M]` 后缀的 model id 已用真实调用验证过能跑通，但后缀本身没有 1M 语义**：2026-12-08 用 `MiniMax-M4[1M]` 跑了一次 `read_only` 委派，2 秒完成、exit 0、输出正常，没有模型不存在或 400 错误。但 Claude Code 不认这个 id（stderr 记 `[claude-code:unrecognized_model]`），`[1m]` 只对它自家的 `sonnet` / `opus` / `fable` 别名有定义；CLI 里另有剥后缀的正则和 `context-1m-2025-08-07` beta 头，所以端点收到的很可能是剥掉后缀的 id，这一点没有抓包确认。真正生效的是 worker 设的 `CLAUDE_CODE_AUTO_COMPACT_WINDOW`（本机 CLI 版本支持该变量）。`MiniMax-M3.1-Flash[1M]` 没有测。
- **无后缀的 id 会拿到 200000 的自动压缩窗口**，与官方文档"两个模型都是 1M"不一致；模型列表里不带后缀的 id 就会这样。
- `read_only` 用 `--permission-mode default`；`claude --help` 列出的 choices 里没有 `default`，但真实 `read_only` 委派 exit 0。
- 工作区路径含空格不再有问题：`--add-dir` 作为 argv 数组里的一个参数传给原生二进制，不经过 cmd.exe。

## 诊断日志

每个 `POST /mcp` 请求在通过鉴权后写一行日志。**区分对话靠 `get_id` 发出的 id**（见上文"会话 id"），这些日志只是把 id 和客户端信息记在一起，方便核对：

```text
2026-12-07T17:36:29.470Z [info] mcp request method=initialize client="harness-test"/"1.0.0" protocol="2025-06-18" capabilities="{}" host="127.0.0.1:8080" content-type="application/json" accept="application/json, text/event-stream" mcp-protocol-version="2025-06-18" accept-language="*" user-agent="node" accept-encoding="gzip, deflate"
2026-12-08T03:20:11.918Z [info] mcp request method=tools/call tool="read_file" id="c-4f1c9a0b7d2e6f38" host="127.0.0.1:8080" content-type="application/json" accept="application/json, text/event-stream" user-agent="node"
```

- `initialize` 记录 `params.clientInfo`（name / version / title）、`protocolVersion`、`capabilities`；`tools/call` 记录工具名和 `id`（缺失记 `id="(missing)"`，被清洗过再加 `id_sanitized=true`）；`params._meta` 存在时也记录（截断到 300 字符）。
- 请求头只记录白名单：`user-agent`、`accept*`、`host`、`origin`、`referer`、`content-type`、`mcp-session-id`、`mcp-protocol-version`、`x-forwarded-*`、`x-real-ip`、`traceparent` / `tracestate`，以及 `x-goog*`、`tailscale-*`、`x-mcp-*`、`x-client-*`、`x-request-*`、`x-trace-*`、`x-correlation-*` 前缀的头。
- **绝不记录** `authorization`、`cookie`，以及任何名字里带 token / secret / key / password / credential / signature 的头（所以 `x-goog-api-key` 也不会进日志）；单个值截断到 300 字符并去掉控制字符。
- `MCP_DIAGNOSTIC_LOG=0` 关闭。

看 Gemini 实际发了什么：

```powershell
# 每个对话的起点（发号和首次使用）
Select-String -Path logs/server.log -Pattern 'conversation (first seen|id issued)' | ForEach-Object { $_.Line }

# 最近的请求明细
Select-String -Path logs/server.log -Pattern 'mcp request' | Select-Object -Last 20 | ForEach-Object { $_.Line }
```

## 已知限制

- **自检与真实调用**：本地协议层自检 162 项全通过（`scripts/harness-test.mjs`），覆盖文件、Git、后台进程、工作区、图片和 subagent 工具的注册与参数校验，不启动真实委派。真实委派已人工跑过多次；Gemini 侧实际调用过哪些工具，以 `logs/server.log` 里的 `mcp request` 行为准。
- `update_plan` 按要求**没有实现**；后台进程工具已按 Gemini 方案实现为 `start_process` / `read_process_output` / `stop_process`。
- `write_file` 覆盖已有文件**不弹人工确认**，只有 `overwrite: true` 这道开关；走人工确认的是 `apply_patch` 的删除和移动。
- `write_file` 的 `content` 受请求体上限 `MCP_MAX_BODY_BYTES`（默认 1 MiB）约束，超出时是 HTTP 413，不是工具错误。
- 后台进程只在 `SIGINT` / `SIGTERM` 退出时清理；直接关掉服务窗口时子进程可能残留，靠 TTL（最长 120 分钟）兜底。subagent 任务是 detached 的，服务退出**不会**清理它们，靠 `timeout_minutes`（最长 45 分钟）兜底。
- `start_process` 用的是和 `run_powershell` 同一份破坏性正则护栏，不是沙箱，混淆过的命令仍可能绕过。
- `read_image` 返回的是**重新编码的 JPEG**，不是原文件字节：透明区域压成白底，EXIF 方向不处理（旋转过的手机照片可能横着），动画 GIF 只取第一帧。
- **`.webp` 默认解不了**：System.Drawing（GDI+）自带的解码器不含 WebP，实测 `FromFile` 抛"内存不足"，工具返回 `decode_failed` 并附提示。扩展名按约定仍然接受，只有装了 WebP 编解码器的机器才能成功；换 WIC（WinRT）解码是另一条路，我还没验证过。
- subagent 工具的风险见上文"subagent 工具"：`implement` 模式绕过破坏性确认、消耗 Claude 额度、带 `[1M]` 后缀的 model id 只验证过 `MiniMax-M4[1M]` 能跑通、后缀本身没有 1M 语义。
- `git_inspect` 的 `not_a_repository` 分支在自检夹具里构造不出来（夹具在项目仓库内），只在真实服务抽检时覆盖（工作区根不是仓库时）；"仓库根在工作区外就拒绝"由自检覆盖。
- `grep` / `glob` 依赖本机装好的 ripgrep（`MCP_RG_PATH`，默认 `rg`）；找不到时报 `rg_unavailable`。单次搜索超时 60 秒，工作区很大时请用 `path` 或 `include` 缩小范围。
- `include` 过滤发生在结果上，ripgrep 仍会遍历并搜索那些最终被丢弃的文件（见上文）。
- Windows 目录联接报成 `symlink`；Windows 隐藏属性读不到，`include_hidden` 只管点前缀名字。
- `apply_patch` 只能写 UTF-8 / UTF-16 家族的文件；GBK 等遗留编码只能读、不能改。新建文件固定 UTF-8。
- `apply_patch` 的 `@@` 段只做精确匹配，不做模糊匹配；上下文不唯一就拒绝，不会猜。
- 文件工具不是沙箱：`run_powershell` 仍然可以读写工作区外的任何路径。

## 安全防护

1. **非交互 + 硬超时**
   每次调用启动一个新的 `pwsh` 进程：`-NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass`，stdin 关闭。
   所以需要 [Y/N] 确认或等待输入的命令不会挂住，会直接失败。
   超过 `timeout_ms`（默认 30 秒）时用 `taskkill /T /F` 杀掉整个进程树并返回 `timed_out: true`，`ping -t` 这类常驻命令不会卡住通道。

2. **输出截断与中文**
   每路输出最多保留 `MCP_MAX_OUTPUT_BYTES`（默认 8192 字节）：保留**头部和尾部**，中间丢弃并在拼接处标注丢了多少字节，结果标记 `output_truncated: true`。尾部留着是因为构建和测试的报错栈在最后。
   输出按 UTF-8 解码；不是合法 UTF-8 时按 Windows 控制台代码页解码（例如 936/GBK），所以中文和 `ipconfig` 这类原生命令的输出都能正常读。
   命令通过 `-EncodedCommand`（UTF-16LE base64）传入，命令里的引号不会影响进程启动方式。

3. **工作目录锁定**
   默认工作目录是 `MCP_DEFAULT_CWD`（默认是服务所在目录）。`MCP_LOCK_CWD=1`（默认）时，`cwd` 参数只能指向它或它的子目录。
   这只是默认值护栏：命令内部仍然可以使用绝对路径，它不是沙箱。

4. **破坏性命令需要人工确认**
   命令命中 `config/destructive-patterns.txt` 里的规则（删除、格式化、关机重启、结束进程或服务、git 丢弃改动、drop table 等）时不会执行。
   服务跑在命令行窗口里时（`scripts/start-console.ps1` 启动），提示直接打在这个窗口：

   ```text
   ==== 需要确认的破坏性命令 ====
   工作目录：<工作区根>
   命中规则：remove-item
   命令：
   Remove-Item -LiteralPath 'C:\...\a.txt' -Force
   --------------------------------
   输入 yes 并回车批准执行，其他任何输入拒绝（120 秒无响应自动拒绝）:
   ```

   输入 `yes`（忽略大小写和首尾空白）才执行；其他任何输入或超时都拒绝，本次调用返回 `status: confirmation_denied`，命令不运行。

   **顺序**：同时有多条待确认的命令时严格一条一条来——上一条批准、拒绝或超时之后才显示下一条，中间留 1.5 秒保护窗口，这段时间里的输入一律丢弃。所以超时之后才敲的 `yes` 不可能批到下一条命令上。

   **全屏控制台**：窗口里默认跑全屏界面（`src/consoleUi.ts`）——上面滚动服务日志，最下面固定一块审批区，命中规则、工作目录、完整命令和倒计时都在那里，答案就在同一块区域输入，不用在两个窗口之间来回切。日志全文仍然写在 `logs/server.log` 和 `logs/console.log`。设 `MCP_UI=0` 可以关掉它，回到上面这种纯文本提示。
   没有命令行窗口时（例如 `npm start` 跑在后台）自动回退到网页确认：返回 `status: confirmation_required` 和确认链接，用户在页面上看到**完整命令**、输入访问口令点"批准"，模型再带上 `confirmation_id` 调用一次。
   批准后的命令只能执行一次；批准记录（时间、来源、IP、工作目录、命令、会话 id）写入 `logs/destructive.log`。
   改规则文件后需要重启服务。删除该文件则回退到代码里的内置规则。

   **局限**：这是正则护栏，不是沙箱。混淆过的命令（例如拼接字符串、编码）可能绕过匹配。真正兜底的是授权和人工确认。

5. **工具描述与服务器说明**
   工具描述和服务器 instructions 里写明了：Windows + pwsh 非交互环境、工作目录在哪、不要运行常驻或交互式命令、输出会截断应主动精简、破坏性命令必须交给用户确认。

6. **鉴权细节**
   - token 至少 32 个字符、可打印 ASCII、无空白；不满足时服务拒绝启动。
   - 比较用 SHA-256 摘要 + `timingSafeEqual`，不泄露长度和前缀。
   - 失败限流：同一来源 IP 在 `MCP_AUTH_WINDOW_MS`（默认 5 分钟）内失败超过 `MCP_AUTH_FAILURE_LIMIT`（默认 10）次后一律返回 429，即使随后给出正确口令。来源 IP 取 Funnel 写入的 `X-Forwarded-For`。授权页和确认页的口令错误也计入。
   - `/healthz` 不需要鉴权，返回 `{"status":"ok","confirm_channel":"console"|"web"}`。
   - 日志只记录来源 IP、失败原因和确认编号，不记录 token，也不记录普通命令内容；诊断日志另外记录方法、clientInfo 和白名单请求头（见"诊断日志"）。

## 配置项

| 环境变量 | 默认 | 说明 |
| --- | --- | --- |
| `MCP_AUTH_TOKEN` | — | 必填。也可用 `MCP_AUTH_TOKEN_FILE` 指向文件 |
| `MCP_PUBLIC_URL` | 从请求头推导 | Funnel 对外的 https 地址，用作 OAuth issuer 和确认链接的域名 |
| `MCP_HOST` | `127.0.0.1` | 监听地址。改成非回环地址会额外暴露到局域网 |
| `MCP_PORT` | `8080` | 监听端口 |
| `MCP_PWSH_PATH` | `pwsh` | PowerShell 可执行文件 |
| `MCP_DEFAULT_CWD` | 服务所在目录 | 默认且锁定的工作目录，部署时填自己的工作区根 |
| `MCP_LOCK_CWD` | `1` | `0` 时允许 `cwd` 指向任意目录 |
| `MCP_DEFAULT_TIMEOUT_MS` | `30000` | 默认超时 |
| `MCP_MAX_TIMEOUT_MS` | `600000` | 超时上限 |
| `MCP_MAX_OUTPUT_BYTES` | `8192` | 每路输出保留的字节数；也是 `read_process_output` 单次返回的字符上限 |
| `MCP_MAX_BODY_BYTES` | `1048576` | 请求体上限，超出返回 413 |
| `MCP_AUTH_FAILURE_LIMIT` | `10` | 限流阈值 |
| `MCP_AUTH_WINDOW_MS` | `300000` | 限流窗口 |
| `MCP_CONFIRM_TTL_MS` | `600000` | 确认请求和批准的有效期 |
| `MCP_CONFIRM_CHANNEL` | `auto` | `auto`（有终端用命令行，否则网页）、`console`、`web` |
| `MCP_CONFIRM_TIMEOUT_MS` | `120000` | 命令行提示等待 `yes` 的时间，超时按拒绝处理 |
| `MCP_UI` | `1` | `0` 时关闭全屏控制台，破坏性命令改回纯文本提示 |
| `MCP_DIAGNOSTIC_LOG` | `1` | `0` 时不记录每条 MCP 请求的方法、clientInfo 和白名单请求头 |
| `MCP_LOG_FILE` | 空 | 追加写入的日志文件；`run-server.ps1` 会设成 `logs/server.log` |
| `MCP_RG_PATH` | `rg` | `grep` / `glob` 使用的 ripgrep 可执行文件 |
| `MCP_CLAUDE_BIN` | 空 | Claude Code CLI 可执行文件，subagent 工具用。Windows 上必填，且必须是原生 `claude.exe`（不能是 `claude.cmd`）；非 Windows 留空则用 PATH 里的 `claude` |
| `MCP_NOTIFY` | `1` | `0` 时 subagent 任务结束不发桌面通知和 webhook |
| `MCP_NOTIFY_WEBHOOK_URL` | 空 | subagent 任务结束时 POST 一条 JSON 的地址；留空不发 |
| `MCP_DESTRUCTIVE_PATTERNS_FILE` | `config/destructive-patterns.txt` | 破坏性命令规则文件 |
| `MCP_STATELESS` | `0`（示例 `.env` 用 `1`） | `1` 时每个请求独立处理：不发 `mcp-session-id`，`GET` / `DELETE /mcp` 返回 405，重启后旧 session id 不会 404 |
| `MCP_SSE_RESPONSES` | `0` | `1` 时 POST 响应改用 SSE（默认 JSON） |
| `MCP_OAUTH_ENABLED` | `1` | `0` 时关闭 OAuth，只保留静态 token |
| `MCP_OAUTH_CLIENT_ID` / `MCP_OAUTH_CLIENT_SECRET` | 由 token 推导 | 手动指定 Client ID 和 secret |
| `MCP_OAUTH_EXTRA_REDIRECT_URIS` | 空 | 额外允许的回调地址（逗号分隔的完整 URL） |
| `MCP_OAUTH_ACCESS_TOKEN_TTL_MS` | `3600000` | access token 有效期（1 小时） |
| `MCP_OAUTH_REFRESH_TOKEN_TTL_MS` | `7776000000` | refresh token 有效期（90 天，每次刷新顺延） |
| `MCP_OAUTH_PERSIST` | `1` | `0` 时令牌只存在内存里，重启即全部失效 |
| `MCP_OAUTH_STORE_FILE` | `state/oauth-store.json` | 令牌与客户端的持久化文件（只存摘要） |
| `MCP_ALLOWED_HOSTS` / `MCP_ALLOWED_ORIGINS` | 空 | 设置后启用 DNS 重绑定防护 |
| `MCP_CORS_ORIGINS` | 空 | 浏览器端 MCP 客户端需要时填写允许的 Origin |
| `MCP_TRUST_PROXY` | 监听回环时为 `1` | 是否信任 `X-Forwarded-For` |

`.env` 会在启动时自动加载，已有的环境变量优先于文件。

## 运维

```powershell
.\scripts\start-console.ps1                      # 在独立命令行窗口里启动（破坏性命令在这里敲 yes）
.\scripts\start-console.ps1 -Stop                # 停掉服务并关掉窗口
.\scripts\setup-funnel.ps1 -Status              # 查看 Funnel 状态
.\scripts\setup-funnel.ps1 -Off                 # 只关掉 10000 这一条 Funnel，不影响其他 Serve 配置
.\scripts\setup-funnel.ps1 -HttpsPort 443       # 端口已被占用时会拒绝执行
npm run gen-token -- --write                     # 轮换 token（之后重启服务，Gemini 需要重新连接）
npm run oauth-client                             # 查看 Client ID 和 secret
Invoke-RestMethod http://127.0.0.1:8080/healthz  # 不需要鉴权
Get-ChildItem logs/subagent-tasks                 # 每个委派任务一个目录：meta.json / prompt.txt / stdout.log / stderr.log
```

`start-console.ps1` 会先停掉旧进程、等 8080 端口释放、打开窗口，然后轮询 `/healthz`；窗口在启动阶段死掉会自动重试（最多 3 次），仍然失败时打印 `logs/console.log`、`logs/server.log` 和最近的 pwsh 崩溃事件。
它只关闭自己启动过的旧服务窗口（命令行里带 `-NoExit` 和 `run-server.ps1` 完整路径），而且绝不关闭脚本正在运行的那个窗口及其上级窗口，所以在旧服务窗口的"按回车关闭"提示符下运行它也是安全的。
服务日志写到 `logs/server.log`，窗口里的 stderr 另存一份到 `logs/console.log`。窗口里默认是全屏控制台：日志在上面滚动，审批区固定在最下面（详见上文"全屏控制台"）。全屏模式下 Ctrl+C 由服务自己处理，退出时恢复屏幕；`SIGTERM` 会关闭所有会话后退出。
重启前先用 `subagent_check` 的列表模式确认没有在跑的委派：detached worker 不受重启影响，但重启期间查不到它们。

> **已知坑**：PowerShell 7.6.6 在控制台宽度报 0 时画"有新版本可用"提示会直接 `FailFast`（`totalWidth ('-17')`），窗口会在启动 1–2 秒内自己关掉。`start-console.ps1` 用 `POWERSHELL_UPDATECHECK=Off` 规避，执行器也把同一个变量传给了它启动的每个 pwsh 子进程。手动运行 `run-server.ps1` 时请先设置这个环境变量。

## 目录结构

```
src/config.ts       配置加载与校验（含 .env、token 校验）
src/auth.ts         Bearer 校验、失败限流、来源 IP
src/oauth.ts        OAuth 授权码 + PKCE、刷新、撤销、动态注册、发现文档
src/tokenStore.ts   客户端、授权码、令牌的内存存储（只存哈希）
src/confirm.ts      破坏性命令匹配、待确认命令、批准与审计
src/consentPage.ts  授权页、确认页、错误页
src/consoleUi.ts    全屏控制台：日志滚动区 + 底部固定的审批面板
src/powershell.ts   pwsh 进程管理、超时、输出解码、工作目录解析
src/mcp.ts          MCP 服务：17 个工具的注册
src/readFileTool.ts read_file
src/searchTools.ts  grep、glob（ripgrep 进程 + 结果过滤）
src/listTool.ts     list_directory
src/patchTool.ts    apply_patch（解析、校验、回滚、确认）
src/writeFileTool.ts      write_file（整文件写入、编码沿用）
src/gitTool.ts            git_inspect（只读 git、仓库根校验）
src/processManager.ts     start_process、read_process_output、stop_process
src/workspaceInfoTool.ts  get_workspace_info
src/subagentTool.ts       subagent_create、subagent_check、subagent_cancel（任务目录、状态对账、取消）
src/subagentWorker.ts     detached worker：校验后启动 Claude CLI、写 meta、超时杀进程树
src/subagentShared.ts     model 白名单、claude.exe 定位、已配置模型列表（无副作用）
src/readImageTool.ts      read_image（System.Drawing 缩放 + JPEG Base64）
src/globMatch.ts    .gitignore 规则的 glob 匹配
src/toolCommon.ts   路径、行、错误码等公共函数
src/toolResult.ts   工具返回的 JSON 信封
src/workspace.ts    工作区路径解析（防越界）
src/encoding.ts     文件与输出的编码判定
src/childProcess.ts 子进程环境与进程树清理
src/diagnostics.ts  每条 MCP 请求的诊断日志
src/conversation.ts 会话 id 的生成、清洗与首次出现记录
src/http.ts         请求头读取、对外 origin 推导、JSON 响应
src/log.ts          日志：stderr + 全屏控制台 + MCP_LOG_FILE
src/server.ts       HTTP 路由、会话管理、CORS、优雅退出
config/destructive-patterns.txt   破坏性命令规则
scripts/gen-token.mjs      生成 token
scripts/oauth-client.mjs   查看 Client ID 和 secret
scripts/setup-funnel.ps1   Funnel 配置
scripts/start-console.ps1  在命令行窗口里启动服务（带健康检查和重试）
scripts/run-server.ps1     在当前窗口里运行服务（start-console.ps1 调用）
scripts/smoke-test.mjs     端到端自检
scripts/oauth-test.mjs     OAuth 全流程自检
scripts/console-confirm-test.mjs  确认通道自检（命令行 + 网页两条路径）
scripts/harness-test.mjs     文件、Git、后台进程、工作区、图片与 subagent 工具的协议层自检
```

## 许可与安全上报

- 许可：[MIT](LICENSE)，按“现状”提供，无任何担保。
- 安全问题：请不要在公开 issue 里贴可直接利用的细节。先开一个 issue 说明影响范围和复现条件，维护者会跟进。
- 这是个人维护的项目：不承诺响应时间，不保证向后兼容，也不承诺排期任何功能请求。
