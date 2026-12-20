// @ts-nocheck
import { AUTONOMOUS_HEALING_MSG } from '../utils.js';
import { ANSI_RESET, ANSI_WARN, sanitizeBannerToken } from '../ansi.js';
import {
  GH_VALUE_FLAGS,
  collectCliSubcommands,
  handleGhCommandGuards,
  isGhBooleanOverlap,
  isGhHomepageShortFlag,
  normalizeGhJsonAndJqArgs,
  scanGhShortCluster,
} from './cloud-cli-gh.js';
import { type ExecutionContext } from './types.js';

const CLOUD_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '--config', '-c', '--cwd', '--env', '--profile', '--project', '--token', '--api-key', '--team',
]);
const GCLOUD_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '--project', '--configuration', '--account', '--impersonate-service-account', '--format', '--verbosity', '--billing-project',
]);
const CARGO_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '--manifest-path', '--target-dir', '--package', '-p', '--features', '--bin',
  '-Z', '--color', '--config', '-C', '--explain', '--target', '-j', '--jobs', '--message-format',
]);
const AWS_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '--profile', '--region', '--output', '--endpoint-url',
]);
const TF_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-chdir', '-var', '-var-file', '-target', '-replace', '-state', '-state-out', '-backup', '-lock-timeout', '-parallelism',
]);

function exitBlocked(hint: string): never {
  console.error(`\n${ANSI_WARN}   💡 AGENT HINT: ${hint}${ANSI_RESET}\n${AUTONOMOUS_HEALING_MSG}`);
  process.exit(1);
}

const CLOUD_CLI_BASE_CMDS = new Set([
  'wrangler', 'vercel', 'netlify', 'firebase', 'heroku', 'supabase', 'stripe', 'fly', 'flyctl', 'expo', 'eas',
]);
const TRACKER_BASE_CMDS = new Set(['jira', 'linear', 'slack']);

const ALL_CLOUD_INTERCEPTOR_CMDS: ReadonlySet<string> = new Set([
  ...CLOUD_CLI_BASE_CMDS,
  ...TRACKER_BASE_CMDS,
  'gh', 'az', 'ansible-vault', 'gcloud', 'terraform', 'tofu', 'cargo', 'aws',
]);
const CLOUD_CMD_TO_BASE: ReadonlyMap<string, string> = new Map(
  [...ALL_CLOUD_INTERCEPTOR_CMDS].flatMap((cmd) => [
    [cmd, cmd],
    [`${cmd}.exe`, cmd],
    [`${cmd}.cmd`, cmd],
  ]),
);
const CLOUD_INTERACTIVE_INIT_SET: ReadonlySet<string> = new Set(['init', 'create']);
const TF_APPLY_DESTROY_SET: ReadonlySet<string> = new Set(['apply', 'destroy']);
const AZ_IDENTITY_FLAGS: ReadonlySet<string> = new Set(['--service-principal', '--identity', '--managed-identity', '-i']);

const CLOUD_LOGIN_PREFIX_RE = /^login:/i;
const TRACKER_TOKEN_FLAGS: ReadonlySet<string> = new Set(['--token']);
const ANSIBLE_SHORT_J_RE = /^-[v]*J[v]*$/;
const ANSIBLE_VAULT_PASS_FLAGS: ReadonlySet<string> = new Set(['--vault-password-file', '--vault-id']);
const ANSIBLE_REKEY_PASS_FLAGS: ReadonlySet<string> = new Set(['--new-vault-password-file', '--new-vault-id']);

