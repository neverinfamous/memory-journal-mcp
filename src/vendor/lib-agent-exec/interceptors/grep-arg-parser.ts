// @ts-nocheck
import { FLAGS_WITH_ARG_SET_BY_TOOL, inspectCombinedShortFlag, tokenizeArgs } from '../command-utils.js';
import { isKnownSearchLongFlagForTool, isKnownSearchShortFlagClusterForTool } from './search-flag-unpack.js';
import { hasBackslashRegexEscape, hasUriOrNonDriveColon, isSecondExistingTargetOnly, statPathKindOnDisk } from './search-path-utils.js';

export interface ParsedGrepSearchArgs {
  pattern: string;
  searchPath: string;
  isCaseInsensitive: boolean;
  isWord: boolean;
  isRegex: boolean;
}

const GREP_PATTERN_VALUE_FLAG_SET: ReadonlySet<string> = new Set([
  '-s', '--symbol', '--pattern', '-q', '--query', '--searchpattern', '--search-pattern',
  '--targetcontent', '--target-content', '--content',
]);
const GREP_DIR_VALUE_FLAG_SET: ReadonlySet<string> = new Set(['-d', '--dir', '--directory', '--path', '--searchpath', '--search-path']);
const GREP_DIR_FLAGS_FOR_P_SET: ReadonlySet<string> = new Set(['-d', '--dir', '--directory', '--searchpath', '--search-path']);
const GREP_PATTERN_FLAGS_FOR_P_SET: ReadonlySet<string> = new Set(['-s', '--symbol', '--pattern', '-q', '--query', '--targetcontent', '--target-content']);
const BUNDLED_GREP_FLAG_HEAD_RE = /^--?[a-zA-Z0-9-]+$/;
const GREP_SHORT_CLUSTER_RE = /^-[rnwivclLqhHsoEFGP]+$/;
const GREP_ALNUM_SHORT_PREFIX_RE = /^-[a-zA-Z0-9]+$/;
const BOOL_LITERAL_RE = /^(?:true|false|1|0|yes|no)$/i;

interface GrepScanState {
  isCaseInsensitive: boolean;
  isWord: boolean;
  isRegex: boolean;
  pattern: string;
  searchPath: string;
  nonFlagArgs: string[];
  pScanCache?: { hasDirFlag: boolean; hasPatternFlagInArgs: boolean };
}

function createGrepScanState(): GrepScanState {
  return {
    isCaseInsensitive: false,
    isWord: false,
    isRegex: false,
    pattern: '',
    searchPath: '',
    nonFlagArgs: [],
  };
}

const GREP_PARSER_KNOWN_LONG_FLAGS: ReadonlySet<string> = new Set([
  '--regexp', '--is-regex', '--case-insensitive', '--ignore-case', '--word', '--word-regexp',
  '--extended-regexp', '--perl-regexp', '--basic-regexp',
]);
const GREP_PARSER_SKIP_NEXT_FLAGS: ReadonlySet<string> = new Set([
  '-e', '--regexp', '-p', ...GREP_PATTERN_VALUE_FLAG_SET, ...GREP_DIR_VALUE_FLAG_SET,
]);

function canUnbundleGrepParserArg(tokens: readonly string[]): boolean {
  const head = tokens[0];
  if (tokens.length <= 1 || head === undefined || !BUNDLED_GREP_FLAG_HEAD_RE.test(head)) return false;
  const low = head.toLowerCase();
  if (head.startsWith('--')) {
    return GREP_PATTERN_VALUE_FLAG_SET.has(low) || GREP_DIR_VALUE_FLAG_SET.has(low)
      || GREP_PARSER_KNOWN_LONG_FLAGS.has(low) || isKnownSearchLongFlagForTool(low, false);
  }
  if (!GREP_ALNUM_SHORT_PREFIX_RE.test(head)) return false;
  if (!isKnownSearchShortFlagClusterForTool(head, false)) return false;
  return !inspectCombinedShortFlag('grep', head, FLAGS_WITH_ARG_SET_BY_TOOL['grep'] ?? GREP_PARSER_SKIP_NEXT_FLAGS).hasAttachedValue;
}

