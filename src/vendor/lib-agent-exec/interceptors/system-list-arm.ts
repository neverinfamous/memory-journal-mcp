// @ts-nocheck
import { convertToWslPath } from '../command-utils.js';
import { emitInterceptBanner } from '../utils.js';
import { handleFindInterception } from './search-interceptor.js';
import { statPathKindOnDisk } from './search-path-utils.js';
import { stripExeForWsl } from './system-command-context.js';
import type { ExecutionContext } from './types.js';

const WRAPPER_SHELL_SET: ReadonlySet<string> = new Set(['sh', 'bash', 'pwsh', 'powershell', 'cmd']);
const WINDOWS_LIST_CMD_SET: ReadonlySet<string> = new Set(['dir', 'get-childitem', 'gci']);
const LIST_VALUE_FLAG_SET: ReadonlySet<string> = new Set(['-depth', '-filter', '-include', '-exclude']);
const WINDOWS_RECURSE_FLAG_SET: ReadonlySet<string> = new Set(['-recurse', '-r', '/s']);

// [SIDE-EFFECT]: Switches `target` to `wsl2` and translates filtered/recursive listings or Windows switches to `find`/`ls` flags.
export function handleListArm(ctx: ExecutionContext, cmd: string, cmdBasename: string): void {
  if (isWrapperShell(cmd)) return;
  if (process.platform === 'win32' && ctx.payload.target !== 'wsl2') {
    ctx.payload.target = 'wsl2';
    emitInterceptBanner(`\n   💡 AGENT INTERCEPT: '${cmdBasename}' directory listing command detected. Switching execution target to WSL2... (Frictionless Recovery)`);
  }
  const cleanBase = cmdBasename.toLowerCase().replace(/\.exe$/, '');
  const isWindowsListCmd = WINDOWS_LIST_CMD_SET.has(cleanBase);
  if (rewriteListFilterToFind(ctx, isWindowsListCmd)) return;
  if (rewriteRecursiveListToFind(ctx, isWindowsListCmd)) return;
  renameDirToLs(ctx, isWindowsListCmd);
  ctx.args = cleanWindowsListArgs(ctx.args, isWindowsListCmd);
  if (ctx.payload.type === 'command') ctx.payload.args = ctx.args;
}

function isWrapperShell(cmd: string): boolean {
  return WRAPPER_SHELL_SET.has(cmd);
}

function isListValueFlag(arg: string): boolean {
  return LIST_VALUE_FLAG_SET.has(arg.toLowerCase());
}

function rewriteListFilterToFind(ctx: ExecutionContext, isWindowsListCmd: boolean): boolean {
  const ddIdx = ctx.args.indexOf('--');
  const limit = ddIdx === -1 ? ctx.args.length : ddIdx;
  let filterIdx = -1;
  for (let i = 0; i < limit; i++) {
    const raw = ctx.args[i] ?? '';
    const low = raw.toLowerCase();
    if (low === '-filter' || low === '-include' || low.startsWith('-filter:') || low.startsWith('-include:')) {
      filterIdx = i;
      break;
    }
    if (low === '-exclude' || low === '-depth' || low === '-path') { i++; continue; }
  }
  if (filterIdx === -1) return false;
  const rawFlag = ctx.args[filterIdx] ?? '';
  const colonIdx = rawFlag.indexOf(':');
  const skipNextToken = colonIdx === -1;
  if (skipNextToken && filterIdx + 1 >= limit) return false;
  const pattern = skipNextToken ? ctx.args[filterIdx + 1] : rawFlag.slice(colonIdx + 1);
  if (pattern === undefined || pattern.length === 0) return false;
  applyFindRewrite(ctx, findListTargetPath(ctx.args, filterIdx, isWindowsListCmd, skipNextToken), pattern, !hasRecurseFlag(ctx.args, isWindowsListCmd));
  return true;
}

const WIN_LIST_SWITCH_RE = /^\/(?:[sSbBwWpPqQcC4]|[aA](?::[dhrsalio-]+|(?:-?[dhrsalio]){1,3})?|[oO](?::[nesdg-]+|(?:-?[nesdg]){1,3})?)$/;
const WIN_A_SWITCH_RE = /^\/a(?::[dhrsalio-]+|(?:-?[dhrsalio]){1,3})?$/;
const WIN_UNNEGATED_H_RE = /(?<!-)h/;
const WIN_O_SWITCH_RE = /^\/o(?::[nesdg-]+|(?:-?[nesdg]){1,3})?$/;

