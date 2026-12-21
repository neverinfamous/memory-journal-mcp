// @ts-nocheck
import { parseShortOptionCluster } from '../argv/argv-scanner.js';
import {
  PM_COMMON_VALUE_FLAGS,
  PM_RUNNER_DIR_FLAGS,
  PM_SHORT_BOOL_CHARS,
  getPmShortValueChars,
  isPmCommonValueFlag,
  normalizeToolBasename,
} from '../argv/tool-specs.js';
import { getAgentExecReadmeUrl, resolveAgentExecReadmeUrl } from '../resolver-flag.js';
import { type ShellDialect, stripQuotedShellText } from '../shell-ir/shell-lexer.js';
import { splitFirstShellSegmentIR } from '../shell-ir/shell-parser.js';

export { getAgentExecReadmeUrl, resolveAgentExecReadmeUrl };

// [INTENT]: Strips quoted shell segments linearly without per-character allocations so single-command heuristics ignore quoted literals.
export const getUnquoted = (str: string, dialect: ShellDialect = 'posix'): string => {
  if (!str.includes('"') && (dialect === 'cmd' || !str.includes("'"))) return str;
  return stripQuotedShellText(str, dialect);
};

// [INTENT]: Splits a shell snippet at the first unquoted pipeline, chain, or newline operator so single-command heuristics do not bleed across piped stages.
export function splitFirstShellSegment(code: string): { firstSegment: string; remainder: string } {
  return splitFirstShellSegmentIR(code, 'posix');
}

const JS_INTERPRETERS = new Set(['node', 'bun', 'tsx', 'ts-node']);
const PY_INTERPRETERS = new Set(['python', 'python3']);
const JS_INLINE_EVAL_FLAGS = new Set(['-e', '--eval', '-p', '--print']);
const PY_INLINE_EVAL_FLAGS = new Set(['-c', '--command']);
const TAIL_VALUE_FLAGS = new Set(['-n', '--lines', '-c', '--bytes', '-s', '--sleep-interval', '--pid', '--max-unchanged-stats']);
const JOURNALCTL_VALUE_FLAGS = new Set([
  '-u', '--unit', '--user-unit', '-t', '--identifier', '-p', '--priority',
  '-g', '--grep', '-n', '--lines', '-o', '--output', '-S', '--since', '-U', '--until',
  '-c', '--cursor', '--after-cursor', '--cursor-file', '-M', '--machine',
  '-D', '--directory', '--file', '--root', '--namespace', '-F', '--field',
]);
const JQ_TWO_ARG_FLAGS = new Set(['--arg', '--argjson', '--slurpfile', '--rawfile', '--argfile']);
const JQ_TWO_ARG_FILE_FLAGS = new Set(['--slurpfile', '--rawfile', '--argfile']);
const JQ_ONE_ARG_FLAGS = new Set(['-L', '--library-path', '--indent']);

export function hasPreDoubleDashHelpOrVersion(args: readonly string[], cmdBasename = '', valueFlags?: ReadonlySet<string>): boolean {
  let base: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === undefined || a === '--') break;
    if (a === '--help' || a === '--version') return true;
    // [INVARIANT]: Exclude sort because `sort -V` means --version-sort rather than --version.
    if (a === '-V' && (base ??= normalizeToolBasename(cmdBasename)) !== 'sort') return true;
    if (valueFlags !== undefined && valueFlags.has(a)) i++;
  }
  return false;
}

const TAIL_SHORT_FOLLOW_RE = /^(?:-(?:[a-eg-zA-EG-Z]*|\d+[bckm]?)|\+\d+[bckm]?)[fF][a-zA-Z0-9]*$/;
const JOURNALCTL_SHORT_FOLLOW_RE = /^-[exqrkabml]*f/;
const JQ_SHORT_L_ANY_RE = /^-[a-eg-zA-KM-Z]*L/;
const JQ_SHORT_L_EXACT_RE = /^-[a-eg-zA-KM-Z]*L$/;
const JQ_SHORT_F_EXACT_RE = /^-[a-eg-zA-KM-Z]*f$/;
const JQ_SHORT_F_ATTACHED_RE = /^-[a-eg-zA-KM-Z]*f(.+)$/;
const JQ_SHORT_L_ATTACHED_RE = /^-[a-eg-zA-KM-Z]*L(.+)$/;
const ALPHA_LEAD_RE = /^[a-zA-Z]/;
const ALPHA_CHAR_RE = /[a-zA-Z]/;

