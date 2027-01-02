// @ts-nocheck
import { parseShortOptionCluster } from '../argv/argv-scanner.js';
import {
  ENV_ASSIGN_RE as DEACTIVATE_ENV_ASSIGN_RE,
  NPM_VALUE_FLAGS,
  PM_COMMON_VALUE_FLAGS,
  PM_DELEGATE_SUBCOMMANDS,
  PM_SHORT_BOOL_CHARS,
  PM_WRAPPER_BASES,
  POSIX_SHELL_BASE_SET as DEACTIVATE_POSIX_SHELLS,
  SYSTEM_WRAPPER_SHORT_VALUE_CHARS,
  SYSTEM_WRAPPER_VALUE_FLAGS,
  getPmShortValueChars,
  isPmCommonValueFlag,
  isPwshCommandFlag,
  isPwshEncodedCommandFlag,
  isPwshFileFlag,
  isPwshValueFlag,
  normalizePwshFlagToken,
  nullProtoRecord,
  shouldSkipPwshValueOperand,
} from '../argv/tool-specs.js';
import { DOCKER_GLOBAL_VALUE_FLAGS as BASE_DOCKER_GLOBAL_FLAGS, consumesNextDockerGlobalFlag } from './docker-lifecycle-guards.js';
import { DOCKER_VALUE_FLAG_SET, absorbsNextDockerShortValue } from './docker-tty-repl-guard.js';
import { SSH_VALUE_FLAGS } from './repl-db-ssh-parsers.js';
import {
  SHELL_BODY_BARE_REDIR_RE,
  SHELL_BODY_REDIR_RE,
  isSshConsumingShortArg,
  isWrapperConsumingShortCluster,
  parseEnvSplitFlagArg,
  parseSuCommandShortFlag,
} from './repl-shell-quote-utils.js';

export const KUBECTL_SHORT_VAL_CHARS: ReadonlySet<string> = new Set(['c', 'n', 'f', 'o', 'v', 's', 'l']);
export const KUBECTL_GLOBAL_VAL_FLAGS: ReadonlySet<string> = new Set([
  '-n', '--namespace', '--context', '--kubeconfig', '-l', '--selector', '--cluster', '--user', '--server', '-s',
  '--token', '--username', '--password', '--certificate-authority', '--client-certificate', '--client-key',
  '--tls-server-name', '--request-timeout', '-v', '--v', '--vmodule', '-o', '--output', '--as', '--as-group',
  '--cache-dir', '--log-dir', '--log-file', '--log-flush-frequency', '--log-backtrace-at', '--profile', '--profile-output',
]);
export const KUBECTL_EXEC_RUN_VAL_FLAGS: ReadonlySet<string> = new Set([
  '-c', '--container', '-n', '--namespace', '--context', '--kubeconfig', '--image', '--image-pull-policy', '--env',
  '--overrides', '--port', '--restart', '--serviceaccount', '-l', '--labels', '--annotations', '--pod-running-timeout',
  '-f', '--filename', '-o', '--output', '--request-timeout', '-v', '--v', '--user', '--cluster', '--server', '-s',
  '--token', '--as', '--as-group', '--cache-dir', '--requests', '--limits',
]);

export const getDockerValueFlagSet = (): ReadonlySet<string> => DOCKER_VALUE_FLAG_SET;
let dockerGlobalFlagSetCache: ReadonlySet<string> | undefined;
export const getDeactivateDockerGlobalFlags = (): ReadonlySet<string> => (dockerGlobalFlagSetCache ??= new Set([
  ...BASE_DOCKER_GLOBAL_FLAGS, '-f', '--file', '-p', '--project-name', '--project-directory',
  '--env-file', '--profile', '--progress', '--ansi', '--parallel', '--wait-timeout',
]));

const DEACTIVATE_PM_VAL_FLAGS: ReadonlySet<string> = PM_COMMON_VALUE_FLAGS;
const DEACTIVATE_PM_SUBS: ReadonlySet<string> = PM_DELEGATE_SUBCOMMANDS;
const DEACTIVATE_PM_BASES: ReadonlySet<string> = PM_WRAPPER_BASES;
const TAIL_WIN_EXE_EXT_RE = /\.(?:exe|cmd|bat)$/i;

