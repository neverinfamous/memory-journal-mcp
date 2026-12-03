// @ts-nocheck
/**
 * [INTENT]: Pure typed command-safety evaluators replacing the 17 nested string mega-regexes
 * formerly in `repl-tui-rules.ts`. Uses discriminated-union rule dispatch (`ShellBodyRuleId`)
 * and `Map`/table lookups over `BodyInvocation` tuples.
 */
import { type PmDelegationResult, inspectPmWrapperTokens } from '../argv/wrapper-unwrapper.js';
import { PM_WRAPPER_BASES, charSetFrom } from '../argv/tool-specs.js';
import { parseShortOptionCluster } from '../argv/argv-scanner.js';
import { parseCmdExeSwitchArg } from '../path-convert.js';
import { DB_CLIENT_BASE_NAMES } from './repl-db-ssh-parsers.js';
import { NODE_VALUE_FLAGS, PY_VALUE_FLAGS, isNodeShortEvalCluster } from './repl-runtime-parsers.js';
import {
  type BodyInvocation,
  collectBodyInvocations,
  parsePosixShellInvocation,
  parsePwshShellInvocation,
} from './repl-shell-wrapper-peeler.js';
import { hasJournalctlFollowFlag, hasTailFollowFlag } from './utils.js';

export type ShellBodyRuleId =
  | 'watch'
  | 'tail-follow'
  | 'journalctl-follow'
  | 'docker-logs-follow'
  | 'node-watch'
  | 'watch-tool'
  | 'tsx-watch'
  | 'pm2-interactive'
  | 'bun-repl'
  | 'cmd-pause'
  | 'pwsh-no-exit'
  | 'pwsh-ui'
  | 'inline-shell'
  | 'implicit-pwsh';

export type ShellBodyMatchExecResult = readonly [string, string, string, string | undefined, string | undefined];

export interface ShellBodyMatcher {
  readonly test: (body: string) => boolean;
  readonly exec: (body: string) => ShellBodyMatchExecResult | null;
}

const POSIX_SHELL_BASES: ReadonlySet<string> = new Set(['bash', 'sh', 'zsh', 'ash', 'dash']);
const PWSH_BASES: ReadonlySet<string> = new Set(['pwsh', 'powershell']);
const CONTAINER_CLI_BASES: ReadonlySet<string> = new Set(['docker', 'docker-compose', 'podman', 'podman-compose', 'kubectl']);
const CONTAINER_LOGS_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-n', '--tail', '--since', '--until', '-c', '--container', '-l', '--selector', '--limit-bytes',
]);
const CONTAINER_LOGS_SHORT_VAL_CHARS: ReadonlySet<string> = charSetFrom('ncl');
const FALSY_BOOL_VALS: ReadonlySet<string> = new Set(['false', '0', 'no', 'off']);

const NODE_WATCH_BASES: ReadonlySet<string> = new Set([
  'node', 'bun', 'deno', 'tsx', 'npx', 'pnpx', 'bunx', 'yarn', 'pnpm', 'npm', 'vitest', 'jest',
]);
const BUN_DENO_SUBCMDS: ReadonlySet<string> = new Set(['run', 'test', 'bench', 'serve', 'task', 'eval', 'x', 'exec']);
const PM2_INTERACTIVE_SUBCMDS: ReadonlySet<string> = new Set(['logs', 'monit', 'dash']);
const PM2_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-n', '--name', '-i', '--instances', '-u', '--user', '--uid', '--gid', '--cwd',
  '-l', '--log', '-o', '--output', '-e', '--error', '--pid', '-p', '--port',
  '--lines', '--namespace', '--max-memory-restart', '--interpreter', '--interpreter-args',
  '--node-args', '--log-type', '--log-date-format', '--cron', '--cron-restart',
  '--watch-delay', '--restart-delay', '--max-restarts', '--min-uptime', '--kill-timeout', '--listen-timeout',
]);
const PWSH_UI_CMDLETS_LOWER: ReadonlySet<string> = new Set([
  'get-credential', 'show-command', 'out-gridview', 'read-host', 'promptforchoice',
]);
const PWSH_UI_TOKEN_RE = /\b(?:Get-Credential|Show-Command|Out-GridView|Read-Host|PromptForChoice)\b/i;
const NODE_SHORT_VAL_STOP_CHARS: ReadonlySet<string> = charSetFrom('eprC');

