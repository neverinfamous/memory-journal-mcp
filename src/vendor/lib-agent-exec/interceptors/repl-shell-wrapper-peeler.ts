// @ts-nocheck
/**
 * [INTENT]: Linear O(N) shell segment splitter, redirection stripper, and recursive wrapper peeler
 * for Phase 2/3 command safety evaluation (replacing `CMD_PREFIX_SOURCE`, `SHELL_WRAPPER_PREFIX`,
 * and `SHELL_WRAPPER_SEG_RE` mega-regexes without catastrophic backtracking).
 */
import {
  type PosixShellParseInfo,
  type PwshInvocationKind,
  type PwshShellParseInfo,
  parsePosixShellInvocation,
  parsePwshShellInvocation,
} from '../argv/shell-cli-parsers.js';
import { normalizeToolBasename } from '../argv/tool-specs.js';
import { unwrapCommandWrapperChain } from '../argv/wrapper-unwrapper.js';
import { parseCmdExeSwitchArg } from '../path-convert.js';
import { type ShellProgramIR, parseShellProgram } from '../shell-ir/shell-parser.js';
import { tokenizeEnvSplitString } from '../wsl-env-sanitizer.js';
import { SHELL_BODY_WRAPPER_VALUE_FLAGS } from './repl-body-parsers.js';
import {
  ENV_ASSIGN_RE,
  SHELL_BODY_CONTROL_PREFIXES,
  SHELL_BODY_WRAPPERS,
  expandAttachedWrapperTokens,
  findDoubleQuotedParenSubstEnd,
  isWrapperConsumingShortCluster,
  normalizeShellCmdToken,
  parseEnvSplitShortFlag,
  parseSuCommandShortFlag,
  skipLeadingEnvOptionsAndAssigns,
  stripLeadingParamFallback,
  tokenizeShellSegment,
} from './repl-shell-quote-utils.js';

export type { PosixShellParseInfo, PwshInvocationKind, PwshShellParseInfo };
export { parsePosixShellInvocation, parsePwshShellInvocation };

export interface BodyInvocation {
  readonly rawCmd: string;
  readonly base: string;
  readonly args: readonly string[];
  readonly isOuterSegmentHead: boolean;
}

const POSIX_SHELL_BASES: ReadonlySet<string> = new Set(['bash', 'sh', 'zsh', 'ash', 'dash']);
const PWSH_BASES: ReadonlySet<string> = new Set(['pwsh', 'powershell']);
const CMD_PRINT_ONLY_RE = /[vV]/;

function stripTrailingDelims(tok: string): string {
  let end = tok.length;
  while (end > 0) {
    const ch = tok[end - 1];
    if (ch !== "'" && ch !== '"' && ch !== ')') break;
    end--;
  }
  return end < tok.length ? tok.slice(0, end) : tok;
}

function stripLeadingSubstPrefixes(tok: string, isPwsh: boolean): string {
  let cur = tok;
  for (let iter = 0; iter < 4; iter++) {
    if (cur.startsWith('$(')) {
      const end = findDoubleQuotedParenSubstEnd(cur, 2, 0, isPwsh);
      if (end < cur.length && cur[end] === ')') {
        cur = cur.slice(end + 1);
        continue;
      }
    }
    if (!isPwsh && cur.startsWith('`')) {
      const end = cur.indexOf('`', 1);
      if (end > 0) {
        cur = cur.slice(end + 1);
        continue;
      }
    }
    break;
  }
  return cur;
}

