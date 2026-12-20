// @ts-nocheck
/**
 * [INTENT]: Guard custom `--issue-pattern` wrapped inside `(?:^|[^\w])(${pattern})\b` against quadratic leading loops.
 */
import { isSafeRegexPattern, parseBraceQuantifier, parseEscapeAtom, scanCharClass } from './security-regex.js';

const isAsciiWordCode = (c: number): boolean =>
  (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95;

const sameWordRange = (lo: number, hi: number): boolean =>
  lo <= hi && ((lo >= 48 && hi <= 57) || (lo >= 65 && hi <= 90) || (lo >= 97 && hi <= 122));

function isPureWordCharClass(body: string): boolean {
  if (!body || body.startsWith('^')) return false;
  let i = 0;
  while (i < body.length) {
    const ch = body[i] ?? '';
    if (ch === '\\') {
      const next = body[i + 1] ?? '';
      if (next !== 'd' && next !== 'w') return false;
      i += 2; continue;
    }
    if (i + 2 < body.length && body[i + 1] === '-') {
      if (!sameWordRange(body.charCodeAt(i), body.charCodeAt(i + 2))) return false;
      i += 3; continue;
    }
    if (!isAsciiWordCode(body.charCodeAt(i))) return false;
    i++;
  }
  return true;
}

function parseLeadingQuantifier(
  pattern: string,
  qIdx: number,
  limitEnd: number,
): { endIdx: number; unbounded: boolean; nullable: boolean } | null {
  if (qIdx >= limitEnd) return null;
  const ch = pattern[qIdx] ?? '';
  let unbounded = ch === '*' || ch === '+';
  let nullable = ch === '*' || ch === '?';
  let endIdx = qIdx + 1;
  if (ch === '{') {
    const brace = parseBraceQuantifier(pattern, qIdx);
    if (!brace || brace.endIdx > limitEnd) return null;
    nullable = brace.nullable;
    unbounded = pattern.slice(qIdx, brace.endIdx).endsWith(',}');
    endIdx = brace.endIdx;
  } else if (!unbounded && !nullable) {
    return null;
  }
  if (endIdx < limitEnd && pattern[endIdx] === '?') endIdx++;
  return { endIdx, unbounded, nullable };
}

function findMatchingGroupEnd(pattern: string, openIdx: number, limitEnd: number): number {
  let depth = 1, inClass = false, i = openIdx + 1;
  while (i < limitEnd && depth > 0) {
    const ch = pattern[i] ?? '';
    if (ch === '\\') { i += 2; continue; }
    if (inClass) { if (ch === ']') inClass = false; i++; continue; }
    if (ch === '[') { inClass = true; i++; continue; }
    if (ch === '(') depth++;
    else if (ch === ')') depth--;
    i++;
  }
  return depth === 0 ? i : -1;
}

function splitTopLevelBranches(pattern: string, start: number, end: number): Array<readonly [number, number]> {
  const branches: Array<readonly [number, number]> = [];
  let depth = 0, inClass = false, bStart = start;
  for (let i = start; i < end; i++) {
    const ch = pattern[i] ?? '';
    if (ch === '\\') { i++; continue; }
    if (inClass) { if (ch === ']') inClass = false; continue; }
    switch (ch) {
      case '[': inClass = true; break;
      case '(': depth++; break;
      case ')': depth = Math.max(0, depth - 1); break;
      case '|':
        if (depth === 0) { branches.push([bStart, i]); bStart = i + 1; }
        break;
      default: break;
    }
  }
  branches.push([bStart, end]);
  return branches;
}

interface LeadingInspectResult {
  unsafe: boolean;
  nullable: boolean;
  wordBarrier: boolean;
  anchored: boolean;
  wordOnly: boolean;
}

function inspectLeadingSlice(
  pattern: string,
  start: number,
  end: number,
  atTail: boolean,
  inheritedBarrier = false,
): LeadingInspectResult {
  let nullable = false;
  let allWordBarrier = true;
  let allAnchored = true;
  let allWordOnly = true;
  for (const [bStart, bEnd] of splitTopLevelBranches(pattern, start, end)) {
    const res = inspectLeadingBranch(pattern, bStart, bEnd, atTail, inheritedBarrier);
    if (res.unsafe) return { unsafe: true, nullable: false, wordBarrier: false, anchored: false, wordOnly: false };
    if (res.nullable) nullable = true;
    if (!res.wordBarrier) allWordBarrier = false;
    if (!res.anchored) allAnchored = false;
    if (!res.wordOnly) allWordOnly = false;
  }
  return { unsafe: false, nullable, wordBarrier: allWordBarrier, anchored: allAnchored && !nullable, wordOnly: allWordOnly };
}

// [INVARIANT]: hasBarrier requires a non-nullable ASCII-word atom before unbounded non-word loops to prevent O(N^2) leading-branch ReDoS.
function inspectLeadingBranch(
  pattern: string,
  start: number,
  end: number,
  atTail: boolean,
  inheritedBarrier = false,
): LeadingInspectResult {
  let p = start;
  let nullable = true;
  let hasBarrier = inheritedBarrier;
  let wordOnly = true;
  while (p < end) {
    const ch = pattern[p] ?? '';
    if (ch === '^') {
      if (!hasBarrier && nullable) return { unsafe: false, nullable: false, wordBarrier: true, anchored: true, wordOnly: false };
      wordOnly = false; p++; continue;
    }
    if (ch === '$') { wordOnly = false; p++; continue; }
    if (ch === '(') {
      const gEnd = findMatchingGroupEnd(pattern, p, end);
      if (gEnd === -1) return { unsafe: true, nullable: false, wordBarrier: false, anchored: false, wordOnly: false };
      const q = parseLeadingQuantifier(pattern, gEnd, end);
      if (!hasBarrier && q?.unbounded) return { unsafe: true, nullable: false, wordBarrier: false, anchored: false, wordOnly: false };
      const innerStart = pattern.startsWith('(?:', p) ? p + 3 : p + 1;
      const groupEndIdx = q ? q.endIdx : gEnd;
      const inner = inspectLeadingSlice(
        pattern,
        innerStart,
        gEnd - 1,
        atTail && groupEndIdx === end,
        hasBarrier && !q?.unbounded,
      );
      if (inner.unsafe || (q?.unbounded && !inner.wordOnly)) {
        return { unsafe: true, nullable: false, wordBarrier: false, anchored: false, wordOnly: false };
      }
      if (!inner.wordOnly) wordOnly = false;
      if (!q?.nullable && !inner.nullable) {
        if (!hasBarrier && nullable && inner.anchored) return { unsafe: false, nullable: false, wordBarrier: true, anchored: true, wordOnly: false };
        nullable = false;
        if (inner.wordBarrier) hasBarrier = true;
      }
      p = groupEndIdx;
      continue;
    }
    const atom = parseLeadingAtom(pattern, p, end);
    if (atom.zeroWidth) { wordOnly = false; p = atom.nextIdx; continue; }
    if (!atom.wordOnly) wordOnly = false;
    const q = parseLeadingQuantifier(pattern, atom.nextIdx, end);
    if (q?.unbounded && !atom.wordOnly && (!hasBarrier || !atTail || q.endIdx < end)) {
      return { unsafe: true, nullable: false, wordBarrier: false, anchored: false, wordOnly: false };
    }
    if (!q?.nullable) {
      nullable = false;
      if (atom.wordOnly) hasBarrier = true;
    }
    p = q ? q.endIdx : atom.nextIdx;
  }
  return { unsafe: false, nullable, wordBarrier: hasBarrier, anchored: false, wordOnly };
}

function parseLeadingAtom(pattern: string, i: number, end: number): { nextIdx: number; wordOnly: boolean; zeroWidth: boolean } {
  const ch = pattern[i] ?? '';
  if (ch === '\\') {
    const esc = parseEscapeAtom(pattern, i);
    const wordOnly = esc.ok && (esc.tag === 'digit' || esc.tag === 'word' || (esc.tag !== null && typeof esc.tag === 'object' && isAsciiWordCode(esc.tag.lit.charCodeAt(0))));
    return { nextIdx: Math.min(end, esc.nextIdx), wordOnly, zeroWidth: Boolean(esc.zeroWidth) };
  }
  if (ch === '[') {
    const cls = scanCharClass(pattern, i);
    const wordOnly = cls.endIdx !== -1 && isPureWordCharClass(pattern.slice(i + 1, cls.endIdx - 1));
    return { nextIdx: cls.endIdx === -1 ? end : cls.endIdx, wordOnly, zeroWidth: false };
  }
  if (ch === '.') return { nextIdx: i + 1, wordOnly: false, zeroWidth: false };
  return { nextIdx: i + 1, wordOnly: isAsciiWordCode(ch.charCodeAt(0)), zeroWidth: false };
}

/** [INTENT]: Guard custom `--issue-pattern` wrapped inside `(?:^|[^\w])(${pattern})\b` against quadratic leading loops. */
export function isSafeCustomIssuePattern(pattern: string, maxLen = 500): boolean {
  if (!isSafeRegexPattern(pattern, maxLen)) return false;
  return !inspectLeadingSlice(pattern, 0, pattern.length, true).unsafe;
}
