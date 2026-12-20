// @ts-nocheck
import path from 'node:path';
import { scanArgv } from '../argv/argv-scanner.js';
import { getToolArgvSpec } from '../argv/tool-specs.js';
import {
  convertToWindowsPath,
  convertToWslPath,
  getPositionalArgIndices,
  inspectCombinedShortFlag,
} from '../command-utils.js';
import { hasUnsafeWin32PathSyntax } from '../path-safety.js';
import { emitInterceptBanner, resolveNativeBinary } from '../utils.js';
import { getAgentExecReadmeUrl } from './utils.js';
import { normalizeRipgrepInvocation } from './ripgrep-flag-normalize.js';
import { RG_VALUE_FLAG_SET } from './ripgrep-hyphen-heal.js';
import { type RipgrepPatternShapeState, healRipgrepPatternShape, readRipgrepSearchFlags } from './ripgrep-pattern-heal.js';
import {
  containsPcre2Lookaround,
  containsRipgrepLiteralNewline,
  healRipgrepPatternModes,
  needsPcre2ForFlatCharClass,
} from './ripgrep-pattern-modes.js';
import { type ShellSegmentToken, tokenizeShellSegmentDetailed } from './repl-ansi-c-decoder.js';
import {
  ENV_ASSIGN_RE,
  SHELL_BODY_BARE_REDIR_RE,
  SHELL_BODY_CONTROL_PREFIXES,
  SHELL_BODY_REDIR_RE,
  expandAttachedWrapperTokens,
  isWrapperConsumingShortCluster,
  normalizeShellCmdToken,
} from './repl-shell-quote-utils.js';
import { isWrapperOrPmCommand, unwrapShellWrapperChain } from './repl-tui-constants.js';
import { hasUnambiguousRegexMeta, statPathKindOnDisk } from './search-path-utils.js';
import { type ExecutionContext } from './types.js';
import { ANSI_RESET, ANSI_WARN, sanitizeBannerToken } from '../ansi.js';

export { containsPcre2Lookaround, containsRipgrepLiteralNewline, needsPcre2ForFlatCharClass };

const SEGMENT_DIR_PREFIX_RE = /^.*[/\\]/;
const CMD_PRINT_ONLY_RE = /[vV]/;
const EXEC_BOOL_CLUSTER_RE = /^-[cl]+$/;
const EXEC_ARGV0_NEXT_RE = /^-[cl]*a$/;
const EXEC_ARGV0_ATTACHED_RE = /^-[cl]*a.+$/;
const TIME_VALUE_FLAGS = new Set(['-o', '-f', '--output', '--format']);
const TIME_BOOL_OR_ATTACHED_RE = /^(?:-[apqv]+|--(?:append|portability|quiet|verbose)|--(?:output|format)=.*|-[apqv]*[of].+)$/;

function advanceCommandBuiltins(toks: readonly string[], startIdx: number, lowTok: string, isPwsh: boolean): number | null {
  let idx = startIdx + 1;
  if (lowTok === 'command') {
    while (idx < toks.length) {
      const raw = toks[idx] ?? '';
      const opt = isPwsh ? raw : normalizeShellCmdToken(raw);
      if (SHELL_BODY_REDIR_RE.test(opt)) { idx += SHELL_BODY_BARE_REDIR_RE.test(opt) ? 2 : 1; continue; }
      if (opt === '--') return idx + 1;
      if (!opt.startsWith('-') || opt === '-') break;
      if (opt === '-v' || opt === '-V' || (!opt.startsWith('--') && CMD_PRINT_ONLY_RE.test(opt.slice(1)))) return null;
      idx++;
    }
    return idx;
  }
  if (lowTok === 'time') {
    while (idx < toks.length) {
      const raw = toks[idx] ?? '';
      const opt = isPwsh ? raw : normalizeShellCmdToken(raw);
      if (SHELL_BODY_REDIR_RE.test(opt)) { idx += SHELL_BODY_BARE_REDIR_RE.test(opt) ? 2 : 1; continue; }
      if (opt === '--') return idx + 1;
      if (TIME_VALUE_FLAGS.has(opt) || isWrapperConsumingShortCluster('time', opt)) { idx += 2; continue; }
      if (TIME_BOOL_OR_ATTACHED_RE.test(opt)) { idx++; continue; }
      break;
    }
    return idx;
  }
  if (lowTok === 'exec') {
    while (idx < toks.length) {
      const raw = toks[idx] ?? '';
      const opt = isPwsh ? raw : normalizeShellCmdToken(raw);
      if (SHELL_BODY_REDIR_RE.test(opt)) { idx += SHELL_BODY_BARE_REDIR_RE.test(opt) ? 2 : 1; continue; }
      if (opt === '--') return idx + 1;
      if (EXEC_BOOL_CLUSTER_RE.test(opt) || EXEC_ARGV0_ATTACHED_RE.test(opt)) { idx++; continue; }
      if (EXEC_ARGV0_NEXT_RE.test(opt)) { idx += 2; continue; }
      break;
    }
    return idx;
  }
  while (idx < toks.length) {
    const raw = toks[idx] ?? '';
    const opt = isPwsh ? raw : normalizeShellCmdToken(raw);
    if (SHELL_BODY_REDIR_RE.test(opt)) { idx += SHELL_BODY_BARE_REDIR_RE.test(opt) ? 2 : 1; continue; }
    if (opt === '--') idx++;
    break;
  }
  return idx;
}

