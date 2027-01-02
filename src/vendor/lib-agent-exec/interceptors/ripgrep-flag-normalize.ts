// @ts-nocheck
import { RG_VALUE_FLAG_SET } from '../argv/tool-specs.js';
import { extractLeadingShortFlags, healFragmentedQuotes, inspectCombinedShortFlag } from '../command-utils.js';
import { rejoinSplitRipgrepGlobFlags, stripRipgrepPsCommonParams } from './ripgrep-ps-params.js';
import { unbundleSearchCommandArgs } from './search-flag-unpack.js';
import { type ExecutionContext } from './types.js';
import { ANSI_RESET, ANSI_WARN, sanitizeBannerToken } from '../ansi.js';

export const RG_KNOWN_ENCODINGS = new Set([
  'utf8', 'utf16', 'utf16le', 'utf16be', 'ascii', 'usascii', 'latin1',
  'windows1252', 'cp1252', 'iso88591', 'gbk', 'eucjp', 'shiftjis', 'none', 'auto',
]);

const RG_VALUE_FLAGS = RG_VALUE_FLAG_SET;
const GREP_STYLE_GLOB_VALUE_FLAGS: ReadonlySet<string> = new Set(['--include', '--exclude', '--exclude-dir']);

const RG_ENCODING_SEP_RE = /[-_]/g;

export function isKnownRgEncoding(value: string): boolean {
  return RG_KNOWN_ENCODINGS.has(value.trim().toLowerCase().replace(RG_ENCODING_SEP_RE, ''));
}

export function isGrepExtendedBeforeFlag(arg: string, nextArg: string | undefined): boolean {
  return nextArg !== undefined && nextArg.startsWith('-') && arg.includes('E') && splitRgExtendedCluster(arg) !== null;
}

function countRgNonValuePositionals(args: readonly string[]): { count: number; hasPatternFlag: boolean } {
  let count = 0;
  let hasPatternFlag = false;
  let sawEndOfFlags = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === undefined) continue;
    if (!sawEndOfFlags && arg === '--') { sawEndOfFlags = true; continue; }
    if (!sawEndOfFlags && arg.startsWith('-')) {
      const info = inspectCombinedShortFlag('rg', arg, RG_VALUE_FLAGS);
      const sp = info.shortPrefix;
      if (
        arg === '-e' || (arg.startsWith('-e') && !arg.startsWith('--')) ||
        arg === '--regexp' || arg.startsWith('--regexp=') ||
        arg === '-f' || (arg.startsWith('-f') && !arg.startsWith('--')) ||
        arg === '--file' || arg.startsWith('--file=') ||
        (sp.length > 1 && (sp.includes('e') || sp.includes('f')))
      ) {
        hasPatternFlag = true;
      }
      if ((!isGrepExtendedBeforeFlag(arg, args[i + 1]) && info.takesSeparateValue) || arg === '-r' || GREP_STYLE_GLOB_VALUE_FLAGS.has(arg)) i++;
      continue;
    }
    count++;
  }
  return { count, hasPatternFlag };
}

function reassembleRipgrepQuotes(ctx: ExecutionContext, rawCwd: string | undefined): void {
  const reassembledArgs = healFragmentedQuotes(ctx.args, rawCwd);
  const changed = reassembledArgs.length !== ctx.args.length || reassembledArgs.some((arg, idx) => arg !== ctx.args[idx]);
  if (!changed) return;
  ctx.args = reassembledArgs;
  if (ctx.payload.type === 'command') ctx.payload.args = ctx.args;
}