function isWinSwitch(arg: string, isWindowsListCmd: boolean): boolean {
  if (!isWindowsListCmd) return false;
  return WIN_LIST_SWITCH_RE.test(arg);
}

function parseListDepthArg(args: readonly string[]): number | null {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === undefined || arg === '--') break;
    const low = arg.toLowerCase();
    if (low !== '-depth' && (isListValueFlag(arg) || low === '-path')) { i++; continue; }
    if (low === '-depth') {
      const next = args[i + 1];
      if (next !== undefined && DIGITS_ONLY_RE.test(next)) {
        const parsed = Number(next);
        if (Number.isSafeInteger(parsed)) return parsed;
      }
      i++;
      continue;
    }
    if (low.startsWith('-depth:')) {
      const raw = low.slice('-depth:'.length);
      if (DIGITS_ONLY_RE.test(raw)) {
        const parsed = Number(raw);
        if (Number.isSafeInteger(parsed)) return parsed;
      }
    }
  }
  return null;
}

function collectListPositionals(args: readonly string[], isWindowsListCmd: boolean): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === undefined) continue;
    if (arg === '--') {
      out.push(...args.slice(i + 1));
      break;
    }
    if (isListValueFlag(arg) || arg.toLowerCase() === '-path') { i++; continue; }
    if (!arg.startsWith('-') && !isWinSwitch(arg, isWindowsListCmd)) out.push(arg);
  }
  return out;
}

function findInlineListPathTarget(args: readonly string[]): string | null {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === undefined || arg === '--') break;
    const low = arg.toLowerCase();
    if (low === '-path') {
      const next = args[i + 1];
      if (next === '--') break;
      if (next !== undefined && next.length > 0) return convertToWslPath(next);
      i++;
      continue;
    }
    if (low.startsWith('-path:')) {
      const val = arg.slice('-path:'.length);
      if (val.length > 0) return convertToWslPath(val);
    }
  }
  return null;
}

const LIST_MNT_ABS_RE = /^\/mnt\/[a-zA-Z](?:\/|$)/i;
const LIST_GLOB_CHAR_RE = /[*?[\]]/;
const LIST_FILE_EXT_RE = /\.[a-zA-Z0-9_-]+$/;

// [BOUNDARY]: Skips rewriting non-glob dotted names when statPathKindOnDisk confirms an existing host directory (ignoring non-host Win32 POSIX/~ paths).
function rewriteRecursiveListToFind(ctx: ExecutionContext, isWindowsListCmd: boolean): boolean {
  if (!hasRecurseFlag(ctx.args, isWindowsListCmd)) return false;
  const patternArg = collectListPositionals(ctx.args, isWindowsListCmd)[0];
  if (patternArg === undefined) return false;
  const located = splitPatternPath(patternArg);
  if (located.targetPath === '.' && !located.pattern.includes('/') && !located.pattern.includes('\\')) {
    const inlineTarget = findInlineListPathTarget(ctx.args);
    if (inlineTarget !== null) located.targetPath = inlineTarget;
  }
  if (located.pattern.length === 0 || located.pattern === '.' || located.pattern === '..') return false;
  const isGlobPattern = LIST_GLOB_CHAR_RE.test(located.pattern);
  const isCandidateDirFilePattern = !isGlobPattern && isWindowsListCmd && !located.pattern.startsWith('.') && LIST_FILE_EXT_RE.test(located.pattern);
  if (!isGlobPattern && !isCandidateDirFilePattern) return false;
  if (!isGlobPattern) {
    const rawCwd = ctx.payload.cwd !== undefined && ctx.payload.cwd.length > 0
      ? ctx.payload.cwd
      : (ctx.cwd !== undefined && ctx.cwd.length > 0 ? ctx.cwd : process.cwd());
    const isWinNonHostPath = (val: string): boolean =>
      process.platform === 'win32' && ((val.startsWith('/') && !LIST_MNT_ABS_RE.test(val)) || val.startsWith('~'));
    const isExistingDir = !isWinNonHostPath(patternArg)
      && !isWinNonHostPath(rawCwd)
      && statPathKindOnDisk(patternArg, rawCwd) === 'dir';
    if (isExistingDir) return false;
  }
  applyFindRewrite(ctx, located.targetPath, located.pattern, false);
  return true;
}