export function stripTailCmdBase(tok: string): string {
  const len = tok.length;
  const start = len > 0 && (tok.charCodeAt(0) === 39 || tok.charCodeAt(0) === 34) ? 1 : 0;
  const end = len > start && (tok.charCodeAt(len - 1) === 39 || tok.charCodeAt(len - 1) === 34) ? len - 1 : len;
  const clean = start === 0 && end === len ? tok : tok.slice(start, end);
  const lt = clean.indexOf('<');
  const gt = clean.indexOf('>');
  const rPos = lt === -1 ? gt : (gt === -1 ? lt : (lt < gt ? lt : gt));
  const noRedir = rPos > 0 ? clean.slice(0, rPos) : clean;
  const slash = Math.max(noRedir.lastIndexOf('/'), noRedir.lastIndexOf('\\'));
  const base = (slash >= 0 ? noRedir.slice(slash + 1) : noRedir).toLowerCase();
  return base.includes('.') ? base.replace(TAIL_WIN_EXE_EXT_RE, '') : base;
}

export function classifyDeactivatePmShortArg(headBase: string, arg: string): 'call' | 'next' | 'attached' | 'none' {
  if (arg.startsWith('--') || !arg.startsWith('-')) return 'none';
  const shortChars = getPmShortValueChars(headBase);
  const cluster = parseShortOptionCluster(arg, shortChars, PM_SHORT_BOOL_CHARS);
  if (cluster === null || !shortChars.has(cluster.terminalChar)) return 'none';
  if (cluster.terminalChar === 'c') return 'call';
  return cluster.attachedValue === undefined ? 'next' : 'attached';
}

const DEACTIVATE_POSIX_VAL_FLAGS: ReadonlySet<string> = new Set(['--rcfile', '--init-file', '-o', '+o', '-O', '+O']);
const DEACTIVATE_POSIX_BOOL_FLAGS: ReadonlySet<string> = new Set(['--norc', '--noprofile', '--login', '--posix', '--restricted']);
const DEACTIVATE_PWSH_BOOL_FLAGS: ReadonlySet<string> = new Set(['-noprofile', '-nop', '-noninteractive', '-noni', '-nologo', '-nol', '-sta', '-mta', '-login', '-l']);
const DEACTIVATE_DOCKER_SAFE_BOOLS: ReadonlySet<string> = new Set(['-d', '--detach', '--rm', '--init', '-T', '--no-TTY', '--privileged', '--read-only']);
const DEACTIVATE_PM_BOOL_FLAGS: ReadonlySet<string> = new Set(['-y', '--yes', '-s', '--silent', '-q', '--quiet', '--prefer-offline', '--no-install']);
const DEACTIVATE_SSH_SAFE_BOOL_RE = /^-[nNf46AaCqv]+$/;
const DEACTIVATE_WRAPPER_BOOLS: Readonly<Record<string, ReadonlySet<string>>> = nullProtoRecord({
  env: new Set(['-i', '--ignore-environment', '-0', '--null']),
  sudo: new Set(['-n', '--non-interactive', '-E', '--preserve-env', '-H', '--set-home', '-k', '--reset-timestamp']),
  doas: new Set(['-n']),
});

const matchesEqFlag = (tok: string, flags: ReadonlySet<string>): boolean => {
  const eq = tok.indexOf('=');
  return eq > 0 && flags.has(tok.slice(0, eq));
};

