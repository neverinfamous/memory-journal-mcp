// @ts-nocheck
/**
 * [INTENT]: Shell-segment and wrapper command extraction helpers for exit-code-1 policy evaluation.
 * [BOUNDARY]: Pure token/segment extraction imported by `src/exit-code-policy.ts`; no exit-code rewrite logic.
 */
import path from 'node:path';
import type { ExecPayload } from './schema.js';

const WRAPPER_BASENAMES = new Set([
  'wsl', 'wsl.exe', 'bash', 'bash.exe', 'sh', 'sh.exe', 'zsh', 'zsh.exe', 'cmd', 'cmd.exe',
  'pwsh', 'pwsh.exe', 'powershell', 'powershell.exe',
]);

const SHELL_EVAL_INTERPRETERS = new Set(['bash', 'bash.exe', 'sh', 'sh.exe', 'zsh', 'zsh.exe', 'pwsh', 'pwsh.exe', 'powershell', 'powershell.exe', 'ps1', 'cmd', 'cmd.exe', 'bat']);
const GIT_GLOBAL_VALUE_FLAGS = new Set(['-c', '-C', '--attr-source', '--git-dir', '--work-tree', '--namespace', '--exec-path', '--super-prefix', '--config-env']);

function commandBasename(command: string): string {
  return path.basename(command).toLowerCase();
}

function splitUnquotedTokens(segment: string, isWindowsShell = false, isPwshShell = false): string[] {
  const tokens: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  let escape = false;
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i];
    if (ch === undefined) continue;
    if (escape) { current += ch; escape = false; continue; }
    if (((!isWindowsShell && ch === '\\') || (isPwshShell && ch === '`')) && quote !== "'") { escape = true; continue; }
    if ((ch === '"' || ch === "'") && quote === null) { quote = ch; continue; }
    if (ch === quote) { quote = null; continue; }
    if (/\s/.test(ch) && quote === null) {
      if (current.length > 0) { tokens.push(current); current = ''; }
      continue;
    }
    current += ch;
  }
  if (current.length > 0) tokens.push(current);
  return tokens;
}

const BENIGN_AND_SETUP_RE = /^(?:cd|export|shopt|mkdir|true)(?=$|\s)/;

function splitUnquotedOperators(segment: string, op: '||' | '&&' | '|', isWindowsShell = false, isPwshShell = false): string[] {
  const parts: string[] = [];
  let quote: '"' | "'" | null = null;
  let escape = false;
  let start = 0;
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i];
    if (escape) { escape = false; continue; }
    if (((!isWindowsShell && ch === '\\') || (isPwshShell && ch === '`')) && quote !== "'") { escape = true; continue; }
    if ((ch === '"' || ch === "'") && quote === null) { quote = ch; continue; }
    if (ch === quote) { quote = null; continue; }
    if (quote !== null) continue;
    if (segment.startsWith(op, i)) {
      if (op === '|' && segment[i + 1] === '|') { i++; continue; }
      parts.push(segment.slice(start, i));
      i += op.length - 1;
      start = i + 1;
    }
  }
  parts.push(segment.slice(start));
  return parts;
}

function stripUnquotedHashComments(rawScript: string, isWindowsShell = false, skipHashComments = false, isPwshShell = false): string {
  if (skipHashComments || !rawScript.includes('#')) return rawScript;
  let out = '';
  let lastCopied = 0;
  let quote: '"' | "'" | null = null;
  let escape = false;
  for (let i = 0; i < rawScript.length; i++) {
    const ch = rawScript[i];
    if (ch === undefined) continue;
    if (escape) { escape = false; continue; }
    if (isPwshShell && ch === '`' && quote !== "'") { escape = true; continue; }
    if (!isWindowsShell && ch === '\\' && quote !== "'") { escape = true; continue; }
    if ((ch === '"' || ch === "'") && quote === null) { quote = ch; continue; }
    if (ch === quote) { quote = null; continue; }
    if (quote === null && ((isPwshShell && ch === '<' && rawScript[i + 1] === '#') || ch === '#')) {
      const prev = i === 0 ? '\n' : (rawScript[i - 1] ?? '');
      if (i === 0 || /[\s;|&()]/.test(prev)) {
        const isBlock = ch === '<';
        const closeIdx = isBlock ? rawScript.indexOf('#>', i + 2) : rawScript.indexOf('\n', i + 1);
        out += rawScript.slice(lastCopied, i);
        i = closeIdx === -1 ? rawScript.length : (isBlock ? closeIdx + 1 : closeIdx);
        lastCopied = closeIdx === -1 ? rawScript.length : (isBlock ? closeIdx + 2 : closeIdx);
        continue;
      }
    }
  }
  return lastCopied === 0 ? rawScript : out + rawScript.slice(lastCopied);
}

