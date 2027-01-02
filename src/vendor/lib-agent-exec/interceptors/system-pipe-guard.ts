// @ts-nocheck
import { scanArgv } from '../argv/argv-scanner.js';
import { classifyShortInlineFlag } from '../argv/shell-cli-parsers.js';
import {
  ENV_ASSIGN_RE as ENV_ASSIGN_PREFIX_RE,
  PM_DELEGATE_SUBCOMMANDS,
  PM_WRAPPER_BASES,
  POSIX_SHELL_BASE_SET,
  getToolArgvSpec,
  normalizePwshFlagToken,
  normalizeToolBasename,
} from '../argv/tool-specs.js';
import { parseCmdExeSwitchArg } from '../path-convert.js';
import type { SystemCommandDerived } from './system-command-context.js';
import {
  EXACT_SHELL_CHARS,
  EXACT_SHELL_CHAR_SET,
  INLINE_FLAG_SET,
  PATTERN_TOOL_SET,
  findPosixShellCAndBody,
  isPwshInlineStopFlag,
} from './system-command-context.js';
import { exitBlockedInterceptor, findFirstPkgSubcmdIndex, getAgentExecReadmeUrl, getUnquoted, isPmArgConsumingNext } from './utils.js';
import { ANSI_RESET, ANSI_WARN, logWarn } from '../ansi.js';

const SHELL_CMD_SET: ReadonlySet<string> = new Set([
  'pwsh', 'powershell', 'cmd', 'pwsh.exe', 'powershell.exe', 'cmd.exe',
  ...POSIX_SHELL_BASE_SET,
  ...[...POSIX_SHELL_BASE_SET].map((s) => `${s}.exe`),
]);
const TEXT_DATA_FLAG_SET: ReadonlySet<string> = new Set([
  '-m', '--message', '--msg',
  '--history', '--summary', '--reason', '--prompt', '--subject', '--entry',
  '-b', '--body',
  '-t', '--title',
  '-n', '--notes',
  '--description',
  '-f',
  '--comment',
  '--query', '-q',
  '-h', '--header',
  '-d', '--data', '--data-raw', '--data-binary',
  '--filter',
  '--label',
  '--tag',
  '-a', '--author',
  '-p', '--print', '--test-name-pattern',
  '--old', '--new',
]);
const TEXT_DATA_PREFIX_SET: ReadonlySet<string> = new Set([
  '--body=', '-b=',
  '--message=', '-m=', '--msg=',
  '--history=', '--summary=', '--reason=', '--prompt=', '--subject=', '--entry=',
  '--title=', '-t=',
  '--notes=', '-n=',
  '--description=',
  '--comment=',
  '--query=', '-q=',
  '-h=', '--header=',
  '-d=', '--data=', '--data-raw=', '--data-binary=',
  '--filter=',
  '-f=',
  '-p=', '--print=', '--test-name-pattern=',
  '--old=', '--new=',
  'body=', 'title=', 'notes=', 'comment=', 'query=', 'message=', 'description=',
  'msg=', 'history=', 'summary=', 'reason=', 'prompt=', 'subject=', 'entry=',
]);

const DIRECT_SCRIPT_EXT_RE = /\.(?:[cm]?[jt]sx?)$/i;

function isBunDirectScriptInvocation(args: readonly string[], cmdLower: string): boolean {
  if (cmdLower !== 'bun' && cmdLower !== 'bun.exe') return false;
  const idx = findFirstPkgSubcmdIndex(args, true, 'bun');
  if (idx === -1) return false;
  const pos = args[idx];
  return pos !== undefined && (DIRECT_SCRIPT_EXT_RE.test(pos) || pos.includes('/') || pos.includes('\\'));
}

function resolvePkgDelegatedTool(args: readonly string[], cmdLower: string): string | undefined {
  const baseNoExt = cmdLower.replace(/\.(?:exe|cmd|bat)$/i, '');
  let sawSub = baseNoExt === 'npx' || baseNoExt === 'pnpx' || baseNoExt === 'bunx';
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === undefined) break;
    if (a === '--') return sawSub ? args[i + 1]?.toLowerCase() : undefined;
    if (isPmArgConsumingNext(baseNoExt, a, { allowBareC: baseNoExt === 'bun' })) { i++; continue; }
    if (a.startsWith('-')) continue;
    const low = a.toLowerCase();
    if (!sawSub && PM_DELEGATE_SUBCOMMANDS.has(low)) { sawSub = true; continue; }
    return low;
  }
  return undefined;
}

