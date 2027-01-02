// @ts-nocheck
/** [INTENT]: Pure typed command-safety evaluators using `ShellBodyRuleId` switch dispatch and `ReadonlySet` lookups over `BodyInvocation` objects. */
import {
  findInteractiveFlagInInvocations,
  findNodeInspectSubcmdInInvocations,
  getCachedPmDelegation,
  isPrePositionalWatchHelp,
  normalizeLongFlag,
} from './repl-inspect-evaluators.js';
export { findInteractiveFlagInInvocations, findNodeInspectSubcmdInInvocations };
import { PM2_VALUE_FLAGS, PM_WRAPPER_BASES, POSIX_SHELL_BASE_SET as POSIX_SHELL_BASES, WSL_SESSION_VALUE_FLAG_SET, charSetFrom } from '../argv/tool-specs.js';
import { CONTAINER_GLOBAL_VALUE_FLAGS } from './container-global-flags.js';
import { parseShortOptionCluster } from '../argv/argv-scanner.js';
import { parseCmdExeSwitchArg } from '../path-convert.js';
import { NODE_VALUE_FLAGS, inspectJsShortCluster, isNodeShortEvalCluster } from './repl-runtime-parsers.js';
import {
  type BodyInvocation,
  collectBodyInvocations,
  parsePosixShellInvocation,
  parsePwshShellInvocation,
} from './repl-shell-wrapper-peeler.js';
import { hasJournalctlFollowFlag, hasTailFollowFlag } from './utils.js';
import { buildNonCodeSpans } from '../quote-spans.js';
import { POSIX_SHELL_SPAN_OPTS, PWSH_SHELL_SPAN_OPTS } from './repl-ansi-c-decoder.js';
import { extractDoubleQuotedCommandSubstitutions } from '../shell-ir/shell-subst.js';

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

const PWSH_BASES: ReadonlySet<string> = new Set(['pwsh', 'powershell']);
const CONTAINER_CLI_BASES: ReadonlySet<string> = new Set(['docker', 'docker-compose', 'podman', 'podman-compose', 'kubectl']);
const CONTAINER_LOGS_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-n', '--tail', '--since', '--until', '-c', '--container', '-l', '--selector', '--limit-bytes',
]);
const CONTAINER_LOGS_SHORT_VAL_CHARS: ReadonlySet<string> = charSetFrom('ncl');
const FALSY_BOOL_VALS: ReadonlySet<string> = new Set(['false', '0', 'no', 'off']);