function applyFindRewrite(ctx: ExecutionContext, targetPath: string, pattern: string, limitDepth: boolean): void {
  if (ctx.payload.type === 'command') ctx.payload.command = 'find';
  ctx.cmdBasename = 'find';
  const ddIdx = ctx.args.indexOf('--');
  const preDd = ddIdx === -1 ? ctx.args : ctx.args.slice(0, ddIdx);
  const safeTarget = targetPath.startsWith('-') || targetPath === '!' || targetPath === '(' || targetPath === ')' || targetPath === ','
    ? `./${targetPath}`
    : targetPath;
  const newArgs = [safeTarget];
  const explicitDepth = parseListDepthArg(preDd);
  // [INVARIANT]: PowerShell -Depth N counts levels below target (-Depth 0 -> find -maxdepth 1).
  if (explicitDepth !== null && Number.isSafeInteger(explicitDepth + 1)) newArgs.push('-maxdepth', String(explicitDepth + 1));
  else if (limitDepth) newArgs.push('-maxdepth', '1');
  let hasFile = false;
  let hasDir = false;
  for (let i = 0; i < preDd.length; i++) {
    const raw = preDd[i] ?? '';
    const low = raw.toLowerCase();
    if (isListValueFlag(low) || low === '-path') { i++; continue; }
    if (low === '-file') hasFile = true;
    else if (low === '-directory') hasDir = true;
  }
  if (hasFile) newArgs.push('-type', 'f');
  if (hasDir) newArgs.push('-type', 'd');
  newArgs.push('-name', pattern);
  ctx.args = newArgs;
  if (ctx.payload.type === 'command') ctx.payload.args = newArgs;
  handleFindInterception(ctx);
}

function hasRecurseFlag(args: string[], isWindowsListCmd: boolean): boolean {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === undefined || arg === '--') break;
    const low = arg.toLowerCase();
    if (isListValueFlag(low) || low === '-path') { i++; continue; }
    if (isWindowsListCmd
      ? WINDOWS_RECURSE_FLAG_SET.has(low)
      : (arg === '-R' || arg === '--recursive' || low === '-recurse')) return true;
  }
  return false;
}

function findListTargetPath(args: string[], filterIdx: number, isWindowsListCmd: boolean, skipNextFilterVal = true): string {
  for (let i = 0; i < args.length; i++) {
    if (i === filterIdx || (skipNextFilterVal && i === filterIdx + 1)) continue;
    const arg = args[i];
    if (arg === undefined) continue;
    if (arg === '--') {
      const firstLiteral = args[i + 1];
      return firstLiteral !== undefined ? convertToWslPath(firstLiteral) : '.';
    }
    if (isListValueFlag(arg)) { i++; continue; }
    if (arg.toLowerCase() === '-path') {
      const next = args[i + 1];
      if (next === '--') continue;
      if (next !== undefined && next.length > 0) return convertToWslPath(next);
      i++;
      continue;
    }
    if (arg.toLowerCase().startsWith('-path:')) {
      const rawVal = arg.slice('-path:'.length);
      if (rawVal.length > 0) return convertToWslPath(rawVal);
      continue;
    }
    if (!arg.startsWith('-') && !isWinSwitch(arg, isWindowsListCmd)) return convertToWslPath(arg);
  }
  return '.';
}

function splitPatternPath(patternArg: string): { targetPath: string; pattern: string } {
  if (!patternArg.includes('/') && !patternArg.includes('\\')) {
    return { targetPath: '.', pattern: patternArg };
  }
  const lastSep = Math.max(patternArg.lastIndexOf('/'), patternArg.lastIndexOf('\\'));
  const dirPart = patternArg.substring(0, lastSep);
  const pattern = patternArg.substring(lastSep + 1);
  if (dirPart.length === 0) return { targetPath: '/', pattern };
  const normalizedDir = /^[a-zA-Z]:$/.test(dirPart) ? `${dirPart}/` : dirPart;
  return { targetPath: convertToWslPath(normalizedDir), pattern };
}

function renameDirToLs(ctx: ExecutionContext, isWindowsListCmd: boolean): void {
  if (isWindowsListCmd) {
    ctx.cmdBasename = 'ls';
    if (ctx.payload.type === 'command') ctx.payload.command = 'ls';
    return;
  }
  stripExeForWsl(ctx, true);
}