function skipSegmentLeadingPrefixes(toks: readonly string[], isPwsh: boolean): { idx: number; sawEval: boolean } | null {
  let idx = 0;
  let sawEval = false;
  while (idx < toks.length) {
    const raw = toks[idx] ?? '';
    const normTok = isPwsh ? raw : normalizeShellCmdToken(raw);
    const lowTok = normTok.toLowerCase();
    if (lowTok === 'command' || lowTok === 'builtin' || lowTok === 'eval' || lowTok === 'time' || lowTok === 'exec') {
      if (lowTok === 'eval') sawEval = true;
      const nextIdx = advanceCommandBuiltins(toks, idx, lowTok, isPwsh);
      if (nextIdx === null) return null;
      idx = nextIdx;
      continue;
    }
    if (SHELL_BODY_CONTROL_PREFIXES.has(lowTok) || SHELL_BODY_REDIR_RE.test(normTok) || ENV_ASSIGN_RE.test(normTok)) {
      idx++;
      if (SHELL_BODY_BARE_REDIR_RE.test(normTok)) idx++;
      continue;
    }
    break;
  }
  return { idx, sawEval };
}

const UNQUOTED_REDIR_PREFIX_RE = /^(?:[0-9]+|&)?(?:>>?|<>|<&|>&|<<<?)/;

export function stripUnquotedRedirTokens(tokens: readonly ShellSegmentToken[]): string[] {
  const cleaned: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok === undefined) continue;
    if (tok.hasUnquotedRedir && UNQUOTED_REDIR_PREFIX_RE.test(tok.text)) {
      if (SHELL_BODY_BARE_REDIR_RE.test(tok.text)) i++;
      continue;
    }
    cleaned.push(tok.text);
  }
  return cleaned;
}

/** [INTENT]: Strip leading prefixes/assigns and unwrap wrapper chains (incl. env -S) from pre-tokenized segment argv. */
export function unwrapShellSegmentTokens(
  rawTokens: readonly string[],
  isPwsh = false,
  includePm: boolean | 'exec-only' = true,
): { base: string; args: string[]; evalJoinedBody?: string } | null {
  let curToks: readonly string[] = expandAttachedWrapperTokens(rawTokens);
  let evalJoinedBody: string | undefined;
  for (let pass = 0; pass < 8; pass++) {
    const leadRes = skipSegmentLeadingPrefixes(curToks, isPwsh);
    if (leadRes === null) return null;
    if (leadRes.sawEval && evalJoinedBody === undefined) {
      evalJoinedBody = curToks.slice(leadRes.idx).join(' ');
    }
    const startIdx = leadRes.idx;
    const headTok = curToks[startIdx];
    if (headTok === undefined) return null;
    if (isPwsh && headTok === '.' && startIdx + 1 < curToks.length) {
      curToks = expandAttachedWrapperTokens(curToks.slice(startIdx + 1));
      continue;
    }
    const headBase = (isPwsh ? headTok : normalizeShellCmdToken(headTok)).replace(SEGMENT_DIR_PREFIX_RE, '').toLowerCase();
    const isWrapper = isWrapperOrPmCommand(headBase, includePm !== false);
    const unwrapped = isWrapper ? unwrapShellWrapperChain(headBase, curToks.slice(startIdx + 1), includePm) : null;
    const nextRawBase = unwrapped !== null ? unwrapped.cmdBasename : headBase;
    const nextBase = (isPwsh ? nextRawBase : normalizeShellCmdToken(nextRawBase)).replace(SEGMENT_DIR_PREFIX_RE, '').toLowerCase().replace(/\.(?:exe|cmd|bat)$/, '');
    if (SHELL_BODY_CONTROL_PREFIXES.has(nextBase) || nextBase === 'eval' || nextBase === 'time' || nextBase === 'exec') {
      curToks = expandAttachedWrapperTokens([nextBase, ...(unwrapped !== null ? unwrapped.args : curToks.slice(startIdx + 1))]);
      continue;
    }
    const args = unwrapped !== null ? [...unwrapped.args] : curToks.slice(startIdx + 1);
    return evalJoinedBody !== undefined ? { base: nextBase, args, evalJoinedBody } : { base: nextBase, args };
  }
  return null;
}