function pushUnbundledGrepTokens(normalizedArgs: string[], tokens: readonly string[]): boolean {
  let tokenExpectValue = false;
  for (const t of tokens) {
    normalizedArgs.push(t);
    if (tokenExpectValue) {
      tokenExpectValue = false;
      continue;
    }
    if (t.startsWith('-') && !t.includes('=')) {
      const tCombined = inspectCombinedShortFlag('grep', t, FLAGS_WITH_ARG_SET_BY_TOOL['grep']).takesSeparateValue;
      tokenExpectValue = GREP_PARSER_SKIP_NEXT_FLAGS.has(t.toLowerCase()) || tCombined;
    }
  }
  return tokenExpectValue;
}

function findPreValueDoubleDash(tokens: readonly string[]): number {
  let expectVal = false;
  for (let t = 0; t < tokens.length; t++) {
    const tok = tokens[t] ?? '';
    if (expectVal) { expectVal = false; continue; }
    if (tok === '--') return t;
    const lowTok = tok.toLowerCase();
    if (
      GREP_PARSER_SKIP_NEXT_FLAGS.has(lowTok) ||
      inspectCombinedShortFlag('grep', tok, FLAGS_WITH_ARG_SET_BY_TOOL['grep']).takesSeparateValue ||
      (lowTok === '--is-regex' && BOOL_LITERAL_RE.test(tokens[t + 1] ?? ''))
    ) {
      expectVal = true;
    }
  }
  return -1;
}

export function normalizeBundledGrepParserArgs(args: string[]): string[] {
  let hasBundled = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === undefined) continue;
    if (a === '--') break;
    if (!a.startsWith('-')) continue;
    if (a.includes(' ')) { hasBundled = true; break; }
    if (a.includes('=')) continue;
    const low = a.toLowerCase();
    if (
      GREP_PARSER_SKIP_NEXT_FLAGS.has(low) ||
      inspectCombinedShortFlag('grep', a, FLAGS_WITH_ARG_SET_BY_TOOL['grep']).takesSeparateValue ||
      (low === '--is-regex' && BOOL_LITERAL_RE.test(args[i + 1] ?? ''))
    ) {
      i++;
    }
  }
  if (!hasBundled) return args;
  const normalizedArgs: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === undefined) continue;
    if (arg === '--') {
      normalizedArgs.push(...args.slice(i));
      break;
    }
    if (arg.startsWith('-') && arg.includes(' ')) {
      const tokens = tokenizeArgs(arg);
      if (canUnbundleGrepParserArg(tokens)) {
        if (findPreValueDoubleDash(tokens) !== -1) {
          normalizedArgs.push(...tokens, ...args.slice(i + 1));
          break;
        }
        const tokenExpectValue = pushUnbundledGrepTokens(normalizedArgs, tokens);
        if (tokenExpectValue && args[i + 1] !== undefined) {
          normalizedArgs.push(args[i + 1] ?? '');
          i++;
        }
        continue;
      }
    }
    normalizedArgs.push(arg);
    if (!arg.startsWith('-') || arg.includes('=')) continue;
    const low = arg.toLowerCase();
    if (
      GREP_PARSER_SKIP_NEXT_FLAGS.has(low) ||
      inspectCombinedShortFlag('grep', arg, FLAGS_WITH_ARG_SET_BY_TOOL['grep']).takesSeparateValue ||
      (low === '--is-regex' && BOOL_LITERAL_RE.test(args[i + 1] ?? ''))
    ) {
      const nextArg = args[i + 1];
      if (nextArg !== undefined) {
        normalizedArgs.push(nextArg);
        i++;
      }
    }
  }
  return normalizedArgs;
}

function isCaseInsensitiveFlag(arg: string, lower: string): boolean {
  if (arg === '-i' || arg === '-ri' || arg === '-ir' || lower === '--case-insensitive' || lower === '--ignore-case') return true;
  return arg.length <= 18 && GREP_SHORT_CLUSTER_RE.test(arg) && !arg.startsWith('--') && arg.includes('i');
}