function cleanWindowsListArgs(args: string[], isWindowsListCmd: boolean): string[] {
  let cleanedArgs: string[] | null = null;
  let skipNext = false;
  for (let i = 0; i < args.length; i++) {
    if (skipNext) {
      skipNext = false;
      continue;
    }
    const arg = args[i];
    if (arg === undefined) continue;
    if (arg === '--') {
      if (cleanedArgs !== null) cleanedArgs.push('--');
      for (let j = i + 1; j < args.length; j++) {
        const tok = args[j];
        if (tok === undefined) continue;
        const converted = tok.startsWith('-') ? tok : convertToWslPath(tok);
        if (converted !== tok && cleanedArgs === null) {
          cleanedArgs = args.slice(0, j);
        }
        if (cleanedArgs !== null) cleanedArgs.push(converted);
      }
      break;
    }
    const translated = arg.startsWith('-') || (isWindowsListCmd && arg.startsWith('/'))
      ? translateListFlag(arg.toLowerCase(), args, i, isWindowsListCmd)
      : null;
    if (translated === null) {
      const converted = convertToWslPath(arg);
      if (converted !== arg && cleanedArgs === null) cleanedArgs = args.slice(0, i);
      if (cleanedArgs !== null) cleanedArgs.push(converted);
      continue;
    }
    if (cleanedArgs === null) cleanedArgs = args.slice(0, i);
    if (translated.consumeNext) skipNext = true;
    cleanedArgs.push(...translated.outputs);
  }
  return cleanedArgs ?? args;
}

const DIGITS_ONLY_RE = /^\d+$/;

function translateListFlag(lower: string, args: string[], index: number, isWindowsListCmd: boolean): { consumeNext: boolean; outputs: string[] } | null {
  if (lower === '-path' || lower === '-path:') return { consumeNext: false, outputs: [] };
  if (lower.startsWith('-path:')) {
    const rawVal = (args[index] ?? '').slice('-path:'.length);
    return { consumeNext: false, outputs: rawVal.length > 0 ? [convertToWslPath(rawVal)] : [] };
  }
  if (lower === '-depth' || lower === '-depth:') {
    const next = args[index + 1];
    return { consumeNext: next !== undefined && DIGITS_ONLY_RE.test(next), outputs: [] };
  }
  if (lower.startsWith('-depth:') || lower.startsWith('-filter:') || lower.startsWith('-include:') || lower.startsWith('-exclude:')) {
    return { consumeNext: false, outputs: [] };
  }
  if (lower === '-filter' || lower === '-include' || lower === '-exclude') return { consumeNext: true, outputs: [] };
  if (lower === '-recurse' || (isWindowsListCmd && (lower === '/s' || lower === '-r'))) return { consumeNext: false, outputs: ['-R'] };
  if (isWindowsListCmd && lower === '/b') return { consumeNext: false, outputs: ['-1'] };
  if (lower === '-file' || lower === '-directory' || (isWindowsListCmd && (lower === '/ad' || lower === '/a:d'))) {
    return { consumeNext: false, outputs: [] };
  }
  if (isWindowsListCmd && WIN_A_SWITCH_RE.test(lower)) {
    const spec = lower.slice(2);
    return { consumeNext: false, outputs: spec.length === 0 || WIN_UNNEGATED_H_RE.test(spec) ? ['-a'] : [] };
  }
  const orderFlag = isWindowsListCmd ? translateOrderFlag(lower) : null;
  if (orderFlag !== null) return orderFlag;
  if (isWindowsListCmd && (lower === '/w' || lower === '/p' || lower === '/q' || lower === '/c' || lower === '/4')) {
    return { consumeNext: false, outputs: [] };
  }
  if (lower === '-name') return { consumeNext: false, outputs: ['-1'] };
  if (lower === '-force' || lower === '-hidden') return { consumeNext: false, outputs: ['-a'] };
  if (lower === '-readonly') return { consumeNext: false, outputs: [] };
  return null;
}

function translateOrderFlag(lower: string): { consumeNext: boolean; outputs: string[] } | null {
  if (!WIN_O_SWITCH_RE.test(lower)) return null;
  const spec = lower.slice(2);
  const outputs: string[] = [];
  for (let i = 0; i < spec.length; i++) {
    const ch = spec[i];
    if (ch === ':' || ch === '-') continue;
    const negated = i > 0 && spec[i - 1] === '-';
    if (ch === 'd') outputs.push(negated ? '-t' : '-tr');
    else if (ch === 's') outputs.push(negated ? '-S' : '-Sr');
  }
  return { consumeNext: false, outputs };
}
