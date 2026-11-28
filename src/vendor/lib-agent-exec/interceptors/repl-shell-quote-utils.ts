// @ts-nocheck
const ANSI_C_SIMPLE_ESCAPES: Readonly<Record<string, string>> = {
  a: '\x07',
  b: '\b',
  e: '\x1b',
  E: '\x1b',
  f: '\f',
  n: '\n',
  r: '\r',
  t: '\t',
  v: '\v',
  '\\': '\\',
  "'": "'",
  '"': '"',
  '?': '?',
};

const HEX_DIGIT_RE = /^[0-9a-fA-F]$/;
const OCT_DIGIT_RE = /^[0-7]$/;
const SU_C_FLAG_RE = /^-[lmpt]*c([\s\S]*)$/;
const ENV_S_FLAG_RE = /^-[i0v]*S([\s\S]*)$/;
const WRAPPER_DIR_PREFIX_RE = /^.*[\\/]/;
export const ENV_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;
export const SHELL_BODY_WRAPPERS: ReadonlySet<string> = new Set(['sudo', 'env', 'su', 'doas', 'time', 'timeout', 'stdbuf', 'nohup', 'exec', 'wsl', 'wsl.exe', 'nice', 'ionice', 'setsid', 'eval', 'chrt', 'taskset']);
export const SHELL_BODY_CONTROL_PREFIXES: ReadonlySet<string> = new Set(['if', 'then', 'elif', 'else', 'do', 'while', 'until', '!', 'command', 'builtin']);
export const SHELL_BODY_REDIR_RE = /^(?:[0-9]+|&)?(?:>>?|<>|<&|>&|<<<?)\S*$/;
export const SHELL_BODY_BARE_REDIR_RE = /^(?:[0-9]+|&)?(?:>>?|<>|<&|>&|<<<?)$/;
const WIN_BS_PATH_RE = /^(?:[A-Za-z]:\\|\\\\|\.\.?\\|[^-\s][^\\\s]*\\[^\\\s]*(?:\\|\.(?:exe|cmd|bat)$))/i;
const SSH_SHORT_VALUE_CHARS: ReadonlySet<string> = new Set(['B', 'b', 'c', 'D', 'E', 'e', 'F', 'I', 'i', 'J', 'L', 'l', 'm', 'O', 'o', 'p', 'P', 'Q', 'R', 'S', 'W', 'w']);
const SUDO_SHORT_VALUE_CHARS: ReadonlySet<string> = new Set(['u', 'g', 'h', 'p', 'r', 't', 'C', 'D', 'T', 'U', 'R', 'a']);

export function isSudoInteractiveFlag(arg: string): boolean {
  if (arg === '--login' || arg === '--shell' || arg === '--edit') return true;
  if (!arg.startsWith('-') || arg.startsWith('--') || arg.length < 2) return false;
  for (let i = 1; i < arg.length; i++) {
    const ch = arg[i] ?? '';
    if (ch === 'i' || ch === 's' || ch === 'e') return true;
    if (SUDO_SHORT_VALUE_CHARS.has(ch)) return false;
  }
  return false;
}

function isShortClusterConsumingNext(arg: string, chars: ReadonlySet<string>, minLen: number): boolean {
  if (!arg.startsWith('-') || arg.startsWith('--') || arg.length < minLen) return false;
  for (let i = 1; i < arg.length; i++) {
    const ch = arg[i] ?? '';
    if (chars.has(ch)) return i === arg.length - 1;
  }
  return false;
}

export function isDoasInteractiveFlag(arg: string): boolean {
  if (!arg.startsWith('-') || arg.startsWith('--') || arg.length < 2) return false;
  for (let i = 1; i < arg.length; i++) {
    const ch = arg[i] ?? '';
    if (ch === 's') return true;
    if (DOAS_SHORT_VALUE_CHARS.has(ch)) return false;
  }
  return false;
}

