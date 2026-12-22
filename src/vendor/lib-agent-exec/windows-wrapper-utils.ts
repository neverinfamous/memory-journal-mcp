// @ts-nocheck
import fs from 'node:fs';
import path from 'node:path';
import { hasUnsafeWin32PathSyntax } from './path-safety.js';
import { ANSI_RESET, ANSI_WARN, sanitizeBannerToken } from './ansi.js';
import {
  FLAGS_WITH_ARG_SET_BY_TOOL,
  convertToWindowsPath,
  convertToWslPath,
  escapeUnixArg,
  findPatternExprIndex,
  inspectCombinedShortFlag,
} from './command-utils.js';
import { pruneMissingRgTargetsAfterGlob } from './interceptors/search-path-utils.js';
import type { ExecPayload } from './schema.js';

const UNIX_GLOB_UTILS = new Set(['grep', 'ls', 'rm', 'cp', 'mv', 'cat', 'rg']);
const MAX_WIN32_ARGV_CHARS = 24_000;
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

function estimateCommandChars(cmd: string, args: readonly string[]): number {
  let total = cmd.length + 128;
  for (const a of args) total += a.length + 3;
  return total;
}

function splitConcreteDirGlobForRg(globArg: string): { filter: string; targetDir: string } | null {
  if (hasUnsafeWin32PathSyntax(globArg)) return null;
  const norm = globArg.replace(/\\/g, '/');
  const firstWild = norm.search(/[*?[\]]/);
  if (firstWild === -1) return null;
  const slashBefore = norm.lastIndexOf('/', firstWild);
  if (slashBefore <= 0) return null;
  const rawTargetDir = norm.slice(0, slashBefore);
  const targetDir = /^[a-zA-Z]:$/.test(rawTargetDir) ? `${rawTargetDir}/` : rawTargetDir;
  const filter = norm.slice(slashBefore + 1);
  if (!targetDir || !filter) return null;
  return { filter, targetDir };
}

function collectRgGlobFilters(unmatchedRaws: readonly string[]): {
  globFlags: string[];
  extraTargetDirs: string[];
} {
  const unmatchedGlobs: string[] = [];
  const seenGlobs = new Set<string>();
  const extraTargetDirs: string[] = [];
  const seenTargetDirs = new Set<string>();
  let needsRootTarget = false;
  for (const raw of unmatchedRaws) {
    const split = splitConcreteDirGlobForRg(raw);
    if (split !== null) {
      if (!seenGlobs.has(split.filter)) { seenGlobs.add(split.filter); unmatchedGlobs.push(split.filter); }
      if (!seenTargetDirs.has(split.targetDir)) { seenTargetDirs.add(split.targetDir); extraTargetDirs.push(split.targetDir); }
    } else {
      needsRootTarget = true;
      const normGlob = raw.replace(/\\/g, '/');
      if (!seenGlobs.has(normGlob)) { seenGlobs.add(normGlob); unmatchedGlobs.push(normGlob); }
    }
  }
  const globFlags: string[] = [];
  for (const g of unmatchedGlobs) {
    if (g.startsWith('-')) globFlags.push(`--glob=${g}`);
    else globFlags.push('-g', g);
  }
  if (needsRootTarget && !seenTargetDirs.has('.')) extraTargetDirs.push('.');
  return { globFlags, extraTargetDirs };
}