const PRIOR_EARLY_EXIT_RE = /\b(?:set\s+(?:-[a-zA-Z]*[eu]|-o\s+(?:err_?exit|pipe_?fail|no_?unset))|setopt\s+(?:[a-z_]+\s+)*(?:err_?exit|pipe_?fail|no_?unset)|exit|return|throw)\b|\$ErrorActionPreference\s*=\s*['"]?Stop['"]?/i;

const findNonContinuedStmtEnd = (text: string, start: number, lineEnd: number, isWindowsShell: boolean, isPwshShell = false): number => {
  let end = lineEnd - 1;
  while (end >= start) {
    const c = text.charCodeAt(end);
    if (c !== 32 && c !== 9 && c !== 13) break;
    end--;
  }
  if (end < start) return -1;
  const lastCh = text.charCodeAt(end);
  const isCont = (!isWindowsShell && lastCh === 92) || (isPwshShell && lastCh === 96) || lastCh === 124 || (lastCh === 38 && end > start && text.charCodeAt(end - 1) === 38);
  return isCont ? -1 : end + 1;
};

function splitUnquotedStatements(rawScript: string, isWindowsShell = false, skipHashComments = false, isPwshShell = false): string[] {
  const commentFree = stripUnquotedHashComments(rawScript, isWindowsShell, skipHashComments, isPwshShell);
  const stmts: string[] = [];
  let quote: '"' | "'" | null = null;
  let escape = false;
  let start = 0;
  for (let i = 0; i < commentFree.length; i++) {
    const ch = commentFree[i];
    if (escape) { escape = false; continue; }
    if (((!isWindowsShell && ch === '\\') || (isPwshShell && ch === '`')) && quote !== "'") { escape = true; continue; }
    if ((ch === '"' || ch === "'") && quote === null) { quote = ch; continue; }
    if (ch === quote) { quote = null; continue; }
    if (quote !== null) continue;
    if (ch === ';') {
      const piece = commentFree.slice(start, i).trim();
      if (piece.length > 0) stmts.push(piece);
      start = i + 1;
    } else if (ch === '\n') {
      const stmtEnd = findNonContinuedStmtEnd(commentFree, start, i, isWindowsShell, isPwshShell);
      if (stmtEnd !== -1) {
        const piece = commentFree.slice(start, stmtEnd).trim();
        if (piece.length > 0) stmts.push(piece);
        start = i + 1;
      }
    } else if (ch === '&') {
      const prev = commentFree[i - 1];
      const next = commentFree[i + 1];
      if (prev !== '&' && next !== '&' && prev !== '>' && prev !== '<' && next !== '>') {
        const piece = commentFree.slice(start, i).trim();
        if (piece.length > 0) stmts.push(piece);
        start = i + 1;
      }
    }
  }
  const last = commentFree.slice(start).trim();
  if (last.length > 0) stmts.push(last);
  return stmts;
}

// [INVARIANT]: Fail closed (`''`) on `||`, non-benign `&&` prefixes, `PRIOR_EARLY_EXIT_RE`, or `implicitStopOnError` prior commands so an earlier exit `1` is never healed as a final-segment miss.
function extractFinalShellSegment(rawScript: string, isWindowsShell = false, implicitStopOnError = false, skipHashComments = false, isPwshShell = false): string {
  const stmts = splitUnquotedStatements(rawScript, isWindowsShell, skipHashComments, isPwshShell);
  if (stmts.length > 1) {
    const prior = stmts.slice(0, -1);
    if (prior.some(stmt => PRIOR_EARLY_EXIT_RE.test(stmt) || (implicitStopOnError && !BENIGN_AND_SETUP_RE.test(stmt.trim())))) {
      return '';
    }
  }
  const lastStmt = stmts[stmts.length - 1] ?? '';
  if (lastStmt.length === 0) return '';
  const orParts = splitUnquotedOperators(lastStmt, '||', isWindowsShell, isPwshShell);
  if (orParts.length > 1) return '';
  const activeBranch = (orParts[0] ?? '').trim();
  const andParts = splitUnquotedOperators(activeBranch, '&&', isWindowsShell, isPwshShell);
  for (let i = 0; i < andParts.length - 1; i++) {
    const prefix = (andParts[i] ?? '').trim();
    if (PRIOR_EARLY_EXIT_RE.test(prefix) || !BENIGN_AND_SETUP_RE.test(prefix)) return '';
  }
  const finalChain = (andParts[andParts.length - 1] ?? '').trim();
  const pipeParts = splitUnquotedOperators(finalChain, '|', isWindowsShell, isPwshShell);
  return (pipeParts[pipeParts.length - 1] ?? '').trim();
}

const POSIX_SHORT_EU_RE = /^-[a-df-tv-zA-Z]*[eu]/;
const POSIX_SHORT_O_CLUSTER_RE = /^-[a-np-zA-NP-Z]*[oO][a-zA-Z]*$/;
const POSIX_SIGNED_O_CLUSTER_RE = /^[-+][a-np-zA-NP-Z]*[oO][a-zA-Z]*$/;
const POSIX_STRICT_OPTION_RE = /^(?:err_?exit|pipe_?fail|no_?unset)$/i;
const POSIX_SHORT_C_CLUSTER_RE = /^-[a-bd-zA-Z]*c[a-zA-Z]*$/;
const POSIX_WRAPPER_SHELLS = new Set(['bash', 'bash.exe', 'sh', 'sh.exe', 'zsh', 'zsh.exe']);
const WIN_PWSH_SHELLS = new Set(['pwsh', 'pwsh.exe', 'powershell', 'powershell.exe', 'ps1']);
const PWSH_WRAPPER_VALUE_FLAGS = new Set([
  '-executionpolicy', '-ep', '-workingdirectory', '-wd', '-inputformat', '-if',
  '-outputformat', '-of', '-configurationname', '-settingsfile', '-custompipename',
  '-windowstyle', '-w',
]);
const PWSH_VERSION_VAL_RE = /^\d+(?:\.\d+)*$/;
const WSL_VALUE_FLAGS = new Set(['-d', '--distribution', '-u', '--user', '--cd', '--shell-type']);

function extractPosixShellScriptText(args: readonly string[]): string | null {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === undefined || a === '--') return null;
    if (POSIX_SHORT_EU_RE.test(a) && !a.startsWith('--')) return null;
    if (a.startsWith('-') && !a.startsWith('--') && POSIX_SHORT_O_CLUSTER_RE.test(a) && a.includes('c')) {
      if (a.includes('o') && POSIX_STRICT_OPTION_RE.test(args[i + 1] ?? '')) return null;
      return args[i + 2] ?? '';
    }
    if (POSIX_SIGNED_O_CLUSTER_RE.test(a)) {
      if (a.startsWith('-') && a.includes('o') && POSIX_STRICT_OPTION_RE.test(args[i + 1] ?? '')) return null;
      i += 1;
      continue;
    }
    if (a === '-c' || (a.startsWith('-') && !a.startsWith('--') && POSIX_SHORT_C_CLUSTER_RE.test(a))) {
      return args[i + 1] ?? '';
    }
    if (!a.startsWith('-') && !a.startsWith('+')) return null;
  }
  return null;
}