/** [INTENT]: Tokenize, strip unquoted redirections and leading prefixes/assigns, and unwrap wrapper chains (incl. env -S). */
export function unwrapShellSegmentCommand(seg: string, isPwsh = false, includePm: boolean | 'exec-only' = true): { base: string; args: string[] } | null {
  return unwrapShellSegmentTokens(stripUnquotedRedirTokens(tokenizeShellSegmentDetailed(seg, isPwsh)), isPwsh, includePm);
}

const RG_NON_PATH_VALUE_FLAGS = new Set([
  '-e', '--regexp', '-r', '--replace', '-g', '--glob', '--iglob',
  '--path-separator', '--context-separator', '--field-context-separator', '--field-match-separator',
]);

const RG_NON_PATH_ATTACHED_KEY_SET: ReadonlySet<string> = new Set([
  '--regexp', '--replace', '--glob', '--iglob',
  '--path-separator', '--context-separator', '--field-context-separator', '--field-match-separator',
]);

const WIN_MNT_PREFIX_RE = /^\/mnt\/[a-zA-Z](?:\/|$)/i;
const RG_ARGV_SPEC = getToolArgvSpec('rg');

function isAttachedLongRgNonPathFlag(arg: string): boolean {
  if (!arg.startsWith('--')) return false;
  const eqIdx = arg.indexOf('=');
  return eqIdx > 2 && RG_NON_PATH_ATTACHED_KEY_SET.has(arg.slice(0, eqIdx));
}

function collectRgNonPathIndices(args: readonly string[], patternIdx: number): { exempt: Set<number>; doubleDashIdx: number } {
  const exempt = new Set<number>();
  let doubleDashIdx = -1;
  if (patternIdx !== -1) exempt.add(patternIdx);
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === undefined) continue;
    if (arg === '--') { doubleDashIdx = i; break; }
    if (!arg.startsWith('-')) continue;
    const shortInfo = inspectCombinedShortFlag('rg', arg, RG_VALUE_FLAG_SET);
    const tail = shortInfo.tailChar;
    const isErgTail = tail === 'e' || tail === 'r' || tail === 'g';
    if ((RG_NON_PATH_VALUE_FLAGS.has(arg) || (shortInfo.takesSeparateValue && isErgTail)) && i + 1 < args.length) {
      exempt.add(i + 1);
      i++;
    } else if (shortInfo.takesSeparateValue && i + 1 < args.length) {
      i++;
    } else if ((shortInfo.hasAttachedValue && isErgTail) || isAttachedLongRgNonPathFlag(arg)) {
      exempt.add(i);
    }
  }
  return { exempt, doubleDashIdx };
}

const RG_ATTACHED_PATH_PREFIXES = ['--file=', '--ignore-file='] as const;

function splitAttachedRgPathFlag(arg: string): { prefix: string; val: string } | null {
  if (!arg.startsWith('-')) return null;
  for (const prefix of RG_ATTACHED_PATH_PREFIXES) {
    if (arg.startsWith(prefix)) return { prefix, val: arg.slice(prefix.length) };
  }
  if (!arg.startsWith('--') && arg.length > 2) {
    const shortInfo = inspectCombinedShortFlag('rg', arg, RG_VALUE_FLAG_SET);
    if (shortInfo.hasAttachedValue && shortInfo.tailChar === 'f') {
      return { prefix: shortInfo.shortPrefix, val: arg.slice(shortInfo.shortPrefix.length) };
    }
  }
  return null;
}

