// @ts-nocheck
import { parseCmdExeSwitchArg } from '../path-convert.js';
import { findPosixShellCAndBody, isPwshCommandFlag, isPwshEncodedCommandFlag, isPwshFileFlag } from './system-command-context.js';

const PWSH_BACKTICK_ESC_RE = /`(?![0abefnrtv\r\n])([^\r\n])/g;
const POSIX_HERE_SHELLS: ReadonlySet<string> = new Set(['bash', 'sh', 'zsh', 'ash', 'dash']);
const IFS_PARAM_RE = /^IFS(?=$|[:}\-+?=])/;
const PARAM_FALLBACK_RE = /^(?:[A-Za-z_][A-Za-z0-9_]*|\d+|[@*?#$!-]):?[-+=?]([\s\S]*)$/;
const CONTAINER_PWSH_UI_RE = /\b(?:Get-Credential|Show-Command|Out-GridView|Read-Host|PromptForChoice)\b/i;
const PWSH_VER_NUM_RE = /^\d+(?:\.\d+)*$/;

export function stripPwshBacktickEscapes(text: string): string {
  return text.includes('`') ? text.replace(PWSH_BACKTICK_ESC_RE, '$1') : text;
}

/** [INTENT]: Normalize unquoted POSIX ${VAR} parameter expansions (${IFS} -> space, fallback/alt RHS preserved). */
export function normalizePosixParamExpansions(text: string, depth = 0): string {
  if (depth >= 4 || !text.includes('${')) return text;
  let out = '', last = 0, quote = '', esc = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i] ?? '';
    if (quote.length > 0) {
      if (esc) { esc = false; continue; }
      if (quote === '"' && ch === '\\') { esc = true; continue; }
      if (ch === quote) quote = '';
      continue;
    }
    if (esc) { esc = false; continue; }
    if (ch === '\\') { esc = true; continue; }
    if (ch === "'" || ch === '"') { quote = ch; continue; }
    if (ch !== '$' || text[i + 1] !== '{') continue;
    let braceDepth = 1, j = i + 2;
    while (j < text.length && braceDepth > 0) {
      const c = text[j] ?? '';
      if (c === '\\') { j += 2; continue; }
      if (c === '{') braceDepth++;
      else if (c === '}') braceDepth--;
      j++;
    }
    if (braceDepth !== 0) continue;
    const inner = text.slice(i + 2, j - 1);
    const fbMatch = !IFS_PARAM_RE.test(inner) ? PARAM_FALLBACK_RE.exec(inner) : null;
    const replacement = IFS_PARAM_RE.test(inner) ? ' ' : (fbMatch?.[1] !== undefined ? normalizePosixParamExpansions(fbMatch[1], depth + 1) : '');
    out += `${text.slice(last, i)}${replacement}`;
    last = j;
    i = j - 1;
  }
  return last === 0 ? text : `${out}${text.slice(last)}`;
}

export function isContainerPwshNonInteractive(args: readonly string[], hasStdin = false): boolean {
  const { cmdIdx, boundary } = findPwshCommandIndex(args);
  let sawHelpOrBareV = false;
  for (let i = 0; i < boundary; i++) {
    const a = (args[i] ?? '').toLowerCase();
    const colonIdx = a.indexOf(':');
    const head = colonIdx !== -1 ? a.slice(0, colonIdx) : a;
    const val = colonIdx !== -1 ? a.slice(colonIdx + 1) : '';
    if (head.length >= 4 && '-noexit'.startsWith(head) && val !== 'false' && val !== '$false' && val !== '0') return false;
    if (a === '-h' || a === '--help' || a === '-?' || a === '--version') sawHelpOrBareV = true;
    else if (a.length >= 2 && '-version'.startsWith(a)) {
      if (PWSH_VER_NUM_RE.test(args[i + 1] ?? '')) i++;
      else if (a === '-v' && i === boundary - 1) sawHelpOrBareV = true;
    } else if (isPwshValueFlag(a)) i++;
  }
  const bLow = (args[boundary] ?? '').toLowerCase();
  const bHead = bLow.includes(':') ? bLow.slice(0, bLow.indexOf(':')) : bLow;
  if (cmdIdx === -1) return hasStdin || sawHelpOrBareV || isPwshFileFlag(bHead) || isPwshEncodedCommandFlag(bHead);
  const cmdTok = args[cmdIdx] ?? '';
  const body = cmdTok.includes(':') ? [cmdTok.slice(cmdTok.indexOf(':') + 1), ...args.slice(cmdIdx + 1)].join(' ') : args.slice(cmdIdx + 1).join(' ');
  return !CONTAINER_PWSH_UI_RE.test(stripPwshBacktickEscapes(body));
}

