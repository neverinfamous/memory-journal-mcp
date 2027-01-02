// @ts-nocheck
import path from 'node:path';
import { normalizeToolBasename } from '../argv/tool-specs.js';
import type { ExecPayload } from '../schema.js';
import { buildNonCodeSpans, isIndexInSpans } from '../quote-spans.js';
import { ANSI_RESET, ANSI_WARN, sanitizeBannerToken } from '../ansi.js';
import {
  type PayloadSpans,
  getCachedPayloadScriptBody,
  getCachedPayloadShellIr,
  getEvalCodeFlagsSlot,
  getOrBuildShellCommentSpans,
  isCachedJsOrTsCode,
  isCachedPowerShellCode,
  isCachedPythonCode,
  isCachedShellCommandScript,
  isEvalSearchExecChecked,
  markEvalSearchExecChecked,
  readCachedScriptFile,
  setCachedPayloadScriptBody,
} from './system-payload-cache.js';

export {
  getCachedPayloadScriptBody,
  getCachedPayloadShellIr,
  isCachedJsOrTsCode,
  isCachedPowerShellCode,
  isCachedPythonCode,
  isCachedShellCommandScript,
  isEvalSearchExecChecked,
  markEvalSearchExecChecked,
  readCachedScriptFile,
  setCachedPayloadScriptBody,
};

const POSIX_NETWORK_ALIAS_SET: ReadonlySet<string> = new Set(['curl', 'wget']);
const SHELL_INTERPRETER_SET: ReadonlySet<string> = new Set([
  'pwsh', 'pwsh.exe', 'powershell', 'powershell.exe', 'cmd', 'cmd.exe',
  'bash', 'bash.exe', 'sh', 'sh.exe', 'zsh', 'zsh.exe', 'ash', 'ash.exe', 'dash', 'dash.exe',
]);
const WINDOWS_INTERPRETER_SET: ReadonlySet<string> = new Set(['pwsh', 'pwsh.exe', 'powershell', 'powershell.exe', 'cmd', 'cmd.exe']);
const normalizeInterpreterBase = (interp: string): string => path.posix.basename(interp.replace(/\\/g, '/')).toLowerCase();
const SHELL_SCRIPT_EXT_SET: ReadonlySet<string> = new Set(['.ps1', '.bat', '.cmd', '.sh', '.bash', '.zsh', '.ash', '.dash']);
const FS_SEARCH_ALIAS_SET: ReadonlySet<string> = new Set(['grep', 'grep.exe', 'egrep', 'egrep.exe', 'fgrep', 'fgrep.exe']);
const FS_LIST_ALIAS_SET: ReadonlySet<string> = new Set(['ls', 'ls.exe', 'dir', 'dir.exe', 'tree', 'tree.com']);
const SYSTEMD_ALIAS_SET: ReadonlySet<string> = new Set(['journalctl', 'journalctl.exe']);
const SHELL_PREFIX_KEYWORDS = new Set(['if', 'then', 'do', 'else', 'elif', 'while', 'until', '!', 'time', 'exec']);

// [SIDE-EFFECT]: Mutates `payload.interpreter` (`pwsh` on all platforms, `bash` on `win32`) and `payload.target` (`wsl2`/`windows` on `win32`) in place based on network/shell tool alias and PowerShell detection.
export function routeEmbeddedShellTools(payload: ExecPayload, baseCwd?: string): void {
  routeNetworkCommandString(payload);
  routeShellToolAliases(payload, baseCwd);
}

function routeNetworkCommandString(payload: ExecPayload): void {
  if (process.platform !== 'win32' || payload.type !== 'command' || !payload.command.includes(' ')) return;
  const firstToken = payload.command.trim().split(/\s+/)[0]?.toLowerCase();
  if (firstToken === undefined || firstToken.length === 0) return;
  const firstTokenBase = path.basename(firstToken).replace(/\.exe$/, '');
  if ((firstTokenBase !== 'curl' && firstTokenBase !== 'wget') || firstToken.endsWith('.exe') || payload.target === 'wsl2') return;
  payload.target = 'wsl2';
  console.error(`\n${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: Network request command '${sanitizeBannerToken(firstToken)}' detected in command string. Switching execution target to WSL2... (Frictionless Recovery)${ANSI_RESET}`);
}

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
const SHELL_SUBCMD_VAR_RE = /^[A-Za-z_][A-Za-z0-9_]*="?(?:\$\(|`)\s*([^\s`()]+)/;