function normalizeLongFlag(rawKey: string): string {
  const low = rawKey.toLowerCase();
  return low.startsWith('--') ? `--${low.slice(2).replaceAll('_', '-')}` : low;
}

function isInspectorLongFlag(normKey: string): boolean {
  return normKey === '--inspect'
    || normKey === '--inspect-brk'
    || normKey === '--inspect-wait'
    || normKey === '--inspect-port'
    || normKey === '--debug-port';
}

function isActiveWatchLongFlag(rawArg: string): boolean {
  const eq = rawArg.indexOf('=');
  const normKey = normalizeLongFlag(eq === -1 ? rawArg : rawArg.slice(0, eq));
  if (normKey !== '--watch' && normKey !== '--watch-path' && normKey !== '--watch-hmr' && normKey !== '--watchall' && normKey !== '--hot') {
    return false;
  }
  if (eq === -1) return true;
  return !FALSY_BOOL_VALS.has(rawArg.slice(eq + 1).toLowerCase());
}

function scanPythonShortCluster(
  arg: string,
  nextArg: string | undefined,
): 'interactive' | 'stop-false' | 'consume-next' | 'continue' {
  for (let k = 1; k < arg.length; k++) {
    const ch = arg.charAt(k);
    if (ch === 'i') return 'interactive';
    if (ch === 'c') return 'stop-false';
    if (ch === 'm') {
      const modName = k + 1 < arg.length ? arg.slice(k + 1) : nextArg;
      return modName?.toLowerCase() === 'pdb' ? 'interactive' : 'stop-false';
    }
    if (ch === 'W' || ch === 'X') {
      return k === arg.length - 1 ? 'consume-next' : 'continue';
    }
  }
  return 'continue';
}

function checkPythonInteractiveFlags(args: readonly string[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === undefined || a === '--') return false;
    const eq = a.indexOf('=');
    const rawKey = eq === -1 ? a : a.slice(0, eq);
    if (rawKey.toLowerCase() === '--interactive') return true;
    if (rawKey === '--check-hash-based-pycs') {
      if (eq === -1) i += 1;
      continue;
    }
    if (a.startsWith('--')) continue;
    if (a.startsWith('-') && a.length > 1) {
      const clusterRes = scanPythonShortCluster(a, args[i + 1]);
      if (clusterRes === 'interactive') return true;
      if (clusterRes === 'stop-false') return false;
      if (clusterRes === 'consume-next') i += 1;
      continue;
    }
    if (PY_VALUE_FLAGS.has(a)) {
      i += 1;
      continue;
    }
    return false;
  }
  return false;
}

function hasNodeShortInteractiveFlag(arg: string): boolean {
  if (!arg.startsWith('-') || arg.startsWith('--') || arg.length < 2) return false;
  for (let k = 1; k < arg.length; k++) {
    const ch = arg.charAt(k);
    if (ch === 'i') return true;
    if (NODE_SHORT_VAL_STOP_CHARS.has(ch)) return false;
  }
  return false;
}

function checkJsOrReplInspectorFlags(base: string, args: readonly string[], replBaseSet: ReadonlySet<string>): boolean {
  const isNode = base === 'node';
  const isBunOrDeno = base === 'bun' || base === 'deno';
  if (!isNode && !isBunOrDeno && !replBaseSet.has(base)) return false;

  let skippedSubcmd = !isBunOrDeno;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === undefined || a === '--') return false;
    const eq = a.indexOf('=');
    const rawKey = eq === -1 ? a : a.slice(0, eq);
    const normKey = normalizeLongFlag(rawKey);
    if (isInspectorLongFlag(normKey)) return true;
    if (isNode && (normKey === '--interactive' || hasNodeShortInteractiveFlag(rawKey))) return true;
    if (rawKey === '-e' || rawKey === '-p' || normKey === '--eval' || normKey === '--print' || (isNode && isNodeShortEvalCluster(rawKey))) {
      if (eq === -1) i += 1;
      continue;
    }
    if (a.startsWith('-')) {
      if (eq === -1 && (NODE_VALUE_FLAGS.has(rawKey) || NODE_VALUE_FLAGS.has(normKey) || (isBunOrDeno && rawKey === '-c'))) {
        i += 1;
      }
      continue;
    }
    if (!skippedSubcmd && BUN_DENO_SUBCMDS.has(a.toLowerCase())) {
      skippedSubcmd = true;
      continue;
    }
    return false;
  }
  return false;
}