export function extractGluedHerestringPrefix(
  segTokens: readonly string[],
  isNestedPrefixFn: (tokens: readonly string[], cmdIdx: number) => boolean,
): string | null {
  const lastTok = segTokens[segTokens.length - 1] ?? '';
  const hereIdx = lastTok.indexOf('<<<');
  if (hereIdx === -1) return null;
  const prefixTokens = [...segTokens.slice(0, -1), lastTok.slice(0, hereIdx + 3)];
  return isNestedPrefixFn(prefixTokens, prefixTokens.length === 1 ? 0 : -1) ? lastTok.slice(hereIdx + 3) : null;
}

export function extractPosixHerestringTail(seg: string, head: string, hasCBody: boolean): string | null {
  if (hasCBody) return null;
  const hereIdx = seg.indexOf('<<<');
  if (hereIdx === -1) return null;
  const cleanHead = head.split(/[<>]/, 1)[0] ?? '';
  const firstTok = (seg.slice(0, hereIdx).trimEnd().split(/\s+/)[0] ?? '').split(/[<>]/, 1)[0] ?? '';
  const slash = Math.max(firstTok.lastIndexOf('/'), firstTok.lastIndexOf('\\'));
  const fBase = (slash >= 0 ? firstTok.slice(slash + 1) : firstTok).toLowerCase().replace(/\.exe$/, '');
  if (!POSIX_HERE_SHELLS.has(cleanHead) && !POSIX_HERE_SHELLS.has(fBase)) return null;
  const tail = seg.slice(hereIdx + 3).trimStart();
  return tail.length > 0 ? tail : null;
}