const GIT_ARGV_SPEC = getToolArgvSpec('git');

function isGitPatternOperand(derived: SystemCommandDerived): boolean {
  if ((derived.cmd !== 'git' && derived.cmd !== 'git.exe') || GIT_ARGV_SPEC === undefined) return false;
  let hasCandidateSub = false;
  for (let i = 0; i < derived.args.length; i++) {
    const low = (derived.args[i] ?? '').toLowerCase();
    if (low === 'grep' || low === 'log' || low === 'diff') { hasCandidateSub = true; break; }
  }
  if (!hasCandidateSub) return false;
  for (const tok of scanArgv(derived.args, GIT_ARGV_SPEC)) {
    if (tok.kind === 'double-dash') break;
    if (tok.kind === 'positional') {
      const sub = tok.raw.toLowerCase();
      return sub === 'grep' || sub === 'log' || sub === 'diff';
    }
  }
  return false;
}

function resolvePnpmShellModeStartIdx(args: readonly string[], cmdLower: string): number {
  const base = cmdLower.replace(/\.(?:exe|cmd|bat)$/i, '');
  if (base !== 'pnpm' && base !== 'pnpx') return -1;
  let sawSub = base === 'pnpx';
  let shellMode = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === undefined) continue;
    if (a === '--') return sawSub && shellMode && i + 1 < args.length ? i + 1 : -1;
    if (a === '--shell-mode' || a === '--shell-mode=true' || (sawSub && (a === '-c' || a === '-s'))) { shellMode = true; continue; }
    if (isPmArgConsumingNext(base, a, { allowBareC: false })) { i++; continue; }
    if (a.startsWith('-')) continue;
    if (!sawSub) {
      if (a === 'exec' || a === 'dlx') { sawSub = true; continue; }
      return -1;
    }
    return shellMode ? i : -1;
  }
  return -1;
}

/**
 * [INTENT]: Blocks unquoted shell operators in `shell: false` command arguments before spawn.
 * [BOUNDARY]: Exempts `wsl2`, pattern tools, `git grep`/`log`/`diff`, inline/text-data flags, and POSIX `-c`/pnpm `--shell-mode` bodies.
 * [SIDE-EFFECT]: Emits a healing banner to stderr and terminates with `exitBlockedInterceptor(1)` on unsafe operators.
 */
export function blockUnsafePipes(derived: SystemCommandDerived): void {
  if (derived.payload.type !== 'command' || derived.payload.target === 'wsl2') return;
  const cmdLower = derived.cmd;
  if (PATTERN_TOOL_SET.has(cmdLower)) return;
  const isShell = SHELL_CMD_SET.has(cmdLower);
  const opRe = isShell ? SHELL_OP_OR_SUB_RE : SHELL_OP_ANY_RE;
  if (!derived.args.some((arg) => opRe.test(arg))) return;
  const cmdBase = normalizeToolBasename(cmdLower);
  const isPkgMgr = PM_WRAPPER_BASES.has(cmdBase) && !isBunDirectScriptInvocation(derived.args, cmdLower);
  const pkgSubcommand = isPkgMgr ? resolvePkgDelegatedTool(derived.args, cmdLower) : undefined;
  const isInvokingPatternTool = pkgSubcommand !== undefined && PATTERN_TOOL_SET.has(pkgSubcommand);
  const shouldCheckPipes = !isInvokingPatternTool && !isGitPatternOperand(derived);
  if (!shouldCheckPipes) return;
  let posixBodyIdx = -1;
  if (POSIX_SHELL_BASE_SET.has(cmdBase)) {
    const { flagIdx, bodyIdx, attachedBody } = findPosixShellCAndBody(derived.args);
    posixBodyIdx = attachedBody !== undefined ? flagIdx : bodyIdx;
  }
  const pmShellStartIdx = isPkgMgr ? resolvePnpmShellModeStartIdx(derived.args, cmdLower) : -1;
  const directBase = normalizeToolBasename(cmdLower);
  const directInterp = INLINE_INTERP_BASES.has(directBase) ? directBase : '';
  let lastInterp = directInterp;
  let hasUnsafe = false;
  for (let index = 0; index < derived.args.length; index++) {
    const arg = derived.args[index];
    if (arg === undefined) continue;
    if (argumentHasUnsafeShell(arg, index, derived.args, isShell, isPkgMgr, cmdLower, posixBodyIdx, pmShellStartIdx, lastInterp)) {
      hasUnsafe = true;
      break;
    }
    if (directInterp.length === 0) {
      if (arg === ';' || arg === '&&' || arg === '||' || arg === '|') lastInterp = '';
      else {
        const cand = normalizeToolBasename(arg);
        if (INLINE_INTERP_BASES.has(cand)) lastInterp = cand;
      }
    }
  }
  if (!hasUnsafe) return;
  console.error(`\n${ANSI_WARN}   💡 AGENT HINT: Standalone shell operators (|, >, <, &&, ||, ;) detected in arguments.\n   🛠️ AUTONOMOUS HEALING: Execution blocked. Fix parameters or invoke the appropriate native tool. Ref: [AGENT_README.md](${getAgentExecReadmeUrl()})${ANSI_RESET}`);
  logWarn(`   Because 'agent-exec.ts' uses \`shell: false\`, these operators are treated as literal strings and will fail.`);
  logWarn(`   To use shell features, please use a 'script' payload type or pipe natively in PowerShell.`);
  exitBlockedInterceptor(1);
}

