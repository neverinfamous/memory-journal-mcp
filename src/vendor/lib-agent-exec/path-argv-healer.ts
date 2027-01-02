// @ts-nocheck
import path from 'node:path';
import type { ExecutionContext } from './interceptors/types.js';
import { findPatternExprIndex } from './command-utils.js';
import { resolveEvalExecutionTarget } from './eval-healer.js';
import {
  CANDIDATE_EXTENSIONS,
  CANDIDATE_EXTENSION_SET,
  JS_MODULE_EXTS,
  TS_MODULE_EXTS,
  altModuleExtensions,
  cachedDirentMap,
  createPathProbeCache,
  formatHealedPath,
  isDirectoryPath,
  isFilePath,
  logPathHeal,
  normalizeMntPathForHost,
  preserveQuotes,
  splitJoinedFileArg,
  statPathKind,
  WSL_DRIVE_MNT_RE,
  type PathProbeCache,
} from './path-healer.js';
import { hasUnsafeWin32PathSyntax, isPathContained, isRealPathContained } from './path-safety.js';
import { findNeighborFilePath } from './path-neighbor.js';
import { resolveBuildSrcSwap, resolvePathWithDirectorySynonyms } from './path-synonym.js';
import { healEvalCodePathHallucinations } from './path-eval-healer.js';
import { ANSI_RESET, ANSI_WARN } from './ansi.js';
import {
  CODE_MODULE_EXTENSIONS,
  FILE_TOOLS,
  GREP_TOOLS,
  MULTI_TARGET_FILE_TOOLS,
  SEARCH_OR_LIST,
  SEARCH_TOOLS,
  applyHeal,
  buildResolvedArgArray,
  buildResolvedArgCounts,
  findBarrelName,
  hasGrepRecurse,
  resolveArgForCompare,
  shiftSkipIndices,
  shouldSkipArg,
  skipBunPositionals,
  skipFlagValues,
  skipNodeTail,
  stripEdgeQuotes,
} from './path-argv-utils.js';