function extractPwshScriptText(args: readonly string[]): string | null {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === undefined) continue;
    const low = a.toLowerCase();
    const colonIdx = low.indexOf(':');
    const head = colonIdx === -1 ? low : low.slice(0, colonIdx);
    if (head === '--' || head === '-f' || head === '-file' || head === '-ec' || head === '-encodedcommand' || head === '-en') {
      return null;
    }
    if (colonIdx === -1 && head === '-version' && PWSH_VERSION_VAL_RE.test(args[i + 1] ?? '')) { i += 1; continue; }
    if (colonIdx === -1 && PWSH_WRAPPER_VALUE_FLAGS.has(head)) { i += 1; continue; }
    if (head === '-c' || head === '-command') {
      const rest = args.slice(i + 1).join(' ');
      if (colonIdx === -1) return rest;
      const inline = a.slice(colonIdx + 1);
      return rest.length > 0 ? `${inline} ${rest}` : inline;
    }
    if (!a.startsWith('-')) return null;
  }
  return null;
}

function extractWslInnerTokens(args: readonly string[]): string[] {
  const tokens: string[] = [];
  let afterExecOrDd = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === undefined) continue;
    if (afterExecOrDd) { tokens.push(a); continue; }
    const low = a.toLowerCase();
    if (low === '--' || low === '-e' || low === '--exec') { afterExecOrDd = true; continue; }
    if (WSL_VALUE_FLAGS.has(low)) { i += 1; continue; }
    if (a.startsWith('-')) continue;
    tokens.push(...args.slice(i));
    break;
  }
  return tokens;
}

