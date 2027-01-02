// @ts-nocheck
// [BOUNDARY]: Lightweight CLI bootstrap leaf — keep free of parser, interceptor, Zod, utils.ts, telemetry, and networking imports.
import fs from 'node:fs';
import { hasUnsafeWin32PathSyntax } from './path-safety.js';
function stripEdgeDoubleQuotes(value: string): string {
  return value.length >= 2 && value.startsWith('"') && value.endsWith('"') ? value.slice(1, -1) : value;
}

const CMD_SWITCH_CONCAT_RE = /^(?:\/(?:[daquse]|f:(?:on|off)|e:(?:on|off)|v:(?:on|off)|t:[0-9a-f]{2}))*\/([crk])(?::|=)?(.*)$/i;

export function parseCmdExeSwitchArg(arg: string): { kind: 'c' | 'k'; rest: string } | null {
  const m = CMD_SWITCH_CONCAT_RE.exec(arg);
  if (m === null || m[1] === undefined) return null;
  const sw = m[1].toLowerCase();
  return { kind: sw === 'k' ? 'k' : 'c', rest: m[2] ?? '' };
}

export function findCmdExeCommandSwitchIndex(args: readonly string[]): number {
  for (let i = 0; i < args.length; i++) {
    const raw = args[i] ?? '';
    if (raw === '--') return -1;
    const parsed = parseCmdExeSwitchArg(raw);
    if (parsed !== null && parsed.kind === 'c') return i;
  }
  return -1;
}

