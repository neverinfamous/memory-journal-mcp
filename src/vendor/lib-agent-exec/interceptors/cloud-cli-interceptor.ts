// @ts-nocheck
import { AUTONOMOUS_HEALING_MSG } from '../utils.js';
import {
  GH_VALUE_FLAGS,
  collectCliSubcommands,
  handleGhCommandGuards,
  isGhBooleanOverlap,
  normalizeGhJsonAndJqArgs,
  unpackGhShortCluster,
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
  console.error(`\n   💡 AGENT HINT: ${hint}\n${AUTONOMOUS_HEALING_MSG}`);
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
const TRACKER_TOKEN_FLAGS: readonly string[] = ['--token'];
const ANSIBLE_SHORT_J_RE = /^-[v]*J[v]*$/;
const ANSIBLE_VAULT_PASS_FLAGS: readonly string[] = ['--vault-password-file', '--vault-id'];
const ANSIBLE_REKEY_PASS_FLAGS: readonly string[] = ['--new-vault-password-file', '--new-vault-id'];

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
        console.error(`\n   🛠️ AUTONOMOUS HEALING: '${cmdBasename} ${sub0}' is highly interactive. Automatically injecting '-y' to prevent hanging... (Frictionless Recovery)`);
      }
    }
    return;
  }

  if (TRACKER_BASE_CMDS.has(baseCmd)) {
    const trackerPos = collectCliSubcommands(args, CLOUD_VALUE_FLAGS);
    if ((trackerPos[0] === 'login' || trackerPos[0] === 'auth') && !hasAnyFlagOrPrefix(sliceBeforeDoubleDash(args), TRACKER_TOKEN_FLAGS)) {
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
      return low === '-auto-approve' || (low.startsWith('-auto-approve=') && low !== '-auto-approve=false' && low !== '-auto-approve=0');
    });
    if (!hasTruthyAutoApprove) {
      args.splice(ddIdx === -1 ? args.length : ddIdx, 0, '-auto-approve');
      onSync?.();
      console.error(`\n   🛠️ AUTONOMOUS HEALING: Automatically injecting '-auto-approve' into ${cmdBasename} ${subCmd} to prevent prompt hanging... (Frictionless Recovery)`);
    }
  }
}

function sliceBeforeDoubleDash(args: readonly string[]): readonly string[] {
  const ddIdx = args.indexOf('--');
  return ddIdx === -1 ? args : args.slice(0, ddIdx);
}

