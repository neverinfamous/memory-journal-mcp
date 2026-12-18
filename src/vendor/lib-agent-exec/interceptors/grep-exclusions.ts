// @ts-nocheck
import { ANSI_RESET, ANSI_WARN } from '../ansi.js';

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
const GREP_EXCLUDE_DIR_ENTRIES: ReadonlyArray<readonly [lowerDir: string, dir: string, flag: string]> = GREP_EXCLUDE_DIRS.map(
  (dir) => [dir.toLowerCase(), dir, `--exclude-dir=${dir}`] as const,
);
const BINARY_EXCLUDE_FLAG_ENTRIES: ReadonlyArray<readonly [pat: string, flag: string]> = [...BINARY_EXCLUDE_PATTERNS].reverse().map(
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
} {
  let excludeDirs: Set<string> | null = null;
  let excludePatterns: Set<string> | null = null;
  let hasBinaryFilesFlag = false;
  for (const rawArg of args) {
    if (rawArg === '--') break;
    if (!hasBinaryFilesFlag && rawArg.startsWith('--binary-files=')) hasBinaryFilesFlag = true;
    const arg = (rawArg.startsWith("'") || rawArg.startsWith('"')) ? unquoteShellFlagArg(rawArg) : rawArg;
    if (arg.startsWith('--exclude-dir=')) (excludeDirs ??= new Set()).add(arg.slice('--exclude-dir='.length));
    else if (arg.startsWith('--exclude=')) (excludePatterns ??= new Set()).add(arg.slice('--exclude='.length));
  }
  return { excludeDirs, excludePatterns, hasBinaryFilesFlag };
}

export function injectRecursiveGrepExclusions(
  args: string[],
  targetPaths: readonly string[] = [],
  onSync?: () => void,
): void {
  const targetSegments = targetPaths.length > 0 ? collectTargetPathSegments(targetPaths) : null;
  const { excludeDirs, excludePatterns, hasBinaryFilesFlag } = collectExistingGrepFlags(args);
  const prependFlags: string[] = [];
  let addedBinaryPat = false;
  for (const [pat, flag] of BINARY_EXCLUDE_FLAG_ENTRIES) {
    if (excludePatterns === null || !excludePatterns.has(pat)) {
      prependFlags.push(flag);
      addedBinaryPat = true;
    }
  }
  if (!hasBinaryFilesFlag) prependFlags.push('--binary-files=without-match');
  let addedExcludeDir = false;
  for (const [lowerDir, dir, flag] of GREP_EXCLUDE_DIR_ENTRIES) {
    if ((targetSegments === null || !targetSegments.has(lowerDir)) && (excludeDirs === null || !excludeDirs.has(dir))) {
      prependFlags.push(flag);
      addedExcludeDir = true;
    }
  }
  if (prependFlags.length > 0) {
    args.unshift(...prependFlags);
  }
  if (!hasBinaryFilesFlag || addedExcludeDir || addedBinaryPat) {
    onSync?.();
  }
  if (addedExcludeDir) {
    console.error(
      `\n${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: Recursive grep on mounted Windows filesystem detected. Auto-injecting --exclude-dir for node_modules, .git, and dist (and artifact/cache dirs) to prevent timeouts... (Frictionless Recovery)${ANSI_RESET}`
    );
  }
}
