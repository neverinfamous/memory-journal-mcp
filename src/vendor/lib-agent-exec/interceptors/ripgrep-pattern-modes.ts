// @ts-nocheck
import { inspectCombinedShortFlag } from '../command-utils.js';
import { RG_VALUE_FLAG_SET } from './ripgrep-hyphen-heal.js';
import { type ExecutionContext } from './types.js';
import { ANSI_RESET, ANSI_WARN } from '../ansi.js';

const POSIX_CLASS_STICKY_RE = /:\^?[a-zA-Z]{1,16}:]/y;

/**
 * [INTENT]: Linear-time scanner detecting unescaped PCRE2 look-around assertions (`(?=`, `(?!`, `(?<=`, `(?<!`)
 * outside character classes so `rg` can auto-enable `--pcre2` instead of failing with a Rust regex parse error.
 */
export function containsPcre2Lookaround(pattern: string): boolean {
  let inCharClass = false;
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === '\\') { i++; continue; }
    if (inCharClass) {
      if (ch === '[' && pattern[i + 1] === ':') {
        POSIX_CLASS_STICKY_RE.lastIndex = i + 1;
        if (POSIX_CLASS_STICKY_RE.test(pattern)) { i = POSIX_CLASS_STICKY_RE.lastIndex - 1; continue; }
      }
      if (ch === ']') inCharClass = false;
      continue;
    }
    if (ch === '[') {
      inCharClass = true;
      if (pattern[i + 1] === '^') i++;
      if (pattern[i + 1] === ']') i++;
      continue;
    }
    if (ch === '(' && pattern[i + 1] === '?') {
      const next2 = pattern[i + 2];
      if (next2 === '=' || next2 === '!') return true;
      if (next2 === '<' && (pattern[i + 3] === '=' || pattern[i + 3] === '!')) return true;
    }
  }
  return false;
}

const CLASS_OPEN_NONE = 0;
const CLASS_OPEN_BRACKET = 1;
const CLASS_OPEN_CARET = 2;

/**
 * [INTENT]: Strictly linear-time O(N) scanner detecting patterns where Rust regex's nested character-class
 * rules leave `[...]` unclosed (`rustDepth > 0`) while PCRE2's flat character-class rules close cleanly
 * (e.g. `\bas\s+[A-Z{[]|:\s*any\b`), so `rg` can auto-enable `--pcre2` instead of exiting code 2.
 */
export function needsPcre2ForFlatCharClass(pattern: string): boolean {
  const firstOpen = pattern.indexOf('[');
  if (firstOpen === -1 || pattern.indexOf('[', firstOpen + 1) === -1) return false;
  let inFlatClass = false;
  let flatJustOpened: number = CLASS_OPEN_NONE;
  let rustDepth = 0;
  let rustJustOpened: number = CLASS_OPEN_NONE;
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === '\\') {
      flatJustOpened = CLASS_OPEN_NONE;
      rustJustOpened = CLASS_OPEN_NONE;
      i++;
    } else if (ch === '[') {
      let consumedPosix = false;
      if ((inFlatClass || rustDepth > 0) && pattern[i + 1] === ':') {
        POSIX_CLASS_STICKY_RE.lastIndex = i + 1;
        if (POSIX_CLASS_STICKY_RE.test(pattern)) {
          i = POSIX_CLASS_STICKY_RE.lastIndex - 1;
          flatJustOpened = CLASS_OPEN_NONE;
          rustJustOpened = CLASS_OPEN_NONE;
          consumedPosix = true;
        }
      }
      if (!consumedPosix) {
        if (!inFlatClass) {
          inFlatClass = true;
          flatJustOpened = CLASS_OPEN_BRACKET;
        } else {
          flatJustOpened = CLASS_OPEN_NONE;
        }
        rustDepth++;
        rustJustOpened = CLASS_OPEN_BRACKET;
      }
    } else if (ch === '^') {
      flatJustOpened = inFlatClass && flatJustOpened === CLASS_OPEN_BRACKET ? CLASS_OPEN_CARET : CLASS_OPEN_NONE;
      rustJustOpened = rustDepth > 0 && rustJustOpened === CLASS_OPEN_BRACKET ? CLASS_OPEN_CARET : CLASS_OPEN_NONE;
    } else if (ch === ']') {
      if (inFlatClass) {
        if (flatJustOpened !== CLASS_OPEN_NONE) flatJustOpened = CLASS_OPEN_NONE;
        else inFlatClass = false;
      }
      if (rustDepth > 0) {
        if (rustJustOpened !== CLASS_OPEN_NONE) rustJustOpened = CLASS_OPEN_NONE;
        else rustDepth--;
      }
    } else {
      flatJustOpened = CLASS_OPEN_NONE;
      rustJustOpened = CLASS_OPEN_NONE;
    }
  }
  return !inFlatClass && rustDepth > 0;
}

