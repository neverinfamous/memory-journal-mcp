// @ts-nocheck
type AtomTag = 'dot' | 'word' | 'digit' | 'space' | 'alpha' | 'class' | 'group' | { lit: string };

interface GroupFrame {
  entryTags: AtomTag[];
  activeTags: AtomTag[];
  exitTags: AtomTag[];
  hasQuantifier: boolean;
  hasAlternation: boolean;
  hasDot: boolean;
  sawAtomSinceSep: boolean;
  lastAtomTag: AtomTag | null;
}

const SINGLE_SPACE_RE = /^\s$/;
const DIGITS_ONLY_RE = /^\d+$/;

function litMatchesTag(ch: string, tag: AtomTag): boolean {
  const lc = ch.toLowerCase();
  if (tag === 'digit') return ch >= '0' && ch <= '9';
  if (tag === 'alpha') return lc >= 'a' && lc <= 'z';
  if (tag === 'word') return (lc >= 'a' && lc <= 'z') || (ch >= '0' && ch <= '9') || ch === '_';
  if (tag === 'space') return SINGLE_SPACE_RE.test(ch);
  return true;
}

function tagsOverlap(a: AtomTag, b: AtomTag): boolean {
  if (a === 'dot' || b === 'dot' || a === 'class' || b === 'class' || a === 'group' || b === 'group') return true;
  if (typeof a === 'object' && typeof b === 'object') return a.lit.toLowerCase() === b.lit.toLowerCase();
  if (typeof a === 'object') return litMatchesTag(a.lit, b);
  if (typeof b === 'object') return litMatchesTag(b.lit, a);
  if (a === 'word' || b === 'word') return a !== 'space' && b !== 'space';
  return a === b;
}

function mergeUniqueTags(target: AtomTag[], additions: readonly AtomTag[]): void {
  for (const tag of additions) {
    const exists = target.some((t) =>
      typeof t === 'object' && typeof tag === 'object' ? t.lit.toLowerCase() === tag.lit.toLowerCase() : t === tag,
    );
    if (!exists) target.push(tag);
  }
}

const HEX_RE = /^[0-9a-fA-F]+$/;

export function parseEscapeAtom(
  pattern: string,
  i: number,
): { ok: boolean; nextIdx: number; zeroWidth?: boolean; tag: AtomTag | null } {
  if (i + 1 >= pattern.length) return { ok: false, nextIdx: i, tag: null };
  const esc = pattern[i + 1] ?? '';
  if ((esc >= '1' && esc <= '9') || esc === 'k' || esc === 'B' || esc === '0' || esc === 'c' || esc === 'p' || esc === 'P') {
    return { ok: false, nextIdx: i, tag: null };
  }
  if (esc === 'b') return { ok: true, nextIdx: i + 2, zeroWidth: true, tag: null };
  if (esc === 'd') return { ok: true, nextIdx: i + 2, tag: 'digit' };
  if (esc === 's') return { ok: true, nextIdx: i + 2, tag: 'space' };
  if (esc === 'w') return { ok: true, nextIdx: i + 2, tag: 'word' };
  if (esc === 'D' || esc === 'W' || esc === 'S') return { ok: true, nextIdx: i + 2, tag: 'dot' };
  if (esc === 'n') return { ok: true, nextIdx: i + 2, tag: { lit: '\n' } };
  if (esc === 'r') return { ok: true, nextIdx: i + 2, tag: { lit: '\r' } };
  if (esc === 't') return { ok: true, nextIdx: i + 2, tag: { lit: '\t' } };
  if (esc === 'v') return { ok: true, nextIdx: i + 2, tag: { lit: '\v' } };
  if (esc === 'f') return { ok: true, nextIdx: i + 2, tag: { lit: '\f' } };
  if (esc === 'x') {
    const hex = pattern.slice(i + 2, i + 4);
    if (hex.length !== 2 || !HEX_RE.test(hex)) return { ok: false, nextIdx: i, tag: null };
    return { ok: true, nextIdx: i + 4, tag: { lit: String.fromCharCode(parseInt(hex, 16)) } };
  }
  if (esc === 'u') {
    if (pattern[i + 2] === '{') return { ok: false, nextIdx: i, tag: null };
    const hex = pattern.slice(i + 2, i + 6);
    if (hex.length !== 4 || !HEX_RE.test(hex)) return { ok: false, nextIdx: i, tag: null };
    return { ok: true, nextIdx: i + 6, tag: { lit: String.fromCharCode(parseInt(hex, 16)) } };
  }
  return { ok: true, nextIdx: i + 2, tag: { lit: esc } };
}

