// @ts-nocheck
/**
 * [INTENT]: Pure, zero-dependency shell escape decoders shared across `src/shell-ir/` and interceptor scanners.
 * [BOUNDARY]: Leaf module with zero imports so escape decoding stays decoupled from substitution scanners.
 */

const ANSI_C_SIMPLE_ESCAPES: Readonly<Record<string, string>> = {
  a: '\x07', b: '\b', e: '\x1b', E: '\x1b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v', '\\': '\\', "'": "'", '"': '"', '?': '?',
};

const HEX_DIGIT_RE = /^[0-9a-fA-F]$/;
const OCT_DIGIT_RE = /^[0-7]$/;
const PWSH_NON_DELIM_BACKTICK_ESC_RE = /(``)|`(?![0abefnrtv\r\n"'`;|&$])([^\r\n])/g;

export const PWSH_SIMPLE_ESCAPES: ReadonlyMap<string, string> = new Map([
  ['0', '\0'], ['a', '\x07'], ['b', '\b'], ['e', '\x1b'], ['f', '\f'], ['n', '\n'], ['r', '\r'], ['t', '\t'], ['v', '\v'],
]);

const PWSH_DQ_JUMP_RE = /`|["\u201c\u201d\u201e]{2}/g;
const UNESCAPE_DQ_SINGLE_PASS_RE = /\\(\r?\n|["\\$`])/g;

export function decodePwshDoubleQuotedInner(raw: string): string {
  if (!raw.includes('`') && !raw.includes('""') && !raw.includes('\u201c') && !raw.includes('\u201d') && !raw.includes('\u201e')) return raw;
  let out = '';
  let last = 0;
  PWSH_DQ_JUMP_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = PWSH_DQ_JUMP_RE.exec(raw)) !== null) {
    const i = m.index;
    if (i > last) out += raw.slice(last, i);
    if (m[0].length === 2) {
      out += m[0].charAt(0);
      last = i + 2;
      PWSH_DQ_JUMP_RE.lastIndex = last;
      continue;
    }
    if (i + 1 >= raw.length) {
      out += '`';
      last = raw.length;
      break;
    }
    const esc = raw.charAt(i + 1);
    if (esc === '\r' && raw[i + 2] === '\n') { last = i + 3; }
    else if (esc === '\n') { last = i + 2; }
    else { out += PWSH_SIMPLE_ESCAPES.get(esc) ?? esc; last = i + 2; }
    PWSH_DQ_JUMP_RE.lastIndex = last;
  }
  return last < raw.length ? out + raw.slice(last) : out;
}

/** [INTENT]: Decode POSIX ANSI-C ($'...') escape sequences into normalized command text. */
export function decodeAnsiCString(raw: string): string {
  if (!raw.includes('\\')) return raw;
  let out = '';
  let last = 0;
  for (let i = raw.indexOf('\\'); i !== -1; i = raw.indexOf('\\', i)) {
    if (i > last) out += raw.slice(last, i);
    if (i + 1 >= raw.length) { out += '\\'; last = raw.length; break; }
    const esc = raw.charAt(i + 1);
    const simple = Object.hasOwn(ANSI_C_SIMPLE_ESCAPES, esc) ? ANSI_C_SIMPLE_ESCAPES[esc] : undefined;
    if (simple !== undefined) { out += simple; i += 2; last = i; continue; }
    if (esc === 'x') {
      let hex = '';
      while (hex.length < 2 && HEX_DIGIT_RE.test(raw[i + 2 + hex.length] ?? '')) hex += raw.charAt(i + 2 + hex.length);
      if (hex.length > 0) { out += String.fromCharCode(parseInt(hex, 16)); i += 2 + hex.length; last = i; continue; }
    } else if (esc === 'u' || esc === 'U') {
      const maxDigits = esc === 'u' ? 4 : 8;
      let hex = '';
      while (hex.length < maxDigits && HEX_DIGIT_RE.test(raw[i + 2 + hex.length] ?? '')) hex += raw.charAt(i + 2 + hex.length);
      if (hex.length > 0) {
        const cp = parseInt(hex, 16);
        out += cp <= 0x10ffff ? String.fromCodePoint(cp) : `\\${esc}${hex}`;
        i += 2 + hex.length;
        last = i;
        continue;
      }
    } else if (OCT_DIGIT_RE.test(esc)) {
      let oct = esc;
      while (oct.length < 3 && OCT_DIGIT_RE.test(raw[i + 1 + oct.length] ?? '')) oct += raw.charAt(i + 1 + oct.length);
      out += String.fromCharCode(parseInt(oct, 8) & 0xff);
      i += 1 + oct.length;
      last = i;
      continue;
    } else if (esc === 'c' && i + 2 < raw.length) {
      if (raw[i + 2] === '\\' && raw[i + 3] === '\\') {
        out += String.fromCharCode(0x5c & 0x1f);
        i += 4;
      } else {
        const ctrl = raw.charCodeAt(i + 2);
        out += ctrl === 63 ? '\x7f' : String.fromCharCode(ctrl & 0x1f);
        i += 3;
      }
      last = i;
      continue;
    }
    out += `\\${esc}`;
    i += 2;
    last = i;
  }
  return last < raw.length ? out + raw.slice(last) : out;
}

export function unescapeDoubleQuotedInner(raw: string): string {
  if (!raw.includes('\\')) return raw;
  return raw.replace(UNESCAPE_DQ_SINGLE_PASS_RE, (_m, ch: string) => (ch === '\n' || ch === '\r\n' ? '' : ch));
}

export function stripPwshNonDelimBacktickEscapes(text: string): string {
  return text.includes('`')
    ? text.replace(PWSH_NON_DELIM_BACKTICK_ESC_RE, (_m, dbl: string | undefined, ch: string | undefined) => dbl ?? ch ?? '')
    : text;
}

/**
 * [INTENT]: Single SSoT scanner for POSIX ANSI-C `$'...'` single-quoted spans.
 * Returns the index of the closing `'`, or `source.length` when unterminated.
 */
export function findAnsiCSingleQuoteClose(source: string, contentStart: number): number {
  let k = contentStart;
  while (k < source.length) {
    const ch = source[k];
    if (ch === '\\') { k += 2; continue; }
    if (ch === "'") return k;
    k++;
  }
  return source.length;
}