export function hasTailFollowFlag(args: readonly string[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === undefined || a === '--') break;
    if (TAIL_VALUE_FLAGS.has(a)) {
      i++;
      continue;
    }
    const eqIdx = a.indexOf('=');
    const head = (eqIdx === -1 ? a : a.slice(0, eqIdx)).toLowerCase();
    if (a === '-f' || a === '-F' || (head.length >= 3 && '--follow'.startsWith(head))) return true;
    if (TAIL_SHORT_FOLLOW_RE.test(a)) return true;
  }
  return false;
}

export function hasJournalctlFollowFlag(args: readonly string[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === undefined || a === '--') break;
    if (JOURNALCTL_VALUE_FLAGS.has(a)) { i++; continue; }
    if (a === '-f' || a.toLowerCase() === '--follow') return true;
    if (!a.startsWith('--') && JOURNALCTL_SHORT_FOLLOW_RE.test(a)) return true;
  }
  return false;
}

function scanJqShortCluster(a: string, nextArg: string | undefined, files: string[], libraryPaths: string[]): { hasFromFile: boolean; skipNext: boolean } {
  const fIdx = a.indexOf('f');
  const lIdx = a.indexOf('L');
  if (JQ_SHORT_L_ANY_RE.test(a) && (fIdx === -1 || lIdx < fIdx)) {
    if (JQ_SHORT_L_EXACT_RE.test(a)) { if (nextArg !== undefined) libraryPaths.push(nextArg); return { hasFromFile: false, skipNext: true }; }
    if (JQ_SHORT_L_ATTACHED_RE.test(a) && lIdx !== -1 && lIdx + 1 < a.length) libraryPaths.push(a.slice(lIdx + 1));
    return { hasFromFile: false, skipNext: false };
  }
  if (JQ_SHORT_F_EXACT_RE.test(a)) { if (nextArg !== undefined) files.push(nextArg); return { hasFromFile: true, skipNext: true }; }
  if (JQ_SHORT_F_ATTACHED_RE.test(a) && fIdx !== -1 && fIdx + 1 < a.length) { files.push(a.slice(fIdx + 1)); return { hasFromFile: true, skipNext: false }; }
  return { hasFromFile: false, skipNext: false };
}

/** [INTENT]: Collect jq `-f`/`--from-file`, `--slurpfile`/`--rawfile`/`--argfile`, and `-L`/`--library-path` arguments before `--` in a single pass. */
export function scanJqExternalFlags(args: readonly string[]): { hasFromFile: boolean; files: string[]; libraryPaths: string[] } {
  const files: string[] = [];
  const libraryPaths: string[] = [];
  let hasFromFile = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === undefined || a === '--') break;
    if (JQ_TWO_ARG_FLAGS.has(a)) { const nf = args[i + 2]; if (JQ_TWO_ARG_FILE_FLAGS.has(a) && nf !== undefined) files.push(nf); i += 2; continue; }
    if (a === '--indent') { i++; continue; }
    if (a === '-L' || a === '--library-path') { const nl = args[i + 1]; if (nl !== undefined) libraryPaths.push(nl); i++; continue; }
    if (a.startsWith('--library-path=')) { libraryPaths.push(a.slice('--library-path='.length)); continue; }
    if (a === '-f' || a === '--from-file') { hasFromFile = true; const nf = args[i + 1]; if (nf !== undefined) files.push(nf); i++; continue; }
    if (a.startsWith('--from-file=')) { hasFromFile = true; files.push(a.slice('--from-file='.length)); continue; }
    if (a.startsWith('--')) continue;
    const shortRes = scanJqShortCluster(a, args[i + 1], files, libraryPaths);
    if (shortRes.hasFromFile) hasFromFile = true;
    if (shortRes.skipNext) i++;
  }
  return { hasFromFile, files, libraryPaths };
}