const RG_DOLLAR_BACKREF_RE = /\$(?:\d+|\{|[A-Za-z_]|&)/;
const RG_REC_CLUSTER_RE = /^-[rRniIlLwFvcqHsSoxu]+$/;
const RG_ALNUM_FLAG_RE = /^-[a-zA-Z0-9]+$/;
const RG_GREP_E_CLUSTER_RE = /^-[rRniIlLwFvcqHsSoxuPU]*E[rRniIlLwFvcqHsSoxuPU]*$/;

function hasAllUniqueTailChars(arg: string): boolean {
  if (arg.length > 19) return false;
  for (let i = 1; i < arg.length; i++) {
    const ch = arg[i];
    if (ch !== undefined && arg.indexOf(ch, i + 1) !== -1) return false;
  }
  return true;
}

// [INVARIANT]: Retains `-r` when next token looks like a `--replace` operand (empty, `$`-backref including hyphen-prefixed `--$1`, or excess positional), not grep recursive.
export function shouldKeepBareRipgrepR(
  args: readonly string[],
  idx: number,
  getPositionalSummary: () => { count: number; hasPatternFlag: boolean },
): boolean {
  const nextArg = args[idx + 1];
  if (nextArg === undefined) return false;
  if (nextArg === '') return true;
  if (RG_DOLLAR_BACKREF_RE.test(nextArg)) return true;
  if (nextArg.startsWith('-')) return false;
  const { count, hasPatternFlag } = getPositionalSummary();
  return hasPatternFlag ? count >= 1 : count >= 2;
}

function tryStripRecursiveCluster(arg: string, shortPrefix: string, args: readonly string[], idx: number, skipExtendedFlagNext: boolean): { pushed: string[]; skipNext: boolean } | null {
  if (!arg.includes('r') && !arg.includes('R')) return null;
  if (arg.includes('E') && splitRgExtendedCluster(arg) !== null) return null;
  const hasAttachedOperand = shortPrefix.length < arg.length && !shortPrefix.endsWith('r') && !shortPrefix.endsWith('R');
  const shouldStripCluster = !hasAttachedOperand && RG_ALNUM_FLAG_RE.test(arg) && (
    shortPrefix.includes('R')
    || (shortPrefix.includes('r') && arg !== '-r' && !arg.endsWith('r') && RG_REC_CLUSTER_RE.test(arg) && hasAllUniqueTailChars(arg))
  );
  if (!shouldStripCluster) return null;
  const withoutR = arg.replace(/[Rr]/g, '');
  if (withoutR === '-') return { pushed: [], skipNext: false };
  const tail = withoutR[withoutR.length - 1];
  if (!skipExtendedFlagNext && tail !== undefined && RG_VALUE_FLAGS.has(`-${tail}`) && idx + 1 < args.length) {
    return { pushed: [withoutR, args[idx + 1] ?? ''], skipNext: true };
  }
  return { pushed: [withoutR], skipNext: false };
}

function stripRipgrepRecursiveFlags(args: string[]): { args: string[]; stripped: boolean } {
  let cleaned: string[] | null = null;
  let cachedSummary: { count: number; hasPatternFlag: boolean } | undefined;
  const getPositionalSummary = (): { count: number; hasPatternFlag: boolean } => {
    cachedSummary ??= countRgNonValuePositionals(args);
    return cachedSummary;
  };
  for (let idx = 0; idx < args.length; idx++) {
    const arg = args[idx];
    if (arg === undefined) continue;
    if (arg === '--') {
      if (cleaned !== null) cleaned.push(...args.slice(idx));
      break;
    }
    if (arg === '-r') {
      if (shouldKeepBareRipgrepR(args, idx, getPositionalSummary)) {
        cleaned?.push('-r', args[idx + 1] ?? '');
        idx++;
      } else {
        cleaned ??= args.slice(0, idx);
      }
      continue;
    }
    const skipExtendedFlagNext = isGrepExtendedBeforeFlag(arg, args[idx + 1]);
    if (!skipExtendedFlagNext && (RG_VALUE_FLAGS.has(arg) || GREP_STYLE_GLOB_VALUE_FLAGS.has(arg)) && idx + 1 < args.length) {
      cleaned?.push(arg, args[idx + 1] ?? '');
      idx++;
      continue;
    }
    if (arg === '-R' || arg === '--recursive') {
      cleaned ??= args.slice(0, idx);
      continue;
    }
    if (!arg.startsWith('-') || arg.startsWith('--')) {
      cleaned?.push(arg);
      continue;
    }
    if (arg.length === 2) {
      cleaned?.push(arg);
      continue;
    }
    const shortPrefix = extractLeadingShortFlags('rg', arg);
    const recStrip = tryStripRecursiveCluster(arg, shortPrefix, args, idx, skipExtendedFlagNext);
    if (recStrip !== null) {
      cleaned ??= args.slice(0, idx);
      if (recStrip.pushed.length > 0) cleaned.push(...recStrip.pushed);
      if (recStrip.skipNext) idx++;
      continue;
    }
    if (!skipExtendedFlagNext && arg.length === shortPrefix.length && shortPrefix.length > 1 && RG_VALUE_FLAGS.has(`-${shortPrefix[shortPrefix.length - 1]}`) && idx + 1 < args.length) {
      cleaned?.push(arg, args[idx + 1] ?? '');
      idx++;
      continue;
    }
    cleaned?.push(arg);
  }
  return cleaned === null ? { args, stripped: false } : { args: cleaned, stripped: true };
}

interface FlagStep {
  handled: boolean;
  convertedGlob: boolean;
  convertedExtReason: 'strip' | 'pattern' | null;
  pushed: string[];
  extra: number;
}

// [INVARIANT]: grep `--exclude-dir=NAME` matches at any depth, but an rg glob containing a slash is root-anchored, so slash-free names need a `**/` prefix.
const excludeDirGlob = (norm: string): string => (norm.includes('/') || norm.includes('\\') ? `!${norm}/**` : `!**/${norm}/**`);
const negatedGlob = (pattern: string): string => (pattern.startsWith('!') ? pattern : `!${pattern}`);

function translateExtendedRegex(args: string[], index: number, forcePattern = false): FlagStep {
  if (index + 1 >= args.length) {
    return { handled: true, convertedGlob: false, convertedExtReason: 'strip', pushed: [], extra: 0 };
  }
  const nextArg = args[index + 1];
  if (nextArg !== undefined && nextArg.startsWith('-')) {
    return { handled: true, convertedGlob: false, convertedExtReason: 'strip', pushed: [], extra: 0 };
  }
  if (nextArg !== undefined && (forcePattern || !isKnownRgEncoding(nextArg))) {
    return { handled: true, convertedGlob: false, convertedExtReason: 'pattern', pushed: ['-e', nextArg], extra: 1 };
  }
  if (nextArg !== undefined) {
    return { handled: true, convertedGlob: false, convertedExtReason: null, pushed: ['-E', nextArg], extra: 1 };
  }
  return { handled: false, convertedGlob: false, convertedExtReason: null, pushed: [], extra: 0 };
}

const GREP_E_CLUSTER_BOOL_RE = /^[rRniIlLwFvcqHsSoxuPU]+$/;

// [INTENT]: Split bundled grep-style `-E` clusters (`-nE`, `-En`, `-iEn`, `-EP`, `-EU`) into remaining flags while skipping real `--encoding` values.
export function splitRgExtendedCluster(arg: string): { leadFlags: string; hadAttachedBoolSuffix: boolean } | null {
  if (arg === '-E') return { leadFlags: '', hadAttachedBoolSuffix: false };
  if (!arg.startsWith('-') || arg.startsWith('--') || !arg.includes('E')) return null;
  const hasRecursiveGrepCluster = RG_GREP_E_CLUSTER_RE.test(arg);
  const candidate = hasRecursiveGrepCluster ? `-${arg.slice(1).replace(/[rR]/g, '')}` : arg;
  const strippedR = candidate !== arg;
  if (candidate === '-E') {
    return { leadFlags: '', hadAttachedBoolSuffix: strippedR || arg.indexOf('E') < arg.length - 1 };
  }
  const shortInfo = inspectCombinedShortFlag('rg', candidate, RG_VALUE_FLAGS);
  if (shortInfo.tailChar !== 'E') return null;
  const prefixWithoutE = shortInfo.shortPrefix.slice(0, -1);
  const afterE = candidate.slice(shortInfo.shortPrefix.length);
  if (afterE.length === 0) {
    const cleaned = prefixWithoutE.slice(1).replace(/[rR]/g, '');
    return { leadFlags: cleaned.length > 0 ? `-${cleaned}` : '', hadAttachedBoolSuffix: strippedR };
  }
  if (GREP_E_CLUSTER_BOOL_RE.test(afterE) && !isKnownRgEncoding(afterE)) {
    const cleaned = `${prefixWithoutE.slice(1)}${afterE}`.replace(/[rR]/g, '');
    return { leadFlags: cleaned.length > 0 ? `-${cleaned}` : '', hadAttachedBoolSuffix: true };
  }
  return null;
}

const UNTOUCHED_FLAG_STEP: FlagStep = {
  handled: false,
  convertedGlob: false,
  convertedExtReason: null,
  pushed: [],
  extra: 0,
};

const PASSTHROUGH_PAIR_STEP: FlagStep = {
  handled: false,
  convertedGlob: false,
  convertedExtReason: null,
  pushed: [],
  extra: 1,
};

function translateGrepStyleArg(args: string[], index: number, arg: string): FlagStep {
  if (arg.includes('E')) {
    const eSplit = splitRgExtendedCluster(arg);
    if (eSplit !== null) {
      const step = translateExtendedRegex(args, index, eSplit.hadAttachedBoolSuffix);
      return {
        ...step,
        handled: true,
        pushed: eSplit.leadFlags.length > 0 ? [eSplit.leadFlags, ...step.pushed] : step.pushed,
      };
    }
  }
  if (arg.length === 2) {
    return RG_VALUE_FLAGS.has(arg) && index + 1 < args.length ? PASSTHROUGH_PAIR_STEP : UNTOUCHED_FLAG_STEP;
  }
  const shortInfo = inspectCombinedShortFlag('rg', arg, RG_VALUE_FLAGS);
  if (shortInfo.takesSeparateValue && index + 1 < args.length) {
    return PASSTHROUGH_PAIR_STEP;
  }
  if (arg === '--include' && index + 1 < args.length) {
    const nextArg = args[index + 1];
    if (nextArg === undefined) return UNTOUCHED_FLAG_STEP;
    return { handled: true, convertedGlob: true, convertedExtReason: null, pushed: ['-g', nextArg], extra: 1 };
  }
  if (arg.startsWith('--include=')) {
    return { handled: true, convertedGlob: true, convertedExtReason: null, pushed: [`-g=${arg.slice('--include='.length)}`], extra: 0 };
  }
  if (arg === '--exclude' && index + 1 < args.length) {
    const pattern = args[index + 1];
    if (pattern === undefined) return UNTOUCHED_FLAG_STEP;
    return { handled: true, convertedGlob: true, convertedExtReason: null, pushed: ['-g', negatedGlob(pattern)], extra: 1 };
  }
  if (arg.startsWith('--exclude=')) {
    const pattern = arg.slice('--exclude='.length);
    return { handled: true, convertedGlob: true, convertedExtReason: null, pushed: [`-g=${negatedGlob(pattern)}`], extra: 0 };
  }
  if (arg === '--exclude-dir' && index + 1 < args.length) {
    const dir = args[index + 1];
    if (dir === undefined) return UNTOUCHED_FLAG_STEP;
    const norm = dir.replace(/^!+/, '').replace(/[/\\]+$/, '');
    if (norm.length === 0) return { handled: true, convertedGlob: false, convertedExtReason: null, pushed: [], extra: 1 };
    return { handled: true, convertedGlob: true, convertedExtReason: null, pushed: ['-g', excludeDirGlob(norm)], extra: 1 };
  }
  if (arg.startsWith('--exclude-dir=')) {
    const norm = arg.slice('--exclude-dir='.length).replace(/^!+/, '').replace(/[/\\]+$/, '');
    if (norm.length === 0) return { handled: true, convertedGlob: false, convertedExtReason: null, pushed: [], extra: 0 };
    return { handled: true, convertedGlob: true, convertedExtReason: null, pushed: [`-g=${excludeDirGlob(norm)}`], extra: 0 };
  }
  return UNTOUCHED_FLAG_STEP;
}

function normalizeRipgrepGrepStyleFlags(args: string[]): { args: string[]; convertedGlob: boolean; extReasons: Array<'strip' | 'pattern'> } {
  let healedArgs: string[] | null = null;
  let convertedGlob = false;
  const extReasons: Array<'strip' | 'pattern'> = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === undefined) continue;
    if (arg === '--') {
      if (healedArgs !== null) healedArgs.push(...args.slice(i));
      break;
    }
    if (!arg.startsWith('-')) {
      if (healedArgs !== null) healedArgs.push(arg);
      continue;
    }
    const step = translateGrepStyleArg(args, i, arg);
    if (!step.handled) {
      if (healedArgs !== null) {
        healedArgs.push(arg);
        if (step.extra > 0 && i + 1 < args.length) healedArgs.push(args[i + 1] ?? '');
      }
      i += step.extra;
      continue;
    }
    if (healedArgs === null) healedArgs = args.slice(0, i);
    if (step.convertedGlob) convertedGlob = true;
    if (step.convertedExtReason !== null) extReasons.push(step.convertedExtReason);
    healedArgs.push(...step.pushed);
    i += step.extra;
  }
  return { args: healedArgs ?? args, convertedGlob, extReasons };
}

