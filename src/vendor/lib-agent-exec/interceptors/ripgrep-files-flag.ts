// @ts-nocheck
import { ANSI_RESET, ANSI_WARN } from '../ansi.js';
import { convertToWindowsPath, inspectCombinedShortFlag } from '../command-utils.js';
import { RG_VALUE_FLAG_SET } from './ripgrep-hyphen-heal.js';
import { statPathKindOnDisk } from './search-path-utils.js';
import { type ExecutionContext } from './types.js';

const RG_CONTENT_SEARCH_LONG_FLAGS = new Set([
  '--files-with-matches', '--files-without-match', '--regexp', '--file',
  '--line-number', '--count', '--count-matches', '--only-matching',
  '--invert-match', '--word-regexp', '--line-regexp', '--fixed-strings', '--pcre2',
  '--after-context', '--before-context', '--context', '--max-count', '--multiline',
]);
const RG_CONTENT_SEARCH_SHORT_CHARS = new Set(['l', 'e', 'f', 'n', 'c', 'o', 'v', 'w', 'x', 'F', 'P', 'A', 'B', 'C', 'm', 'U']);
const WIN_MNT_CWD_RE = /^\/mnt\/[a-zA-Z](?:\/|$)/i;

function isRgSeparateValueFlag(arg: string): boolean {
  return inspectCombinedShortFlag('rg', arg, RG_VALUE_FLAG_SET).takesSeparateValue;
}

export function hasContentSearchFlag(args: readonly string[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === undefined || arg === '--') break;
    if (!arg.startsWith('-')) continue;
    if (arg.startsWith('--')) {
      const eqIdx = arg.indexOf('=');
      if (RG_CONTENT_SEARCH_LONG_FLAGS.has(eqIdx === -1 ? arg : arg.slice(0, eqIdx))) return true;
      if (isRgSeparateValueFlag(arg)) i++;
      continue;
    }
    const shortInfo = inspectCombinedShortFlag('rg', arg, RG_VALUE_FLAG_SET);
    for (let j = 1; j < shortInfo.shortPrefix.length; j++) {
      const ch = shortInfo.shortPrefix[j];
      if (ch !== undefined && RG_CONTENT_SEARCH_SHORT_CHARS.has(ch)) return true;
    }
    if (shortInfo.takesSeparateValue) i++;
  }
  return false;
}

export interface StripConflictingFilesDeps {
  hasPatternFlag: boolean;
  hasFiles: boolean;
  positionalArgs: readonly string[];
  rawCwd: string | undefined;
  getCache: () => Map<string, 'dir' | 'file' | 'none'>;
  isPathLike: (arg: string, hostCwd: string | undefined, cache: Map<string, 'dir' | 'file' | 'none'>) => boolean;
  syncArgs: () => void;
}

/**
 * [INTENT]: Strip conflicting `--files` when combined with a content-search flag and explicit
 * pattern or non-path positional so content search runs.
 * [INVARIANT]: Positional-only stripping fails closed on wsl2/non-/mnt/ POSIX/tilde cwd (no host
 * stat) and skips separate-value flag operands (`-e --files`, `-g --files`) before `--`.
 */
export function stripConflictingRipgrepFilesFlag(
  ctx: ExecutionContext,
  deps: StripConflictingFilesDeps,
): boolean {
  if (!deps.hasFiles || !hasContentSearchFlag(ctx.args)) return false;
  if (!deps.hasPatternFlag) {
    if (deps.positionalArgs.length === 0) return false;
    const { rawCwd } = deps;
    if (
      ctx.payload.target === 'wsl2'
      || (process.platform === 'win32' && rawCwd !== undefined && ((rawCwd.startsWith('/') && !WIN_MNT_CWD_RE.test(rawCwd)) || rawCwd.startsWith('~')))
    ) {
      return false;
    }
    const hostCwd = rawCwd !== undefined && process.platform === 'win32' && WIN_MNT_CWD_RE.test(rawCwd) ? convertToWindowsPath(rawCwd) : rawCwd;
    const cache = deps.getCache();
    if (statPathKindOnDisk(hostCwd ?? '.', undefined, cache) === 'none') return false;
    const hasNonPathPositional = deps.positionalArgs.some((pos) => {
      if (pos.length === 0 || pos === '~' || pos.startsWith('~/')) return false;
      if (process.platform === 'win32' && pos.startsWith('/') && !WIN_MNT_CWD_RE.test(pos)) return false;
      return !deps.isPathLike(pos, hostCwd, cache);
    });
    if (!hasNonPathPositional) return false;
  }
  let seenDd = false;
  const nextArgs: string[] = [];
  for (let i = 0; i < ctx.args.length; i++) {
    const arg = ctx.args[i];
    if (arg === undefined) continue;
    if (!seenDd && arg === '--') { seenDd = true; nextArgs.push(arg); continue; }
    if (!seenDd && arg === '--files') continue;
    nextArgs.push(arg);
    if (!seenDd && inspectCombinedShortFlag('rg', arg, RG_VALUE_FLAG_SET).takesSeparateValue) {
      const val = ctx.args[i + 1];
      if (val !== undefined) { nextArgs.push(val); i++; }
    }
  }
  if (nextArgs.length === ctx.args.length) return false;
  ctx.args = nextArgs;
  deps.syncArgs();
  console.error(`\n${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: Detected '--files' combined with a content-search pattern/flag in 'rg'. Removing conflicting '--files' flag so content search runs... (Frictionless Recovery)${ANSI_RESET}`);
  return true;
}
