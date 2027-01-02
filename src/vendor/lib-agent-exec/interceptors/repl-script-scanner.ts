// @ts-nocheck
import { POSIX_SHELL_BASE_SET as POSIX_CMD_SHELL_SET } from '../argv/tool-specs.js';
import type { ShellProgramIR } from '../shell-ir/shell-parser.js';
import { DOCKER_VALUE_FLAG_SET, absorbsNextDockerShortValue } from './docker-tty-repl-guard.js';
import { guardContainerCommandsInShellBody } from './docker-interceptor.js';
import { guardFindCommandsInShellBody } from './find-interceptor.js';
import {
  DOCKER_CONTAINER_CMDS, POSIX_SHELL_EXT_RE,
  extractDockerContainerBody, extractRawScriptBody, extractRawScriptBodyWithMeta,
} from './repl-body-extractors.js';
import { findInteractiveOrInspectInBody, findTriggeredShellBodyRule } from './repl-command-evaluators.js';
import { type BodyInvocation, createBodyInvocationMemo, createBodyIrMemo } from './repl-shell-wrapper-peeler.js';
import { BODY_FAST_BIT_DB_SSH, BODY_FAST_BIT_PM_WATCH, BODY_FAST_BIT_SSH, BODY_FAST_BIT_WATCH_SHELL, summarizeBodyFastFlags } from './repl-tui-rules.js';
import {
  REPL_BASE_SET, SHELL_BODY_BLOCK_RULES,
  extractSshBodiesFromShellBody, findBlockedTuiAndReplInBody, findBlockedTuiOrReplInBody,
  findInteractiveDbOrSshInBody, findPmWrappedWatchInBody, findUnwrappedBodyCmdIndex,
} from './repl-tui-constants.js';
import { collectUnquotedHerestringBodies, normalizePosixParamExpansions, stripPwshBacktickEscapes } from './repl-runtime-parsers.js';
import { type CodeSpan, type HeredocSpan, type SpanScanCtx, collectShellHeredocBodies, collectUnquotedHeredocSubsts, resetSpanSegmentState, resolveShellBodySpans, stripPosixLineContinuations, stripPwshLineContinuations, unwindSubstStackAtEof } from './repl-quote-decoder.js';
import { flushPendingNested, isSshConsumingShortArg, unwrapSegmentPrefixes } from './repl-shell-quote-utils.js';
import { normalizePmEvalTail, stepQuoteSpan } from './repl-script-span-step.js';
import { guardShellBodySearchExecFlags } from './system-eval-aliases.js';
import { getCachedPayloadShellIr, isEvalSearchExecChecked, isKnownNonShellPayload, isNonShellCodeBody, readCachedScriptFile, resolvePayloadInterpAndExt } from './system-shell-routing.js';
import { hasCmdAttachedSwitchCandidate } from './repl-tail-deactivation.js';
import { KUBECTL_SHORT_VAL_CHARS } from './repl-tail-compaction.js';
import type { ExecutionContext } from './types.js';
import { exitBlockedInterceptor, getAgentExecReadmeUrl } from './utils.js';
import { ANSI_RESET, ANSI_WARN, logWarn } from '../ansi.js';

export { extractRawScriptBody };

const EMPTY_NUM_SET: ReadonlySet<number> = new Set();