function isHexNewlineBrace(pattern: string, start: number): boolean {
  const limit = Math.min(pattern.length, start + 9);
  let k = start;
  while (k < limit && pattern.charCodeAt(k) === 48) k++;
  if (k >= limit) return false;
  const ch = pattern.charCodeAt(k);
  return (ch === 97 || ch === 65) && k + 1 < limit && pattern.charCodeAt(k + 1) === 125;
}

function hasZeroPrefixThenA(pattern: string, start: number, zeroCount: number): boolean {
  if (start + zeroCount + 1 > pattern.length) return false;
  for (let k = 0; k < zeroCount; k++) {
    if (pattern.charCodeAt(start + k) !== 48) return false;
  }
  const last = pattern.charCodeAt(start + zeroCount);
  return last === 97 || last === 65;
}

function isNewlineEscapeAt(pattern: string, slashIdx: number): boolean {
  const esc = pattern[slashIdx + 1];
  if (esc === 'n' || esc === '\n') return true;
  if (esc !== 'x' && esc !== 'u' && esc !== 'U') return false;
  if (pattern[slashIdx + 2] === '{') return isHexNewlineBrace(pattern, slashIdx + 3);
  if (esc === 'x') return hasZeroPrefixThenA(pattern, slashIdx + 2, 1);
  if (esc === 'u') return hasZeroPrefixThenA(pattern, slashIdx + 2, 3);
  return hasZeroPrefixThenA(pattern, slashIdx + 2, 7);
}

/**
 * [INTENT]: Strictly linear-time O(N) scanner detecting unescaped literal newline patterns (`\n`, `\x0a`, `\u000a`,
 * `\<LF>`, raw LF) outside negated character classes (`[^...]`) so `rg` can auto-enable `--multiline` instead of exiting code 2.
 */
export function containsRipgrepLiteralNewline(pattern: string, pcre2Mode = false): boolean {
  if (!pattern.includes('\n') && !pattern.includes('\\')) return false;
  let negatedStack: boolean[] | undefined;
  let negatedParity = false;
  let inLiteralSpan = false;
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === undefined) continue;
    if (inLiteralSpan) {
      if (ch === '\\' && pattern[i + 1] === 'E') { inLiteralSpan = false; i++; }
      else if (ch === '\n' && !negatedParity) return true;
      continue;
    }
    if (ch === '\n') {
      if (!negatedParity) return true;
      continue;
    }
    if (ch === '\\') {
      if (pcre2Mode && pattern[i + 1] === 'Q') { inLiteralSpan = true; i++; continue; }
      if (!negatedParity && isNewlineEscapeAt(pattern, i)) return true;
      i++;
      continue;
    }
    if (ch === '[') {
      const inClass = negatedStack !== undefined && negatedStack.length > 0;
      if (inClass && pattern[i + 1] === ':') {
        POSIX_CLASS_STICKY_RE.lastIndex = i + 1;
        if (POSIX_CLASS_STICKY_RE.test(pattern)) { i = POSIX_CLASS_STICKY_RE.lastIndex - 1; continue; }
      }
      if (pcre2Mode && inClass) continue;
      const isNegated = pattern[i + 1] === '^';
      (negatedStack ??= []).push(isNegated);
      if (isNegated) { negatedParity = !negatedParity; i++; }
      if (pattern[i + 1] === ']') i++;
      continue;
    }
    if (ch === ']' && negatedStack !== undefined && negatedStack.length > 0) {
      if (negatedStack.pop() === true) negatedParity = !negatedParity;
    }
  }
  return false;
}