export function scanJqFromFiles(args: readonly string[]): { hasFromFile: boolean; files: string[] } {
  const { hasFromFile, files } = scanJqExternalFlags(args);
  return { hasFromFile, files };
}

export function hasJqFromFileFlag(args: readonly string[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === undefined || a === '--') break;
    if (JQ_TWO_ARG_FLAGS.has(a)) { i += 2; continue; }
    if (JQ_ONE_ARG_FLAGS.has(a)) { i++; continue; }
    if (a === '-f' || a === '--from-file' || a.startsWith('--from-file=')) return true;
    if (a.startsWith('--')) continue;
    const fIdx = a.indexOf('f'); const lIdx = a.indexOf('L');
    if (JQ_SHORT_L_ANY_RE.test(a) && (fIdx === -1 || lIdx < fIdx)) { if (JQ_SHORT_L_EXACT_RE.test(a)) i++; continue; }
    if (JQ_SHORT_F_EXACT_RE.test(a) || (JQ_SHORT_F_ATTACHED_RE.test(a) && fIdx !== -1 && fIdx + 1 < a.length)) return true;
  }
  return false;
}

const INLINE_WIN_EXT_RE = /\.(?:exe|cmd|bat)$/i;
const INLINE_CMD_ALL_EXT_RE = /\.(?:exe|cmd|bat|com|ps1)$/i;
const JS_PRE_EVAL_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-r', '--require', '--import', '--loader', '--experimental-loader', '--preload',
  '--env-file', '--env-file-if-exists', '--conditions', '-C', '--input-type', '--tsconfig-override', '--cwd',
]);
const PY_PRE_EVAL_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-W', '-X', '--check-hash-based-pycs',
]);
const PY_SHORT_C_EXACT_RE = /^-[a-bd-oq-zA-BD-OQ-Z]*c$/;
const PY_SHORT_C_ATTACHED_RE = /^-[a-bd-oq-zA-BD-OQ-Z]*c/;

/**
 * [INTENT]: Exclude inline code bodies (`-e`/`--eval`/`-p`/`--print`, Python `-c`/`--command`) and rewritten temp script paths from
 * quality-gate/test keyword regexes so eval snippets mentioning "test"/"check" never trigger 240s timeouts or stall bypasses.
 */
