// @ts-nocheck
import { normalizeToolBasename } from './argv/tool-specs.js';
import type { ShellDialect } from './shell-ir/shell-subst.js';
import { type buildNonCodeSpans, findSpanContaining, isIndexInSpans } from './quote-spans.js';
import { healSingleEvalPath, isPosixSystemPath } from './path-eval-path.js';
import { logPathHeal, type PathProbeCache } from './path-healer.js';
import { ANSI_RESET, ANSI_WARN, sanitizeBannerToken } from './ansi.js';

export type EvalHealTarget = 'windows' | 'wsl2';
export type EvalNonCodeSpans = ReturnType<typeof buildNonCodeSpans>;

export const LEADING_QUOTE_RE = /^['"`]/;
export const LEADING_WS_RE = /^[ \t]*/;
export const WS_ONLY_RE = /^\s+$/;
const UNSAFE_HEALED_EVAL_META_RE = /[;&|`$<>()\r\n\0]/;
const UNSAFE_QUOTED_EVAL_RE = /[\r\n\0]/;
const PWSH_SMART_SINGLE_QUOTES_RE = /[\u2018-\u201b]/;
const PWSH_SMART_DOUBLE_QUOTES_RE = /[\u201c-\u201e]/;

export function emitEvalPathHeal(hint: string, action: string, deferredLogs?: string[]): void {
  if (deferredLogs !== undefined) {
    deferredLogs.push(`\n${ANSI_WARN}   💡 AGENT HINT: ${sanitizeBannerToken(hint)}\n   🛠️ AUTONOMOUS HEALING: ${sanitizeBannerToken(action)}${ANSI_RESET}`);
    return;
  }
  logPathHeal(hint, action);
}

// [BOUNDARY]: Fails closed (returns `null`) on line-break/NUL control chars, smart quotes (non-WSL2), cmd metachars (`%^!`), and double-quoted/unquoted POSIX/WSL2 backslashes.
export function quoteWrap(token: string, healed: string, target?: EvalHealTarget, dialect?: ShellDialect): string | null {
  if (UNSAFE_QUOTED_EVAL_RE.test(healed)) return null;
  const quote = token.startsWith('"') ? '"' : (dialect !== 'cmd' && token.startsWith("'") ? "'" : '');
  const rejectBackslash = target === 'wsl2' || dialect === 'posix';
  if (quote.length > 0) {
    if (healed.includes(quote)) return null;
    if (dialect === 'cmd' && /[%^!]/.test(healed)) return null;
    if (target !== 'wsl2') {
      if (quote === "'" && PWSH_SMART_SINGLE_QUOTES_RE.test(healed)) return null;
      if (quote === '"' && PWSH_SMART_DOUBLE_QUOTES_RE.test(healed)) return null;
    }
    if (quote === '"' && (rejectBackslash ? /[$`\\]/ : /[$`]/).test(healed)) return null;
    return `${quote}${healed}${quote}`;
  }
  if (UNSAFE_HEALED_EVAL_META_RE.test(healed) || /['"{}]/.test(healed)) return null;
  if (dialect === 'cmd' && /[%^!]/.test(healed)) return null;
  if (rejectBackslash && healed.includes('\\')) return null;
  if (target !== 'wsl2' && (PWSH_SMART_DOUBLE_QUOTES_RE.test(healed) || PWSH_SMART_SINGLE_QUOTES_RE.test(healed))) return null;
  return /\s/.test(healed) ? `"${healed}"` : healed;
}

function findQuotedTokenEnd(input: string, openIdx: number, quote: string, dialect: ShellDialect): number {
  let i = openIdx + 1;
  while (i < input.length) {
    const inner = input[i];
    if (dialect === 'cmd') {
      if (inner === '"') {
        if (input[i + 1] === '"') { i += 2; continue; }
        return i + 1;
      }
      i++;
      continue;
    }
    if (dialect === 'pwsh') {
      if (inner === '`' && quote !== "'" && i + 1 < input.length) { i += 2; continue; }
      if (inner === quote) {
        if (input[i + 1] === quote) { i += 2; continue; }
        return i + 1;
      }
      i++;
      continue;
    }
    if (inner === '\\' && quote !== "'" && i + 1 < input.length) { i += 2; continue; }
    if (inner === quote) return i + 1;
    i++;
  }
  return -1;
}

function isWsCode(c: number): boolean {
  return c === 32 || c === 9 || c === 10 || c === 13 || c === 11 || c === 12;
}

