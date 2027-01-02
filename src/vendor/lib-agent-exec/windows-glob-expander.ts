// @ts-nocheck
import fs from 'node:fs';
import path from 'node:path';
import { hasUnsafeWin32PathSyntax } from './path-safety.js';
import { sanitizeBannerToken } from './ansi.js';
import { convertToWindowsPath, convertToWslPath } from './command-utils.js';

const MAX_WIN32_ARGV_CHARS = 24_000;
const WIN_DRIVE_ROOT_PREFIX_RE = /^[a-zA-Z]:\//;
const GLOB_META_CHAR_RE = /[*?[\]]|[!+@]\(/;

// [INVARIANT]: Refuse to expand root-anchored wildcards (including dot-segment collapses like `/./*`, `C:/foo/../*`,
// and extglobs like `C:/!(nonexistent)`) whose normalized first segment after `/` or `<drive>:/` contains glob syntax,
// preventing regex fragments like `\*` from expanding to every entry at the filesystem/drive root.
function isRootAnchoredWildcardGlob(pattern: string): boolean {
  let rootTail: string;
  if (pattern.startsWith('/')) rootTail = path.posix.normalize(pattern);
  else if (WIN_DRIVE_ROOT_PREFIX_RE.test(pattern)) rootTail = path.posix.normalize(pattern.slice(2));
  else return false;
  const slashIdx = rootTail.indexOf('/', 1);
  const firstSeg = slashIdx === -1 ? rootTail.slice(1) : rootTail.slice(1, slashIdx);
  return GLOB_META_CHAR_RE.test(firstSeg);
}
const GLOB_EXCLUDE_DIRS = new Set(['.git', 'node_modules', 'dist', 'build', 'coverage', '.test-output', '.next', '.turbo']);
const GLOB_EXCLUDE_DIR_REGEXES: ReadonlyMap<string, RegExp> = new Map(
  [...GLOB_EXCLUDE_DIRS].map(dir => [
    dir,
    new RegExp(`(?:^|/)${dir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:/|$)`, 'i'),
  ]),
);

function getActiveExcludeDirsForPattern(pattern: string): ReadonlySet<string> | null {
  let matchedDirCount = 0;
  let excludedMask = 0;
  let bit = 1;
  for (const [, re] of GLOB_EXCLUDE_DIR_REGEXES) {
    if (re.test(pattern)) matchedDirCount++;
    else excludedMask |= bit;
    bit <<= 1;
  }
  if (excludedMask === 0) return null;
  if (matchedDirCount === 0) return GLOB_EXCLUDE_DIRS;
  const active = new Set<string>();
  bit = 1;
  for (const [dir] of GLOB_EXCLUDE_DIR_REGEXES) {
    if ((excludedMask & bit) !== 0) active.add(dir);
    bit <<= 1;
  }
  return active;
}

export function estimateCommandChars(cmd: string, args: readonly string[]): number {
  let total = cmd.length + 128;
  for (const a of args) total += a.length + 3;
  return total;
}

function exceedsWin32GlobBudget(rawMatches: readonly string[], runningChars: number): boolean {
  let rawChars = 0;
  for (let k = 0; k < rawMatches.length; k++) {
    rawChars += (rawMatches[k]?.length ?? 0) + 3;
    if (runningChars + rawChars > MAX_WIN32_ARGV_CHARS) return true;
  }
  return false;
}

/**
 * [INTENT]: Expand shell-style globs with fs.globSync relative to cwd while excluding build/vendor dirs unless explicitly targeted
 * and enforcing Win32 CreateProcessW serialized argv length budgets so massive expansions never trigger ENAMETOOLONG.
 */
export function expandGlobArgsInProcess(
  args: string[],
  globIdxs: number[],
  cwd: string,
  toWsl = false,
  reserveChars = 128,
  abortOnOverflow = false,
  collectExpandedSet = false,
): { args: string[]; expandedCount: number; matchCount: number; overflowed?: boolean; overflowedGlobs?: Set<string>; expandedMatches?: Set<string> } {
  const idxSet = new Set(globIdxs);
  const out: string[] = [];
  let expandedCount = 0;
  let matchCount = 0;
  let overflowed = false;
  let overflowedGlobs: Set<string> | undefined;
  let expandedMatches: Set<string> | undefined;
  let runningChars = estimateCommandChars('', args.filter((_, idx) => !idxSet.has(idx))) + reserveChars;
  for (let idx = 0; idx < args.length; idx++) {
    const arg = args[idx] ?? '';
    if (!idxSet.has(idx)) { out.push(arg); continue; }
    if (hasUnsafeWin32PathSyntax(arg)) { out.push(arg); runningChars += arg.length + 3; continue; }
    const isWslMount = process.platform === 'win32' && /^\/mnt\/[a-zA-Z](?:\/|$)/i.test(arg);
    const pattern = (isWslMount ? convertToWindowsPath(arg) : arg).replace(/\\/g, '/');
    if (isRootAnchoredWildcardGlob(pattern)) { out.push(arg); runningChars += arg.length + 3; continue; }
    const activeExcludeDirs = getActiveExcludeDirsForPattern(pattern);
    const excludeOpt = activeExcludeDirs === null
      ? undefined
      : (entryPath: string): boolean => {
          const slashIdx = Math.max(entryPath.lastIndexOf('/'), entryPath.lastIndexOf('\\'));
          return activeExcludeDirs.has((slashIdx === -1 ? entryPath : entryPath.slice(slashIdx + 1)).toLowerCase());
        };
    let rawMatches: string[];
    try {
      rawMatches = fs.globSync(pattern, excludeOpt === undefined ? { cwd } : { cwd, exclude: excludeOpt });
    } catch (err: unknown) {
      const code = err !== null && typeof err === 'object' && 'code' in err ? err.code : undefined;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        console.error(`⚠️ Glob expansion warning (${sanitizeBannerToken(pattern)}): ${sanitizeBannerToken(err instanceof Error ? err.message : String(err))}`);
      }
      rawMatches = [];
    }
    if (rawMatches.length === 0) { out.push(arg); runningChars += arg.length + 3; continue; }
    if (exceedsWin32GlobBudget(rawMatches, runningChars)) {
      if (abortOnOverflow) return { args, expandedCount: 0, matchCount: 0, overflowed: true };
      overflowed = true; (overflowedGlobs ??= new Set()).add(arg); out.push(arg); runningChars += arg.length + 3; continue;
    }
    const matches = rawMatches.map(m => m.replace(/\\/g, '/')).sort();
    const mapped = toWsl ? matches.map(m => convertToWslPath(m)) : matches;
    const addedChars = mapped.reduce((sum, m) => sum + m.length + 3, 0);
    if (runningChars + addedChars > MAX_WIN32_ARGV_CHARS) {
      if (abortOnOverflow) return { args, expandedCount: 0, matchCount: 0, overflowed: true };
      overflowed = true; (overflowedGlobs ??= new Set()).add(arg); out.push(arg); runningChars += arg.length + 3; continue;
    }
    runningChars += addedChars;
    expandedCount++;
    matchCount += matches.length;
    if (collectExpandedSet) {
      const set = (expandedMatches ??= new Set<string>());
      for (const m of mapped) set.add(m);
    }
    out.push(...mapped);
  }
  return {
    args: out,
    expandedCount,
    matchCount,
    ...(overflowed && overflowedGlobs !== undefined ? { overflowed: true, overflowedGlobs } : {}),
    ...(expandedMatches !== undefined ? { expandedMatches } : {}),
  };
}
