// @ts-nocheck
import {
  PM2_VALUE_FLAGS,
  isPwshExecutionPolicyFlag,
  isPwshNoProfileFlag,
  isPwshNonInteractiveFlag,
  normalizePwshFlagToken,
  normalizeToolBasename,
  shouldSkipPwshValueOperand,
} from '../argv/tool-specs.js';
import { escapePwshSingleQuoted } from '../command-utils.js';
import { PWSH_CLI_SET, isHelpOrVersion } from './repl-help-flags.js';
import { NODE_VALUE_FLAGS, PWSH_UI_REGEX, findPwshCommandIndex, isPrePositionalWatchHelp } from './repl-tui-constants.js';
import { isNodeShortEvalCluster, stripPwshBacktickEscapes } from './repl-runtime-parsers.js';
import { stripCommentAndQuoteSpansForShellScan } from './repl-script-scanner.js';
import type { ExecutionContext } from './types.js';
import { exitBlockedInterceptor, getAgentExecReadmeUrl, hasTailFollowFlag } from './utils.js';
import { ANSI_RESET, ANSI_WARN, logWarn } from '../ansi.js';

const WIN_EXT_RE = /\.(?:exe|cmd|bat)$/i;
const WATCH_NODE_BIN_SET: ReadonlySet<string> = new Set([
  'nodemon', 'nodemon.cmd', 'nodemon.exe', 'nodemon.bat', 'ts-node-dev', 'ts-node-dev.cmd', 'ts-node-dev.exe', 'ts-node-dev.bat',
]);
const RUNNER_CMDS_FOR_WATCH: ReadonlySet<string> = new Set([
  'node', 'bun', 'deno', 'npx', 'pnpx', 'bunx', 'pnpm', 'npm', 'yarn', 'tsx', 'vitest', 'jest',
]);
const EXEC_RUNNER_BASES_SET: ReadonlySet<string> = new Set(['npx', 'pnpx', 'bunx']);
const PKG_RUNNER_BASES_SET: ReadonlySet<string> = new Set(['npx', 'pnpx', 'bunx', 'npm', 'pnpm', 'yarn']);
const TEST_FWD_POS_SET: ReadonlySet<string> = new Set(['test', 'vitest', 'jest']);
const PM_DELEGATE_SUBCMD_SET: ReadonlySet<string> = new Set(['exec', 'dlx', 'x']);
const PM2_BLOCKED_SUBCMD_SET: ReadonlySet<string> = new Set(['logs', 'monit', 'dash']);
const RUNNER_PRE_FLAGS: ReadonlySet<string> = new Set([
  ...NODE_VALUE_FLAGS,
  '-r', '--require', '--import', '--loader', '--experimental-loader', '--preload',
  '-C', '--conditions', '--input-type', '--env-file', '--env-file-if-exists',
  '--watch-path', '--watch-kill-signal', '--redirect-warnings', '--diagnostic-dir', '--heapsnapshot-signal',
  '--openssl-config', '--icu-data-dir', '--title', '--max-old-space-size',
  '--dir', '--cwd', '--prefix', '--filter', '--filter-prod', '-F', '--config',
  '--tsconfig', '--tsconfig-override', '--userconfig', '-w', '--workspace',
  '-d', '--define', '-l', '--shell', '--elide-lines',
  '--registry', '--cache', '--loglevel', '--globalconfig', '--store-dir',
  '--reporter', '--mutex', '--network-timeout', '--tag', '--access', '--otp', '--scope', '--auth-type',
  '--import-map', '--lock', '--cert', '--ext', '--location', '--seed', '--log-level', '--v8-flags',
  '--root', '-t', '--test-name-pattern', '--testnamepattern', '--mode', '--environment', '--pool', '--project', '--outputfile', '--output-file',
]);

// [SIDE-EFFECT]: Routes fatal exit through scoped `onSilentExit` (`CliExitError`) when active, else `process.exit(1)`.
function blockWatchExecution(hint: string, details: readonly string[] = []): never {
  console.error(`\n${ANSI_WARN}   💡 AGENT HINT: ${hint}\n   🛠️ AUTONOMOUS HEALING: Execution blocked. Fix parameters or invoke the appropriate native tool (logged for diagnostics). Ref: [AGENT_README.md](${getAgentExecReadmeUrl()})${ANSI_RESET}`);
  for (const line of details) logWarn(`   ${line}`);
  exitBlockedInterceptor(1);
}

