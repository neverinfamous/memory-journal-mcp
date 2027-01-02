// @ts-nocheck
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { normalizeToolBasename } from './argv/tool-specs.js';
import { convertToWslPath } from './command-utils.js';
import { emitInterceptBanner } from './utils.js';
import { ANSI_RESET, ANSI_WARN, sanitizeBannerToken } from './ansi.js';
import { BARREL_CANDIDATES, CANDIDATE_EXTENSIONS, WSL_DRIVE_MNT_RE, cachedDirentMap, createPathProbeCache, isFilePath, logPathHeal, normalizeMntPathForHost, statPathKind, type PathProbeCache } from './path-healer.js';
import { isPathContained, isRealPathContained } from './path-safety.js';
import { findNeighborFilePath } from './path-neighbor.js';
import { resolveBuildSrcSwap } from './path-synonym.js';
import { buildNonCodeSpans, isIndexInSpans } from './quote-spans.js';

export interface HealModuleImportOptions {
  skipValidFileRewrite?: boolean;
  interpreter?: string;
  deferredLogs?: string[];
  probeCache?: PathProbeCache;
}

type NonCodeSpans = ReturnType<typeof buildNonCodeSpans>;
const JS_TS_INTERPRETERS = new Set(['node', 'nodejs', 'js', 'javascript', 'bun', 'tsx', 'ts-node', 'ts', 'typescript']);

interface ModuleHealState {
  routineRelocated: number;
  healedRequires: string[];
  healedImports: string[];
}

type HealTarget = 'windows' | 'wsl2';

function firstNonDirectoryBarrel(dirPath: string, cache?: PathProbeCache): string | null {
  if (cache !== undefined) cachedDirentMap(dirPath, cache);
  for (const barrel of BARREL_CANDIDATES) {
    const barrelPath = path.join(dirPath, barrel);
    if (isFilePath(barrelPath, cache)) return barrelPath;
  }
  return null;
}

function firstExtensionFile(targetPath: string, cache?: PathProbeCache): string | null {
  if (cache !== undefined) cachedDirentMap(path.dirname(targetPath), cache);
  for (const ext of CANDIDATE_EXTENSIONS) {
    const candidate = targetPath + ext;
    if (isFilePath(candidate, cache)) return candidate;
  }
  return null;
}

const JS_EXT_REPLACE_RE = /\.([mc]?)js$/i;

function resolveMissingModule(targetPath: string, cache?: PathProbeCache, cwd?: string): string | null {
  const isAllowed = (p: string): boolean => cwd === undefined || isRealPathContained(p, cwd, cache?.realpaths, cache);
  if (cwd !== undefined && !isPathContained(targetPath, cwd)) return null;
  const asTs = targetPath.replace(JS_EXT_REPLACE_RE, '.$1ts');
  if (asTs !== targetPath) {
    if (isFilePath(asTs, cache)) return isAllowed(asTs) ? asTs : null;
    if (cache !== undefined) cachedDirentMap(path.dirname(targetPath), cache);
    const asTsx = targetPath.replace(JS_EXT_REPLACE_RE, '.$1tsx');
    if (isFilePath(asTsx, cache)) return isAllowed(asTsx) ? asTsx : null;
  } else if (cache !== undefined) {
    cachedDirentMap(path.dirname(targetPath), cache);
  }
  const withExt = asTs === targetPath ? firstExtensionFile(targetPath, cache) : null;
  if (withExt !== null) return isAllowed(withExt) ? withExt : null;
  // [INVARIANT]: Both resolveBuildSrcSwap and findNeighborFilePath enforce realpath containment when cwd is defined.
  return resolveBuildSrcSwap(targetPath, false, cache, cwd) ?? findNeighborFilePath(targetPath, false, cache, cwd);
}

function encodePosixFileUrl(wslPath: string): string {
  return `file://${encodeURI(wslPath).replace(/#/g, '%23').replace(/\?/g, '%3F').replace(/'/g, '%27').replace(/"/g, '%22')}`;
}