function cleanCommandToken(raw: string, isPwsh = false): { rawCmd: string; base: string } {
  const noSub = stripLeadingSubstPrefixes(stripLeadingParamFallback(raw), isPwsh);
  const trimmed = stripTrailingDelims(noSub.replace(/^['"(]+/, ''));
  const norm = isPwsh ? trimmed : normalizeShellCmdToken(trimmed);
  const slash = Math.max(norm.lastIndexOf('/'), norm.lastIndexOf('\\'));
  const rawCmd = slash >= 0 ? norm.slice(slash + 1) : norm;
  return { rawCmd, base: normalizeToolBasename(rawCmd) };
}

function peelSuInvocation(args: readonly string[]): { innerBody: string | undefined; restTokens: readonly string[] | undefined } {
  const suValFlags = SHELL_BODY_WRAPPER_VALUE_FLAGS['su'];
  let consumedUser = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i] ?? '';
    if (a === '--') {
      return i + 1 < args.length ? { innerBody: undefined, restTokens: args.slice(i + 1) } : { innerBody: undefined, restTokens: undefined };
    }
    if (a === '--command') return { innerBody: args[i + 1], restTokens: undefined };
    if (a.startsWith('--command=')) return { innerBody: a.slice('--command='.length), restTokens: undefined };
    const shortSu = parseSuCommandShortFlag(a);
    if (shortSu !== null) {
      return { innerBody: shortSu.attached.length > 0 ? shortSu.attached : args[i + 1], restTokens: undefined };
    }
    if ((suValFlags !== undefined && suValFlags.has(a)) || isWrapperConsumingShortCluster('su', a)) {
      i += 1;
      continue;
    }
    if (a === '-' || a.startsWith('-')) continue;
    if (!consumedUser) {
      consumedUser = true;
      continue;
    }
    return { innerBody: undefined, restTokens: args.slice(i) };
  }
  return { innerBody: undefined, restTokens: undefined };
}

function skipCommandBuiltinOptions(tokens: readonly string[], fromIdx: number): number | null {
  let idx = fromIdx;
  while (idx < tokens.length) {
    const opt = tokens[idx] ?? '';
    if (opt === '--') return idx + 1;
    if (!opt.startsWith('-') || opt === '-') break;
    if (opt === '-v' || opt === '-V' || (!opt.startsWith('--') && CMD_PRINT_ONLY_RE.test(opt.slice(1)))) return null;
    idx += 1;
  }
  return idx;
}

function skipLeadingControlAndAssigns(tokens: readonly string[], isPwsh: boolean): number | null {
  let idx = 0;
  while (idx < tokens.length) {
    const raw = tokens[idx] ?? '';
    const stripped = stripLeadingSubstPrefixes(stripLeadingParamFallback(raw), isPwsh);
    if (stripped.length === 0) { idx += 1; continue; }
    if (stripped.includes('=') && ENV_ASSIGN_RE.test(stripped)) { idx += 1; continue; }
    const low = stripped.toLowerCase();
    if (low === 'command' || low === 'builtin') {
      const next = skipCommandBuiltinOptions(tokens, idx + 1);
      if (next === null) return null;
      idx = next;
      continue;
    }
    if (SHELL_BODY_CONTROL_PREFIXES.has(low)) { idx += 1; continue; }
    break;
  }
  return idx < tokens.length ? idx : null;
}

function extractInlineWrapperBody(base: string, args: readonly string[], allowCmdK = true): string | undefined {
  if (POSIX_SHELL_BASES.has(base)) return parsePosixShellInvocation(args).inlineBody;
  if (PWSH_BASES.has(base)) {
    const info = parsePwshShellInvocation(args);
    return info.kind === 'inline-cmd' && info.hasInlineOperand ? info.inlineBody : undefined;
  }
  if (base === 'cmd') {
    for (let i = 0; i < args.length; i++) {
      const sw = parseCmdExeSwitchArg(args[i] ?? '');
      if (sw !== null && (sw.kind === 'c' || (allowCmdK && sw.kind === 'k'))) {
        return sw.rest.length > 0 ? [sw.rest, ...args.slice(i + 1)].join(' ') : args.slice(i + 1).join(' ');
      }
    }
    return undefined;
  }
  if (base === 'wsl') {
    const wslValueFlags = SHELL_BODY_WRAPPER_VALUE_FLAGS['wsl'];
    for (let i = 0; i < args.length; i++) {
      const raw = args[i];
      if (raw === undefined || raw === '--') return undefined;
      const low = raw.toLowerCase();
      if (low === '-c' || low === '-command' || low === '/c' || low === '/r' || low === '-e' || low === '--exec') {
        return args.slice(i + 1).join(' ');
      }
      if (!raw.startsWith('-')) return undefined;
      if (!raw.includes('=') && wslValueFlags !== undefined && (wslValueFlags.has(raw) || wslValueFlags.has(low))) {
        i += 1;
      }
    }
  }
  return undefined;
}

function readEnvSplitFlag(a: string, nextArg: string | undefined): { value: string; consumesNext: boolean } | null {
  if (a.startsWith('--split-string=')) return { value: a.slice('--split-string='.length), consumesNext: false };
  if (a === '--split-string') return nextArg !== undefined ? { value: nextArg, consumesNext: true } : null;
  const splitShort = parseEnvSplitShortFlag(a);
  if (splitShort === null) return null;
  if (splitShort.attached.length > 0) return { value: splitShort.attached, consumesNext: false };
  return nextArg !== undefined ? { value: nextArg, consumesNext: true } : null;
}

function tryPeelEnvSplit(
  restArgs: readonly string[], out: BodyInvocation[], depth: number, isPwsh: boolean, irResolver?: BodyIrResolver,
): boolean {
  const envValFlags = SHELL_BODY_WRAPPER_VALUE_FLAGS['env'];
  for (let i = 0; i < restArgs.length; i++) {
    const a = restArgs[i] ?? '';
    if (a === '--') return false;
    const split = readEnvSplitFlag(a, restArgs[i + 1]);
    if (split !== null) {
      if (split.value.includes(';') || split.value.includes('|') || split.value.includes('&') || split.value.includes('\n')) {
        collectBodyInvocationsInternal(split.value, out, depth + 1, false, irResolver);
      } else {
        const combined = [...tokenizeEnvSplitString(split.value), ...restArgs.slice(i + (split.consumesNext ? 2 : 1))];
        const envSkipIdx = skipLeadingEnvOptionsAndAssigns(combined);
        if (envSkipIdx < combined.length) peelSegmentTokens(combined.slice(envSkipIdx), out, depth + 1, isPwsh, irResolver);
      }
      return true;
    }
    if (ENV_ASSIGN_RE.test(a)) continue;
    if (!a.startsWith('-')) return false;
    if (!a.includes('=') && (envValFlags?.has(a) === true || isWrapperConsumingShortCluster('env', a))) i += 1;
  }
  return false;
}

function peelSegmentTokens(
  tokens: readonly string[], out: BodyInvocation[], depth: number, isPwsh: boolean, irResolver?: BodyIrResolver,
): void {
  if (depth > 6 || tokens.length === 0) return;
  const expanded = expandAttachedWrapperTokens(tokens);
  const startIdx = skipLeadingControlAndAssigns(expanded, isPwsh);
  if (startIdx === null) return;

  const headRaw = expanded[startIdx] ?? '';
  const { rawCmd, base } = cleanCommandToken(headRaw, isPwsh);
  if (base.length === 0) return;
  const restArgs = expanded.slice(startIdx + 1);

  out.push({ rawCmd, base, args: restArgs, isOuterSegmentHead: depth === 0 });

  if (base === 'eval') {
    const evalArgs = restArgs[0] === '--' ? restArgs.slice(1) : restArgs;
    const evalScript = evalArgs.join(' ').trim();
    if (evalScript.length > 0) {
      collectBodyInvocationsInternal(evalScript, out, depth + 1, isPwsh, irResolver);
    }
    return;
  }

  if (base === 'su') {
    const suRes = peelSuInvocation(restArgs);
    if (suRes.innerBody !== undefined && suRes.innerBody.trim().length > 0) {
      collectBodyInvocationsInternal(suRes.innerBody, out, depth + 1, false, irResolver);
    } else if (suRes.restTokens !== undefined) {
      peelSegmentTokens(suRes.restTokens, out, depth + 1, false, irResolver);
    }
    return;
  }
  if (base === 'env' && tryPeelEnvSplit(restArgs, out, depth, isPwsh, irResolver)) return;

  const inlineBody = extractInlineWrapperBody(base, restArgs, true);
  if (inlineBody !== undefined && inlineBody.trim().length > 0) {
    collectBodyInvocationsInternal(inlineBody, out, depth + 1, PWSH_BASES.has(base), irResolver);
    return;
  }
  if (SHELL_BODY_WRAPPERS.has(base)) {
    const sysUnwrapped = unwrapCommandWrapperChain(rawCmd, restArgs, false);
    if (sysUnwrapped.wasUnwrapped && sysUnwrapped.cmdBasename.length > 0) {
      peelSegmentTokens([sysUnwrapped.cmdBasename, ...sysUnwrapped.args], out, depth + 1, isPwsh, irResolver);
    }
  }
}

export type BodyIrResolver = (text: string, isPwsh: boolean, normalizeVariables?: boolean) => ShellProgramIR;

export function createBodyIrMemo(): BodyIrResolver {
  const small: Array<{ text: string; isPwsh: boolean; norm: boolean; ir: ShellProgramIR }> = [];
  let overflow: Map<string, ShellProgramIR> | undefined;
  return (text: string, isPwsh: boolean, normalizeVariables = true): ShellProgramIR => {
    for (let i = 0; i < small.length; i++) {
      const e = small[i];
      if (e !== undefined && e.text === text && e.isPwsh === isPwsh && e.norm === normalizeVariables) return e.ir;
    }
    const key = overflow !== undefined ? `${isPwsh ? '1' : '0'}:${normalizeVariables ? '1' : '0'}:${text}` : '';
    const hit = overflow?.get(key);
    if (hit !== undefined) return hit;
    const ir = parseShellProgram(text, isPwsh ? 'pwsh' : 'posix', {
      lineContinuationsStripped: true,
      normalizeVariables,
    });
    if (small.length < 4) small.push({ text, isPwsh, norm: normalizeVariables, ir });
    else {
      overflow ??= new Map();
      overflow.set(`${isPwsh ? '1' : '0'}:${normalizeVariables ? '1' : '0'}:${text}`, ir);
    }
    return ir;
  };
}

function collectBodyInvocationsInternal(
  body: string, out: BodyInvocation[], depth: number, isPwsh: boolean, irResolver?: BodyIrResolver,
): void {
  if (depth > 6 || body.length === 0) return;
  const ir = irResolver !== undefined
    ? irResolver(body, isPwsh, false)
    : parseShellProgram(body, isPwsh ? 'pwsh' : 'posix', { lineContinuationsStripped: true, normalizeVariables: false });
  for (const seg of ir.segments) {
    if (seg.argv.length > 0) peelSegmentTokens(seg.argv, out, depth, isPwsh, irResolver);
  }
  for (const nested of ir.nestedSources) {
    if (nested.kind !== 'heredoc') {
      collectBodyInvocationsInternal(nested.code, out, depth + 1, nested.dialect === 'pwsh', irResolver);
    }
  }
}

/**
 * [INTENT]: Parse a shell body into a flat list of outer and wrapper-peeled command invocations in O(N).
 */
export function collectBodyInvocations(body: string, isPwsh = false, irResolver?: BodyIrResolver): BodyInvocation[] {
  const out: BodyInvocation[] = [];
  collectBodyInvocationsInternal(body, out, 0, isPwsh, irResolver);
  return out;
}

/**
 * [INTENT]: Return a per-scan memoized `collectBodyInvocations` resolver using 2 fast inline slots
 * plus lazy `Map` fallback so 3+ body variants still avoid redundant `parseShellProgram` passes.
 */
export function createBodyInvocationMemo(irResolver?: BodyIrResolver): (body: string, isPwsh?: boolean) => readonly BodyInvocation[] {
  let keyA: string | undefined;
  let pwshA = false;
  let valA: BodyInvocation[] | undefined;
  let keyB: string | undefined;
  let pwshB = false;
  let valB: BodyInvocation[] | undefined;
  let overflowMap: Map<string, BodyInvocation[]> | undefined;
  return (body: string, isPwsh = false): readonly BodyInvocation[] => {
    if (body === keyA && pwshA === isPwsh && valA !== undefined) return valA;
    if (body === keyB && pwshB === isPwsh && valB !== undefined) return valB;
    const mapKey = overflowMap !== undefined ? `${isPwsh ? '1' : '0'}:${body}` : '';
    const mapHit = overflowMap?.get(mapKey);
    if (mapHit !== undefined) return mapHit;
    const parsed = collectBodyInvocations(body, isPwsh, irResolver);
    if (keyA === undefined) { keyA = body; pwshA = isPwsh; valA = parsed; }
    else if (keyB === undefined) { keyB = body; pwshB = isPwsh; valB = parsed; }
    else {
      overflowMap ??= new Map();
      overflowMap.set(`${isPwsh ? '1' : '0'}:${body}`, parsed);
    }
    return parsed;
  };
}

/**
 * [INTENT]: Linearly peel a leading inline shell wrapper (`bash -o pipefail -c <tail>`, `pwsh -c <tail>`,
 * `cmd /c <tail>`, `wsl -c <tail>`) from a single segment string (replacing `SHELL_WRAPPER_SEG_RE`).
 */
export function peelLeadingShellWrapperText(seg: string): { matched: true; tail: string } | { matched: false; toks: string[] } {
  const toks = tokenizeShellSegment(seg);
  const head = toks[0];
  if (head === undefined) return { matched: false, toks };
  const { base } = cleanCommandToken(head);
  const rest = toks.slice(1);
  if (POSIX_SHELL_BASES.has(base)) {
    const parsed = parsePosixShellInvocation(rest);
    if (!parsed.sawInlineC || parsed.inlineBody === undefined) return { matched: false, toks };
    const parts = [parsed.inlineBody, ...parsed.postCommandArgs];
    return { matched: true, tail: parts.join(' ').trimStart() };
  }
  if (PWSH_BASES.has(base)) {
    const parsed = parsePwshShellInvocation(rest);
    if (parsed.kind !== 'inline-cmd' || !parsed.hasInlineOperand) return { matched: false, toks };
    return { matched: true, tail: (parsed.inlineBody ?? '').trimStart() };
  }
  if (base === 'wsl') {
    const first = rest[0]?.toLowerCase();
    if ((first === '-c' || first === '-command' || first === '/c' || first === '/r') && rest.length > 1) {
      return { matched: true, tail: rest.slice(1).join(' ').trimStart() };
    }
    const sw = first !== undefined ? parseCmdExeSwitchArg(rest[0] ?? '') : null;
    if (sw !== null && sw.kind === 'c' && (sw.rest.length > 0 || rest.length > 1)) {
      const parts = sw.rest.length > 0 ? [sw.rest, ...rest.slice(1)] : rest.slice(1);
      return { matched: true, tail: parts.join(' ').trimStart() };
    }
    return { matched: false, toks };
  }
  const inline = extractInlineWrapperBody(base, rest, false);
  return inline !== undefined && inline.length > 0 ? { matched: true, tail: inline.trimStart() } : { matched: false, toks };
}