const PWSH_EVAL_EQ_RE = /^--(?:eval|print)=/;
const SPACE_OR_TAB_RE = /[ \t]/;
const FALSY_WATCH_VAL_SET: ReadonlySet<string> = new Set(['false', '0', 'no', 'off']);

function isActiveWatchFlag(norm: string): boolean {
  const eq = norm.indexOf('=');
  const key = eq === -1 ? norm : norm.slice(0, eq);
  if (key !== '--watch' && key !== '--hot' && key !== '--watch-path' && key !== '--watch-hmr' && key !== '--watchall') return false;
  return eq === -1 || !FALSY_WATCH_VAL_SET.has(norm.slice(eq + 1));
}

const WATCH_SUBCMD_TOOLS: ReadonlySet<string> = new Set(['tsx', 'vitest']);

function isJsRuntimeEvalFlag(norm: string, raw: string, isBunOrDeno = false): boolean {
  return norm === '-e' || norm === '--eval' || norm === '-p' || norm === '--print' || isNodeShortEvalCluster(raw, isBunOrDeno) || PWSH_EVAL_EQ_RE.test(norm);
}

// [INVARIANT]: Tracks pre/post-`--` runner positionals, resetting `pos0` after eval flags and stopping on single `node` positional.
function scanRunnerWatchContext(baseNoExt: string, args: readonly string[]): { pos0: string | undefined; pos0Idx: number; pos1: string | undefined; pos1Idx: number; sawPreWatch: boolean } {
  let pos0: string | undefined;
  let pos0Idx = -1;
  let pos1: string | undefined;
  let pos1Idx = -1;
  let posCount = 0;
  let hasTestFwd = false;
  let sawPreWatch = false;
  let sawEvalFlag = false;
  let pastDoubleDash = false;
  let sawWatchToolPos = WATCH_SUBCMD_TOOLS.has(baseNoExt);
  let watchToolFirstPosConsumed = false;
  let watchToolExpectFlagVal = false;
  const isDirectTestRunner = baseNoExt === 'vitest' || baseNoExt === 'jest';
  const isExecRunner = EXEC_RUNNER_BASES_SET.has(baseNoExt);
  const isJsRuntime = baseNoExt === 'node' || baseNoExt === 'bun' || baseNoExt === 'deno';
  const isPkgRunner = PKG_RUNNER_BASES_SET.has(baseNoExt);
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === undefined) continue;
    if (!pastDoubleDash && a === '--') { pastDoubleDash = true; continue; }
    if (pastDoubleDash) {
      const lowPost = a.toLowerCase();
      const normPost = lowPost.startsWith('--') ? `--${lowPost.slice(2).replaceAll('_', '-')}` : lowPost;
      if ((isDirectTestRunner || isExecRunner || isPkgRunner || (baseNoExt === 'bun' && pos0 !== undefined) || hasTestFwd || sawWatchToolPos) && isActiveWatchFlag(normPost)) {
        sawPreWatch = true;
        break;
      }
      if (sawWatchToolPos && !watchToolFirstPosConsumed) {
        if (watchToolExpectFlagVal) { watchToolExpectFlagVal = false; continue; }
        const eq = normPost.indexOf('=');
        const rawPostFlag = eq === -1 ? normPost : normPost.slice(0, eq);
        if (a.startsWith('-')) {
          watchToolExpectFlagVal = eq === -1 && (a === '-c' || RUNNER_PRE_FLAGS.has(a) || RUNNER_PRE_FLAGS.has(rawPostFlag));
          continue;
        }
        if (posCount === 0) { pos0 = a; pos0Idx = i; }
        else if (posCount === 1) { pos1 = a; pos1Idx = i; }
        posCount++;
        if (lowPost === 'watch') { sawPreWatch = true; break; }
        watchToolFirstPosConsumed = true;
      } else if (!a.startsWith('-')) {
        if (posCount === 0) { pos0 = a; pos0Idx = i; }
        else if (posCount === 1) { pos1 = a; pos1Idx = i; }
        posCount++;
        if (!sawWatchToolPos && WATCH_SUBCMD_TOOLS.has(lowPost.replace(WIN_EXT_RE, ''))) {
          sawWatchToolPos = true;
        }
      }
      continue;
    }
    if (a.startsWith('-')) {
      const low = a.toLowerCase();
      const norm = low.startsWith('--') ? `--${low.slice(2).replaceAll('_', '-')}` : low;
      if (isActiveWatchFlag(norm)) sawPreWatch = true;
      if (isJsRuntime && isJsRuntimeEvalFlag(norm, a, baseNoExt === 'bun' || baseNoExt === 'deno')) { sawEvalFlag = true; if (!a.includes('=')) i++; continue; }
      const eq = norm.indexOf('=');
      const rawFlag = eq === -1 ? norm : norm.slice(0, eq);
      if (eq === -1 && ((a === '-c' && baseNoExt !== 'pnpm' && baseNoExt !== 'pnpx') || (baseNoExt === 'node' && a === '--run') || RUNNER_PRE_FLAGS.has(a) || RUNNER_PRE_FLAGS.has(rawFlag) || (isPkgRunner && (a === '-p' || a === '--package')))) i++;
      continue;
    }
    if (posCount === 0) { pos0 = a; pos0Idx = i; }
    else if (posCount === 1) { pos1 = a; pos1Idx = i; }
    posCount++;
    const lowArg = a.toLowerCase();
    const argToolBase = lowArg.replace(WIN_EXT_RE, '');
    if (!hasTestFwd && TEST_FWD_POS_SET.has(lowArg)) hasTestFwd = true;
    const nextAfter = args[i + 1]?.toLowerCase();
    if (WATCH_SUBCMD_TOOLS.has(argToolBase) && (nextAfter === 'watch' || nextAfter === '--watch')) sawPreWatch = true;
    if (sawWatchToolPos && !watchToolFirstPosConsumed) {
      if (lowArg === 'watch') sawPreWatch = true;
      watchToolFirstPosConsumed = true;
    } else if (!sawWatchToolPos && WATCH_SUBCMD_TOOLS.has(argToolBase)) {
      sawWatchToolPos = true;
    }
    if (baseNoExt === 'node' && posCount === 1) break;
  }
  return { pos0: sawEvalFlag ? undefined : pos0, pos0Idx: sawEvalFlag ? -1 : pos0Idx, pos1, pos1Idx, sawPreWatch };
}

