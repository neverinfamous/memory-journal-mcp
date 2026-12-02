// @ts-nocheck
import {
  ENV_ASSIGN_RE, NODE_VALUE_FLAGS, SHELL_BODY_WRAPPER_VALUE_FLAGS,
  expandAttachedWrapperTokens, findPwshCommandIndex, findUnwrappedBodyCmdIndex, hasLuaInteractiveFlag,
  hasPipedNonStdinDebuggerFlag, isBodyScriptingReplInteractive, isBodyWinShellOrWslInteractive, isDoasInteractiveFlag,
  isSudoInteractiveFlag, isWrapperConsumingShortCluster, normalizeShellCmdToken, parseEnvSplitShortFlag, stripOutputRedirections,
} from './repl-body-parsers.js';
import { skipLeadingEnvOptionsAndAssigns, splitUnquotedShellSegments, tokenizeShellSegment, wrapperBase } from './repl-shell-quote-utils.js';
import { PY_VALUE_FLAGS, checkBodyPythonInteractiveArg, extractPosixHerestringTail, isNodeShortEvalCluster, isPerlExecShortCluster, isPerlValueShortCluster, isPwshValueFlag, isPythonValueShortCluster, isRubyValueShortCluster } from './repl-runtime-parsers.js';
import { findPosixShellCAndBody } from './system-command-context.js';
import {
  BODY_BATCH_REPLS,
  NODE_INSPECT_SUBCMD_REGEX,
  POSIX_PRE_C_FLAGS,
  REPL_BASE_SET,
  SHELL_CLI_BASE_SET,
  SH_SHORT_I_RE,
  TUI_BASE_SET,
  isAdbShellInteractive,
  isBodyBatchReplInteractive,
  matchInteractiveFlagInBody,
} from './repl-tui-rules.js';
export * from './repl-body-parsers.js';
export * from './repl-tui-rules.js';
export { splitUnquotedShellSegments, tokenizeShellSegment };

const SHELL_WRAPPER_SEG_RE = new RegExp(`^(?:[^\\s;|&\`'"]*[\\\\/])?(?:(?:pwsh|powershell|wsl)(?:\\.exe)?\\s+(?:(?:-c|-command)(?:\\s+|:)|\\/[cr](?:\\s+|[=:]))|(?:bash|sh|zsh|ash|dash)(?:\\.exe)?${POSIX_PRE_C_FLAGS}\\s+(?:(?!-command\\b)(?:-[a-bd-np-zA-BD-NP-Z]*c[a-np-zA-NP-Z]*|-[a-bd-np-zA-BD-NP-Z]*(?:c[a-np-zA-NP-Z]*[oO]|[oO][a-bd-np-zA-BD-NP-Z]*c)[a-zA-Z]*[ \\t]+[^\\s;|&'"]+)(?:\\s+|(?=['"]))|--command(?:\\s+|=))|cmd(?:\\.exe)?\\s+(?:\\/[^\\s;|&]+\\s+)*(?:\\/[^\\s;|&/]+)*\\/[cr](?:\\s+|[=:]|(?=\\S)))`, 'i');
const TRAILING_CMD_DELIMS_RE = /['")]+$/;
const CMD_WIN_EXT_RE = /\.(?:exe|cmd)$/i;
export const BODY_PM_WRAPPERS: ReadonlySet<string> = new Set(['npx', 'pnpx', 'bunx', 'pnpm', 'npm', 'yarn', 'bun']);
const BODY_PM_DELEGATE_SUBS: ReadonlySet<string> = new Set(['exec', 'x', 'dlx', 'run']);
const BODY_PM_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-C', '-c', '-p', '--package', '--dir', '--cwd', '--prefix', '--filter', '-F', '--userconfig', '-w', '--workspace',
  '--registry', '--cache', '--loglevel', '--globalconfig', '--store-dir', '--reporter', '--mutex',
  '--network-timeout', '--tag', '--access', '--otp', '--scope', '--auth-type', '--config',
]);
const BODY_HELP_FLAGS: ReadonlySet<string> = new Set(['--version', '-version', '--help', '-help', '-V', '-h']);
const BODY_JS_REPLS: ReadonlySet<string> = new Set(['node', 'bun', 'deno', 'tsx', 'ts-node']);
const BODY_ALWAYS_INTERACTIVE_REPLS: ReadonlySet<string> = new Set(['irb', 'pry', 'iex', 'tinker', 'ghci', 'hugs', 'ftp', 'telnet']);