export function stripInlineCodeArgs(cmdBasename: string, args: readonly string[]): readonly string[] {
  const base = cmdBasename.replace(INLINE_CMD_ALL_EXT_RE, '').toLowerCase();
  let activeInterp: 'js' | 'py' | null = JS_INTERPRETERS.has(base) ? 'js' : (PY_INTERPRETERS.has(base) ? 'py' : null);
  let filtered: string[] | null = null;

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === undefined) continue;
    if (!a.startsWith('-')) {
      const lastSep = Math.max(a.lastIndexOf('/'), a.lastIndexOf('\\'));
      const rawBase = lastSep >= 0 ? a.slice(lastSep + 1) : a;
      const baseName = (rawBase.includes('.') ? rawBase.replace(INLINE_WIN_EXT_RE, '') : rawBase).toLowerCase();
      const isJs = JS_INTERPRETERS.has(baseName);
      if (isJs || PY_INTERPRETERS.has(baseName)) {
        activeInterp = isJs ? 'js' : 'py';
        filtered?.push(a);
        continue;
      }
      if (baseName.startsWith('.agent_inline_script_') || baseName.includes('agent-exec-inline-')) {
        filtered ??= args.slice(0, i);
        continue;
      }
      activeInterp = null;
    } else if (a === '--') {
      activeInterp = null;
    } else if (activeInterp !== null) {
      const key = a.startsWith('--') ? a.toLowerCase() : a;
      const flags = activeInterp === 'js' ? JS_INLINE_EVAL_FLAGS : PY_INLINE_EVAL_FLAGS;
      if (flags.has(key)) {
        filtered ??= args.slice(0, i);
        filtered.push(a);
        i++;
        continue;
      }
      const eqIdx = key.indexOf('=');
      if (eqIdx > 0 && flags.has(key.slice(0, eqIdx))) {
        filtered ??= args.slice(0, i);
        continue;
      }
      if (!key.startsWith('--') && key.length > 2) {
        if ((activeInterp === 'js' && (key === '-pe' || key === '-ep')) || (activeInterp === 'py' && PY_SHORT_C_EXACT_RE.test(key))) {
          filtered ??= args.slice(0, i);
          filtered.push(a);
          i++;
          continue;
        }
        if ((activeInterp === 'js' && (key.startsWith('-e') || key.startsWith('-p'))) || (activeInterp === 'py' && (key.startsWith('-c') || PY_SHORT_C_ATTACHED_RE.test(key)))) {
          filtered ??= args.slice(0, i);
          continue;
        }
      }
      const preEvalValueFlags = activeInterp === 'js' ? JS_PRE_EVAL_VALUE_FLAGS : PY_PRE_EVAL_VALUE_FLAGS;
      if (preEvalValueFlags.has(key)) {
        filtered?.push(a);
        const nextVal = args[i + 1];
        if (nextVal !== undefined) { filtered?.push(nextVal); i++; }
        continue;
      }
    }
    filtered?.push(a);
  }

  return filtered ?? args;
}

export const PKG_VALUE_FLAGS: ReadonlySet<string> = new Set([
  ...PM_COMMON_VALUE_FLAGS,
  '-c',
]);
const BUN_PRE_SUBCMD_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-e', '--eval', '-p', '--print', '--env-file', '--env-file-if-exists',
  '--preload', '-r', '--conditions', '--tsconfig-override',
]);

/** [INTENT]: Collect jq `-L`/`--library-path` arguments before `--` so Linux library dirs still route jq to WSL2 on Windows. */
export function collectJqLibraryPaths(args: readonly string[]): string[] {
  const libs: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === undefined || a === '--') break;
    if (JQ_TWO_ARG_FLAGS.has(a)) { i += 2; continue; }
    if (a === '--indent' || a === '-f' || a === '--from-file') { i++; continue; }
    if (a === '-L' || a === '--library-path') {
      const next = args[i + 1];
      if (next !== undefined) libs.push(next);
      i++;
      continue;
    }
    if (a.startsWith('--library-path=')) { libs.push(a.slice('--library-path='.length)); continue; }
    if (a.startsWith('--')) continue;
    const fIdx = a.indexOf('f');
    const lIdx = a.indexOf('L');
    if (JQ_SHORT_F_EXACT_RE.test(a) && (lIdx === -1 || fIdx < lIdx)) { i++; continue; }
    if (JQ_SHORT_L_EXACT_RE.test(a) && (fIdx === -1 || lIdx < fIdx)) {
      const next = args[i + 1];
      if (next !== undefined) libs.push(next);
      i++;
      continue;
    }
    if (JQ_SHORT_L_ATTACHED_RE.test(a) && lIdx !== -1 && (fIdx === -1 || lIdx < fIdx) && lIdx + 1 < a.length) {
      libs.push(a.slice(lIdx + 1));
    }
  }
  return libs;
}

export interface PmConsumingOptions {
  readonly allowShortCall?: boolean;
  readonly excludeDirFlags?: boolean;
  readonly allowBareC?: boolean;
}

/**
 * [INTENT]: Unified package-manager flag consumer check honoring npm `-w`/`--workspace`,
 * runner dir flags, `--call`/`-c`, and short option clusters (`-yw`, `-sC`, `-sF`, `-yp`).
 * [BOUNDARY]: `allowShortCall` gates `--call`, bare `-c`, and `-*c` clusters, whereas `allowBareC` gates only bare `-c` (e.g. `bun -c`) without enabling `--call` or clustered `c`.
 */