function classifyCharClass(body: string): AtomTag {
  if (body.startsWith('^')) return 'dot';
  for (let i = 0; i < body.length; i++) {
    if (body[i] === '\\') {
      const esc = body[i + 1];
      if (esc === 'S' || esc === 'W' || esc === 'D') return 'dot';
      i++;
    }
  }
  if (body === '0-9' || body === '\\d') return 'digit';
  if (body === 'A-Z' || body === 'a-z' || body === 'A-Za-z' || body === 'a-zA-Z') return 'alpha';
  return 'class';
}

export function scanCharClass(pattern: string, start: number): { endIdx: number; tag: AtomTag } {
  let i = start + 1;
  if (i < pattern.length && pattern[i] === '^') i++;
  while (i < pattern.length) {
    if (pattern[i] === '\\') { i += 2; continue; }
    if (pattern[i] === ']') return { endIdx: i + 1, tag: classifyCharClass(pattern.slice(start + 1, i)) };
    i++;
  }
  return { endIdx: -1, tag: 'class' };
}

export function parseBraceQuantifier(pattern: string, start: number): { endIdx: number; nullable: boolean } | null {
  const closeIdx = pattern.indexOf('}', start + 1);
  if (closeIdx === -1) return null;
  const body = pattern.slice(start + 1, closeIdx);
  const comma = body.indexOf(',');
  const minStr = comma === -1 ? body : body.slice(0, comma);
  const maxStr = comma === -1 ? minStr : body.slice(comma + 1);
  if (!DIGITS_ONLY_RE.test(minStr) || (maxStr !== '' && !DIGITS_ONLY_RE.test(maxStr))) return null;
  const minVal = Number(minStr);
  const maxVal = maxStr === '' ? minVal : Number(maxStr);
  if (minVal > 100 || maxVal > 100 || (maxStr !== '' && maxVal < minVal)) return null;
  return { endIdx: closeIdx + 1, nullable: minVal === 0 };
}

const isQuantifierChar = (ch: string): boolean => ch === '*' || ch === '+' || ch === '?' || ch === '{';

function newGroupFrame(inheritedTags: readonly AtomTag[]): GroupFrame {
  return {
    entryTags: [...inheritedTags],
    activeTags: [...inheritedTags],
    exitTags: [],
    hasQuantifier: false,
    hasAlternation: false,
    hasDot: false,
    sawAtomSinceSep: false,
    lastAtomTag: null,
  };
}

function applyQuantifierToken(pattern: string, i: number, top: GroupFrame): number {
  if (top.lastAtomTag === null) return -1;
  top.hasQuantifier = true;
  let nullable = pattern[i] === '*' || pattern[i] === '?';
  let nextIdx = i + 1;
  if (pattern[i] === '{') {
    const brace = parseBraceQuantifier(pattern, i);
    if (!brace) return -1;
    nullable = brace.nullable;
    nextIdx = brace.endIdx;
  }
  if (pattern[nextIdx] === '?') nextIdx++;
  if (isQuantifierChar(pattern[nextIdx] ?? '')) return -1;
  for (const prevTag of top.activeTags) {
    if (tagsOverlap(prevTag, top.lastAtomTag)) return -1;
  }
  if (!nullable) top.activeTags = [top.lastAtomTag];
  else mergeUniqueTags(top.activeTags, [top.lastAtomTag]);
  top.lastAtomTag = null;
  return nextIdx;
}