const RUNNER_WATCH_FAST_RE = /watch|--hot|nodemon|ts-node-dev|\brepl\b/i;

function guardPm2Invocation(args: readonly string[]): void {
  const ddIdx = args.indexOf('--');
  const pre = ddIdx === -1 ? args : args.slice(0, ddIdx);
  let firstPm2Sub: string | undefined;
  let subIdx = -1;
  for (let i = 0; i < pre.length; i++) {
    const a = pre[i] ?? '';
    if (a === '-h' || a === '--help') return;
    if (a.startsWith('-')) {
      if (!a.includes('=') && PM2_VALUE_FLAGS.has(a)) i++;
      continue;
    }
    firstPm2Sub = a;
    subIdx = i;
    break;
  }
  if (firstPm2Sub === undefined) return;
  const subLow = firstPm2Sub.toLowerCase();
  if (!PM2_BLOCKED_SUBCMD_SET.has(subLow)) return;
  for (let j = subIdx + 1; j < pre.length; j++) {
    const b = pre[j];
    if (b === undefined) break;
    if (b === '-h' || b === '--help') return;
    if (subLow === 'logs' && b === '--nostream') return;
    if (b.startsWith('-') && !b.includes('=') && PM2_VALUE_FLAGS.has(b)) j += 1;
  }
  blockWatchExecution(`'pm2 ${firstPm2Sub}' is interactive/runs indefinitely. Blocking execution.`);
}