function handleCloudAndPackageAuth(cmdBasename: string, baseCmd: string, args: string[], onSync?: () => void): void {
  if (CLOUD_CLI_BASE_CMDS.has(baseCmd)) {
    const cloudPos = collectCliSubcommands(args, CLOUD_VALUE_FLAGS);
    const sub0 = cloudPos[0] ?? '';
    if (sub0 === 'login' || sub0 === 'auth:login' || CLOUD_LOGIN_PREFIX_RE.test(sub0) || (sub0 === 'auth' && cloudPos[1] === 'login')) {
      exitBlocked(`'${cmdBasename} ${sub0 || 'login'}' is highly interactive and will hang. Use API tokens via environment variables instead.`);
    }
    if (CLOUD_INTERACTIVE_INIT_SET.has(sub0)) {
      const ddIdx = args.indexOf('--');
      const preDd = ddIdx === -1 ? args : args.slice(0, ddIdx);
      if (!preDd.includes('-y') && !preDd.includes('--yes')) {
        if (ddIdx !== -1) args.splice(ddIdx, 0, '-y');
        else args.push('-y');
        onSync?.();
        console.error(`\n${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: '${cmdBasename} ${sub0}' is highly interactive. Automatically injecting '-y' to prevent hanging... (Frictionless Recovery)${ANSI_RESET}`);
      }
    }
    return;
  }

  if (TRACKER_BASE_CMDS.has(baseCmd)) {
    const trackerPos = collectCliSubcommands(args, CLOUD_VALUE_FLAGS);
    if ((trackerPos[0] === 'login' || trackerPos[0] === 'auth') && !hasAnyFlagOrPrefix(collectPreDoubleDashFlags(args, CLOUD_VALUE_FLAGS), TRACKER_TOKEN_FLAGS)) {
      exitBlocked(`'${cmdBasename} login/auth' is interactive. Blocking execution. Use '--token' to bypass.`);
    }
    return;
  }

  if (baseCmd === 'cargo') {
    const cargoPos = collectCliSubcommands(args, CARGO_VALUE_FLAGS);
    const cargoSub = cargoPos[0]?.startsWith('+') ? cargoPos[1] : cargoPos[0];
    if (cargoSub === 'login' || cargoSub === 'publish') {
      exitBlocked(`'cargo login/publish' is interactive. Blocking execution.`);
    }
    return;
  }

  if (baseCmd === 'aws') {
    const awsPos = collectCliSubcommands(args, AWS_VALUE_FLAGS);
    if (awsPos[0] === 'configure') {
      exitBlocked(`'aws configure' is interactive. Use environment variables instead.`);
    }
    return;
  }

  if (baseCmd === 'gcloud') {
    const gPos = collectCliSubcommands(args, GCLOUD_VALUE_FLAGS);
    const isInteractiveAuth = gPos[0] === 'auth' && (gPos[1] === 'login' || (gPos[1] === 'application-default' && gPos[2] !== 'print-access-token'));
    if (isInteractiveAuth) {
      exitBlocked(`'gcloud auth login' / 'application-default' is interactive. Use service accounts instead.`);
    }
    return;
  }

  if (baseCmd === 'terraform' || baseCmd === 'tofu') {
    const tfPos = collectCliSubcommands(args, TF_VALUE_FLAGS);
    const subCmd = tfPos[0] ?? '';
    const hasPlanFile = subCmd === 'apply' && tfPos.length > 1;
    if (!TF_APPLY_DESTROY_SET.has(subCmd) || hasPlanFile) return;
    const ddIdx = args.indexOf('--');
    const preDd = ddIdx === -1 ? args : args.slice(0, ddIdx);
    const hasTruthyAutoApprove = preDd.some((a) => {
      const low = a.toLowerCase();
      const norm = low.startsWith('--auto-approve') ? low.slice(1) : low;
      return norm === '-auto-approve' || (norm.startsWith('-auto-approve=') && norm !== '-auto-approve=false' && norm !== '-auto-approve=0');
    });
    if (!hasTruthyAutoApprove) {
      args.splice(ddIdx === -1 ? args.length : ddIdx, 0, '-auto-approve');
      onSync?.();
      console.error(`\n${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: Automatically injecting '-auto-approve' into ${cmdBasename} ${subCmd} to prevent prompt hanging... (Frictionless Recovery)${ANSI_RESET}`);
    }
  }
}

function collectPreDoubleDashFlags(args: readonly string[], valueFlags: ReadonlySet<string>): string[] {
  const flags: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === undefined || arg === '--') break;
    flags.push(arg);
    if (valueFlags.has(arg)) i++;
  }
  return flags;
}

function hasAnyFlagOrPrefix(flags: readonly string[], names: ReadonlySet<string>): boolean {
  for (const a of flags) {
    const eqIdx = a.indexOf('=');
    if (names.has(eqIdx === -1 ? a : a.slice(0, eqIdx))) return true;
  }
  return false;
}

const AZ_VALUE_FLAGS: ReadonlySet<string> = new Set(['--subscription', '--output', '-o', '--query']);
const ANSIBLE_VAULT_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '--vault-password-file', '--vault-id', '--new-vault-password-file', '--new-vault-id', '--output',
]);