function closeRegexGroup(stack: GroupFrame[], nextCh: string): boolean {
  if (stack.length <= 1) return false;
  const closed = stack.pop();
  const parent = stack[stack.length - 1];
  if (!closed || !parent || !closed.sawAtomSinceSep) return false;
  if (closed.hasQuantifier) parent.hasQuantifier = true;
  if (closed.hasAlternation) parent.hasAlternation = true;
  if (closed.hasDot) parent.hasDot = true;
  const unsafeGroup = closed.hasQuantifier || closed.hasAlternation || closed.hasDot;
  if (unsafeGroup && isQuantifierChar(nextCh)) return false;

  parent.sawAtomSinceSep = true;
  if (isQuantifierChar(nextCh)) {
    parent.lastAtomTag = 'class';
  } else {
    mergeUniqueTags(closed.exitTags, closed.activeTags);
    parent.activeTags = closed.exitTags;
    parent.lastAtomTag = null;
  }
  return true;
}

interface ScanCounters {
  totalQuantifiers: number;
  totalAlternations: number;
  totalWildcards: number;
}

function handleEscapeStep(pattern: string, i: number, top: GroupFrame, c: ScanCounters): number | 'fail' {
  const esc = parseEscapeAtom(pattern, i);
  if (!esc.ok) return 'fail';
  if (esc.zeroWidth) return isQuantifierChar(pattern[esc.nextIdx] ?? '') ? 'fail' : esc.nextIdx;
  if (esc.tag === 'dot') {
    if (++c.totalWildcards > 2) return 'fail';
    top.hasDot = true;
  }
  top.lastAtomTag = esc.tag;
  top.sawAtomSinceSep = true;
  return esc.nextIdx;
}

function handleCharClassStep(pattern: string, i: number, top: GroupFrame, c: ScanCounters): number | 'fail' {
  const cls = scanCharClass(pattern, i);
  if (cls.endIdx === -1) return 'fail';
  if (cls.tag === 'dot') {
    if (++c.totalWildcards > 2) return 'fail';
    top.hasDot = true;
  }
  top.lastAtomTag = cls.tag;
  top.sawAtomSinceSep = true;
  return cls.endIdx;
}

function handleLiteralOrDotStep(pattern: string, i: number, ch: string, top: GroupFrame, c: ScanCounters): number | 'continue' | 'fail' {
  if (ch === '^' || ch === '$') return isQuantifierChar(pattern[i + 1] ?? '') ? 'fail' : 'continue';
  if (ch === '.') {
    if (++c.totalWildcards > 2) return 'fail';
    top.hasDot = true;
    top.lastAtomTag = 'dot';
    top.sawAtomSinceSep = true;
    return i + 1;
  }
  top.lastAtomTag = { lit: ch };
  top.sawAtomSinceSep = true;
  return i + 1;
}

/** [INTENT]: Linear O(N) static validator capping quantifier/alternation/wildcard counts and rejecting nested, overlapping, backreferencing, or lookaround ReDoS regexes (leading unbounded loops require `isSafeCustomIssuePattern`). */
export function isSafeRegexPattern(pattern: string, maxLen = 500): boolean {
  if (!pattern || pattern.length > maxLen) return false;
  const stack: GroupFrame[] = [newGroupFrame([])];
  const counters: ScanCounters = { totalQuantifiers: 0, totalAlternations: 0, totalWildcards: 0 };
  let i = 0;

  while (i < pattern.length) {
    const ch = pattern[i] ?? '';
    const top = stack[stack.length - 1];
    if (!top) return false;
    switch (ch) {
      case '\\': {
        const next = handleEscapeStep(pattern, i, top, counters);
        if (next === 'fail') return false;
        i = next;
        break;
      }
      case '[': {
        const next = handleCharClassStep(pattern, i, top, counters);
        if (next === 'fail') return false;
        i = next;
        break;
      }
      case '(': {
        if (pattern[i + 1] === '?') { if (pattern[i + 2] !== ':') return false; i += 3; }
        else { i++; }
        stack.push(newGroupFrame(top.activeTags));
        continue;
      }
      case ')': {
        if (!closeRegexGroup(stack, pattern[i + 1] ?? '')) return false;
        i++;
        continue;
      }
      case '|': {
        if (!top.sawAtomSinceSep || ++counters.totalAlternations > 16) return false;
        mergeUniqueTags(top.exitTags, top.activeTags);
        top.activeTags = [...top.entryTags]; top.hasAlternation = true; top.sawAtomSinceSep = false; top.lastAtomTag = null; i++;
        continue;
      }
      default: {
        if (isQuantifierChar(ch)) {
          if (++counters.totalQuantifiers > 16) return false;
          const nextIdx = applyQuantifierToken(pattern, i, top);
          if (nextIdx === -1) return false;
          i = nextIdx;
          continue;
        }
        const next = handleLiteralOrDotStep(pattern, i, ch, top, counters);
        if (next === 'fail') return false;
        if (next === 'continue') { i++; continue; }
        i = next;
        break;
      }
    }
    const atom = top.lastAtomTag;
    if (!isQuantifierChar(pattern[i] ?? '') && atom !== null && top.activeTags.length > 0) {
      top.activeTags = top.activeTags.filter((t) => tagsOverlap(t, atom));
    }
  }
  const root = stack[0];
  return stack.length === 1 && root !== undefined && (!root.hasAlternation || root.sawAtomSinceSep);
}