function extractWrapperFinalTokens(cmd: string, args: readonly string[]): { tool: string; args: string[] } | null {
  if (cmd === 'wsl' || cmd === 'wsl.exe') {
    const inner = extractWslInnerTokens(args);
    const first = inner[0];
    if (first === undefined) return null;
    const innerBase = commandBasename(first);
    if (POSIX_WRAPPER_SHELLS.has(innerBase)) {
      const innerScript = extractPosixShellScriptText(inner.slice(1));
      if (innerScript === null) return null;
      const tokens = splitUnquotedTokens(extractFinalShellSegment(innerScript, false), false);
      const rawTool = tokens[0];
      return rawTool !== undefined ? { tool: commandBasename(rawTool), args: tokens.slice(1) } : null;
    }
    return { tool: innerBase, args: inner.slice(1) };
  }
  const isWinShell = cmd === 'cmd' || cmd === 'cmd.exe' || WIN_PWSH_SHELLS.has(cmd);
  const isCmdShell = cmd === 'cmd' || cmd === 'cmd.exe';
  let scriptText: string | null = null;
  if (POSIX_WRAPPER_SHELLS.has(cmd)) {
    scriptText = extractPosixShellScriptText(args);
  } else if (cmd === 'cmd' || cmd === 'cmd.exe') {
    const cIdx = args.findIndex(a => a.toLowerCase() === '/c');
    const preCmdInvalid = cIdx > 0 && args.slice(0, cIdx).some(a => !a.startsWith('/') || a.toLowerCase() === '/k');
    if (cIdx !== -1 && !preCmdInvalid) scriptText = args.slice(cIdx + 1).join(' ');
  } else if (WIN_PWSH_SHELLS.has(cmd)) {
    scriptText = extractPwshScriptText(args);
  }
  if (scriptText === null) return null;
  const isPwshCmd = WIN_PWSH_SHELLS.has(cmd);
  const tokens = splitUnquotedTokens(extractFinalShellSegment(scriptText, isWinShell, isPwshCmd, isCmdShell, isPwshCmd), isWinShell, isPwshCmd);
  const rawTool = tokens[0];
  return rawTool !== undefined ? { tool: commandBasename(rawTool), args: tokens.slice(1) } : null;
}

export function findGitSubcommand(args: readonly string[]): { sub: string; idx: number } | null {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === undefined || arg === '--') return null;
    if (GIT_GLOBAL_VALUE_FLAGS.has(arg)) { i++; continue; }
    if (arg.startsWith('-')) continue;
    return { sub: arg.toLowerCase(), idx: i };
  }
  return null;
}

export function extractFinalTokensFromPayload(payload: ExecPayload): { tool: string; args: string[] } | null {
  if (payload.type === 'eval') {
    const rawInterp = (payload.interpreter ?? (payload.target === 'wsl2' ? 'bash' : 'bun')).toLowerCase();
    const rawBase = path.basename(rawInterp);
    const baseInterp = payload.target === 'wsl2' && (rawBase === 'ps1' || rawBase === 'bat') ? 'bash' : rawBase;
    if (!SHELL_EVAL_INTERPRETERS.has(baseInterp)) return null;
    const isPwshEval = WIN_PWSH_SHELLS.has(baseInterp);
    const isCmdShell = baseInterp === 'cmd' || baseInterp === 'cmd.exe' || baseInterp === 'bat';
    const isWinShell = isCmdShell || isPwshEval;
    const tokens = splitUnquotedTokens(extractFinalShellSegment(payload.code, isWinShell, isPwshEval, isCmdShell, isPwshEval), isWinShell, isPwshEval);
    if (tokens.length === 0) return null;
    const rawTool = tokens[0] ?? '';
    return { tool: commandBasename(rawTool), args: tokens.slice(1) };
  }
  if (payload.type !== 'command') return null;
  const cmd = commandBasename(payload.command);
  const args = payload.args ?? [];
  if (WRAPPER_BASENAMES.has(cmd)) return extractWrapperFinalTokens(cmd, args);
  return { tool: cmd, args };
}