function preferNativeOrWslRipgrep(ctx: ExecutionContext, patternIdx: number): void {
  if (process.platform !== 'win32' || ctx.payload.target === 'wsl2') return;
  if (resolveNativeBinary('rg') === null) {
    ctx.payload.target = 'wsl2';
    emitInterceptBanner(`\n   💡 AGENT INTERCEPT: No native 'rg' binary on PATH. Switching execution target to WSL2... (Frictionless Recovery)`);
    return;
  }
  let hasPotentialPosixPath = false;
  for (let i = 0; i < ctx.args.length; i++) {
    if (i === patternIdx) continue;
    const arg = ctx.args[i];
    if (arg === undefined) continue;
    if (arg.startsWith('/')) {
      hasPotentialPosixPath = true;
      break;
    }
    if (!arg.startsWith('-') || !arg.includes('/')) continue;
    const attached = splitAttachedRgPathFlag(arg);
    if (attached !== null && attached.val.startsWith('/')) {
      hasPotentialPosixPath = true;
      break;
    }
  }
  if (!hasPotentialPosixPath) return;
  const { exempt, doubleDashIdx } = collectRgNonPathIndices(ctx.args, patternIdx);
  let nextArgs: string[] | undefined;
  for (let i = 0; i < ctx.args.length; i++) {
    if (exempt.has(i)) continue;
    const arg = ctx.args[i];
    if (arg === undefined) continue;
    const attached = (doubleDashIdx === -1 || i < doubleDashIdx) && arg.startsWith('-') ? splitAttachedRgPathFlag(arg) : null;
    const candidate = attached !== null ? attached.val : arg;
    if (candidate.startsWith('/') && !candidate.startsWith('//') && !WIN_MNT_PREFIX_RE.test(candidate)) {
      ctx.payload.target = 'wsl2';
      emitInterceptBanner(`\n   💡 AGENT INTERCEPT: 'rg' targets a Linux-only POSIX path. Switching execution target to WSL2... (Frictionless Recovery)`);
      return;
    }
    if (WIN_MNT_PREFIX_RE.test(candidate)) {
      nextArgs ??= ctx.args.slice();
      const winPath = convertToWindowsPath(candidate);
      nextArgs[i] = attached !== null ? `${attached.prefix}${winPath}` : winPath;
    }
  }
  if (nextArgs !== undefined) {
    ctx.args = nextArgs;
    if (ctx.payload.type === 'command') ctx.payload.args = ctx.args;
  }
}

function appendRipgrepDefaultTarget(
  ctx: ExecutionContext,
  hasStdin: boolean,
  hasHelpOrVersion: boolean,
  hasPatternFlag: boolean,
  hasFiles: boolean,
  updatedPositional: readonly string[],
): void {
  if (hasStdin || (hasHelpOrVersion && !hasFiles)) return;
  const patternOrFilesMode = hasPatternFlag || hasFiles;
  const needsDot = (patternOrFilesMode && updatedPositional.length === 0) || (!patternOrFilesMode && updatedPositional.length === 1);
  if (!needsDot) return;
  ctx.args.push('.');
  if (ctx.payload.type === 'command') ctx.payload.args = ctx.args;
  emitInterceptBanner(`\n   💡 AGENT INTERCEPT: 'rg' missing target directory argument. Auto-appending '.' as target directory... (Frictionless Recovery)`);
}

function convertRgArgToWsl(arg: string, isPreDd: boolean): string {
  const attached = isPreDd ? splitAttachedRgPathFlag(arg) : null;
  const candidate = attached !== null ? attached.val : arg;
  if (hasUnsafeWin32PathSyntax(candidate)) return arg;
  return attached !== null ? `${attached.prefix}${convertToWslPath(candidate)}` : convertToWslPath(candidate);
}