function inspectShellQuoteSpans(body: string, sanitizedOnly = false, precomputedSpans?: readonly CodeSpan[], isPwsh = false): { sanitized: string; dbSanitized: string; nestedBodies: string[]; pwshNested: ReadonlySet<number>; spans: readonly CodeSpan[] } {
  const heredocsRef: { value: readonly HeredocSpan[] | undefined } = { value: undefined };
  const spans = resolveShellBodySpans(body, isPwsh, precomputedSpans, heredocsRef);
  if (spans.length === 0) return { sanitized: body, dbSanitized: sanitizedOnly ? '' : body, nestedBodies: [], pwshNested: EMPTY_NUM_SET, spans };
  const ctx: SpanScanCtx = {
    body, sanitizedOnly, isPwsh, hasHerestring: !isPwsh && body.includes('<<<'), sanitizedParts: [], dbParts: null,
    segTokens: [], segEndsWithWs: true, segActive: true, segCmdIdx: -1,
    segHeadBase: '', segIsEval: false, segIsPmCall: false, segIsEnvSplit: false, segHasHerestring: false, segLastHereIdx: -1, segStart: 0,
    herestrWordEnd: -1, herestrGluedActive: false, gluedNestedOpen: false, gluedNestedIdx: -1, last: 0, evalParts: null, preHereCache: null, nestedBodies: [], pwshNested: null, substStack: [],
  };
  for (const span of spans) stepQuoteSpan(ctx, span);
  const rawRest = body.slice(ctx.last);
  const flushRest = !sanitizedOnly && ctx.substStack.length > 0
    ? unwindSubstStackAtEof(ctx, rawRest, () => resetSpanSegmentState(ctx), tail => {
      ctx.evalParts = flushPendingNested(ctx.evalParts, ctx.gluedNestedOpen, normalizePmEvalTail(ctx, tail), ctx.nestedBodies, false, ctx.gluedNestedIdx).evalParts;
    })
    : rawRest;
  if (!sanitizedOnly) {
    flushPendingNested(ctx.evalParts, ctx.gluedNestedOpen, normalizePmEvalTail(ctx, flushRest), ctx.nestedBodies, false, ctx.gluedNestedIdx);
    if (!isPwsh && body.includes('<<')) {
      ctx.nestedBodies.push(...collectUnquotedHeredocSubsts(body, heredocsRef.value));
      ctx.nestedBodies.push(...collectShellHeredocBodies(body, heredocsRef.value));
    }
  }
  ctx.sanitizedParts.push(rawRest); ctx.dbParts?.push(rawRest);
  const sanitized = ctx.sanitizedParts.join('');
  return { sanitized, dbSanitized: sanitizedOnly ? '' : (ctx.dbParts === null ? sanitized : ctx.dbParts.join('')), nestedBodies: ctx.nestedBodies, pwshNested: ctx.pwshNested ?? EMPTY_NUM_SET, spans };
}

export function stripCommentAndQuoteSpansForShellScan(body: string, isPwsh = false): string { return inspectShellQuoteSpans(isPwsh ? stripPwshLineContinuations(body) : stripPosixLineContinuations(body), true, undefined, isPwsh).sanitized; }

function findBlockedReplName(body: string, skipBareRepl = false, skipBareScan = false, isPwsh = false, resolveInvocations?: (text: string, pwsh: boolean) => readonly BodyInvocation[]): string | null {
  return findInteractiveOrInspectInBody(body, REPL_BASE_SET, isPwsh, resolveInvocations) ?? ((skipBareRepl || skipBareScan) ? null : findBlockedTuiOrReplInBody(body, 'repl', isPwsh));
}

// [SIDE-EFFECT]: Routes fatal exit through scoped `onSilentExit` (`CliExitError`) when active, else `process.exit(1)`.
function blockScriptPattern(hint: string, detail?: string): never { console.error(`\n${ANSI_WARN}   💡 AGENT HINT: ${hint}\n   🛠️ AUTONOMOUS HEALING: Execution blocked. Fix parameters or invoke the appropriate native tool (logged for diagnostics). Ref: [AGENT_README.md](${getAgentExecReadmeUrl()})${ANSI_RESET}`); if (detail !== undefined) logWarn(`   ${detail}`); logWarn(`   Please use standard terminal commands instead.`); exitBlockedInterceptor(1); }

const WIN_EXE_BSLASH_FAST_RE = /\.(?:exe|cmd|bat)\b/i;
const POSIX_PARAM_PLUS_RE = /\$\{[^{}]*\+/;
const FALSY_BOOL_EQ_RE = /=(?:false|0|no|off)$/i;
const DOCKER_SHORT_VAL_CHARS: ReadonlySet<string> = new Set(
  [...DOCKER_VALUE_FLAG_SET].filter((f) => f.length === 2 && f.startsWith('-')).map((f) => f.charAt(1)),
);

function sshForwardsStdin(args: readonly string[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === undefined || a === '--' || !a.startsWith('-')) break;
    if (a.startsWith('--') || a.length < 2) continue;
    for (let k = 1; k < a.length; k++) {
      const ch = a[k] ?? '';
      if (ch === 'n' || ch === 'f') return false;
      if (isSshConsumingShortArg(`-${ch}`, false)) {
        if (k === a.length - 1) i++;
        break;
      }
    }
  }
  return true;
}

function scanContainerShortCluster(arg: string, isKubectl: boolean): { detach: boolean; stdin: boolean; consumesNext: boolean } {
  let stdin = false;
  for (let k = 1; k < arg.length; k++) {
    const ch = arg[k] ?? '';
    if (ch === '=') return { detach: false, stdin, consumesNext: false };
    if (!isKubectl && ch === 'd') return { detach: true, stdin, consumesNext: false };
    if (ch === 'i') stdin = true;
    const isValFlag = isKubectl ? KUBECTL_SHORT_VAL_CHARS.has(ch) : DOCKER_SHORT_VAL_CHARS.has(ch);
    if (isValFlag) return { detach: false, stdin, consumesNext: k === arg.length - 1 };
  }
  return { detach: false, stdin, consumesNext: false };
}