function rewriteUnmatchedRgWinGlobs(
  args: string[],
  cmd: string,
  overflowedGlobs?: ReadonlySet<string>,
): { args: string[]; rewrittenCount: number; droppedCount: number; needsShellFallback: boolean } {
  const base = path.basename(cmd).toLowerCase().replace(/\.exe$/, '');
  if (base !== 'rg') return { args, rewrittenCount: 0, droppedCount: 0, needsShellFallback: false };
  const patternIdx = findPatternExprIndex(cmd, args);
  const toolFlags = FLAGS_WITH_ARG_SET_BY_TOOL['rg'];
  const nextArgs: string[] = [];
  const unmatchedRaws: string[] = [];
  let hasOverflowedGlob = false;
  let hasTargetPath = false;
  let seenDoubleDash = false;
  let nextDashDashIdx = -1;

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === undefined) continue;
    if (!seenDoubleDash && a === '--') {
      seenDoubleDash = true;
      nextDashDashIdx = nextArgs.length;
      nextArgs.push(a);
      continue;
    }
    if (!seenDoubleDash && inspectCombinedShortFlag('rg', a, toolFlags).takesSeparateValue && i + 1 < args.length) {
      nextArgs.push(a, args[i + 1] ?? '');
      i++;
      continue;
    }
    if (!seenDoubleDash && a.startsWith('-')) { nextArgs.push(a); continue; }
    if (i === patternIdx) { nextArgs.push(a); continue; }
    if ((a.includes('*') || a.includes('?')) && !hasUnsafeWin32PathSyntax(a)) {
      unmatchedRaws.push(a);
      if (overflowedGlobs?.has(a) === true) hasOverflowedGlob = true;
      continue;
    }
    hasTargetPath = true;
    nextArgs.push(a);
  }

  if (unmatchedRaws.length === 0) return { args, rewrittenCount: 0, droppedCount: 0, needsShellFallback: false };
  if (hasTargetPath && hasOverflowedGlob) {
    return { args, rewrittenCount: 0, droppedCount: 0, needsShellFallback: true };
  }
  // [INVARIANT]: When concrete non-glob targets already exist, never inject a global `-g` filter for a 0-match glob
  // because `-g` would silently blind ripgrep from searching all unrelated concrete target paths.
  if (hasTargetPath) {
    return { args: nextArgs, rewrittenCount: 0, droppedCount: unmatchedRaws.length, needsShellFallback: false };
  }
  const { globFlags, extraTargetDirs } = collectRgGlobFilters(unmatchedRaws);
  if (globFlags.length > 0) {
    if (nextDashDashIdx !== -1) nextArgs.splice(nextDashDashIdx, 0, ...globFlags);
    else nextArgs.unshift(...globFlags);
    if (extraTargetDirs.length > 0) nextArgs.push(...extraTargetDirs);
    else nextArgs.push('.');
  }
  return { args: nextArgs, rewrittenCount: unmatchedRaws.length, droppedCount: 0, needsShellFallback: false };
}

const GLOB_FILTER_PREV_FLAGS = new Set([
  '-g', '--glob', '--iglob', '--include', '--exclude', '--exclude-dir', '--exclude-from',
  '-name', '-iname', '-path', '-ipath', '-wholename', '-iwholename', '-regex', '-iregex', '-filter',
  '-e', '--regexp', '--expression', '-f', '--file', '-r', '--replace', '--label',
  '-I', '--ignore', '--hide',
]);

function collectGlobScanIndices(
  cmdBase: string,
  args: readonly string[],
): { globIdxs: number[] | null; hasConcreteTarget: boolean; getExemptIndices: () => ReadonlySet<number> } {
  const patternExprIdx = findPatternExprIndex(cmdBase, args);
  const toolFlags = Object.hasOwn(FLAGS_WITH_ARG_SET_BY_TOOL, cmdBase) ? FLAGS_WITH_ARG_SET_BY_TOOL[cmdBase] : undefined;
  let globIdxs: number[] | null = null;
  let hasConcreteTarget = false;
  let exemptIndices: Set<number> | null = null;
  let skippedNextIndices: number[] | null = null;
  let seenDoubleDash = false;
  let skipNextIdx = -1;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === undefined) continue;
    if (!seenDoubleDash && a === '--') { seenDoubleDash = true; continue; }
    if (i === skipNextIdx) continue;
    if (!seenDoubleDash && !a.includes('=') && (GLOB_FILTER_PREV_FLAGS.has(a) || inspectCombinedShortFlag(cmdBase, a, toolFlags).takesSeparateValue)) {
      if (i + 1 < args.length) {
        skipNextIdx = i + 1;
        skippedNextIndices ??= [];
        skippedNextIndices.push(i + 1);
      }
      continue;
    }
    if (i === patternExprIdx) continue;
    if (!seenDoubleDash && a.startsWith('-')) continue;
    if (a.includes('*') || a.includes('?')) {
      globIdxs ??= [];
      globIdxs.push(i);
    } else if (a.length > 0) {
      hasConcreteTarget = true;
    }
  }
  const getExemptIndices = (): ReadonlySet<number> => {
    if (exemptIndices !== null) return exemptIndices;
    exemptIndices = new Set<number>(skippedNextIndices ?? undefined);
    if (patternExprIdx !== -1) exemptIndices.add(patternExprIdx);
    return exemptIndices;
  };
  return { globIdxs, hasConcreteTarget, getExemptIndices };
}