/** [SIDE-EFFECT]: Exits via `blockWatchExecution` on indefinite/UI invocations and sets telemetry opt-out keys on `ctx.envOverrides` for `pwsh`/`powershell`. */
export function checkPriorityWatchAndShellGuards(ctx: ExecutionContext): void {
  const { cmdBasename, args, envOverrides, payload } = ctx;
  const lower = cmdBasename.toLowerCase();
  const baseNoExt = lower.replace(WIN_EXT_RE, '');

  if (WATCH_NODE_BIN_SET.has(lower) && !isPrePositionalWatchHelp(args)) {
    blockWatchExecution(`'${cmdBasename}' runs indefinitely in watch mode. Blocking execution.`);
  }
  if (RUNNER_CMDS_FOR_WATCH.has(baseNoExt) && args.some((a) => RUNNER_WATCH_FAST_RE.test(a))) {
    const { pos0, pos0Idx, pos1, pos1Idx, sawPreWatch } = scanRunnerWatchContext(baseNoExt, args);
    if (WATCH_SUBCMD_TOOLS.has(baseNoExt) && (pos0 === 'watch' || sawPreWatch)) {
      blockWatchExecution(`'${baseNoExt} ${sawPreWatch && pos0 !== 'watch' ? '--watch' : 'watch'}' runs indefinitely. Blocking execution.`);
    }
    if (payload.type === 'command') {
      const delegated = EXEC_RUNNER_BASES_SET.has(baseNoExt) ? pos0 : (pos0 !== undefined && PM_DELEGATE_SUBCMD_SET.has(pos0) ? pos1 : pos0);
      const delegatedIdx = EXEC_RUNNER_BASES_SET.has(baseNoExt) ? pos0Idx : (pos0 !== undefined && PM_DELEGATE_SUBCMD_SET.has(pos0) ? pos1Idx : pos0Idx);
      const normDelegated = delegated !== undefined ? normalizeToolBasename(delegated) : undefined;
      if (normDelegated === 'nodemon' || normDelegated === 'ts-node-dev') {
        const delegatedArgs = delegatedIdx >= 0 ? args.slice(delegatedIdx + 1) : [];
        if (!isPrePositionalWatchHelp(delegatedArgs)) {
          blockWatchExecution(`'${normDelegated}' runs indefinitely in watch mode. Blocking execution to prevent hanging.`);
        }
      }
      if (sawPreWatch) {
        blockWatchExecution(`'${cmdBasename} --watch' runs indefinitely.`, ['Because \'agent-exec.ts\' is non-interactive, this will hang until timeout.', 'Please use standard execution without watch mode.']);
      }
    }
    if ((baseNoExt === 'bun' || baseNoExt === 'deno') && pos0?.toLowerCase() === 'repl' && !isHelpOrVersion(cmdBasename, args)) {
      blockWatchExecution(`'${baseNoExt} repl' is interactive and will hang indefinitely. Blocking execution.`);
    }
  }
  if (baseNoExt === 'pm2') guardPm2Invocation(args);
  if (baseNoExt === 'watch' && !isPrePositionalWatchHelp(args)) blockWatchExecution(`'watch' runs indefinitely. Blocking execution.`);
  if (baseNoExt === 'tail' && hasTailFollowFlag(args)) {
    blockWatchExecution(`'tail -f' runs indefinitely. Blocking execution.`);
  }
  if (PWSH_CLI_SET.has(lower)) {
    envOverrides['POWERSHELL_TELEMETRY_OPTOUT'] = '1';
    envOverrides['DOTNET_CLI_TELEMETRY_OPTOUT'] = '1';
    const { cmdIdx, boundary } = findPwshCommandIndex(args);
    for (let i = 0; i < boundary; i++) {
      const l = normalizePwshFlagToken((args[i] ?? '').toLowerCase());
      const colonIdx = l.indexOf(':');
      const head = colonIdx !== -1 ? l.slice(0, colonIdx) : l;
      const val = colonIdx !== -1 ? l.slice(colonIdx + 1) : '';
      if (head.length >= 4 && '-noexit'.startsWith(head) && val !== 'false' && val !== '$false' && val !== '0') {
        blockWatchExecution(`'pwsh -NoExit' prevents the shell from exiting and will hang indefinitely. Blocking execution.`);
      }
      if (shouldSkipPwshValueOperand(head, colonIdx !== -1, args[i + 1])) i++;
    }
    if (cmdIdx !== -1) {
      const cmdTok = args[cmdIdx] ?? '';
      const inlineBody = cmdTok.includes(':') ? [cmdTok.slice(cmdTok.indexOf(':') + 1), ...args.slice(cmdIdx + 1)].join(' ') : args.slice(cmdIdx + 1).join(' ');
      const normBody = stripPwshBacktickEscapes(inlineBody);
      if (normBody.length > 0 && PWSH_UI_REGEX.test(normBody) && PWSH_UI_REGEX.test(stripPwshBacktickEscapes(stripCommentAndQuoteSpansForShellScan(inlineBody, true)))) {
        blockWatchExecution(`PowerShell UI cmdlets like Get-Credential or Out-GridView will hang headlessly. Blocking execution.`);
      }
    }
  }
}