const CONTAINER_SHELL_VALUE_FLAGS: ReadonlySet<string> = new Set(['-o', '+o', '-O', '+O', '--rcfile', '--init-file']);
const CONTAINER_SHELL_COMBINED_O_RE = /^[-+][a-zA-Z]*[oO][a-zA-Z]*$/;

export function isContainerShellNonInteractive(args: readonly string[], hasStdin = false): boolean {
  let sawExec = false, sawShellStdin = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === undefined) continue;
    if (a === '--') return hasStdin || (!sawShellStdin && (sawExec || i + 1 < args.length));
    if (a === '--interactive' || (!a.startsWith('--') && SH_SHORT_I_RE.test(a))) return false;
    if (a === '--version' || a === '--help') return true;
    const isShort = !a.startsWith('--') && a.startsWith('-'), isCombinedO = !a.startsWith('--') && CONTAINER_SHELL_COMBINED_O_RE.test(a);
    if (a === '-c' || a === '--command' || a.startsWith('--command=') || (isShort && /^-[a-bd-zA-BD-Z]*c/.test(a))) sawExec = true;
    else if (isShort && a.slice(1).includes('s')) sawShellStdin = true;
    if (CONTAINER_SHELL_VALUE_FLAGS.has(a) || isCombinedO) { i++; continue; }
    if (a.startsWith('-') || a.startsWith('+')) continue;
    return sawShellStdin ? (sawExec || hasStdin) : true;
  }
  return sawExec || hasStdin;
}

const PM_CALL_SHORT_NEXT_RE = /^-[a-bd-oq-zA-Z]*c$/;
const PM_CALL_SHORT_ATTACHED_RE = /^-[a-bd-oq-zA-Z]*c(.+)$/;
const PM_PKG_SHORT_NEXT_RE = /^-[a-bd-oq-zA-Z]*p$/;

function extractSlashCmdBase(tok: string): string {
  const slash = Math.max(tok.lastIndexOf('/'), tok.lastIndexOf('\\'));
  return (slash >= 0 ? tok.slice(slash + 1) : tok).replace(TRAILING_CMD_DELIMS_RE, '').replace(CMD_WIN_EXT_RE, '').toLowerCase();
}

function readBodyPmCallTarget(t: string, nextTok: string | undefined): { matched: true; result: { base: string; args: string[] } | null } | { matched: false } {
  const isCallNext = t === '-c' || t === '--call' || t === '--call=' || t === '-c=' || (!t.startsWith('--') && PM_CALL_SHORT_NEXT_RE.test(t));
  const attachedCall = !isCallNext
    ? (t.startsWith('--call=') ? t.slice(7) : (t.startsWith('-c=') ? t.slice(3) : (!t.startsWith('--') && PM_CALL_SHORT_ATTACHED_RE.test(t) ? t.slice(t.indexOf('c') + 1) : undefined)))
    : undefined;
  if (!isCallNext && attachedCall === undefined) return { matched: false };
  const callStr = isCallNext ? nextTok : attachedCall;
  if (callStr === undefined) return { matched: true, result: null };
  const innerToks = tokenizeShellSegment(callStr);
  if (innerToks.length === 0) return { matched: true, result: null };
  return { matched: true, result: { base: extractSlashCmdBase(innerToks[0] ?? ''), args: innerToks.slice(1) } };
}

export function unwrapBodyPmWrapperTokens(tokens: readonly string[], allowRunSub = true): { base: string; args: string[] } | null {
  if (tokens.length === 0) return null;
  const firstBase = extractSlashCmdBase(tokens[0] ?? '');
  if (!BODY_PM_WRAPPERS.has(firstBase)) return null;
  let sawSub = firstBase === 'npx' || firstBase === 'pnpx' || firstBase === 'bunx';
  const implicitYarn = firstBase === 'yarn' && allowRunSub;
  const supportsCall = firstBase === 'npx' || firstBase === 'bunx' || firstBase === 'npm';
  for (let i = 1; i < tokens.length; i++) {
    const t = tokens[i];
    if (t === undefined) return null;
    if (t === '--') {
      if ((!sawSub && !implicitYarn) || i + 1 >= tokens.length) return null;
      return { base: extractSlashCmdBase(tokens[i + 1] ?? ''), args: tokens.slice(i + 2) };
    }
    const low = t.toLowerCase();
    if (!sawSub && BODY_PM_DELEGATE_SUBS.has(low) && (allowRunSub || low !== 'run')) { sawSub = true; continue; }
    if (supportsCall && sawSub) {
      const callTarget = readBodyPmCallTarget(t, tokens[i + 1]);
      if (callTarget.matched) return callTarget.result;
    }
    if (BODY_PM_VALUE_FLAGS.has(t) || (sawSub && (t === '-p' || t === '--package' || (!t.startsWith('--') && PM_PKG_SHORT_NEXT_RE.test(t))))) { i++; continue; }
    if (t.startsWith('-')) continue;
    if (!sawSub && !implicitYarn) return null;
    return { base: extractSlashCmdBase(t), args: tokens.slice(i + 1) };
  }
  return null;
}

