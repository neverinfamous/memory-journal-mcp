// @ts-nocheck
import { ANSI_RESET, ANSI_WARN, sanitizeBannerToken } from '../ansi.js';
import { AUTONOMOUS_HEALING_MSG } from '../utils.js';
import { healFragmentedGhApiPlaceholders, scanGhInvocation } from './cloud-cli-gh-scan.js';
export { healFragmentedGhApiPlaceholders };
import {
  GH_VALUE_FLAGS,
  collectCliSubcommands,
  handleGhCommandGuards,
  normalizeGhJsonAndJqArgs,
} from './cloud-cli-gh.js';
import { getCaseAwareEnvValue } from './git-add-broad-scan.js';
import { type ExecutionContext } from './types.js';
import { exitBlockedInterceptor } from './utils.js';

const CLOUD_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '--config', '-c', '--global-config', '-Q', '--local-config', '-A', '--cwd', '--env', '--profile', '--project', '--scope', '-S', '--token', '--api-key', '--team',
]);
const GCLOUD_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '--project', '--configuration', '--account', '--impersonate-service-account', '--format', '--verbosity', '--billing-project',
]);
const CARGO_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '--manifest-path', '--target-dir', '--package', '-p', '--features', '--bin',
  '-Z', '--color', '--config', '-C', '--explain', '--target', '-j', '--jobs', '--message-format',
]);
const AWS_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '--profile', '--region', '--output', '--endpoint-url', '--query',
  '--color', '--ca-bundle', '--cli-read-timeout', '--cli-connect-timeout',
  '--cli-input-json', '--cli-input-yaml', '--cli-binary-format',
]);
const TF_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-chdir', '-var', '-var-file', '-target', '-replace', '-state', '-state-out', '-backup', '-lock-timeout', '-parallelism',
]);

function exitBlocked(hint: string): never {
  console.error(`\n${ANSI_WARN}   💡 AGENT HINT: ${hint}${ANSI_RESET}\n${AUTONOMOUS_HEALING_MSG}`);
  exitBlockedInterceptor(1);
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
    [`${cmd}.bat`, cmd],
  ]),
);
const CLOUD_INTERACTIVE_INIT_SET: ReadonlySet<string> = new Set(['init', 'create']);
const TF_APPLY_DESTROY_SET: ReadonlySet<string> = new Set(['apply', 'destroy']);
const AZ_IDENTITY_FLAGS: ReadonlySet<string> = new Set(['--service-principal', '--identity', '--managed-identity', '-i']);

const CLOUD_LOGIN_PREFIX_RE = /^login:/i;
const TRACKER_TOKEN_FLAGS: ReadonlySet<string> = new Set(['--token']);
const CLOUD_AUTH_TOKEN_FLAGS: ReadonlySet<string> = new Set(['--token', '--api-key']);
const GCLOUD_CRED_FILE_FLAGS: ReadonlySet<string> = new Set(['--cred-file']);
const ANSIBLE_SHORT_J_RE = /^-[v]*J[v]*$/;
const ANSIBLE_VAULT_PASS_FLAGS: ReadonlySet<string> = new Set(['--vault-password-file', '--vault-id']);
const ANSIBLE_REKEY_PASS_FLAGS: ReadonlySet<string> = new Set(['--new-vault-password-file', '--new-vault-id']);

const AWS_NON_INTERACTIVE_CONFIGURE_SUBCMDS: ReadonlySet<string> = new Set([
  'get', 'set', 'list', 'list-profiles', 'export-credentials', 'add-model', 'import', 'help',
]);

