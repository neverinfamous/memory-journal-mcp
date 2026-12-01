// @ts-nocheck
import { RG_VALUE_FLAGS as RG_VALUE_FLAGS_LIST, extractLeadingShortFlags, healFragmentedQuotes, inspectCombinedShortFlag } from '../command-utils.js';
import { unbundleSearchCommandArgs } from './search-flag-unpack.js';
import { type ExecutionContext } from './types.js';

export const RG_KNOWN_ENCODINGS = new Set([
  'utf8', 'utf16', 'utf16le', 'utf16be', 'ascii', 'usascii', 'latin1',
  'windows1252', 'cp1252', 'iso88591', 'gbk', 'eucjp', 'shiftjis', 'none', 'auto',
]);

const RG_VALUE_FLAGS = new Set<string>(RG_VALUE_FLAGS_LIST);

const RG_ENCODING_SEP_RE = /[-_]/g;

export function isKnownRgEncoding(value: string): boolean {
  return RG_KNOWN_ENCODINGS.has(value.trim().toLowerCase().replace(RG_ENCODING_SEP_RE, ''));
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
      if (info.takesSeparateValue || arg === '-r') i++;
      continue;
    }
    count++;
  }
  return { count, hasPatternFlag };
}

function reassembleRipgrepQuotes(ctx: ExecutionContext): void {
  const reassembledArgs = healFragmentedQuotes(ctx.args, ctx.payload.cwd ?? ctx.cwd);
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

function shouldKeepBareRipgrepR(
  args: readonly string[],
  idx: number,
  getPositionalSummary: () => { count: number; hasPatternFlag: boolean },
): boolean {
  const nextArg = args[idx + 1];
  if (nextArg === undefined) return false;
  if (nextArg === '') return true;
  if (nextArg.startsWith('-')) return false;
  if (RG_DOLLAR_BACKREF_RE.test(nextArg)) return true;
  const { count, hasPatternFlag } = getPositionalSummary();
  return hasPatternFlag ? count >= 1 : count >= 2;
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
    if (RG_VALUE_FLAGS.has(arg) && idx + 1 < args.length) {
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
    if (arg.includes('r') || arg.includes('R')) {
      const hasAttachedOperand = shortPrefix.length < arg.length && !shortPrefix.endsWith('r') && !shortPrefix.endsWith('R');
      const shouldStripCluster = !hasAttachedOperand && RG_ALNUM_FLAG_RE.test(arg) && (
        shortPrefix.includes('R')
        || (shortPrefix.includes('r') && arg !== '-r' && !arg.endsWith('r') && RG_REC_CLUSTER_RE.test(arg) && hasAllUniqueTailChars(arg))
      );
      if (shouldStripCluster) {
        cleaned ??= args.slice(0, idx);
        const withoutR = arg.replace(/[Rr]/g, '');
        if (withoutR !== '-') cleaned.push(withoutR);
        continue;
      }
    }
    if (arg.length === shortPrefix.length && shortPrefix.length > 1 && RG_VALUE_FLAGS.has(`-${shortPrefix[shortPrefix.length - 1]}`) && idx + 1 < args.length) {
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

function negatedGlob(pattern: string): string {
  return pattern.startsWith('!') ? pattern : `!${pattern}`;
}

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

/**
 * [INTENT]: Split bundled grep-style `-E` clusters (`-nE`, `-En`, `-iEn`, `-EP`, `-EU`) into remaining flags while skipping real `--encoding` values.
 */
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
    return { handled: true, convertedGlob: true, convertedExtReason: null, pushed: ['-g', `!${dir}/**`], extra: 1 };
  }
  if (arg.startsWith('--exclude-dir=')) {
    const dir = arg.slice('--exclude-dir='.length);
    return { handled: true, convertedGlob: true, convertedExtReason: null, pushed: [`-g=!${dir}/**`], extra: 0 };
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

const PS_ACTION_PARAM_NAMES = new Set(['-erroraction', '-warningaction', '-informationaction']);
const PS_ACTION_PREFERENCES = new Set(['silentlycontinue', 'ignore', 'continue', 'stop', 'inquire', 'suspend']);

function matchPsActionCommonParam(
  args: readonly string[],
  idx: number,
): { paramName: string; prefValue: string; consumeCount: number } | null {
  const arg = args[idx];
  if (arg === undefined || arg.length < 12 || !arg.startsWith('-') || arg.startsWith('--')) return null;
  const lower = arg.toLowerCase();
  const colonIdx = lower.indexOf(':');
  const sepIdx = colonIdx !== -1 ? colonIdx : lower.indexOf('=');
  if (sepIdx !== -1) {
    const paramName = lower.slice(0, sepIdx);
    const prefValue = lower.slice(sepIdx + 1);
    return PS_ACTION_PARAM_NAMES.has(paramName) && PS_ACTION_PREFERENCES.has(prefValue)
      ? { paramName, prefValue, consumeCount: 1 }
      : null;
  }
  if (!PS_ACTION_PARAM_NAMES.has(lower)) return null;
  const next = args[idx + 1];
  if (next === undefined) return null;
  const nextLower = next.toLowerCase();
  return PS_ACTION_PREFERENCES.has(nextLower) ? { paramName: lower, prefValue: nextLower, consumeCount: 2 } : null;
}

function hasNoMessagesFlagBeforeDoubleDash(args: readonly string[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--') break;
    if (a === '--no-messages') return true;
  }
  return false;
}

/**
 * [INTENT]: Strip PowerShell common action parameters (`-ErrorAction SilentlyContinue`, etc.) passed to `rg`
 * before ripgrep misparses `-ErrorAction` as `-E rrorAction` (unknown encoding) and inject `--no-messages`
 * when `-ErrorAction` requested `SilentlyContinue` or `Ignore`.
 */
function stripRipgrepPsCommonParams(args: string[]): { args: string[]; stripped: boolean; injectedNoMessages: boolean } {
  let cleaned: string[] | null = null;
  let silenceMessages = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === undefined) continue;
    if (arg === '--') {
      if (cleaned !== null) cleaned.push(...args.slice(i));
      break;
    }
    const psMatch = matchPsActionCommonParam(args, i);
    if (psMatch !== null) {
      cleaned ??= args.slice(0, i);
      if (psMatch.paramName === '-erroraction' && (psMatch.prefValue === 'silentlycontinue' || psMatch.prefValue === 'ignore')) {
        silenceMessages = true;
      }
      if (psMatch.consumeCount === 2) i++;
      continue;
    }
    if (arg.startsWith('-')) {
      const info = inspectCombinedShortFlag('rg', arg, RG_VALUE_FLAGS);
      const nextIsPsParam = i + 1 < args.length && matchPsActionCommonParam(args, i + 1) !== null;
      const mayDropFlagValue = arg === '-r' || (arg.includes('E') && splitRgExtendedCluster(arg) !== null);
      if (info.takesSeparateValue && i + 1 < args.length && !(mayDropFlagValue && nextIsPsParam)) {
        cleaned?.push(arg, args[i + 1] ?? '');
        i++;
        continue;
      }
    }
    cleaned?.push(arg);
  }
  if (cleaned === null) return { args, stripped: false, injectedNoMessages: false };
  let injectedNoMessages = false;
  if (silenceMessages && !hasNoMessagesFlagBeforeDoubleDash(cleaned)) {
    cleaned.unshift('--no-messages');
    injectedNoMessages = true;
  }
  return { args: cleaned, stripped: true, injectedNoMessages };
}

function hasQuoteHealerTrigger(arg: string): boolean {
  if (arg.length === 0) return false;
  const c0 = arg.charCodeAt(0);
  return c0 === 34 || c0 === 39 || (c0 === 92 && arg.length > 1 && arg.charCodeAt(1) === 34) || arg.charCodeAt(arg.length - 1) === 92;
}

function scanRgCandidateFlags(args: readonly string[]): {
  hasQuotes: boolean;
  hasRecursiveCandidate: boolean;
  hasGrepStyleCandidate: boolean;
  hasPsCommonParamCandidate: boolean;
} {
  let hasQuotes = false;
  let hasRecursiveCandidate = false;
  let hasGrepStyleCandidate = false;
  let hasPsCommonParamCandidate = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === undefined) continue;
    if (!hasQuotes && hasQuoteHealerTrigger(a)) hasQuotes = true;
    if (a === '--') {
      for (let j = i + 1; j < args.length && !hasQuotes; j++) {
        const tail = args[j];
        if (tail !== undefined && hasQuoteHealerTrigger(tail)) hasQuotes = true;
      }
      break;
    }
    if (!a.startsWith('-')) continue;
    if (a === '--recursive') hasRecursiveCandidate = true;
    else if (a.startsWith('--include') || a.startsWith('--exclude')) hasGrepStyleCandidate = true;
    else if (!a.startsWith('--')) {
      if (!hasPsCommonParamCandidate && a.length >= 12) {
        const lower = a.toLowerCase();
        if (lower.startsWith('-erroraction') || lower.startsWith('-warningaction') || lower.startsWith('-informationaction')) {
          hasPsCommonParamCandidate = true;
        }
      }
      if (a.includes('r') || a.includes('R')) hasRecursiveCandidate = true;
      if (a.includes('E')) hasGrepStyleCandidate = true;
    }
  }
  return { hasQuotes, hasRecursiveCandidate, hasGrepStyleCandidate, hasPsCommonParamCandidate };
}