const MAX_ERE_PATTERN_LEN = 4096;
const POSIX_RE_DUP_MAX = 255;

function parsePosixDupMax(pattern: string, openIdx: number): { endIdx: number; maxCount: number; exceeds: boolean } | null {
  let j = openIdx + 1;
  for (; j < pattern.length; j++) {
    const ch = pattern.charCodeAt(j);
    if (ch !== 44 && (ch < 48 || ch > 57)) break;
  }
  if (pattern.charCodeAt(j) !== 125) return null;
  const parts = pattern.slice(openIdx + 1, j).split(',');
  if (parts.length > 2) return null;
  if (!parts.every((p, idx) => (idx === 1 && p === '') || DIGITS_ONLY_RE.test(p))) return null;
  let maxCount = 1;
  let exceeds = false;
  for (const p of parts) {
    if (p === '') continue;
    const n = Number(p);
    if (n > POSIX_RE_DUP_MAX) exceeds = true;
    if (n > maxCount) maxCount = n;
  }
  return { endIdx: j, maxCount, exceeds };
}

/** [INTENT]: Syntax-check `--grep` before passing `-E` to `git log` so unmatched `(`, `[`, or JS/PCRE modifiers degrade safely to `--fixed-strings`. */
export function isValidExtendedRegex(pattern: string): boolean {
  if (pattern.length > MAX_ERE_PATTERN_LEN) return false;
  let inClass = false;
  const groupStack: number[] = [1];
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (inClass) {
      if (ch === ']') inClass = false;
      continue;
    }
    if (ch === '\\') { i++; continue; }
    if (ch === '[') {
      inClass = true;
      if (pattern[i + 1] === '^') i++;
      if (pattern[i + 1] === ']') i++;
      continue;
    }
    if (ch === '(') {
      if (pattern[i + 1] === '?') return false;
      groupStack.push(1);
      continue;
    }
    if (ch === ')') {
      const closed = groupStack.pop() ?? 1;
      const topIdx = Math.max(0, groupStack.length - 1);
      const next = pattern[i + 1] === '{' ? parsePosixDupMax(pattern, i + 1) : null;
      if (next) {
        if (next.exceeds || closed * next.maxCount > POSIX_RE_DUP_MAX) return false;
        groupStack[topIdx] = Math.max(groupStack[topIdx] ?? 1, closed * next.maxCount);
        i = next.endIdx;
      } else {
        groupStack[topIdx] = Math.max(groupStack[topIdx] ?? 1, closed);
      }
      continue;
    }
    if (ch === '{') {
      const dup = parsePosixDupMax(pattern, i);
      if (dup) {
        if (dup.exceeds) return false;
        const topIdx = Math.max(0, groupStack.length - 1);
        groupStack[topIdx] = Math.max(groupStack[topIdx] ?? 1, dup.maxCount);
        i = dup.endIdx;
      }
    }
  }
  try {
    // [BOUNDARY]: Intentional non-/u compile avoids JS Unicode-mode rejections when syntax-checking git -E patterns (Annex B differs from POSIX ERE on identity escapes).
    new RegExp(pattern);
    return true;
  } catch {
    return false;
  }
}