function consumeNonWsEvalArgToken(input: string, start: number, dialect: ShellDialect): number {
  let i = start;
  const len = input.length;
  while (i < len && !isWsCode(input.charCodeAt(i))) {
    const ch = input[i];
    const isQuoteOpen = dialect === 'cmd'
      ? ch === '"'
      : (dialect === 'pwsh' ? (ch === '"' || ch === "'") : (ch === '"' || ch === "'" || ch === '`'));
    if (isQuoteOpen && ch !== undefined) {
      const end = findQuotedTokenEnd(input, i, ch, dialect);
      if (end === -1) return -1;
      i = end;
      continue;
    }
    const escCh = dialect === 'cmd' ? '^' : (dialect === 'pwsh' ? '`' : '\\');
    i += ch === escCh && i + 1 < len ? 2 : 1;
  }
  return i;
}

/** [INTENT]: Losslessly split unquoted whitespace and quoted tokens so unbalanced quotes abort healing instead of breaking quotes. */
export function tokenizeEvalArgsLossless(input: string, dialect: ShellDialect = 'posix'): string[] | null {
  const tokens: string[] = [];
  let i = 0;
  const len = input.length;
  while (i < len) {
    if (isWsCode(input.charCodeAt(i))) {
      const start = i;
      while (i < len && isWsCode(input.charCodeAt(i))) i++;
      tokens.push(input.slice(start, i));
      continue;
    }
    const nextIdx = consumeNonWsEvalArgToken(input, i, dialect);
    if (nextIdx === -1) return null;
    tokens.push(input.slice(i, nextIdx));
    i = nextIdx;
  }
  return tokens;
}

function findEvalStatementEnd(code: string, argsStart: number, spans: EvalNonCodeSpans): number {
  let endIdx = argsStart;
  while (endIdx < code.length) {
    const span = findSpanContaining(spans, endIdx);
    if (span !== undefined) {
      if (code[span.start] === '#') break;
      endIdx = span.end;
      continue;
    }
    const ch = code[endIdx];
    if (ch === ';' || ch === '&' || ch === '|' || ch === '\n') break;
    if (ch === '#' && (endIdx === 0 || /[\s;(]/.test(code[endIdx - 1] ?? ''))) break;
    endIdx++;
  }
  return endIdx;
}

export function rewriteEvalStatements(
  code: string,
  headPattern: RegExp,
  getSpans: () => EvalNonCodeSpans,
  rewriteMatch: (prefixWs: string, cmdWord: string, restArgs: string, cmdOffset: number, spans: EvalNonCodeSpans) => string | null,
): string {
  let spans: EvalNonCodeSpans | null = null;
  let lastCopied = 0;
  let parts: string[] | null = null;
  headPattern.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = headPattern.exec(code)) !== null) {
    const matchStart = m.index;
    if (matchStart < lastCopied) {
      headPattern.lastIndex = lastCopied;
      continue;
    }
    spans ??= getSpans();
    if (isIndexInSpans(spans, matchStart)) continue;
    const prefixWs = m[1] ?? '';
    const cmdWord = m[2] ?? '';
    const argsStart = matchStart + m[0].length;
    const endIdx = findEvalStatementEnd(code, argsStart, spans);
    const replacement = rewriteMatch(prefixWs, cmdWord, code.slice(argsStart, endIdx), matchStart, spans);
    if (replacement !== null) {
      parts ??= [];
      parts.push(code.slice(lastCopied, matchStart), replacement);
      lastCopied = endIdx;
    }
    headPattern.lastIndex = endIdx;
  }
  if (parts === null) return code;
  parts.push(code.slice(lastCopied));
  return parts.join('');
}