const ENV_ASSIGN_TOK_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;
const PRE_CMD_HERESTR_TOK_RE = /^(?:\d*|[A-Za-z_][A-Za-z0-9_]*=|(?:[0-9]+|&)?(?:>>?|<>|<&|>&)\S*)$/;
const HERESTR_FD_PREFIX_RE = /^(?:\d*|(?:[0-9]+|&)?(?:>>?|<>|<&|>&)\S*)$/;
const SEGMENT_END_SPLIT_RE = /[;\n&|(){}]/;
const HERESTR_REDIR_TOK_RE = /^(?:[0-9]+|&)?(?:>>?|<>|<&|>&|<<<?)\S*$/;
const HERESTR_BARE_REDIR_TOK_RE = /^(?:[0-9]+|&)?(?:>>?|<>|<&|>&|<<<?)$/;
const HERE_WRAP_VAL_FLAGS: Readonly<Record<string, ReadonlySet<string>>> = {
  env: new Set(['-u', '--unset', '-C', '--chdir', '-a', '--argv0', '-S', '--split-string']),
  sudo: new Set(['-u', '--user', '-g', '--group', '-h', '--host', '-p', '--prompt', '-r', '--role', '-t', '--type', '-C', '--close-from', '-D', '--chdir', '-T', '--command-timeout', '-U', '--other-user', '-R', '--chroot', '-a', '--auth-type']),
  doas: new Set(['-u', '-C']),
  timeout: new Set(['-k', '--kill-after', '-s', '--signal']),
  time: new Set(['-o', '--output', '-f', '--format']),
  stdbuf: new Set(['-i', '--input', '-o', '--output', '-e', '--error']),
  nice: new Set(['-n', '--adjustment']),
  ionice: new Set(['-c', '--class', '-n', '--classdata', '-p', '-P', '-u']),
  chrt: new Set(['-p', '-T', '--sched-runtime', '-P', '--sched-period', '-D', '--sched-deadline']),
  exec: new Set(['-a']),
};
const HERE_POS_ARG_WRAPPERS: ReadonlySet<string> = new Set(['timeout', 'chrt', 'taskset']);
const HERE_EXTRA_WRAPPERS: ReadonlySet<string> = new Set(['command', 'builtin', 'nohup', 'setsid']);
const HERE_BS_ESC_RE = /\\(.)/g;
const HERE_QUOTES_RE = /['"]/g;

function normalizeHerestrTok(tok: string): string {
  return tok.replace(HERE_BS_ESC_RE, '$1').replace(HERE_QUOTES_RE, '');
}

function startsWithPosixShellNoC(toks: readonly string[]): boolean {
  let i = 0, activeWrap = '', skippedPos = false, sawPid = false;
  while (i < toks.length) {
    const t = normalizeHerestrTok(toks[i] ?? '');
    if (HERESTR_REDIR_TOK_RE.test(t)) { i += HERESTR_BARE_REDIR_TOK_RE.test(t) ? 2 : 1; continue; }
    if (activeWrap.length > 0) {
      if (t === '--') { activeWrap = ''; i++; continue; }
      if (t.startsWith('-')) {
        if ((activeWrap === 'chrt' || activeWrap === 'taskset') && (t === '-p' || t === '--pid')) sawPid = true;
        i += (!t.includes('=') && HERE_WRAP_VAL_FLAGS[activeWrap]?.has(t) === true) ? 2 : 1;
        continue;
      }
      if (!skippedPos && HERE_POS_ARG_WRAPPERS.has(activeWrap) && (activeWrap === 'timeout' || !sawPid)) { skippedPos = true; i++; continue; }
      if ((activeWrap === 'sudo' || activeWrap === 'env') && ENV_ASSIGN_TOK_RE.test(t)) { i++; continue; }
      activeWrap = '';
    }
    if (ENV_ASSIGN_TOK_RE.test(t)) { i++; continue; }
    const slash = Math.max(t.lastIndexOf('/'), t.lastIndexOf('\\'));
    const base = (slash >= 0 ? t.slice(slash + 1) : t).toLowerCase().replace(/\.exe$/, '');
    if (Object.hasOwn(HERE_WRAP_VAL_FLAGS, base) || HERE_EXTRA_WRAPPERS.has(base)) { activeWrap = base; skippedPos = false; sawPid = false; i++; continue; }
    return POSIX_HERE_SHELLS.has(base) && findPosixShellCAndBody(toks.slice(i + 1).map(normalizeHerestrTok)).flagIdx === -1;
  }
  return false;
}

export function extractPreCmdHerestringBody(
  segTokens: readonly string[],
  bodyAfterSpan: string,
  decodedInner: string,
): string | null {
  if (segTokens.length === 0) return null;
  const lastTok = segTokens[segTokens.length - 1] ?? '';
  let hereIdx = lastTok.indexOf('<<<'), checkLimit = segTokens.length - 1, gluedPrefix: string;
  if (hereIdx !== -1) {
    if (!HERESTR_FD_PREFIX_RE.test(lastTok.slice(0, hereIdx))) return null;
    gluedPrefix = lastTok.slice(hereIdx + 3);
  } else if (segTokens.length >= 2) {
    const prevTok = segTokens[segTokens.length - 2] ?? '';
    hereIdx = prevTok.indexOf('<<<');
    if (hereIdx === -1 || hereIdx !== prevTok.length - 3 || !HERESTR_FD_PREFIX_RE.test(prevTok.slice(0, hereIdx))) return null;
    checkLimit = segTokens.length - 2;
    gluedPrefix = lastTok;
  } else return null;
  for (let i = 0; i < checkLimit; i++) {
    if (!PRE_CMD_HERESTR_TOK_RE.test(segTokens[i] ?? '')) return null;
  }
  const segTail = (bodyAfterSpan.split(SEGMENT_END_SPLIT_RE, 1)[0] ?? '');
  const gluedTail = (/^[^\s]*/.exec(segTail))?.[0] ?? '';
  const cmdToks = segTail.slice(gluedTail.length).trim().split(/\s+/).filter(Boolean);
  if (!startsWithPosixShellNoC(cmdToks)) return null;
  return `${gluedPrefix}${decodedInner}${gluedTail}`;
}

export function collectUnquotedHerestringBodies(body: string): string[] {
  if (!body.includes('<<<')) return [];
  const out: string[] = [];
  for (const rawSeg of body.split(/[;\n&|(){}]+/)) {
    const seg = rawSeg.trim();
    const hereIdx = seg.indexOf('<<<');
    if (hereIdx === -1) continue;
    const prefixStr = seg.slice(0, hereIdx).trim();
    const prefixToks = prefixStr.length > 0 ? prefixStr.split(/\s+/) : [];
    const tailStr = seg.slice(hereIdx + 3).trimStart();
    if (tailStr.length === 0) continue;
    if (prefixToks.length === 0 || prefixToks.every(t => PRE_CMD_HERESTR_TOK_RE.test(t))) {
      const afterToks = tailStr.split(/\s+/).filter(Boolean);
      if (afterToks.length >= 2 && startsWithPosixShellNoC(afterToks.slice(1)) && afterToks[0] !== undefined) out.push(afterToks[0]);
      continue;
    }
    const tok0 = (prefixToks[0] ?? '').split(/[<>]/, 1)[0] ?? '';
    const slash = Math.max(tok0.lastIndexOf('/'), tok0.lastIndexOf('\\'));
    const head = (slash >= 0 ? tok0.slice(slash + 1) : tok0).toLowerCase().replace(/\.exe$/, '');
    const cleanRest = prefixToks.slice(1).filter(t => !HERESTR_REDIR_TOK_RE.test(t));
    if (POSIX_HERE_SHELLS.has(head) && findPosixShellCAndBody(cleanRest).flagIdx === -1) out.push(tailStr);
  }
  return out;
}

export const NODE_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-r', '--require', '--import', '--loader', '--experimental-loader',
  '-C', '--conditions', '--input-type', '--env-file', '--env-file-if-exists',
  '--watch-path', '--redirect-warnings', '--diagnostic-dir', '--heapsnapshot-signal',
  '--heapsnapshot-near-heap-limit', '--max-semi-space-size', '--cpu-prof-interval',
  '--openssl-config', '--icu-data-dir', '--title', '--max-old-space-size',
  '--report-directory', '--report-filename', '--report-signal',
  '--dns-result-order', '--disable-warning', '--max-http-header-size',
  '--tls-cipher-list', '--cpu-prof-dir', '--cpu-prof-name', '--heap-prof-dir',
  '--heap-prof-name', '--heap-prof-interval', '--secure-heap', '--secure-heap-min',
  '--trace-event-categories', '--trace-event-file-pattern', '--config-file', '--config', '--tsconfig', '--tsconfig-override',
  '--preload', '-d', '--define', '-l', '--shell', '--elide-lines', '--watch-kill-signal', '--cwd',
  '--debug-port', '--unhandled-rejections', '--report-dir', '--localstorage-file', '--process-timeout', '--v8-pool-size', '--max-old-space-size-percentage',
  '--import-map', '--lock', '--cert', '--ext', '--location', '--seed', '--log-level', '--v8-flags', '--filter', '-F', '-P', '--project',
]);

