// @ts-nocheck
import fs from 'node:fs';
import path from 'node:path';
import { isCanonicalAgentExecPath } from './commit-script-resolver.js';
import { hasUnsafeWin32PathSyntax } from './path-safety.js';
import {
  FLAGS_WITH_ARG_SET_BY_TOOL,
  convertToWindowsPath,
  convertToWslPath,
  escapeUnixArg,
  findPatternExprIndex,
  inspectCombinedShortFlag,
} from './command-utils.js';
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
  let active: Set<string> | null = null;
  for (const [dir, re] of GLOB_EXCLUDE_DIR_REGEXES) {
    if (!re.test(pattern)) {
      active ??= new Set();
      active.add(dir);
    }
  }
  return active;
}

function estimateCommandChars(cmd: string, args: readonly string[]): number {
  let total = cmd.length + 128;
  for (const a of args) total += a.length + 3;
  return total;
}

function splitConcreteDirGlobForRg(globArg: string): { filter: string; targetDir: string } | null {
  const norm = globArg.replace(/\\/g, '/');
  const firstWild = norm.search(/[*?[\]]/);
  if (firstWild === -1) return null;
  const slashBefore = norm.lastIndexOf('/', firstWild);
  if (slashBefore <= 0) return null;
  const rawTargetDir = norm.slice(0, slashBefore);
  const targetDir = /^[a-zA-Z]:$/.test(rawTargetDir) ? `${rawTargetDir}/` : rawTargetDir;
  const filter = norm.slice(slashBefore + 1);
  if (!targetDir || !filter || /[*?[\]]/.test(targetDir)) return null;
  return { filter, targetDir };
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
  const unmatchedEntries: Array<{ raw: string; overflowed: boolean }> = [];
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
    if (!seenDoubleDash && a.startsWith('-')) {
      nextArgs.push(a);
      continue;
    }
    if (i === patternIdx) {
      nextArgs.push(a);
      continue;
    }
    if (a.includes('*') || a.includes('?')) {
      unmatchedEntries.push({ raw: a, overflowed: overflowedGlobs?.has(a) === true });
      continue;
    }
    hasTargetPath = true;
    nextArgs.push(a);
  }

  if (unmatchedEntries.length === 0) return { args, rewrittenCount: 0, droppedCount: 0, needsShellFallback: false };
  if (hasTargetPath && unmatchedEntries.some(e => e.overflowed)) {
    return { args, rewrittenCount: 0, droppedCount: 0, needsShellFallback: true };
  }
  const unmatchedGlobs: string[] = [];
  const extraTargetDirs: string[] = [];
  let droppedCount = 0;
  for (const entry of unmatchedEntries) {
    // [INVARIANT]: When concrete non-glob targets already exist, never inject a global `-g` filter for a 0-match glob
    // because `-g` would silently blind ripgrep from searching all unrelated concrete target paths.
    if (hasTargetPath) {
      droppedCount += 1;
      continue;
    }
    const split = splitConcreteDirGlobForRg(entry.raw);
    if (split !== null) {
      unmatchedGlobs.push(split.filter);
      if (!extraTargetDirs.includes(split.targetDir)) extraTargetDirs.push(split.targetDir);
    } else {
      unmatchedGlobs.push(entry.raw);
    }
  }
  if (unmatchedGlobs.length > 0) {
    const globFlags = unmatchedGlobs.flatMap(g => ['-g', g]);
    if (nextDashDashIdx !== -1) nextArgs.splice(nextDashDashIdx, 0, ...globFlags);
    else nextArgs.unshift(...globFlags);
    if (extraTargetDirs.length > 0) nextArgs.push(...extraTargetDirs);
    else if (!hasTargetPath) nextArgs.push('.');
  }
  return { args: nextArgs, rewrittenCount: unmatchedGlobs.length, droppedCount, needsShellFallback: false };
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
): { globIdxs: number[] | null; getExemptIndices: () => ReadonlySet<number> } {
  const patternExprIdx = findPatternExprIndex(cmdBase, args);
  const toolFlags = Object.hasOwn(FLAGS_WITH_ARG_SET_BY_TOOL, cmdBase) ? FLAGS_WITH_ARG_SET_BY_TOOL[cmdBase] : undefined;
  let globIdxs: number[] | null = null;
  let exemptIndices: Set<number> | null = null;
  let seenDoubleDash = false;
  let skipNextIdx = -1;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === undefined) continue;
    if (!seenDoubleDash && a === '--') { seenDoubleDash = true; continue; }
    if (i === skipNextIdx) continue;
    if (!seenDoubleDash && !a.includes('=') && (GLOB_FILTER_PREV_FLAGS.has(a) || inspectCombinedShortFlag(cmdBase, a, toolFlags).takesSeparateValue)) {
      if (i + 1 < args.length) skipNextIdx = i + 1;
      continue;
    }
    if (i === patternExprIdx) continue;
    if (!seenDoubleDash && a.startsWith('-')) continue;
    if (a.includes('*') || a.includes('?')) {
      globIdxs ??= [];
      globIdxs.push(i);
    }
  }
  const getExemptIndices = (): ReadonlySet<number> => {
    if (exemptIndices !== null) return exemptIndices;
    exemptIndices = new Set<number>();
    if (patternExprIdx !== -1) exemptIndices.add(patternExprIdx);
    let dd = false;
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if (a === undefined) continue;
      if (!dd && a === '--') { dd = true; continue; }
      if (!dd && !a.includes('=') && (GLOB_FILTER_PREV_FLAGS.has(a) || inspectCombinedShortFlag(cmdBase, a, toolFlags).takesSeparateValue)) {
        if (i + 1 < args.length) exemptIndices.add(i + 1);
        i++;
      }
    }
    return exemptIndices;
  };
  return { globIdxs, getExemptIndices };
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
  console.error(`\n   💡 AGENT HINT: Detected Unix-style 'find' command. Forwarding to 'sh -c' to bypass Windows find.exe limits.`);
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
  console.error(`\n   💡 AGENT HINT: Detected Unix utility '${cmdBase}' with glob patterns (* or ?).`);
  console.error(`   🛠️ AUTONOMOUS HEALING: Because 'shell: false' is used, globs are not expanded automatically. Routing through 'sh -c' to expand globs...`);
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

  const { globIdxs, getExemptIndices } = collectGlobScanIndices(cmdBasenameForGlob, resolvedArgs);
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
  const preExpansionArgs = [...resolvedArgs];
  const expansion = expandGlobArgsInProcess(resolvedArgs, globIdxs, globCwd, payload.target === 'wsl2', reserveChars);
  resolvedArgs = expansion.args;
  if (expansion.overflowed && (cmdBasenameForGlob !== 'rg' || payload.target === 'wsl2')) {
    return wrapUnixGlobThroughShell(cmdBasenameForGlob, preExpansionArgs, getExemptIndices(), payload);
  }
  if (expansion.expandedCount > 0) {
    if (payload.type === 'command') payload.args = resolvedArgs;
    console.error(`\n   🛠️ AUTONOMOUS HEALING: Expanded glob argument(s) in-process for '${cmdBasenameForGlob}' (${expansion.expandedCount} glob(s), ${expansion.matchCount} match(es)); unmatched globs kept literal... (Frictionless Recovery)`);
  }
  if (cmdBasenameForGlob === 'rg' && payload.target !== 'wsl2') {
    const rewritten = rewriteUnmatchedRgWinGlobs(resolvedArgs, resolvedCmd, expansion.overflowedGlobs);
    if (rewritten.needsShellFallback) {
      return wrapUnixGlobThroughShell(cmdBasenameForGlob, preExpansionArgs, getExemptIndices(), payload);
    }
    if (rewritten.rewrittenCount > 0 || rewritten.droppedCount > 0) {
      resolvedArgs = rewritten.args;
      if (payload.type === 'command') payload.args = resolvedArgs;
      if (rewritten.rewrittenCount > 0) {
        console.error(`\n   🛠️ AUTONOMOUS HEALING: Converted ${rewritten.rewrittenCount} unmatched Win32 rg target glob(s) to '-g' filter(s) to prevent OS error 123... (Frictionless Recovery)`);
      }
      if (rewritten.droppedCount > 0) {
        console.error(`\n   🛠️ AUTONOMOUS HEALING: Dropped ${rewritten.droppedCount} unmatched Win32 rg target glob(s) matching 0 files so search proceeds cleanly across remaining targets... (Frictionless Recovery)`);
      }
    }
  }
  return { cmd: resolvedCmd, args: resolvedArgs };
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
): { args: string[]; expandedCount: number; matchCount: number; overflowed?: boolean; overflowedGlobs?: Set<string> } {
  const idxSet = new Set(globIdxs);
  const out: string[] = [];
  let expandedCount = 0;
  let matchCount = 0;
  let overflowed = false;
  const overflowedGlobs = new Set<string>();
  let runningChars = estimateCommandChars('', args.filter((_, idx) => !idxSet.has(idx))) + reserveChars;
  args.forEach((arg, idx) => {
    if (!idxSet.has(idx)) {
      out.push(arg);
      return;
    }
    if (hasUnsafeWin32PathSyntax(arg)) {
      out.push(arg);
      runningChars += arg.length + 3;
      return;
    }
    const isWslMount = process.platform === 'win32' && /^\/mnt\/[a-zA-Z](?:\/|$)/i.test(arg);
    const pattern = (isWslMount ? convertToWindowsPath(arg) : arg).replace(/\\/g, '/');
    const activeExcludeDirs = getActiveExcludeDirsForPattern(pattern);
    const excludeOpt = activeExcludeDirs === null
      ? undefined
      : (entryPath: string): boolean => {
          const slashIdx = Math.max(entryPath.lastIndexOf('/'), entryPath.lastIndexOf('\\'));
          const base = (slashIdx === -1 ? entryPath : entryPath.slice(slashIdx + 1)).toLowerCase();
          return activeExcludeDirs.has(base);
        };
    let matches: string[];
    try {
      matches = fs.globSync(pattern, excludeOpt === undefined ? { cwd } : { cwd, exclude: excludeOpt }).map(m => m.replace(/\\/g, '/')).sort();
    } catch (err: unknown) {
      const code = err !== null && typeof err === 'object' && 'code' in err ? err.code : undefined;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        console.error(`⚠️ Glob expansion warning (${pattern}): ${err instanceof Error ? err.message : String(err)}`);
      }
      matches = [];
    }
    if (matches.length === 0) {
      out.push(arg);
      runningChars += arg.length + 3;
      return;
    }
    const mapped = toWsl ? matches.map(m => convertToWslPath(m)) : matches;
    const addedChars = mapped.reduce((sum, m) => sum + m.length + 3, 0);
    if (runningChars + addedChars > MAX_WIN32_ARGV_CHARS) {
      overflowed = true;
      overflowedGlobs.add(arg);
      out.push(arg);
      runningChars += arg.length + 3;
      return;
    }
    runningChars += addedChars;
    expandedCount++;
    matchCount += matches.length;
    out.push(...mapped);
  });
  return {
    args: out,
    expandedCount,
    matchCount,
    ...(overflowed ? { overflowed: true, overflowedGlobs } : {}),
  };
}