function escapeFileUrlQuotes(urlHref: string): string {
  return urlHref.replace(/'/g, '%27').replace(/"/g, '%22');
}

function finalizeModuleResult(targetPath: string, isWsl: boolean, isEsm: boolean, wasExactFile: boolean): { healed: string; wasExactFile: boolean } {
  if (isWsl) {
    const wslPath = convertToWslPath(targetPath);
    return { healed: isEsm ? encodePosixFileUrl(wslPath) : wslPath, wasExactFile };
  }
  if (isEsm) return { healed: escapeFileUrlQuotes(pathToFileURL(targetPath).href), wasExactFile };
  return { healed: targetPath.replace(/\\/g, '/'), wasExactFile };
}

const FILE_MNT_URL_RE = /^file:\/\/\/mnt\/[a-zA-Z](?:\/.*)?$/i;
const FILE_URL_PREFIX_RE = /^file:\/\//i;

function normalizeModuleInput(rawPath: string): { normalizedInput: string; forcedWsl: boolean } {
  const trimmed = rawPath.trim();
  if (FILE_MNT_URL_RE.test(trimmed)) {
    const rawPosix = trimmed.slice('file://'.length);
    try {
      return { normalizedInput: decodeURIComponent(new URL(trimmed).pathname), forcedWsl: true };
    } catch {
      // Malformed percent-encoding or URL syntax falls back to raw POSIX slice.
      return { normalizedInput: rawPosix, forcedWsl: true };
    }
  }
  if (FILE_URL_PREFIX_RE.test(trimmed)) {
    try {
      return { normalizedInput: fileURLToPath(trimmed), forcedWsl: false };
    } catch {
      // Malformed file:// URL falls back to raw path input.
      return { normalizedInput: rawPath, forcedWsl: false };
    }
  }
  return { normalizedInput: rawPath, forcedWsl: false };
}

function healModulePathDetailed(
  rawPath: string,
  cwd: string,
  isEsm = false,
  target?: HealTarget,
  probeCache: PathProbeCache = createPathProbeCache(),
): { healed: string; wasExactFile: boolean } {
  const { normalizedInput, forcedWsl } = normalizeModuleInput(rawPath);
  const isWsl = target === 'wsl2' || forcedWsl || WSL_DRIVE_MNT_RE.test(normalizedInput);
  const wslNormalized = normalizeMntPathForHost(normalizedInput);
  const windowsCwd = normalizeMntPathForHost(cwd);
  const resolvedPath = path.isAbsolute(wslNormalized) ? path.normalize(wslNormalized) : path.resolve(windowsCwd, wslNormalized);
  let targetPath = resolvedPath;
  let wasExactFile = false;
  const kind = statPathKind(targetPath, probeCache);
  if (kind === null) {
    const resolvedMissing = resolveMissingModule(targetPath, probeCache, windowsCwd);
    if (resolvedMissing === null) return forcedWsl ? finalizeModuleResult(targetPath, isWsl, isEsm, false) : { healed: rawPath, wasExactFile: false };
    targetPath = resolvedMissing;
  } else if (kind === 'dir') {
    if (!isPathContained(targetPath, windowsCwd)) return { healed: rawPath, wasExactFile: false };
    const barrel = firstNonDirectoryBarrel(targetPath, probeCache);
    if (barrel !== null && isRealPathContained(barrel, windowsCwd, probeCache.realpaths, probeCache)) targetPath = barrel;
    else return { healed: rawPath, wasExactFile: false };
  } else {
    wasExactFile = true;
  }
  return finalizeModuleResult(targetPath, isWsl, isEsm, wasExactFile);
}

export function healModulePath(rawPath: string, cwd: string, isEsm = false, target?: HealTarget): string {
  return healModulePathDetailed(rawPath, cwd, isEsm, target).healed;
}

function rememberModuleHeal(state: ModuleHealState, kind: 'require' | 'import', relPath: string, healed: string, wasExactFile: boolean): void {
  if (wasExactFile) {
    state.routineRelocated += 1;
    return;
  }
  const note = `'${relPath}' -> '${healed}'`;
  if (kind === 'require') state.healedRequires.push(note);
  else state.healedImports.push(note);
}

function rewrittenModule(relPath: string, healed: string, wasExactFile: boolean, skipValid: boolean, state: ModuleHealState, kind: 'require' | 'import'): string | null {
  if (skipValid && wasExactFile) return null;
  if (healed === relPath) return null;
  rememberModuleHeal(state, kind, relPath, healed, wasExactFile);
  return healed;
}

interface ModuleDetailCache {
  details: Map<string, { healed: string; wasExactFile: boolean }>;
  probeCache: PathProbeCache;
}

function cachedModuleDetail(
  cache: ModuleDetailCache,
  relPath: string,
  cwd: string,
  isEsm: boolean,
  target: HealTarget | undefined,
): { healed: string; wasExactFile: boolean } {
  const key = `${isEsm ? 'esm' : 'cjs'}\0${relPath}`;
  const cached = cache.details.get(key);
  if (cached !== undefined) return cached;
  const resolved = healModulePathDetailed(relPath, cwd, isEsm, target, cache.probeCache);
  cache.details.set(key, resolved);
  return resolved;
}

const REQUIRE_CALL_RE = /\brequire\s*\(\s*(['"])(\.[^'"]+)\1\s*\)/g;
const DYNAMIC_IMPORT_RE = /\bimport\s*\(\s*(['"])(\.[^'"]+)\1((?:\s*,[^)]{0,512})?)\)/g;

function healRequireCalls(code: string, cwd: string, target: HealTarget | undefined, skipValid: boolean, state: ModuleHealState, getSpans: () => NonCodeSpans, cache: ModuleDetailCache): string {
  if (!code.includes(')')) return code;
  REQUIRE_CALL_RE.lastIndex = 0;
  return code.replace(REQUIRE_CALL_RE, (fullMatch: string, _quote: string, relPath: string, offset: number) => {
    if (isIndexInSpans(getSpans(), offset)) return fullMatch;
    const detailed = cachedModuleDetail(cache, relPath, cwd, false, target);
    const healed = rewrittenModule(relPath, detailed.healed, detailed.wasExactFile, skipValid, state, 'require');
    if (healed === null) return fullMatch;
    return `require(${JSON.stringify(healed)})`;
  });
}

function healDynamicImports(code: string, cwd: string, target: HealTarget | undefined, skipValid: boolean, state: ModuleHealState, getSpans: () => NonCodeSpans, cache: ModuleDetailCache): string {
  if (!code.includes(')')) return code;
  DYNAMIC_IMPORT_RE.lastIndex = 0;
  return code.replace(DYNAMIC_IMPORT_RE, (fullMatch: string, quote: string, relPath: string, extraArgs: string | undefined, offset: number) => {
    if (isIndexInSpans(getSpans(), offset)) return fullMatch;
    const detailed = cachedModuleDetail(cache, relPath, cwd, true, target);
    const healed = rewrittenModule(relPath, detailed.healed, detailed.wasExactFile, skipValid, state, 'import');
    if (healed === null) return fullMatch;
    return `import(${quote}${healed}${quote}${extraArgs ?? ''})`;
  });
}

const STATIC_IMPORT_REGEX = /\b(import|export)\s+((?:[\w{},*$][\w\s{},*$]{0,512}from\s+)?)(['"])(\.[^'"]+)\3/g;

function healStaticImports(code: string, cwd: string, target: HealTarget | undefined, skipValid: boolean, state: ModuleHealState, getSpans: () => NonCodeSpans, cache: ModuleDetailCache): string {
  STATIC_IMPORT_REGEX.lastIndex = 0;
  return code.replace(STATIC_IMPORT_REGEX, (fullMatch: string, keyword: string, fromPart: string, quote: string, relPath: string, offset: number) => {
    if (isIndexInSpans(getSpans(), offset)) return fullMatch;
    const detailed = cachedModuleDetail(cache, relPath, cwd, true, target);
    const healed = rewrittenModule(relPath, detailed.healed, detailed.wasExactFile, skipValid, state, 'import');
    if (healed === null) return fullMatch;
    return `${keyword} ${fromPart}${quote}${healed}${quote}`;
  });
}

function emitModuleHealBanners(state: ModuleHealState, deferredLogs?: string[]): void {
  if (state.routineRelocated > 0) {
    emitInterceptBanner(`\n   💡 AGENT INTERCEPT: Rewrote ${String(state.routineRelocated)} valid relative module path(s) for temporary inline script execution.`);
  }
  if (state.healedRequires.length > 0) {
    const hint = `Relative require (${state.healedRequires.join(', ')}) resolved against cwd.`;
    const action = 'Auto-correcting relative require path to absolute... (Frictionless Recovery)';
    if (deferredLogs !== undefined) deferredLogs.push(`\n${ANSI_WARN}   💡 AGENT HINT: ${sanitizeBannerToken(hint)}\n   🛠️ AUTONOMOUS HEALING: ${sanitizeBannerToken(action)}${ANSI_RESET}`);
    else logPathHeal(hint, action);
  }
  if (state.healedImports.length > 0) {
    const hint = `Relative import/export (${state.healedImports.join(', ')}) resolved against cwd.`;
    const action = 'Auto-correcting relative import path to file URL... (Frictionless Recovery)';
    if (deferredLogs !== undefined) deferredLogs.push(`\n${ANSI_WARN}   💡 AGENT HINT: ${sanitizeBannerToken(hint)}\n   🛠️ AUTONOMOUS HEALING: ${sanitizeBannerToken(action)}${ANSI_RESET}`);
    else logPathHeal(hint, action);
  }
}

export function healModuleImports(code: string, cwd: string, target?: HealTarget, options?: HealModuleImportOptions): string {
  if (options?.interpreter !== undefined) {
    const baseInterp = normalizeToolBasename(options.interpreter.trim());
    if (!JS_TS_INTERPRETERS.has(baseInterp)) return code;
  }
  if (!code.includes("'.") && !code.includes('".')) return code;
  const hasRequire = code.includes('require');
  const hasImport = code.includes('import');
  const hasExport = code.includes('export');
  if (!hasRequire && !hasImport && !hasExport) return code;
  let currentCode = code;
  let spans: NonCodeSpans | null = null;
  const getSpans = (): NonCodeSpans => (spans ??= buildNonCodeSpans(currentCode));
  const state: ModuleHealState = { routineRelocated: 0, healedRequires: [], healedImports: [] };
  const detailCache: ModuleDetailCache = { details: new Map(), probeCache: options?.probeCache ?? createPathProbeCache() };
  const skipValid = options?.skipValidFileRewrite === true;
  if (hasRequire) {
    const next = healRequireCalls(currentCode, cwd, target, skipValid, state, getSpans, detailCache);
    if (next !== currentCode) { currentCode = next; spans = null; }
  }
  if (!hasImport && !hasExport) {
    emitModuleHealBanners(state, options?.deferredLogs);
    return currentCode;
  }
  if (hasImport) {
    const next = healDynamicImports(currentCode, cwd, target, skipValid, state, getSpans, detailCache);
    if (next !== currentCode) { currentCode = next; spans = null; }
  }
  currentCode = healStaticImports(currentCode, cwd, target, skipValid, state, getSpans, detailCache);
  emitModuleHealBanners(state, options?.deferredLogs);
  return currentCode;
}