export const WSL_SESSION_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-d', '--distribution', '-u', '--user', '--cd', '--shell-type',
]);

export const PWSH_EXEC_FLAGS: ReadonlySet<string> = new Set([
  '-executionpolicy', '-ep', '-workingdirectory', '-wd', '-inputformat', '-if',
  '-outputformat', '-of', '-configurationname', '-configurationfile', '-settingsfile',
  '-custompipename', '-windowstyle', '-w', '-version', '-v',
]);

const PWSH_LONG_VALUE_PREFIXES: readonly { flag: string; minLen: number }[] = [
  { flag: '-executionpolicy', minLen: 3 },
  { flag: '-workingdirectory', minLen: 3 },
  { flag: '-windowstyle', minLen: 3 },
  { flag: '-inputformat', minLen: 3 },
  { flag: '-outputformat', minLen: 3 },
  { flag: '-settingsfile', minLen: 3 },
  { flag: '-custompipename', minLen: 3 },
  { flag: '-configurationname', minLen: 5 },
  { flag: '-configurationfile', minLen: 5 },
  { flag: '-version', minLen: 2 },
];

export function isPwshValueFlag(arg: string): boolean {
  const low = arg.toLowerCase();
  if (low.includes(':') || !low.startsWith('-')) return false;
  if (PWSH_EXEC_FLAGS.has(low)) return true;
  return PWSH_LONG_VALUE_PREFIXES.some(p => low.length >= p.minLen && p.flag.startsWith(low));
}