const SHELL_WRAPPER_CHAIN_SET: ReadonlySet<string> = new Set([
  'sudo', 'sudo.exe', 'env', 'env.exe', 'timeout', 'timeout.exe', 'doas', 'nohup', 'stdbuf',
  'time', 'exec', 'wsl', 'wsl.exe', 'nice', 'nice.exe', 'ionice', 'ionice.exe', 'setsid', 'chrt', 'taskset',
]);

function unwrapEnvSplitStringArg(curArgs: readonly string[], idx: number): { cmdBasename: string; args: string[] } | null {
  const a = curArgs[idx] ?? '';
  const splitOpt = a === '--split-string' || a.startsWith('--split-string=') ? null : parseEnvSplitShortFlag(a);
  const splitVal = a.startsWith('--split-string=')
    ? a.slice('--split-string='.length)
    : (a === '--split-string' ? curArgs[idx + 1] : (splitOpt !== null ? (splitOpt.attached.length > 0 ? splitOpt.attached : curArgs[idx + 1]) : undefined));
  if (splitVal === undefined) return null;
  const consumesNext = a === '--split-string' || splitOpt?.attached.length === 0;
  const combined = [...tokenizeShellSegment(splitVal), ...curArgs.slice(idx + (consumesNext ? 2 : 1))];
  const k = skipLeadingEnvOptionsAndAssigns(combined);
  if (k >= combined.length) return null;
  return { cmdBasename: (combined[k] ?? '').replace(/^.*[/\\]/, '').toLowerCase(), args: combined.slice(k + 1) };
}

export function unwrapShellWrapperChain(cmdBasename: string, args: readonly string[], includePm: boolean | 'exec-only' = true): { cmdBasename: string; args: string[]; viaWsl: boolean; wasUnwrapped: boolean } {
  const slashNorm = cmdBasename.includes('/') || cmdBasename.includes('\\') ? cmdBasename.replace(/^.*[/\\]/, '') : cmdBasename;
  let curBase = slashNorm.toLowerCase();
  let curArgs: readonly string[] = args;
  let cloned = false;
  let viaWsl = false;
  for (let depth = 0; depth < 16; depth++) {
    if (!SHELL_WRAPPER_CHAIN_SET.has(curBase)) {
      if (includePm === false) break;
      const cleanBase = extractSlashCmdBase(curBase);
      if (!BODY_PM_WRAPPERS.has(cleanBase)) break;
      const pm = unwrapBodyPmWrapperTokens([curBase, ...curArgs], includePm !== 'exec-only');
      if (pm === null) break;
      curBase = pm.base;
      curArgs = pm.args;
      cloned = true;
      continue;
    }
    const noExt = curBase.replace(/\.(?:exe|cmd)$/i, '');
    if (noExt === 'wsl') viaWsl = true;
    const valFlags = SHELL_BODY_WRAPPER_VALUE_FLAGS[curBase] ?? SHELL_BODY_WRAPPER_VALUE_FLAGS[noExt];
    let skippedPosArg = false;
    let sawPidFlag = false;
    let nextIdx = -1;
    for (let i = 0; i < curArgs.length; i++) {
      const a = curArgs[i];
      if (a === undefined || a === '--') {
        const skipOffset = a === '--' && (noExt === 'timeout' || ((noExt === 'taskset' || noExt === 'chrt') && !sawPidFlag)) && !skippedPosArg ? 2 : 1;
        if (a === '--' && i + skipOffset < curArgs.length) nextIdx = i + skipOffset;
        break;
      }
      if ((noExt === 'sudo' && isSudoInteractiveFlag(a)) || (noExt === 'doas' && isDoasInteractiveFlag(a))) return { cmdBasename: 'bash', args: [], viaWsl, wasUnwrapped: true };
      const flagKey = noExt === 'wsl' ? a.toLowerCase() : a;
      if (noExt === 'wsl' && (flagKey === '-e' || flagKey === '--exec')) { nextIdx = i + 1; break; }
      if (noExt === 'env') {
        const envSplit = unwrapEnvSplitStringArg(curArgs, i);
        if (envSplit !== null) { curBase = envSplit.cmdBasename; curArgs = envSplit.args; cloned = true; nextIdx = -2; break; }
      }
      if ((noExt === 'taskset' || noExt === 'chrt') && (a === '-p' || a === '--pid')) sawPidFlag = true;
      if ((valFlags !== undefined && valFlags.has(flagKey)) || isWrapperConsumingShortCluster(noExt, a)) { i++; continue; }
      if (a.startsWith('-')) continue;
      if ((noExt === 'env' || noExt === 'sudo') && ENV_ASSIGN_RE.test(a)) continue;
      if (!skippedPosArg && (noExt === 'timeout' || ((noExt === 'taskset' || noExt === 'chrt') && !sawPidFlag))) { skippedPosArg = true; continue; }
      nextIdx = i;
      break;
    }
    if (nextIdx === -2) continue;
    if (nextIdx === -1 || curArgs[nextIdx] === undefined) break;
    const innerCmd = curArgs[nextIdx] ?? '';
    curBase = (innerCmd.includes('/') || innerCmd.includes('\\') ? innerCmd.replace(/^.*[/\\]/, '') : innerCmd).toLowerCase();
    curArgs = curArgs.slice(nextIdx + 1);
    cloned = true;
  }
  return { cmdBasename: curBase, args: cloned ? [...curArgs] : [...args], viaWsl, wasUnwrapped: cloned };
}

