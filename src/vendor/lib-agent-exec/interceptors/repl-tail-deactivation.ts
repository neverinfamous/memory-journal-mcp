// @ts-nocheck
import { PM_DELEGATE_SUBCOMMANDS, PM_WRAPPER_BASES, POSIX_SHELL_BASE_SET as DEACTIVATE_POSIX_SHELLS, SYSTEM_WRAPPER_CHAIN_SET, isPmCommonValueFlag } from '../argv/tool-specs.js';
import { DOCKER_GLOBAL_VALUE_FLAGS as BASE_DOCKER_GLOBAL_FLAGS, consumesNextDockerGlobalFlag } from './docker-lifecycle-guards.js';
import { absorbsNextDockerShortValue } from './docker-tty-repl-guard.js';
import { parseCmdExeSwitchArg } from '../path-convert.js';
import { collectSshPositionals } from './repl-db-ssh-parsers.js';
import { findPwshCommandIndex } from './repl-runtime-parsers.js';
import {
  KUBECTL_EXEC_RUN_VAL_FLAGS,
  KUBECTL_GLOBAL_VAL_FLAGS,
  KUBECTL_SHORT_VAL_CHARS,
  classifyDeactivatePmShortArg,
  compactConsumedSegPrefix,
  getDeactivateDockerGlobalFlags,
  getDockerValueFlagSet,
  shouldCoalesceArgGlue,
  stripTailCmdBase,
} from './repl-tail-compaction.js';
import { findPosixShellCAndBody } from './system-command-context.js';

export { compactConsumedSegPrefix, shouldCoalesceArgGlue };

const DEACTIVATE_PM_SUBS: ReadonlySet<string> = PM_DELEGATE_SUBCOMMANDS;
const DEACTIVATE_PM_BASES: ReadonlySet<string> = PM_WRAPPER_BASES;
const DEACTIVATE_NESTABLE_BASES: ReadonlySet<string> = new Set([
  ...[...SYSTEM_WRAPPER_CHAIN_SET].map((w) => w.replace(/\.exe$/i, '')),
  ...PM_WRAPPER_BASES,
  'bash', 'sh', 'zsh', 'ash', 'dash', 'pwsh', 'powershell', 'cmd', 'ssh',
  'docker', 'docker-compose', 'podman', 'podman-compose', 'kubectl',
  'eval', 'time', 'command', 'builtin', 'exec',
  'watch', 'xargs', 'find', 'parallel',
]);
const isDynamicTailTok = (t: string): boolean => (
  t === '__arg__' || t.includes('$') || t.includes('`') || (t.includes('\\') && !/^[A-Za-z]:\\/.test(t))
);

function shouldDeactivatePosixShellTail(args: readonly string[]): boolean {
  if ((args[args.length - 1] ?? '').endsWith('<<<')) return false;
  const filtered = args.filter(
    t => !((t.startsWith('$(') && t.endsWith(')')) || (t.startsWith('`') && t.length >= 2 && t.endsWith('`'))),
  );
  const cur = findPosixShellCAndBody(filtered, true);
  if (cur.bodyIdx !== -1 || (cur.attachedBody !== undefined && cur.attachedBody.length > 0)) return true;
  if (cur.flagIdx !== -1) return false;
  return findPosixShellCAndBody([...filtered, '-c', '__BODY__'], true).flagIdx === -1;
}

function shouldDeactivateCmdTail(rem: readonly string[], depth: number): boolean {
  for (let j = 0; j < rem.length; j++) {
    const t = rem[j] ?? '';
    if (!t.startsWith('/')) return true;
    const sw = parseCmdExeSwitchArg(t);
    if (sw !== null && sw.kind === 'c') {
      const innerTokens = sw.rest.length > 0 ? [sw.rest, ...rem.slice(j + 1)] : rem.slice(j + 1);
      if (innerTokens.length === 0) return false;
      const innerHead = innerTokens[0] ?? '';
      if (innerHead === '__arg__') return innerTokens.length >= 2;
      if (isDynamicTailTok(innerHead)) return false;
      const innerBase = stripTailCmdBase(innerHead);
      if (!DEACTIVATE_NESTABLE_BASES.has(innerBase)) return true;
      return depth < 2 ? shouldDeactivateNonSubshellTail(innerBase, innerTokens, 0, depth + 1) : false;
    }
  }
  return false;
}