export const PY_VALUE_FLAGS: ReadonlySet<string> = new Set(['-W', '-X', '--check-hash-based-pycs']);

const PYTHON_SHORT_WX_RE = /^-[a-zA-Z]*[WX]$/;
const PYTHON_CMWX_RE = /[cmWX]/;
const PY_SHORT_M_PDB_RE = /^-[a-bd-ln-zA-VY-Z]*mpdb$/;
const PY_SHORT_M_ONLY_RE = /^-[a-bd-ln-zA-VY-Z]*m$/;
const PY_SHORT_M_ATTACHED_RE = /^-[a-bd-ln-zA-VY-Z]*m(.+)$/;
const PY_SHORT_I_RE = /^-[a-bd-ln-zA-VY-Z]*i[a-zA-Z]*$/;

export function checkBodyPythonInteractiveArg(rawKey: string, normKey: string, a: string, eq: number, nextArg: string | undefined): boolean | null {
  if (normKey === '--interactive' || (!rawKey.startsWith('--') && PY_SHORT_I_RE.test(rawKey))) return true;
  if (rawKey === '-c' || (rawKey.startsWith('-') && !rawKey.startsWith('--') && /^-[a-bd-ln-zA-VY-Z]*c/.test(rawKey))) return false;
  const attachedM = rawKey.startsWith('-') && !rawKey.startsWith('--') ? PY_SHORT_M_ATTACHED_RE.exec(rawKey) : null;
  if (rawKey === '-m' || PY_SHORT_M_ONLY_RE.test(rawKey) || attachedM !== null) {
    const modVal = attachedM !== null ? attachedM[1] : (eq !== -1 ? a.slice(eq + 1) : nextArg);
    return modVal === 'pdb';
  }
  return null;
}
const PY_SHORT_C_HEAD_RE = /^-[a-bd-ln-zA-VY-Z]*c/;

const DENO_SUBCMD_SET: ReadonlySet<string> = new Set(['run', 'test', 'bench', 'serve', 'task', 'eval']);
const BUN_SUBCMD_SET: ReadonlySet<string> = new Set(['run', 'test', 'x', 'exec']);

export function findPwshCommandIndex(args: readonly string[]): { cmdIdx: number; boundary: number } {
  for (let i = 0; i < args.length; i++) {
    const low = (args[i] ?? '').toLowerCase();
    const head = low.includes(':') ? low.slice(0, low.indexOf(':')) : low;
    if (head === '--' || isPwshFileFlag(head) || isPwshEncodedCommandFlag(head)) return { cmdIdx: -1, boundary: i };
    if (isPwshCommandFlag(head)) return { cmdIdx: i, boundary: i };
    if (low.length >= 2 && '-version'.startsWith(low) ? PWSH_VER_NUM_RE.test(args[i + 1] ?? '') : isPwshValueFlag(low)) i++;
  }
  return { cmdIdx: -1, boundary: args.length };
}

