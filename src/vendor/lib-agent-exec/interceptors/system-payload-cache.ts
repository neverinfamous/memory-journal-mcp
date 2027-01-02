// @ts-nocheck
/** [INTENT]: Per-payload WeakMap caches for eval code classification, ShellProgramIR, and script bodies. */
import path from 'node:path';
import type { ExecPayload } from '../schema.js';
import { convertToWindowsPath } from '../command-utils.js';
import { classifyEvalCodeCached, getCachedEvalClassificationSpans, isJavaScriptOrTypeScriptCode, isPowerShellCode, isPythonCode } from '../eval-healer.js';
import { hasUnsafeWin32PathSyntax, readSmallNoFollowFile } from '../path-safety.js';
import { buildNonCodeSpans } from '../quote-spans.js';
import { type ShellProgramIR, parseShellProgram } from '../shell-ir/shell-parser.js';
import { stripPosixLineContinuations, stripPwshLineContinuations } from '../shell-ir/shell-heredoc.js';

export type PayloadSpans = NonNullable<Parameters<typeof isJavaScriptOrTypeScriptCode>[1]>;
const PS_SHELL_SPAN_DELIM_RE = /['"`#/]/;

export interface EvalCodeFlags {
  code: string;
  isShell?: boolean;
  isJs?: boolean;
  isPy?: boolean;
  isPwsh?: boolean;
  psShellSpans?: PayloadSpans;
  jsSpans?: PayloadSpans;
  shellCommentSpans?: PayloadSpans;
  detectedAlias?: string | null;
  checkedSearchExecPwsh?: boolean;
  checkedSearchExecRaw?: string;
  checkedSearchExecNorm?: string | undefined;
}

interface PayloadShellIrCacheEntry {
  body: string;
  isPwsh: boolean;
  normalizeVariables: boolean;
  ir: ShellProgramIR;
}

const EVAL_CODE_FLAGS_BY_PAYLOAD = new WeakMap<ExecPayload, EvalCodeFlags>();
const PAYLOAD_SHELL_IR_CACHE = new WeakMap<ExecPayload, PayloadShellIrCacheEntry[]>();
const SCRIPT_BODY_BY_PAYLOAD = new WeakMap<ExecPayload, { key: string; body: string | null }>();

const normalizeSearchExecCode = (code: string, isPwsh: boolean): string => (
  isPwsh
    ? (code.includes('`') ? stripPwshLineContinuations(code) : code)
    : (code.includes('\\') ? stripPosixLineContinuations(code) : code)
);

export function getEvalCodeFlagsSlot(payload: ExecPayload, code: string): EvalCodeFlags {
  let slot = EVAL_CODE_FLAGS_BY_PAYLOAD.get(payload);
  if (slot === undefined || slot.code !== code) {
    slot = { code };
    EVAL_CODE_FLAGS_BY_PAYLOAD.set(payload, slot);
  }
  return slot;
}

export function getOrBuildPsShellSpans(slot: EvalCodeFlags, code: string): PayloadSpans {
  if (slot.psShellSpans !== undefined) return slot.psShellSpans;
  if (!PS_SHELL_SPAN_DELIM_RE.test(code)) return (slot.psShellSpans = []);
  return (slot.psShellSpans = buildNonCodeSpans(code, {
    includeHashComments: true,
    includeSlashComments: true,
    includeRegexLiterals: false,
  }));
}

export function getOrBuildShellCommentSpans(slot: EvalCodeFlags, content: string): PayloadSpans {
  if (slot.shellCommentSpans !== undefined) return slot.shellCommentSpans;
  if (slot.psShellSpans !== undefined && !content.includes('//') && !content.includes('/*')) {
    return (slot.shellCommentSpans = slot.psShellSpans);
  }
  return (slot.shellCommentSpans = buildNonCodeSpans(content, {
    includeHashComments: true,
    includeSlashComments: false,
    includeRegexLiterals: false,
  }));
}

export function getCachedPayloadShellIr(
  payload: ExecPayload,
  body: string,
  isPwsh: boolean,
  lineContinuationsStripped = false,
  normalizeVariables = true,
): ShellProgramIR {
  let cache = PAYLOAD_SHELL_IR_CACHE.get(payload);
  if (cache === undefined) {
    cache = [];
    PAYLOAD_SHELL_IR_CACHE.set(payload, cache);
  }
  const effBody = lineContinuationsStripped ? body : normalizeSearchExecCode(body, isPwsh);
  for (const entry of cache) {
    if (entry.isPwsh === isPwsh && entry.normalizeVariables === normalizeVariables && entry.body === effBody) {
      return entry.ir;
    }
  }
  const ir = parseShellProgram(effBody, isPwsh ? 'pwsh' : 'posix', { lineContinuationsStripped: true, normalizeVariables });
  if (cache.length < 24) cache.push({ body: effBody, isPwsh, normalizeVariables, ir });
  return ir;
}

export function markEvalSearchExecChecked(payload: ExecPayload, code: string, isPwsh: boolean): void {
  const slot = getEvalCodeFlagsSlot(payload, code);
  slot.checkedSearchExecPwsh = isPwsh;
  slot.checkedSearchExecRaw = code;
  const norm = normalizeSearchExecCode(code, isPwsh);
  slot.checkedSearchExecNorm = norm === code ? undefined : norm;
}

export function isEvalSearchExecChecked(payload: ExecPayload, code: string, isPwsh: boolean, rawCode?: string): boolean {
  const slot = EVAL_CODE_FLAGS_BY_PAYLOAD.get(payload);
  if (slot === undefined || slot.checkedSearchExecRaw === undefined || slot.checkedSearchExecPwsh !== isPwsh) return false;
  const expectedRaw = rawCode ?? code;
  if (slot.code !== expectedRaw && (rawCode !== undefined || normalizeSearchExecCode(slot.code, isPwsh) !== code)) return false;
  if (slot.checkedSearchExecRaw === code || slot.checkedSearchExecNorm === code) return true;
  const norm = normalizeSearchExecCode(code, isPwsh);
  return norm !== code && slot.checkedSearchExecNorm === norm;
}

export function isCachedShellCommandScript(payload: ExecPayload, code: string): boolean {
  const slot = getEvalCodeFlagsSlot(payload, code);
  if (slot.isShell !== undefined) return slot.isShell;
  const cls = classifyEvalCodeCached(payload, code, slot.psShellSpans);
  slot.isShell = cls.isShell;
  if (slot.psShellSpans === undefined) {
    const cachedSpans = getCachedEvalClassificationSpans(payload, code);
    if (cachedSpans !== undefined) slot.psShellSpans = cachedSpans;
  }
  if (!cls.isShell) {
    slot.isPwsh ??= cls.isPs;
    slot.isJs ??= cls.isJs;
    slot.isPy ??= cls.isPy;
  }
  return cls.isShell;
}

export function isCachedJsOrTsCode(
  payload: ExecPayload,
  code: string,
  precomputedSpans?: Parameters<typeof isJavaScriptOrTypeScriptCode>[1],
): boolean {
  const slot = getEvalCodeFlagsSlot(payload, code);
  if (slot.isJs !== undefined) return slot.isJs;
  if (precomputedSpans !== undefined) slot.jsSpans ??= precomputedSpans;
  return (slot.isJs = isJavaScriptOrTypeScriptCode(code, slot.jsSpans));
}

export function isCachedPythonCode(payload: ExecPayload, code: string): boolean {
  const slot = getEvalCodeFlagsSlot(payload, code);
  return (slot.isPy ??= isPythonCode(code));
}

export function isCachedPowerShellCode(payload: ExecPayload, code: string): boolean {
  const slot = getEvalCodeFlagsSlot(payload, code);
  if (slot.isPwsh !== undefined) return slot.isPwsh;
  if (!code.includes('-') && !code.includes('$')) {
    slot.isPwsh = false;
    return false;
  }
  return (slot.isPwsh = isPowerShellCode(code, getOrBuildPsShellSpans(slot, code)));
}

function normalizeWinPathIfMnt(p: string): string {
  return process.platform === 'win32' && /^\/mnt\/[a-zA-Z](?:\/|$)/i.test(p) ? convertToWindowsPath(p) : p;
}

export function getCachedPayloadScriptBody(payload: ExecPayload, key: string): string | null | undefined {
  const cached = SCRIPT_BODY_BY_PAYLOAD.get(payload);
  return cached !== undefined && cached.key === key ? cached.body : undefined;
}

export function setCachedPayloadScriptBody(payload: ExecPayload, key: string, body: string | null): void {
  SCRIPT_BODY_BY_PAYLOAD.set(payload, { key, body });
}

// [BOUNDARY]: Rejects non-host POSIX paths on Win32, unsafe Win32 syntax, symlinks, and scripts exceeding 512 KiB.
export function readCachedScriptFile(
  payload: Extract<ExecPayload, { type: 'script' }>,
  baseCwd?: string,
): string | null {
  if (typeof payload.scriptPath !== 'string') return null;
  if (process.platform === 'win32' && payload.scriptPath.startsWith('~')) return null;
  const normScript = normalizeWinPathIfMnt(payload.scriptPath);
  if (process.platform === 'win32' && normScript.startsWith('/')) return null;
  if (process.platform === 'win32' && typeof payload.cwd === 'string' && payload.cwd.startsWith('~')) return null;
  const normPayloadCwd = payload.cwd !== undefined && payload.cwd.length > 0 ? normalizeWinPathIfMnt(payload.cwd) : undefined;
  if (process.platform === 'win32' && normPayloadCwd !== undefined && normPayloadCwd.startsWith('/')) return null;
  let rawCwd: string;
  if (normPayloadCwd !== undefined) {
    rawCwd = normPayloadCwd;
  } else if (baseCwd !== undefined && baseCwd.length > 0) {
    if (process.platform === 'win32' && baseCwd.startsWith('~')) return null;
    const normBaseCwd = normalizeWinPathIfMnt(baseCwd);
    if (process.platform === 'win32' && normBaseCwd.startsWith('/')) return null;
    rawCwd = normBaseCwd;
  } else {
    rawCwd = process.cwd();
  }
  if (hasUnsafeWin32PathSyntax(normScript) || hasUnsafeWin32PathSyntax(rawCwd)) return null;
  const resolved = path.resolve(rawCwd, normScript);
  if (hasUnsafeWin32PathSyntax(resolved)) return null;
  const cached = getCachedPayloadScriptBody(payload, resolved);
  if (cached !== undefined) return cached;
  const body = readSmallNoFollowFile(resolved, 512 * 1024);
  setCachedPayloadScriptBody(payload, resolved, body);
  return body;
}
