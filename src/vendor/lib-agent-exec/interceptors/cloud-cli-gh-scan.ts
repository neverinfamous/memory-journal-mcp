// @ts-nocheck
/**
 * [INTENT]: `gh` CLI invocation scanner, short-cluster classifier, `--json`/`--jq` detector,
 * and PowerShell-split `gh api` placeholder reassembler.
 */
import { GH_VALUE_FLAGS, isGhBooleanOverlap, isGhHomepageShortFlag, isGhSubcmdValueShortFlag, scanGhShortCluster } from './cloud-cli-gh.js';
import { ANSI_RESET, ANSI_WARN, sanitizeBannerToken } from '../ansi.js';

export interface GhInvocationScan {
  posArgs: string[];
  hasHelp: boolean;
  hasWeb: boolean;
  ddIdx: number;
  sawJson: boolean;
  sawJq: boolean;
  needsJsonOrJqNorm: boolean;
}

const GH_JSON_WS_RE = /\s/;
const GH_API_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-X', '--method', '-H', '--header', '-f', '--raw-field', '-F', '--field',
  '-q', '--jq', '-t', '--template', '--input', '--cache', '--hostname', '-p', '--preview',
]);
const GH_API_PLACEHOLDERS: ReadonlySet<string> = new Set(['owner', 'repo', 'branch']);

function scanGhClusterFlags(
  arg: string,
  posArgs: readonly string[],
  isRepoHomeNow: boolean,
  isRunListNow: boolean,
  state: { hasHelp: boolean; hasWeb: boolean; sawJq: boolean; sawEarlyShortH: boolean; sawEarlyW: boolean },
): { matched: true; consumesNext: boolean; lastIsJq: boolean } | { matched: false } {
  const needFlags = !arg.startsWith('--') && arg.length >= 3 && (arg.includes('h') || arg.includes('w') || arg.includes('q'));
  const cluster = scanGhShortCluster(arg, posArgs, needFlags);
  if (cluster === null) return { matched: false };
  let lastIsJq = false;
  if (needFlags) {
    if (cluster.flags.includes('-h')) {
      if (posArgs.length >= 2) { if (!isRepoHomeNow) state.hasHelp = true; }
      else state.sawEarlyShortH = true;
    }
    if (cluster.flags.includes('-w')) {
      if (posArgs.length >= 2) { if (!isRunListNow) state.hasWeb = true; }
      else state.sawEarlyW = true;
    }
    if (cluster.flags.includes('-q')) state.sawJq = true;
    lastIsJq = cluster.flags[cluster.flags.length - 1] === '-q';
  }
  return { matched: true, consumesNext: cluster.consumesNext, lastIsJq };
}

function checkGhWebOption(
  arg: string,
  posLen: number,
  isRunListNow: boolean,
  state: { hasWeb: boolean; sawEarlyW: boolean },
): void {
  if (arg === '--web') { state.hasWeb = true; return; }
  if (arg === '-w') {
    if (posLen >= 2) { if (!isRunListNow) state.hasWeb = true; }
    else state.sawEarlyW = true;
    return;
  }
  if (!arg.includes('=')) return;
  const lowArg = arg.toLowerCase();
  if (lowArg.startsWith('--web=') && lowArg !== '--web=false' && lowArg !== '--web=0') { state.hasWeb = true; return; }
  if (arg.startsWith('-w=') && lowArg !== '-w=false' && lowArg !== '-w=0') {
    if (posLen >= 2) { if (!isRunListNow) state.hasWeb = true; }
    else state.sawEarlyW = true;
  }
}

function jsonValNeedsNorm(val: string): boolean {
  return val.length === 0 || val.startsWith(',') || val.endsWith(',') || val.includes(',,') || GH_JSON_WS_RE.test(val);
}

function recordGhJsonOrJqFlag(
  arg: string,
  args: readonly string[],
  i: number,
  state: { sawJson: boolean; sawJq: boolean; needsJsonOrJqNorm: boolean },
): void {
  if (arg === '--json') {
    state.sawJson = true;
    const next = args[i + 1];
    const next2 = args[i + 2];
    if (next !== undefined && (jsonValNeedsNorm(next) || (next2 !== undefined && next2 !== '--' && !next2.startsWith('-') && !next.includes(',')))) {
      state.needsJsonOrJqNorm = true;
    }
    return;
  }
  if (arg.startsWith('--json=')) {
    state.sawJson = true;
    const val = arg.slice(7);
    const next = args[i + 1];
    if (jsonValNeedsNorm(val) || (next !== undefined && next !== '--' && !next.startsWith('-') && !val.includes(','))) {
      state.needsJsonOrJqNorm = true;
    }
    return;
  }
  if (arg === '--jq' || arg === '-q') {
    state.sawJq = true;
    if ((args[i + 1] ?? '').includes('\\"')) state.needsJsonOrJqNorm = true;
  } else if (arg.startsWith('--jq=') || arg.startsWith('-q=')) {
    state.sawJq = true;
    if (arg.includes('\\"')) state.needsJsonOrJqNorm = true;
  }
}