function readNextRawShellToken(segment: string, start: number): { token: string; nextIdx: number } | null {
  let i = start;
  while (i < segment.length && (segment[i] === ' ' || segment[i] === '\t' || segment[i] === '\r' || segment[i] === '\n')) i++;
  if (i >= segment.length) return null;
  const tokStart = i;
  let quote = '';
  for (; i < segment.length; i++) {
    const ch = segment[i] ?? '';
    if (quote === "'") {
      if (ch === "'") quote = '';
      continue;
    }
    if (quote === '"') {
      if (ch === '\\') { i++; continue; }
      if (ch === '"') quote = '';
      continue;
    }
    if (ch === '\\') { i++; continue; }
    if (ch === "'" || ch === '"') { quote = ch; continue; }
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') break;
  }
  return { token: segment.slice(tokStart, i), nextIdx: i };
}

function extractSegmentCommandHead(segment: string): string | null {
  let pos = 0;
  for (;;) {
    const next = readNextRawShellToken(segment, pos);
    if (next === null) return null;
    pos = next.nextIdx;
    const tok = next.token;
    if (SHELL_PREFIX_KEYWORDS.has(tok.toLowerCase())) continue;
    if (SHELL_VAR_ASSIGN_RE.test(tok)) {
      const subCmdMatch = tok.match(SHELL_SUBCMD_VAR_RE);
      if (subCmdMatch?.[1] !== undefined) return subCmdMatch[1].toLowerCase();
      continue;
    }
    return tok.toLowerCase();
  }
}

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
    const head = extractSegmentCommandHead(segment);
    if (head !== null) out.push({ head, segment });
  }
  return out;
}

function isPosixFindSegment(head: string, segment: string): boolean {
  if (head !== 'find' && head !== 'find.exe') return false;
  if (WIN_FIND_SWITCH_RE.test(segment)) return false;
  return POSIX_FIND_FLAG_RE.test(segment);
}

const WIN_FIND_SWITCH_RE = /\s\/[ivcn]\b/i;
const POSIX_FIND_FLAG_RE = /(?:^|\s)(?:-(?:name|iname|type|maxdepth|mindepth|prune|path|ipath|regex|iregex|exec|print0?|delete|mtime|size)\b|\.\.?\/?|\/)/i;
const SHELL_TOOL_ALIAS_FAST_RE = /\b(?:curl|wget|grep|egrep|fgrep|ls|dir|tree|journalctl|find)\b/i;

function detectShellToolAliasCached(payload: ExecPayload, scriptContent: string): string | undefined {
  if (!SHELL_TOOL_ALIAS_FAST_RE.test(scriptContent)) return undefined;
  const slot = getEvalCodeFlagsSlot(payload, scriptContent);
  if (slot.detectedAlias !== undefined) return slot.detectedAlias ?? undefined;
  const entries = extractShellCommandHeads(scriptContent, getOrBuildShellCommentSpans(slot, scriptContent));
  let found: string | undefined;
  for (const { head, segment } of entries) {
    if (POSIX_NETWORK_ALIAS_SET.has(head) || FS_SEARCH_ALIAS_SET.has(head) || FS_LIST_ALIAS_SET.has(head) || SYSTEMD_ALIAS_SET.has(head)) {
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
    if (payload.interpreter !== undefined && payload.interpreter !== null && payload.interpreter.length > 0) {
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

function readShellScriptContent(payload: ExecPayload, baseCwd?: string): string {
  if (payload.type === 'eval') return payload.code;
  if (payload.type === 'script') return readCachedScriptFile(payload, baseCwd) ?? '';
  return '';
}

function switchShellToolTarget(payload: ExecPayload, scriptContent: string, classification: ShellPayloadClassification): void {
  if (process.platform !== 'win32') return;
  if (payload.type !== 'eval' && payload.type !== 'script') return;
  if (payload.type === 'script' && /\.(?:ps1|bat|cmd)$/i.test(payload.scriptPath)) return;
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
  precomputedSpans?: readonly { start: number; end: number }[],
  meta?: { baseInterp: string; scriptExt: string },
): boolean {
  if (payload.type !== 'eval' && payload.type !== 'script') return false;
  const { baseInterp, scriptExt } = meta ?? resolvePayloadInterpAndExt(payload);
  if (BODY_SCAN_SHELL_INTERPS.has(baseInterp)) return false;
  if (payload.type === 'script' && BODY_SCAN_SHELL_EXTS.has(scriptExt)) return false;
  return !isCachedShellCommandScript(payload, rawBody) && (isCachedJsOrTsCode(payload, rawBody, precomputedSpans) || isCachedPythonCode(payload, rawBody));
}