// [INVARIANT]: Container `exec`/`run` only forwards external stdin when `-i`/`--interactive` (or `--stdin` for kubectl) is active without `-d`/`--detach`; `ssh -n`/`-f` suppresses stdin.
function outerCommandForwardsStdin(ctx: ExecutionContext): boolean {
  const baseNoExt = ctx.cmdBasename.toLowerCase().replace(POSIX_SHELL_EXT_RE, '');
  const { args } = ctx;
  if (baseNoExt === 'ssh') return sshForwardsStdin(args);
  if (!DOCKER_CONTAINER_CMDS.has(baseNoExt)) return true;
  const isKubectl = baseNoExt === 'kubectl';
  const startIdx = args.findIndex(a => a === 'exec' || a === 'run');
  if (startIdx === -1) return false;
  let hasStdinFlag = false;
  for (let i = startIdx + 1; i < args.length; i++) {
    const a = args[i];
    if (a === undefined || a === '--') break;
    if (!a.startsWith('-')) {
      if (isKubectl) continue;
      break;
    }
    if (a === '-i' || a === '--interactive' || (isKubectl && a === '--stdin')) { hasStdinFlag = true; continue; }
    if (a.startsWith('--interactive=') || a.startsWith('-i=') || (isKubectl && a.startsWith('--stdin='))) {
      if (!FALSY_BOOL_EQ_RE.test(a)) hasStdinFlag = true;
      continue;
    }
    if (!isKubectl && (a === '-d' || a === '--detach')) return false;
    if (!isKubectl && (a.startsWith('--detach=') || a.startsWith('-d='))) {
      if (!FALSY_BOOL_EQ_RE.test(a)) return false;
      continue;
    }
    if (!a.startsWith('--') && a.length > 2) {
      const cluster = scanContainerShortCluster(a, isKubectl);
      if (cluster.detach) return false;
      if (cluster.stdin) hasStdinFlag = true;
      if (cluster.consumesNext) i++;
      continue;
    }
    if (!a.includes('=') && (DOCKER_VALUE_FLAG_SET.has(a) || absorbsNextDockerShortValue(a) || (isKubectl && (a === '-n' || a === '--namespace' || a === '-c' || a === '--container')))) i++;
  }
  return hasStdinFlag;
}