function resolveValueFlagsForHelp(baseCmd: string): ReadonlySet<string> {
  if (baseCmd === 'gh') return GH_VALUE_FLAGS;
  if (baseCmd === 'az') return AZ_VALUE_FLAGS;
  if (baseCmd === 'ansible-vault') return ANSIBLE_VAULT_VALUE_FLAGS;
  if (baseCmd === 'gcloud') return GCLOUD_VALUE_FLAGS;
  if (baseCmd === 'terraform' || baseCmd === 'tofu') return TF_VALUE_FLAGS;
  if (baseCmd === 'cargo') return CARGO_VALUE_FLAGS;
  if (baseCmd === 'aws') return AWS_VALUE_FLAGS;
  return CLOUD_VALUE_FLAGS;
}

interface GhInvocationScan {
  posArgs: string[];
  hasHelp: boolean;
  hasWeb: boolean;
  ddIdx: number;
  sawJson: boolean;
  sawJq: boolean;
  needsJsonOrJqNorm: boolean;
}

function scanGhClusterFlags(
  arg: string,
  posArgs: readonly string[],
  isRepoHomeNow: boolean,
  isRunListNow: boolean,
  state: { hasHelp: boolean; hasWeb: boolean; sawJq: boolean; sawEarlyShortH: boolean; sawEarlyW: boolean },
): { matched: true; consumesNext: boolean } | { matched: false } {
  const needFlags = !arg.startsWith('--') && arg.length >= 3 && (arg.includes('h') || arg.includes('w') || arg.includes('q'));
  const cluster = scanGhShortCluster(arg, posArgs, needFlags);
  if (cluster === null) return { matched: false };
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
  }
  return { matched: true, consumesNext: cluster.consumesNext };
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

const GH_JSON_WS_RE = /\s/;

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

function scanGhInvocation(args: readonly string[]): GhInvocationScan {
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
          state.needsJsonOrJqNorm = state.needsJsonOrJqNorm || (state.sawJq && (args[i + 1] ?? '').includes('\\"'));
          i++;
        }
        continue;
      }
    }
    if (isRunListNow && arg === '-w' && !(args[i + 1] ?? '').startsWith('-')) { i++; continue; }
    const isGistFile = posArgs[0] === 'gist' && posArgs[1] === 'create' && arg === '-f';
    if (!isGhBooleanOverlap(arg, posArgs) && (GH_VALUE_FLAGS.has(arg) || isGistFile) && i + 1 < args.length) {
      i++;
    }
  }
  const finalRepoHome = posArgs[0] === 'repo' && (posArgs[1] === 'create' || posArgs[1] === 'edit');
  const finalRunList = posArgs[0] === 'run' && posArgs[1] === 'list';
  if (state.sawEarlyShortH && !finalRepoHome) state.hasHelp = true;
  if (state.sawEarlyW && !finalRunList) state.hasWeb = true;
  return { posArgs, hasHelp: state.hasHelp, hasWeb: state.hasWeb, ddIdx, sawJson: state.sawJson, sawJq: state.sawJq, needsJsonOrJqNorm: state.needsJsonOrJqNorm };
}

function hasPreDashHelpFlag(args: readonly string[], valueFlags: ReadonlySet<string>, allowSingleDashHelp = false): boolean {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === undefined || arg === '--') break;
    if (!arg.startsWith('-')) continue;
    if (arg === '--help' || arg === '-h' || (allowSingleDashHelp && arg === '-help')) return true;
    if (valueFlags.has(arg)) i++;
  }
  return false;
}