const READONLY_PS_PATH_CMDLETS: ReadonlySet<string> = new Set([
  'get-content', 'gc', 'type', 'get-childitem', 'gci', 'select-string', 'sls',
  'test-path', 'get-item', 'gi', 'resolve-path', 'rvpa', 'get-filehash',
]);
const DIR_CAPABLE_PS_CMDLETS: ReadonlySet<string> = new Set([
  'get-childitem', 'gci', 'test-path', 'get-item', 'gi', 'resolve-path', 'rvpa',
]);
const PS_READ_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-encoding', '-tail', '-totalcount', '-first', '-last', '-depth',
  '-filter', '-include', '-exclude', '-delimiter', '-readcount',
]);
const PS_CMDLET_HEAD_RE = /(?:^|(?<=[;&|\n]))([ \t]*)(Get-Content|gc|type|Get-ChildItem|gci)\b/gi;
const PS_INTERP_BASENAME_RE = /^(?:pwsh|powershell|ps1|cmd|bat)(?:\.exe)?$/i;
const GCI_CMDLET_RE = /Get-ChildItem|gci/i;
const TS_KEYWORD_PREFIX_RE = /\b(?:export|import|declare)\s+$/;
const TS_DECL_REST_RE = /^[ \t]*(?:[=:<{]|extends\b|[A-Za-z_$][\w$]*[ \t]*(?:<[^>\r\n]*>[ \t]*)?=)/;
const CODE_TS_JS_INDICATOR_RE = /\b(?:const|let|var|function|import|export|interface)\b/;
const PS_CMDLET_NAME_RE = /^([a-zA-Z][a-zA-Z0-9-]*)\b/;
const FIND_STMT_RE = /(?:^|(?<=[;&|\n]))[ \t]*find\b/i;
const PATH_FLAG_RE = /(?:^|(?<=[\s;|&({]))(-Path\s+)(?:"([^"]+)"|'([^']+)'|([^\s"'`;|)&}]+))/gi;

function isLikelyTypeScriptTypeOrJs(code: string, offset: number, cmdlet: string, restArgs: string, hasCodeLevelTsOrJs: () => boolean): boolean {
  if (cmdlet.toLowerCase() !== 'type') return false;
  const before = code.slice(Math.max(0, offset - 32), offset);
  if (TS_KEYWORD_PREFIX_RE.test(before)) return true;
  if (TS_DECL_REST_RE.test(restArgs)) return true;
  return hasCodeLevelTsOrJs();
}

function extractPsLeadingPath(restTokens: readonly string[]): { prefix: string; targetToken: string; suffix: string } | null {
  let i = 0;
  let prefix = '';
  while (i < restTokens.length) {
    const tok = restTokens[i] ?? '';
    if (WS_ONLY_RE.test(tok)) { prefix += tok; i++; continue; }
    if (!tok.startsWith('-')) return { prefix, targetToken: tok, suffix: restTokens.slice(i + 1).join('') };
    const lower = tok.toLowerCase();
    prefix += tok;
    i++;
    if (lower === '-path' || lower === '-literalpath') {
      while (i < restTokens.length && WS_ONLY_RE.test(restTokens[i] ?? '')) { prefix += restTokens[i]; i++; }
      const targetToken = restTokens[i];
      if (targetToken === undefined) return null;
      return { prefix, targetToken, suffix: restTokens.slice(i + 1).join('') };
    }
    if (!tok.includes(':') && PS_READ_VALUE_FLAGS.has(lower)) {
      while (i < restTokens.length && WS_ONLY_RE.test(restTokens[i] ?? '')) { prefix += restTokens[i]; i++; }
      if (i < restTokens.length) { prefix += restTokens[i]; i++; }
    }
  }
  return null;
}

export function healEvalPowerShell(
  code: string, cwd: string, target: EvalHealTarget | undefined, getSpans: () => EvalNonCodeSpans,
  deferredLogs?: string[], interpreter?: string, cache?: PathProbeCache,
): string {
  if (target === 'wsl2') return code;
  const normInterp = interpreter !== undefined ? normalizeToolBasename(interpreter.trim()) : undefined;
  if (normInterp !== undefined && !PS_INTERP_BASENAME_RE.test(normInterp)) return code;
  const dialect: ShellDialect = normInterp !== undefined && (normInterp.startsWith('cmd') || normInterp === 'bat')
    ? 'cmd'
    : 'pwsh';
  let codeLevelTsOrJs: boolean | null = null;
  const hasCodeLevelTsOrJs = (): boolean => (codeLevelTsOrJs ??= CODE_TS_JS_INDICATOR_RE.test(code) || code.includes('=>'));
  return rewriteEvalStatements(code, PS_CMDLET_HEAD_RE, getSpans, (prefixWs, cmdlet, restArgs, offset) => {
    if (isLikelyTypeScriptTypeOrJs(code, offset, cmdlet, restArgs, hasCodeLevelTsOrJs)) return null;
    const tokens = tokenizeEvalArgsLossless(restArgs, dialect);
    if (tokens === null) return null;
    const parsed = extractPsLeadingPath(tokens);
    if (parsed === null || LEADING_QUOTE_RE.test(parsed.targetToken) || /['"`]$/.test(parsed.targetToken)) return null;
    const rawHealed = healSingleEvalPath(parsed.targetToken, GCI_CMDLET_RE.test(cmdlet), cwd, target, cache);
    if (rawHealed === null) return null;
    const healed = dialect === 'cmd' && process.platform === 'win32' ? rawHealed.replace(/\//g, '\\') : rawHealed;
    const wrapped = quoteWrap(parsed.targetToken, healed, target, dialect);
    if (wrapped === null) return null;
    emitEvalPathHeal(`Path '${parsed.targetToken}' in eval code not found on disk, but found at '${healed}'.`, `Auto-correcting eval command to '${cmdlet}${parsed.prefix}${wrapped}'... (Frictionless Recovery)`, deferredLogs);
    return `${prefixWs}${cmdlet}${parsed.prefix}${wrapped}${parsed.suffix}`;
  });
}

function getReadOnlyPsPathMode(code: string, offset: number, spans: EvalNonCodeSpans): 'dir' | 'file' | null {
  let prevBoundary = -1;
  let i = offset - 1;
  while (i >= 0) {
    const span = findSpanContaining(spans, i);
    if (span !== undefined) {
      i = span.start - 1;
      continue;
    }
    const ch = code[i];
    if (ch === ';' || ch === '&' || ch === '|' || ch === '\n' || ch === '(' || ch === '{') {
      prevBoundary = i;
      break;
    }
    i--;
  }
  const leadingStmt = code.slice(prevBoundary + 1, offset).trim();
  const name = leadingStmt.match(PS_CMDLET_NAME_RE)?.[1]?.toLowerCase();
  if (name === undefined || !READONLY_PS_PATH_CMDLETS.has(name)) return null;
  return DIR_CAPABLE_PS_CMDLETS.has(name) ? 'dir' : 'file';
}

const PATH_FLAG_FAST_RE = /-path\s/i;

export function healEvalPathFlag(
  code: string, cwd: string, target: EvalHealTarget | undefined, getSpans: () => EvalNonCodeSpans,
  deferredLogs?: string[], interpreter?: string, cache?: PathProbeCache,
): string {
  if (target === 'wsl2') return code;
  const normInterp = interpreter !== undefined ? normalizeToolBasename(interpreter.trim()) : undefined;
  if (normInterp !== undefined && !PS_INTERP_BASENAME_RE.test(normInterp)) return code;
  if (!code.includes('-Path') && !code.includes('-path') && !PATH_FLAG_FAST_RE.test(code)) return code;
  // [BOUNDARY]: POSIX find -path <glob> uses -path as a glob predicate rather than a PowerShell -Path parameter, so find statements bypass -Path healing.
  if (FIND_STMT_RE.test(code)) return code;
  const dialect: ShellDialect = normInterp !== undefined && (normInterp.startsWith('cmd') || normInterp === 'bat')
    ? 'cmd'
    : 'pwsh';
  let spans: EvalNonCodeSpans | null = null;
  PATH_FLAG_RE.lastIndex = 0;
  return code.replace(PATH_FLAG_RE, (fullMatch: string, flagPrefix: string, qDouble: string | undefined, qSingle: string | undefined, unquoted: string | undefined, offset: number) => {
    spans ??= getSpans();
    const mode = isIndexInSpans(spans, offset) ? null : getReadOnlyPsPathMode(code, offset, spans);
    if (mode === null) return fullMatch;
    const rawPath = qDouble ?? qSingle ?? unquoted ?? '';
    if (rawPath.length === 0 || rawPath.includes('*') || rawPath.includes('?') || isPosixSystemPath(rawPath)) return fullMatch;
    const healed = healSingleEvalPath(rawPath, mode === 'dir', cwd, target, cache);
    if (healed === null) return fullMatch;
    const rawToken = qDouble !== undefined ? `"${rawPath}"` : (qSingle !== undefined ? `'${rawPath}'` : rawPath);
    const wrapped = quoteWrap(rawToken, healed, target, dialect);
    if (wrapped === null) return fullMatch;
    emitEvalPathHeal(`-Path '${rawPath}' in eval code not found on disk, but found at '${healed}'.`, `Auto-correcting -Path in eval command to '${healed}'... (Frictionless Recovery)`, deferredLogs);
    return `${flagPrefix}${wrapped}`;
  });
}
