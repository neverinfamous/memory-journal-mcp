// @ts-nocheck
import path from 'node:path';
import { normalizeToolBasename } from '../argv/tool-specs.js';
import type { ExecPayload } from '../schema.js';
import { convertToWindowsPath } from '../command-utils.js';
import { classifyEvalCodeCached, getCachedEvalClassificationSpans, isJavaScriptOrTypeScriptCode, isPowerShellCode, isPythonCode } from '../eval-healer.js';
import { hasUnsafeWin32PathSyntax, readSmallNoFollowFile } from '../path-safety.js';
import { buildNonCodeSpans, isIndexInSpans } from '../quote-spans.js';
import { type ShellProgramIR, parseShellProgram } from '../shell-ir/shell-parser.js';
import { stripPosixLineContinuations, stripPwshLineContinuations } from '../shell-ir/shell-heredoc.js';
import { ANSI_RESET, ANSI_WARN, sanitizeBannerToken } from '../ansi.js';

const NETWORK_ALIAS_SET: ReadonlySet<string> = new Set(['curl', 'wget', 'invoke-webrequest', 'iwr']);
const SHELL_INTERPRETER_SET: ReadonlySet<string> = new Set([
  'pwsh', 'pwsh.exe', 'powershell', 'powershell.exe', 'cmd', 'cmd.exe',
  'bash', 'bash.exe', 'sh', 'sh.exe', 'zsh', 'zsh.exe', 'ash', 'ash.exe', 'dash', 'dash.exe',
]);
const WINDOWS_INTERPRETER_SET: ReadonlySet<string> = new Set(['pwsh', 'pwsh.exe', 'powershell', 'powershell.exe', 'cmd', 'cmd.exe']);
const normalizeInterpreterBase = (interp: string): string => path.posix.basename(interp.replace(/\\/g, '/')).toLowerCase();
const SHELL_SCRIPT_EXT_SET: ReadonlySet<string> = new Set(['.ps1', '.bat', '.cmd', '.sh', '.bash']);
const FS_SEARCH_ALIAS_SET: ReadonlySet<string> = new Set(['grep', 'grep.exe', 'egrep', 'egrep.exe', 'fgrep', 'fgrep.exe']);
const FS_LIST_ALIAS_SET: ReadonlySet<string> = new Set(['ls', 'ls.exe', 'dir', 'dir.exe', 'tree', 'tree.com']);
const SYSTEMD_ALIAS_SET: ReadonlySet<string> = new Set(['journalctl', 'journalctl.exe']);
const SHELL_PREFIX_KEYWORDS = new Set(['if', 'then', 'do', 'else', 'elif', 'while', 'until', '!', 'time', 'exec']);

export function routeEmbeddedShellTools(payload: ExecPayload, baseCwd?: string): void {
  routeNetworkCommandString(payload);
  routeShellToolAliases(payload, baseCwd);
}

function routeNetworkCommandString(payload: ExecPayload): void {
  if (process.platform !== 'win32' || payload.type !== 'command' || !payload.command.includes(' ')) return;
  const firstToken = payload.command.trim().split(/\s+/)[0]?.toLowerCase();
  if (firstToken === undefined || firstToken.length === 0) return;
  const firstTokenBase = path.basename(firstToken).replace(/\.exe$/, '');
  if (!NETWORK_ALIAS_SET.has(firstTokenBase) || firstToken.endsWith('.exe') || payload.target === 'wsl2') return;
  payload.target = 'wsl2';
  console.error(`\n${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: Network request command '${sanitizeBannerToken(firstToken)}' detected in command string. Switching execution target to WSL2... (Frictionless Recovery)${ANSI_RESET}`);
}

type PayloadSpans = NonNullable<Parameters<typeof isJavaScriptOrTypeScriptCode>[1]>;
const PS_SHELL_SPAN_DELIM_RE = /['"`#/]/;

function stripLeadingComments(
  content: string,
  precomputedSpans?: PayloadSpans,
): { commentFree: string; spans: PayloadSpans } {
  const spans = precomputedSpans ?? buildNonCodeSpans(content, { includeHashComments: true, includeSlashComments: false, includeRegexLiterals: false });
  let hashChunks: string[] | null = null;
  let cursor = 0;
  for (const span of spans) {
    if (content[span.start] !== '#' || span.start < cursor) continue;
    hashChunks ??= [];
    hashChunks.push(content.slice(cursor, span.start), ' '.repeat(span.end - span.start));
    cursor = span.end;
  }
  if (hashChunks !== null) hashChunks.push(content.slice(cursor));
  // Strip full-line `//` comments outside quoted spans while preserving URLs (`https://...`) and globs (`/tmp/*`).
  const partiallyClean = hashChunks !== null ? hashChunks.join('') : content;
  if (!partiallyClean.includes('//')) return { commentFree: partiallyClean, spans };
  const lines = partiallyClean.split('\n');
  let offset = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? '';
    if (SLASH_COMMENT_LINE_RE.test(line) && !isIndexInSpans(spans, offset + line.indexOf('//'))) {
      lines[i] = ' '.repeat(line.length);
    }
    offset += line.length + 1;
  }
  return { commentFree: lines.join('\n'), spans };
}