// [BOUNDARY]: Caps backward lookback at 16 tokens and returns early on empty-attached `env -S`/`su -c` flags so inner command boundaries are not stripped.
function compactPreCmdPrefix(tokens: string[], startIdx = 0): void {
  const n = tokens.length;
  if (n <= startIdx) return;
  const last = tokens[n - 1] ?? '', prev = n - 2 >= startIdx ? (tokens[n - 2] ?? '') : '';
  if (n >= startIdx + 2 && SHELL_BODY_BARE_REDIR_RE.test(prev) && !prev.includes('<<<')) { tokens.length -= 2; return; }
  if (SHELL_BODY_REDIR_RE.test(last) && !SHELL_BODY_BARE_REDIR_RE.test(last) && !last.includes('<<<')) { tokens.pop(); return; }
  if (n >= startIdx + 2 && last === '!' && prev === '!') { tokens.pop(); return; }
  if (n >= startIdx + 2 && DEACTIVATE_ENV_ASSIGN_RE.test(last) && DEACTIVATE_ENV_ASSIGN_RE.test(prev)) { tokens.splice(n - 2, 1); return; }
  if (n >= startIdx + 2 && last.startsWith('-') && last !== '--' && last === prev) { tokens.pop(); return; }
  for (let w = n - 2; w >= Math.max(startIdx, n - 16); w--) {
    const t = tokens[w] ?? '';
    if (t === '--') break;
    const wRaw = stripTailCmdBase(t), wrapFlags = SYSTEM_WRAPPER_VALUE_FLAGS[wRaw];
    if (wrapFlags === undefined) continue;
    if (w <= n - 3 && prev.startsWith('-') && prev !== '--' && !prev.includes('=')) {
      if (
        (wRaw === 'env' && parseEnvSplitFlagArg(prev)?.attached === '')
        || (wRaw === 'su' && (prev === '-c' || prev === '--command' || parseSuCommandShortFlag(prev)?.attached === ''))
      ) {
        return;
      }
      if (wrapFlags.has(wRaw === 'wsl' ? prev.toLowerCase() : prev) || isWrapperConsumingShortCluster(wRaw, prev)) {
        tokens.length -= 2;
        return;
      }
    }
    if ((wRaw === 'sudo' || wRaw === 'env') && DEACTIVATE_ENV_ASSIGN_RE.test(last)) { tokens.pop(); return; }
    if (DEACTIVATE_WRAPPER_BOOLS[wRaw]?.has(last) === true || (last.startsWith('--') && matchesEqFlag(last, wrapFlags))) { tokens.pop(); return; }
    if (last.startsWith('-') && !last.startsWith('--') && last.length > 2 && SYSTEM_WRAPPER_SHORT_VALUE_CHARS[wRaw]?.has(last[1] ?? '') === true) {
      tokens.pop(); return;
    }
    return;
  }
}

function compactPosixTail(tokens: string[], cmdIdx: number): void {
  const n = tokens.length;
  for (let i = cmdIdx + 1; i < n; i++) {
    const a = tokens[i] ?? '';
    if (a === '--') return;
    if (DEACTIVATE_POSIX_VAL_FLAGS.has(a)) { if (i + 1 === n - 1) tokens.length -= 2; else if (i + 1 < n - 1) { i++; continue; } return; }
    if (i === n - 1 && (DEACTIVATE_POSIX_BOOL_FLAGS.has(a) || a.startsWith('--rcfile=') || a.startsWith('--init-file=') || (a.startsWith('-') && i > cmdIdx + 1 && a === tokens[i - 1]))) {
      tokens.pop(); return;
    }
  }
}

function compactPwshTail(tokens: string[], cmdIdx: number): void {
  const n = tokens.length;
  for (let i = cmdIdx + 1; i < n; i++) {
    const a = tokens[i] ?? '';
    if (a === '--') return;
    const normA = normalizePwshFlagToken(a.toLowerCase());
    if (!normA.includes('=') && isPwshValueFlag(normA)) {
      if (!shouldSkipPwshValueOperand(normA, normA.includes(':'), tokens[i + 1])) return;
      if (i + 1 === n - 1) tokens.length -= 2;
      else if (i + 1 < n - 1) { i++; continue; }
      return;
    }
    if (i === n - 1) {
      const colon = normA.indexOf(':'), cKey = colon > 0 ? normA.slice(0, colon) : '';
      if (DEACTIVATE_PWSH_BOOL_FLAGS.has(normA) || (cKey.length > 0 && isPwshValueFlag(cKey) && !isPwshCommandFlag(cKey) && !isPwshEncodedCommandFlag(cKey) && !isPwshFileFlag(cKey))
        || ((a.startsWith('-') || a.startsWith('/')) && i > cmdIdx + 1 && normA === normalizePwshFlagToken((tokens[i - 1] ?? '').toLowerCase()))) {
        tokens.pop();
      }
    }
  }
}

