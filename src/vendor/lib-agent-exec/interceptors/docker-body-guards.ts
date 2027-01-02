// @ts-nocheck
import {
  type ShellProgramIR,
  normalizePosixParamExpansions,
  parseShellProgram,
} from '../shell-ir/shell-parser.js';
import { stripPosixLineContinuations, stripPwshLineContinuations } from '../shell-ir/shell-heredoc.js';
import { AUTONOMOUS_HEALING_MSG } from '../utils.js';
import { ANSI_RESET, ANSI_WARN } from '../ansi.js';
import {
  COMPOSE_GLOBAL_VALUE_FLAGS,
  DOCKER_CMD_SET,
  DOCKER_COMPOSE_CMD_SET,
  EMPTY_DOCKER_FLAG_SET,
  DOCKER_LOGS_VALUE_FLAGS,
  isKubectlInteractiveInvocation,
  KUBECTL_LOGS_VALUE_FLAGS,
  extractKubectlContainerTarget,
  extractKubectlSubcommand,
  guardShellBodyDockerSubcmds,
  hasContainerLogsFollowFlag,
  hasDockerStatsNoStreamFlag,
  inspectLeadingDockerHelpAndFirstSub,
  walkSubcommands,
} from './docker-lifecycle-guards.js';
import { extractDockerRunExecCommand, guardContainerCommandTarget } from './docker-tty-repl-guard.js';
import { hasKubectlHelpFlag } from './kubectl-interceptor.js';
import { stripPwshNonDelimBacktickEscapes } from './repl-runtime-parsers.js';
import { BODY_PM_WRAPPERS, findUnwrappedBodyCmdIndex, normalizeShellCmdToken, unwrapBodyPmWrapperTokens } from './repl-tui-constants.js';
import { hasSplitIdentifierToken, hasSubstAbutOrLineCont } from './system-eval-aliases.js';
import { exitBlockedInterceptor } from './utils.js';