// [BOUNDARY]: Enforces depth < 3 recursion cap, scans dual sanitized/dbSanitized streams, and gates nonWslOnly rules via isWslTarget.
function scanShellBody(ctx: ExecutionContext, rawBody: string, label: string, depth = 0, isPwsh = false): void {
  const effectiveBody = isPwsh ? stripPwshLineContinuations(rawBody) : stripPosixLineContinuations(rawBody);
  const { sanitized: rawSan, dbSanitized: rawDbSan, nestedBodies, pwshNested } = inspectShellQuoteSpans(effectiveBody, false, undefined, isPwsh);
  const sanitized = isPwsh ? stripPwshBacktickEscapes(rawSan, true) : normalizePosixParamExpansions(rawSan);
  const dbSanitized = rawDbSan === rawSan ? sanitized : (sanitized === rawSan ? rawDbSan : (isPwsh ? stripPwshBacktickEscapes(rawDbSan, true) : normalizePosixParamExpansions(rawDbSan)));
  const body = unwrapSegmentPrefixes(sanitized, findUnwrappedBodyCmdIndex, isPwsh);
  let unwrappedDbCache: string | undefined;
  const getUnwrappedDb = (): string => (unwrappedDbCache ??= dbSanitized === sanitized ? body : unwrapSegmentPrefixes(dbSanitized, findUnwrappedBodyCmdIndex, isPwsh));
  let replUnwrappedDbCache: string | undefined;
  const getReplUnwrappedDb = (): string => (replUnwrappedDbCache ??= dbSanitized.includes('<') ? unwrapSegmentPrefixes(dbSanitized, findUnwrappedBodyCmdIndex, isPwsh, true) : getUnwrappedDb());
  const failDepth = (): never => blockScriptPattern('Nested shell/eval depth exceeded maximum inspection limit.', 'Simplify nested shell or eval invocations before running.');
  const resolveBodyIr = createBodyIrMemo();
  const resolveBodyInv = createBodyInvocationMemo(resolveBodyIr, failDepth);
  const blockInteractive = (app: string): never => blockScriptPattern(`You passed '${app}' inside ${label}.`, `Because 'agent-exec.ts' is non-interactive, running TUI/REPL applications will hang indefinitely.`);
  const hasBslash = dbSanitized.includes('\\');
  const hasBackslashWinExe = !isPwsh && hasBslash && WIN_EXE_BSLASH_FAST_RE.test(dbSanitized);
  const { bodyBits, dbBits, checkTui, checkRepl, watchBits } = summarizeBodyFastFlags(body, sanitized, dbSanitized, getUnwrappedDb, isPwsh, hasBslash, hasBackslashWinExe, hasCmdAttachedSwitchCandidate(body));
  const hasSingleCmdStdin = depth === 0 && ctx.payload.type === 'command' && typeof ctx.payload.stdin === 'string' && ctx.payload.stdin.length > 0 && !/[;\n&|]/.test(body) && outerCommandForwardsStdin(ctx);
  const hasRedirDiff = checkTui && checkRepl && dbSanitized.includes('<') && getReplUnwrappedDb() !== getUnwrappedDb();
  const canFuseBare = checkTui && checkRepl && !hasSingleCmdStdin && !hasRedirDiff;
  let fusedReplCmd: string | null = null;
  if (canFuseBare) {
    const fused = findBlockedTuiAndReplInBody(getUnwrappedDb(), true, true, 0, isPwsh);
    if (fused.tuiCmd !== null) blockInteractive(fused.tuiCmd);
    fusedReplCmd = fused.replCmd;
  } else if (checkTui) { const tuiCmd = findBlockedTuiOrReplInBody(getUnwrappedDb(), 'tui', isPwsh); if (tuiCmd !== null) blockInteractive(tuiCmd); }
  const replCmd = checkRepl ? (findBlockedReplName(getReplUnwrappedDb(), hasSingleCmdStdin, canFuseBare, isPwsh, resolveBodyInv) ?? fusedReplCmd) : null; if (replCmd !== null) blockInteractive(replCmd);
  const dbOrSshCmd = ((dbBits & BODY_FAST_BIT_DB_SSH) !== 0 || hasBslash)
    ? (findInteractiveDbOrSshInBody(dbSanitized, () => resolveBodyIr(dbSanitized, isPwsh, false), failDepth, hasSingleCmdStdin)
      ?? (hasBslash && getUnwrappedDb() !== dbSanitized ? findInteractiveDbOrSshInBody(getUnwrappedDb(), () => resolveBodyIr(getUnwrappedDb(), isPwsh, false), failDepth, hasSingleCmdStdin) : null))
    : null;
  if (dbOrSshCmd !== null) blockInteractive(dbOrSshCmd);
  const pmWatch = ((dbBits & BODY_FAST_BIT_PM_WATCH) !== 0 || (!isPwsh && hasBslash)) ? findPmWrappedWatchInBody(getUnwrappedDb()) : null;
  if (pmWatch !== null) blockScriptPattern(`You passed '${pmWatch}' inside ${label}.`, 'Continuous watch commands will hang indefinitely.');
  const isPosixShellCmd = ctx.payload.type === 'command'
    && POSIX_CMD_SHELL_SET.has(ctx.cmdBasename.toLowerCase().replace(POSIX_SHELL_EXT_RE, ''));
  const isWslTarget = ctx.payload.target === 'wsl2' || isPosixShellCmd;
  if ((watchBits & BODY_FAST_BIT_WATCH_SHELL) !== 0) {
    const watchBody = dbSanitized !== sanitized || hasBslash ? getUnwrappedDb() : body;
    const hitRule = findTriggeredShellBodyRule(watchBody, SHELL_BODY_BLOCK_RULES, isWslTarget, isPwsh, resolveBodyInv)
      ?? (watchBody !== dbSanitized && (hasBslash || dbSanitized.includes('<'))
        ? findTriggeredShellBodyRule(dbSanitized, SHELL_BODY_BLOCK_RULES, isWslTarget, isPwsh, resolveBodyInv) : null);
    if (hitRule !== null) blockScriptPattern(hitRule.hint.replace('{label}', label), hitRule.detail);
  }
  const getSharedBodyIr = (): ShellProgramIR => (depth === 0 ? getCachedPayloadShellIr(ctx.payload, effectiveBody, isPwsh, true, true) : resolveBodyIr(effectiveBody, isPwsh, true));
  if (depth < 3) {
    for (let i = 0; i < nestedBodies.length; i++) scanShellBody(ctx, nestedBodies[i] ?? '', label, depth + 1, pwshNested.has(i));
    if ((bodyBits & BODY_FAST_BIT_SSH) !== 0) {
      for (const sub of extractSshBodiesFromShellBody(body, () => resolveBodyIr(body, isPwsh, false), isPwsh, failDepth)) scanShellBody(ctx, sub, label, depth + 1);
    }
    if (!isPwsh && dbSanitized.includes('<<<')) {
      for (const sub of collectUnquotedHerestringBodies(dbSanitized, () => resolveBodyIr(dbSanitized, false, true))) scanShellBody(ctx, sub, label, depth + 1);
    }
    if (!isPwsh && POSIX_PARAM_PLUS_RE.test(effectiveBody)) {
      const collapsedPlus = normalizePosixParamExpansions(effectiveBody, 0, true);
      if (collapsedPlus !== sanitized && collapsedPlus !== rawBody && collapsedPlus !== effectiveBody && collapsedPlus !== normalizePosixParamExpansions(effectiveBody, 0, false)) {
        scanShellBody(ctx, collapsedPlus, label, depth + 1, false);
      }
    }
  } else if (
    nestedBodies.length > 0
    || ((bodyBits & BODY_FAST_BIT_SSH) !== 0 && extractSshBodiesFromShellBody(body, () => resolveBodyIr(body, isPwsh, false), isPwsh, failDepth).length > 0)
    || (!isPwsh && dbSanitized.includes('<<<') && collectUnquotedHerestringBodies(dbSanitized, () => resolveBodyIr(dbSanitized, false, true)).length > 0)
  ) {
    blockScriptPattern('Nested shell/eval depth exceeded maximum inspection limit (3).', 'Simplify nested shell or eval invocations before running.');
  }
  guardFindCommandsInShellBody(effectiveBody, ctx, depth + 1, isPwsh, getSharedBodyIr, true);
  const skipSearchExec = depth === 0 && ctx.payload.type === 'eval' && rawBody === ctx.payload.code && isEvalSearchExecChecked(ctx.payload, effectiveBody, isPwsh, rawBody);
  if (!skipSearchExec) guardShellBodySearchExecFlags(effectiveBody, isPwsh, depth, getSharedBodyIr, true);
  guardContainerCommandsInShellBody(effectiveBody, hasSingleCmdStdin, (b, segArgs) => {
    const inner = extractDockerContainerBody(segArgs, b === 'kubectl');
    if (inner === null) return;
    if (depth < 3) scanShellBody(ctx, inner.body, label, depth + 1, inner.isPwsh);
    else blockScriptPattern('Nested shell/eval depth exceeded maximum inspection limit (3).', 'Simplify nested container shell or eval invocations before running.');
  }, isPwsh, getSharedBodyIr);
}
// [BOUNDARY]: Module-level re-entrancy cap (max depth 3) shared across nested scanExtractedScriptBody calls.
let activeScriptScanDepth = 0;