function compactSshTail(tokens: string[], cmdIdx: number, depth: number): void {
  const n = tokens.length;
  let posCount = 0;
  for (let i = cmdIdx + 1; i < n; i++) {
    const a = tokens[i] ?? '';
    if (a === '--') { if (i + 2 < n - 1) compactActiveTail(stripTailCmdBase(tokens[i + 2] ?? ''), tokens, i + 2, depth + 1); return; }
    if (posCount >= 1) { if (i < n - 1) compactActiveTail(stripTailCmdBase(a), tokens, i, depth + 1); return; }
    if (a.startsWith('-')) {
      if (!a.includes('=') && (SSH_VALUE_FLAGS.has(a) || isSshConsumingShortArg(a, false))) {
        if (i + 1 === n - 1) tokens.length -= 2; else if (i + 1 < n - 1) { i++; continue; } return;
      }
      if (i === n - 1 && ((!a.startsWith('--') && a.length > 2 && SSH_VALUE_FLAGS.has(a.slice(0, 2))) || DEACTIVATE_SSH_SAFE_BOOL_RE.test(a) || (i > cmdIdx + 1 && a === tokens[i - 1]))) {
        tokens.pop(); return;
      }
      continue;
    }
    posCount = 1;
  }
}

function compactDockerTailPrefix(tokens: string[], cmdIdx: number, depth: number): void {
  const n = tokens.length;
  let execStart = -1;
  for (let i = cmdIdx + 1; i < n; i++) {
    const a = tokens[i] ?? '';
    if (a === '--') return;
    if (a === 'compose' || a === 'container') continue;
    if (a === 'run' || a === 'exec') { execStart = i; break; }
    if (!a.startsWith('-')) return;
    if (!a.includes('=') && !a.startsWith('--entrypoint') && (consumesNextDockerGlobalFlag(a, BASE_DOCKER_GLOBAL_FLAGS) || getDeactivateDockerGlobalFlags().has(a))) {
      if (i + 1 === n - 1) tokens.length -= 2; else if (i + 1 < n - 1) { i++; continue; } return;
    }
    if (i === n - 1 && ((a.startsWith('--') && !a.startsWith('--entrypoint') && matchesEqFlag(a, getDeactivateDockerGlobalFlags())) || (i > cmdIdx + 1 && a === tokens[i - 1]))) {
      tokens.pop(); return;
    }
  }
  if (execStart === -1) return;
  let pastDd = false, imageSeen = false, hasEntrypoint = false;
  for (let i = execStart + 1; i < n; i++) {
    const a = tokens[i] ?? '';
    if (!pastDd && !imageSeen && a === '--') { pastDd = true; continue; }
    if (!pastDd && !imageSeen && a.startsWith('-')) {
      if (a === '--entrypoint') { hasEntrypoint = (tokens[i + 1] ?? '').trim().length > 0; if (i + 1 < n - 1) { i++; continue; } return; }
      if (a.startsWith('--entrypoint=')) { hasEntrypoint = a.slice(13).trim().length > 0; continue; }
      if (!a.includes('=') && (getDockerValueFlagSet().has(a) || absorbsNextDockerShortValue(a))) {
        if (i + 1 === n - 1) tokens.length -= 2; else if (i + 1 < n - 1) { i++; continue; } return;
      }
      if (i === n - 1 && (DEACTIVATE_DOCKER_SAFE_BOOLS.has(a) || (a.startsWith('--') && !a.startsWith('--interactive') && !a.startsWith('--tty') && matchesEqFlag(a, getDockerValueFlagSet())) || (i > execStart + 1 && a === tokens[i - 1]))) {
        tokens.pop(); return;
      }
      continue;
    }
    if (!imageSeen) { imageSeen = true; if (hasEntrypoint) return; continue; }
    if (i < n - 1) compactActiveTail(stripTailCmdBase(a), tokens, i, depth + 1);
    return;
  }
}

