// @ts-nocheck
import fs from 'node:fs';
import path, { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

/** [INTENT]: Resolve AGENT_README.md cleanly for both unbundled source (`lib-agent-exec/interceptors/`) and compiled bundle (`dist/agent-exec/`). */
export function resolveAgentExecReadmeUrl(moduleUrl = import.meta.url): string {
  const here = dirname(fileURLToPath(moduleUrl));
  const candidates = [
    resolve(here, '..', 'AGENT_README.md'),
    resolve(here, '..', 'src', 'AGENT_README.md'),
    resolve(here, '..', '..', 'scripts', 'lib-agent-exec', 'AGENT_README.md'),
    resolve(here, '..', '..', 'AGENT_README.md'),
  ];
  for (const candidate of candidates) {
    if (fs.statSync(candidate, { throwIfNoEntry: false }) !== undefined) {
      return pathToFileURL(candidate).href;
    }
  }
  return pathToFileURL(candidates[0] ?? resolve(here, '..', 'AGENT_README.md')).href;
}

let cachedReadmeUrl: string | undefined;
export function getAgentExecReadmeUrl(): string { return (cachedReadmeUrl ??= resolveAgentExecReadmeUrl()); }

/**
 * Safely strips quoted parts linearly without per-character allocations.
 */
export const getUnquoted = (str: string): string => {
  if (!str.includes("'") && !str.includes('"')) return str;
  let inSingle = false;
  let inDouble = false;
  let isEscaped = false;
  let sliceStart = 0;
  const chunks: string[] = [];
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (isEscaped) {
      isEscaped = false;
      continue;
    }
    if (!inSingle && !inDouble && ch === '\\') {
      isEscaped = true;
      continue;
    }
    if (inDouble && ch === '\\') {
      isEscaped = true;
      continue;
    }
    if (!inDouble && ch === "'") {
      if (!inSingle) {
        if (i > sliceStart) chunks.push(str.slice(sliceStart, i));
        inSingle = true;
      } else {
        inSingle = false;
        sliceStart = i + 1;
      }
      continue;
    }
    if (!inSingle && ch === '"') {
      if (!inDouble) {
        if (i > sliceStart) chunks.push(str.slice(sliceStart, i));
        inDouble = true;
      } else {
        inDouble = false;
        sliceStart = i + 1;
      }
    }
  }
  if (!inSingle && !inDouble && str.length > sliceStart) {
    chunks.push(str.slice(sliceStart));
  }
  return chunks.length === 0 ? '' : (chunks.length === 1 ? (chunks[0] ?? '') : chunks.join(''));
};

// [INTENT]: Splits a shell snippet at the first unquoted pipeline, chain, or newline operator so single-command heuristics do not bleed across piped stages.
export function splitFirstShellSegment(code: string): { firstSegment: string; remainder: string } {
  let inSingle = false;
  let inDouble = false;
  let inBacktick = false;

  for (let i = 0; i < code.length; i++) {
    const ch = code[i];
    if (ch === '\\' && !inSingle) {
      i++;
      continue;
    }
    if (ch === "'" && !inDouble && !inBacktick) {
      inSingle = !inSingle;
      continue;
    }
    if (ch === '"' && !inSingle && !inBacktick) {
      inDouble = !inDouble;
      continue;
    }
    if (ch === '`' && !inSingle && !inDouble) {
      inBacktick = !inBacktick;
      continue;
    }
    if (!inSingle && !inDouble && !inBacktick) {
      if (ch === '|' || ch === ';' || ch === '\n') {
        return { firstSegment: code.slice(0, i), remainder: code.slice(i) };
      }
      if (ch === '&') {
        const prev = code[i - 1];
        const next = code[i + 1];
        if (next === '&' || (prev !== '>' && next !== '>')) {
          return { firstSegment: code.slice(0, i), remainder: code.slice(i) };
        }
      }
    }
  }

  return { firstSegment: code, remainder: '' };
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
    if (a === '-V' && (base ??= cmdBasename.length === 0 ? '' : path.basename(cmdBasename).toLowerCase().replace(/\.exe$/, '')) !== 'sort') return true;
    if (valueFlags !== undefined && valueFlags.has(a)) i++;
  }
  return false;
}

const TAIL_SHORT_FOLLOW_RE = /^(?:-(?:[a-eg-zA-EG-Z]*|\d+[bckm]?)|\+\d+[bckm]?)[fF][a-zA-Z0-9]*$/;
const JOURNALCTL_SHORT_FOLLOW_RE = /^-[exqrkaobml]*f/;
const JQ_SHORT_L_ANY_RE = /^-[a-zA-Z]*L/;
const JQ_SHORT_L_EXACT_RE = /^-[a-zA-Z]*L$/;
const JQ_SHORT_F_EXACT_RE = /^-[a-zA-Z]*f$/;
const JQ_SHORT_F_ATTACHED_RE = /^-[a-eg-zA-Z]*f(.+)$/;
const JQ_SHORT_L_ATTACHED_RE = /^-[a-zA-KM-Z]*L(.+)$/;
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
    const head = eqIdx === -1 ? a : a.slice(0, eqIdx);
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
    if (a === '-f' || a === '--follow') return true;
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