const SHELL_OP_ANY_RE = /[|><&;]/;
const SHELL_OP_OR_SUB_RE = /[|><&;`$]/;
const INLINE_INTERP_BASES: ReadonlySet<string> = new Set(['node', 'bun', 'tsx', 'ts-node', 'python', 'python3']);

function isPrevBundledInlineFlag(previous: string, prevInterp: string): boolean {
  if (prevInterp.length === 0) return false;
  const isCandidate = previous === '-p' || previous === '--print' || (previous.length >= 2 && previous.startsWith('-') && !previous.startsWith('--'));
  if (!isCandidate) return false;
  return previous === '-p' || previous === '--print' || classifyShortInlineFlag(prevInterp, previous) !== null;
}

function argumentHasUnsafeShell(arg: string, index: number, args: string[], isShell: boolean, isPkgMgr: boolean, cmdLower: string, posixBodyIdx = -1, pmShellStartIdx = -1, prevInterp = ''): boolean {
  if (index === posixBodyIdx || (pmShellStartIdx !== -1 && index >= pmShellStartIdx)) return false;
  if (!(isShell ? SHELL_OP_OR_SUB_RE : SHELL_OP_ANY_RE).test(arg)) return false;
  if (isPkgMgr && arg.toLowerCase().startsWith('--call=')) return false;
  const previous = index > 0 ? args[index - 1] : undefined;
  if (previous !== undefined) {
    const prevLower = previous.toLowerCase();
    if (isPkgMgr && prevLower === '--call') return false;
    if (INLINE_FLAG_SET.has(prevLower)) return false;
    if (isPrevBundledInlineFlag(previous, prevInterp)) return false;
    if (isShell && (cmdLower === 'pwsh' || cmdLower === 'pwsh.exe' || cmdLower === 'powershell' || cmdLower === 'powershell.exe') && isPwshInlineStopFlag(normalizePwshFlagToken(prevLower))) return false;
    if ((cmdLower === 'cmd' || cmdLower === 'cmd.exe')) {
      const prevCmdSwitch = parseCmdExeSwitchArg(previous);
      if (prevCmdSwitch !== null && prevCmdSwitch.rest.length === 0) return false;
    }
    if (!isShell && TEXT_DATA_FLAG_SET.has(prevLower)) return false;
  }
  if (startsWithInlineFlag(arg, isShell, cmdLower)) return false;
  const eqIdx = arg.indexOf('=');
  if (!isShell && eqIdx > 0 && TEXT_DATA_PREFIX_SET.has(arg.slice(0, eqIdx + 1).toLowerCase())) return false;
  if (isShell && (arg.includes('$(') || arg.includes('`'))) return true;
  if (arg.includes('\\') && (arg.includes('\\&') || arg.includes('\\|') || arg.includes('\\>') || arg.includes('\\<') || arg.includes('\\;'))) return true;
  return unquotedContainsOperator(arg, isShell, isPkgMgr);
}