const ENV_SHORT_VALUE_CHARS: ReadonlySet<string> = new Set(['u', 'C', 'a']);
const DOAS_SHORT_VALUE_CHARS: ReadonlySet<string> = new Set(['u', 'C']);
const CHRT_SHORT_VALUE_CHARS: ReadonlySet<string> = new Set(['T', 'P', 'D']);
const WRAPPER_SHORT_VALUE_CHARS: Readonly<Record<string, ReadonlySet<string>>> = {
  sudo: SUDO_SHORT_VALUE_CHARS, env: ENV_SHORT_VALUE_CHARS, doas: DOAS_SHORT_VALUE_CHARS, chrt: CHRT_SHORT_VALUE_CHARS,
  su: new Set(['s', 'g', 'G', 'w']), timeout: new Set(['k', 's']), ionice: new Set(['c', 'n']), exec: new Set(['a']),
};

export const isSshConsumingShortArg = (arg: string): boolean => isShortClusterConsumingNext(arg, SSH_SHORT_VALUE_CHARS, 2);
export const isSudoConsumingShortCluster = (arg: string): boolean => isShortClusterConsumingNext(arg, SUDO_SHORT_VALUE_CHARS, 3);
export const isEnvConsumingShortCluster = (arg: string): boolean => isShortClusterConsumingNext(arg, ENV_SHORT_VALUE_CHARS, 3);
export const isDoasConsumingShortCluster = (arg: string): boolean => isShortClusterConsumingNext(arg, DOAS_SHORT_VALUE_CHARS, 3);
export const isChrtConsumingShortCluster = (arg: string): boolean => isShortClusterConsumingNext(arg, CHRT_SHORT_VALUE_CHARS, 3);
export function isWrapperConsumingShortCluster(wrapperNoExt: string, arg: string): boolean {
  const chars = WRAPPER_SHORT_VALUE_CHARS[wrapperNoExt];
  return chars !== undefined && isShortClusterConsumingNext(arg, chars, 3);
}

export function normalizeShellCmdToken(tok: string): string {
  return !tok.includes('\\') || WIN_BS_PATH_RE.test(tok) ? tok : tok.replace(/\\(.)/g, '$1');
}

export function parseSuCommandShortFlag(tok: string): { attached: string } | null {
  const m = SU_C_FLAG_RE.exec(tok);
  return m !== null ? { attached: m[1] ?? '' } : null;
}

export function parseEnvSplitShortFlag(tok: string): { attached: string } | null {
  const m = ENV_S_FLAG_RE.exec(tok);
  return m !== null ? { attached: m[1] ?? '' } : null;
}

const QUOTED_SAFE_FLAG_RE = /^(?:--?[A-Za-z0-9][A-Za-z0-9_:=./-]*|\+[a-zA-Z]+)$/;
const QUOTED_SUBCMD_WORDS: ReadonlySet<string> = new Set(['watch', 'repl', 'inspect', 'logs', 'exec', 'run', 'monit', 'dash', 'pdb', 'shell']);
const QUOTED_FLAG_HEAD_CMDS: ReadonlySet<string> = new Set([
  'bash', 'sh', 'zsh', 'ash', 'dash', 'python', 'python3', 'php', 'perl', 'ruby', 'adb',
  'node', 'bun', 'deno', 'tsx', 'vitest', 'jest', 'ts-node',
  'npx', 'pnpx', 'bunx', 'npm', 'pnpm', 'yarn', 'pm2', 'pwsh', 'powershell', 'cmd',
  'tail', 'journalctl', 'mysql', 'psql', 'mongo', 'mongosh', 'sqlite3', 'sqlite', 'redis-cli',
  'ssh', 'sudo', 'su', 'docker', 'docker-compose', 'podman', 'podman-compose', 'kubectl',
  'lua', 'r', 'scala', 'clojure', 'sbcl', 'kdb', 'q', 'erl', 'ghci', 'iex', 'irssi', 'pry', 'tinker', 'hugs', 'openssl',
]);

const SAFE_GLUED_TRAILING_CHAR_RE = /^[A-Za-z0-9_:=./+-]$/;