export function scanGhInvocation(args: readonly string[]): GhInvocationScan {
  const posArgs: string[] = [];
  const state = { hasHelp: false, hasWeb: false, sawJson: false, sawJq: false, needsJsonOrJqNorm: false, sawEarlyShortH: false, sawEarlyW: false };
  let ddIdx = -1;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === undefined) continue;
    if (arg === '--') { ddIdx = i; posArgs.push(...args.slice(i + 1)); break; }
    if (!arg.startsWith('-')) { posArgs.push(arg); continue; }
    if (arg === '--help') return { posArgs, ...state, hasHelp: true, ddIdx };
    const isRepoHomeNow = isGhHomepageShortFlag('-h', posArgs);
    const isRunListNow = posArgs[0] === 'run' && posArgs[1] === 'list';
    // [INVARIANT]: Defer -h/-w classification until both subcommand tokens are collected (e.g., `gh repo create -h <url>`, `gh run list -w`).
    if (arg === '-h') {
      if (posArgs.length < 2) { state.sawEarlyShortH = true; continue; }
      if (!isRepoHomeNow) return { posArgs, ...state, hasHelp: true, ddIdx };
      if (i + 1 < args.length && !(args[i + 1] ?? '').startsWith('-')) i++;
      continue;
    }
    recordGhJsonOrJqFlag(arg, args, i, state);
    checkGhWebOption(arg, posArgs.length, isRunListNow, state);
    if (!arg.startsWith('--') && arg.length >= 3) {
      const clusterStep = scanGhClusterFlags(arg, posArgs, isRepoHomeNow, isRunListNow, state);
      if (clusterStep.matched) {
        if (state.hasHelp) return { posArgs, ...state, ddIdx };
        if (clusterStep.consumesNext && i + 1 < args.length) {
          state.needsJsonOrJqNorm = state.needsJsonOrJqNorm || (clusterStep.lastIsJq && (args[i + 1] ?? '').includes('\\"'));
          i++;
        }
        continue;
      }
    }
    if (isRunListNow && arg === '-w' && !(args[i + 1] ?? '').startsWith('-')) { i++; continue; }
    const isSubcmdFile = isGhSubcmdValueShortFlag(arg, posArgs);
    if (!isGhBooleanOverlap(arg, posArgs) && (GH_VALUE_FLAGS.has(arg) || isSubcmdFile) && i + 1 < args.length) {
      i++;
    }
  }
  const finalRepoHome = posArgs[0] === 'repo' && (posArgs[1] === 'create' || posArgs[1] === 'edit');
  const finalRunList = posArgs[0] === 'run' && posArgs[1] === 'list';
  if (state.sawEarlyShortH && !finalRepoHome) state.hasHelp = true;
  if (state.sawEarlyW && !finalRunList) state.hasWeb = true;
  return { posArgs, hasHelp: state.hasHelp, hasWeb: state.hasWeb, ddIdx, sawJson: state.sawJson, sawJq: state.sawJq, needsJsonOrJqNorm: state.needsJsonOrJqNorm };
}

/**
 * [INTENT]: Windows PowerShell treats unquoted `{owner}`/`{repo}`/`{branch}` as ScriptBlocks, splitting
 * `gh api repos/{owner}/{repo}/rulesets` into `["api", "repos/", "owner", "/", "repo", "/rulesets"]`.
 * Reassemble those fragments transparently so standard `gh api` paths succeed without quoting friction.
 */
export function healFragmentedGhApiPlaceholders(args: string[], onSync?: () => void): boolean {
  const ddIdx = args.indexOf('--');
  const limit = ddIdx === -1 ? args.length : ddIdx;
  let apiIdx = -1;
  for (let i = 0; i < limit; i++) {
    const tok = args[i];
    if (tok === undefined) continue;
    if (tok.startsWith('-')) {
      if (!tok.includes('=') && GH_VALUE_FLAGS.has(tok) && i + 1 < limit) i++;
      continue;
    }
    if (tok === 'api') apiIdx = i;
    break;
  }
  if (apiIdx === -1) return false;
  for (let i = apiIdx + 1; i < limit; i++) {
    const tok = args[i];
    if (tok === undefined) continue;
    if (tok.startsWith('-')) {
      if (!tok.includes('=') && GH_API_VALUE_FLAGS.has(tok) && i + 1 < limit) i++;
      continue;
    }
    if (!tok.endsWith('/') || i + 1 >= limit) return false;
    const firstPh = (args[i + 1] ?? '').trim();
    if (!GH_API_PLACEHOLDERS.has(firstPh)) return false;
    let merged = `${tok}{${firstPh}}`;
    let endIdx = i + 1;
    while (endIdx + 1 < limit) {
      const next = args[endIdx + 1];
      if (next === undefined) break;
      if (next.startsWith('/') && next.endsWith('/') && endIdx + 2 < limit) {
        const nextPh = (args[endIdx + 2] ?? '').trim();
        if (GH_API_PLACEHOLDERS.has(nextPh)) {
          merged += `${next}{${nextPh}}`;
          endIdx += 2;
          continue;
        }
      }
      if ((next.startsWith('/') || next.startsWith('?')) && !next.startsWith('//')) {
        merged += next;
        endIdx += 1;
      }
      break;
    }
    const orig = args.slice(i, endIdx + 1).join(' ');
    args.splice(i, endIdx - i + 1, merged);
    onSync?.();
    console.error(`\n${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: Reassembling PowerShell-split 'gh api' placeholder path '${sanitizeBannerToken(orig)}' to '${sanitizeBannerToken(merged)}'... (Frictionless Recovery)${ANSI_RESET}`);
    return true;
  }
  return false;
}