function startsWithInlineFlag(arg: string, isShell: boolean, cmdLower: string): boolean {
  const eqIdx = arg.indexOf('=');
  if (eqIdx > 0 && INLINE_FLAG_SET.has(arg.slice(0, eqIdx).toLowerCase())) return true;
  if (!isShell) return false;
  const isPwsh = cmdLower === 'pwsh' || cmdLower === 'pwsh.exe' || cmdLower === 'powershell' || cmdLower === 'powershell.exe';
  if (isPwsh) {
    const colonIdx = arg.indexOf(':');
    if (colonIdx > 0 && colonIdx + 1 < arg.length) {
      const head = normalizePwshFlagToken(arg.slice(0, colonIdx).toLowerCase());
      return INLINE_FLAG_SET.has(head) || isPwshInlineStopFlag(head);
    }
    return false;
  }
  const lower = arg.toLowerCase();
  if (cmdLower === 'cmd' || cmdLower === 'cmd.exe') {
    const parsed = parseCmdExeSwitchArg(arg);
    return parsed !== null && parsed.rest.length > 0;
  }
  return lower.startsWith('-c') && arg.length > 2;
}

const STANDALONE_REDIR_TOKENS = new Set(['>>', '<<', '<<<', '2>', '1>', '2>>', '1>>', '&>', '&>>', '2>&1', '1>&2', '|&']);
const ATTACHED_REDIR_RE = /^(?:[12&]?>>?|<<?<?|\|&)|(?:2>&1|1>&2|\|&)/;
const ANGLE_PLACEHOLDER_RE = /<[^<>]+>/g;
const FAT_ARROW_RE = /=>/g;
const THIN_ARROW_RE = /->/g;
const LEFT_ARROW_RE = /<-/g;
const UNSPACED_GT_RE = /[^\s=\->]>[^\s=]/;

function unquotedContainsOperator(arg: string, isShell: boolean, isPkgMgr: boolean): boolean {
  const trimmed = arg.trim();
  if (EXACT_SHELL_CHAR_SET.has(trimmed) || STANDALONE_REDIR_TOKENS.has(trimmed)) return true;
  if (!SHELL_OP_ANY_RE.test(arg)) return false;
  const strippedAngle = getUnquoted(arg).replace(ANGLE_PLACEHOLDER_RE, ''); // codeql[js/incomplete-multi-character-sanitization] -- fail-closed operator detector (residual < or > conservatively blocks), not an output sanitizer
  return EXACT_SHELL_CHARS.some(op => operatorIsUnsafe(strippedAngle, op, isShell, isPkgMgr));
}

function operatorIsUnsafe(strippedAngle: string, op: string, isShell: boolean, isPkgMgr: boolean): boolean {
  if (!strippedAngle.includes(op)) return false;
  let checkStr = strippedAngle;
  if (op === '>') {
    checkStr = checkStr.replace(FAT_ARROW_RE, '').replace(THIN_ARROW_RE, '');
    if (!checkStr.includes(op)) return false;
  } else if (op === '<') {
    checkStr = checkStr.replace(LEFT_ARROW_RE, '');
    if (!checkStr.includes(op)) return false;
  }
  const hasSpacesAround = checkStr.includes(` ${op} `) || checkStr.startsWith(`${op} `) || checkStr.endsWith(` ${op}`);
  if (checkStr.trim() === op) return true;
  if (isShell) return true;
  if (checkStr.includes('{') || checkStr.includes('[')) return false;
  if (!hasSpacesAround) return unspacedOperatorIsUnsafe(op, checkStr);
  if (isPkgMgr) return true;
  return false;
}

function unspacedOperatorIsUnsafe(op: string, checkStr: string): boolean {
  if (op === '|') return checkStr.includes('|&');
  if (op === '&&' || op === '||') return true;
  if (op === '>' || op === '<') {
    return ATTACHED_REDIR_RE.test(checkStr) || (op === '>' && UNSPACED_GT_RE.test(checkStr));
  }
  if (op === ';') {
    return checkStr.startsWith(';') || (!checkStr.startsWith('-') && !checkStr.startsWith('/') && !ENV_ASSIGN_PREFIX_RE.test(checkStr));
  }
  return false;
}