const BODY_JS_SUBCMDS: ReadonlySet<string> = new Set(['run', 'test', 'bench', 'serve', 'task', 'eval', 'x', 'exec']);
const BODY_FALSY_WATCH_VALS: ReadonlySet<string> = new Set(['false', '0', 'no', 'off']);

const BODY_POSIX_SHELLS: ReadonlySet<string> = new Set(['bash', 'sh', 'zsh', 'ash', 'dash']);

function checkBodyJsFlag(rawKey: string, normKey: string, watchEnabled: boolean): 'interactive' | 'exec' | null {
  if (rawKey === '-i' || normKey === '--interactive' || normKey === '--inspect' || normKey === '--inspect-brk' || normKey === '--inspect-wait' || normKey === '--inspect-port' || normKey === '--debug-port' || (watchEnabled && (normKey === '--hot' || normKey === '--watch' || normKey === '--watch-path' || normKey === '--watch-hmr' || normKey === '--watchall'))) return 'interactive';
  if (rawKey === '-e' || normKey === '--eval' || rawKey === '-p' || normKey === '--print' || isNodeShortEvalCluster(rawKey)) return 'exec';
  return null;
}

function checkBodyPosixShellArg(rawKey: string, normKey: string): 'interactive' | 'non_interactive' | 'stdin' | null {
  if (normKey === '--interactive' || (!rawKey.startsWith('--') && SH_SHORT_I_RE.test(rawKey))) return 'interactive';
  if (rawKey === '-c' || normKey === '--command' || (rawKey.startsWith('-') && !rawKey.startsWith('--') && rawKey.slice(1).includes('c'))) return 'non_interactive';
  if (!rawKey.startsWith('--') && rawKey.startsWith('-') && rawKey.slice(1).includes('s')) return 'stdin';
  return null;
}

function shouldSkipBodyFlagValue(base: string, rawKey: string, normKey: string, isJs: boolean, isPosixShell: boolean): boolean {
  if (isJs) return NODE_VALUE_FLAGS.has(rawKey) || NODE_VALUE_FLAGS.has(normKey) || ((base === 'bun' || base === 'deno') && rawKey === '-c');
  if (base === 'python' || base === 'python3') return PY_VALUE_FLAGS.has(rawKey) || isPythonValueShortCluster(rawKey);
  if (base === 'lua') return rawKey === '-l';
  if (isPosixShell) return CONTAINER_SHELL_VALUE_FLAGS.has(rawKey) || (CONTAINER_SHELL_COMBINED_O_RE.test(rawKey) && !rawKey.slice(1).includes('c'));
  return false;
}

