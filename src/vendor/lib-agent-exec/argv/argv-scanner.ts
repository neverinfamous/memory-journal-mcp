// @ts-nocheck
/**
 * [INTENT]: Linear O(N) table-driven CLI argument vector scanner producing discriminated
 * `ParsedArgToken` unions (replacing brittle per-interceptor flag, cluster, and space-bundle regexes).
 */
import { ENV_ASSIGN_RE, type ToolArgvSpec, tokenizeArgs } from './tool-specs.js';

export type ArgValueSource = 'next-arg' | 'inline-eq' | 'attached-short' | 'space-bundled';

export interface ParsedArgFlagToken {
  readonly kind: 'flag';
  readonly raw: string;
  readonly rawIndex: number;
  readonly consumedCount: 1 | 2 | 3;
  readonly canonicalKey: string;
  readonly isQuotedRaw: boolean;
  readonly clusterChars: readonly string[] | undefined;
  readonly value: string | undefined;
  readonly secondValue: string | undefined;
  readonly valueSource: ArgValueSource | undefined;
}

export type ParsedArgToken =
  | ParsedArgFlagToken
  | {
      readonly kind: 'env-assign';
      readonly raw: string;
      readonly rawIndex: number;
      readonly key: string;
      readonly value: string;
    }
  | {
      readonly kind: 'double-dash';
      readonly rawIndex: number;
    }
  | {
      readonly kind: 'positional';
      readonly raw: string;
      readonly rawIndex: number;
      readonly positionIndex: number;
    };

export interface ShortClusterBreakdown {
  readonly prefixFlags: readonly string[];
  readonly terminalChar: string;
  readonly attachedValue: string | undefined;
}

const EMPTY_SHORT_PREFIX_FLAGS: readonly string[] = [];

/**
 * [INTENT]: Deterministically decompose a single-dash short option cluster (`-sSLo`, `-sSLonul`, `-Lf/mnt/c/x`)
 * without backtracking regexes. Returns `null` when `arg` is not a valid short option cluster or contains
 * disallowed non-value characters when `allowedBoolChars` is provided.
 */
