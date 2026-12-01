// @ts-nocheck
import {
  RG_VALUE_FLAGS,
  hasSearchFixedStringsFlag,
  hasSearchPcre2Flag,
  inspectCombinedShortFlag,
} from '../command-utils.js';
import { type ExecutionContext } from './types.js';

const RG_VALUE_FLAG_SET: ReadonlySet<string> = new Set(RG_VALUE_FLAGS);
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

function hasExplicitRgEngineOverride(args: readonly string[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === undefined || arg === '--') break;
    if (!arg.startsWith('-')) continue;
    if (arg === '--no-pcre2' || arg === '--engine' || arg.startsWith('--engine=')) return true;
    if (inspectCombinedShortFlag('rg', arg, RG_VALUE_FLAG_SET).takesSeparateValue) i++;
  }
  return false;
}

function hasRipgrepMultilineFlag(args: readonly string[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === undefined || arg === '--') break;
    if (arg === '--multiline' || arg === '--no-multiline') return true;
    if (!arg.startsWith('-')) continue;
    const info = inspectCombinedShortFlag('rg', arg, RG_VALUE_FLAG_SET);
    if (!arg.startsWith('--') && info.shortPrefix.includes('U')) return true;
    if (info.takesSeparateValue) i++;
  }
  return false;
}

function mayContainNewlinePattern(pat: string): boolean {
  return pat.includes('\n') || pat.includes('\\n') || pat.includes('\\x') || pat.includes('\\u') || pat.includes('\\U');
}

export function healRipgrepPatternModes(
  ctx: ExecutionContext,
  hasPatternFlag: boolean,
  hasFiles: boolean,
  hasHelpOrVersion: boolean,
  patternIdx: number,
): number {
  if (hasHelpOrVersion || hasFiles) return 0;
  if (!hasPatternFlag) {
    const singlePat = patternIdx !== -1 ? ctx.args[patternIdx] : undefined;
    if (singlePat === undefined || (!singlePat.includes('(?') && !mayContainNewlinePattern(singlePat))) return 0;
  }
  const patterns = collectRipgrepPatterns(ctx.args, hasPatternFlag, patternIdx);
  if (patterns.length === 0) return 0;
  const mayLookaround = patterns.some((pat) => pat.includes('(?'));
  const mayNewline = patterns.some(mayContainNewlinePattern);
  if (!mayLookaround && !mayNewline) return 0;
  if (hasSearchFixedStringsFlag('rg', ctx.args)) return 0;
  let shifted = 0;
  const alreadyPcre2 = hasSearchPcre2Flag('rg', ctx.args);
  let effectivePcre2 = alreadyPcre2;
  if (
    mayLookaround
    && patterns.some((pat) => pat.includes('(?') && containsPcre2Lookaround(pat))
    && !alreadyPcre2
    && !hasExplicitRgEngineOverride(ctx.args)
  ) {
    ctx.args.unshift('--pcre2');
    shifted++;
    effectivePcre2 = true;
    console.error(`\n   🛠️ AUTONOMOUS HEALING: Detected PCRE2 look-around syntax in 'rg' pattern. Automatically injecting '--pcre2'... (Frictionless Recovery)`);
  }
  if (mayNewline && patterns.some((pat) => containsRipgrepLiteralNewline(pat, effectivePcre2)) && !hasRipgrepMultilineFlag(ctx.args)) {
    ctx.args.unshift('--multiline');
    shifted++;
    console.error(`\n   🛠️ AUTONOMOUS HEALING: Detected literal newline in 'rg' regex pattern. Automatically injecting '--multiline'... (Frictionless Recovery)`);
  }
  if (shifted > 0 && ctx.payload.type === 'command') {
    ctx.payload.args = [...ctx.args];
  }
  return shifted;
}
