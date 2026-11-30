// @ts-nocheck
import fs from 'node:fs';
import path from 'node:path';
import { convertToWindowsPath, convertToWslPath } from '../command-utils.js';
import { hasUnsafeWin32PathSyntax } from '../path-safety.js';
import { emitInterceptBanner } from '../utils.js';
import { handleFindInterception } from './search-interceptor.js';
import { stripExeForWsl } from './system-command-context.js';
import type { ExecutionContext } from './types.js';

const WRAPPER_SHELL_SET: ReadonlySet<string> = new Set(['sh', 'bash', 'pwsh', 'powershell', 'cmd']);
const WINDOWS_LIST_CMD_SET: ReadonlySet<string> = new Set(['dir', 'get-childitem', 'gci']);
const LIST_VALUE_FLAG_SET: ReadonlySet<string> = new Set(['-depth', '-filter', '-include', '-exclude']);
const WINDOWS_RECURSE_FLAG_SET: ReadonlySet<string> = new Set(['-recurse', '-r', '/s']);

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

function isListValueFlag(arg: string, isWindowsListCmd: boolean): boolean {
  return isWindowsListCmd && LIST_VALUE_FLAG_SET.has(arg.toLowerCase());
}

function rewriteListFilterToFind(ctx: ExecutionContext, isWindowsListCmd: boolean): boolean {
  const ddIdx = ctx.args.indexOf('--');
  const limit = ddIdx === -1 ? ctx.args.length : ddIdx;
  let filterIdx = -1;
  for (let i = 0; i < limit; i++) {
    const low = (ctx.args[i] ?? '').toLowerCase();
    if (low === '-filter' || low === '-include' || low.startsWith('-filter:') || low.startsWith('-include:')) {
      filterIdx = i;
      break;
    }
  }
  if (filterIdx === -1) return false;
  const rawFlag = ctx.args[filterIdx] ?? '';
  const colonIdx = rawFlag.indexOf(':');
  const skipNextToken = colonIdx === -1;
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

function collectListPositionals(args: readonly string[], isWindowsListCmd: boolean): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === undefined) continue;
    if (arg === '--') {
      out.push(...args.slice(i + 1));
      break;
    }
    if (isListValueFlag(arg, isWindowsListCmd)) { i++; continue; }
    if (!arg.startsWith('-') && !isWinSwitch(arg, isWindowsListCmd)) out.push(arg);
  }
  return out;
}

function findInlineListPathTarget(args: readonly string[], isWindowsListCmd: boolean): string | null {
  if (!isWindowsListCmd) return null;
  for (const arg of args) {
    if (arg === '--') break;
    if (arg.toLowerCase().startsWith('-path:')) {
      const val = arg.slice('-path:'.length);
      if (val.length > 0) return convertToWslPath(val);
    }
  }
  return null;
}