const NESTED_DISALLOWED_EXACT = new Set([
  '--preload', '-r', '--require', '--import', '--loader', '--experimental-loader',
  '--env-file', '--env-file-if-exists', '--openssl-config', '--snapshot-blob', '--tls-keylog', '--localstorage-file',
  '--config', '--config-file', '--experimental-config-file', '--experimental-default-config-file',
  '--build-sea', '--experimental-sea-config', '--build-snapshot-config', '--vfs-load', '--experimental-vfs', '--experimental-package-map',
  '--cwd', '--dir', '-C', '--prefix', '-e', '--eval', '-p', '--print', '--package', '--run',
  '-i', '--interactive', '-c', '--call', '-d', '--define', '--tsconfig', '--tsconfig-override',
  '--inspect', '--inspect-brk', '--inspect-wait', '--inspect-port', '--debug-port',
  '--watch', '--watch-path', '--hot', '--redirect-warnings', '--test', '--test-global-setup', '--test-reporter', '--test-reporter-destination',
]);
const NESTED_RUNNER_VALUE_FLAGS = new Set([
  '--filter', '-F', '--conditions',
  '--title', '--disable-warning', '--dns-result-order', '--max-old-space-size', '--max-http-header-size',
  '--heapsnapshot-signal', '--heapsnapshot-near-heap-limit', '--input-type', '--diagnostic-dir', '--icu-data-dir',
  '--report-directory', '--report-filename', '--report-signal', '--secure-heap', '--secure-heap-min',
  '--tls-cipher-list', '--port', '--shell', '--elide-lines', '-L', '--main-fields',
  '--extension-order', '--jsx', '--jsx-factory', '--jsx-fragment', '--jsx-import-source', '--user-agent',
]);
export const NESTED_SAFE_BOOL_FLAGS: ReadonlySet<string> = new Set([
  '--no-warnings', '--no-deprecation', '--no-experimental-fetch', '--experimental-strip-types', '--no-experimental-strip-types',
  '--experimental-transform-types', '--smol', '--bun', '--no-install', '--preserve-symlinks', '--preserve-symlinks-main',
  '--no-addons', '--enable-source-maps', '--yes', '-y', '--silent', '-s', '--quiet', '-q', '--frozen-lockfile', '--prefer-offline', '--offline',
]);
export const NESTED_NODE_ONLY_VALUE_FLAGS: ReadonlySet<string> = new Set(['--max-old-space-size', '--max-http-header-size', '--dns-result-order', '--disable-warning', '--title']);
export const NESTED_SAFE_VALUE_FLAGS: ReadonlySet<string> = new Set(['--conditions']);
const NESTED_JS_PRINT_RUNNERS = new Set(['bun', 'bun.exe', 'node', 'node.exe', 'tsx', 'tsx.cmd', 'ts-node', 'ts-node.cmd']);
const NESTED_SHORT_UNSAFE_RE = /[epric]/i;