/** [INTENT]: Collect jq `-f`/`--from-file` and `-L`/`--library-path` arguments before `--` in a single pass. */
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

/**
 * [INTENT]: Exclude inline code bodies (`-e "..."`, `--eval=...`) and rewritten temp script paths from
 * quality-gate/test keyword regexes so JS/TS eval snippets mentioning "test"/"check" never trigger 240s timeouts or stall bypasses.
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
    } else if (activeInterp !== null) {
      const lower = a.toLowerCase();
      const flags = activeInterp === 'js' ? JS_INLINE_EVAL_FLAGS : PY_INLINE_EVAL_FLAGS;
      if (flags.has(lower)) {
        filtered ??= args.slice(0, i);
        filtered.push(a);
        i++;
        continue;
      }
      const eqIdx = lower.indexOf('=');
      if (eqIdx > 0 && flags.has(lower.slice(0, eqIdx))) {
        filtered ??= args.slice(0, i);
        continue;
      }
    }
    filtered?.push(a);
  }

  return filtered ?? args;
}

const PKG_VALUE_FLAGS = new Set([
  '--dir', '-C', '--cwd', '--prefix', '--filter', '-F', '--config', '-c',
  '--registry', '--userconfig', '--globalconfig', '--cache', '--store-dir',
  '--loglevel', '--reporter', '--mutex', '--network-timeout', '-w', '--workspace',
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

export function scanPkgPositionals(args: readonly string[]): { nonFlagArgs: string[]; firstPosIdx: number } {
  const nonFlagArgs: string[] = [];
  let firstPosIdx = -1;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === undefined || a === '--') break;
    if (PKG_VALUE_FLAGS.has(a)) {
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
export function findFirstPkgSubcmdIndex(args: readonly string[]): number {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === undefined) continue;
    if (a === '--') break;
    if (PKG_VALUE_FLAGS.has(a)) {
      i++;
      continue;
    }
    if (a.startsWith('-')) continue;
    return i;
  }
  return -1;
}

/** [INTENT]: Return positional package-manager args while skipping value-taking flags (`--dir <path>`, `--filter <pkg>`). */
export function getPkgNonFlagArgs(args: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === undefined) continue;
    if (a === '--') break;
    if (PKG_VALUE_FLAGS.has(a)) {
      i++;
      continue;
    }
    if (a.startsWith('-')) continue;
    out.push(a);
  }
  return out;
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
      if (ch !== undefined && 'adEIiLlnePRSs'.includes(ch)) {
        consumesNext = k === shortBody.length - 1 && 'adEILnPRSs'.includes(ch);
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
      if (ch !== undefined && 'adEIiLlnePRSs'.includes(ch)) {
        consumesNext = k === shortBody.length - 1 && 'adEILnPRSs'.includes(ch);
        break;
      }
    }
    if (consumesNext) i++;
  }
  return false;
}

const SSH_KEYGEN_NON_KEYGEN_MODES: ReadonlySet<string> = new Set(['l', 'F', 'R', 'H', 'B', 'G', 'T', 'Y', '?']);
const SSH_KEYGEN_OTHER_VALUE_CHARS: ReadonlySet<string> = new Set(['b', 'C', 'D', 'E', 'I', 'M', 'm', 'n', 'O', 'r', 't', 'V', 'Z', 'z']);

/** [INTENT]: Verify `ssh-keygen` uses non-interactive mode flags or required passphrase/file args before `--`. */
export function hasSshKeygenNonInteractiveFlags(args: readonly string[]): boolean {
  let hasF = false;
  let hasN = false;
  let hasLowerP = false;
  let hasUpperP = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === undefined || a === '--') break;
    if (a === '--help') return true;
    if (!a.startsWith('-') || a.startsWith('--')) continue;
    const shortBody = a.slice(1);
    for (let k = 0; k < shortBody.length; k++) {
      const ch = shortBody[k] ?? '';
      if (SSH_KEYGEN_NON_KEYGEN_MODES.has(ch)) return true;
      if (ch === 'p') { hasLowerP = true; continue; }
      if (ch === 'f' || ch === 'N' || ch === 'P') {
        if (ch === 'f') hasF = true;
        else if (ch === 'N') hasN = true;
        else hasUpperP = true;
        if (k === shortBody.length - 1) i++;
        break;
      }
      if (SSH_KEYGEN_OTHER_VALUE_CHARS.has(ch)) {
        if (k === shortBody.length - 1) i++;
        break;
      }
    }
  }
  return hasF && hasN && (!hasLowerP || hasUpperP);
}