export function isPythonValueShortCluster(arg: string): boolean {
  return !arg.startsWith('--') && PYTHON_SHORT_WX_RE.test(arg) && !PYTHON_CMWX_RE.test(arg.slice(1, -1));
}

export type JsRuntimeSubcmdMode = 'deno' | 'bun' | 'none' | boolean;

/**
 * [INTENT]: Detect Node/Bun/Deno JS debugger flags and subcommands (`node inspect`) across top-level and unwrapped commands.
 */
export function hasNodeDebuggerArg(args: readonly string[], allowInspectSubcmd = true, subcmdMode: JsRuntimeSubcmdMode = false): boolean {
  const mode = subcmdMode === true ? 'deno' : (subcmdMode === false ? 'none' : subcmdMode);
  const subcmdSet = mode === 'deno' ? DENO_SUBCMD_SET : (mode === 'bun' ? BUN_SUBCMD_SET : null);
  let canInspectSubcmd = allowInspectSubcmd;
  let skippedSubcmd = subcmdSet === null;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === undefined || arg === '--') return false;
    const eqIdx = arg.indexOf('=');
    const rawFlag = (eqIdx === -1 ? arg : arg.slice(0, eqIdx)).toLowerCase();
    const normFlag = rawFlag.startsWith('--') ? `--${rawFlag.slice(2).replaceAll('_', '-')}` : rawFlag;
    if (arg === '-e' || arg === '-p' || normFlag === '--eval' || normFlag === '--print' || isNodeShortEvalCluster(arg)) {
      canInspectSubcmd = false;
      if (eqIdx === -1) i++;
      continue;
    }
    if (normFlag === '--inspect' || normFlag === '--inspect-brk' || normFlag === '--inspect-wait' || normFlag === '--inspect-port' || normFlag === '--debug-port') {
      return true;
    }
    if (arg.startsWith('-')) {
      if (eqIdx === -1 && (NODE_VALUE_FLAGS.has(arg) || NODE_VALUE_FLAGS.has(normFlag) || ((mode === 'deno' || mode === 'bun') && arg === '-c'))) i++;
      continue;
    }
    if (!skippedSubcmd && subcmdSet !== null && subcmdSet.has(arg)) {
      skippedSubcmd = true;
      continue;
    }
    return canInspectSubcmd && arg === 'inspect';
  }
  return false;
}

export function hasCmdInteractiveKSwitch(args: readonly string[]): boolean {
  for (const arg of args) {
    const parsed = parseCmdExeSwitchArg(arg);
    if (parsed === null) continue;
    if (parsed.kind === 'c') return false;
    if (parsed.kind === 'k') return true;
  }
  return false;
}

export function hasPythonPdbArg(args: readonly string[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === undefined || a === '--' || (!a.startsWith('--') && PY_SHORT_C_HEAD_RE.test(a))) return false;
    if (!a.startsWith('--') && (PY_SHORT_M_PDB_RE.test(a) || (PY_SHORT_M_ONLY_RE.test(a) && args[i + 1] === 'pdb'))) return true;
    if (PY_VALUE_FLAGS.has(a) || isPythonValueShortCluster(a)) { i++; continue; }
    if (!a.startsWith('-')) return false;
  }
  return false;
}

const WSL_MANAGEMENT_FLAGS: ReadonlySet<string> = new Set([
  '-l', '--list', '--status', '--shutdown', '-t', '--terminate', '--unregister', '--export', '--import', '--import-in-place',
  '-s', '--set-default', '--set-version', '--set-default-version', '--update', '--install', '--mount', '--unmount', '--manage',
]);

export function isWslNonInteractive(args: readonly string[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === undefined) continue;
    const low = a.toLowerCase();
    if (low === '--' || low === '-e' || low === '--exec') return i + 1 < args.length;
    if (WSL_MANAGEMENT_FLAGS.has(low) || low.startsWith('--install=') || low.startsWith('--mount=')) return true;
    if (WSL_SESSION_VALUE_FLAGS.has(low)) { i++; continue; }
    if (low.startsWith('-')) continue;
    return true;
  }
  return false;
}