export function readTrailingShellWord(body: string, start: number): string {
  let out = '';
  for (let i = start; i < body.length; i++) {
    const ch = body.charAt(i);
    if (ch === "'" || ch === '"') continue;
    if (!SAFE_GLUED_TRAILING_CHAR_RE.test(ch)) break;
    out += ch;
  }
  return out;
}

export function shouldUnwrapQuotedFlagOrSubcmd(segActive: boolean, segHeadBase: string, rawInner: string, gluedPrev = '', gluedNext = ''): boolean {
  if ((rawInner.length === 0 && gluedPrev.length === 0 && gluedNext.length === 0) || (!segActive && !QUOTED_FLAG_HEAD_CMDS.has(segHeadBase))) return false;
  const combined = gluedPrev.length > 0 || gluedNext.length > 0 ? `${gluedPrev}${rawInner}${gluedNext}` : rawInner;
  return QUOTED_SAFE_FLAG_RE.test(combined) || QUOTED_SUBCMD_WORDS.has(combined.toLowerCase());
}

export const wrapperBase = (tok: string): string => {
  const norm = normalizeShellCmdToken(tok);
  return !norm.includes('/') && !norm.includes('\\') ? norm.toLowerCase() : norm.replace(WRAPPER_DIR_PREFIX_RE, '').toLowerCase();
};

export function expandAttachedWrapperTokens(tokens: readonly string[]): readonly string[] {
  let out: string[] | null = null;
  let isSuWrap = false;
  let isEnvWrap = false;
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i] ?? '';
    if (tok.startsWith('--command=') && tok.length > '--command='.length && isSuWrap) {
      out ??= tokens.slice(0, i);
      out.push('--command', tok.slice('--command='.length));
    } else if (tok.startsWith('--split-string=') && tok.length > '--split-string='.length && isEnvWrap) {
      out ??= tokens.slice(0, i);
      out.push('--split-string', tok.slice('--split-string='.length));
    } else {
      const suFlag = isSuWrap ? parseSuCommandShortFlag(tok) : null;
      const envFlag = isEnvWrap ? parseEnvSplitShortFlag(tok) : null;
      if (suFlag !== null && suFlag.attached.length > 0) { out ??= tokens.slice(0, i); out.push('-c', suFlag.attached); }
      else if (envFlag !== null && envFlag.attached.length > 0) { out ??= tokens.slice(0, i); out.push('-S', envFlag.attached); }
      else {
        out?.push(tok);
        const base = wrapperBase(tok);
        if (base === 'su') isSuWrap = true;
        else if (base === 'env') isEnvWrap = true;
      }
    }
  }
  return out ?? tokens;
}