const NODE_WATCH_BASES: ReadonlySet<string> = new Set([
  'node', 'deno', 'tsx', 'vitest', 'jest', ...PM_WRAPPER_BASES,
]);
const PM2_INTERACTIVE_SUBCMDS: ReadonlySet<string> = new Set(['logs', 'monit', 'dash']);
const PWSH_UI_CMDLETS_LOWER: ReadonlySet<string> = new Set([
  'get-credential', 'show-command', 'out-gridview', 'read-host', 'promptforchoice',
]);
const PWSH_PROMPT_FOR_CHOICE_RE = /\.PromptForChoice\b/i;
const PWSH_UI_STMT_RE = /(?:^|[;&|({=]|\b(?:return|throw|exit))\s*(?:\$[A-Za-z_]\w*\s*=\s*)?(?:Get-Credential|Show-Command|Out-GridView|Read-Host)\b/i;

function isActiveWatchLongFlag(rawArg: string): boolean {
  if (!rawArg.startsWith('--')) return false;
  const eq = rawArg.indexOf('=');
  const normKey = normalizeLongFlag(eq === -1 ? rawArg : rawArg.slice(0, eq));
  if (normKey !== '--watch' && normKey !== '--watch-path' && normKey !== '--watch-hmr' && normKey !== '--watchall' && normKey !== '--hot') {
    return false;
  }
  if (eq === -1) return true;
  return !FALSY_BOOL_VALS.has(rawArg.slice(eq + 1).toLowerCase());
}

const CONTAINER_GROUP_PREFIXES: ReadonlySet<string> = new Set(['compose', 'container', 'service', 'stack', 'pod']);
const WSL_PREFIX_VALUE_FLAGS: ReadonlySet<string> = WSL_SESSION_VALUE_FLAG_SET;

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
    if (!a.startsWith('-')) continue;
    const eq = a.indexOf('=');
    const key = (eq === -1 ? a : a.slice(0, eq)).toLowerCase();
    if (key === '--follow' || key === '-f') {
      activeFollow = eq === -1 || !FALSY_BOOL_VALS.has(a.slice(eq + 1).toLowerCase());
      continue;
    }
    if (eq === -1 && CONTAINER_LOGS_VALUE_FLAGS.has(key)) { i += 1; continue; }
    if (!a.startsWith('--') && a.startsWith('-') && eq === -1) {
      const cluster = parseShortOptionCluster(a, CONTAINER_LOGS_SHORT_VAL_CHARS);
      if (cluster !== null) {
        if (cluster.prefixFlags.some((c) => c === 'f') || cluster.terminalChar === 'f') {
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
  // [INVARIANT]: Exclude 'bun' so it falls through to the sawPos '--' guard below (allowing 'bun -- --watch' while catching 'bun <pos> -- --watch').
  if ((PM_WRAPPER_BASES.has(base) && base !== 'bun') || base === 'vitest' || base === 'jest') {
    for (const a of args) {
      if (a === '--') continue;
      if (isActiveWatchLongFlag(a)) return true;
    }
    return false;
  }
  if (base !== 'node') {
    let sawPos = false;
    let pastDoubleDash = false;
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if (a === undefined) break;
      if (a === '--') {
        if (base !== 'bun' || !sawPos) return false;
        pastDoubleDash = true;
        continue;
      }
      if (isActiveWatchLongFlag(a)) return true;
      if (pastDoubleDash) continue;
      if (!a.startsWith('-')) {
        sawPos = true;
        continue;
      }
      if (!a.includes('=')) {
        const normKey = normalizeLongFlag(a);
        if (NODE_VALUE_FLAGS.has(a) || NODE_VALUE_FLAGS.has(normKey) || ((base === 'bun' || base === 'deno') && a === '-c') || a === '-e' || a === '-p' || normKey === '--eval' || normKey === '--print' || isNodeShortEvalCluster(a, base === 'bun' || base === 'deno')) {
          i += 1;
        }
      }
    }
    return false;
  }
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

/**
 * [INTENT]: Classify `bun`/`deno` `repl` invocations while exempting bare `-h`/`-V`/`--help`/`--version` flags.
 * [INVARIANT]: Stops at `--`, returns `false` on bare help/version flags before or after `repl`, restricts eval-flag exits to `!sawRepl`, and skips value-flag operands in both phases.
 */
export function isBunOrDenoRepl(args: readonly string[]): boolean {
  let sawRepl = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === undefined || a === '--') break;
    if (a.startsWith('-')) {
      const eq = a.indexOf('=');
      const rawKey = eq === -1 ? a : a.slice(0, eq);
      const normKey = rawKey.startsWith('--') ? normalizeLongFlag(rawKey) : rawKey;
      if (eq === -1 && (rawKey === '-h' || rawKey === '-V' || normKey === '--help' || normKey === '--version')) {
        return false;
      }
      const shortCluster = eq === -1 ? inspectJsShortCluster(rawKey, true) : null;
      if (!sawRepl && (rawKey === '-e' || rawKey === '-p' || normKey === '--eval' || normKey === '--print' || shortCluster?.hasEval === true)) {
        return false;
      }
      if (eq === -1 && (rawKey === '-c' || shortCluster?.consumesNext === true || NODE_VALUE_FLAGS.has(rawKey) || NODE_VALUE_FLAGS.has(normKey))) {
        i += 1;
      }
      continue;
    }
    if (!sawRepl) {
      if (a.toLowerCase() !== 'repl') return false;
      sawRepl = true;
    }
  }
  return sawRepl;
}

function isTsxOrVitestWatch(base: string, args: readonly string[]): boolean {
  if (base !== 'tsx' && base !== 'vitest') return false;
  let checkedSubcmd = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === undefined) break;
    if (a === '--') {
      return base === 'vitest' && args.slice(i + 1).some(isActiveWatchLongFlag);
    }
    if (isActiveWatchLongFlag(a)) return true;
    if (a.startsWith('-')) {
      if (!a.includes('=')) {
        const normKey = normalizeLongFlag(a);
        if ((base === 'vitest' && a === '-c') || a === '-e' || a === '-p' || normKey === '--eval' || normKey === '--print' || NODE_VALUE_FLAGS.has(a) || NODE_VALUE_FLAGS.has(normKey)) i += 1;
      }
      continue;
    }
    if (!checkedSubcmd) {
      checkedSubcmd = true;
      if (a.toLowerCase() === 'watch') return true;
      if (base === 'tsx') return false;
    }
  }
  return false;
}