function collectRipgrepPatterns(args: readonly string[], hasPatternFlag: boolean, prePatternIdx: number): string[] {
  if (!hasPatternFlag) {
    const pat = prePatternIdx !== -1 ? args[prePatternIdx] : undefined;
    return pat !== undefined ? [pat] : [];
  }
  const patterns: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === undefined || arg === '--') break;
    if (!arg.startsWith('-')) continue;
    if (arg === '-e' || arg === '--regexp') {
      const next = args[i + 1];
      if (next !== undefined) patterns.push(next);
      i++;
      continue;
    }
    if (arg.startsWith('--regexp=')) {
      patterns.push(arg.slice('--regexp='.length));
      continue;
    }
    const info = inspectCombinedShortFlag('rg', arg, RG_VALUE_FLAG_SET);
    if (info.tailChar === 'e' && info.takesSeparateValue) {
      const next = args[i + 1];
      if (next !== undefined) patterns.push(next);
      i++;
    } else if (info.tailChar === 'e' && info.hasAttachedValue) {
      patterns.push(arg.slice(info.shortPrefix.length));
    } else if (info.takesSeparateValue) {
      i++;
    }
  }
  return patterns;
}

interface RipgrepModeFlags {
  fixedStrings: boolean;
  pcre2: boolean;
  engineOverride: boolean;
  multiline: boolean;
}

function scanRipgrepModeFlags(args: readonly string[]): RipgrepModeFlags {
  let fixedStrings = false;
  let pcre2 = false;
  let engineOverride = false;
  let multiline = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === undefined || arg === '--') break;
    if (!arg.startsWith('-')) continue;
    if (arg === '--fixed-strings') { fixedStrings = true; continue; }
    if (arg === '--no-fixed-strings') { fixedStrings = false; continue; }
    if (arg === '--pcre2') { pcre2 = true; continue; }
    if (arg === '--no-pcre2') { pcre2 = false; engineOverride = true; continue; }
    if (arg === '--engine' || arg.startsWith('--engine=')) {
      const engineVal = arg === '--engine' ? (args[i + 1] ?? '') : arg.slice('--engine='.length);
      pcre2 = engineVal === 'pcre2';
      engineOverride = true;
      if (arg === '--engine') i++;
      continue;
    }
    // [INVARIANT]: Treat --no-multiline as explicit caller opt-out so auto-injection does not override it.
    if (arg === '--multiline' || arg === '--no-multiline') { multiline = true; continue; }
    const info = inspectCombinedShortFlag('rg', arg, RG_VALUE_FLAG_SET);
    if (!arg.startsWith('--')) {
      if (info.shortPrefix.includes('F')) fixedStrings = true;
      if (info.shortPrefix.includes('P')) pcre2 = true;
      if (info.shortPrefix.includes('U')) multiline = true;
    }
    if (info.takesSeparateValue) i++;
  }
  return { fixedStrings, pcre2, engineOverride, multiline };
}

function mayContainNewlinePattern(pat: string): boolean {
  if (pat.includes('\n')) return true;
  if (!pat.includes('\\')) return false;
  return pat.includes('\\n') || pat.includes('\\x') || pat.includes('\\u') || pat.includes('\\U');
}

/**
 * [INTENT]: Strictly linear-time O(N) scanner detecting backslash-escaped non-ASCII characters
 * (e.g. `\…`, `\—`, `\“`) which Rust's `regex` engine rejects with exit code 2 (`unrecognized escape sequence`)
 * while PCRE2 (`--pcre2`) accepts them as literal character matches.
 */
export function containsNonAsciiEscape(pattern: string): boolean {
  let i = pattern.indexOf('\\');
  while (i !== -1 && i < pattern.length - 1) {
    if (pattern.charCodeAt(i + 1) >= 128) return true;
    i = pattern.indexOf('\\', i + 2);
  }
  return false;
}

function mayNeedFlatCharClassPcre2(pat: string): boolean {
  const first = pat.indexOf('[');
  return first !== -1 && pat.indexOf('[', first + 1) !== -1;
}