function formatFindArgsForWsl(args: readonly string[]): string {
  let inPaths = true;
  return args.map((a, idx) => {
    if (inPaths) {
      if (a === '-H' || a === '-L' || a === '-P' || a.startsWith('-O')) return escapeUnixArg(a, false);
      if (a === '-D') return escapeUnixArg(a, false);
      if (idx > 0 && args[idx - 1] === '-D') return escapeUnixArg(a, false);
      if (a.startsWith('-') || a === '(' || a === '!' || a === ',') {
        inPaths = false;
      } else {
        return escapeUnixArg(convertToWslPath(a), false);
      }
    }
    return escapeUnixArg(a, false);
  }).join(' ');
}

function rewriteWindowsFindWrapper(cmd: string, args: string[], payload: ExecPayload): { cmd: string; args: string[] } {
  const base = path.basename(cmd).toLowerCase();
  if (base !== 'find' && base !== 'find.exe') return { cmd, args };
  if (payload.target === 'wsl2') return { cmd, args };
  const isUnixFind = args.some(
    a => a.startsWith('-name') || a.startsWith('-type') || a.startsWith('-exec') || a.startsWith('-mtime') || a === '.' || a === '..',
  );
  if (!isUnixFind) return { cmd, args };
  const originalArgs = formatFindArgsForWsl(args);
  if (process.platform === 'win32') {
    payload.target = 'wsl2';
  }
  console.error(`\n${ANSI_WARN}   💡 AGENT HINT: Detected Unix-style 'find' command. Forwarding to 'sh -c' to bypass Windows find.exe limits.${ANSI_RESET}`);
  return { cmd: 'sh', args: ['-c', `find ${originalArgs}`] };
}

const LS_VALUE_FLAGS = new Set([
  '-I', '--ignore', '--hide', '-w', '--width', '-T', '--tabsize',
  '--block-size', '--format', '--sort', '--time', '--time-style',
  '--quoting-style', '--indicator-style',
]);

function buildLsGlobScript(args: readonly string[], exemptIndices: ReadonlySet<number>): string {
  let seenDd = false;
  const lsFlags: string[] = [];
  const lsOperands: string[] = [];
  for (let idx = 0; idx < args.length; idx++) {
    const a = args[idx];
    if (a === undefined) continue;
    if (!seenDd && a === '--') {
      seenDd = true;
      lsFlags.push(escapeUnixArg(a, false));
      continue;
    }
    if (!seenDd && a.startsWith('-')) {
      lsFlags.push(escapeUnixArg(a, false));
      if (LS_VALUE_FLAGS.has(a) && idx + 1 < args.length) {
        const val = args[idx + 1];
        if (val !== undefined) lsFlags.push(escapeUnixArg(val, false));
        idx++;
      }
      continue;
    }
    lsOperands.push(exemptIndices.has(idx) ? escapeUnixArg(a, false) : escapeUnixArg(convertToWslPath(a), true));
  }
  const lsPrefix = lsFlags.length > 0 ? `ls ${lsFlags.join(' ')}` : 'ls';
  if (lsOperands.length === 0) return lsPrefix;
  return `shopt -s nullglob; files=(${lsOperands.join(' ')}); if [ \${#files[@]} -gt 0 ]; then ${lsPrefix} "\${files[@]}"; fi`;
}