function isBodyJsPyShellReplInteractive(base: string, restArgs: readonly string[]): boolean {
  const isJs = BODY_JS_REPLS.has(base), isPy = base === 'python' || base === 'python3', isPosixShell = BODY_POSIX_SHELLS.has(base);
  let skippedJsSubcmd = !(base === 'bun' || base === 'deno'), sawJsExec = false, sawShellExec = false, sawShellStdin = false;
  for (let i = 0; i < restArgs.length; i++) {
    const a = restArgs[i] ?? '';
    if (a === '--') return (isPosixShell && sawShellStdin && !sawShellExec) || !(i + 1 < restArgs.length || sawJsExec || sawShellExec);
    const eq = a.indexOf('=');
    const rawKey = eq === -1 ? a : a.slice(0, eq), lowKey = rawKey.toLowerCase();
    const normKey = lowKey.startsWith('--') ? `--${lowKey.slice(2).replaceAll('_', '-')}` : lowKey;
    const watchEnabled = eq === -1 || !BODY_FALSY_WATCH_VALS.has(a.slice(eq + 1).toLowerCase());
    const jsRes = isJs ? checkBodyJsFlag(rawKey, normKey, watchEnabled) : null;
    if (jsRes === 'interactive') return true;
    if (jsRes === 'exec') { sawJsExec = true; if (eq === -1) i++; continue; }
    if (isPy) { const pyRes = checkBodyPythonInteractiveArg(rawKey, normKey, a, eq, restArgs[i + 1]); if (pyRes !== null) return pyRes; }
    if (base === 'lua' && (rawKey === '-e' || rawKey.startsWith('-e'))) return false;
    const shRes = isPosixShell ? checkBodyPosixShellArg(rawKey, normKey) : null;
    if (shRes === 'interactive') return true;
    if (shRes === 'non_interactive') { sawShellExec = true; if (eq === -1 && CONTAINER_SHELL_COMBINED_O_RE.test(rawKey)) i++; continue; }
    if (shRes === 'stdin') sawShellStdin = true;
    if (eq === -1 && shouldSkipBodyFlagValue(base, rawKey, normKey, isJs, isPosixShell)) { i++; continue; }
    if (a.startsWith('-') || (isPosixShell && a.startsWith('+') && a.length > 1)) continue;
    if (isJs && (((base === 'bun' || base === 'deno') && a === 'repl') || (base === 'tsx' && a === 'watch') || (base === 'node' && a === 'inspect'))) return true;
    if (isJs && !skippedJsSubcmd && BODY_JS_SUBCMDS.has(a)) { skippedJsSubcmd = true; sawJsExec = true; continue; }
    if (isPosixShell && sawShellStdin && !sawShellExec) return true;
    return false;
  }
  return !(sawJsExec || sawShellExec);
}

const BODY_CMD_SWITCH_RE = /^(?:\/[^/\s]+)*\/[ckr](?:$|[=:])/;
const BODY_V_VERSION_BASES: ReadonlySet<string> = new Set(['node', 'bun', 'tsx', 'ts-node', 'lua', 'wsl']);
const BODY_PERL_HELP_VAL_SET: ReadonlySet<string> = new Set(['-I', '-F', '-e', '-E']);
const BODY_RUBY_HELP_VAL_SET: ReadonlySet<string> = new Set(['-I', '-r', '-C', '-F', '-K', '-E', '--encoding', '-e']);
const BODY_PHP_HELP_VAL_SET: ReadonlySet<string> = new Set(['-c', '-d', '-z', '--php-ini', '--define', '--zend-extension', '-r']);

function shouldSkipHelpScannerValue(base: string, rawKey: string, normKey: string, isJs: boolean, isPosixShell: boolean): boolean {
  if (shouldSkipBodyFlagValue(base, rawKey, normKey, isJs, isPosixShell)) return true;
  if (isJs && (rawKey === '-e' || normKey === '--eval' || rawKey === '-p' || normKey === '--print' || isNodeShortEvalCluster(rawKey))) return true;
  if (base === 'perl') return BODY_PERL_HELP_VAL_SET.has(rawKey) || isPerlExecShortCluster(rawKey) || isPerlValueShortCluster(rawKey);
  if (base === 'ruby') return BODY_RUBY_HELP_VAL_SET.has(rawKey) || isRubyValueShortCluster(rawKey);
  if (base === 'php') return BODY_PHP_HELP_VAL_SET.has(rawKey);
  if (base === 'lua') return rawKey === '-e';
  if (base === 'python' || base === 'python3') return rawKey === '-c' || rawKey === '-m';
  if (isPosixShell) return rawKey === '-c' || normKey === '--command' || (!rawKey.startsWith('--') && rawKey.startsWith('-') && !CONTAINER_SHELL_COMBINED_O_RE.test(rawKey) && rawKey.slice(1).includes('c'));
  return (base === 'pwsh' || base === 'powershell') && !(normKey.length >= 2 && '-version'.startsWith(normKey)) && isPwshValueFlag(normKey);
}

