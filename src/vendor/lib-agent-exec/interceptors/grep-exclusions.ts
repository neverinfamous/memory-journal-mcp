// @ts-nocheck
import { ANSI_RESET, ANSI_WARN } from '../ansi.js';
import { GREP_MANDATORY_VALUE_FLAG_SET } from '../argv/tool-specs.js';
import { inspectCombinedShortFlag } from '../command-utils.js';

export const GREP_EXCLUDE_DIRS = [
  'node_modules',
  '.git',
  'dist',
  'dist-node',
  'coverage',
  'build',
  '.test-output',
  'test-results',
  'tmp',
  'logs',
  '.cache',
  '.turbo',
  '.next',
  '.nuxt',
  '.svelte-kit',
  '.astro',
  '.gemini',
  '.vscode',
  '.agents',
  '.wrangler',
  '.venv',
  'venv',
  'vendor',
  '.pnpm-store',
  '.parcel-cache',
  'bak',
  'data',
  'releases',
];

const BINARY_EXCLUDE_PATTERNS = ['*.db', '*.sqlite', '*.sqlite3', '*.lock'] as const;
// [INVARIANT]: `find` prunes only VCS/dependency/tool-cache dirs; artifact dirs (dist, build, data, logs, tmp, releases, bak, vendor) hold the big/recent files `-size`/`-mtime`/`-name` searches look for.
const FIND_PRUNE_DIR_SET: ReadonlySet<string> = new Set([
  'node_modules', '.git', '.cache', '.turbo', '.next', '.nuxt', '.svelte-kit', '.astro', '.wrangler',
  '.venv', 'venv', '.pnpm-store', '.parcel-cache',
]);
export const FIND_PRUNE_DIRS: readonly string[] = GREP_EXCLUDE_DIRS.filter((d) => FIND_PRUNE_DIR_SET.has(d));
const GREP_EXCLUDE_DIR_ENTRIES: ReadonlyArray<readonly [lowerDir: string, dir: string, flag: string]> = GREP_EXCLUDE_DIRS.map(
  (dir) => [dir.toLowerCase(), dir, `--exclude-dir=${dir}`] as const,
);
const BINARY_EXCLUDE_FLAG_ENTRIES: ReadonlyArray<readonly [pat: string, flag: string]> = BINARY_EXCLUDE_PATTERNS.map(
  (pat) => [pat, `--exclude=${pat}`] as const,
);