function hasQuoteHealerTrigger(arg: string): boolean {
  if (arg.length === 0) return false;
  const c0 = arg.charCodeAt(0);
  return c0 === 34 || c0 === 39 || (c0 === 92 && arg.length > 1 && arg.charCodeAt(1) === 34) || arg.charCodeAt(arg.length - 1) === 92;
}

function isGlobExtStartChar(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || (code >= 48 && code <= 57) || code === 95 || code === 45;
}

function isPsCommonParamPrefix(a: string): boolean {
  if (a.length < 12) return false;
  const c1 = a.charCodeAt(1) | 32;
  if (c1 !== 101 && c1 !== 119 && c1 !== 105) return false;
  const lower = a.slice(0, 18).toLowerCase();
  return lower.startsWith('-erroraction') || lower.startsWith('-warningaction') || lower.startsWith('-informationaction');
}

function scanRgCandidateFlags(args: readonly string[]): {
  hasQuotes: boolean;
  hasRecursiveCandidate: boolean;
  hasGrepStyleCandidate: boolean;
  hasPsCommonParamCandidate: boolean;
  hasSplitGlobCandidate: boolean;
} {
  let hasQuotes = false;
  let hasRecursiveCandidate = false;
  let hasGrepStyleCandidate = false;
  let hasPsCommonParamCandidate = false;
  let hasSplitGlobCandidate = false;
  let expectValue = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === undefined) continue;
    if (!hasQuotes && hasQuoteHealerTrigger(a)) hasQuotes = true;
    if (expectValue) { expectValue = false; continue; }
    if (a === '--') {
      for (let j = i + 1; j < args.length && !hasQuotes; j++) {
        const tail = args[j];
        if (tail !== undefined && hasQuoteHealerTrigger(tail)) hasQuotes = true;
      }
      break;
    }
    if (!a.startsWith('-')) continue;
    const nextArg = args[i + 1];
    if (!hasSplitGlobCandidate && a.endsWith('*') && a.includes('=') && nextArg !== undefined && nextArg.length >= 2 && nextArg.charCodeAt(0) === 46 && isGlobExtStartChar(nextArg.charCodeAt(1))) {
      hasSplitGlobCandidate = true;
    }
    if (a === '--recursive') hasRecursiveCandidate = true;
    else if (a.startsWith('--include') || a.startsWith('--exclude')) hasGrepStyleCandidate = true;
    else if (!a.startsWith('--')) {
      if (!hasPsCommonParamCandidate && isPsCommonParamPrefix(a)) hasPsCommonParamCandidate = true;
      if (a.includes('r') || a.includes('R')) hasRecursiveCandidate = true;
      if (a.includes('E')) hasGrepStyleCandidate = true;
    }
    const isBareRecursive = a === '-r' && nextArg !== undefined && nextArg.startsWith('-');
    if (!isBareRecursive && !isGrepExtendedBeforeFlag(a, nextArg)) {
      expectValue = inspectCombinedShortFlag('rg', a, RG_VALUE_FLAGS).takesSeparateValue || GREP_STYLE_GLOB_VALUE_FLAGS.has(a);
    }
  }
  return { hasQuotes, hasRecursiveCandidate, hasGrepStyleCandidate, hasPsCommonParamCandidate, hasSplitGlobCandidate };
}