const BATCH_CMD_EXT_RE = /\.(?:bat|cmd)$/i;
const CMD_CRT_NEEDS_QUOTE_RE = /[ \t\v"]/;
const CMD_CRT_BS_BEFORE_QUOTE_RE = /(?<!\\)(\\+)(")/g;
const CMD_CRT_QUOTE_RE = /"/g;
export const WIN_BATCH_TOOLS: ReadonlySet<string> = new Set(['pnpm', 'npm', 'yarn', 'npx', 'pnpx']);

export function formatForCmdExe(args: string[], forBatchFile?: boolean): string[] {
  const switchIdx = findCmdExeCommandSwitchIndex(args);
  if (switchIdx === -1) return args;
  for (const arg of args) {
    if (arg.includes('\n') || arg.includes('\r')) {
      throw new Error('cmd.exe arguments must not contain newline or carriage return characters.');
    }
  }
  const switchArg = args[switchIdx] ?? '';
  const tail = args.slice(switchIdx + 1);
  const parsed = parseCmdExeSwitchArg(switchArg);
  const inlineFirst = parsed !== null ? parsed.rest : '';
  const originalCmdAndArgs = inlineFirst.length > 0 ? [inlineFirst, ...tail] : tail;
  const targetCmd = stripEdgeDoubleQuotes(originalCmdAndArgs[0] ?? '');
  const targetCmdBase = targetCmd.slice(Math.max(targetCmd.lastIndexOf('/'), targetCmd.lastIndexOf('\\')) + 1).toLowerCase();
  const isBatchTarget = forBatchFile ?? (BATCH_CMD_EXT_RE.test(targetCmd) || WIN_BATCH_TOOLS.has(targetCmdBase));
  const crtJoined = originalCmdAndArgs.map(arg => {
    let crtArg = arg;
    if (CMD_CRT_NEEDS_QUOTE_RE.test(arg) || arg.length === 0) {
      crtArg = arg.includes('"') ? arg.replace(CMD_CRT_BS_BEFORE_QUOTE_RE, '$1$1$2').replace(CMD_CRT_QUOTE_RE, '\\"') : arg; // codeql[js/incomplete-sanitization] -- CRT argv quoting doubles only backslashes preceding quotes per Win32 CommandLineToArgvW rules
      let trailingSlashes = 0;
      for (let k = crtArg.length - 1; k >= 0 && crtArg[k] === '\\'; k--) trailingSlashes++;
      if (trailingSlashes > 0) crtArg += '\\'.repeat(trailingSlashes);
      crtArg = `"${crtArg}"`;
    }
    return crtArg;
  }).join(' ');
  let commandLine = '';
  let inQuotes = false;
  let consecutiveBackslashes = 0;
  // [INVARIANT]: Batch files (.bat/.cmd) re-parse unquoted %* metacharacters after outer cmd.exe strips one caret layer;
  // triple-caret escaping (^^^|) preserves a live caret into %* so |/&/<>/^ never execute as a shell pipe (preventing BatBadBut / OpenWith.exe popups).
  const metaEscapePrefix = isBatchTarget ? '^^^' : '^';
  for (let i = 0; i < crtJoined.length; i++) {
    const char = crtJoined[i];
    if (char === undefined) continue;
    if (char === '\\') {
      consecutiveBackslashes++;
      commandLine += char;
    } else if (char === '"') {
      consecutiveBackslashes = 0;
      inQuotes = !inQuotes;
      commandLine += char;
    } else if (char === '%') {
      if (inQuotes) {
        if (consecutiveBackslashes > 0) commandLine += '\\'.repeat(consecutiveBackslashes);
        commandLine += '"^%"';
      } else {
        commandLine += '^%';
      }
      consecutiveBackslashes = 0;
    } else if (!inQuotes && (char === '&' || char === '|' || char === '<' || char === '>' || char === '^')) {
      consecutiveBackslashes = 0;
      commandLine += metaEscapePrefix + char;
    } else {
      consecutiveBackslashes = 0;
      commandLine += char;
    }
  }
  return ['/d', '/v:off', '/s', '/c', `"${commandLine}"`];
}

const WIN_DRIVE_PATH_RE = /^([a-zA-Z]):[/\\]+(.*)/;
const KV_PREFIX_RE = /^([a-zA-Z0-9_-]+[=:])(.+)$/;
const SPECIAL_SHELL_META_RE = /[{}`;|"'<>:$()*?&!`]/;
const ESCAPED_SHELL_META_RE = /\\[$()*?&!`]/;
const WIN_DRIVE_PREFIX_RE = /^[a-zA-Z]:[/\\]/;
// [INTENT]: Single-leading-backslash tokens without any subsequent path separator
// (e.g. psql meta-commands `\dx`, `\dt+`, `\l`, mysql `\s`, `\G`, or backslash escapes `\n`, `\t`)
// are never WSL root paths (`/dx`); converting them corrupts `docker exec ... psql -c \dx`.
const SINGLE_LEADING_BACKSLASH_TOKEN_RE = /^\\[^\\/]+$/;
// [INTENT]: Regex-literal arguments (`\d+\.\d+`, `\bfoo\b`, `\s+\w+`) are not Windows paths; `*`/`?` are illegal in Windows filenames.
const REGEX_LIKE_BACKSLASH_ARG_RE = /[*?]|\\[dDwWsS](?:[+*?{]|\\|$)|^\\[bB]|\\[bB]$/;

function tryTransformWinDriveToWsl(p: string): string | null {
  const m = WIN_DRIVE_PATH_RE.exec(p);
  if (m?.[1] === undefined || m[2] === undefined) return null;
  const rest = m[2];
  return `/mnt/${m[1].toLowerCase()}/${rest.includes('\\') ? rest.replace(/\\+/g, '/') : rest}`;
}

export function convertToWslPath(winPath: string): string {
  if (!winPath || typeof winPath !== 'string') {
    return winPath ?? '';
  }

  if (winPath.startsWith('^') || winPath.startsWith('$')) {
    return winPath;
  }

  const directWsl = tryTransformWinDriveToWsl(winPath);
  if (directWsl !== null) return directWsl;

  if (winPath.length > 2 && ((winPath.startsWith('"') && winPath.endsWith('"')) || (winPath.startsWith("'") && winPath.endsWith("'")))) {
    const innerWsl = tryTransformWinDriveToWsl(winPath.slice(1, -1));
    if (innerWsl !== null) {
      const q = winPath[0] ?? '"';
      return `${q}${innerWsl}${q}`;
    }
  }

  const kvMatch = (winPath.includes('=') || winPath.includes(':')) ? winPath.match(KV_PREFIX_RE) : null;
  if (kvMatch?.[1] !== undefined && kvMatch[2] !== undefined) {
    const prefix = kvMatch[1];
    const value = kvMatch[2];

    if (value.length > 2 && ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")))) {
      const innerWsl = tryTransformWinDriveToWsl(value.slice(1, -1));
      if (innerWsl !== null) {
        const q = value[0] ?? '"';
        return `${prefix}${q}${innerWsl}${q}`;
      }
    }
    const valWsl = tryTransformWinDriveToWsl(value);
    if (valWsl !== null) return `${prefix}${valWsl}`;
    if (value.includes('\\')) {
      if (SPECIAL_SHELL_META_RE.test(value) || ESCAPED_SHELL_META_RE.test(value)) return winPath;
      const trimmedVal = value.trim();
      if (SINGLE_LEADING_BACKSLASH_TOKEN_RE.test(trimmedVal) || REGEX_LIKE_BACKSLASH_ARG_RE.test(trimmedVal)) return winPath;
      if (prefix.endsWith(':') && !WIN_DRIVE_PREFIX_RE.test(trimmedVal)) return winPath;
      if (hasUnsafeWin32PathSyntax(trimmedVal)) return winPath;
      if ((value.includes(' ') || trimmedVal.endsWith('\\')) && !fs.existsSync(trimmedVal)) return winPath;
      return `${prefix}${value.replace(/\\/g, '/')}`;
    }
  }

  if (!winPath.startsWith('-') && winPath.includes('\\')) {
    if (SPECIAL_SHELL_META_RE.test(winPath) || ESCAPED_SHELL_META_RE.test(winPath)) return winPath;
    if (SINGLE_LEADING_BACKSLASH_TOKEN_RE.test(winPath)) return winPath;
    if (REGEX_LIKE_BACKSLASH_ARG_RE.test(winPath)) return winPath;
    if (hasUnsafeWin32PathSyntax(winPath)) return winPath;
    if ((winPath.includes(' ') || winPath.endsWith('\\')) && !fs.existsSync(winPath)) return winPath;
    return winPath.replace(/\\/g, '/');
  }

  return winPath;
}

// [INVARIANT]: Stateless (no `g`/`y` flag) case-insensitive WSL `/mnt/<drive>` prefix matcher aligned with `MNT_WIN_RE`.
export const WSL_MNT_DRIVE_RE = /^\/mnt\/[a-zA-Z](?:\/|$)/i;
const MNT_WIN_RE = /^\/mnt\/([a-zA-Z])(?:\/(.*))?$/i;

export function convertToWindowsPath(wslPath: string): string {
  if (!wslPath || typeof wslPath !== 'string') {
    return wslPath ?? '';
  }

  const trimmed = wslPath.trim();
  const first = trimmed[0];
  const hasWrapQuote = trimmed.length >= 2 && (first === '"' || first === "'") && trimmed.endsWith(first);
  const target = hasWrapQuote ? trimmed.slice(1, -1) : trimmed;

  const mntMatch = target.match(MNT_WIN_RE);
  if (mntMatch !== null && mntMatch[1] !== undefined) {
    const drive = mntMatch[1].toUpperCase();
    const rest = mntMatch[2] !== undefined ? (mntMatch[2].includes('/') ? mntMatch[2].replace(/\//g, '\\') : mntMatch[2]) : '';
    const winPath = rest.length > 0 ? `${drive}:\\${rest}` : `${drive}:\\`;
    return hasWrapQuote ? `${first}${winPath}${first}` : winPath;
  }

  return wslPath;
}