function hasBodyPreDashHelpFlag(base: string, restArgs: readonly string[]): boolean {
  if (base === 'cmd') {
    for (const a of restArgs) {
      const low = a.toLowerCase();
      if (low === '/?') return true;
      if (BODY_CMD_SWITCH_RE.test(low)) return false;
    }
    return false;
  }
  const isPosixShell = BODY_POSIX_SHELLS.has(base), isJs = BODY_JS_REPLS.has(base), isPy = base === 'python' || base === 'python3';
  const stopsAtPos = isPosixShell || isPy || base === 'perl' || base === 'ruby' || base === 'php' || base === 'lua' || base === 'node';
  for (let i = 0; i < restArgs.length; i++) {
    const a = restArgs[i];
    if (a === undefined || a === '--') break;
    if (isPosixShell && (a === '-h' || a === '-V')) continue;
    if (base === 'pwsh' || base === 'powershell') {
      const low = a.toLowerCase();
      if (low.length >= 2 && '-version'.startsWith(low) && /^\d+(?:\.\d+)*$/.test(restArgs[i + 1] ?? '')) { i++; continue; }
      if (BODY_HELP_FLAGS.has(low)) return true;
    }
    if (BODY_HELP_FLAGS.has(a)) return true;
    if (a === '-v' && BODY_V_VERSION_BASES.has(base)) return true;
    if ((base === 'pwsh' || base === 'powershell') && a.toLowerCase() === '-v' && i === restArgs.length - 1) return true;
    const eq = a.indexOf('=');
    const rawKey = eq === -1 ? a : a.slice(0, eq);
    const normKey = rawKey.toLowerCase().startsWith('--') ? `--${rawKey.toLowerCase().slice(2).replaceAll('_', '-')}` : rawKey.toLowerCase();
    if (eq === -1 && shouldSkipHelpScannerValue(base, rawKey, normKey, isJs, isPosixShell)) { i++; continue; }
    if (!a.startsWith('-') && !(isPosixShell && a.startsWith('+'))) {
      if (stopsAtPos || (isJs && !BODY_JS_SUBCMDS.has(a))) break;
    }
  }
  return false;
}

function isBodySegmentInteractiveRepl(base: string, restArgs: readonly string[]): boolean {
  if (hasBodyPreDashHelpFlag(base, restArgs)) return false;
  if (base === 'ghci') {
    const dd = restArgs.indexOf('--');
    const pre = dd === -1 ? restArgs : restArgs.slice(0, dd);
    return !pre.some(a => a === '-e' || a.startsWith('-e=') || a === '--eval');
  }
  if (BODY_ALWAYS_INTERACTIVE_REPLS.has(base)) return true;
  if (base === 'cmd' || base === 'pwsh' || base === 'powershell' || base === 'wsl') return isBodyWinShellOrWslInteractive(base, restArgs);
  if (base === 'php' || base === 'perl' || base === 'ruby') return isBodyScriptingReplInteractive(base, restArgs);
  if (base === 'erl') { const dd = restArgs.indexOf('--'); return !(dd === -1 ? restArgs : restArgs.slice(0, dd)).some(a => a === '-noshell' || a === '-eval' || a === '-s' || a === '-run'); }
  if (BODY_BATCH_REPLS.has(base)) return isBodyBatchReplInteractive(restArgs);
  if (base === 'adb') return isAdbShellInteractive(restArgs);
  if (base === 'lua' && hasLuaInteractiveFlag(restArgs)) return true;
  if (BODY_JS_REPLS.has(base) || base === 'python' || base === 'python3' || BODY_POSIX_SHELLS.has(base) || base === 'lua') {
    return isBodyJsPyShellReplInteractive(base, restArgs);
  }
  return false;
}