export function collectTargetPathSegments(targetPaths: readonly string[]): Set<string> {
  const segments = new Set<string>();
  for (const target of targetPaths) {
    if (target.length === 0 || target === '.' || target === './' || target === '..' || target === '../') continue;
    const clean = target.trim().replace(/^['"`]|['"`]$/g, '').replace(/\\/g, '/').toLowerCase();
    for (const seg of clean.split('/')) {
      if (seg.length > 0) segments.add(seg);
    }
  }
  return segments;
}

export function isGrepTargetExplicitlyIncluded(targetPaths: readonly string[], dir: string): boolean {
  return collectTargetPathSegments(targetPaths).has(dir.toLowerCase());
}

function unquoteShellFlagArg(arg: string): string {
  if ((arg.startsWith("'") && arg.endsWith("'")) || (arg.startsWith('"') && arg.endsWith('"'))) {
    return arg.slice(1, -1);
  }
  return arg;
}

function collectExistingGrepFlags(args: readonly string[]): {
  excludeDirs: Set<string> | null;
  excludePatterns: Set<string> | null;
  hasBinaryFilesFlag: boolean;
  hasUserInclude: boolean;
  doubleDashIdx: number;
} {
  let excludeDirs: Set<string> | null = null;
  let excludePatterns: Set<string> | null = null;
  let hasBinaryFilesFlag = false;
  let hasUserInclude = false;
  let doubleDashIdx = -1;
  for (let i = 0; i < args.length; i++) {
    const rawArg = args[i] ?? '';
    if (rawArg === '--') { doubleDashIdx = i; break; }
    const arg = (rawArg.startsWith("'") || rawArg.startsWith('"')) ? unquoteShellFlagArg(rawArg) : rawArg;
    const shortInfo = arg.startsWith('-') && !arg.startsWith('--')
      ? inspectCombinedShortFlag('grep', arg, GREP_MANDATORY_VALUE_FLAG_SET)
      : null;
    if (!hasBinaryFilesFlag && (arg === '--binary-files' || arg.startsWith('--binary-files=') || (shortInfo !== null && shortInfo.shortPrefix.includes('I')))) hasBinaryFilesFlag = true;
    if (arg === '--include' || arg.startsWith('--include=')) hasUserInclude = true;
    if (arg.startsWith('--exclude-dir=')) { (excludeDirs ??= new Set()).add(arg.slice('--exclude-dir='.length).toLowerCase()); continue; }
    if (arg === '--exclude-dir' && i + 1 < args.length) { (excludeDirs ??= new Set()).add(unquoteShellFlagArg(args[++i] ?? '').toLowerCase()); continue; }
    if (arg.startsWith('--exclude=')) { (excludePatterns ??= new Set()).add(arg.slice('--exclude='.length)); continue; }
    if (arg === '--exclude' && i + 1 < args.length) { (excludePatterns ??= new Set()).add(unquoteShellFlagArg(args[++i] ?? '')); continue; }
    if (GREP_MANDATORY_VALUE_FLAG_SET.has(arg) || shortInfo?.takesSeparateValue === true) { i++; continue; }
  }
  return { excludeDirs, excludePatterns, hasBinaryFilesFlag, hasUserInclude, doubleDashIdx };
}

export function injectRecursiveGrepExclusions(
  args: string[],
  targetPaths: readonly string[] = [],
  onSync?: () => void,
): void {
  const targetSegments = targetPaths.length > 0 ? collectTargetPathSegments(targetPaths) : null;
  const { excludeDirs, excludePatterns, hasBinaryFilesFlag, hasUserInclude, doubleDashIdx } = collectExistingGrepFlags(args);
  const prependFlags: string[] = [];
  // [INVARIANT]: GNU grep includes unmatched files unless the FIRST --include/--exclude is --include, so injected --exclude flags must follow a user --include.
  const binaryFlagSink: string[] = [];
  let addedBinaryPat = false;
  for (const [pat, flag] of BINARY_EXCLUDE_FLAG_ENTRIES) {
    if (excludePatterns === null || !excludePatterns.has(pat)) {
      (hasUserInclude ? binaryFlagSink : prependFlags).push(flag);
      addedBinaryPat = true;
    }
  }
  if (!hasBinaryFilesFlag) prependFlags.push('--binary-files=without-match');
  let addedExcludeDir = false;
  const injectedDirs: string[] = [];
  for (const [lowerDir, dirName, flag] of GREP_EXCLUDE_DIR_ENTRIES) {
    if ((targetSegments === null || !targetSegments.has(lowerDir)) && (excludeDirs === null || !excludeDirs.has(lowerDir))) {
      prependFlags.push(flag);
      injectedDirs.push(dirName);
      addedExcludeDir = true;
    }
  }
  if (prependFlags.length > 0) {
    args.unshift(...prependFlags);
  }
  if (binaryFlagSink.length > 0) {
    const insertIdx = doubleDashIdx === -1 ? args.length : doubleDashIdx + prependFlags.length;
    args.splice(insertIdx, 0, ...binaryFlagSink);
  }
  if (!hasBinaryFilesFlag || addedExcludeDir || addedBinaryPat) {
    // [INVARIANT]: Call onSync before healing banner so telemetry captures updated args.
    onSync?.();
  }
  if (addedExcludeDir) {
    console.error(
      `\n${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: Recursive grep on mounted Windows filesystem detected. Auto-injecting --exclude-dir for ${injectedDirs.join(', ')} to prevent timeouts... (Frictionless Recovery)${ANSI_RESET}`
    );
  }
}
