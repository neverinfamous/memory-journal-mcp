// @ts-nocheck
import fs from 'node:fs';
import path from 'node:path';

export function formatForCmdExe(args: string[]): string[] {
  if (args[0]?.toLowerCase() !== '/c') return args;
  const originalCmdAndArgs = args.slice(1);
  for (const arg of originalCmdAndArgs) {
    if (arg.includes('\n') || arg.includes('\r')) {
      throw new Error('cmd.exe arguments must not contain newline or carriage return characters.');
    }
  }
  const crtJoined = originalCmdAndArgs.map(arg => {
    let crtArg = arg;
    if (/[ \t\v"]/.test(arg) || arg.length === 0) {
      // CRT argv quoting doubles backslashes only when they precede a quote (including the closing quote).
      crtArg = arg.replace(/(\\+)(")/g, '$1$1$2'); // codeql[js/incomplete-sanitization]
      crtArg = crtArg.replace(/"/g, '\\"');
      crtArg = crtArg.replace(/(\\+)$/, '$1$1');
      crtArg = `"${crtArg}"`;
    }
    return crtArg;
  }).join(' ');
  let commandLine = '';
  let inQuotes = false;
  for (let i = 0; i < crtJoined.length; i++) {
    const char = crtJoined[i];
    if (char === undefined) continue;
    if (char === '"') {
      inQuotes = !inQuotes;
      commandLine += char;
    } else if (char === '%') {
      commandLine += inQuotes ? '"^%"' : '^%';
    } else if (!inQuotes && /[&|<>^]/.test(char)) {
      commandLine += '^' + char;
    } else {
      commandLine += char;
    }
  }
  return ['/d', '/s', '/c', `"${commandLine}"`];
}

const WIN_DRIVE_PATH_RE = /^([a-zA-Z]):[/\\]+(.*)/;
const DOUBLE_QUOTED_RE = /^"(.+)"$/;
const SINGLE_QUOTED_RE = /^'(.+)'$/;
const KV_PREFIX_RE = /^([a-zA-Z0-9_-]+[=:])(.+)$/;
const SPECIAL_SHELL_META_RE = /[{}`;|"'<>:$()*?&!`]/;
const ESCAPED_SHELL_META_RE = /\\[$()*?&!`]/;
const WIN_DRIVE_PREFIX_RE = /^[a-zA-Z]:[/\\]/;

function transformWinDriveToWsl(p: string): string {
  return p.replace(WIN_DRIVE_PATH_RE, (_match, drive: string, rest: string) => `/mnt/${drive.toLowerCase()}/${rest.replace(/\\+/g, '/')}`);
}

export function convertToWslPath(winPath: string): string {
  if (!winPath || typeof winPath !== 'string') {
    return winPath ?? '';
  }

  if (winPath.startsWith('^') || winPath.startsWith('$')) {
    return winPath;
  }

  if (path.win32.isAbsolute(winPath)) {
    return transformWinDriveToWsl(winPath);
  }

  if (winPath.startsWith('"')) {
    const doubleQuoteMatch = winPath.match(DOUBLE_QUOTED_RE);
    if (doubleQuoteMatch?.[1] !== undefined && path.win32.isAbsolute(doubleQuoteMatch[1])) {
      return `"${transformWinDriveToWsl(doubleQuoteMatch[1])}"`;
    }
  } else if (winPath.startsWith("'")) {
    const singleQuoteMatch = winPath.match(SINGLE_QUOTED_RE);
    if (singleQuoteMatch?.[1] !== undefined && path.win32.isAbsolute(singleQuoteMatch[1])) {
      return `'${transformWinDriveToWsl(singleQuoteMatch[1])}'`;
    }
  }

  const kvMatch = winPath.match(KV_PREFIX_RE);
  if (kvMatch?.[1] !== undefined && kvMatch[2] !== undefined) {
    const prefix = kvMatch[1];
    const value = kvMatch[2];

    if (value.startsWith('"')) {
      const doubleQuoteMatchValue = value.match(DOUBLE_QUOTED_RE);
      if (doubleQuoteMatchValue?.[1] !== undefined && path.win32.isAbsolute(doubleQuoteMatchValue[1])) {
        return `${prefix}"${transformWinDriveToWsl(doubleQuoteMatchValue[1])}"`;
      }
    } else if (value.startsWith("'")) {
      const singleQuoteMatchValue = value.match(SINGLE_QUOTED_RE);
      if (singleQuoteMatchValue?.[1] !== undefined && path.win32.isAbsolute(singleQuoteMatchValue[1])) {
        return `${prefix}'${transformWinDriveToWsl(singleQuoteMatchValue[1])}'`;
      }
    }
    if (path.win32.isAbsolute(value)) {
      return `${prefix}${transformWinDriveToWsl(value)}`;
    }
    if (value.includes('\\')) {
      if (SPECIAL_SHELL_META_RE.test(value) || ESCAPED_SHELL_META_RE.test(value)) return winPath;
      const trimmedVal = value.trim();
      if ((value.includes(' ') || trimmedVal.endsWith('\\')) && !fs.existsSync(trimmedVal)) return winPath;
      if (prefix.endsWith(':') && !WIN_DRIVE_PREFIX_RE.test(trimmedVal)) return winPath;
      return `${prefix}${value.replace(/\\/g, '/')}`;
    }
  }

  if (!winPath.startsWith('-') && winPath.includes('\\')) {
    if (SPECIAL_SHELL_META_RE.test(winPath) || ESCAPED_SHELL_META_RE.test(winPath)) return winPath;
    if ((winPath.includes(' ') || winPath.endsWith('\\')) && !fs.existsSync(winPath)) return winPath;
    return winPath.replace(/\\/g, '/');
  }

  return winPath;
}

export function convertToWindowsPath(wslPath: string): string {
  if (!wslPath || typeof wslPath !== 'string') {
    return wslPath ?? '';
  }

  const trimmed = wslPath.trim();
  const quoteMatch = trimmed.match(/^(['"])(.*)\1$/);
  const target = quoteMatch !== null && quoteMatch[2] !== undefined ? quoteMatch[2] : trimmed;

  const mntMatch = target.match(/^\/?mnt\/([a-zA-Z])(?:\/(.*))?$/i);
  if (mntMatch !== null && mntMatch[1] !== undefined) {
    const drive = mntMatch[1].toUpperCase();
    const rest = mntMatch[2] !== undefined ? mntMatch[2].replace(/\//g, '\\') : '';
    const winPath = rest.length > 0 ? `${drive}:\\${rest}` : `${drive}:\\`;
    return quoteMatch !== null && quoteMatch[1] !== undefined ? `${quoteMatch[1]}${winPath}${quoteMatch[1]}` : winPath;
  }

  return wslPath;
}