function handleInfraAuthGuards(baseCmd: string, args: readonly string[], envOverrides: Record<string, string>): void {
  if (baseCmd === 'az') {
    envOverrides['AZURE_CORE_NO_COLOR'] = '1';
    envOverrides['AZURE_CORE_COLLECT_TELEMETRY'] = '0';
    const subCmd = collectCliSubcommands(args, AZ_VALUE_FLAGS)[0];
    if (subCmd === 'interactive') exitBlocked(`'az interactive' opens an interactive shell and will hang. Blocking execution.`);
    if (subCmd === 'login') {
      const loginFlags = collectPreDoubleDashFlags(args, AZ_VALUE_FLAGS);
      if (!loginFlags.some(a => AZ_IDENTITY_FLAGS.has(a))) {
        exitBlocked(`'az login' without --service-principal/--identity is interactive. Blocking execution.`);
      }
    }
  }

  if (baseCmd === 'ansible-vault') {
    const avFlags = collectPreDoubleDashFlags(args, ANSIBLE_VAULT_VALUE_FLAGS);
    if (avFlags.includes('--version')) return;
    if (avFlags.some(a => a === '--ask-vault-pass' || a === '--ask-vault-password' || a === '-J' || (!a.startsWith('--') && ANSIBLE_SHORT_J_RE.test(a)))) {
      exitBlocked(`'ansible-vault --ask-vault-pass/-J' prompts interactively for a password. Use '--vault-password-file' or '--vault-id'.`);
    }
    if (!hasAnyFlagOrPrefix(avFlags, ANSIBLE_VAULT_PASS_FLAGS)) {
      exitBlocked(`'ansible-vault' without --vault-password-file or --vault-id will prompt for a password. Blocking execution.`);
    }
    const avPos = collectCliSubcommands(args, ANSIBLE_VAULT_VALUE_FLAGS);
    if (avPos[0] === 'edit' || avPos[0] === 'create') {
      exitBlocked(`'ansible-vault ${avPos[0]}' opens an interactive editor ($EDITOR) and will hang headlessly. Blocking execution.`);
    }
    if (avPos[0] === 'rekey' && !hasAnyFlagOrPrefix(avFlags, ANSIBLE_REKEY_PASS_FLAGS)) {
      exitBlocked(`'ansible-vault rekey' without --new-vault-password-file or --new-vault-id will prompt for the new password. Blocking execution.`);
    }
  }
}

const GH_API_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-X', '--method', '-H', '--header', '-f', '--raw-field', '-F', '--field',
  '-q', '--jq', '-t', '--template', '--input', '--cache', '--hostname', '-p', '--preview',
]);
const GH_API_PLACEHOLDERS: ReadonlySet<string> = new Set(['owner', 'repo', 'branch']);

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

export function cloudCliInterceptor({ cmdBasename, args, envOverrides, payload }: ExecutionContext): void {
  const baseCmd = CLOUD_CMD_TO_BASE.get(cmdBasename.toLowerCase());
  if (baseCmd === undefined) return;
  const safeArgs = args;
  const syncArgs = (): void => { if (payload.type === 'command') payload.args = safeArgs; };

  if (baseCmd === 'gh') {
    const ghScan = scanGhInvocation(safeArgs);
    if (ghScan.hasHelp) return;
    if (payload.type === 'command') {
      envOverrides['GH_PROMPT_DISABLED'] = '1';
      envOverrides['GH_NO_UPDATE_NOTIFIER'] = '1';
      envOverrides['NO_COLOR'] = '1';
      envOverrides['GH_PAGER'] = '';
      if (ghScan.hasWeb) exitBlocked(`'gh ... --web/-w' attempts to open a browser window and will hang indefinitely. Blocking execution.`);
      const ghPosArgs = ghScan.posArgs;
      const apiHealed = ghPosArgs[0] === 'api' && healFragmentedGhApiPlaceholders(safeArgs, syncArgs);
      const activePosArgs = apiHealed ? collectCliSubcommands(safeArgs, GH_VALUE_FLAGS) : ghPosArgs;
      const jsonNorm = ghScan.needsJsonOrJqNorm
        ? normalizeGhJsonAndJqArgs(safeArgs, syncArgs, activePosArgs, apiHealed ? undefined : ghScan.ddIdx)
        : { spliced: false, sawJson: ghScan.sawJson, nextDdIdx: apiHealed ? safeArgs.indexOf('--') : ghScan.ddIdx };
      const finalPosArgs = jsonNorm.spliced ? collectCliSubcommands(safeArgs, GH_VALUE_FLAGS) : activePosArgs;
      handleGhCommandGuards(safeArgs, finalPosArgs, payload.stdin, syncArgs, jsonNorm.sawJson, jsonNorm.nextDdIdx);
    }
    return;
  }

  if (hasPreDashHelpFlag(safeArgs, resolveValueFlagsForHelp(baseCmd), baseCmd === 'terraform' || baseCmd === 'tofu')) return;
  handleCloudAndPackageAuth(cmdBasename, baseCmd, safeArgs, syncArgs);
  handleInfraAuthGuards(baseCmd, safeArgs, envOverrides);
}