export function isBodyWinShellOrWslInteractive(base: string, restArgs: readonly string[]): boolean {
  if (base === 'wsl') return !isWslNonInteractive(restArgs);
  if (base === 'cmd') return hasCmdInteractiveKSwitch(restArgs) || (!restArgs.includes('/?') && !restArgs.some(a => /^(?:\/[^\s;|&/]+)*\/[cr]/i.test(a)));
  if (base !== 'pwsh' && base !== 'powershell') return false;
  for (let i = 0; i < restArgs.length; i++) {
    const low = (restArgs[i] ?? '').toLowerCase();
    const cIdx = low.indexOf(':');
    const head = cIdx === -1 ? low : low.slice(0, cIdx);
    const val = cIdx === -1 ? '' : low.slice(cIdx + 1);
    if (head.length >= 4 && '-noexit'.startsWith(head) && val !== 'false' && val !== '$false' && val !== '0') return true;
    if (head === '-?' || head === '/?' || head === '-help' || head === '--help' || head === '-h') return false;
    if (low === '-v' && i === restArgs.length - 1) return false;
    if (isPwshFileFlag(head) || isPwshEncodedCommandFlag(head)) return false;
    if (isPwshCommandFlag(head)) return val.length === 0 && i + 1 >= restArgs.length;
    if (low.length >= 2 && '-version'.startsWith(low) ? PWSH_VER_NUM_RE.test(restArgs[i + 1] ?? '') : isPwshValueFlag(low)) { i++; continue; }
    if (!low.startsWith('-')) return false;
  }
  return true;
}

const PHP_VALUE_FLAGS: ReadonlySet<string> = new Set(['-c', '-d', '-z', '--php-ini', '--define', '--zend-extension']);
const PHP_NON_INT_FLAGS: ReadonlySet<string> = new Set(['-v', '--version', '-h', '--help', '-i', '--info', '--ini', '-m', '--modules', '-r', '-f', '-l', '-B', '-R', '-F', '-E']);
const LUA_SHORT_INTERACTIVE_RE = /^-[^el]*i/;

export function hasLuaInteractiveFlag(args: readonly string[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === undefined || a === '--') break;
    if (a === '-e' || a === '-l') { i++; continue; }
    if (a.startsWith('-e') || a.startsWith('-l')) continue;
    if (a === '-i' || (!a.startsWith('--') && LUA_SHORT_INTERACTIVE_RE.test(a))) return true;
    if (!a.startsWith('-')) break;
  }
  return false;
}

const PERL_BODY_VALUE_FLAGS: ReadonlySet<string> = new Set(['-I', '-F']);
const RUBY_BODY_VALUE_FLAGS: ReadonlySet<string> = new Set(['-I', '-r', '-C', '-F', '-K', '-E', '--encoding']);
const RUBY_NON_EXEC_VALUE_CHARS: ReadonlySet<string> = new Set(['I', 'r', 'C', 'F', 'K', 'E']);
const RUBY_EXEC_STOP_CHARS: ReadonlySet<string> = new Set(['e']);
const PERL_SHORT_VALUE_CHARS: ReadonlySet<string> = new Set(['I', 'F', 'M', 'm', 'i', 'x', 'C', 'e', 'E']);
const PERL_TRAILING_VAL_CHARS: ReadonlySet<string> = new Set(['I', 'F']);
const NODE_SHORT_EVAL_ALPHA_RE = /^-[a-zA-Z]{2,}$/;

export function isNodeShortEvalCluster(arg: string): boolean {
  if (!NODE_SHORT_EVAL_ALPHA_RE.test(arg)) return false;
  for (let i = 1; i < arg.length; i++) {
    const ch = arg[i] ?? '';
    if (ch === 'e' || ch === 'p') return true;
    if (ch === 'r' || ch === 'C') return false;
  }
  return false;
}