/**
 * [INTENT]: Match interactive flags (`-i`, `--interactive`, `--inspect*`, `--debug-port`, `python -m pdb`)
 * across parsed invocations in `body` (replacing `INTERACTIVE_FLAG_REGEX` + `BUN_DENO_SUBCMD_INSPECT_RE`).
 */
export function findInteractiveFlagInInvocations(
  invocations: readonly BodyInvocation[],
  replBaseSet: ReadonlySet<string>,
): string | null {
  for (const inv of invocations) {
    const { base, args, rawCmd } = inv;
    if (POSIX_SHELL_BASES.has(base)) {
      if (parsePosixShellInvocation(args).sawInteractive) return rawCmd;
      continue;
    }
    if (base === 'python' || base === 'python3') {
      if (checkPythonInteractiveFlags(args)) return rawCmd;
      continue;
    }
    if (!DB_CLIENT_BASE_NAMES.has(base) && checkJsOrReplInspectorFlags(base, args, replBaseSet)) {
      return rawCmd;
    }
    const pm = getCachedPmDelegation(inv);
    if (pm !== null) {
      if (POSIX_SHELL_BASES.has(pm.base) && parsePosixShellInvocation(pm.args).sawInteractive) return pm.rawTarget;
      if ((pm.base === 'python' || pm.base === 'python3') && checkPythonInteractiveFlags(pm.args)) return pm.rawTarget;
      if (!DB_CLIENT_BASE_NAMES.has(pm.base) && checkJsOrReplInspectorFlags(pm.base, pm.args, replBaseSet)) return pm.rawTarget;
    }
  }
  return null;
}

function hasNodeInspectFirstPositional(args: readonly string[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === undefined || a === '--') return false;
    const eq = a.indexOf('=');
    const rawKey = eq === -1 ? a : a.slice(0, eq);
    const normKey = normalizeLongFlag(rawKey);
    if (rawKey === '-e' || rawKey === '-p' || normKey === '--eval' || normKey === '--print' || isNodeShortEvalCluster(rawKey)) {
      return false;
    }
    if (a.startsWith('-')) {
      if (eq === -1 && (NODE_VALUE_FLAGS.has(rawKey) || NODE_VALUE_FLAGS.has(normKey))) i += 1;
      continue;
    }
    return a.toLowerCase() === 'inspect';
  }
  return false;
}

export function findNodeInspectSubcmdInInvocations(invocations: readonly BodyInvocation[]): string | null {
  for (const inv of invocations) {
    if (inv.base === 'node' && hasNodeInspectFirstPositional(inv.args)) return inv.rawCmd;
    const pm = getCachedPmDelegation(inv);
    if (pm !== null && pm.base === 'node' && hasNodeInspectFirstPositional(pm.args)) return pm.rawTarget;
  }
  return null;
}

const CONTAINER_GLOBAL_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-h', '--host', '-c', '--context', '-l', '--log-level', '--config', '--tlscacert', '--tlscert', '--tlskey',
  '-n', '--namespace', '--kubeconfig', '--cluster', '--user', '--as', '--as-group', '--token', '-s', '--server',
  '-f', '--file', '-p', '--project-name', '--env-file', '--project-directory', '--profile', '--ansi', '--progress',
]);
const CONTAINER_GROUP_PREFIXES: ReadonlySet<string> = new Set(['compose', 'container', 'service', 'stack', 'pod']);
const WSL_PREFIX_VALUE_FLAGS: ReadonlySet<string> = new Set(['-d', '--distribution', '-u', '--user', '--cd', '--shell-type']);

