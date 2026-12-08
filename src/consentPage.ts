function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => {
    switch (char) {
      case "&":
        return "&amp;";
      case "<":
        return "&lt;";
      case ">":
        return "&gt;";
      case '"':
        return "&quot;";
      default:
        return "&#39;";
    }
  });
}

const STYLE = `
  :root { color-scheme: light dark; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #f5f5f7; color: #1c1c1e;
    font-family: system-ui, -apple-system, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif; }
  .card { width: min(560px, calc(100vw - 48px)); box-sizing: border-box; padding: 28px; border-radius: 14px;
    background: #fff; border: 1px solid #e3e3e6; }
  h1 { margin: 0 0 10px; font-size: 18px; }
  p { margin: 0 0 16px; font-size: 14px; line-height: 1.6; }
  .meta { margin-bottom: 16px; padding: 10px 12px; border-radius: 8px; font-size: 13px; line-height: 1.7;
    background: rgba(127, 127, 127, 0.12); word-break: break-all; }
  pre { margin: 0 0 16px; padding: 12px; border-radius: 8px; font-size: 13px; line-height: 1.5;
    background: rgba(127, 127, 127, 0.12); white-space: pre-wrap; word-break: break-all; }
  label { display: block; margin-bottom: 6px; font-size: 13px; }
  input { width: 100%; box-sizing: border-box; padding: 10px 12px; font-size: 15px; border-radius: 8px;
    border: 1px solid #c7c7cc; background: #fff; color: inherit; }
  button { width: 100%; margin-top: 16px; padding: 11px; font-size: 15px; border: 0; border-radius: 8px;
    background: #0a84ff; color: #fff; cursor: pointer; }
  .danger { background: #ff453a; }
  .error { margin: 10px 0 0; font-size: 13px; color: #ff453a; }
  @media (prefers-color-scheme: dark) {
    body { background: #141416; color: #f2f2f7; }
    .card { background: #1f1f22; border-color: #2c2c2f; }
    input { background: #141416; border-color: #3a3a3d; }
  }
`;

const HEAD = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>授权访问 PowerShell</title>
<style>${STYLE}</style>
</head>
<body>
<main class="card">
`;

const TAIL = `</main>
</body>
</html>
`;

export interface ConsentPageOptions {
  clientName: string;
  scope: string;
  /** Signed, tamper-proof copy of the authorization request. */
  request: string;
  error?: string;
}

export function renderConsentPage(options: ConsentPageOptions): string {
  const error = options.error === undefined ? "" : `<p class="error">${escapeHtml(options.error)}</p>`;
  return `${HEAD}<h1>授权访问本机 PowerShell</h1>
<p>Gemini 请求通过 MCP 调用这台电脑上的 PowerShell。授权后，它可以在这台电脑上执行任意命令。</p>
<div class="meta">客户端：${escapeHtml(options.clientName)}<br>权限范围：${escapeHtml(options.scope)}</div>
<form method="post" action="/oauth/authorize">
<input type="hidden" name="request" value="${escapeHtml(options.request)}">
<label for="password">访问口令（.env 里的 MCP_AUTH_TOKEN）</label>
<input id="password" name="password" type="password" autocomplete="current-password" required autofocus>
${error}
<button type="submit">授权</button>
</form>
${TAIL}`;
}

export interface ConfirmPageOptions {
  id: string;
  command: string;
  cwd: string;
  error?: string;
}

/** Shows the exact command a destructive call would run and asks for the master token. */
export function renderConfirmPage(options: ConfirmPageOptions): string {
  const error = options.error === undefined ? "" : `<p class="error">${escapeHtml(options.error)}</p>`;
  return `${HEAD}<h1>确认执行这条命令</h1>
<p>Gemini 请求执行下面这条命令，它被判定为破坏性操作。<strong>批准后它会在这台电脑上真实执行，且只能执行一次。</strong>请逐字核对。</p>
<pre>${escapeHtml(options.command)}</pre>
<div class="meta">工作目录：${escapeHtml(options.cwd)}<br>确认编号：${escapeHtml(options.id)}</div>
<form method="post" action="/confirm/${encodeURIComponent(options.id)}">
<label for="password">访问口令（.env 里的 MCP_AUTH_TOKEN）</label>
<input id="password" name="password" type="password" autocomplete="current-password" required autofocus>
${error}
<button class="danger" type="submit">我已核对，批准执行</button>
</form>
${TAIL}`;
}

export function renderConfirmDonePage(id: string): string {
  return `${HEAD}<h1>已批准</h1>
<p>命令已批准，可以关闭这个页面。回到 Gemini，让它用下面的确认编号再调用一次即可执行。</p>
<div class="meta">确认编号：${escapeHtml(id)}</div>
${TAIL}`;
}

export function renderErrorPage(message: string): string {
  return `${HEAD}<h1>无法完成授权</h1>
<p>${escapeHtml(message)}</p>
${TAIL}`;
}