export function isPmArgConsumingNext(pmBase: string, arg: string, options?: PmConsumingOptions): boolean {
  if (arg === '--') return false;
  const eqIdx = arg.indexOf('=');
  const flagKey = eqIdx === -1 ? arg : arg.slice(0, eqIdx);
  if (eqIdx === -1 && flagKey !== '--call' && isPmCommonValueFlag(pmBase, flagKey)) {
    return options?.excludeDirFlags !== true || !PM_RUNNER_DIR_FLAGS.has(flagKey);
  }
  if (eqIdx === -1 && flagKey === '-c' && (options?.allowShortCall === true || options?.allowBareC === true)) return true;
  if (eqIdx === -1 && flagKey === '--call' && options?.allowShortCall === true) return true;
  if (!arg.startsWith('-') || arg.startsWith('--')) return false;
  const shortChars = getPmShortValueChars(pmBase);
  const cluster = parseShortOptionCluster(arg, shortChars, PM_SHORT_BOOL_CHARS);
  if (cluster === null || !shortChars.has(cluster.terminalChar) || cluster.attachedValue !== undefined) return false;
  if (options?.excludeDirFlags === true && cluster.terminalChar === 'C') return false;
  return options?.allowShortCall === true || cluster.terminalChar !== 'c';
}

export function scanPkgPositionals(args: readonly string[], isBun = false, pmCmd = isBun ? 'bun' : 'npm'): { nonFlagArgs: string[]; firstPosIdx: number } {
  const pmBase = normalizeToolBasename(pmCmd);
  const nonFlagArgs: string[] = [];
  let firstPosIdx = -1;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === undefined || a === '--') break;
    if (
      isPmArgConsumingNext(pmBase, a, { allowShortCall: !isBun && nonFlagArgs.length === 0, allowBareC: nonFlagArgs.length === 0 })
      || (isBun && nonFlagArgs.length === 0 && BUN_PRE_SUBCMD_VALUE_FLAGS.has(a))
    ) {
      i++;
      continue;
    }
    if (a.startsWith('-')) continue;
    if (firstPosIdx === -1) firstPosIdx = i;
    nonFlagArgs.push(a);
  }
  return { nonFlagArgs, firstPosIdx };
}

/** [INTENT]: Return the array index of the first non-flag package-manager subcommand (or `-1` if absent), skipping value-taking flags. */
export function findFirstPkgSubcmdIndex(args: readonly string[], isBun = false, pmCmd = isBun ? 'bun' : 'npm'): number {
  const pmBase = normalizeToolBasename(pmCmd);
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === undefined) continue;
    if (a === '--') break;
    if (isPmArgConsumingNext(pmBase, a, { allowShortCall: !isBun, allowBareC: true }) || (isBun && BUN_PRE_SUBCMD_VALUE_FLAGS.has(a))) {
      i++;
      continue;
    }
    if (a.startsWith('-')) continue;
    return i;
  }
  return -1;
}

/** [INTENT]: Detect a jq short or long flag before `--` while skipping value-taking flags and attached `-L`/`-f` operands. */
export function hasJqShortOrLongFlag(args: readonly string[], shortChar: string, longFlag: string): boolean {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === undefined || a === '--') break;
    if (JQ_TWO_ARG_FLAGS.has(a)) { i += 2; continue; }
    if (JQ_ONE_ARG_FLAGS.has(a) || a === '-f' || a === '--from-file') { i++; continue; }
    if (a === longFlag) return true;
    if (a.startsWith('--')) continue;
    const shortBody = a.startsWith('-') ? a.slice(1) : '';
    if (shortBody.length === 0 || !ALPHA_LEAD_RE.test(shortBody)) continue;
    let consumesNext = false;
    for (let k = 0; k < shortBody.length; k++) {
      const ch = shortBody[k];
      if (ch === shortChar) return true;
      if (ch === 'L' || ch === 'f') {
        consumesNext = k === shortBody.length - 1;
        break;
      }
      if (!ALPHA_CHAR_RE.test(ch ?? '')) break;
    }
    if (consumesNext) i++;
  }
  return false;
}