function startsWithShellCliBase(seg: string): boolean {
  let end = 0;
  while (end < seg.length) {
    const c = seg.charCodeAt(end);
    if (c === 32 || c === 9 || c === 13 || c === 10 || c === 58 || c === 60 || c === 62) break;
    end++;
  }
  const tok = seg.slice(0, end).toLowerCase();
  const slash = Math.max(tok.lastIndexOf('/'), tok.lastIndexOf('\\'));
  const file = slash >= 0 ? tok.slice(slash + 1) : tok;
  const base = file.endsWith('.exe') ? file.slice(0, -4) : file;
  return SHELL_CLI_BASE_SET.has(base);
}

function extractFallbackShellTail(seg: string): string {
  const segToks = tokenizeShellSegment(seg);
  const head = wrapperBase(segToks[0] ?? '').replace(CMD_WIN_EXT_RE, '').toLowerCase();
  if (head === 'pwsh' || head === 'powershell') {
    const { cmdIdx } = findPwshCommandIndex(segToks.slice(1));
    if (cmdIdx === -1) return seg;
    const tok = segToks[1 + cmdIdx] ?? '', colonIdx = tok.indexOf(':');
    const tail = colonIdx !== -1 ? [tok.slice(colonIdx + 1), ...segToks.slice(2 + cmdIdx)] : segToks.slice(2 + cmdIdx);
    return tail.length > 0 ? tail.join(' ').trimStart() : seg;
  }
  const { bodyIdx } = findPosixShellCAndBody(segToks.slice(1));
  return bodyIdx !== -1 ? segToks.slice(1 + bodyIdx).join(' ').trimStart() : (extractPosixHerestringTail(seg, head, false) ?? seg);
}

function matchSegmentHeadCmd(body: string, segStart: number, segEnd: number, mode: 'tui' | 'repl'): string | null {
  let prevIsPipeOrRedir = false;
  if (mode === 'repl') {
    let prevIdx = segStart - 1;
    while (prevIdx >= 0 && (body.charCodeAt(prevIdx) === 32 || body.charCodeAt(prevIdx) === 9 || body.charCodeAt(prevIdx) === 13)) prevIdx--;
    const prevCh = prevIdx >= 0 ? body[prevIdx] : '';
    prevIsPipeOrRedir = (prevCh === '|' && (prevIdx === 0 || body[prevIdx - 1] !== '|')) || prevCh === '<';
  }
  let seg = body.slice(segStart, segEnd).trim();
  if (seg.length === 0) return null;
  if (startsWithShellCliBase(seg)) {
    const wrapMatch = SHELL_WRAPPER_SEG_RE.exec(seg);
    seg = wrapMatch !== null ? seg.slice(wrapMatch[0].length).trimStart() : extractFallbackShellTail(seg);
  }
  while (seg.length > 0 && (seg[0] === "'" || seg[0] === '"' || seg[0] === '(')) seg = seg.slice(1).trimStart();
  if (seg.length === 0) return null;
  let wsIdx = 0;
  while (wsIdx < seg.length) {
    const c = seg.charCodeAt(wsIdx);
    if (c === 32 || c === 9 || c === 13 || c === 10 || c === 62 || c === 60) break;
    wsIdx++;
  }
  const rawTok = seg.slice(0, wsIdx), lastCh = rawTok.length > 0 ? rawTok.charCodeAt(rawTok.length - 1) : 0;
  const cleanTok = normalizeShellCmdToken((lastCh === 39 || lastCh === 34 || lastCh === 41) ? rawTok.replace(TRAILING_CMD_DELIMS_RE, '') : rawTok);
  const slash = Math.max(cleanTok.lastIndexOf('/'), cleanTok.lastIndexOf('\\')), rawBase = slash >= 0 ? cleanTok.slice(slash + 1) : cleanTok;
  let base = (rawBase.includes('.') ? rawBase.replace(CMD_WIN_EXT_RE, '') : rawBase).toLowerCase(), segRest = seg.slice(wsIdx).trim();
  const hadInputRedir = segRest.includes('<');
  let pmUnwrapped = false, unwrappedArgs: string[] | undefined;
  if (BODY_PM_WRAPPERS.has(base) && segRest.length > 0) {
    const tokens = stripOutputRedirections(seg.split(/\s+/).filter(tok => tok.length > 0 && !ENV_ASSIGN_RE.test(tok)));
    if (mode === 'repl' && !hadInputRedir && !prevIsPipeOrRedir && base === 'bun' && isBodySegmentInteractiveRepl('bun', tokens.slice(1))) return 'bun';
    const pm = unwrapBodyPmWrapperTokens(tokens);
    if (pm !== null) { pmUnwrapped = true; base = pm.base; unwrappedArgs = pm.args; segRest = pm.args.join(' '); }
  }
  if (mode === 'tui') return TUI_BASE_SET.has(base) ? base : null;
  if (!REPL_BASE_SET.has(base)) return null;
  if (prevIsPipeOrRedir || hadInputRedir || segRest.includes('<')) {
    if (!pmUnwrapped) return hasPipedNonStdinDebuggerFlag(base, segRest) ? base : null;
    const restTokens = stripOutputRedirections(unwrappedArgs ?? []), rebuilt = `${base} ${restTokens.join(' ')}`;
    return (matchInteractiveFlagInBody(rebuilt) !== null || NODE_INSPECT_SUBCMD_REGEX.test(rebuilt) || (base === 'lua' && hasLuaInteractiveFlag(restTokens)) || ((base === 'bun' || base === 'deno') && restTokens[0] === 'repl')) ? base : null;
  }
  if (segRest.length === 0 || segRest === "'" || segRest === '"' || segRest === ')') return base;
  const restTokens = stripOutputRedirections(unwrappedArgs ?? segRest.replace(TRAILING_CMD_DELIMS_RE, '').split(/\s+/).filter(Boolean));
  return restTokens.length === 0 || isBodySegmentInteractiveRepl(base, restTokens) ? base : null;
}