function findContainerLogsStartIndex(args: readonly string[]): number {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === undefined || a === '--') return -1;
    if (a.startsWith('-')) {
      const eq = a.indexOf('=');
      const key = (eq === -1 ? a : a.slice(0, eq)).toLowerCase();
      if (eq === -1 && CONTAINER_GLOBAL_VALUE_FLAGS.has(key)) i += 1;
      continue;
    }
    const low = a.toLowerCase();
    if (CONTAINER_GROUP_PREFIXES.has(low)) continue;
    return low === 'logs' ? i + 1 : -1;
  }
  return -1;
}

function isContainerLogsFollow(args: readonly string[]): boolean {
  const startIdx = findContainerLogsStartIndex(args);
  if (startIdx === -1) return false;
  let activeFollow = false;
  for (let i = startIdx; i < args.length; i++) {
    const a = args[i];
    if (a === undefined || a === '--') break;
    const eq = a.indexOf('=');
    const key = (eq === -1 ? a : a.slice(0, eq)).toLowerCase();
    const val = eq === -1 ? undefined : a.slice(eq + 1).toLowerCase();
    if (key === '--follow' || key === '-f') {
      activeFollow = val === undefined || !FALSY_BOOL_VALS.has(val);
      continue;
    }
    if (eq === -1 && CONTAINER_LOGS_VALUE_FLAGS.has(key)) { i += 1; continue; }
    if (!a.startsWith('--') && a.startsWith('-') && eq === -1) {
      const cluster = parseShortOptionCluster(a, CONTAINER_LOGS_SHORT_VAL_CHARS);
      if (cluster !== null) {
        if (cluster.prefixFlags.some((c) => c.toLowerCase() === 'f') || cluster.terminalChar.toLowerCase() === 'f') {
          activeFollow = true;
        }
        if (CONTAINER_LOGS_SHORT_VAL_CHARS.has(cluster.terminalChar) && cluster.attachedValue === undefined) {
          i += 1;
        }
      }
    }
  }
  return activeFollow;
}

function hasActiveNodeWatchFlag(base: string, args: readonly string[]): boolean {
  if (base !== 'node') return args.some(isActiveWatchLongFlag);
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === undefined || a === '--') return false;
    if (isActiveWatchLongFlag(a)) return true;
    if (!a.startsWith('-')) return false;
    const eq = a.indexOf('=');
    const rawKey = eq === -1 ? a : a.slice(0, eq);
    const normKey = normalizeLongFlag(rawKey);
    if (eq === -1 && (NODE_VALUE_FLAGS.has(rawKey) || NODE_VALUE_FLAGS.has(normKey) || rawKey === '-e' || rawKey === '-p' || normKey === '--eval' || normKey === '--print' || isNodeShortEvalCluster(rawKey))) {
      i += 1;
    }
  }
  return false;
}

function isBunOrDenoRepl(args: readonly string[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === undefined || a === '--') return false;
    if (a.startsWith('-')) {
      const eq = a.indexOf('=');
      const rawKey = eq === -1 ? a : a.slice(0, eq);
      const normKey = normalizeLongFlag(rawKey);
      if (eq === -1 && (rawKey === '-c' || NODE_VALUE_FLAGS.has(rawKey) || NODE_VALUE_FLAGS.has(normKey))) i += 1;
      continue;
    }
    return a.toLowerCase() === 'repl';
  }
  return false;
}

function isTsxOrVitestWatch(base: string, args: readonly string[]): boolean {
  if (base !== 'tsx' && base !== 'vitest') return false;
  let checkedSubcmd = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === undefined || a === '--') break;
    if (isActiveWatchLongFlag(a)) return true;
    if (a.startsWith('-')) {
      const eq = a.indexOf('=');
      const normKey = normalizeLongFlag(eq === -1 ? a : a.slice(0, eq));
      if (eq === -1 && (a === '-c' || NODE_VALUE_FLAGS.has(a) || NODE_VALUE_FLAGS.has(normKey))) i += 1;
      continue;
    }
    if (!checkedSubcmd) {
      checkedSubcmd = true;
      if (a.toLowerCase() === 'watch') return true;
    }
  }
  return false;
}