function shouldDeactivateShellOrSshTail(headBase: string, tokens: readonly string[], cmdIdx: number, depth = 0): boolean {
  if (DEACTIVATE_POSIX_SHELLS.has(headBase)) return shouldDeactivatePosixShellTail(tokens.slice(cmdIdx + 1));
  if (headBase === 'pwsh' || headBase === 'powershell') {
    const rem = tokens.slice(cmdIdx + 1);
    const { cmdIdx: pIdx, boundary } = findPwshCommandIndex(rem);
    const pTok = pIdx !== -1 ? (rem[pIdx] ?? '') : '';
    return (pIdx === -1 && boundary < rem.length) || (pIdx !== -1 && (pIdx + 1 < rem.length || (pTok.includes(':') && !pTok.endsWith(':'))));
  }
  if (headBase === 'cmd') return shouldDeactivateCmdTail(tokens.slice(cmdIdx + 1), depth);
  if (headBase === 'ssh') {
    const pos = collectSshPositionals(tokens.slice(cmdIdx + 1), 'ssh');
    if (pos.length < 2) return false;
    const remoteHead = pos[1] ?? '';
    if (remoteHead === '__arg__') return pos.length >= 3;
    if (isDynamicTailTok(remoteHead)) return false;
    const rBase = stripTailCmdBase(remoteHead);
    if (!DEACTIVATE_NESTABLE_BASES.has(rBase)) return true;
    return depth < 2 ? shouldDeactivateNonSubshellTail(rBase, pos.slice(1), 0, depth + 1) : false;
  }
  return false;
}

function shouldDeactivateDockerTail(tokens: readonly string[], cmdIdx: number, depth: number): boolean {
  let runIdx = -1;
  for (let i = cmdIdx + 1; i < tokens.length; i++) {
    const a = tokens[i] ?? '';
    if (a === '--') return true;
    if (a === 'run' || a === 'exec') { runIdx = i; break; }
    if (!a.startsWith('-')) {
      if (isDynamicTailTok(a)) return false;
      if (a === 'compose' || a === 'container') continue;
      return true;
    }
    if (consumesNextDockerGlobalFlag(a, BASE_DOCKER_GLOBAL_FLAGS) || (!a.includes('=') && getDeactivateDockerGlobalFlags().has(a))) i++;
  }
  if (runIdx === -1) return false;
  let capturedEntrypoint: string | null = null, pastDoubleDash = false, imageName: string | null = null;
  let containerCmd: string | null = null, containerCmdIdx = -1;
  for (let i = runIdx + 1; i < tokens.length; i++) {
    const a = tokens[i] ?? '';
    if (!pastDoubleDash && containerCmd === null && a === '--') { pastDoubleDash = true; continue; }
    if (!pastDoubleDash && imageName === null && (a === '-T' || a === '--no-TTY')) continue;
    if (!pastDoubleDash && imageName === null && a.startsWith('-')) {
      if (a === '--entrypoint') { capturedEntrypoint = tokens[i + 1] ?? null; i++; continue; }
      if (a.startsWith('--entrypoint=')) { capturedEntrypoint = a.slice(13); continue; }
      if (!a.includes('=') && (getDockerValueFlagSet().has(a) || absorbsNextDockerShortValue(a))) i++;
      continue;
    }
    if (imageName === null) {
      imageName = a;
      if (capturedEntrypoint !== null && capturedEntrypoint.trim().length > 0) {
        containerCmd = capturedEntrypoint;
        containerCmdIdx = i;
        break;
      }
      continue;
    }
    containerCmd = a;
    containerCmdIdx = i;
    break;
  }
  if (containerCmd === null) return false;
  if (containerCmd === '__arg__') return capturedEntrypoint === null && tokens.length - 1 > containerCmdIdx && !(tokens[tokens.length - 1] ?? '').startsWith('-');
  if (isDynamicTailTok(containerCmd)) return false;
  const base = stripTailCmdBase(containerCmd);
  if (!DEACTIVATE_NESTABLE_BASES.has(base)) return true;
  return depth < 2 ? shouldDeactivateNonSubshellTail(base, tokens, containerCmdIdx, depth + 1) : false;
}