// [SIDE-EFFECT]: Mutates `ctx.args` in place and syncs `ctx.payload.args` (`command` payloads) with `--pcre2`/`--multiline`, emits stderr banners, and returns index shift for `patternIdx`.
export function healRipgrepPatternModes(
  ctx: ExecutionContext,
  hasPatternFlag: boolean,
  hasFiles: boolean,
  hasHelpOrVersion: boolean,
  patternIdx: number,
): number {
  if (hasHelpOrVersion || hasFiles) return 0;
  let patterns: readonly string[];
  let mayLookaround: boolean;
  let mayFlatClass: boolean;
  let mayNewline: boolean;
  let needsLookaround: boolean;
  let needsFlatClass: boolean;
  let needsNonAsciiEscape: boolean;
  if (!hasPatternFlag) {
    const singlePat = patternIdx !== -1 ? ctx.args[patternIdx] : undefined;
    if (singlePat === undefined) return 0;
    mayLookaround = singlePat.includes('(?');
    mayFlatClass = mayNeedFlatCharClassPcre2(singlePat);
    mayNewline = mayContainNewlinePattern(singlePat);
    needsLookaround = mayLookaround && containsPcre2Lookaround(singlePat);
    needsFlatClass = !needsLookaround && mayFlatClass && needsPcre2ForFlatCharClass(singlePat);
    needsNonAsciiEscape = !needsLookaround && !needsFlatClass && containsNonAsciiEscape(singlePat);
    if (!needsLookaround && !needsFlatClass && !needsNonAsciiEscape && !mayNewline) return 0;
    patterns = [singlePat];
  } else {
    patterns = collectRipgrepPatterns(ctx.args, hasPatternFlag, patternIdx);
    if (patterns.length === 0) return 0;
    mayLookaround = patterns.some((pat) => pat.includes('(?'));
    mayFlatClass = patterns.some(mayNeedFlatCharClassPcre2);
    const mayNonAsciiEscape = patterns.some((pat) => pat.includes('\\'));
    mayNewline = patterns.some(mayContainNewlinePattern);
    if (!mayLookaround && !mayFlatClass && !mayNonAsciiEscape && !mayNewline) return 0;
    needsLookaround = mayLookaround && patterns.some((pat) => pat.includes('(?') && containsPcre2Lookaround(pat));
    needsFlatClass = !needsLookaround && mayFlatClass && patterns.some((pat) => mayNeedFlatCharClassPcre2(pat) && needsPcre2ForFlatCharClass(pat));
    needsNonAsciiEscape = !needsLookaround && !needsFlatClass && mayNonAsciiEscape && patterns.some(containsNonAsciiEscape);
    if (!needsLookaround && !needsFlatClass && !needsNonAsciiEscape && !mayNewline) return 0;
  }
  const modeFlags = scanRipgrepModeFlags(ctx.args);
  if (modeFlags.fixedStrings) return 0;
  let shifted = 0;
  let effectivePcre2 = modeFlags.pcre2;
  if ((needsLookaround || needsFlatClass || needsNonAsciiEscape) && !modeFlags.pcre2 && !modeFlags.engineOverride) {
    ctx.args.unshift('--pcre2');
    shifted++;
    effectivePcre2 = true;
    if (ctx.payload.type === 'command') ctx.payload.args = [...ctx.args];
    const reason = needsLookaround
      ? "Detected PCRE2 look-around syntax in 'rg' pattern"
      : needsFlatClass
        ? "Detected PCRE2-style unescaped '[' inside character class in 'rg' pattern"
        : "Detected backslash-escaped non-ASCII character in 'rg' pattern";
    console.error(`\n${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: ${reason}. Automatically injecting '--pcre2'... (Frictionless Recovery)${ANSI_RESET}`);
  }
  if (mayNewline && !modeFlags.multiline && patterns.some((pat) => containsRipgrepLiteralNewline(pat, effectivePcre2))) {
    ctx.args.unshift('--multiline');
    shifted++;
    if (ctx.payload.type === 'command') ctx.payload.args = [...ctx.args];
    console.error(`\n${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: Detected literal newline in 'rg' regex pattern. Automatically injecting '--multiline'... (Frictionless Recovery)${ANSI_RESET}`);
  }
  return shifted;
}