function isPm2Interactive(args: readonly string[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === undefined || a === '--') return false;
    if (a.startsWith('-')) {
      if (!a.includes('=') && PM2_VALUE_FLAGS.has(a)) i += 1;
      continue;
    }
    return PM2_INTERACTIVE_SUBCMDS.has(a.toLowerCase());
  }
  return false;
}

function isInlineShellInvocation(inv: BodyInvocation): boolean {
  const { base, args } = inv;
  if (POSIX_SHELL_BASES.has(base)) return parsePosixShellInvocation(args).sawInlineC;
  if (PWSH_BASES.has(base)) return parsePwshShellInvocation(args).kind === 'inline-cmd';
  if (base === 'cmd') {
    return args.some((a) => {
      const sw = parseCmdExeSwitchArg(a);
      return sw !== null && sw.kind === 'c';
    });
  }
  if (base === 'wsl') {
    for (let i = 0; i < args.length; i++) {
      const raw = args[i];
      if (raw === undefined || raw === '--') return false;
      const low = raw.toLowerCase();
      if (low === '-c' || low === '-command' || low === '/c' || low === '/r' || low === '-e' || low === '--exec') return true;
      if (parseCmdExeSwitchArg(raw)?.kind === 'c') return true;
      if (!raw.startsWith('-')) return false;
      if (!raw.includes('=') && WSL_PREFIX_VALUE_FLAGS.has(low)) i += 1;
    }
  }
  return false;
}

export function evaluateRuleOnInvocations(invocations: readonly BodyInvocation[], body: string, ruleId: ShellBodyRuleId): boolean {
  switch (ruleId) {
    case 'watch':
      return invocations.some((inv) => inv.base === 'watch');
    case 'tail-follow':
      return invocations.some((inv) => inv.base === 'tail' && hasTailFollowFlag(inv.args));
    case 'journalctl-follow':
      return invocations.some((inv) => inv.base === 'journalctl' && hasJournalctlFollowFlag(inv.args));
    case 'docker-logs-follow':
      return invocations.some((inv) => CONTAINER_CLI_BASES.has(inv.base) && isContainerLogsFollow(inv.args));
    case 'node-watch':
      return invocations.some((inv) => NODE_WATCH_BASES.has(inv.base) && hasActiveNodeWatchFlag(inv.base, inv.args));
    case 'watch-tool':
      return invocations.some((inv) => inv.base === 'nodemon' || inv.base === 'ts-node-dev');
    case 'tsx-watch':
      return invocations.some((inv) => {
        if (isTsxOrVitestWatch(inv.base, inv.args)) return true;
        const pm = getCachedPmDelegation(inv);
        return pm !== null && isTsxOrVitestWatch(pm.base, pm.args);
      });
    case 'pm2-interactive':
      return invocations.some((inv) => {
        if (inv.base === 'pm2' && isPm2Interactive(inv.args)) return true;
        const pm = getCachedPmDelegation(inv);
        return pm !== null && pm.base === 'pm2' && isPm2Interactive(pm.args);
      });
    case 'bun-repl':
      return invocations.some((inv) => (inv.base === 'bun' || inv.base === 'deno') && isBunOrDenoRepl(inv.args));
    case 'cmd-pause':
      return invocations.some((inv) => inv.base === 'pause');
    case 'pwsh-no-exit':
      return invocations.some((inv) => PWSH_BASES.has(inv.base) && parsePwshShellInvocation(inv.args).hasNoExit);
    case 'pwsh-ui':
      return invocations.some((inv) => PWSH_UI_CMDLETS_LOWER.has(inv.base)) || PWSH_UI_TOKEN_RE.test(body);
    case 'inline-shell':
      return invocations.some(isInlineShellInvocation);
    case 'implicit-pwsh':
      return invocations.some((inv) => PWSH_BASES.has(inv.base) && parsePwshShellInvocation(inv.args).kind === 'implicit-cmd');
  }
}