function matchesTrailingShortChar(arg: string, endChars: ReadonlySet<string>, stopChars: ReadonlySet<string>): boolean {
  if (arg.startsWith('--') || !arg.startsWith('-') || arg.length < 3) return false;
  for (let i = 1; i < arg.length; i++) {
    const ch = arg[i] ?? '';
    if (endChars.has(ch)) return i === arg.length - 1;
    if (stopChars.has(ch)) return false;
  }
  return false;
}

export const isPerlValueShortCluster = (arg: string): boolean => matchesTrailingShortChar(arg, PERL_TRAILING_VAL_CHARS, PERL_SHORT_VALUE_CHARS);
export const isRubyValueShortCluster = (arg: string): boolean => matchesTrailingShortChar(arg, RUBY_NON_EXEC_VALUE_CHARS, RUBY_EXEC_STOP_CHARS);

export function isRubyExecFlagArg(arg: string): boolean {
  if (arg === '-e') return true;
  if (arg.startsWith('--') || !arg.startsWith('-') || arg.length < 2) return false;
  for (let i = 1; i < arg.length; i++) {
    const ch = arg[i] ?? '';
    if (ch === 'e') return true;
    if (RUBY_NON_EXEC_VALUE_CHARS.has(ch)) return false;
  }
  return false;
}

export function inspectPerlExecShortCluster(arg: string): { isExec: boolean; consumesNext: boolean } {
  if (arg.startsWith('--') || !arg.startsWith('-') || arg.length < 2) return { isExec: false, consumesNext: false };
  for (let i = 1; i < arg.length; i++) {
    const ch = arg[i] ?? '';
    if (ch === 'e' || ch === 'E') return { isExec: true, consumesNext: i === arg.length - 1 };
    if (PERL_SHORT_VALUE_CHARS.has(ch)) return { isExec: false, consumesNext: false };
  }
  return { isExec: false, consumesNext: false };
}

export function isPerlExecShortCluster(arg: string): boolean {
  const res = inspectPerlExecShortCluster(arg);
  return res.isExec && res.consumesNext;
}

export function isPerlDebuggerFlag(arg: string): boolean {
  if (arg === '-d') return true;
  if (arg.startsWith('--') || !arg.startsWith('-') || arg.length < 2) return false;
  for (let i = 1; i < arg.length; i++) {
    const ch = arg[i] ?? '';
    if (PERL_SHORT_VALUE_CHARS.has(ch)) return false;
    if (ch === 'd') return arg[i + 1] !== ':';
  }
  return false;
}

export function isBodyScriptingReplInteractive(base: string, restArgs: readonly string[]): boolean {
  const isPhp = base === 'php';
  const isPerl = base === 'perl';
  let sawPerlExec = false;
  for (let i = 0; i < restArgs.length; i++) {
    const a = restArgs[i] ?? '';
    if (a === '--') return isPerl && sawPerlExec ? false : i + 1 >= restArgs.length;
    if (isPhp && (a === '-a' || a === '--interactive')) return true;
    if (isPerl && isPerlDebuggerFlag(a)) return true;
    if (a === '-v' || a === '-V' || a === '--version' || a === '-h' || a === '--help') return false;
    if (isPerl) {
      if (a.startsWith('-e') || a.startsWith('-E')) {
        sawPerlExec = true;
        if (a === '-e' || a === '-E') i++;
        continue;
      }
      const perlExec = inspectPerlExecShortCluster(a);
      if (perlExec.isExec) {
        sawPerlExec = true;
        if (perlExec.consumesNext) i++;
        continue;
      }
    }
    const isExec = isPhp ? (PHP_NON_INT_FLAGS.has(a) || a.startsWith('-r') || a.startsWith('-f')) : (!isPerl && isRubyExecFlagArg(a));
    if (isExec) return false;
    if (isPhp ? PHP_VALUE_FLAGS.has(a) : (isPerl ? (PERL_BODY_VALUE_FLAGS.has(a) || isPerlValueShortCluster(a)) : (RUBY_BODY_VALUE_FLAGS.has(a) || isRubyValueShortCluster(a)))) { i++; continue; }
    if (a.startsWith('-')) continue;
    return false;
  }
  return !(isPerl && sawPerlExec);
}