function consumeRegexFlag(state: GrepScanState, args: string[], index: number, lower: string): number {
  state.isRegex = true;
  const nextArg = args[index + 1];
  if (lower === '--is-regex') {
    if (nextArg !== undefined && BOOL_LITERAL_RE.test(nextArg)) {
      state.isRegex = parseOptionalBoolFlagVal(nextArg);
      return index + 1;
    }
    return index;
  }
  if (nextArg !== undefined && (lower === '-e' || lower === '--regexp' || !nextArg.startsWith('-'))) {
    state.pattern = nextArg;
    return index + 1;
  }
  return index;
}

function consumeValueInto(state: GrepScanState, args: string[], index: number, field: 'pattern' | 'searchPath'): number {
  const nextArg = args[index + 1];
  if (nextArg !== undefined) {
    state[field] = nextArg;
    return index + 1;
  }
  return index;
}

function computePScanCache(args: readonly string[]): { hasDirFlag: boolean; hasPatternFlagInArgs: boolean } {
  let hasDirFlag = false;
  let hasPatternFlagInArgs = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === undefined || arg === '--') break;
    const eq = arg.indexOf('=');
    const key = (eq === -1 ? arg : arg.slice(0, eq)).toLowerCase();
    if (GREP_DIR_FLAGS_FOR_P_SET.has(key)) { hasDirFlag = true; break; }
    if (!hasPatternFlagInArgs && GREP_PATTERN_FLAGS_FOR_P_SET.has(key)) hasPatternFlagInArgs = true;
    if (eq === -1 && (GREP_PATTERN_FLAGS_FOR_P_SET.has(key) || key === '-e' || key === '-f' || key === '--regexp' || key === '--file')) i++;
  }
  return { hasDirFlag, hasPatternFlagInArgs };
}

// [INTENT]: Disambiguate -p as pattern when a dir flag is present or no pattern flag exists; otherwise assign searchPath.
function assignAmbiguousPValue(state: GrepScanState, args: string[], value: string): void {
  if (state.searchPath.length > 0) {
    state.pattern = value;
    return;
  }
  state.pScanCache ??= computePScanCache(args);
  const { hasDirFlag, hasPatternFlagInArgs } = state.pScanCache;
  const hasPatternFlag = state.pattern.length > 0 || hasPatternFlagInArgs;
  if (hasDirFlag || !hasPatternFlag) {
    state.pattern = value;
  } else {
    state.searchPath = value;
  }
}

function consumeAmbiguousP(state: GrepScanState, args: string[], index: number): number {
  const nextArg = args[index + 1];
  if (nextArg === undefined) return index;
  assignAmbiguousPValue(state, args, nextArg);
  return index + 1;
}

function parseOptionalBoolFlagVal(val: string): boolean {
  const normalized = val.trim().toLowerCase();
  return normalized !== 'false' && normalized !== '0' && normalized !== 'no';
}

function applyCombinedGrepEFlag(
  state: GrepScanState,
  args: string[],
  index: number,
  arg: string,
  info: ReturnType<typeof inspectCombinedShortFlag>,
): number {
  if (info.shortPrefix.includes('i')) state.isCaseInsensitive = true;
  if (info.shortPrefix.includes('w')) state.isWord = true;
  if (info.shortPrefix.includes('E') || info.shortPrefix.includes('P') || info.shortPrefix.includes('G')) state.isRegex = true;
  if (info.hasAttachedValue) {
    state.pattern = arg.slice(info.shortPrefix.length);
    state.isRegex = true;
    return index;
  }
  state.pattern = args[index + 1] ?? '';
  state.isRegex = true;
  return index + 1;
}