export function findBlockedTuiOrReplInBody(body: string, mode: 'tui' | 'repl'): string | null {
  const res = findBlockedTuiAndReplInBody(body, mode === 'tui', mode === 'repl');
  return mode === 'tui' ? res.tuiCmd : res.replCmd;
}

export function findBlockedTuiAndReplInBody(
  body: string,
  checkTui: boolean,
  checkRepl: boolean,
): { tuiCmd: string | null; replCmd: string | null } {
  const len = body.length;
  let segStart = 0;
  let replCmd: string | null = null;
  for (let i = 0; i <= len; i++) {
    const ch = i < len ? body[i] : ';';
    if (ch !== ';' && ch !== '\n' && ch !== '&' && ch !== '|' && ch !== '{' && ch !== '}' && ch !== '(' && ch !== ')' && ch !== '`' && !(ch === '$' && body[i + 1] === '(')) {
      continue;
    }
    if (i > segStart) {
      if (checkTui) {
        const tuiHit = matchSegmentHeadCmd(body, segStart, i, 'tui');
        if (tuiHit !== null) return { tuiCmd: tuiHit, replCmd };
      }
      if (checkRepl && replCmd === null) {
        replCmd = matchSegmentHeadCmd(body, segStart, i, 'repl');
        if (!checkTui && replCmd !== null) return { tuiCmd: null, replCmd };
      }
    }
    if (ch === '$' && body[i + 1] === '(') i++;
    segStart = i + 1;
  }
  return { tuiCmd: null, replCmd };
}

const PM_WATCH_FAST_RE = /\b(?:nodemon|ts-node-dev|watch)\b/i;

function isPrePositionalWatchHelp(args: readonly string[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--help' || a === '--version' || a === '-h' || a === '-v') return true;
    if (a === undefined || a === '--' || !a.startsWith('-')) return false;
    if (a === '-n' || a === '--interval') i++;
  }
  return false;
}

export function findPmWrappedWatchInBody(body: string): string | null {
  if (!PM_WATCH_FAST_RE.test(body)) return null;
  for (const seg of splitUnquotedShellSegments(body)) {
    if (!PM_WATCH_FAST_RE.test(seg)) continue;
    const tokens = expandAttachedWrapperTokens(tokenizeShellSegment(seg));
    const cmdIdx = findUnwrappedBodyCmdIndex(tokens), rawCmd = tokens[cmdIdx];
    if (rawCmd === undefined || !BODY_PM_WRAPPERS.has(extractSlashCmdBase(rawCmd))) continue;
    const pm = unwrapBodyPmWrapperTokens(tokens.slice(cmdIdx));
    if (pm === null) continue;
    if (pm.base === 'nodemon' || pm.base === 'ts-node-dev') return pm.base;
    if (pm.base === 'watch' && pm.args.length > 0 && !isPrePositionalWatchHelp(pm.args)) return 'watch';
  }
  return null;
}