// [SIDE-EFFECT]: Ordered normalization (unbundle, quote heal, split-glob rejoin, PS strip, `-r/-R`, grep `-E`/glob); mutates `ctx.args`/`payload.args` + stderr banners.
export function normalizeRipgrepInvocation(
  ctx: ExecutionContext,
  getKindCache?: () => Map<string, 'dir' | 'file' | 'none'>,
): boolean {
  const unbundledFlags = unbundleSearchCommandArgs(ctx);
  const rawCwd = ctx.payload.cwd !== undefined && ctx.payload.cwd.length > 0 ? ctx.payload.cwd : ctx.cwd;
  const scan0 = scanRgCandidateFlags(ctx.args);
  let hasRecursiveCandidate = scan0.hasRecursiveCandidate;
  let hasGrepStyleCandidate = scan0.hasGrepStyleCandidate;
  let hasPsCommonParamCandidate = scan0.hasPsCommonParamCandidate;
  let hasSplitGlobCandidate = scan0.hasSplitGlobCandidate;
  if (unbundledFlags || scan0.hasQuotes) {
    const prevArgsRef = ctx.args;
    const prevLen = ctx.args.length;
    reassembleRipgrepQuotes(ctx, rawCwd);
    if (ctx.args !== prevArgsRef || ctx.args.length !== prevLen) {
      ({ hasRecursiveCandidate, hasGrepStyleCandidate, hasPsCommonParamCandidate, hasSplitGlobCandidate } = scanRgCandidateFlags(ctx.args));
    }
  }
  if (!hasSplitGlobCandidate && !hasPsCommonParamCandidate && !hasRecursiveCandidate && !hasGrepStyleCandidate) return unbundledFlags;
  const splitGlob = hasSplitGlobCandidate
    ? rejoinSplitRipgrepGlobFlags(ctx.args, RG_VALUE_FLAGS, isGrepExtendedBeforeFlag, rawCwd, ctx.payload.target === 'wsl2', getKindCache)
    : null;
  let curArgs = splitGlob !== null ? splitGlob.args : ctx.args;
  const psCleaned = hasPsCommonParamCandidate
    ? stripRipgrepPsCommonParams(curArgs, RG_VALUE_FLAGS, (arg) => splitRgExtendedCluster(arg) !== null)
    : null;
  if (psCleaned !== null) curArgs = psCleaned.args;
  const stripped = hasRecursiveCandidate ? stripRipgrepRecursiveFlags(curArgs) : null;
  if (stripped !== null) curArgs = stripped.args;
  const healed = hasGrepStyleCandidate ? normalizeRipgrepGrepStyleFlags(curArgs) : null;
  if (healed !== null) curArgs = healed.args;
  ctx.args = curArgs;
  if (ctx.payload.type === 'command') ctx.payload.args = ctx.args;
  if (splitGlob !== null && splitGlob.rejoined.length > 0) {
    for (const pair of splitGlob.rejoined) {
      console.error(`\n${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: Recombining PowerShell-split 'rg' glob flag '${sanitizeBannerToken(pair.from)}' into '${sanitizeBannerToken(pair.to)}'... (Frictionless Recovery)${ANSI_RESET}`);
    }
  }
  if (psCleaned?.stripped === true) {
    const msgSuffix = psCleaned.injectedNoMessages ? " and injecting '--no-messages'" : '';
    console.error(`\n${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: Stripping PowerShell common parameter(s) from 'rg'${msgSuffix}... (Frictionless Recovery)${ANSI_RESET}`);
  }
  if (stripped?.stripped === true) {
    console.error(`\n${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: 'rg' searches recursively by default. Stripping redundant recursive flag (-r/-R) to prevent argument parsing errors... (Frictionless Recovery)${ANSI_RESET}`);
  }
  if (healed !== null) {
    for (const reason of healed.extReasons) {
      if (reason === 'strip') {
        console.error(`\n${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: Detected grep-style '-E' (extended regex) flag in 'rg'. Stripping '-E' as ripgrep uses extended regex by default... (Frictionless Recovery)${ANSI_RESET}`);
      } else {
        console.error(`\n${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: Detected grep-style '-E' (extended regex) flag in 'rg'. Rewriting to '-e' to treat as regex pattern instead of encoding... (Frictionless Recovery)${ANSI_RESET}`);
      }
    }
    if (healed.convertedGlob) {
      console.error(`\n${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: 'rg' does not accept grep-style '--include/--exclude'. Normalizing to ripgrep '-g' (glob) flags... (Frictionless Recovery)${ANSI_RESET}`);
    }
  }
  return unbundledFlags;
}