function wrapUnixGlobThroughShell(
  cmdBase: string,
  args: readonly string[],
  exemptIndices: ReadonlySet<number>,
  payload: ExecPayload,
): { cmd: string; args: string[] } {
  let seenDoubleDash = false;
  const originalArgs = args.map((a, idx) => {
    if (!seenDoubleDash && a === '--') {
      seenDoubleDash = true;
      return escapeUnixArg(a, false);
    }
    if (exemptIndices.has(idx) || (!seenDoubleDash && a.startsWith('-'))) {
      return escapeUnixArg(a, false);
    }
    return escapeUnixArg(convertToWslPath(a), true);
  }).join(' ');
  if (process.platform === 'win32' && payload.target !== 'wsl2') {
    payload.target = 'wsl2';
  }
  const wrapped = cmdBase === 'ls'
    ? { cmd: 'bash', args: ['-c', buildLsGlobScript(args, exemptIndices)] }
    : { cmd: 'sh', args: ['-c', `${cmdBase} ${originalArgs}`] };
  if (payload.type === 'command') {
    payload.command = wrapped.cmd;
    payload.args = wrapped.args;
  }
  console.error(`\n${ANSI_WARN}   💡 AGENT HINT: Detected Unix utility '${cmdBase}' with glob patterns (* or ?).${ANSI_RESET}`);
  console.error(`${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: Because 'shell: false' is used, globs are not expanded automatically. Routing through 'sh -c' to expand globs...${ANSI_RESET}`);
  return wrapped;
}

/**
 * [INTENT]: Rewrite Unix-style `find` / search / file globs on Windows so `shell: false` invocations do not fail literally.
 */