function consumeKubectlShortCluster(
  a: string,
  tokens: string[],
  i: number,
  n: number,
): { matched: boolean; nextIdx: number; usedFilename: boolean; stop: boolean } {
  if (a.startsWith('--') || a.length < 2) {
    return { matched: false, nextIdx: i, usedFilename: false, stop: false };
  }
  const eq = a.indexOf('=');
  const head = eq === -1 ? a : a.slice(0, eq);
  for (let j = 1; j < head.length; j++) {
    const ch = head[j] ?? '';
    if (!KUBECTL_SHORT_VAL_CHARS.has(ch)) continue;
    const usedFilename = ch === 'f';
    if (eq !== -1 || j !== head.length - 1) {
      return { matched: true, nextIdx: i, usedFilename, stop: false };
    }
    if (i + 1 === n - 1 && ch !== 'f') {
      tokens.length -= 2;
      return { matched: true, nextIdx: i, usedFilename, stop: true };
    }
    if (i + 1 < n - 1) {
      return { matched: true, nextIdx: i + 1, usedFilename, stop: false };
    }
    return { matched: true, nextIdx: i, usedFilename, stop: true };
  }
  return { matched: false, nextIdx: i, usedFilename: false, stop: false };
}

function compactKubectlTailPrefix(tokens: string[], cmdIdx: number, depth: number): void {
  const n = tokens.length;
  let sub = '', subAt = -1;
  for (let i = cmdIdx + 1; i < n; i++) {
    const a = tokens[i] ?? '';
    if (a === '--') return;
    if (a === 'exec' || a === 'run' || a === 'debug') { sub = a; subAt = i; break; }
    if (!a.startsWith('-')) return;
    if (!a.includes('=') && KUBECTL_GLOBAL_VAL_FLAGS.has(a)) {
      if (i + 1 === n - 1 && a !== '-f' && a !== '--filename') tokens.length -= 2; else if (i + 1 < n - 1) { i++; continue; } return;
    }
    if (i === n - 1 && ((!a.startsWith('--filename=') && matchesEqFlag(a, KUBECTL_GLOBAL_VAL_FLAGS)) || (i > cmdIdx + 1 && a === tokens[i - 1]))) {
      tokens.pop(); return;
    }
  }
  if (subAt === -1) return;
  let posCount = 0, usedFilename = false;
  for (let i = subAt + 1; i < n; i++) {
    const a = tokens[i] ?? '';
    if (a === '--') { if (i + 1 < n - 1) compactActiveTail(stripTailCmdBase(tokens[i + 1] ?? ''), tokens, i + 1, depth + 1); return; }
    if (a.startsWith('-')) {
      if (a === '-f' || a === '--filename' || a.startsWith('--filename=')) usedFilename = true;
      if (!a.includes('=') && (KUBECTL_GLOBAL_VAL_FLAGS.has(a) || KUBECTL_EXEC_RUN_VAL_FLAGS.has(a))) {
        if (i + 1 === n - 1 && a !== '-f' && a !== '--filename' && a !== '--command') tokens.length -= 2; else if (i + 1 < n - 1) { i++; continue; } return;
      }
      const cluster = consumeKubectlShortCluster(a, tokens, i, n);
      if (cluster.usedFilename) usedFilename = true;
      if (cluster.stop) return;
      if (cluster.matched) { i = cluster.nextIdx; continue; }
      if (i === n - 1 && isSafeKubectlSingleOpt(a, tokens[i - 1] ?? '', i > subAt + 1)) { tokens.pop(); return; }
      continue;
    }
    posCount++;
    if (posCount >= (sub === 'exec' && usedFilename ? 1 : 2)) { if (i < n - 1) compactActiveTail(stripTailCmdBase(a), tokens, i, depth + 1); return; }
  }
}

function isSafeKubectlSingleOpt(a: string, prevTok: string, hasPrev: boolean): boolean {
  if (a === '--rm' || a === '-q' || a === '--quiet') return true;
  if (hasPrev && a === prevTok && a !== '-f' && a !== '--filename' && a !== '--command' && a !== '-i' && a !== '-t') return true;
  const eq = a.indexOf('=');
  if (eq <= 0 || !a.startsWith('--')) return false;
  const k = a.slice(0, eq);
  return k !== '--filename' && k !== '--command' && k !== '--stdin' && k !== '--tty' && (KUBECTL_GLOBAL_VAL_FLAGS.has(k) || KUBECTL_EXEC_RUN_VAL_FLAGS.has(k));
}