const UNWRAP_SEG_RE = /(^|[;\n&|{}()`])([^;\n&|{}()`]+)/g;
const UNWRAP_PREFIX_FAST_RE = /(?:(?:^|[;\n&|{}()`\s])(?:[A-Za-z_][A-Za-z0-9_]*=[^\s;\n&|{}()`]*[ \t]+[^\s;\n&|{}()`]|![ \t]|(?:[0-9]+|&)?(?:>>?|<>|<&|>&|<<<?))|\b(?:sudo|env|su|doas|time|timeout|stdbuf|nohup|exec|wsl|nice|ionice|setsid|eval|chrt|taskset|if|then|elif|else|do|while|until|command|builtin)\b)/i;
const LEADING_WS_RE = /^[ \t]*/;
const FIRST_WS_RE = /\s/;

export function unwrapSegmentPrefixes(text: string, findCmdIdx: (tokens: readonly string[]) => number, preserveBackslashes = false): string {
  if (!UNWRAP_PREFIX_FAST_RE.test(text) && (preserveBackslashes || !text.includes('\\'))) return text;
  return text.replace(UNWRAP_SEG_RE, (full, sep: string, seg: string) => {
    const trimmed = seg.trim();
    const hasBs = !preserveBackslashes && trimmed.includes('\\');
    const sp = trimmed.search(FIRST_WS_RE);
    if (trimmed.length === 0 || (sp === -1 && !hasBs)) return full;
    const firstTok = sp === -1 ? trimmed : trimmed.slice(0, sp);
    if (!hasBs && !(firstTok.includes('=') && ENV_ASSIGN_RE.test(firstTok)) && !SHELL_BODY_WRAPPERS.has(wrapperBase(firstTok)) && !SHELL_BODY_CONTROL_PREFIXES.has(firstTok) && !SHELL_BODY_REDIR_RE.test(firstTok)) return full;
    const lead = LEADING_WS_RE.exec(seg)?.[0] ?? '';
    const tokens = expandAttachedWrapperTokens(trimmed.split(/\s+/).filter(Boolean));
    const cmdIdx = findCmdIdx(tokens);
    if (cmdIdx >= tokens.length) return full;
    const tailTokens = hasBs ? tokens.slice(cmdIdx).map(normalizeShellCmdToken) : tokens.slice(cmdIdx);
    if (cmdIdx === 0 && (!hasBs || tailTokens.every((t, i) => t === tokens[i]))) return full;
    return `${sep}${lead}${tailTokens.join(' ')}`;
  });
}

export function isUnescapedDollarSuffix(text: string): boolean {
  if (!text.endsWith('$')) return false;
  let bs = 0;
  for (let i = text.length - 2; i >= 0 && text[i] === '\\'; i--) bs++;
  return bs % 2 === 0;
}

const SPACES_256 = ' '.repeat(256);
const SHELL_ARG_META_RE = /[\s"'`|&;<>()$]/;
const QUOTE_SINGLE_ESC_RE = /'/g;

export function makeSpaces(n: number): string {
  return n <= 256 ? SPACES_256.slice(0, n) : ' '.repeat(n);
}

export function quoteArgvToken(token: string): string {
  if (token.length === 0) return "''";
  return SHELL_ARG_META_RE.test(token) ? `'${token.replace(QUOTE_SINGLE_ESC_RE, "'\\''")}'` : token;
}

export function scanLastPlainSegmentDelim(body: string, start: number, end: number): number {
  for (let i = end - 1; i >= start; i--) {
    const ch = body[i];
    if (ch === '\n' || ch === ';' || ch === '&' || ch === '|' || ch === '`' || ch === '(' || (ch === '{' && body[i - 1] !== '$')) return i;
  }
  return -1;
}

/** [INTENT]: Decode POSIX ANSI-C ($'...') escape sequences into normalized command text for body scanners. */
export function decodeAnsiCString(raw: string): string {
  if (!raw.includes('\\')) return raw;
  let out = '';
  for (let i = 0; i < raw.length; i++) {
    const ch = raw.charAt(i);
    if (ch !== '\\' || i + 1 >= raw.length) { out += ch; continue; }
    const esc = raw.charAt(i + 1);
    const simple = Object.hasOwn(ANSI_C_SIMPLE_ESCAPES, esc) ? ANSI_C_SIMPLE_ESCAPES[esc] : undefined;
    if (simple !== undefined) { out += simple; i++; continue; }
    if (esc === 'x') {
      let hex = '';
      while (hex.length < 2 && HEX_DIGIT_RE.test(raw[i + 2 + hex.length] ?? '')) hex += raw.charAt(i + 2 + hex.length);
      if (hex.length > 0) { out += String.fromCharCode(parseInt(hex, 16)); i += 1 + hex.length; continue; }
    } else if (esc === 'u' || esc === 'U') {
      const maxDigits = esc === 'u' ? 4 : 8;
      let hex = '';
      while (hex.length < maxDigits && HEX_DIGIT_RE.test(raw[i + 2 + hex.length] ?? '')) hex += raw.charAt(i + 2 + hex.length);
      if (hex.length > 0) {
        const cp = parseInt(hex, 16);
        out += cp <= 0x10ffff ? String.fromCodePoint(cp) : '\\' + esc + hex;
        i += 1 + hex.length;
        continue;
      }
    } else if (OCT_DIGIT_RE.test(esc)) {
      let oct = esc;
      while (oct.length < 3 && OCT_DIGIT_RE.test(raw[i + 1 + oct.length] ?? '')) oct += raw.charAt(i + 1 + oct.length);
      out += String.fromCharCode(parseInt(oct, 8) & 0xff);
      i += oct.length;
      continue;
    } else if (esc === 'c' && i + 2 < raw.length) {
      const ctrl = raw.charCodeAt(i + 2);
      out += ctrl === 63 ? '\x7f' : String.fromCharCode(ctrl & 0x1f);
      i += 2;
      continue;
    }
    out += '\\' + esc;
    i++;
  }
  return out;
}

export function unescapeDoubleQuotedInner(raw: string): string {
  return raw.replace(/\\(["\\$`])/g, '$1');
}

function findDoubleQuotedParenSubstEnd(inner: string, contentStart: number): number {
  let depth = 1;
  let quote = '';
  let inAnsiC = false;
  let esc = false;
  for (let i = contentStart; i < inner.length; i++) {
    const ch = inner.charAt(i);
    if (esc) { esc = false; continue; }
    if (quote === "'") {
      if (inAnsiC && ch === '\\') { esc = true; continue; }
      if (ch === "'") { quote = ''; inAnsiC = false; }
      continue;
    }
    if (quote === '"') {
      if (ch === '\\') esc = true;
      else if (ch === '"') quote = '';
      continue;
    }
    if (ch === '\\') { esc = true; continue; }
    if (ch === '$') {
      if (inner[i + 1] === "'") { quote = "'"; inAnsiC = true; i++; continue; }
      if (inner[i + 1] === '"') { quote = '"'; i++; continue; }
    }
    if (ch === "'" || ch === '"') { quote = ch; continue; }
    if (ch === '#' && (i === contentStart || /[\s;(]/.test(inner[i - 1] ?? ''))) {
      const nl = inner.indexOf('\n', i + 1);
      if (nl === -1) return inner.length;
      i = nl;
      continue;
    }
    if (ch === '(') depth++;
    else if (ch === ')') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return inner.length;
}

function findDoubleQuotedBacktickEnd(inner: string, contentStart: number): number {
  let esc = false;
  for (let i = contentStart; i < inner.length; i++) {
    const ch = inner.charAt(i);
    if (esc) { esc = false; continue; }
    if (ch === '\\') { esc = true; continue; }
    if (ch === '`') return i;
  }
  return inner.length;
}

/** [INTENT]: Extract unescaped $(...) and `...` command substitutions executed inside double-quoted shell spans. */
export function extractDoubleQuotedCommandSubstitutions(inner: string): string[] {
  if (!inner.includes('$(') && !inner.includes('`')) return [];
  const results: string[] = [];
  let esc = false;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner.charAt(i);
    if (esc) { esc = false; continue; }
    if (ch === '\\') { esc = true; continue; }
    if (ch === '$' && inner[i + 1] === '(') {
      const end = findDoubleQuotedParenSubstEnd(inner, i + 2);
      const sub = inner.slice(i + 2, end).trim();
      if (sub.length > 0) results.push(sub);
      i = end;
      continue;
    }
    if (ch === '`') {
      const end = findDoubleQuotedBacktickEnd(inner, i + 1);
      const sub = inner.slice(i + 1, end).replace(/\\([\\`"$])/g, '$1').trim();
      if (sub.length > 0) results.push(sub);
      i = end;
    }
  }
  return results;
}

function consumeAnsiCSingleQuoted(seg: string, contentStart: number): { decoded: string; nextIdx: number } {
  let esc = false;
  let end = seg.length;
  for (let i = contentStart; i < seg.length; i++) {
    const ch = seg.charAt(i);
    if (esc) { esc = false; continue; }
    if (ch === '\\') { esc = true; continue; }
    if (ch === "'") { end = i; break; }
  }
  return { decoded: decodeAnsiCString(seg.slice(contentStart, end)), nextIdx: end < seg.length ? end : seg.length - 1 };
}

export function tokenizeShellSegment(seg: string): string[] {
  const tokens: string[] = [];
  let cur = '';
  let quote = '';
  let esc = false;
  for (let i = 0; i < seg.length; i++) {
    const ch = seg.charAt(i);
    if (esc) { cur += ch; esc = false; continue; }
    if (quote === '"') { if (ch === '\\') { esc = true; continue; } if (ch === '"') { quote = ''; continue; } cur += ch; continue; }
    if (quote === "'") { if (ch === "'") { quote = ''; continue; } cur += ch; continue; }
    if (ch === '\\') { esc = true; continue; }
    if (ch === '$' && seg[i + 1] === "'") {
      const { decoded, nextIdx } = consumeAnsiCSingleQuoted(seg, i + 2);
      cur += decoded;
      i = nextIdx;
      continue;
    }
    if (ch === '$' && seg[i + 1] === '"') { quote = '"'; i++; continue; }
    if (ch === "'" || ch === '"') { quote = ch; continue; }
    if (ch === ' ' || ch === '\t' || ch === '\r') { if (cur.length > 0) { tokens.push(cur); cur = ''; } continue; }
    cur += ch;
  }
  if (cur.length > 0) tokens.push(cur);
  return tokens;
}

function flushDoubleQuotedSubstitutions(text: string, start: number, end: number, segments: string[], depth: number): void {
  if (depth >= 6 || start === -1) return;
  for (const sub of extractDoubleQuotedCommandSubstitutions(text.slice(start + 1, end))) {
    splitShellSegmentsInto(sub, segments, depth + 1);
  }
}

function splitShellSegmentsInto(text: string, segments: string[], depth: number): void {
  let segStart = 0;
  let quote = '';
  let inAnsiC = false;
  let dqStart = -1;
  let esc = false, paramDepth = 0;
  for (let i = 0; i <= text.length; i++) {
    const ch = i < text.length ? text.charAt(i) : ';';
    if (i < text.length) {
      if (esc) { esc = false; continue; }
      if (quote === "'") {
        if (inAnsiC && ch === '\\') { esc = true; continue; }
        if (ch === "'") { quote = ''; inAnsiC = false; }
        continue;
      }
      if (quote === '"') {
        if (ch === '\\') { esc = true; }
        else if (ch === '"') {
          flushDoubleQuotedSubstitutions(text, dqStart, i, segments, depth);
          quote = '';
          dqStart = -1;
        }
        continue;
      }
      if (ch === '\\') { esc = true; continue; }
      if (ch === '$' && text[i + 1] === "'") { quote = "'"; inAnsiC = true; i++; continue; }
      if (ch === '$' && text[i + 1] === '"') { quote = '"'; dqStart = i + 1; i++; continue; }
      if (ch === "'" || ch === '"') { quote = ch; if (ch === '"') dqStart = i; continue; }
      if (ch === '$' && text[i + 1] === '{') { paramDepth++; i++; continue; }
      if (paramDepth > 0) { if (ch === '{') paramDepth++; else if (ch === '}') paramDepth--; continue; }
      if (ch !== ';' && ch !== '\n' && ch !== '&' && ch !== '|' && ch !== '{' && ch !== '}' && ch !== '(' && ch !== ')' && ch !== '`' && !(ch === '$' && text[i + 1] === '(')) continue;
    } else if (quote === '"') {
      flushDoubleQuotedSubstitutions(text, dqStart, text.length, segments, depth);
    }
    const piece = text.slice(segStart, i).trim();
    if (piece.length > 0) segments.push(piece);
    if (ch === '$' && text[i + 1] === '(') i++;
    segStart = i + 1;
  }
}

export function splitUnquotedShellSegments(text: string): string[] {
  const segments: string[] = [];
  splitShellSegmentsInto(text, segments, 0);
  return segments;
}

const ENV_OPT_VALUE_SHORT: ReadonlySet<string> = new Set(['C', 'u', 'a']);
const ENV_NESTED_DELIMS: ReadonlySet<string> = new Set([';', '\n', '&', '|', '{', '}', '(', ')', '`']);

/** [INTENT]: Skip GNU env options (incl. short clusters, --unset/--chdir/--argv0, --, -) and KEY=val assigns to locate inner command. */
export function skipLeadingEnvOptionsAndAssigns(tokens: readonly string[]): number {
  let i = 0;
  for (; i < tokens.length; i++) {
    const t = tokens[i] ?? '';
    if (t === '--') { i++; if (tokens[i] === '-') i++; break; }
    if (t === '-') { i++; break; }
    if (!t.startsWith('-')) { if (ENV_ASSIGN_RE.test(t)) continue; return i; }
    if (t.startsWith('--')) {
      const head = t.includes('=') ? t.slice(0, t.indexOf('=')) : t;
      if (!t.includes('=') && head.length >= 3 && ('--unset'.startsWith(head) || '--chdir'.startsWith(head) || '--argv0'.startsWith(head))) i++;
      continue;
    }
    for (let k = 1; k < t.length; k++) {
      const ch = t.charAt(k);
      if (ch === 'S') { if (k === t.length - 1) i++; break; }
      if (ENV_OPT_VALUE_SHORT.has(ch)) { if (k === t.length - 1) i++; break; }
    }
  }
  while (i < tokens.length && ENV_ASSIGN_RE.test(tokens[i] ?? '')) i++;
  return i;
}

/** [INTENT]: Concatenate glued plain-text suffixes after a nested shell quote span (`'v'im`, `'v'i'm'`). */
export function glueTrailingNestedText(chunk: string, nestedBodies: string[]): boolean {
  if (nestedBodies.length === 0) return false;
  if (chunk.length === 0) return true;
  let k = 0;
  while (k < chunk.length) {
    const ch = chunk.charAt(k);
    const code = chunk.charCodeAt(k);
    if (code === 32 || code === 9 || code === 10 || code === 13 || code === 11 || code === 12 || ENV_NESTED_DELIMS.has(ch)) break;
    k++;
  }
  if (k > 0) nestedBodies[nestedBodies.length - 1] += chunk.slice(0, k);
  return k === chunk.length;
}

export function decodeShellQuoteSpan(quote: string, isAnsiC: boolean, rawInner: string): string {
  return isAnsiC ? decodeAnsiCString(rawInner) : (quote === '"' ? unescapeDoubleQuotedInner(rawInner) : rawInner);
}

export function segmentHasEvalWrapper(segTokens: readonly string[], cmdIdx: number): boolean {
  const lim = cmdIdx >= 0 ? Math.min(cmdIdx + 1, segTokens.length) : segTokens.length;
  for (let k = 0; k < lim; k++) {
    if (wrapperBase(segTokens[k] ?? '') === 'eval') return true;
  }
  return false;
}

export function appendEvalPart(evalParts: string[] | null, text: string, fallbackPrefix: string): string[] {
  const parts = evalParts ?? [fallbackPrefix];
  parts.push(text);
  return parts;
}

export function flushEvalParts(evalParts: string[] | null, tail: string, nestedBodies: string[]): null {
  if (evalParts !== null) {
    if (tail.length > 0) evalParts.push(tail);
    const joined = evalParts.join('').trim();
    if (joined.length > 0) nestedBodies.push(joined);
  }
  return null;
}

export function flushPendingNested(
  evalParts: string[] | null,
  gluedNestedOpen: boolean,
  tail: string,
  nestedBodies: string[],
  allowKeepGlued: boolean,
): { evalParts: string[] | null; gluedNestedOpen: boolean } {
  if (evalParts !== null) return { evalParts: flushEvalParts(evalParts, tail, nestedBodies), gluedNestedOpen: false };
  const nextGlued = gluedNestedOpen && glueTrailingNestedText(tail, nestedBodies) && allowKeepGlued;
  return { evalParts: null, gluedNestedOpen: nextGlued };
}