export function parseShortOptionCluster(
  arg: string,
  valueChars: ReadonlySet<string>,
  allowedBoolChars?: ReadonlySet<string>,
): ShortClusterBreakdown | null {
  if (arg.length < 2 || arg.charCodeAt(0) !== 45 || arg.charCodeAt(1) === 45) return null;
  if (arg.length === 2) {
    const ch = arg.charAt(1);
    const code = ch.charCodeAt(0);
    if (!valueChars.has(ch)) {
      if (allowedBoolChars !== undefined && !allowedBoolChars.has(ch)) return null;
      const isAlnum = (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
      if (!isAlnum) return null;
    }
    return { prefixFlags: EMPTY_SHORT_PREFIX_FLAGS, terminalChar: ch, attachedValue: undefined };
  }
  const prefixFlags: string[] = [];
  for (let i = 1; i < arg.length; i++) {
    const ch = arg.charAt(i);
    if (valueChars.has(ch)) {
      const rest = arg.slice(i + 1);
      return {
        prefixFlags,
        terminalChar: ch,
        attachedValue: rest.length > 0 ? rest : undefined,
      };
    }
    if (allowedBoolChars !== undefined && !allowedBoolChars.has(ch)) {
      return null;
    }
    const code = ch.charCodeAt(0);
    const isAlnum = (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
    if (!isAlnum) return null;
    prefixFlags.push(ch);
  }
  const last = prefixFlags.pop();
  if (last === undefined) return null;
  return {
    prefixFlags,
    terminalChar: last,
    attachedValue: undefined,
  };
}

/**
 * [INTENT]: Validate pure boolean short-option clusters (e.g. `git add -nvf`, `-uA`) in O(k) character steps
 * and return the set of present flag letters, or `null` if any letter falls outside `allowedBoolChars`.
 */
export function parseBooleanShortCluster(arg: string, allowedBoolChars: ReadonlySet<string>): ReadonlySet<string> | null {
  if (arg.length < 2 || arg.charCodeAt(0) !== 45 || arg.charCodeAt(1) === 45) return null;
  const present = new Set<string>();
  for (let i = 1; i < arg.length; i++) {
    const ch = arg.charAt(i);
    if (!allowedBoolChars.has(ch)) return null;
    present.add(ch);
  }
  return present;
}

export function unwrapSymmetricOuterQuotes(raw: string): { text: string; wasQuoted: boolean } {
  if (raw.length >= 2) {
    const first = raw.charCodeAt(0);
    const last = raw.charCodeAt(raw.length - 1);
    if ((first === 34 && last === 34) || (first === 39 && last === 39)) {
      return { text: raw.slice(1, -1), wasQuoted: true };
    }
  }
  return { text: raw, wasQuoted: false };
}

function isSimpleFlagHead(head: string): boolean {
  if (head.length < 2 || head.charCodeAt(0) !== 45) return false;
  const start = head.charCodeAt(1) === 45 ? 2 : 1;
  if (start >= head.length) return false;
  for (let i = start; i < head.length; i++) {
    const c = head.charCodeAt(i);
    const ok = (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (start === 2 && (c === 45 || c === 95 || c === 46));
    if (!ok) return false;
  }
  return true;
}

function normalizeFlagKey(key: string, spec: ToolArgvSpec): string {
  return spec.caseInsensitiveFlags ? key.toLowerCase() : key;
}

function canExpandSpaceBundledHead(head: string, spec: ToolArgvSpec): boolean {
  if (!isSimpleFlagHead(head)) return false;
  const normHead = normalizeFlagKey(head, spec);
  if (head.startsWith('--')) {
    return spec.valueFlags.has(normHead)
      || spec.optionalValueFlags.has(normHead)
      || spec.twoValueFlags.has(normHead)
      || (spec.knownLongFlags?.has(normHead.toLowerCase()) ?? false);
  }
  const cluster = parseShortOptionCluster(head, spec.shortValueChars, spec.shortBoolChars);
  return cluster !== null && cluster.attachedValue === undefined;
}

// [INVARIANT]: wasQuoted forbids consuming outer argv slots; outerConsumed tracks total outer args (max 3) across expanded sub-tokens.
function tryExpandSpaceBundledTokens(
  args: readonly string[],
  outerIdx: number,
  raw: string,
  unwrapped: string,
  wasQuoted: boolean,
  spec: ToolArgvSpec,
): { tokens: ParsedArgToken[]; outerConsumed: 1 | 2 | 3 } | null {
  if (!unwrapped.startsWith('-') || (!unwrapped.includes(' ') && !unwrapped.includes('\t'))) return null;
  const parts = tokenizeArgs(unwrapped);
  const head = parts[0];
  if (head === undefined || !canExpandSpaceBundledHead(head, spec)) return null;
  if (parts.length === 1 && head === unwrapped) return null;
  const normHead = normalizeFlagKey(head, spec);
  let scanParts = parts;
  let outerConsumed: 1 | 2 | 3 = 1;
  if (spec.twoValueFlags.has(normHead) && parts.length === 2) {
    if (wasQuoted || outerIdx + 1 >= args.length) return null;
    const nextVal = args[outerIdx + 1];
    if (nextVal === undefined) return null;
    scanParts = [...parts, nextVal];
    outerConsumed = 2;
  }
  const inner = scanArgvInternal(scanParts, spec, true);
  let consumedFromOuter: 1 | 2 | 3 = outerConsumed;
  const mapped: ParsedArgToken[] = inner.map((tok, idx): ParsedArgToken => {
    if (tok.kind === 'double-dash') return { kind: 'double-dash', rawIndex: outerIdx };
    if (tok.kind === 'env-assign') return { ...tok, rawIndex: outerIdx };
    if (tok.kind === 'positional') return { ...tok, rawIndex: outerIdx };
    const isLast = idx === inner.length - 1;
    const isTrailingTwoVal = !wasQuoted && isLast && spec.twoValueFlags.has(tok.canonicalKey);
    let nextVal = tok.value;
    let nextSecondVal = tok.secondValue;
    let extraConsumed = 0;
    if (isTrailingTwoVal && tok.value === undefined && outerIdx + 2 < args.length) {
      nextVal = args[outerIdx + 1];
      nextSecondVal = args[outerIdx + 2];
      extraConsumed = 2;
    } else if (isTrailingTwoVal && tok.value === undefined && outerIdx + 1 < args.length) {
      nextVal = args[outerIdx + 1];
      extraConsumed = 1;
    } else if (isTrailingTwoVal && tok.value !== undefined && tok.secondValue === undefined && outerIdx + 1 < args.length) {
      nextSecondVal = args[outerIdx + 1];
      extraConsumed = 1;
    } else if (
      outerConsumed === 1 && isLast && !wasQuoted && tok.value === undefined
      && (spec.valueFlags.has(tok.canonicalKey) || (tok.canonicalKey.length === 2 && tok.canonicalKey.startsWith('-') && spec.shortValueChars.has(tok.canonicalKey.charAt(1))))
      && outerIdx + 1 < args.length
    ) {
      nextVal = args[outerIdx + 1];
      extraConsumed = 1;
    }
    if (extraConsumed > 0) consumedFromOuter = outerConsumed + extraConsumed === 3 ? 3 : 2;
    return {
      ...tok,
      raw,
      rawIndex: outerIdx,
      consumedCount: consumedFromOuter,
      isQuotedRaw: wasQuoted,
      value: nextVal,
      secondValue: nextSecondVal,
      valueSource: tok.valueSource === 'next-arg' || extraConsumed > 0 ? 'space-bundled' : tok.valueSource,
    };
  });
  if (consumedFromOuter !== outerConsumed) {
    return {
      tokens: mapped.map((item) => ('consumedCount' in item ? { ...item, consumedCount: consumedFromOuter } : item)),
      outerConsumed: consumedFromOuter,
    };
  }
  return { tokens: mapped, outerConsumed: consumedFromOuter };
}

function scanShortOrFallbackFlagToken(
  args: readonly string[],
  i: number,
  raw: string,
  unwrapped: string,
  norm: string,
  wasQuoted: boolean,
  spec: ToolArgvSpec,
): ParsedArgFlagToken {
  const cluster = parseShortOptionCluster(unwrapped, spec.shortValueChars, spec.shortBoolChars);
  if (cluster !== null) {
    const shortKey = normalizeFlagKey(`-${cluster.terminalChar}`, spec);
    if (cluster.attachedValue !== undefined) {
      return {
        kind: 'flag',
        raw,
        rawIndex: i,
        consumedCount: 1,
        canonicalKey: shortKey,
        isQuotedRaw: wasQuoted,
        clusterChars: cluster.prefixFlags.length === 0 ? [cluster.terminalChar] : [...cluster.prefixFlags, cluster.terminalChar],
        value: cluster.attachedValue,
        secondValue: undefined,
        valueSource: 'attached-short',
      };
    }
    const takesNext = !wasQuoted && (spec.valueFlags.has(shortKey) || spec.shortValueChars.has(cluster.terminalChar)) && i + 1 < args.length;
    return {
      kind: 'flag',
      raw,
      rawIndex: i,
      consumedCount: takesNext ? 2 : 1,
      canonicalKey: shortKey,
      isQuotedRaw: wasQuoted,
      clusterChars: cluster.prefixFlags.length === 0 ? [cluster.terminalChar] : [...cluster.prefixFlags, cluster.terminalChar],
      value: takesNext ? args[i + 1] : undefined,
      secondValue: undefined,
      valueSource: takesNext ? 'next-arg' : undefined,
    };
  }

  const takesExact = !wasQuoted && spec.valueFlags.has(norm) && i + 1 < args.length;
  return {
    kind: 'flag',
    raw,
    rawIndex: i,
    consumedCount: takesExact ? 2 : 1,
    canonicalKey: norm,
    isQuotedRaw: wasQuoted,
    clusterChars: undefined,
    value: takesExact ? args[i + 1] : undefined,
    secondValue: undefined,
    valueSource: takesExact ? 'next-arg' : undefined,
  };
}

function scanSingleFlagToken(
  args: readonly string[],
  i: number,
  raw: string,
  unwrapped: string,
  wasQuoted: boolean,
  spec: ToolArgvSpec,
): ParsedArgFlagToken {
  const eqIdx = unwrapped.indexOf('=');
  if (eqIdx > 0 && (unwrapped.startsWith('--') || eqIdx === 2)) {
    const key = normalizeFlagKey(unwrapped.slice(0, eqIdx), spec);
    return {
      kind: 'flag',
      raw,
      rawIndex: i,
      consumedCount: 1,
      canonicalKey: key,
      isQuotedRaw: wasQuoted,
      clusterChars: undefined,
      value: unwrapped.slice(eqIdx + 1),
      secondValue: undefined,
      valueSource: 'inline-eq',
    };
  }

  const norm = normalizeFlagKey(unwrapped, spec);
  if (!wasQuoted && spec.twoValueFlags.has(norm) && i + 1 < args.length) {
    const hasSecond = i + 2 < args.length;
    return {
      kind: 'flag',
      raw,
      rawIndex: i,
      consumedCount: hasSecond ? 3 : 2,
      canonicalKey: norm,
      isQuotedRaw: false,
      clusterChars: undefined,
      value: args[i + 1],
      secondValue: hasSecond ? args[i + 2] : undefined,
      valueSource: 'next-arg',
    };
  }

  if (unwrapped.startsWith('--')) {
    const takesNext = !wasQuoted && spec.valueFlags.has(norm) && i + 1 < args.length;
    return {
      kind: 'flag',
      raw,
      rawIndex: i,
      consumedCount: takesNext ? 2 : 1,
      canonicalKey: norm,
      isQuotedRaw: wasQuoted,
      clusterChars: undefined,
      value: takesNext ? args[i + 1] : undefined,
      secondValue: undefined,
      valueSource: takesNext ? 'next-arg' : undefined,
    };
  }

  return scanShortOrFallbackFlagToken(args, i, raw, unwrapped, norm, wasQuoted, spec);
}

function appendBundledSubTokens(
  subTokens: readonly ParsedArgToken[],
  out: ParsedArgToken[],
  state: { optionsActive: boolean; positionIndex: number },
  stopAtFirstPositional: boolean,
): void {
  for (const sub of subTokens) {
    if (sub.kind === 'double-dash') {
      state.optionsActive = false;
      out.push(sub);
    } else if (sub.kind === 'positional') {
      out.push({ ...sub, positionIndex: state.positionIndex });
      state.positionIndex += 1;
      if (stopAtFirstPositional) state.optionsActive = false;
    } else {
      out.push(sub);
    }
  }
}

function scanArgvInternal(args: readonly string[], spec: ToolArgvSpec, isSubScan: boolean): ParsedArgToken[] {
  const tokens: ParsedArgToken[] = [];
  const state = { optionsActive: true, positionIndex: 0 };

  for (let i = 0; i < args.length; i++) {
    const raw = args[i];
    if (raw === undefined) continue;

    if (state.optionsActive && spec.doubleDashPolicy !== 'none' && raw === '--') {
      tokens.push({ kind: 'double-dash', rawIndex: i });
      state.optionsActive = false;
      continue;
    }

    if (state.optionsActive && spec.allowEnvAssignmentsBeforeCmd && state.positionIndex === 0 && raw.includes('=') && ENV_ASSIGN_RE.test(raw)) {
      const eq = raw.indexOf('=');
      tokens.push({
        kind: 'env-assign',
        raw,
        rawIndex: i,
        key: raw.slice(0, eq),
        value: raw.slice(eq + 1),
      });
      continue;
    }

    const firstCh = raw.length >= 2 ? raw.charCodeAt(0) : 0;
    const lastCh = raw.length >= 2 ? raw.charCodeAt(raw.length - 1) : 0;
    const wasQuoted = (firstCh === 34 && lastCh === 34) || (firstCh === 39 && lastCh === 39);
    const unwrapped = wasQuoted ? raw.slice(1, -1) : raw;
    if (state.optionsActive && !isSubScan) {
      const bundled = tryExpandSpaceBundledTokens(args, i, raw, unwrapped, wasQuoted, spec);
      if (bundled !== null) {
        appendBundledSubTokens(bundled.tokens, tokens, state, spec.stopAtFirstPositional);
        i += bundled.outerConsumed - 1;
        continue;
      }
    }

    if (state.optionsActive && unwrapped.length > 1 && unwrapped.charCodeAt(0) === 45) {
      const flagTok = scanSingleFlagToken(args, i, raw, unwrapped, wasQuoted, spec);
      tokens.push(flagTok);
      i += flagTok.consumedCount - 1;
      continue;
    }

    tokens.push({
      kind: 'positional',
      raw,
      rawIndex: i,
      positionIndex: state.positionIndex,
    });
    state.positionIndex += 1;
    if (spec.stopAtFirstPositional) {
      state.optionsActive = false;
    }
  }

  return tokens;
}

/**
 * [INTENT]: Scan `args` against `spec` in a single linear O(N) pass, respecting `--` end-of-options,
 * `stopAtFirstPositional`, leading `KEY=VALUE` assignments, quoted-flag non-consumption invariants,
 * attached short values, and space-bundled flags.
 */
export function scanArgv(args: readonly string[], spec: ToolArgvSpec): ParsedArgToken[] {
  return scanArgvInternal(args, spec, false);
}