/** [SIDE-EFFECT]: Mutates `ctx.args`/`payload.args` in place to UTF-16LE `-EncodedCommand` with UTF-8/`Stop` preamble and non-interactive flags (skipping `-cwa`/`-`). */
export function encodeInlinePwshInvocation(ctx: ExecutionContext): void {
  const { cmdBasename, args, payload } = ctx;
  if (payload.type !== 'command' || payload.target === 'wsl2') return;
  if (!PWSH_CLI_SET.has(cmdBasename.toLowerCase())) return;
  if (isHelpOrVersion(cmdBasename, args)) return;

  const { cmdIdx: cIndex, boundary: initialBoundary } = findPwshCommandIndex(args);
  let flagBoundary = initialBoundary;
  const cmdTok = cIndex !== -1 ? (args[cIndex] ?? '') : '';
  const cmdHead = normalizePwshFlagToken((cmdTok.includes(':') ? cmdTok.slice(0, cmdTok.indexOf(':')) : cmdTok).toLowerCase());
  const isCwaFlag = cmdHead === '-cwa' || (cmdHead.length >= 9 && '-commandwithargs'.startsWith(cmdHead));
  const colonBody = cmdTok.includes(':') ? cmdTok.slice(cmdTok.indexOf(':') + 1) : '';
  const isStdinDashCommand = (colonBody === '-' && cIndex + 1 === args.length)
    || (colonBody.length === 0 && args[cIndex + 1] === '-' && cIndex + 2 === args.length);
  if (cIndex !== -1 && !isCwaFlag && !isStdinDashCommand && (colonBody.length > 0 || cIndex + 1 < args.length)) {
    const scriptArgs = colonBody.length > 0 ? [colonBody, ...args.slice(cIndex + 1)] : args.slice(cIndex + 1);
    const scriptBody = scriptArgs.length === 1
      ? (scriptArgs[0] ?? '')
      : scriptArgs.map((a) => (a.length === 0 ? "''" : (!SPACE_OR_TAB_RE.test(a) || (a.startsWith("'") && a.endsWith("'")) || (a.startsWith('"') && a.endsWith('"')) || a.startsWith('$(') || a.startsWith('@(') ? a : `'${escapePwshSingleQuoted(a)}'`))).join(' ');
    const scriptContent = `[Console]::OutputEncoding = [System.Text.Encoding]::UTF8;\n$OutputEncoding = [System.Text.Encoding]::UTF8;\n$ErrorActionPreference = 'Stop';\n$ProgressPreference = 'SilentlyContinue';\n$ConfirmPreference = 'None';\n` + scriptBody;
    const encoded = Buffer.from(scriptContent, 'utf16le').toString('base64');
    args.splice(cIndex, args.length - cIndex, '-EncodedCommand', encoded);
    payload.args = args;
    flagBoundary = cIndex;
    console.error(`\n${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: Intercepted inline PowerShell command. Converting to Base64 -EncodedCommand to prevent quote parsing failures... (Frictionless Recovery)${ANSI_RESET}`);
  }
  let hasEp = false;
  let hasNonInteractive = false;
  let hasNoProfile = false;
  for (let i = 0; i < flagBoundary; i++) {
    const raw = args[i];
    if (raw === undefined) continue;
    const slashNorm = normalizePwshFlagToken(raw.toLowerCase());
    const colonIdx = slashNorm.indexOf(':');
    const head = colonIdx !== -1 ? slashNorm.slice(0, colonIdx) : slashNorm;
    if (head === '--') break;
    if (isPwshExecutionPolicyFlag(head)) hasEp = true;
    else if (isPwshNonInteractiveFlag(head)) hasNonInteractive = true;
    else if (isPwshNoProfileFlag(head)) hasNoProfile = true;
    if (shouldSkipPwshValueOperand(head, colonIdx !== -1, args[i + 1])) i++;
  }
  const newArgs: string[] = [];
  if (!hasEp) newArgs.push('-ExecutionPolicy', 'Bypass');
  if (!hasNonInteractive) newArgs.push('-NonInteractive');
  if (!hasNoProfile) newArgs.push('-NoProfile');
  if (newArgs.length > 0) {
    args.unshift(...newArgs);
    payload.args = args;
    console.error(`\n${ANSI_WARN}   💡 AGENT HINT: Automatically injected [${newArgs.join(', ')}] into ${cmdBasename} command to prevent hanging.${ANSI_RESET}`);
  }
}
