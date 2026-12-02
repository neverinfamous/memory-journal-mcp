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
  let hasToken = false;
  for (let i = 0; i < seg.length; i++) {
    const ch = seg.charAt(i);
    if (esc) { cur += ch; esc = false; hasToken = true; continue; }
    if (quote === '"') { if (ch === '\\') { esc = true; continue; } if (ch === '"') { quote = ''; continue; } cur += ch; continue; }
    if (quote === "'") { if (ch === "'") { quote = ''; continue; } cur += ch; continue; }
    if (ch === '\\') { esc = true; hasToken = true; continue; }
    if (ch === '$' && seg[i + 1] === "'") {
      const { decoded, nextIdx } = consumeAnsiCSingleQuoted(seg, i + 2);
      cur += decoded;
      hasToken = true;
      i = nextIdx;
      continue;
    }
    if (ch === '$' && seg[i + 1] === '"') { quote = '"'; hasToken = true; i++; continue; }
    if (ch === "'" || ch === '"') { quote = ch; hasToken = true; continue; }
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
      if (hasToken) { tokens.push(cur); cur = ''; hasToken = false; }
      continue;
    }
    cur += ch;
    hasToken = true;
  }
  if (hasToken) tokens.push(cur);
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
        else if (ch === '$' && text[i + 1] === '(') {
          const end = findDoubleQuotedParenSubstEnd(text, i + 2);
          i = end < text.length ? end : text.length - 1;
        } else if (ch === '"') {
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