export function handleWindowsUnixCommandWrappers(
  cmd: string,
  args: string[],
  payload: ExecPayload,
  baseCwd?: string,
  precomputedBase?: string,
): { cmd: string; args: string[] } {
  const initialBase = precomputedBase ?? path.basename(cmd).toLowerCase().replace(/\.exe$/, '');
  const findAdjusted = initialBase === 'find' ? rewriteWindowsFindWrapper(cmd, args, payload) : null;
  const resolvedCmd = findAdjusted !== null ? findAdjusted.cmd : cmd;
  let resolvedArgs = findAdjusted !== null ? findAdjusted.args : args;

  const cmdBasenameForGlob = findAdjusted !== null ? path.basename(resolvedCmd).toLowerCase().replace(/\.exe$/, '') : initialBase;
  if (!UNIX_GLOB_UTILS.has(cmdBasenameForGlob)) return { cmd: resolvedCmd, args: resolvedArgs };
  if (!resolvedArgs.some((a) => a.includes('*') || a.includes('?'))) return { cmd: resolvedCmd, args: resolvedArgs };

  const { globIdxs, hasConcreteTarget, getExemptIndices } = collectGlobScanIndices(cmdBasenameForGlob, resolvedArgs);
  if (globIdxs === null) return { cmd: resolvedCmd, args: resolvedArgs };

  const rawPayloadCwd = typeof payload.cwd === 'string' && payload.cwd.length > 0 ? payload.cwd : undefined;
  const isNonHostWslCwd = payload.target === 'wsl2' && rawPayloadCwd !== undefined
    && ((rawPayloadCwd.startsWith('/') && !/^\/mnt\/[a-zA-Z](?:\/|$)/i.test(rawPayloadCwd)) || rawPayloadCwd.startsWith('~'));
  const rawCwd = rawPayloadCwd ?? (baseCwd !== undefined && baseCwd.length > 0 ? baseCwd : undefined);
  const normalizedCwd = !isNonHostWslCwd && rawCwd !== undefined
    ? (process.platform === 'win32' && /^\/mnt\/[a-zA-Z](?:\/|$)/i.test(rawCwd) ? convertToWindowsPath(rawCwd) : rawCwd)
    : undefined;
  const normBaseCwd = baseCwd !== undefined && baseCwd.length > 0
    ? (process.platform === 'win32' && /^\/mnt\/[a-zA-Z](?:\/|$)/i.test(baseCwd) ? convertToWindowsPath(baseCwd) : baseCwd)
    : undefined;
  const globCwd = normalizedCwd !== undefined && normalizedCwd.length > 0
    ? (normBaseCwd !== undefined ? path.resolve(normBaseCwd, normalizedCwd) : path.resolve(normalizedCwd))
    : process.cwd();
  if (!isNonHostWslCwd && ((rawPayloadCwd !== undefined && hasUnsafeWin32PathSyntax(rawPayloadCwd)) || hasUnsafeWin32PathSyntax(globCwd))) {
    return { cmd: resolvedCmd, args: resolvedArgs };
  }
  const canExpandInProcess = !isNonHostWslCwd && (cmdBasenameForGlob === 'rg' || cmdBasenameForGlob === 'grep') && fs.existsSync(globCwd);
  if (!canExpandInProcess) {
    return wrapUnixGlobThroughShell(cmdBasenameForGlob, resolvedArgs, getExemptIndices(), payload);
  }

  // [INTENT]: rg/grep globs expand in-process within Win32 CreateProcessW argv limits; oversized globs degrade to -g filters or shell globs.
  const reserveChars = resolvedCmd.length + 128;
  const preExpansionArgs = resolvedArgs;
  const abortOnOverflow = cmdBasenameForGlob !== 'rg' || payload.target === 'wsl2';
  const collectKnownExisting = cmdBasenameForGlob === 'rg' && payload.target !== 'wsl2' && hasConcreteTarget;
  const expansion = expandGlobArgsInProcess(resolvedArgs, globIdxs, globCwd, payload.target === 'wsl2', reserveChars, abortOnOverflow, collectKnownExisting);
  resolvedArgs = expansion.args;
  if (expansion.overflowed && abortOnOverflow) {
    return wrapUnixGlobThroughShell(cmdBasenameForGlob, preExpansionArgs, getExemptIndices(), payload);
  }
  let rewrittenRgGlobs = false;
  if (expansion.expandedCount > 0) {
    if (payload.type === 'command') payload.args = resolvedArgs;
    console.error(`\n${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: Expanded glob argument(s) in-process for '${cmdBasenameForGlob}' (${expansion.expandedCount} glob(s), ${expansion.matchCount} match(es)); unmatched globs kept literal... (Frictionless Recovery)${ANSI_RESET}`);
  }
  if (cmdBasenameForGlob === 'rg' && payload.target !== 'wsl2' && expansion.expandedCount < globIdxs.length) {
    const rewritten = rewriteUnmatchedRgWinGlobs(resolvedArgs, resolvedCmd, expansion.overflowedGlobs);
    if (rewritten.needsShellFallback) {
      return wrapUnixGlobThroughShell(cmdBasenameForGlob, preExpansionArgs, getExemptIndices(), payload);
    }
    if (rewritten.rewrittenCount > 0 || rewritten.droppedCount > 0) {
      if (rewritten.rewrittenCount > 0) rewrittenRgGlobs = true;
      resolvedArgs = rewritten.args;
      if (payload.type === 'command') payload.args = resolvedArgs;
      if (rewritten.rewrittenCount > 0) {
        console.error(`\n${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: Converted ${rewritten.rewrittenCount} unmatched Win32 rg target glob(s) to '-g' filter(s) to prevent OS error 123... (Frictionless Recovery)${ANSI_RESET}`);
      }
      if (rewritten.droppedCount > 0) {
        console.error(`\n${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: Dropped ${rewritten.droppedCount} unmatched Win32 rg target glob(s) matching 0 files so search proceeds cleanly across remaining targets... (Frictionless Recovery)${ANSI_RESET}`);
      }
    }
  }
  if (cmdBasenameForGlob === 'rg' && payload.target !== 'wsl2' && ((hasConcreteTarget && expansion.expandedCount > 0) || rewrittenRgGlobs)) {
    const prunedArgs = pruneMissingRgTargetsAfterGlob(resolvedArgs, globCwd, expansion.expandedMatches);
    if (prunedArgs !== null) {
      resolvedArgs = prunedArgs;
      if (payload.type === 'command') payload.args = resolvedArgs;
    }
  }
  return { cmd: resolvedCmd, args: resolvedArgs };
}

function exceedsWin32GlobBudget(rawMatches: readonly string[], runningChars: number, pattern: string, toWsl: boolean): boolean {
  if (toWsl && pattern.startsWith('//')) return false;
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
    if (exceedsWin32GlobBudget(rawMatches, runningChars, pattern, toWsl)) {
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

export {
  isNestedAgentExecArgs,
  NESTED_NODE_ONLY_VALUE_FLAGS,
  NESTED_SAFE_BOOL_FLAGS,
  NESTED_SAFE_VALUE_FLAGS,
} from './nested-agent-exec.js';