function compactPmTailPrefix(headBase: string, tokens: string[], cmdIdx: number, depth: number): void {
  const n = tokens.length;
  let sawDelegate = !(headBase === 'pnpm' || headBase === 'npm' || headBase === 'bun'), skippedYarn = false, pastDd = false;
  for (let i = cmdIdx + 1; i < n; i++) {
    const a = tokens[i] ?? '';
    if (!pastDd && a === '--') { pastDd = true; continue; }
    if (!pastDd) {
      if (a === '-c' || a === '--call' || a.startsWith('--call=') || a.startsWith('-c=')) return;
      const shortKind = classifyDeactivatePmShortArg(headBase, a);
      if (shortKind === 'call') return;
      if ((!a.includes('=') && isPmCommonValueFlag(headBase, a)) || shortKind === 'next') {
        if (i + 1 === n - 1) tokens.length -= 2; else if (i + 1 < n - 1) { i++; continue; } return;
      }
      if (a.startsWith('-')) {
        const isNpmEq = headBase === 'npm' && matchesEqFlag(a, NPM_VALUE_FLAGS);
        if (i === n - 1 && (DEACTIVATE_PM_BOOL_FLAGS.has(a) || matchesEqFlag(a, DEACTIVATE_PM_VAL_FLAGS) || isNpmEq || shortKind === 'attached' || (i > cmdIdx + 1 && a === tokens[i - 1]))) {
          tokens.pop(); return;
        }
        continue;
      }
    }
    const low = stripTailCmdBase(a);
    if (!pastDd && !sawDelegate && DEACTIVATE_PM_SUBS.has(low)) { sawDelegate = true; continue; }
    if (!pastDd && headBase === 'yarn' && !skippedYarn && DEACTIVATE_PM_SUBS.has(low)) { skippedYarn = true; continue; }
    if (i < n - 1) compactActiveTail(low, tokens, i, depth + 1);
    return;
  }
}

function compactActiveTail(headBase: string, tokens: string[], cmdIdx: number, depth: number): void {
  if (depth >= 3 || cmdIdx < 0 || tokens.length < cmdIdx + 2) return;
  if (SYSTEM_WRAPPER_VALUE_FLAGS[headBase] !== undefined) { compactPreCmdPrefix(tokens, cmdIdx); return; }
  if (DEACTIVATE_POSIX_SHELLS.has(headBase)) { compactPosixTail(tokens, cmdIdx); return; }
  if (headBase === 'pwsh' || headBase === 'powershell') { compactPwshTail(tokens, cmdIdx); return; }
  if (headBase === 'ssh') { compactSshTail(tokens, cmdIdx, depth); return; }
  if (headBase === 'docker' || headBase === 'podman' || headBase === 'docker-compose' || headBase === 'podman-compose') { compactDockerTailPrefix(tokens, cmdIdx, depth); return; }
  if (headBase === 'kubectl') { compactKubectlTailPrefix(tokens, cmdIdx, depth); return; }
  if (DEACTIVATE_PM_BASES.has(headBase)) compactPmTailPrefix(headBase, tokens, cmdIdx, depth);
}

/** [INTENT]: Compact completed prefix env-assigns, redirections, POSIX/PowerShell shell flags, or SSH/docker/kubectl/PM option pairs so `segTokens` stays O(1). [SIDE-EFFECT]: Mutates `tokens` in place. */
export function compactConsumedSegPrefix(headBase: string, tokens: string[], cmdIdx: number): void {
  const n = tokens.length;
  if (cmdIdx < 0 || cmdIdx >= n) { compactPreCmdPrefix(tokens, 0); return; }
  compactActiveTail(headBase, tokens, cmdIdx, 0);
}

/** [INTENT]: Coalesce redundant trailing `__arg__` tokens so `segTokens` stays O(1) across long arg lists. */
export function shouldCoalesceArgGlue(segTokens: readonly string[], segEndsWithWs: boolean, glue: string): boolean {
  const n = segTokens.length;
  if (glue === ' __arg__ ') {
    return segEndsWithWs && n >= 2 && segTokens[n - 1] === '__arg__' && segTokens[n - 2] === '__arg__';
  }
  return glue === '__arg__' && !segEndsWithWs && (segTokens[n - 1] ?? '').endsWith('__arg__');
}