export function scanExtractedScriptBody(ctx: ExecutionContext): void {
  const startDepth = activeScriptScanDepth;
  if (startDepth >= 3) return;
  activeScriptScanDepth++;
  try {
    const p = ctx.payload;
    const hasScriptOverride = p.type === 'script' && Boolean(p.templateOverride);
    const meta = (p.type === 'eval' || (p.type === 'script' && !hasScriptOverride)) ? resolvePayloadInterpAndExt(p) : undefined;
    if (meta !== undefined && isKnownNonShellPayload(p, ctx.evalInterpreterDefaulted, meta)) return;
    const { body: extractedBody, isDockerPwsh } = extractRawScriptBodyWithMeta(ctx);
    let rawBody = extractedBody, fallbackMeta = meta;
    if (rawBody === null && hasScriptOverride && p.type === 'script') {
      fallbackMeta = resolvePayloadInterpAndExt(p);
      if (!isKnownNonShellPayload(p, ctx.evalInterpreterDefaulted, fallbackMeta)) rawBody = readCachedScriptFile(p, ctx.cwd);
    }
    if (rawBody === null || (fallbackMeta !== undefined && isNonShellCodeBody(p, rawBody, undefined, fallbackMeta))) return;
    const baseCmd = p.type === 'command' ? ctx.cmdBasename.toLowerCase().replace(POSIX_SHELL_EXT_RE, '') : '';
    const isPwsh = isDockerPwsh || (fallbackMeta !== undefined && (fallbackMeta.baseInterp === 'pwsh' || fallbackMeta.baseInterp === 'powershell' || fallbackMeta.scriptExt === '.ps1')) || baseCmd === 'pwsh' || baseCmd === 'powershell';
    scanShellBody(ctx, rawBody, p.type === 'eval' ? 'an eval payload' : 'an inline script', startDepth, isPwsh);
  } finally { activeScriptScanDepth--; }
}