function applyGrepSearchFlag(state: GrepScanState, args: string[], index: number, arg: string): number {
  const eqIdx = arg.indexOf('=');
  if (eqIdx > 0 && arg.startsWith('-')) {
    const flagKey = arg.slice(0, eqIdx).toLowerCase();
    const flagVal = arg.slice(eqIdx + 1);
    if (flagKey === '-e' || flagKey === '--regexp') {
      state.isRegex = true;
      state.pattern = flagVal;
      return index;
    }
    if (flagKey === '--is-regex') {
      state.isRegex = parseOptionalBoolFlagVal(flagVal);
      return index;
    }
    if (flagKey === '--case-insensitive' || flagKey === '--ignore-case') {
      state.isCaseInsensitive = parseOptionalBoolFlagVal(flagVal);
      return index;
    }
    if (flagKey === '--word' || flagKey === '--word-regexp') {
      state.isWord = parseOptionalBoolFlagVal(flagVal);
      return index;
    }
    if (GREP_PATTERN_VALUE_FLAG_SET.has(flagKey)) {
      state.pattern = flagVal;
      return index;
    }
    if (GREP_DIR_VALUE_FLAG_SET.has(flagKey)) {
      state.searchPath = flagVal;
      return index;
    }
    if (arg.startsWith('-p=')) {
      assignAmbiguousPValue(state, args, flagVal);
      return index;
    }
  }
  const lower = arg.toLowerCase();
  if (!arg.startsWith('--') && arg.length > 2 && arg.length <= 18 && GREP_SHORT_CLUSTER_RE.test(arg)) {
    if (arg.includes('i')) state.isCaseInsensitive = true;
    if (arg.includes('w')) state.isWord = true;
    if (arg.includes('E') || arg.includes('P') || arg.includes('G')) state.isRegex = true;
    return index;
  }
  if (arg === '-E' || arg === '-P' || arg === '-G' || lower === '--extended-regexp' || lower === '--perl-regexp' || lower === '--basic-regexp') {
    state.isRegex = true;
    return index;
  }
  if (isCaseInsensitiveFlag(arg, lower)) {
    state.isCaseInsensitive = true;
    return index;
  }
  if (lower === '-w' || lower === '--word' || lower === '--word-regexp') {
    state.isWord = true;
    return index;
  }
  if (arg === '-e' || lower === '--regexp' || lower === '--is-regex') {
    return consumeRegexFlag(state, args, index, lower);
  }
  if (GREP_PATTERN_VALUE_FLAG_SET.has(lower)) return consumeValueInto(state, args, index, 'pattern');
  if (GREP_DIR_VALUE_FLAG_SET.has(lower)) return consumeValueInto(state, args, index, 'searchPath');
  if (arg === '-p') return consumeAmbiguousP(state, args, index);
  if (arg.startsWith('-') && arg !== '--') {
    const info = inspectCombinedShortFlag('grep', arg, FLAGS_WITH_ARG_SET_BY_TOOL['grep']);
    if (!arg.startsWith('--') && arg.length > 2 && info.tailChar === 'e' && GREP_ALNUM_SHORT_PREFIX_RE.test(info.shortPrefix)) {
      if (info.hasAttachedValue || (info.takesSeparateValue && index + 1 < args.length)) {
        return applyCombinedGrepEFlag(state, args, index, arg, info);
      }
    } else if (!arg.startsWith('--') && arg.length > 2 && arg.length <= 18 && isKnownSearchShortFlagClusterForTool(info.shortPrefix, false)) {
      if (info.shortPrefix.includes('i')) state.isCaseInsensitive = true;
      if (info.shortPrefix.includes('w')) state.isWord = true;
      if (info.shortPrefix.includes('E') || info.shortPrefix.includes('P') || info.shortPrefix.includes('G')) state.isRegex = true;
    }
    if (index + 1 < args.length && info.takesSeparateValue) {
      return index + 1;
    }
  }
  if (!arg.startsWith('-')) state.nonFlagArgs.push(arg);
  return index;
}

function applyPositionalGrepArgs(state: GrepScanState): void {
  const first = state.nonFlagArgs[0];
  const second = state.nonFlagArgs[1];
  if (state.pattern.length === 0 && first !== undefined) {
    state.pattern = first;
    if (state.searchPath.length === 0 && second !== undefined) state.searchPath = second;
    return;
  }
  if (state.searchPath.length === 0 && first !== undefined) state.searchPath = first;
}

