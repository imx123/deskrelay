/**
 * Glob matching with .gitignore rules.
 *
 * ripgrep's --glob "always overrides any other ignore logic", so a whitelist glob
 * handed to ripgrep would let hidden and gitignored files back into the results.
 * The file tools therefore filter ripgrep's output here instead: a pattern without
 * a slash matches a name at any depth, a pattern with a slash is anchored to the
 * searched directory, * and ? stop at a separator, ** crosses separators, and
 * [abc] and {a,b} are supported. Matching is case-insensitive on Windows.
 */

export const DEPENDENCY_DIRS: readonly string[] = [
  "node_modules",
  ".venv",
  "__pycache__",
  ".mypy_cache",
  ".pytest_cache",
];

const cache = new Map<string, RegExp>();

function escapeLiteral(text: string): string {
  return text.replace(/[.*+?^$(){}|[\]\\]/g, "\\$&");
}

function toRegExpBody(pattern: string): string {
  let out = "";
  let index = 0;
  while (index < pattern.length) {
    const char = pattern[index];

    if (char === "*") {
      let end = index + 1;
      while (pattern[end] === "*") end += 1;
      if (end - index >= 2) {
        // "**/" also matches zero directories, so "**/*.ts" covers "a.ts".
        if (pattern[end] === "/") {
          out += "(?:[^/]+/)*";
          index = end + 1;
        } else {
          out += ".*";
          index = end;
        }
        continue;
      }
      out += "[^/]*";
      index += 1;
      continue;
    }

    if (char === "?") {
      out += "[^/]";
      index += 1;
      continue;
    }

    if (char === "[") {
      const close = pattern.indexOf("]", index + 1);
      const body = close > index + 1 ? pattern.slice(index + 1, close) : "";
      if (close > index + 1 && !body.includes("/")) {
        const negated = body.startsWith("!") || body.startsWith("^");
        const safe = (negated ? body.slice(1) : body).replace(/\\/g, "\\\\").replace(/\^/g, "\\^");
        out += negated ? "[^" + safe + "]" : "[" + safe + "]";
        index = close + 1;
        continue;
      }
      out += "\\[";
      index += 1;
      continue;
    }

    if (char === "{") {
      const close = pattern.indexOf("}", index + 1);
      if (close > index) {
        const alternatives = pattern.slice(index + 1, close).split(",");
        out += "(?:" + alternatives.map((item) => toRegExpBody(item)).join("|") + ")";
        index = close + 1;
        continue;
      }
      out += "\\{";
      index += 1;
      continue;
    }

    out += escapeLiteral(char);
    index += 1;
  }
  return out;
}

function compile(pattern: string): RegExp {
  const cached = cache.get(pattern);
  if (cached !== undefined) return cached;

  let text = pattern.trim();
  // A leading "!" only makes sense for an exclusion list, which the callers own.
  if (text.startsWith("!")) text = text.slice(1);
  const anchored = text.startsWith("/");
  if (anchored) text = text.slice(1);
  const dirOnly = text.endsWith("/");
  if (dirOnly) text = text.replace(/\/+$/, "");
  const hasSlash = text.includes("/");
  const body = toRegExpBody(text);

  let source: string;
  if (anchored || hasSlash) {
    source = dirOnly ? "^" + body + "/.*$" : "^" + body + "(?:/.*)?$";
  } else if (dirOnly) {
    source = "(?:^|/)" + body + "/";
  } else {
    source = "(?:^|/)" + body + "(?:/|$)";
  }

  const regex = new RegExp(source, process.platform === "win32" ? "i" : "");
  if (cache.size > 500) cache.clear();
  cache.set(pattern, regex);
  return regex;
}

/** True when path (POSIX separators, relative to the searched directory) matches. */
export function globMatches(pattern: string, path: string): boolean {
  return compile(pattern).test(path);
}

export function matchesAny(patterns: readonly string[], path: string): boolean {
  for (const pattern of patterns) {
    if (pattern.trim() !== "" && globMatches(pattern, path)) return true;
  }
  return false;
}

/**
 * Paths that are never searched: .git always, dependency directories unless the
 * caller asked for ignored files.
 */
export function isSkippedPath(path: string, includeIgnored: boolean): boolean {
  const segments = path.split("/");
  if (segments.includes(".git")) return true;
  if (includeIgnored) return false;
  for (const name of DEPENDENCY_DIRS) {
    if (segments.includes(name)) return true;
  }
  return false;
}