function isPm2Interactive(args: readonly string[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === undefined || a === '--') return false;
    if (a === '-h' || a === '--help') return false;
    if (a.startsWith('-')) {
      if (!a.includes('=') && PM2_VALUE_FLAGS.has(a)) i += 1;
      continue;
    }
    const sub = a.toLowerCase();
    if (!PM2_INTERACTIVE_SUBCMDS.has(sub)) return false;
    for (let j = i + 1; j < args.length; j++) {
      const b = args[j];
      if (b === undefined || b === '--') break;
      if (b === '-h' || b === '--help') return false;
      if (sub === 'logs' && b === '--nostream') return false;
      if (b.startsWith('-') && !b.includes('=') && PM2_VALUE_FLAGS.has(b)) j += 1;
    }
    return true;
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

function maskNonCodeSpansForPwshUi(body: string, isPwsh: boolean): string {
  const spans = buildNonCodeSpans(body, isPwsh ? PWSH_SHELL_SPAN_OPTS : POSIX_SHELL_SPAN_OPTS);
  if (spans.length === 0) return body;
  let out = '';
  let last = 0;
  for (const s of spans) {
    out += body.slice(last, s.start) + ' ';
    // [INVARIANT]: Preserve executable `$(...)` subexpressions inside double-quoted strings so `$($Host.UI.PromptForChoice(...))` cannot hide behind span masking.
    if (body[s.start] === '"' && s.end - s.start > 3) {
      const inner = body.slice(s.start + 1, s.end - 1);
      const subs = extractDoubleQuotedCommandSubstitutions(inner, isPwsh, false);
      if (subs.length > 0) out += subs.join(' ; ') + ' ';
    }
    last = s.end;
  }
  return out + body.slice(last);
}

export function evaluateRuleOnInvocations(invocations: readonly BodyInvocation[], body: string, ruleId: ShellBodyRuleId, isPwsh = false): boolean {
  switch (ruleId) {
    case 'watch':
      return invocations.some((inv) => inv.base === 'watch' && !isPrePositionalWatchHelp(inv.args));
    case 'tail-follow':
      return invocations.some((inv) => inv.base === 'tail' && hasTailFollowFlag(inv.args));
    case 'journalctl-follow':
      return invocations.some((inv) => inv.base === 'journalctl' && hasJournalctlFollowFlag(inv.args));
    case 'docker-logs-follow':
      return invocations.some((inv) => CONTAINER_CLI_BASES.has(inv.base) && isContainerLogsFollow(inv.args));
    case 'node-watch':
      return invocations.some((inv) => NODE_WATCH_BASES.has(inv.base) && hasActiveNodeWatchFlag(inv.base, inv.args));
    case 'watch-tool':
      return invocations.some((inv) => (inv.base === 'nodemon' || inv.base === 'ts-node-dev') && !isPrePositionalWatchHelp(inv.args));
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
    case 'pwsh-ui': {
      if (invocations.some((inv) => PWSH_UI_CMDLETS_LOWER.has(inv.base))) return true;
      const codeOnly = (PWSH_PROMPT_FOR_CHOICE_RE.test(body) || PWSH_UI_STMT_RE.test(body))
        ? maskNonCodeSpansForPwshUi(body, isPwsh)
        : '';
      return codeOnly.length > 0 && (PWSH_PROMPT_FOR_CHOICE_RE.test(codeOnly) || PWSH_UI_STMT_RE.test(codeOnly));
    }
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

const INTERACTIVE_SHORT_I_FAST_RE = /(?:^|[\s;|&('"\\{`])-[a-hj-zA-Z]*i/;
const INTERACTIVE_LONG_FAST_RE = /--(?:interactive|inspect|debug[_-]port)|(?:-[a-zA-Z]*m|\b)pdb\b/i;
const NODE_INSPECT_FAST_RE = /\binspect\b/i;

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
    invocations ??= resolveInvocations(watchBody, isPwsh);
    if (evaluateRuleOnInvocations(invocations, watchBody, rule.ruleId, isPwsh)) return rule;
  }
  return null;
}

export function createNodeInspectSubcmdMatcher(): ShellBodyMatcher {
  return {
    test: (body: string): boolean => findNodeInspectSubcmdInInvocations(collectBodyInvocations(body)) !== null,
    exec(body: string): ShellBodyMatchExecResult | null { const hit = findNodeInspectSubcmdInInvocations(collectBodyInvocations(body)); return hit !== null ? [hit, '', '', hit, undefined] : null; },
  };
}