function finalizeRipgrepArgs(ctx: ExecutionContext, unbundledFlags: boolean, hasHelpOrVersion: boolean, patternIdx: number): void {
  if (ctx.payload.target === 'wsl2') {
    let hasWinPathCandidate = false;
    for (let i = 0; i < ctx.args.length; i++) {
      if (i === patternIdx) continue;
      const a = ctx.args[i];
      if (a !== undefined && (a.includes(':') || a.includes('\\'))) { hasWinPathCandidate = true; break; }
    }
    if (hasWinPathCandidate) {
      const { exempt, doubleDashIdx } = collectRgNonPathIndices(ctx.args, patternIdx);
      let out: string[] | null = null;
      for (let i = 0; i < ctx.args.length; i++) {
        const arg = ctx.args[i] ?? '';
        const converted = (!exempt.has(i) && (arg.includes(':') || arg.includes('\\'))) ? convertRgArgToWsl(arg, doubleDashIdx === -1 || i < doubleDashIdx) : arg;
        if (converted !== arg && out === null) out = ctx.args.slice(0, i);
        if (out !== null) out.push(converted);
      }
      if (out !== null) ctx.args = out;
    }
  }
  if (unbundledFlags && !hasHelpOrVersion && !ctx.args.includes('--no-messages')) ctx.args.unshift('--no-messages');
  if (ctx.payload.type === 'command') ctx.payload.args = ctx.args;
}

function resolveRgHostCwd(ctx: ExecutionContext): string | null {
  const raw = ctx.payload.cwd !== undefined && ctx.payload.cwd.length > 0 ? ctx.payload.cwd : ctx.cwd;
  if (raw === undefined || raw.length === 0) return process.cwd();
  if (process.platform === 'win32') {
    const isMnt = WIN_MNT_PREFIX_RE.test(raw);
    if ((raw.startsWith('/') && !isMnt) || raw.startsWith('~')) return null;
    if (isMnt) return path.resolve(convertToWindowsPath(raw));
  }
  return path.resolve(raw);
}

/**
 * [INTENT]: When `rg` receives multiple target paths and at least one concrete target exists on disk,
 * skip unhealed non-existent targets in a single O(N) forward filter pass so `rg` exits cleanly instead of code 2.
 */
function pruneNonExistentMultiTargets(
  ctx: ExecutionContext,
  hasHelpOrVersion: boolean,
  hasPatternFlag: boolean,
  hasFiles: boolean,
  positionalCount: number,
  getKindCache: () => Map<string, 'dir' | 'file' | 'none'>,
): boolean {
  if (ctx.payload.target === 'wsl2' || (hasHelpOrVersion && !hasFiles)) return false;
  const targetCount = (hasPatternFlag || hasFiles) ? positionalCount : Math.max(0, positionalCount - 1);
  if (targetCount < 2) return false;
  const hostCwd = resolveRgHostCwd(ctx);
  if (hostCwd === null) return false;
  const kindCache = getKindCache();
  const posIndices = getPositionalArgIndices('rg', ctx.args);
  const targetIndices = (hasPatternFlag || hasFiles) ? posIndices : posIndices.slice(1);
  if (targetIndices.length < 2) return false;
  let existingCount = 0;
  let missingSet: Set<number> | undefined;
  const missingNames: string[] = [];
  for (const idx of targetIndices) {
    const target = ctx.args[idx];
    if (target === undefined || target.length === 0) continue;
    if (target.includes('*') || target.includes('?') || target === '~' || target.startsWith('~/')) continue;
    if (hasFiles && hasUnambiguousRegexMeta(target)) continue;
    if (process.platform === 'win32' && target.startsWith('/') && !WIN_MNT_PREFIX_RE.test(target)) continue;
    if (statPathKindOnDisk(target, hostCwd, kindCache) !== 'none') existingCount += 1;
    else {
      (missingSet ??= new Set<number>()).add(idx);
      missingNames.push(target);
    }
  }
  if (existingCount === 0 || missingSet === undefined) return false;
  if (statPathKindOnDisk(hostCwd, undefined, kindCache) === 'none') return false;
  const kept: string[] = [];
  for (let i = 0; i < ctx.args.length; i++) {
    if (!missingSet.has(i)) {
      const arg = ctx.args[i];
      if (arg !== undefined) kept.push(arg);
    }
  }
  ctx.args = kept;
  if (ctx.payload.type === 'command') ctx.payload.args = ctx.args;
  console.error(`\n${ANSI_WARN}   💡 AGENT HINT: Search target(s) ${missingNames.map(n => `'${sanitizeBannerToken(n)}'`).join(', ')} do not exist on disk.${ANSI_RESET}`);
  console.error(`${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: Skipping non-existent 'rg' target(s) so search proceeds cleanly against ${existingCount} existing target(s)... (Frictionless Recovery)${ANSI_RESET}`);
  return true;
}