function hasAnyFlagOrPrefix(flags: readonly string[], names: readonly string[]): boolean {
  return flags.some(a => names.some(f => a === f || a.startsWith(`${f}=`)));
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

function scanGhPreDashFlags(args: readonly string[], posArgs: readonly string[]): { hasHelp: boolean; hasWeb: boolean; ddIdx: number; sawJson: boolean; sawJq: boolean } {
  const isRepoHomepage = posArgs[0] === 'repo' && (posArgs[1] === 'create' || posArgs[1] === 'edit');
  const isRunListWorkflow = posArgs[0] === 'run' && posArgs[1] === 'list';
  let hasHelp = false;
  let hasWeb = false;
  let sawJson = false;
  let sawJq = false;
  let ddIdx = -1;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === undefined) continue;
    if (arg === '--') { ddIdx = i; break; }
    if (!arg.startsWith('-')) continue;
    if (arg === '--help' || (arg === '-h' && !isRepoHomepage)) { hasHelp = true; return { hasHelp, hasWeb, ddIdx, sawJson, sawJq }; }
    if (arg === '--json' || arg.startsWith('--json=')) sawJson = true;
    else if (arg === '--jq' || arg.startsWith('--jq=') || arg === '-q' || arg.startsWith('-q=')) sawJq = true;
    if (arg === '--web' || (arg === '-w' && !isRunListWorkflow)) hasWeb = true;
    else if (arg.includes('=')) {
      const lowArg = arg.toLowerCase();
      if ((lowArg.startsWith('--web=') && lowArg !== '--web=false' && lowArg !== '--web=0')
        || (!isRunListWorkflow && arg.startsWith('-w=') && lowArg !== '-w=false' && lowArg !== '-w=0')) {
        hasWeb = true;
      }
    }
    const cluster = unpackGhShortCluster(arg, posArgs);
    if (cluster !== null) {
      if (!isRepoHomepage && cluster.flags.includes('-h')) { hasHelp = true; return { hasHelp, hasWeb, ddIdx, sawJson, sawJq }; }
      if (!isRunListWorkflow && cluster.flags.includes('-w')) hasWeb = true;
      if (cluster.flags.includes('-q')) sawJq = true;
      const next = args[i + 1] ?? '';
      if (cluster.consumesNext || (isRunListWorkflow && cluster.flags[cluster.flags.length - 1] === '-w' && !next.startsWith('-'))) i++;
      continue;
    }
    if (isRunListWorkflow && arg === '-w' && !(args[i + 1] ?? '').startsWith('-')) { i++; continue; }
    const isBoolOverlap = isGhBooleanOverlap(arg, posArgs);
    if ((GH_VALUE_FLAGS.has(arg) || (isRepoHomepage && arg === '-h')) && !isBoolOverlap) i++;
  }
  return { hasHelp, hasWeb, ddIdx, sawJson, sawJq };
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
      const loginFlags = sliceBeforeDoubleDash(args);
      if (!loginFlags.some(a => AZ_IDENTITY_FLAGS.has(a))) {
        exitBlocked(`'az login' without --service-principal/--identity is interactive. Blocking execution.`);
      }
    }
  }

  if (baseCmd === 'ansible-vault') {
    const avFlags = sliceBeforeDoubleDash(args);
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
    console.error(`\n   🛠️ AUTONOMOUS HEALING: Reassembling PowerShell-split 'gh api' placeholder path '${orig}' to '${merged}'... (Frictionless Recovery)`);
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
    const ghPosArgs = collectCliSubcommands(safeArgs, GH_VALUE_FLAGS);
    const ghPre = scanGhPreDashFlags(safeArgs, ghPosArgs);
    if (ghPre.hasHelp) return;
    if (payload.type === 'command') {
      envOverrides['GH_PROMPT_DISABLED'] = '1';
      envOverrides['GH_NO_UPDATE_NOTIFIER'] = '1';
      envOverrides['NO_COLOR'] = '1';
      envOverrides['GH_PAGER'] = '';
      if (ghPre.hasWeb) exitBlocked(`'gh ... --web/-w' attempts to open a browser window and will hang indefinitely. Blocking execution.`);
      const apiHealed = ghPosArgs[0] === 'api' && healFragmentedGhApiPlaceholders(safeArgs, syncArgs);
      const activePosArgs = apiHealed ? collectCliSubcommands(safeArgs, GH_VALUE_FLAGS) : ghPosArgs;
      const jsonNorm = (ghPre.sawJson || ghPre.sawJq)
        ? normalizeGhJsonAndJqArgs(safeArgs, syncArgs, activePosArgs, apiHealed ? undefined : ghPre.ddIdx)
        : { spliced: false, sawJson: false, nextDdIdx: apiHealed ? safeArgs.indexOf('--') : ghPre.ddIdx };
      const finalPosArgs = jsonNorm.spliced ? collectCliSubcommands(safeArgs, GH_VALUE_FLAGS) : activePosArgs;
      handleGhCommandGuards(safeArgs, finalPosArgs, payload.stdin, syncArgs, jsonNorm.sawJson, jsonNorm.nextDdIdx);
    }
    return;
  }

  if (hasPreDashHelpFlag(safeArgs, resolveValueFlagsForHelp(baseCmd), baseCmd === 'terraform' || baseCmd === 'tofu')) return;
  handleCloudAndPackageAuth(cmdBasename, baseCmd, safeArgs, syncArgs);
  handleInfraAuthGuards(baseCmd, safeArgs, envOverrides);
}