function rewriteRecursiveListToFind(ctx: ExecutionContext, isWindowsListCmd: boolean): boolean {
  if (!hasRecurseFlag(ctx.args, isWindowsListCmd)) return false;
  const patternArg = collectListPositionals(ctx.args, isWindowsListCmd)[0];
  if (patternArg === undefined) return false;
  const located = splitPatternPath(patternArg);
  if (located.targetPath === '.' && !located.pattern.includes('/') && !located.pattern.includes('\\')) {
    const inlineTarget = findInlineListPathTarget(ctx.args, isWindowsListCmd);
    if (inlineTarget !== null) located.targetPath = inlineTarget;
  }
  if (located.pattern.length === 0 || located.pattern === '.' || located.pattern === '..') return false;
  const isGlobPattern = /[*?[\]]/.test(located.pattern);
  const isCandidateDirFilePattern = !isGlobPattern && isWindowsListCmd && !located.pattern.startsWith('.') && /\.[a-zA-Z0-9_-]+$/.test(located.pattern);
  if (!isGlobPattern && !isCandidateDirFilePattern) return false;
  if (!isGlobPattern) {
    const isWin32 = process.platform === 'win32';
    const hostPattern = isWin32 && /^\/mnt\/[a-zA-Z](?:\/|$)/i.test(patternArg) ? convertToWindowsPath(patternArg) : patternArg;
    const rawCwd = ctx.payload.cwd ?? ctx.cwd ?? process.cwd();
    const hostCwd = isWin32 && /^\/mnt\/[a-zA-Z](?:\/|$)/i.test(rawCwd) ? convertToWindowsPath(rawCwd) : rawCwd;
    const isWinNonHostPath = (val: string): boolean =>
      process.platform === 'win32' && (val.startsWith('/') || val.startsWith('~'));
    const hasUnsafeProbePath = hasUnsafeWin32PathSyntax(hostPattern) || hasUnsafeWin32PathSyntax(hostCwd);
    const resolvedProbe = hasUnsafeProbePath ? '' : path.resolve(hostCwd, hostPattern);
    const isExistingDir = !hasUnsafeProbePath
      && !hasUnsafeWin32PathSyntax(resolvedProbe)
      && !(isWinNonHostPath(hostPattern) || isWinNonHostPath(hostCwd))
      && fs.statSync(resolvedProbe, { throwIfNoEntry: false })?.isDirectory() === true;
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
  const newArgs = [targetPath];
  if (limitDepth) newArgs.push('-maxdepth', '1');
  if (preDd.some(arg => arg.toLowerCase() === '-file')) newArgs.push('-type', 'f');
  if (preDd.some(arg => arg.toLowerCase() === '-directory')) newArgs.push('-type', 'd');
  newArgs.push('-name', pattern);
  ctx.args = newArgs;
  if (ctx.payload.type === 'command') ctx.payload.args = newArgs;
  handleFindInterception(ctx);
}

function hasRecurseFlag(args: string[], isWindowsListCmd: boolean): boolean {
  for (const arg of args) {
    if (arg === '--') break;
    if (isWindowsListCmd ? WINDOWS_RECURSE_FLAG_SET.has(arg.toLowerCase()) : (arg === '-R' || arg === '--recursive')) return true;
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
    if (isListValueFlag(arg, isWindowsListCmd)) { i++; continue; }
    if (isWindowsListCmd && arg.toLowerCase().startsWith('-path:')) {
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
      const tail = args.slice(i + 1).map(tok => (tok.startsWith('-') ? tok : convertToWslPath(tok)));
      if (cleanedArgs === null) {
        if (tail.every((tok, idx) => tok === args[i + 1 + idx])) return args;
        cleanedArgs = args.slice(0, i);
      }
      cleanedArgs.push('--', ...tail);
      break;
    }
    const translated = translateListFlag(arg.toLowerCase(), args, i, isWindowsListCmd);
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

function translateListFlag(lower: string, args: string[], index: number, isWindowsListCmd: boolean): { consumeNext: boolean; outputs: string[] } | null {
  if (lower === '-path' || lower === '-path:') return { consumeNext: false, outputs: [] };
  if (lower.startsWith('-path:')) {
    const rawVal = (args[index] ?? '').slice('-path:'.length);
    return { consumeNext: false, outputs: rawVal.length > 0 ? [convertToWslPath(rawVal)] : [] };
  }
  if (lower === '-depth' || lower === '-depth:') {
    const next = args[index + 1];
    return { consumeNext: next !== undefined && /^\d+$/.test(next), outputs: [] };
  }
  if (lower.startsWith('-depth:') || lower.startsWith('-filter:') || lower.startsWith('-include:') || lower.startsWith('-exclude:')) {
    return { consumeNext: false, outputs: [] };
  }
  if (lower === '-filter' || lower === '-include' || lower === '-exclude') return { consumeNext: true, outputs: [] };
  if (lower === '-recurse' || (isWindowsListCmd && lower === '/s')) return { consumeNext: false, outputs: ['-R'] };
  if (isWindowsListCmd && lower === '/b') return { consumeNext: false, outputs: ['-1'] };
  if (lower === '-file' || lower === '-directory' || (isWindowsListCmd && (lower === '/ad' || lower === '/a:d'))) {
    return { consumeNext: false, outputs: [] };
  }
  if (isWindowsListCmd && WIN_A_SWITCH_RE.test(lower)) {
    return { consumeNext: false, outputs: WIN_UNNEGATED_H_RE.test(lower.slice(2)) ? ['-a'] : [] };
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
  const outputs: string[] = [];
  if (lower.includes('d')) outputs.push('-t');
  if (lower.includes('s')) outputs.push('-S');
  return { consumeNext: false, outputs };
}