export function normalizeRipgrepInvocation(ctx: ExecutionContext): boolean {
  const unbundledFlags = unbundleSearchCommandArgs(ctx);
  const scan0 = scanRgCandidateFlags(ctx.args);
  let hasRecursiveCandidate = scan0.hasRecursiveCandidate;
  let hasGrepStyleCandidate = scan0.hasGrepStyleCandidate;
  let hasPsCommonParamCandidate = scan0.hasPsCommonParamCandidate;
  if (unbundledFlags || scan0.hasQuotes) {
    const prevArgsRef = ctx.args;
    const prevLen = ctx.args.length;
    reassembleRipgrepQuotes(ctx);
    if (ctx.args !== prevArgsRef || ctx.args.length !== prevLen) {
      ({ hasRecursiveCandidate, hasGrepStyleCandidate, hasPsCommonParamCandidate } = scanRgCandidateFlags(ctx.args));
    }
  }
  if (!hasPsCommonParamCandidate && !hasRecursiveCandidate && !hasGrepStyleCandidate) return unbundledFlags;
  const psCleaned = hasPsCommonParamCandidate ? stripRipgrepPsCommonParams(ctx.args) : null;
  let curArgs = psCleaned !== null ? psCleaned.args : ctx.args;
  const stripped = hasRecursiveCandidate ? stripRipgrepRecursiveFlags(curArgs) : null;
  if (stripped !== null) curArgs = stripped.args;
  const healed = hasGrepStyleCandidate ? normalizeRipgrepGrepStyleFlags(curArgs) : null;
  if (healed !== null) curArgs = healed.args;
  ctx.args = curArgs;
  if (ctx.payload.type === 'command') ctx.payload.args = ctx.args;
  if (psCleaned?.stripped === true) {
    const msgSuffix = psCleaned.injectedNoMessages ? " and injecting '--no-messages'" : '';
    console.error(`\n   🛠️ AUTONOMOUS HEALING: Stripping PowerShell common parameter(s) from 'rg'${msgSuffix}... (Frictionless Recovery)`);
  }
  if (stripped?.stripped === true) {
    console.error(`\n   🛠️ AUTONOMOUS HEALING: 'rg' searches recursively by default. Stripping redundant recursive flag (-r/-R) to prevent argument parsing errors... (Frictionless Recovery)`);
  }
  if (healed !== null) {
    for (const reason of healed.extReasons) {
      if (reason === 'strip') {
        console.error(`\n   🛠️ AUTONOMOUS HEALING: Detected grep-style '-E' (extended regex) flag in 'rg'. Stripping '-E' as ripgrep uses extended regex by default... (Frictionless Recovery)\x1b[0m`);
      } else {
        console.error(`\n   🛠️ AUTONOMOUS HEALING: Detected grep-style '-E' (extended regex) flag in 'rg'. Rewriting to '-e' to treat as regex pattern instead of encoding... (Frictionless Recovery)\x1b[0m`);
      }
    }
    if (healed.convertedGlob) {
      console.error(`\n   🛠️ AUTONOMOUS HEALING: 'rg' does not accept grep-style '--include/--exclude'. Normalizing to ripgrep '-g' (glob) flags... (Frictionless Recovery)`);
    }
  }
  return unbundledFlags;
}