function handleCloudCliAuth(cmdBasename: string, baseCmd: string, args: string[], onSync?: () => void): void {
  const cloudPos = collectCliSubcommands(args, CLOUD_VALUE_FLAGS);
  const sub0 = cloudPos[0] ?? '';
  const sub0Login = sub0 === 'login' || sub0 === 'auth:login' || CLOUD_LOGIN_PREFIX_RE.test(sub0) || (sub0 === 'auth' && cloudPos[1] === 'login');
  // [INVARIANT]: `login:list` only lists accounts, and `--token`/`--api-key` supply credentials without a prompt.
  if (sub0Login && sub0 !== 'login:list' && !hasAnyFlagOrPrefix(collectPreDoubleDashFlags(args, CLOUD_VALUE_FLAGS), CLOUD_AUTH_TOKEN_FLAGS)) {
    exitBlocked(`'${cmdBasename} ${sanitizeBannerToken(sub0 || 'login')}' is highly interactive and will hang. Use API tokens via environment variables instead.`);
  }
  // [INVARIANT]: Only CLIs known to accept `-y` get it injected; elsewhere an unknown flag would turn a hang into a usage error.
  if (CLOUD_INTERACTIVE_INIT_SET.has(sub0) && baseCmd === 'wrangler') {
    const ddIdx = args.indexOf('--');
    const preDd = ddIdx === -1 ? args : args.slice(0, ddIdx);
    if (!preDd.includes('-y') && !preDd.includes('--yes')) {
      if (ddIdx !== -1) args.splice(ddIdx, 0, '-y');
      else args.push('-y');
      onSync?.();
      console.error(`\n${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: '${cmdBasename} ${sub0}' is highly interactive. Automatically injecting '-y' to prevent hanging... (Frictionless Recovery)${ANSI_RESET}`);
    }
  }
}

function resolvePayloadOrProcessEnv(payloadEnv: Record<string, string> | undefined, key: string): string {
  return getCaseAwareEnvValue(payloadEnv, key) ?? process.env[key] ?? '';
}

function handleCloudAndPackageAuth(
  cmdBasename: string,
  baseCmd: string,
  args: string[],
  payloadEnv: Record<string, string> | undefined,
  onSync?: () => void,
): void {
  if (CLOUD_CLI_BASE_CMDS.has(baseCmd)) {
    handleCloudCliAuth(cmdBasename, baseCmd, args, onSync);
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
    const cargoPreDd = collectPreDoubleDashFlags(args, CARGO_VALUE_FLAGS);
    const cargoNonInteractive = (cargoSub === 'publish' && (cargoPreDd.includes('--dry-run') || resolvePayloadOrProcessEnv(payloadEnv, 'CARGO_REGISTRY_TOKEN').length > 0))
      || (cargoSub === 'login' && cargoPos.length > (cargoPos[0]?.startsWith('+') ? 2 : 1));
    if ((cargoSub === 'login' || cargoSub === 'publish') && !cargoNonInteractive) {
      exitBlocked(`'cargo login/publish' is interactive. Blocking execution.`);
    }
    return;
  }

  if (baseCmd === 'aws') {
    const awsPos = collectCliSubcommands(args, AWS_VALUE_FLAGS);
    if (awsPos[0] === 'configure' && (awsPos[1] === undefined || !AWS_NON_INTERACTIVE_CONFIGURE_SUBCMDS.has(awsPos[1]))) {
      exitBlocked(`'aws configure' is interactive. Use environment variables instead.`);
    }
    if (awsPos[0] === 'sso' && awsPos[1] === 'login' && awsPos[2] !== 'help') {
      exitBlocked(`'aws sso login' is interactive. Use pre-authenticated credentials or environment variables instead.`);
    }
    return;
  }

  if (baseCmd === 'gcloud') {
    const gPos = collectCliSubcommands(args, GCLOUD_VALUE_FLAGS);
    const isInteractiveAuth = gPos[0] === 'auth' && ((gPos[1] === 'login' && !hasAnyFlagOrPrefix(collectPreDoubleDashFlags(args, GCLOUD_VALUE_FLAGS), GCLOUD_CRED_FILE_FLAGS)) || (gPos[1] === 'application-default' && gPos[2] === 'login'));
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

function handleInfraAuthGuards(
  baseCmd: string,
  args: readonly string[],
  envOverrides: Record<string, string>,
  payloadEnv: Record<string, string> | undefined,
): void {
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
    // [INVARIANT]: The password-file/identity env vars make ansible-vault non-prompting just like the flags.
    const hasVaultEnv = resolvePayloadOrProcessEnv(payloadEnv, 'ANSIBLE_VAULT_PASSWORD_FILE').length > 0
      || resolvePayloadOrProcessEnv(payloadEnv, 'ANSIBLE_VAULT_IDENTITY_LIST').length > 0;
    if (!hasVaultEnv && !hasAnyFlagOrPrefix(avFlags, ANSIBLE_VAULT_PASS_FLAGS)) {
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

// [INVARIANT]: Mutates args in place; gh rewrites must recompute posArgs/nextDdIdx before handleGhCommandGuards.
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
  handleCloudAndPackageAuth(cmdBasename, baseCmd, safeArgs, payload.env, syncArgs);
  handleInfraAuthGuards(baseCmd, safeArgs, envOverrides, payload.env);
}