export function createRuleMatcher(ruleId: ShellBodyRuleId): ShellBodyMatcher {
  return {
    test(body: string): boolean {
      const invocations = collectBodyInvocations(body);
      return evaluateRuleOnInvocations(invocations, body, ruleId);
    },
    exec(body: string): ShellBodyMatchExecResult | null {
      const invocations = collectBodyInvocations(body);
      return evaluateRuleOnInvocations(invocations, body, ruleId)
        ? [body, '', '', undefined, undefined]
        : null;
    },
  };
}

export function createInteractiveMatcher(replBaseSet: ReadonlySet<string>): ShellBodyMatcher {
  return {
    test(body: string): boolean {
      return findInteractiveFlagInInvocations(collectBodyInvocations(body), replBaseSet) !== null;
    },
    exec(body: string): ShellBodyMatchExecResult | null {
      const hit = findInteractiveFlagInInvocations(collectBodyInvocations(body), replBaseSet);
      return hit !== null ? [hit, '', '', hit, undefined] : null;
    },
  };
}

const INTERACTIVE_SHORT_I_FAST_RE = /(?:^|[\s;|&(])-[a-zA-Z]*i/;
const INTERACTIVE_LONG_FAST_RE = /--(?:interactive|inspect|debug[_-]port)|(?:-[a-zA-Z]*m|\b)pdb\b/i;
const NODE_INSPECT_FAST_RE = /\binspect\b/i;
const INVOCATION_PM_CACHE = new WeakMap<BodyInvocation, PmDelegationResult | null>();

function getCachedPmDelegation(inv: BodyInvocation): PmDelegationResult | null {
  let cached = INVOCATION_PM_CACHE.get(inv);
  if (cached !== undefined) return cached;
  cached = PM_WRAPPER_BASES.has(inv.base) ? inspectPmWrapperTokens(inv.base, inv.args, true) : null;
  INVOCATION_PM_CACHE.set(inv, cached);
  return cached;
}

export function findInteractiveOrInspectInBody(body: string, replBaseSet: ReadonlySet<string>, isPwsh = false, resolveInvocations: (text: string, pwsh: boolean) => readonly BodyInvocation[] = collectBodyInvocations): string | null {
  const checkFlag = INTERACTIVE_SHORT_I_FAST_RE.test(body) || INTERACTIVE_LONG_FAST_RE.test(body);
  const checkInspect = NODE_INSPECT_FAST_RE.test(body);
  if (!checkFlag && !checkInspect) return null;
  const invocations = resolveInvocations(body, isPwsh);
  const hit = (checkFlag ? findInteractiveFlagInInvocations(invocations, replBaseSet) : null) ?? (checkInspect ? findNodeInspectSubcmdInInvocations(invocations) : null);
  return hit !== null ? hit.toLowerCase() : null;
}

export function findTriggeredShellBodyRule<T extends { readonly ruleId: ShellBodyRuleId; readonly fastRe?: RegExp; readonly secondFastRe?: RegExp; readonly nonWslOnly?: boolean }>(watchBody: string, rules: readonly T[], isWslTarget: boolean, isPwsh = false, resolveInvocations: (text: string, pwsh: boolean) => readonly BodyInvocation[] = collectBodyInvocations): T | null {
  let invocations: readonly BodyInvocation[] | undefined;
  for (const rule of rules) {
    if ((rule.nonWslOnly === true && isWslTarget) || (rule.fastRe !== undefined && !rule.fastRe.test(watchBody)) || (rule.secondFastRe !== undefined && !rule.secondFastRe.test(watchBody))) continue;
    if (rule.ruleId === 'pwsh-ui' && PWSH_UI_TOKEN_RE.test(watchBody)) return rule;
    invocations ??= resolveInvocations(watchBody, isPwsh);
    if (evaluateRuleOnInvocations(invocations, watchBody, rule.ruleId)) return rule;
  }
  return null;
}

export function createNodeInspectSubcmdMatcher(): ShellBodyMatcher {
  return {
    test: (body: string): boolean => findNodeInspectSubcmdInInvocations(collectBodyInvocations(body)) !== null,
    exec(body: string): ShellBodyMatchExecResult | null { const hit = findNodeInspectSubcmdInInvocations(collectBodyInvocations(body)); return hit !== null ? [hit, '', '', hit, undefined] : null; },
  };
}