function shouldDeactivateKubectlTail(tokens: readonly string[], cmdIdx: number, depth: number): boolean {
  let subCmd: string | null = null, subIdx = -1;
  for (let i = cmdIdx + 1; i < tokens.length; i++) {
    const a = tokens[i] ?? '';
    if (a === '--') return true;
    if (!a.includes('=') && KUBECTL_GLOBAL_VAL_FLAGS.has(a)) { i++; continue; }
    if (a.startsWith('-')) continue;
    if (isDynamicTailTok(a)) return false;
    subCmd = a; subIdx = i; break;
  }
  if (subCmd === null) return false;
  if (subCmd !== 'exec' && subCmd !== 'run' && subCmd !== 'debug') return true;
  let ddIdx = -1, hasCommandFlag = false, usedFilename = false;
  const pos: Array<{ tok: string; idx: number }> = [];
  for (let i = subIdx + 1; i < tokens.length; i++) {
    const a = tokens[i] ?? '';
    if (a === '--') { ddIdx = i; break; }
    const eq = a.indexOf('='), key = eq === -1 ? a : a.slice(0, eq);
    if (key === '-f' || key === '--filename') usedFilename = true;
    if (key === '--command' && (eq === -1 || a.slice(eq + 1).toLowerCase() === 'true' || a.slice(eq + 1) === '1')) hasCommandFlag = true;
    if (!a.startsWith('-')) { pos.push({ tok: a, idx: i }); continue; }
    if (eq === -1 && (KUBECTL_GLOBAL_VAL_FLAGS.has(a) || KUBECTL_EXEC_RUN_VAL_FLAGS.has(a))) { i++; continue; }
    if (a.startsWith('--') || a.length < 2) continue;
    const head = eq === -1 ? a : a.slice(0, eq);
    for (let j = 1; j < head.length; j++) {
      const ch = head[j] ?? '';
      if (!KUBECTL_SHORT_VAL_CHARS.has(ch)) continue;
      if (ch === 'f') usedFilename = true;
      if (eq === -1 && j === head.length - 1) i++;
      break;
    }
  }
  const cmdPosIdx = subCmd === 'exec' && usedFilename ? 0 : 1;
  let cmdTok: string | null = null, cmdAt = -1;
  if ((subCmd === 'exec' || hasCommandFlag) && pos.length > cmdPosIdx) { cmdTok = pos[cmdPosIdx]?.tok ?? null; cmdAt = pos[cmdPosIdx]?.idx ?? -1; }
  else if (ddIdx !== -1 && ddIdx + 1 < tokens.length) { cmdTok = tokens[ddIdx + 1] ?? null; cmdAt = ddIdx + 1; }
  if (cmdTok === null) return false;
  if (cmdTok === '__arg__') return tokens.length - 1 > cmdAt && !(tokens[tokens.length - 1] ?? '').startsWith('-');
  if (isDynamicTailTok(cmdTok)) return false;
  const base = stripTailCmdBase(cmdTok);
  return !DEACTIVATE_NESTABLE_BASES.has(base) || (depth < 2 && shouldDeactivateNonSubshellTail(base, tokens, cmdAt, depth + 1));
}

function shouldDeactivatePmTail(headBase: string, tokens: readonly string[], cmdIdx: number, depth: number): boolean {
  let sawDelegateSub = !(headBase === 'pnpm' || headBase === 'npm' || headBase === 'bun');
  let skippedYarnSub = false, afterDoubleDash = false;
  for (let i = cmdIdx + 1; i < tokens.length; i++) {
    const a = tokens[i] ?? '';
    if (!afterDoubleDash && a === '--') { afterDoubleDash = true; continue; }
    if (!afterDoubleDash) {
      if (a === '-c' || a === '--call' || a.startsWith('--call=') || a.startsWith('-c=')) return false;
      if (a === '--shell-mode' || a.startsWith('--shell-mode=')) continue;
      const shortKind = classifyDeactivatePmShortArg(headBase, a);
      if (shortKind === 'call') return false;
      if ((!a.includes('=') && isPmCommonValueFlag(headBase, a)) || shortKind === 'next') { i++; continue; }
      if (a.startsWith('-')) continue;
    }
    if (isDynamicTailTok(a)) return false;
    const low = stripTailCmdBase(a);
    if (!sawDelegateSub) {
      if (low === 'test') return true;
      if (DEACTIVATE_PM_SUBS.has(low)) { sawDelegateSub = true; continue; }
      return true;
    }
    if (headBase === 'yarn' && !skippedYarnSub && DEACTIVATE_PM_SUBS.has(low)) { skippedYarnSub = true; continue; }
    if (low === 'test') return true;
    if (!DEACTIVATE_NESTABLE_BASES.has(low)) return true;
    return depth < 2 ? shouldDeactivateNonSubshellTail(low, tokens, i, depth + 1) : false;
  }
  return false;
}

/**
 * [INTENT]: Return `true` once a command tail has reached a guaranteed non-nestable target (caller flips `ctx.segActive`).
 * [BOUNDARY]: Conservative `depth < 2` recursion cap returns `false` past depth 2 so callers keep `ctx.segActive` fail-closed.
 */
export function shouldDeactivateNonSubshellTail(headBase: string, tokens: readonly string[], cmdIdx: number, depth = 0): boolean {
  if (headBase.length === 0 || cmdIdx < 0) return false;
  if (headBase === 'kubectl') return shouldDeactivateKubectlTail(tokens, cmdIdx, depth);
  if (headBase === 'docker' || headBase === 'podman' || headBase === 'docker-compose' || headBase === 'podman-compose') {
    return shouldDeactivateDockerTail(tokens, cmdIdx, depth);
  }
  if (DEACTIVATE_PM_BASES.has(headBase)) return shouldDeactivatePmTail(headBase, tokens, cmdIdx, depth);
  return shouldDeactivateShellOrSshTail(headBase, tokens, cmdIdx, depth);
}

const CMD_HEAD_FAST_RE = /\bcmd(?:\.exe)?(?:\s|(?=\/[cr]))/i;
const CMD_ATTACHED_FLAG_FAST_RE = /\/[cr][^\s;|&]/i;
export const hasCmdAttachedSwitchCandidate = (body: string): boolean => body.includes('/') && CMD_HEAD_FAST_RE.test(body) && CMD_ATTACHED_FLAG_FAST_RE.test(body);