const XARGS_REQ_VALUE_LONG_FLAGS = new Set([
  '--arg-file', '--delimiter', '--max-args', '--max-procs', '--max-chars', '--process-slot-var',
]);

const XARGS_SHORT_STOP_CHARS: ReadonlySet<string> = new Set(['a', 'd', 'E', 'I', 'i', 'L', 'l', 'n', 'e', 'P', 'R', 'S', 's']);
const XARGS_SHORT_NEXT_CHARS: ReadonlySet<string> = new Set(['a', 'd', 'E', 'I', 'L', 'n', 'P', 'R', 'S', 's']);

/** [INTENT]: Check whether `xargs` reads items from an explicit `-a`/`--arg-file` option before `--` or the subcommand. */
export function hasXargsArgFile(args: readonly string[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === undefined || a === '--' || a === '-' || !a.startsWith('-')) break;
    if (a === '--arg-file' || a.startsWith('--arg-file=')) return true;
    if (a.startsWith('--')) {
      if (!a.includes('=') && XARGS_REQ_VALUE_LONG_FLAGS.has(a)) i++;
      continue;
    }
    const shortBody = a.slice(1);
    let consumesNext = false;
    for (let k = 0; k < shortBody.length; k++) {
      const ch = shortBody[k];
      if (ch === 'a') return true;
      if (ch !== undefined && XARGS_SHORT_STOP_CHARS.has(ch)) {
        consumesNext = k === shortBody.length - 1 && XARGS_SHORT_NEXT_CHARS.has(ch);
        break;
      }
    }
    if (consumesNext) i++;
  }
  return false;
}

export function hasXargsHelpOrVersionFlag(args: readonly string[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === undefined || a === '--' || a === '-' || !a.startsWith('-')) break;
    if (a === '--help' || a === '--version') return true;
    if (a.startsWith('--')) {
      if (!a.includes('=') && XARGS_REQ_VALUE_LONG_FLAGS.has(a)) i++;
      continue;
    }
    const shortBody = a.slice(1);
    let consumesNext = false;
    for (let k = 0; k < shortBody.length; k++) {
      const ch = shortBody[k];
      if (ch !== undefined && XARGS_SHORT_STOP_CHARS.has(ch)) {
        consumesNext = k === shortBody.length - 1 && XARGS_SHORT_NEXT_CHARS.has(ch);
        break;
      }
    }
    if (consumesNext) i++;
  }
  return false;
}

// [INVARIANT]: Reject non-ASCII-alpha clusters; only a terminal 'f' (102) or 'L' (76) consumes args[i + 1] because an earlier 'f'/'L' captures the rest of the token as an attached operand.
function isJqShortValueFlagCluster(arg: string): boolean {
  if (arg.length <= 2 || !arg.startsWith('-') || arg.startsWith('--')) return false;
  for (let k = 1; k < arg.length; k++) {
    const code = arg.charCodeAt(k);
    if (!((code >= 65 && code <= 90) || (code >= 97 && code <= 122))) return false;
    if (code === 102 || code === 76) return k === arg.length - 1;
  }
  return false;
}

export function findJqDoubleDashIndex(args: readonly string[]): number {
  for (let i = 0; i < args.length; i++) {
    const a = args[i] ?? '';
    if (a === '--') return i;
    if (JQ_TWO_ARG_FLAGS.has(a)) { i += 2; continue; }
    if (a === '-f' || a === '--from-file' || a === '-L' || a === '--library-path' || a === '--indent' || isJqShortValueFlagCluster(a)) i += 1;
  }
  return -1;
}

export { hasSshKeygenNonInteractiveFlags } from './repl-db-ssh-parsers.js';