const BACKUP_TOKEN_RE = /(^|['"]|[\\/])backups(?=[\\/]|['"]|$)/i;
const DATA_BACKUP_TOKEN_RE = /(?:^|[\\/])data[\\/]backups(?=[\\/]|$)/i;
const BACKUP_REPLACE_RE = /(^|[\\/])backups(?=[\\/]|$)/i;
const MCP_CONFIG_SEP_RE = /\.gemini[\\/]mcp_config\.json/g;
const ARGV_CODE_EXT_RE = /\.(?:ts|js|tsx|jsx|mjs|cjs)$/i;
const ARGV_TRAIL_SEP_RE = /[\\/]$/;
const NON_HOST_WSL_MNT_RE = /^\/mnt\/[a-zA-Z](?:\/|$)/i;
const TOOL_EXT_RE = /\.(?:exe|cmd)$/i;
const TRAIL_SEPS_RE = /[\\/]+$/;
const NODE_BUILD_DIR_RE = /[\\/](?:dist|build|out)[\\/]/i;

function isDisallowedNodeHealTarget(base: string, candidatePath: string): boolean {
  if (base !== 'node') return false;
  const ext = path.extname(candidatePath).toLowerCase();
  return TS_MODULE_EXTS.has(ext) || ext === '.jsx';
}

type ResolvedState = { resolvedArgs: string[]; resolvedCounts: Map<string, number> };
type GetResolvedState = () => ResolvedState;

const SKIP_VALID_FILE_REWRITE_INTERPRETERS: ReadonlySet<string> = new Set(['node', 'js', 'javascript', 'tsx', 'ts-node']);

function healEvalPayload(ctx: ExecutionContext, cwd: string): void {
  if (ctx.payload.type !== 'eval' || typeof ctx.payload.code !== 'string') return;
  const { effectiveInterpreter } = resolveEvalExecutionTarget(ctx.payload);
  const skipValidFileRewrite = ctx.payload.target !== 'wsl2'
    && SKIP_VALID_FILE_REWRITE_INTERPRETERS.has(effectiveInterpreter.toLowerCase());
  const deferredLogs: string[] = [];
  ctx.payload.code = healEvalCodePathHallucinations(
    ctx.payload.code,
    cwd,
    ctx.payload.target,
    { skipValidFileRewrite, interpreter: effectiveInterpreter, deferredLogs },
  );
  for (const line of deferredLogs) console.error(line);
}

function healBackupPaths(args: string[], skip: ReadonlySet<number>, cwd: string, syncArgs: () => void, cache: PathProbeCache): void {
  for (let index = 0; index < args.length; index += 1) {
    if (skip.has(index)) continue;
    const arg = args[index];
    if (arg === undefined || arg.startsWith('-')) continue;
    if (!BACKUP_TOKEN_RE.test(arg)) continue;
    const raw = stripEdgeQuotes(arg);
    if (DATA_BACKUP_TOKEN_RE.test(raw) || hasUnsafeWin32PathSyntax(raw)) continue;
    const isWslPath = raw.charCodeAt(0) === 47 && WSL_DRIVE_MNT_RE.test(raw);
    const hostRaw = isWslPath ? normalizeMntPathForHost(raw) : raw;
    const resolved = path.isAbsolute(hostRaw) ? path.normalize(hostRaw) : path.resolve(cwd, hostRaw);
    if (hasUnsafeWin32PathSyntax(resolved) || statPathKind(resolved, cache) !== null) continue;
    const sep = raw.includes('\\') && !isWslPath ? '\\' : '/';
    const candidateRaw = raw.replace(BACKUP_REPLACE_RE, `$1data${sep}backups`);
    const candidateHost = isWslPath ? normalizeMntPathForHost(candidateRaw) : candidateRaw;
    const candidateResolved = path.isAbsolute(candidateHost) ? path.normalize(candidateHost) : path.resolve(cwd, candidateHost);
    if (!isPathContained(candidateResolved, cwd) || statPathKind(candidateResolved, cache) === null || !isRealPathContained(candidateResolved, cwd, cache.realpaths, cache)) continue;
    args[index] = preserveQuotes(arg, candidateRaw);
    syncArgs();
    console.error(`\n${ANSI_WARN}   💡 AGENT HINT: 'backups' directory was found at 'data/backups'.\n   🛠️ AUTONOMOUS HEALING: Auto-correcting path to data/backups.${ANSI_RESET}`);
  }
}

function healMcpConfigPaths(args: string[], skip: ReadonlySet<number>, cwd: string, syncArgs: () => void, cache: PathProbeCache): void {
  for (let index = 0; index < args.length; index += 1) {
    if (skip.has(index)) continue;
    const arg = args[index];
    if (arg === undefined || arg.startsWith('-') || (!arg.includes('.gemini\\mcp_config.json') && !arg.includes('.gemini/mcp_config.json')) || arg.includes('antigravity-ide')) continue;
    const raw = stripEdgeQuotes(arg);
    if (hasUnsafeWin32PathSyntax(raw)) continue;
    const hostRaw = normalizeMntPathForHost(raw);
    const resolved = path.isAbsolute(hostRaw) ? path.normalize(hostRaw) : path.resolve(cwd, hostRaw);
    if (hasUnsafeWin32PathSyntax(resolved) || statPathKind(resolved, cache) !== null) continue;
    const sep = arg.includes('\\') && !arg.includes('/') ? '\\' : '/';
    const candidateArg = arg.replace(MCP_CONFIG_SEP_RE, `.gemini${sep}antigravity-ide${sep}mcp_config.json`);
    const candidateRaw = stripEdgeQuotes(candidateArg);
    if (hasUnsafeWin32PathSyntax(candidateRaw)) continue;
    const candidateHost = normalizeMntPathForHost(candidateRaw);
    const candidateResolved = path.isAbsolute(candidateHost) ? path.normalize(candidateHost) : path.resolve(cwd, candidateHost);
    if (hasUnsafeWin32PathSyntax(candidateResolved) || !isPathContained(candidateResolved, path.dirname(resolved)) || statPathKind(candidateResolved, cache) === null || !isRealPathContained(candidateResolved, path.dirname(resolved), cache.realpaths, cache)) continue;
    args[index] = candidateArg;
    syncArgs();
    console.error(`\n${ANSI_WARN}   💡 AGENT HINT: 'mcp_config.json' is located in '.gemini/antigravity-ide/mcp_config.json', not directly under '.gemini'.\n   🛠️ AUTONOMOUS HEALING: Auto-correcting path to .gemini/antigravity-ide/mcp_config.json... (Frictionless Recovery)${ANSI_RESET}`);
  }
}

function healModularDirectory(args: string[], base: string, index: number, arg: string, rawPath: string, resolved: string, cwd: string, skip: ReadonlySet<number>, syncArgs: () => void, markDuplicate: (idx: number) => void, cache: PathProbeCache | undefined, getResolved: GetResolvedState, grepHasRecurse?: boolean): { handled: boolean; needsRecurse: boolean } {
  const extMatch = rawPath.match(ARGV_CODE_EXT_RE);
  if (extMatch === null) return { handled: false, needsRecurse: false };
  const withoutExt = rawPath.slice(0, -extMatch[0].length);
  if (withoutExt.length === 0 || ARGV_TRAIL_SEP_RE.test(withoutExt)) return { handled: false, needsRecurse: false };
  const resolvedWithoutExt = resolved.slice(0, -extMatch[0].length);
  if (!isPathContained(resolvedWithoutExt, cwd) || !isDirectoryPath(resolvedWithoutExt, cache) || !isRealPathContained(resolvedWithoutExt, cwd, cache?.realpaths, cache)) return { handled: false, needsRecurse: false };
  if (SEARCH_TOOLS.has(base)) {
    return { handled: true, needsRecurse: healSearchDirectory(args, base, index, arg, withoutExt, cwd, skip, syncArgs, markDuplicate, getResolved, grepHasRecurse) };
  }
  const foundBarrel = findBarrelName(resolvedWithoutExt, cache, base === 'node' ? (name) => isDisallowedNodeHealTarget(base, name) : undefined);
  if (foundBarrel === null || !isRealPathContained(path.join(resolvedWithoutExt, foundBarrel), cwd, cache?.realpaths, cache)) return { handled: false, needsRecurse: false };
  const sep = withoutExt.includes('\\') ? '\\' : '/';
  const healedBarrel = preserveQuotes(arg, `${withoutExt}${sep}${foundBarrel}`);
  const { resolvedArgs, resolvedCounts } = getResolved();
  if (applyHeal(args, index, healedBarrel, cwd, skip, resolvedArgs, resolvedCounts) === 'healed') {
    syncArgs();
    logPathHeal(`File '${arg}' not found on disk, but directory '${withoutExt}' exists with entrypoint '${foundBarrel}'.`, `Auto-correcting path to '${healedBarrel}'... (Frictionless Recovery)`);
  }
  return { handled: true, needsRecurse: false };
}

function healSearchDirectory(args: string[], base: string, index: number, arg: string, withoutExt: string, cwd: string, skip: ReadonlySet<number>, syncArgs: () => void, markDuplicate: (idx: number) => void, getResolved: GetResolvedState, grepHasRecurse?: boolean): boolean {
  const healedDir = preserveQuotes(arg, withoutExt);
  const { resolvedArgs, resolvedCounts } = getResolved();
  const outcome = applyHeal(args, index, healedDir, cwd, skip, resolvedArgs, resolvedCounts);
  if (outcome === 'healed') {
    syncArgs();
    logPathHeal(`File '${arg}' not found, but modular directory '${withoutExt}' exists.`, `Auto-correcting path to '${healedDir}'... (Frictionless Recovery)`);
    return GREP_TOOLS.has(base) && grepHasRecurse !== true;
  }
  if (outcome === 'duplicate') {
    markDuplicate(index);
  }
  return false;
}

function healAddedExtension(args: string[], base: string, index: number, arg: string, resolved: string, hadTrailingSlash: boolean, cwd: string, isWslPath: boolean, isSearchOrListTool: boolean, skip: ReadonlySet<number>, syncArgs: () => void, markDuplicate: (idx: number) => void, cache: PathProbeCache | undefined, getResolved: GetResolvedState): 'healed' | 'blocked' | 'none' {
  const cleanResolved = resolved.replace(TRAIL_SEPS_RE, '');
  if (!isPathContained(cleanResolved, cwd)) return 'none';
  const existingExt = path.extname(cleanResolved).toLowerCase();
  if (existingExt.length > 0 && (CANDIDATE_EXTENSION_SET.has(existingExt) || JS_MODULE_EXTS.has(existingExt) || TS_MODULE_EXTS.has(existingExt))) {
    return 'none';
  }
  const parentDir = path.dirname(cleanResolved);
  if (cache !== undefined && cachedDirentMap(parentDir, cache) === null) return 'none';
  const isNodeTool = base === 'node';
  for (const ext of CANDIDATE_EXTENSIONS) {
    if (hadTrailingSlash && !CODE_MODULE_EXTENSIONS.has(ext)) continue;
    if (isNodeTool && (TS_MODULE_EXTS.has(ext) || ext === '.jsx')) continue;
    const candidate = cleanResolved + ext;
    if (!isFilePath(candidate, cache) || !isRealPathContained(candidate, cwd, cache?.realpaths, cache)) continue;
    const healedArg = formatHealedPath(arg, candidate, cwd, isWslPath);
    const { resolvedArgs, resolvedCounts } = getResolved();
    const outcome = applyHeal(args, index, healedArg, cwd, skip, resolvedArgs, resolvedCounts);
    if (outcome !== 'healed') {
      if (outcome === 'duplicate' && isSearchOrListTool) {
        markDuplicate(index);
      }
      return 'blocked';
    }
    syncArgs();
    logPathHeal(`Path '${arg}' not found on disk, but '${healedArg}' exists.`, `Auto-correcting path to '${healedArg}'... (Frictionless Recovery)`);
    return 'healed';
  }
  return 'none';
}

function healSwappedExtension(args: string[], base: string, index: number, arg: string, resolved: string, hadTrailingSlash: boolean, cwd: string, isWslPath: boolean, isSearchOrListTool: boolean, skip: ReadonlySet<number>, syncArgs: () => void, markDuplicate: (idx: number) => void, cache: PathProbeCache | undefined, getResolved: GetResolvedState): 'healed' | 'blocked' | 'none' {
  if (hadTrailingSlash || !isPathContained(resolved, cwd)) return 'none';
  const baseExt = path.extname(resolved).toLowerCase();
  const alts = altModuleExtensions(baseExt);
  if (alts === null) return 'none';
  const stem = resolved.slice(0, -baseExt.length);
  const isNodeTool = base === 'node';
  for (let i = 0; i < alts.length; i++) {
    const altExt = alts[i];
    if (altExt === undefined) continue;
    if (isNodeTool && (TS_MODULE_EXTS.has(altExt) || altExt === '.jsx')) continue;
    const candidate = stem + altExt;
    if (!isFilePath(candidate, cache) || !isRealPathContained(candidate, cwd, cache?.realpaths, cache)) continue;
    const healedArg = formatHealedPath(arg, candidate, cwd, isWslPath);
    const { resolvedArgs, resolvedCounts } = getResolved();
    const outcome = applyHeal(args, index, healedArg, cwd, skip, resolvedArgs, resolvedCounts);
    if (outcome !== 'healed') {
      if (outcome === 'duplicate' && isSearchOrListTool) markDuplicate(index);
      return 'blocked';
    }
    syncArgs();
    logPathHeal(`File '${arg}' not found on disk, but '${healedArg}' exists.`, `Auto-correcting path to '${healedArg}'... (Frictionless Recovery)`);
    return 'healed';
  }
  return 'none';
}

function healNeighborArg(args: string[], base: string, index: number, arg: string, rawPath: string, resolved: string, hadTrailingSlash: boolean, cwd: string, isWslPath: boolean, skip: ReadonlySet<number>, syncArgs: () => void, markDuplicate: (idx: number) => void, cache: PathProbeCache | undefined, getResolved: GetResolvedState, grepHasRecurse?: boolean): boolean {
  const isSearchOrListTool = SEARCH_OR_LIST.has(base);
  if (!isSearchOrListTool && !rawPath.includes('/') && !rawPath.includes('\\')) return false;
  // [INVARIANT]: Never swap compiled dist/build/out JS entrypoints to src/lib or heal node scripts into TypeScript/JSX files.
  const isNodeTool = base === 'node';
  const isNodeBuildTarget = isNodeTool && NODE_BUILD_DIR_RE.test(resolved);
  const candidatePath = (isNodeTool ? null : resolvePathWithDirectorySynonyms(resolved, isSearchOrListTool, cache, 0, cwd))
    ?? (isNodeTool ? null : resolveBuildSrcSwap(resolved, isSearchOrListTool, cache, cwd))
    ?? ((hadTrailingSlash && !isSearchOrListTool) || isNodeBuildTarget ? null : findNeighborFilePath(resolved, isSearchOrListTool, cache, cwd));
  if (candidatePath === null || isDisallowedNodeHealTarget(base, candidatePath)) return false;
  const isDir = isDirectoryPath(candidatePath, cache);
  if (hadTrailingSlash && !isDir) return false;
  const healedArg = formatHealedPath(arg, candidatePath, cwd, isWslPath);
  const { resolvedArgs, resolvedCounts } = getResolved();
  const outcome = applyHeal(args, index, healedArg, cwd, skip, resolvedArgs, resolvedCounts);
  if (outcome !== 'healed') {
    if (outcome === 'duplicate' && isSearchOrListTool) {
      markDuplicate(index);
    }
    return false;
  }
  syncArgs();
  const kind = isDir ? 'Directory' : 'File';
  logPathHeal(`${kind} '${arg}' not found on disk, but found at '${healedArg}'.`, `Auto-correcting path to '${healedArg}'... (Frictionless Recovery)`);
  return isDir && GREP_TOOLS.has(base) && grepHasRecurse !== true;
}

function commitMultiTargetSplit(
  args: string[],
  resolvedArgs: string[],
  resolvedCounts: Map<string, number>,
  skip: Set<number>,
  index: number,
  arg: string,
  splitParts: string[],
  cwd: string,
  syncArgs: () => void,
): void {
  const oldResolved = resolvedArgs[index];
  if (oldResolved !== undefined && oldResolved.length > 0) {
    resolvedCounts.set(oldResolved, Math.max(0, (resolvedCounts.get(oldResolved) ?? 0) - 1));
  }
  const newResolved = splitParts.map((part) => (part.startsWith('-') ? '' : resolveArgForCompare(part, cwd)));
  for (const nr of newResolved) {
    if (nr.length > 0) resolvedCounts.set(nr, (resolvedCounts.get(nr) ?? 0) + 1);
  }
  args.splice(index, 1, ...splitParts);
  resolvedArgs.splice(index, 1, ...newResolved);
  shiftSkipIndices(skip, index, splitParts.length - 1);
  syncArgs();
  logPathHeal(
    `Single argument '${arg.slice(0, 80)}${arg.length > 80 ? '...' : ''}' contains ${splitParts.length} space-separated paths.`,
    `Splitting into ${splitParts.length} individual path arguments... (Frictionless Recovery)`,
  );
}

function trySplitJoinedMultiTarget(
  args: string[],
  base: string,
  index: number,
  arg: string,
  cwd: string,
  skip: Set<number>,
  syncArgs: () => void,
  probeCache: PathProbeCache,
  ensureResolved: GetResolvedState,
): boolean {
  if (!MULTI_TARGET_FILE_TOOLS.has(base)) return false;
  const splitParts = splitJoinedFileArg(arg, cwd, probeCache);
  if (splitParts === null) return false;
  const { resolvedArgs: rArgs, resolvedCounts: rCounts } = ensureResolved();
  commitMultiTargetSplit(args, rArgs, rCounts, skip, index, arg, splitParts, cwd, syncArgs);
  return true;
}

function healFileToolArgs(args: string[], base: string, cwd: string, skip: Set<number>, syncArgs: () => void, probeCache: PathProbeCache): void {
  let recurseDirArg: string | null = null;
  let pendingGrepRecurse = false;
  const isGrepTool = GREP_TOOLS.has(base);
  const grepHasRecurse = isGrepTool && hasGrepRecurse(args);
  const isSearchOrListTool = SEARCH_OR_LIST.has(base);
  let duplicateIndices: Set<number> | undefined;
  const markDuplicate = (idx: number): void => { (duplicateIndices ??= new Set()).add(idx); };
  let resolvedArgs: string[] | undefined;
  let resolvedCounts: Map<string, number> | undefined;
  const ensureResolved: GetResolvedState = () => {
    if (resolvedArgs === undefined || resolvedCounts === undefined) {
      resolvedArgs = buildResolvedArgArray(args, cwd, skip);
      resolvedCounts = buildResolvedArgCounts(resolvedArgs, skip);
    }
    return { resolvedArgs, resolvedCounts };
  };
  for (let index = 0; index < args.length; index += 1) {
    if (skip.has(index)) continue;
    const arg = args[index];
    if (arg === undefined) continue;
    if (shouldSkipArg(arg)) {
      // [INVARIANT]: Split space-joined multi-target strings that include a glob token alongside >= 2 existing files so downstream search/glob healers handle each target individually.
      if (
        (arg.includes('*') || arg.includes('?')) &&
        arg.includes(' ') &&
        !arg.startsWith('-') &&
        !arg.includes('://') &&
        trySplitJoinedMultiTarget(args, base, index, arg, cwd, skip, syncArgs, probeCache, ensureResolved)
      ) {
        index -= 1;
      }
      continue;
    }
    const rawPath = stripEdgeQuotes(arg);
    if (hasUnsafeWin32PathSyntax(rawPath)) {
      if (rawPath.includes(' ') && trySplitJoinedMultiTarget(args, base, index, arg, cwd, skip, syncArgs, probeCache, ensureResolved)) index -= 1;
      continue;
    }
    const lastCh = rawPath.charCodeAt(rawPath.length - 1);
    const hadTrailingSlash = lastCh === 47 || lastCh === 92;
    const isWslPath = rawPath.charCodeAt(0) === 47 && WSL_DRIVE_MNT_RE.test(rawPath);
    const wslNormalized = isWslPath ? normalizeMntPathForHost(rawPath) : rawPath;
    const resolved = path.isAbsolute(wslNormalized) ? path.normalize(wslNormalized) : path.resolve(cwd, wslNormalized);
    if (resolved !== rawPath && hasUnsafeWin32PathSyntax(resolved)) continue;
    const existingKind = statPathKind(resolved, probeCache, true);
    if (existingKind !== null) {
      if (existingKind === 'dir' && isGrepTool && !grepHasRecurse) { pendingGrepRecurse = true; recurseDirArg ??= arg; }
      continue;
    }
    if (trySplitJoinedMultiTarget(args, base, index, arg, cwd, skip, syncArgs, probeCache, ensureResolved)) { index -= 1; continue; }
    if (isPathContained(resolved, cwd)) cachedDirentMap(path.dirname(resolved), probeCache);
    const modularResult = healModularDirectory(args, base, index, arg, rawPath, resolved, cwd, skip, syncArgs, markDuplicate, probeCache, ensureResolved, grepHasRecurse);
    if (modularResult.handled) { if (modularResult.needsRecurse) pendingGrepRecurse = true; continue; }
    if (healAddedExtension(args, base, index, arg, resolved, hadTrailingSlash, cwd, isWslPath, isSearchOrListTool, skip, syncArgs, markDuplicate, probeCache, ensureResolved) !== 'none') continue;
    if (healSwappedExtension(args, base, index, arg, resolved, hadTrailingSlash, cwd, isWslPath, isSearchOrListTool, skip, syncArgs, markDuplicate, probeCache, ensureResolved) !== 'none') continue;
    if (healNeighborArg(args, base, index, arg, rawPath, resolved, hadTrailingSlash, cwd, isWslPath, skip, syncArgs, markDuplicate, probeCache, ensureResolved, grepHasRecurse)) {
      pendingGrepRecurse = true;
    }
  }
  if (isSearchOrListTool && duplicateIndices !== undefined && duplicateIndices.size > 0) {
    const sorted = [...duplicateIndices].sort((a, b) => b - a);
    const removedArgs: string[] = [];
    for (const rmIdx of sorted) {
      if (args.length <= 1) break;
      const [removed] = args.splice(rmIdx, 1);
      if (removed !== undefined) removedArgs.push(removed);
    }
    if (removedArgs.length > 0) {
      syncArgs();
      logPathHeal(`Search target(s) '${removedArgs.join(', ')}' do not exist on disk and resolve to sibling path(s) already present in arguments.`, `Removed redundant broken search path(s) so search proceeds against existing target(s)... (Frictionless Recovery)`);
    }
  }
  if (pendingGrepRecurse && !hasGrepRecurse(args)) {
    args.unshift('-r');
    syncArgs();
    if (recurseDirArg !== null) logPathHeal(`'grep' called on directory '${recurseDirArg}' without recursive flag.`, `Auto-injecting '-r' to search directory recursively... (Frictionless Recovery)`);
    else console.error(`${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: Auto-injecting '-r' to search directory recursively... (Frictionless Recovery)${ANSI_RESET}`);
  }
}

const SED_IN_PLACE_SHORT_RE = /^-[a-zA-Z]*i/;

function isWriteCapableInvocation(base: string, args: readonly string[]): boolean {
  for (const a of args) {
    if (a === '--') break;
    if (base === 'sed') {
      if (a === '--in-place' || a.startsWith('--in-place=') || (!a.startsWith('--') && SED_IN_PLACE_SHORT_RE.test(a))) return true;
    } else if (base === 'prettier') {
      if (a === '--write' || a === '-w') return true;
    } else if (base === 'eslint') {
      if (a === '--fix' || a === '--fix-dry-run' || a === '--fix-type' || a.startsWith('--fix-type=')) return true;
    } else if (base === 'awk' && (a === '-i' || a.startsWith('-i') || a === '--include' || a.startsWith('--include='))) {
      return true;
    }
  }
  return false;
}

export function healPathHallucinations(ctx: ExecutionContext): void {
  const rawPayloadCwd = ctx.payload.cwd !== undefined && ctx.payload.cwd.length > 0
    ? stripEdgeQuotes(ctx.payload.cwd.trim())
    : undefined;
  const payloadCwd = rawPayloadCwd !== undefined && rawPayloadCwd.length > 0 ? rawPayloadCwd : undefined;
  const isNonHostWslCwd = process.platform === 'win32'
    && payloadCwd !== undefined
    && ((payloadCwd.startsWith('/') && !NON_HOST_WSL_MNT_RE.test(payloadCwd)) || payloadCwd.startsWith('~'));
  const nonPosixPayloadCwd = payloadCwd !== undefined && !isNonHostWslCwd ? payloadCwd : undefined;
  const hostCtxCwd = ctx.cwd !== undefined && ctx.cwd.length > 0 &&
    !(process.platform === 'win32' && ((ctx.cwd.startsWith('/') && !NON_HOST_WSL_MNT_RE.test(ctx.cwd)) || ctx.cwd.startsWith('~')))
    ? ctx.cwd
    : undefined;
  const rawCwd = nonPosixPayloadCwd ?? hostCtxCwd ?? process.cwd();
  // [INVARIANT]: cli-loader substitutes Windows process.cwd() when payload.cwd targets a WSL internal/tilde path,
  // so host-relative Win32 path probing must always be skipped whenever payload.cwd (or fallback ctx.cwd) is a non-host WSL path.
  const skipHostRelative = isNonHostWslCwd || (payloadCwd === undefined && ctx.cwd !== undefined && ctx.cwd.length > 0 && hostCtxCwd === undefined);
  const normRawCwd = normalizeMntPathForHost(rawCwd);
  const normBaseCwd = hostCtxCwd !== undefined ? normalizeMntPathForHost(hostCtxCwd) : hostCtxCwd;
  const cwd = nonPosixPayloadCwd !== undefined && normBaseCwd !== undefined
    ? path.resolve(normBaseCwd, normRawCwd)
    : path.resolve(normRawCwd);
  if (!skipHostRelative) healEvalPayload(ctx, cwd);
  else if (ctx.payload.type === 'eval' && typeof ctx.payload.code === 'string') resolveEvalExecutionTarget(ctx.payload);
  if (skipHostRelative) return;
  const { args } = ctx;
  const syncArgs = (): void => { if (ctx.payload.type === 'command') ctx.payload.args = args; };
  const rawBase = ctx.cmdBasename.toLowerCase();
  const base = rawBase.replace(TOOL_EXT_RE, '');
  if (!FILE_TOOLS.has(rawBase) && !FILE_TOOLS.has(base)) return;
  const skip = new Set<number>();
  const patternIdx = findPatternExprIndex(ctx.cmdBasename, args);
  if (patternIdx !== -1) skip.add(patternIdx);
  // [INVARIANT]: Values of value-taking flags (globs, types, patterns, context counts) are never paths to heal.
  skipFlagValues(base, args, skip);
  if (base === 'bun' && skipBunPositionals(args, skip)) return;
  if (base === 'node') skipNodeTail(args, skip);
  // [INVARIANT]: Fuzzy neighbor/synonym/extension/backup/MCP-config healing must never retarget a write-capable invocation (`sed -i`, `prettier --write`, `eslint --fix`, `awk -i inplace`) to a file the caller never named.
  if (isWriteCapableInvocation(base, args)) return;
  const probeCache = createPathProbeCache();
  healBackupPaths(args, skip, cwd, syncArgs, probeCache);
  healMcpConfigPaths(args, skip, cwd, syncArgs, probeCache);
  // [INVARIANT]: Never heal an arg into a duplicate of another existing arg (e.g. two copies of the same file).
  healFileToolArgs(args, base, cwd, skip, syncArgs, probeCache);
}