export function assertNoUnsafeRipgrepExecFlags(args: readonly string[]): void {
  if (RG_ARGV_SPEC === undefined || !args.some((a) => a.includes('--pre') || a.includes('--hostname-bin'))) return;
  for (const tok of scanArgv(args, RG_ARGV_SPEC)) {
    switch (tok.kind) {
      case 'double-dash':
        return;
      case 'flag':
        if (tok.canonicalKey === '--pre' || tok.canonicalKey === '--hostname-bin') {
          console.error(`\n${ANSI_WARN}   💡 AGENT HINT: 'rg ${tok.canonicalKey}' invokes an external preprocessor/command outside interceptors (to search for literal '${tok.canonicalKey}', pass '-e ${tok.canonicalKey}' or '-- ${tok.canonicalKey}').\n   🛠️ AUTONOMOUS HEALING: Blocking external execution flag (logged for CMS-03). Ref: [AGENT_README.md](${getAgentExecReadmeUrl()})${ANSI_RESET}`);
          process.exit(1);
        }
        break;
      case 'env-assign':
      case 'positional':
        break;
    }
  }
}

export function handleRipgrepInterception(ctx: ExecutionContext, hasStdin: boolean): void {
  const effectiveHasStdin = hasStdin || typeof ctx.payload.stdin === 'string';
  // [INVARIANT]: Re-check unsafe ripgrep exec flags at all 3 stages (pre-stat fail-fast, post-unbundle, and post-rewrite) so refactors never drop early or post-rewrite guards.
  assertNoUnsafeRipgrepExecFlags(ctx.args);
  let kindCache: Map<string, 'dir' | 'file' | 'none'> | undefined;
  const getKindCache = (): Map<string, 'dir' | 'file' | 'none'> => (kindCache ??= new Map<string, 'dir' | 'file' | 'none'>());
  const preArgs = ctx.args;
  const unbundledFlags = normalizeRipgrepInvocation(ctx, getKindCache);
  if (unbundledFlags || ctx.args !== preArgs) {
    assertNoUnsafeRipgrepExecFlags(ctx.args);
  }
  const postUnbundleArgs = ctx.args;
  const postUnbundleLen = ctx.args.length;
  const flags = readRipgrepSearchFlags(ctx);
  const shapeState: RipgrepPatternShapeState = { mutated: false };
  const hasHelpOrVersion = healRipgrepPatternShape(ctx, effectiveHasStdin, flags, getKindCache, shapeState);
  const postShapeFlags = shapeState.mutated ? (shapeState.flags ?? readRipgrepSearchFlags(ctx)) : flags;
  const modeShift = healRipgrepPatternModes(ctx, postShapeFlags.hasPatternFlag, postShapeFlags.hasFiles, hasHelpOrVersion, postShapeFlags.patternIdx);
  const routePatternIdx = modeShift > 0 && postShapeFlags.patternIdx !== -1 ? postShapeFlags.patternIdx + modeShift : postShapeFlags.patternIdx;
  preferNativeOrWslRipgrep(ctx, routePatternIdx);
  const pruned = pruneNonExistentMultiTargets(ctx, hasHelpOrVersion, postShapeFlags.hasPatternFlag, postShapeFlags.hasFiles, postShapeFlags.positionalArgs.length, getKindCache);
  const updatedFlags = pruned ? readRipgrepSearchFlags(ctx) : postShapeFlags;
  const finalPatternIdx = pruned ? updatedFlags.patternIdx : routePatternIdx;
  if (!pruned) {
    appendRipgrepDefaultTarget(ctx, effectiveHasStdin, hasHelpOrVersion, updatedFlags.hasPatternFlag, updatedFlags.hasFiles, updatedFlags.positionalArgs);
  }
  finalizeRipgrepArgs(ctx, unbundledFlags, hasHelpOrVersion, finalPatternIdx);
  if (shapeState.mutated || modeShift !== 0 || pruned || ctx.args !== postUnbundleArgs || ctx.args.length !== postUnbundleLen) {
    assertNoUnsafeRipgrepExecFlags(ctx.args);
  }
}