const SLASH_COMMENT_LINE_RE = /^\s*\/\//;
const SHELL_VAR_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;
const SHELL_SUBCMD_VAR_RE = /^[A-Za-z_][A-Za-z0-9_]*=["']?(?:\$\(|`)([^\s`()]+)/;

function extractShellCommandHeads(
  scriptContent: string,
  precomputedSpans?: PayloadSpans,
): Array<{ head: string; segment: string }> {
  const { commentFree, spans } = stripLeadingComments(scriptContent, precomputedSpans);
  const segments: string[] = [];
  let start = 0;
  let spanIdx = 0;
  for (let i = 0; i < commentFree.length; i++) {
    while (spanIdx < spans.length && (spans[spanIdx]?.end ?? 0) <= i) spanIdx++;
    const curSpan = spans[spanIdx];
    if (curSpan !== undefined && i >= curSpan.start && i < curSpan.end) {
      i = curSpan.end - 1;
      continue;
    }
    const ch = commentFree[i];
    if (ch === '\n' || ch === ';' || ch === '&' || ch === '|') {
      segments.push(commentFree.slice(start, i));
      start = i + 1;
    }
  }
  segments.push(commentFree.slice(start));

  const out: Array<{ head: string; segment: string }> = [];
  for (const rawSeg of segments) {
    const segment = rawSeg.trim();
    if (segment.length === 0) continue;
    const tokens = segment.split(/\s+/);
    let idx = 0;
    while (idx < tokens.length) {
      const tok = tokens[idx] ?? '';
      if (SHELL_PREFIX_KEYWORDS.has(tok.toLowerCase())) {
        idx++;
        continue;
      }
      if (SHELL_VAR_ASSIGN_RE.test(tok)) {
        const subCmdMatch = tok.match(SHELL_SUBCMD_VAR_RE);
        if (subCmdMatch?.[1] !== undefined) {
          out.push({ head: subCmdMatch[1].toLowerCase(), segment });
          break;
        }
        idx++;
        continue;
      }
      out.push({ head: tok.toLowerCase(), segment });
      break;
    }
  }
  return out;
}

function isPosixFindSegment(head: string, segment: string): boolean {
  if (head !== 'find' && head !== 'find.exe') return false;
  if (/\s\/[ivcn]\b/i.test(segment)) return false;
  return /(?:^|\s)(?:-(?:name|iname|type|maxdepth|mindepth|prune|path|ipath|regex|iregex|exec|print0?|delete|mtime|size)\b|\.\.?\/?|\/)/i.test(segment);
}

const SHELL_TOOL_ALIAS_FAST_RE = /\b(?:curl|wget|invoke-webrequest|iwr|grep|egrep|fgrep|ls|dir|tree|journalctl|find)\b/i;

function getOrBuildShellCommentSpans(slot: EvalCodeFlags, content: string): PayloadSpans {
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

function detectShellToolAliasCached(payload: ExecPayload, scriptContent: string): string | undefined {
  if (!SHELL_TOOL_ALIAS_FAST_RE.test(scriptContent)) return undefined;
  const slot = getEvalCodeFlagsSlot(payload, scriptContent);
  if (slot.detectedAlias !== undefined) return slot.detectedAlias ?? undefined;
  const entries = extractShellCommandHeads(scriptContent, getOrBuildShellCommentSpans(slot, scriptContent));
  let found: string | undefined;
  for (const { head, segment } of entries) {
    if (NETWORK_ALIAS_SET.has(head) || FS_SEARCH_ALIAS_SET.has(head) || FS_LIST_ALIAS_SET.has(head) || SYSTEMD_ALIAS_SET.has(head)) {
      found = head;
      break;
    }
    if (isPosixFindSegment(head, segment)) {
      found = head;
      break;
    }
  }
  slot.detectedAlias = found ?? null;
  return found;
}

interface EvalCodeFlags {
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

const normalizeSearchExecCode = (code: string, isPwsh: boolean): string => (
  isPwsh
    ? (code.includes('`') ? stripPwshLineContinuations(code) : code)
    : (code.includes('\\') ? stripPosixLineContinuations(code) : code)
);

function getEvalCodeFlagsSlot(payload: ExecPayload, code: string): EvalCodeFlags {
  let slot = EVAL_CODE_FLAGS_BY_PAYLOAD.get(payload);
  if (slot === undefined || slot.code !== code) {
    slot = { code };
    EVAL_CODE_FLAGS_BY_PAYLOAD.set(payload, slot);
  }
  return slot;
}

function getOrBuildPsShellSpans(slot: EvalCodeFlags, code: string): PayloadSpans {
  if (slot.psShellSpans !== undefined) return slot.psShellSpans;
  if (!PS_SHELL_SPAN_DELIM_RE.test(code)) return (slot.psShellSpans = []);
  return (slot.psShellSpans = buildNonCodeSpans(code, {
    includeHashComments: true,
    includeSlashComments: true,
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

interface ShellPayloadClassification {
  isShell: boolean;
  precomputedIsShellScript?: boolean;
  precomputedIsPwsh?: boolean;
  precomputedDetectedAlias?: string | undefined;
}

function classifyShellPayload(payload: ExecPayload): ShellPayloadClassification {
  if (payload.type === 'eval') {
    if (payload.interpreter !== undefined && payload.interpreter.length > 0) {
      return { isShell: SHELL_INTERPRETER_SET.has(normalizeInterpreterBase(payload.interpreter)) };
    }
    const isShellCmd = isCachedShellCommandScript(payload, payload.code);
    if (!isShellCmd && (isCachedJsOrTsCode(payload, payload.code) || isCachedPythonCode(payload, payload.code))) {
      return { isShell: false };
    }
    const isPwsh = isCachedPowerShellCode(payload, payload.code);
    if (isShellCmd || isPwsh) {
      return { isShell: true, precomputedIsShellScript: isShellCmd, precomputedIsPwsh: isPwsh };
    }
    const alias = detectShellToolAliasCached(payload, payload.code);
    return alias !== undefined
      ? { isShell: true, precomputedIsShellScript: false, precomputedIsPwsh: false, precomputedDetectedAlias: alias }
      : { isShell: false };
  }
  if (payload.type === 'script' && typeof payload.scriptPath === 'string') {
    if (payload.interpreter !== undefined && payload.interpreter !== null) {
      return { isShell: SHELL_INTERPRETER_SET.has(normalizeInterpreterBase(payload.interpreter)) };
    }
    return { isShell: SHELL_SCRIPT_EXT_SET.has(path.extname(payload.scriptPath).toLowerCase()) };
  }
  return { isShell: false };
}

function routeShellToolAliases(payload: ExecPayload, baseCwd?: string): void {
  if ((payload.type !== 'eval' && payload.type !== 'script') || payload.target === 'wsl2') return;
  const classification = classifyShellPayload(payload);
  if (!classification.isShell) return;
  const scriptContent = readShellScriptContent(payload, baseCwd);
  // [INTENT]: PowerShell cmdlets stay on Windows pwsh rather than routing to WSL2.
  const isPwsh = classification.precomputedIsPwsh ?? isCachedPowerShellCode(payload, scriptContent);
  if (isPwsh) {
    const interpLower = payload.interpreter !== undefined && payload.interpreter.length > 0 ? normalizeToolBasename(payload.interpreter) : undefined;
    const shouldSwitchToPwsh = interpLower === undefined || interpLower.length === 0 || interpLower === 'bash' || interpLower === 'sh';
    if (shouldSwitchToPwsh && (payload.type === 'eval' || (interpLower !== undefined && interpLower.length > 0))) {
      payload.interpreter = 'pwsh';
      if (process.platform === 'win32') payload.target = 'windows';
    }
    return;
  }
  switchShellToolTarget(payload, scriptContent, classification);
}

function normalizeWinPathIfMnt(p: string): string {
  return process.platform === 'win32' && /^\/mnt\/[a-zA-Z](?:\/|$)/i.test(p) ? convertToWindowsPath(p) : p;
}

const SCRIPT_BODY_BY_PAYLOAD = new WeakMap<ExecPayload, { key: string; body: string | null }>();

export function getCachedPayloadScriptBody(payload: ExecPayload, key: string): string | null | undefined {
  const cached = SCRIPT_BODY_BY_PAYLOAD.get(payload);
  return cached !== undefined && cached.key === key ? cached.body : undefined;
}

export function setCachedPayloadScriptBody(payload: ExecPayload, key: string, body: string | null): void {
  SCRIPT_BODY_BY_PAYLOAD.set(payload, { key, body });
}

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

function readShellScriptContent(payload: ExecPayload, baseCwd?: string): string {
  if (payload.type === 'eval') return payload.code;
  if (payload.type === 'script') return readCachedScriptFile(payload, baseCwd) ?? '';
  return '';
}

function switchShellToolTarget(payload: ExecPayload, scriptContent: string, classification: ShellPayloadClassification): void {
  if (process.platform !== 'win32') return;
  if (payload.type !== 'eval' && payload.type !== 'script') return;
  if (classification.precomputedDetectedAlias === undefined && !SHELL_TOOL_ALIAS_FAST_RE.test(scriptContent)) return;
  if (payload.type === 'eval' && !(classification.precomputedIsShellScript ?? isCachedShellCommandScript(payload, scriptContent)) && (isCachedJsOrTsCode(payload, scriptContent) || isCachedPythonCode(payload, scriptContent))) return;
  const detected = classification.precomputedDetectedAlias !== undefined ? classification.precomputedDetectedAlias : detectShellToolAliasCached(payload, scriptContent);
  if (detected === undefined) return;
  payload.target = 'wsl2';
  if (payload.interpreter === undefined || payload.interpreter.length === 0 || WINDOWS_INTERPRETER_SET.has(normalizeInterpreterBase(payload.interpreter))) {
    payload.interpreter = 'bash';
  }
  console.error(`\n${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: Shell command/script using '${detected}' detected. Switching execution target to WSL2... (Frictionless Recovery)${ANSI_RESET}`);
}

const CODE_INTERPRETERS: ReadonlySet<string> = new Set(['node', 'nodejs', 'bun', 'tsx', 'ts-node', 'js', 'ts', 'javascript', 'typescript', 'python', 'python3', 'py']);
const CODE_FILE_EXTS: ReadonlySet<string> = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs', '.py']);
const BODY_SCAN_SHELL_INTERPS: ReadonlySet<string> = new Set(['bash', 'sh', 'zsh', 'ash', 'dash', 'pwsh', 'powershell', 'cmd', 'ps1', 'bat']);
const BODY_SCAN_SHELL_EXTS: ReadonlySet<string> = new Set(['.sh', '.bash', '.zsh', '.ash', '.dash', '.ps1', '.bat', '.cmd']);

/** [INTENT]: Resolve normalized basename interpreter and lowercase extension once per payload for body-scan routing. */
export function resolvePayloadInterpAndExt(payload: ExecPayload): { baseInterp: string; scriptExt: string } {
  if (payload.type !== 'eval' && payload.type !== 'script') return { baseInterp: '', scriptExt: '' };
  return {
    baseInterp: normalizeToolBasename(payload.interpreter ?? ''),
    scriptExt: payload.type === 'script' ? path.extname(payload.scriptPath).toLowerCase() : '',
  };
}

/** [INTENT]: Fast check whether an eval/script payload targets a known non-shell code interpreter or file extension. */
export function isKnownNonShellPayload(payload: ExecPayload, evalInterpreterDefaulted = false, meta?: { baseInterp: string; scriptExt: string }): boolean {
  if (payload.type === 'eval' && evalInterpreterDefaulted) return false;
  if (payload.type === 'eval' || payload.type === 'script') {
    const { baseInterp, scriptExt } = meta ?? resolvePayloadInterpAndExt(payload);
    if (baseInterp.length > 0 && CODE_INTERPRETERS.has(baseInterp)) return true;
    return payload.type === 'script' && CODE_FILE_EXTS.has(scriptExt);
  }
  return false;
}

/** [INTENT]: Skip shell-body scanning when a non-shell eval/script body is verified as JS/TS/Python code. */
export function isNonShellCodeBody(
  payload: ExecPayload,
  rawBody: string,
  _evalInterpreterDefaulted = false,
  precomputedSpans?: readonly { start: number; end: number }[],
  meta?: { baseInterp: string; scriptExt: string },
): boolean {
  if (payload.type !== 'eval' && payload.type !== 'script') return false;
  const { baseInterp, scriptExt } = meta ?? resolvePayloadInterpAndExt(payload);
  if (BODY_SCAN_SHELL_INTERPS.has(baseInterp)) return false;
  if (payload.type === 'script' && BODY_SCAN_SHELL_EXTS.has(scriptExt)) return false;
  return !isCachedShellCommandScript(payload, rawBody) && (isCachedJsOrTsCode(payload, rawBody, precomputedSpans) || isCachedPythonCode(payload, rawBody));
}