export function isNestedAgentExecArgs(cmdBasename: string, args: readonly string[], cwd: string): boolean {
  const outerBase = path.basename(cmdBasename).toLowerCase().replace(/\.(?:exe|cmd|bat)$/i, '');
  const isDirectJs = outerBase === 'node' || outerBase === 'tsx' || outerBase === 'ts-node';
  const isPkgExec = outerBase === 'npx' || outerBase === 'pnpx' || outerBase === 'bunx';
  const isPm = outerBase === 'pnpm' || outerBase === 'npm' || outerBase === 'yarn';
  if (!isDirectJs && outerBase !== 'bun' && !isPkgExec && !isPm) return false;
  let sawSubcmd = false, sawInnerRunner = false, sawFilter = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === undefined || a === '--' || a === '-') return false;
    const eqIdx = a.indexOf('=');
    const rawFlag = eqIdx === -1 ? a : a.slice(0, eqIdx);
    const lowFlag = rawFlag.toLowerCase();
    const normFlag = lowFlag.startsWith('--') ? `--${lowFlag.slice(2).replaceAll('_', '-')}` : lowFlag;
    if (NESTED_DISALLOWED_EXACT.has(rawFlag) || NESTED_DISALLOWED_EXACT.has(normFlag) || normFlag.startsWith('--inspect-')) return false;
    if (a.startsWith('-') && !a.startsWith('--') && a.length >= 2) {
      const shortTail = a.slice(1);
      if (NESTED_SHORT_UNSAFE_RE.test(shortTail) || shortTail.includes('d')) return false;
    }
    const isPnpmFilter = outerBase === 'pnpm' && (rawFlag === '--filter' || normFlag === '--filter' || rawFlag === '-F');
    const isSafeVal = ((isDirectJs || outerBase === 'bun' || eqIdx !== -1) && (NESTED_SAFE_VALUE_FLAGS.has(rawFlag) || NESTED_SAFE_VALUE_FLAGS.has(normFlag)))
      || ((outerBase === 'node' || eqIdx !== -1) && (NESTED_NODE_ONLY_VALUE_FLAGS.has(rawFlag) || NESTED_NODE_ONLY_VALUE_FLAGS.has(normFlag)));
    if (isSafeVal || isPnpmFilter || NESTED_RUNNER_VALUE_FLAGS.has(a) || NESTED_RUNNER_VALUE_FLAGS.has(normFlag)) {
      if (!isSafeVal && !isPnpmFilter) return false;
      if (isPnpmFilter) sawFilter = true;
      if (eqIdx === -1) i++;
      continue;
    }
    if (a.startsWith('-')) {
      if (eqIdx === -1 && (NESTED_SAFE_BOOL_FLAGS.has(rawFlag) || NESTED_SAFE_BOOL_FLAGS.has(normFlag))) continue;
      return false;
    }
    if (!sawSubcmd && ((outerBase === 'bun' && lowFlag === 'run') || (isPm && (lowFlag === 'exec' || lowFlag === 'dlx')))) { sawSubcmd = true; continue; }
    const base = path.basename(a).toLowerCase();
    if (!sawInnerRunner && (isPkgExec || (isPm && sawSubcmd)) && NESTED_JS_PRINT_RUNNERS.has(base)) { sawInnerRunner = true; continue; }
    return (base === 'agent-exec.ts' || base === 'agent-exec.js') && (!sawFilter || path.isAbsolute(a)) && isCanonicalAgentExecPath(a, cwd);
  }
  return false;
}