const WIN_EXEC_EXT_RE = /\.(?:exe|cmd|bat)$/;
const BODY_CONTAINER_FAST_RE = /\b(?:docker|docker-compose|podman|podman-compose|kubectl)\b/i;
const BODY_CONTAINER_OBFUSCATED_RE_G = /['"\\]+|\$(?:[@*!1-9]|[A-Za-z_][A-Za-z0-9_]*)?/g;
const BODY_CONTAINER_PWSH_OBFUSCATED_RE_G = /['"`\\]+|\$(?:[@*!1-9]|[A-Za-z_][A-Za-z0-9_]*)?/g;

function normalizeContainerCmdBase(tok: string): string {
  const norm = normalizeShellCmdToken(tok);
  const lastSep = Math.max(norm.lastIndexOf('/'), norm.lastIndexOf('\\'));
  const slashed = (lastSep !== -1 ? norm.slice(lastSep + 1) : norm).toLowerCase();
  return slashed.endsWith('.exe') || slashed.endsWith('.cmd') || slashed.endsWith('.bat') ? slashed.replace(WIN_EXEC_EXT_RE, '') : slashed;
}

function hasContainerLiteralOrSplitCandidate(text: string, isPwsh: boolean): boolean {
  if (BODY_CONTAINER_FAST_RE.test(text) || (!isPwsh && (text.includes("$'") || text.includes('$"')))) return true;
  if (!(text.includes("'") || text.includes('"') || text.includes('\\') || text.includes('$') || (isPwsh && text.includes('`')))) return false;
  return hasSplitIdentifierToken(text, isPwsh, false)
    && BODY_CONTAINER_FAST_RE.test(text.replace(isPwsh ? BODY_CONTAINER_PWSH_OBFUSCATED_RE_G : BODY_CONTAINER_OBFUSCATED_RE_G, ''));
}

function shouldParseContainerBody(text: string, isPwsh: boolean): boolean {
  if (hasContainerLiteralOrSplitCandidate(text, isPwsh)) return true;
  if (!hasSubstAbutOrLineCont(text, isPwsh)) return false;
  const quickNorm = isPwsh
    ? stripPwshNonDelimBacktickEscapes(stripPwshLineContinuations(text))
    : normalizePosixParamExpansions(stripPosixLineContinuations(text));
  return hasContainerLiteralOrSplitCandidate(quickNorm, isPwsh);
}

function guardSingleContainerSegment(tokens: readonly string[], hasStdin: boolean, onContainerInnerBody?: (base: string, args: readonly string[]) => void): void {
  const cmdIdx = findUnwrappedBodyCmdIndex(tokens);
  if (cmdIdx >= tokens.length) return;
  let effectiveTokens: readonly string[] = cmdIdx === 0 ? tokens : tokens.slice(cmdIdx);
  let base = normalizeContainerCmdBase(effectiveTokens[0] ?? '');
  if (BODY_PM_WRAPPERS.has(base)) {
    const pm = unwrapBodyPmWrapperTokens(effectiveTokens);
    if (pm === null) return;
    const postTokens = [pm.base, ...pm.args];
    const postIdx = findUnwrappedBodyCmdIndex(postTokens);
    effectiveTokens = postIdx === 0 ? postTokens : postTokens.slice(postIdx);
    if (effectiveTokens.length === 0) return;
    base = normalizeContainerCmdBase(effectiveTokens[0] ?? '');
  }
  const isKubectl = base === 'kubectl';
  const isDockerCmd = !isKubectl && DOCKER_CMD_SET.has(base);
  const isComposeCmd = !isKubectl && !isDockerCmd && DOCKER_COMPOSE_CMD_SET.has(base);
  if (!isKubectl && !isDockerCmd && !isComposeCmd) return;
  const segArgs = effectiveTokens.slice(1);
  if (isKubectl) {
    const sub = extractKubectlSubcommand(segArgs);
    if (sub === undefined) return;
    if (hasKubectlHelpFlag(segArgs, sub)) return;
    if (isKubectlInteractiveInvocation(sub.subCmd, segArgs, sub.idx + 1) || (sub.subCmd === 'logs' && hasContainerLogsFollowFlag(segArgs, KUBECTL_LOGS_VALUE_FLAGS, sub.idx + 1))) {
      console.error(`\n${ANSI_WARN}   💡 AGENT HINT: 'kubectl ${sub.subCmd}' is interactive or streams indefinitely. Blocking execution.${ANSI_RESET}\n${AUTONOMOUS_HEALING_MSG}`);
      exitBlockedInterceptor(1);
    }
    if (sub.subCmd === 'exec' || sub.subCmd === 'run') {
      const tgt = extractKubectlContainerTarget(segArgs, sub);
      if (tgt !== null) guardContainerCommandTarget(tgt.containerCmd, tgt.containerCmdArgs, hasStdin, `kubectl ${sub.subCmd}`);
      onContainerInnerBody?.('kubectl', segArgs);
    }
    return;
  }
  const { isHelp, firstSub, firstIdx } = inspectLeadingDockerHelpAndFirstSub(segArgs, isComposeCmd);
  if (isHelp || firstSub === undefined) return;
  const isComposePlugin = !isComposeCmd && firstSub === 'compose';
  const composeSub = isComposePlugin ? walkSubcommands(segArgs, firstIdx + 1, COMPOSE_GLOBAL_VALUE_FLAGS) : (isComposeCmd ? { sub: firstSub, idx: firstIdx } : { sub: undefined, idx: -1 });
  const containerSub = firstSub === 'container' || firstSub === 'system' ? walkSubcommands(segArgs, firstIdx + 1, EMPTY_DOCKER_FLAG_SET) : undefined;
  const effSub = isComposePlugin || isComposeCmd ? composeSub.sub : (containerSub?.sub ?? firstSub);
  const logsSubIdx = isComposePlugin || isComposeCmd ? composeSub.idx : (containerSub?.idx ?? firstIdx);
  if (effSub === 'attach' || effSub === 'events' || effSub === 'wait' || ((isComposeCmd || isComposePlugin) && effSub === 'watch') || (effSub === 'stats' && !hasDockerStatsNoStreamFlag(segArgs, logsSubIdx + 1)) || (effSub === 'logs' && hasContainerLogsFollowFlag(segArgs, DOCKER_LOGS_VALUE_FLAGS, logsSubIdx + 1))) {
    console.error(`\n${ANSI_WARN}   💡 AGENT HINT: '${base} ${effSub}' blocks or streams indefinitely. Blocking execution.${ANSI_RESET}\n${AUTONOMOUS_HEALING_MSG}`);
    exitBlockedInterceptor(1);
  }
  guardShellBodyDockerSubcmds(base, segArgs, firstSub, firstIdx, isComposeCmd, isComposePlugin, composeSub, effSub, hasStdin, containerSub?.idx);
  if (effSub === 'run' || effSub === 'exec') {
    const parsed = extractDockerRunExecCommand(segArgs, logsSubIdx >= 0 ? logsSubIdx : undefined);
    if (parsed !== null) guardContainerCommandTarget(parsed.containerCmd, parsed.containerCmdArgs, hasStdin, `${base} ...`);
    onContainerInnerBody?.(base, segArgs);
  }
}

// [INTENT]: Scan inline shell/eval bodies for interactive or indefinite docker/compose/podman/kubectl invocations (including nested substitutions; skips heredoc sources and caps recursion at irDepth >= 4).
export function guardContainerCommandsInShellBody(
  rawBody: string,
  hasStdin: boolean,
  onContainerInnerBody?: (base: string, args: readonly string[]) => void,
  isPwsh = false,
  irOrProvider?: ShellProgramIR | (() => ShellProgramIR),
): void {
  if (!shouldParseContainerBody(rawBody, isPwsh)) return;
  const ir = typeof irOrProvider === 'function' ? irOrProvider() : (irOrProvider ?? parseShellProgram(rawBody, isPwsh ? 'pwsh' : 'posix'));
  const hasDollarQ = !isPwsh && (rawBody.includes("$'") || rawBody.includes('$"'));
  if (!hasDollarQ && !hasContainerLiteralOrSplitCandidate(ir.normalizedBody, isPwsh)) return;
  const visitIr = (curIr: ShellProgramIR, irDepth: number): void => {
    const curPwsh = curIr.dialect === 'pwsh';
    for (const seg of curIr.segments) {
      if (seg.argv.length > 0 && (hasContainerLiteralOrSplitCandidate(seg.rawText, curPwsh) || seg.argv.some(a => BODY_CONTAINER_FAST_RE.test(a)))) {
        guardSingleContainerSegment(seg.argv, hasStdin || seg.hasUpstreamPipeStdin || seg.hasStdinRedirection, onContainerInnerBody);
      }
    }
    if (irDepth >= 4) return;
    for (const nested of curIr.nestedSources) {
      if (nested.kind !== 'heredoc' && shouldParseContainerBody(nested.code, nested.dialect === 'pwsh')) {
        visitIr(parseShellProgram(nested.code, nested.dialect), irDepth + 1);
      }
    }
  };
  visitIr(ir, 0);
}