function scanGrepSearchFlags(normalizedArgs: string[]): GrepScanState {
  const state = createGrepScanState();
  for (let i = 0; i < normalizedArgs.length; i++) {
    const arg = normalizedArgs[i];
    if (arg === undefined) continue;
    if (arg === '--') {
      state.nonFlagArgs.push(...normalizedArgs.slice(i + 1));
      break;
    }
    i = applyGrepSearchFlag(state, normalizedArgs, i, arg);
  }
  applyPositionalGrepArgs(state);
  return state;
}

function isGrepParsePathLike(value: string, cwd?: string, kindCache?: Map<string, 'dir' | 'file' | 'none'>): boolean {
  if (!value || value.length === 0) return false;
  const clean = value.trim();
  if (hasUriOrNonDriveColon(clean)) return false;
  if (/^[a-zA-Z]:[/\\]/.test(clean)) return true;
  if (/[()*+?[\]^$|{}]/.test(clean) || hasBackslashRegexEscape(clean, cwd, kindCache)) {
    return false;
  }
  if (clean === '.' || clean === '..' || clean.startsWith('./') || clean.startsWith('../') || clean.endsWith('/') || clean.endsWith('\\')) {
    return true;
  }
  if (clean.includes('/') || clean.includes('\\') || /^[a-zA-Z]:/.test(clean)) return true;
  return statPathKindOnDisk(clean, cwd, kindCache) === 'dir';
}

// [INTENT]: Swaps path-like pattern and non-path searchPath; `isSecondExistingTargetOnly` prevents flipping valid targets.
function realignPatternAndSearchPath(pattern: string, searchPath: string, cwd?: string): { pattern: string; searchPath: string } {
  const kindCache = new Map<string, 'dir' | 'file' | 'none'>();
  if (!isGrepParsePathLike(pattern, cwd, kindCache) || isSecondExistingTargetOnly(pattern, searchPath, cwd, kindCache)) {
    return { pattern, searchPath };
  }
  if (!isGrepParsePathLike(searchPath, cwd, kindCache) && searchPath.length > 0) {
    return { pattern: searchPath, searchPath: pattern };
  }
  if (searchPath.length === 0) return { pattern: '', searchPath: pattern };
  return { pattern, searchPath };
}

export function parseGrepSearchArgs(args: string[], cwd?: string): ParsedGrepSearchArgs {
  const state = scanGrepSearchFlags(normalizeBundledGrepParserArgs(args));
  const aligned = realignPatternAndSearchPath(state.pattern, state.searchPath, cwd);
  return {
    pattern: aligned.pattern,
    searchPath: aligned.searchPath.length === 0 ? '.' : aligned.searchPath,
    isCaseInsensitive: state.isCaseInsensitive,
    isWord: state.isWord,
    isRegex: state.isRegex,
  };
}

export function isGrepMissingInputTarget(args: readonly string[], positionalArgs: readonly string[]): boolean {
  if (positionalArgs.length >= 2) return false;
  const valueFlags = FLAGS_WITH_ARG_SET_BY_TOOL['grep'];
  let hasPattern = false;
  let hasRecursive = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === undefined || a === '--') break;
    if (!a.startsWith('-')) continue;
    if (a === '--regexp' || a.startsWith('--regexp=') || a === '--file' || a.startsWith('--file=')) {
      hasPattern = true;
      if (a === '--regexp' || a === '--file') i++;
    } else if (a === '--recursive' || a === '--dereference-recursive' || a === '--directories=recurse' || a === '-d=recurse' || a === '-drecurse') {
      hasRecursive = true;
    } else if ((a === '-d' || a === '--directories') && args[i + 1] === 'recurse') {
      hasRecursive = true;
      i++;
    } else if (!a.startsWith('--')) {
      const info = inspectCombinedShortFlag('grep', a, valueFlags);
      if (info.shortPrefix.length > 1) {
        if (info.shortPrefix.includes('e') || info.shortPrefix.includes('f')) hasPattern = true;
        if (info.shortPrefix.includes('r') || info.shortPrefix.includes('R')) hasRecursive = true;
      }
      if (info.takesSeparateValue) i++;
    } else if (valueFlags?.has(a) === true) {
      i++;
    }
  }
  return (!hasPattern && positionalArgs.length === 0) || (!hasRecursive && (hasPattern ? positionalArgs.length === 0 : positionalArgs.length < 2));
}
