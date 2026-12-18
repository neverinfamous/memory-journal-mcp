// @ts-nocheck
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_ENV_ENTRIES, DEFAULT_ENV_VARS, hasUnsafeNodeOptions, IMMUTABLE_ENV_OVERRIDES, isBlockedPayloadEnvKey } from './environment.js';
import type { ExecPayload } from './schema.js';
import { convertToWindowsPath, convertToWslPath } from './path-convert.js';
import { hasUnsafeWin32PathSyntax, readSmallNoFollowFile } from './path-safety.js';
import { stripEdgeDoubleQuotes } from './utils.js';

let cachedDefaultWslEnvPairMap: ReadonlyMap<string, { val: string; pair: string }> | undefined;
function getDefaultWslEnvPairMap(): ReadonlyMap<string, { val: string; pair: string }> {
  return (cachedDefaultWslEnvPairMap ??= new Map(
    DEFAULT_ENV_ENTRIES.map(([k, v]) => {
      const wslVal = v.includes(':') || v.includes('\\') ? convertToWslPath(v) : v;
      return [k, { val: v, pair: `${k}=${wslVal}` }] as const;
    }),
  ));
}

let cachedWslUserRaw: string | undefined;
let cachedWslAppData: string | undefined;
let cachedDefaultWslPathVal: string | undefined;

function getDefaultWslPathEnv(): string {
  const wslUserRaw = process.env['WSL_USER'];
  const appData = process.env['APPDATA'] ?? '';
  if (cachedDefaultWslPathVal !== undefined && cachedWslUserRaw === wslUserRaw && cachedWslAppData === appData) {
    return cachedDefaultWslPathVal;
  }
  const wslUser = (wslUserRaw ?? path.basename(os.homedir())).trim() || 'ubuntu';
  const defaultWslPathsList = [
    `/home/${wslUser}/.bun/bin`, `/home/${wslUser}/.cargo/bin`, `/home/${wslUser}/.local/bin`,
    '/root/.bun/bin', '/root/.cargo/bin', '/root/.local/bin',
    '/usr/local/sbin', '/usr/local/bin', '/usr/sbin', '/usr/bin', '/sbin', '/bin',
    convertToWslPath(appData.length > 0 ? path.join(appData, 'npm') : path.join(os.homedir(), 'AppData', 'Roaming', 'npm')),
  ];
  const value = `PATH=${defaultWslPathsList.join(':')}`;
  cachedWslUserRaw = wslUserRaw;
  cachedWslAppData = appData;
  cachedDefaultWslPathVal = value;
  return value;
}

const INVALID_ENV_KEY_RE = /[=\r\n\0]/;

/**
 * [INTENT]: Append sanitized `KEY=VALUE` pairs for `wsl.exe env ...` into `out`, normalizing PATH and protecting immutable overrides.
 */
export function appendWslEnvArgs(out: string[], payloadEnv?: Record<string, unknown>, envOverrides: Record<string, string> = {}): void {
  const wslUuid = crypto.randomUUID();
  out.push(`AGENT_EXEC_WSL_UUID=${wslUuid}`);
  let hasExplicitPath = false;
  if (payloadEnv !== undefined) {
    for (const k in payloadEnv) {
      if (!Object.hasOwn(payloadEnv, k)) continue;
      const v = payloadEnv[k];
      if (v === undefined || v === null || k.length === 0 || k.startsWith('-') || INVALID_ENV_KEY_RE.test(k)) continue;
      const strVal = typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean' ? String(v) : '';
      if (strVal.length === 0 && typeof v !== 'string') continue;
      const upperKey = k.toUpperCase();
      if (IMMUTABLE_ENV_OVERRIDES.has(upperKey) || isBlockedPayloadEnvKey(upperKey)) continue;
      if (upperKey === 'NODE_OPTIONS' && hasUnsafeNodeOptions(strVal)) continue;
      if (upperKey === 'PATH') {
        hasExplicitPath = true;
        const wslPathVal = /[a-zA-Z]:[/\\]/.test(strVal)
          ? strVal.split(';').filter(Boolean).map(seg => convertToWslPath(seg)).join(':')
          : strVal;
        out.push(`PATH=${wslPathVal}`);
        continue;
      }
      const wslVal = strVal.includes(':') || strVal.includes('\\') ? convertToWslPath(strVal) : strVal;
      out.push(`${k}=${wslVal}`);
    }
  }
  const defaultWslEnvPairMap = getDefaultWslEnvPairMap();
  for (const k in envOverrides) {
    if (!Object.hasOwn(envOverrides, k)) continue;
    const v = envOverrides[k];
    if (v === undefined) continue;
    const defEntry = defaultWslEnvPairMap.get(k);
    if (defEntry !== undefined && defEntry.val === v) {
      out.push(defEntry.pair);
      continue;
    }
    if (k.length === 0 || k.startsWith('-') || INVALID_ENV_KEY_RE.test(k)) continue;
    const upperKey = k.toUpperCase();
    if (upperKey !== 'AGENT_EXEC_INLINE_CWD' && (IMMUTABLE_ENV_OVERRIDES.has(upperKey) || isBlockedPayloadEnvKey(upperKey))) {
      continue;
    }
    if (upperKey === 'NODE_OPTIONS' && hasUnsafeNodeOptions(v)) {
      continue;
    }
    if (upperKey === 'PATH') {
      hasExplicitPath = true;
      const wslPathVal = /[a-zA-Z]:[/\\]/.test(v)
        ? v.split(';').filter(Boolean).map(seg => convertToWslPath(seg)).join(':')
        : v;
      out.push(`PATH=${wslPathVal}`);
      continue;
    }
    const wslVal = v.includes(':') || v.includes('\\') ? convertToWslPath(v) : v;
    out.push(`${k}=${wslVal}`);
  }

  if (!hasExplicitPath) {
    out.push(getDefaultWslPathEnv());
  }
}

export function buildWslEnvArgs(payloadEnv?: Record<string, unknown>, envOverrides: Record<string, string> = {}): string[] {
  const wslEnvArgs: string[] = [];
  appendWslEnvArgs(wslEnvArgs, payloadEnv, envOverrides);
  return wslEnvArgs;
}

const PKG_SCRIPT_VALUE_FLAGS = new Set([
  '--filter', '-F', '-C', '--dir', '--cwd', '--prefix', '--config', '-c',
]);
const PKG_DIR_FLAGS = new Set(['-C', '--dir', '--cwd', '--prefix']);

function normalizePkgCwd(rawDir: string): string {
  return process.platform === 'win32' && /^\/mnt\/[a-zA-Z](?:\/|$)/i.test(rawDir)
    ? convertToWindowsPath(rawDir)
    : rawDir;
}

function resolvePkgScriptDir(payloadCwd: string | undefined, dirFlagVal: string | undefined): string | null {
  const normBase = payloadCwd !== undefined && payloadCwd.length > 0 ? normalizePkgCwd(payloadCwd) : process.cwd();
  const baseCwd = path.resolve(normBase);
  if (dirFlagVal === undefined || dirFlagVal.length === 0) return baseCwd;
  if (hasUnsafeWin32PathSyntax(dirFlagVal)) return null;
  const normFlag = normalizePkgCwd(dirFlagVal);
  const resolved = path.isAbsolute(normFlag) ? path.normalize(normFlag) : path.resolve(baseCwd, normFlag);
  return hasUnsafeWin32PathSyntax(resolved) ? null : resolved;
}

const PKG_SCRIPT_MANAGERS = new Set(['pnpm', 'npm', 'bun', 'yarn']);

interface CachedPkgScripts {
  mtimeMs: number;
  size: number;
  checkedAt: number;
  scripts: Map<string, string> | null;
}

const PKG_SCRIPTS_CACHE = new Map<string, CachedPkgScripts>();
const PKG_SCRIPTS_CACHE_LIMIT = 64;
const PKG_SCRIPTS_TTL_MS = 2000;

export function readCachedPkgScripts(pkgPath: string): Map<string, string> | null {
  if (hasUnsafeWin32PathSyntax(pkgPath)) return null;
  const bypassTtl = process.env['NODE_ENV'] === 'test' && process.env['BENCHMARK'] !== 'true';
  const cached = PKG_SCRIPTS_CACHE.get(pkgPath);
  const now = bypassTtl ? 0 : Date.now();
  if (!bypassTtl && cached !== undefined && (now - cached.checkedAt) < PKG_SCRIPTS_TTL_MS) {
    return cached.scripts;
  }
  const st = fs.lstatSync(pkgPath, { throwIfNoEntry: false });
  if (st === undefined || st.isSymbolicLink() || !st.isFile() || st.size > 1_048_576) {
    if (!bypassTtl) {
      if (PKG_SCRIPTS_CACHE.size >= PKG_SCRIPTS_CACHE_LIMIT) PKG_SCRIPTS_CACHE.clear();
      PKG_SCRIPTS_CACHE.set(pkgPath, { mtimeMs: -1, size: -1, checkedAt: now, scripts: null });
    }
    return null;
  }
  if (cached !== undefined && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
    cached.checkedAt = now;
    return cached.scripts;
  }
  const rawContent = readSmallNoFollowFile(pkgPath, 1_048_576, true);
  if (rawContent === null) return null;
  const clean = rawContent.charCodeAt(0) === 0xfeff ? rawContent.slice(1) : rawContent;
  const parsedPkg: unknown = JSON.parse(clean);
  let scriptsMap: Map<string, string> | null = null;
  if (parsedPkg !== null && typeof parsedPkg === 'object' && 'scripts' in parsedPkg) {
    const scripts = parsedPkg.scripts;
    if (scripts !== null && typeof scripts === 'object' && !Array.isArray(scripts)) {
      scriptsMap = new Map();
      for (const [k, v] of Object.entries(scripts)) {
        if (typeof v === 'string') scriptsMap.set(k, v);
      }
    }
  }
  if (PKG_SCRIPTS_CACHE.size >= PKG_SCRIPTS_CACHE_LIMIT) PKG_SCRIPTS_CACHE.clear();
  PKG_SCRIPTS_CACHE.set(pkgPath, { mtimeMs: st.mtimeMs, size: st.size, checkedAt: now, scripts: scriptsMap });
  return scriptsMap;
}

/**
 * [INTENT]: Look up a cached package.json script directly when the directory and script name are already resolved.
 */
export function lookupCachedPackageScript(baseDir: string, scriptName: string): string {
  if (!scriptName || hasUnsafeWin32PathSyntax(baseDir)) return '';
  try {
    const resolvedDir = path.resolve(normalizePkgCwd(baseDir));
    if (hasUnsafeWin32PathSyntax(resolvedDir)) return '';
    const pkgPath = path.join(resolvedDir, 'package.json');
    return readCachedPkgScripts(pkgPath)?.get(scriptName) ?? '';
  } catch (err: unknown) {
    const code = err !== null && typeof err === 'object' && 'code' in err ? err.code : undefined;
    if (code !== 'ENOENT' && code !== 'ENOTDIR' && code !== 'EISDIR') {
      console.error(`⚠️ package.json script lookup warning: ${err instanceof Error ? err.message : String(err)}`);
    }
    return '';
  }
}

/**
 * [INTENT]: Look up the underlying command string for `npm|pnpm|bun|yarn` script invocations via `package.json`.
 */
export function getUnderlyingPackageScript(cmdBasename: string, args: string[] | undefined, payloadCwd: string | undefined): string {
  const base = cmdBasename.toLowerCase().replace(/\.(cmd|exe)$/i, '');
  if (!PKG_SCRIPT_MANAGERS.has(base) || !args || args.length === 0) return '';
  const nonFlagArgs: string[] = [];
  let dirFlagVal: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === undefined || a === '--') break;
    const eqIdx = a.indexOf('=');
    const flagKey = eqIdx === -1 ? a : a.slice(0, eqIdx);
    if (eqIdx !== -1 && PKG_DIR_FLAGS.has(flagKey)) {
      dirFlagVal = a.slice(eqIdx + 1);
      continue;
    }
    if (PKG_SCRIPT_VALUE_FLAGS.has(a)) {
      if (PKG_DIR_FLAGS.has(a) && args[i + 1] !== undefined) dirFlagVal = args[i + 1];
      i += 1;
      continue;
    }
    if (a.startsWith('-')) continue;
    nonFlagArgs.push(a);
  }
  if (nonFlagArgs[0] === 'exec' || nonFlagArgs[0] === 'dlx') return '';
  const scriptName = nonFlagArgs[0] === 'run' ? nonFlagArgs[1] : nonFlagArgs[0];
  if (!scriptName) return '';
  try {
    const scriptDir = resolvePkgScriptDir(payloadCwd, dirFlagVal);
    if (scriptDir === null) return '';
    const pkgPath = path.join(scriptDir, 'package.json');
    return readCachedPkgScripts(pkgPath)?.get(scriptName) ?? '';
  } catch (err: unknown) {
    const code = err !== null && typeof err === 'object' && 'code' in err ? err.code : undefined;
    if (code !== 'ENOENT' && code !== 'ENOTDIR' && code !== 'EISDIR') {
      console.error(`⚠️ package.json script lookup warning: ${err instanceof Error ? err.message : String(err)}`);
    }
    return '';
  }
}

const WIN_CMD_SCRIPT_EXTS = new Set(['.exe', '.cmd', '.bat', '.com', '.ps1']);
const WIN_RESOLVE_EXTS = ['.exe', '.cmd', '.bat', '.com', '.ps1'] as const;
const WIN_REL_EXTS = ['.exe', '.cmd', '.bat', '.com'] as const;
interface WindowsPathCacheEntry {
  dirs: string[] | null;
  dirExists: Map<string, boolean>;
  dirEntries: Map<string, ReadonlySet<string> | null>;
  cmds: Map<string, string>;
}
const WINDOWS_CMD_CACHE = new Map<string, WindowsPathCacheEntry>();
const WINDOWS_PATH_CACHE_LIMIT = 32;
const WINDOWS_CMD_PER_PATH_LIMIT = 256;
const WINDOWS_REL_CMD_CACHE = new Map<string, string>();
const WINDOWS_REL_CMD_CACHE_LIMIT = 256;
let lastPathEnvKey: string | undefined;
let lastPathCacheEntry: WindowsPathCacheEntry | undefined;

function tryFallbackLstatFile(candidate: string): boolean {
  try { const lst = fs.lstatSync(candidate, { throwIfNoEntry: false }); return lst !== undefined && !lst.isDirectory(); }
  catch (err: unknown) { const code = err !== null && typeof err === 'object' && 'code' in err ? err.code : undefined; if (code !== 'ENOENT' && code !== 'ENOTDIR' && code !== 'EACCES') console.error(`⚠️ lstat fallback warning (${candidate}): ${err instanceof Error ? err.message : String(err)}`); return false; }
}

export function isExistingWindowsCommandFile(candidate: string): boolean {
  try { const st = fs.statSync(candidate, { throwIfNoEntry: false }); return st !== undefined && st.isFile(); }
  catch (err: unknown) { const code = err !== null && typeof err === 'object' && 'code' in err ? err.code : undefined; if (code === 'EACCES' || code === 'EPERM') return tryFallbackLstatFile(candidate); if (code !== 'ENOENT' && code !== 'ENOTDIR') console.error(`⚠️ Command stat warning (${candidate}): ${err instanceof Error ? err.message : String(err)}`); return false; }
}

function readCiPath(source: Record<string, unknown> | undefined): string | undefined {
  if (!source) return undefined;
  if (typeof source['PATH'] === 'string' && source['PATH'].length > 0) return source['PATH'];
  if (typeof source['Path'] === 'string' && source['Path'].length > 0) return source['Path'];
  for (const k in source) {
    if (!Object.hasOwn(source, k)) continue;
    const v = source[k];
    if (k.toUpperCase() === 'PATH' && typeof v === 'string' && v.length > 0) return v;
  }
  return undefined;
}

function getWindowsPathCacheEntry(pathEnv: string): WindowsPathCacheEntry {
  if (lastPathEnvKey === pathEnv && lastPathCacheEntry !== undefined) return lastPathCacheEntry;
  const existing = WINDOWS_CMD_CACHE.get(pathEnv);
  if (existing !== undefined) {
    lastPathEnvKey = pathEnv;
    lastPathCacheEntry = existing;
    return existing;
  }
  if (WINDOWS_CMD_CACHE.size >= WINDOWS_PATH_CACHE_LIMIT) WINDOWS_CMD_CACHE.clear();
  const entry: WindowsPathCacheEntry = { dirs: null, dirExists: new Map(), dirEntries: new Map(), cmds: new Map() };
  WINDOWS_CMD_CACHE.set(pathEnv, entry);
  lastPathEnvKey = pathEnv;
  lastPathCacheEntry = entry;
  return entry;
}

function parseWindowsPathDirs(pathEnv: string, entry: WindowsPathCacheEntry): string[] {
  if (entry.dirs !== null) return entry.dirs;
  const dirs: string[] = [];
  const seenDirs = new Set<string>();
  for (const rawDir of pathEnv.split(path.delimiter)) {
    const p = stripEdgeDoubleQuotes(rawDir.trim());
    if (p.length === 0 || hasUnsafeWin32PathSyntax(p)) continue;
    const dirKey = p.toLowerCase();
    if (seenDirs.has(dirKey)) continue;
    seenDirs.add(dirKey);
    dirs.push(p);
  }
  entry.dirs = dirs;
  return dirs;
}

function probeWindowsDirExists(dirPath: string): boolean {
  try {
    return fs.statSync(dirPath, { throwIfNoEntry: false })?.isDirectory() === true;
  } catch (err: unknown) {
    const code = err !== null && typeof err === 'object' && 'code' in err ? err.code : undefined;
    if (code !== 'ENOENT' && code !== 'ENOTDIR' && code !== 'EACCES' && code !== 'EPERM' && code !== 'EBUSY') {
      console.error(`⚠️ PATH directory probe warning (${dirPath}): ${err instanceof Error ? err.message : String(err)}`);
    }
    return false;
  }
}

function getCachedWindowsDirEntries(dirPath: string, pathEntry: WindowsPathCacheEntry): ReadonlySet<string> | null {
  const cached = pathEntry.dirEntries.get(dirPath);
  if (cached !== undefined) return cached;
  try {
    const set = new Set<string>();
    for (const name of fs.readdirSync(dirPath)) {
      if (WIN_CMD_SCRIPT_EXTS.has(path.extname(name).toLowerCase())) set.add(name.toLowerCase());
    }
    pathEntry.dirExists.set(dirPath, true);
    pathEntry.dirEntries.set(dirPath, set);
    return set;
  } catch (err: unknown) {
    const code = err !== null && typeof err === 'object' && 'code' in err ? err.code : undefined;
    if (code === 'ENOENT' || code === 'ENOTDIR') { pathEntry.dirExists.set(dirPath, false); pathEntry.dirEntries.set(dirPath, null); }
    else if (code === 'EACCES' || code === 'EPERM' || code === 'EBUSY') { pathEntry.dirEntries.set(dirPath, null); }
    else { console.error(`⚠️ PATH directory read warning (${dirPath}): ${err instanceof Error ? err.message : String(err)}`); }
    return null;
  }
}

function scanWindowsPathDirs(cmd: string, pathEnv: string, pathEntry: WindowsPathCacheEntry, extsToCheck: readonly string[]): string {
  const dirs = parseWindowsPathDirs(pathEnv, pathEntry);
  const cmdLower = cmd.toLowerCase();
  for (const p of dirs) {
    let exists = pathEntry.dirExists.get(p);
    if (exists === undefined) { exists = probeWindowsDirExists(p); pathEntry.dirExists.set(p, exists); }
    if (!exists) continue;
    const entries = getCachedWindowsDirEntries(p, pathEntry);
    for (const ext of extsToCheck) {
      if (entries !== null && !entries.has(cmdLower + ext)) continue;
      const fullPath = path.join(p, cmd + ext);
      if (isExistingWindowsCommandFile(fullPath)) return fullPath;
    }
  }
  return cmd;
}

export function resolveWindowsCommand(cmd: string, cwd: string, payloadEnv?: Record<string, string | undefined>): string {
  if (process.platform === 'win32' && payloadEnv === undefined && cmd.length > 0 && !cmd.includes('\\') && !cmd.includes('/') && !cmd.includes(':') && !cmd.includes(' ') && !cmd.endsWith('.')) {
    const cached = getWindowsPathCacheEntry(readCiPath(process.env) ?? '').cmds.get(cmd.toLowerCase());
    if (cached !== undefined) return cached;
  }
  const trimmedCmd = cmd.trim();
  if (hasUnsafeWin32PathSyntax(cmd) || (process.platform === 'win32' && /[. ]$/.test(path.basename(trimmedCmd)))) {
    throw new Error('Refusing unsafe Win32 UNC/device/ADS/drive-relative or trailing-dot path command.');
  }
  if (process.platform !== 'win32') return cmd;
  if (cmd.includes('\\') || cmd.includes('/')) {
    const useRelCache = process.env['BENCHMARK'] === 'true' || process.env['NODE_ENV'] !== 'test';
    const resolvedRel = path.isAbsolute(cmd) ? cmd : path.resolve(cwd, cmd);
    const relKey = resolvedRel.toLowerCase();
    if (useRelCache) {
      const cachedRel = WINDOWS_REL_CMD_CACHE.get(relKey);
      if (cachedRel !== undefined) return cachedRel;
    }
    let resolvedOut = cmd;
    if (!/\.(?:exe|cmd|bat|com|ps1)$/i.test(resolvedRel)) {
      for (const ext of WIN_REL_EXTS) {
        if (isExistingWindowsCommandFile(`${resolvedRel}${ext}`)) { resolvedOut = `${resolvedRel}${ext}`; break; }
      }
    }
    if (resolvedOut === cmd && isExistingWindowsCommandFile(resolvedRel)) resolvedOut = resolvedRel;
    if (useRelCache && resolvedOut !== cmd) {
      if (WINDOWS_REL_CMD_CACHE.size >= WINDOWS_REL_CMD_CACHE_LIMIT) WINDOWS_REL_CMD_CACHE.clear();
      WINDOWS_REL_CMD_CACHE.set(relKey, resolvedOut);
    }
    return resolvedOut;
  }

  const rawPayloadPathEnv = readCiPath(payloadEnv) ?? '';
  const payloadPathEnv = rawPayloadPathEnv.length > 0
    ? rawPayloadPathEnv.split(path.delimiter).filter(seg => { const s = stripEdgeDoubleQuotes(seg.trim()); return s.length > 0 && !hasUnsafeWin32PathSyntax(s); }).join(path.delimiter)
    : '';
  const processPathEnv = readCiPath(process.env) ?? '';
  const pathEnv = payloadPathEnv.length > 0
    ? (processPathEnv.length > 0 ? `${payloadPathEnv}${path.delimiter}${processPathEnv}` : payloadPathEnv)
    : processPathEnv;
  const cmdLower = cmd.toLowerCase();
  const pathEntry = getWindowsPathCacheEntry(pathEnv);
  const cached = pathEntry.cmds.get(cmdLower);
  if (cached !== undefined) return cached;

  const hasExt = WIN_CMD_SCRIPT_EXTS.has(path.extname(cmdLower));
  const extsToCheck: readonly string[] = hasExt ? [''] : WIN_RESOLVE_EXTS;
  let resolved = cmd;
  if (pathEntry.dirEntries.size > 0) {
    resolved = scanWindowsPathDirs(cmd, pathEnv, pathEntry, extsToCheck);
  } else {
    let triedBunWhich = false;
    let bunHitRejected = false;
    if (!cmdLower.endsWith('.ps1') && typeof Bun !== 'undefined' && typeof Bun.which === 'function') {
      triedBunWhich = true;
      const whichPath = pathEnv.includes('"') ? parseWindowsPathDirs(pathEnv, pathEntry).join(path.delimiter) : pathEnv;
      const bunHit = Bun.which(cmd, { PATH: whichPath });
      if (bunHit !== null && WIN_CMD_SCRIPT_EXTS.has(path.extname(bunHit).toLowerCase()) && !hasUnsafeWin32PathSyntax(bunHit) && isExistingWindowsCommandFile(bunHit)) resolved = bunHit;
      else if (bunHit !== null) bunHitRejected = true;
    }
    if (resolved === cmd && (bunHitRejected || !(triedBunWhich && hasExt))) {
      const fallbackExts: readonly string[] = hasExt ? [''] : ((triedBunWhich && !bunHitRejected) ? ['.ps1'] : WIN_RESOLVE_EXTS);
      resolved = scanWindowsPathDirs(cmd, pathEnv, pathEntry, fallbackExts);
    }
  }
  if (pathEntry.cmds.size >= WINDOWS_CMD_PER_PATH_LIMIT) pathEntry.cmds.clear();
  pathEntry.cmds.set(cmdLower, resolved);
  return resolved;
}

let cachedDefaultEnvUpperSet: ReadonlySet<string> | undefined;
let cachedDefaultEnvKeySet: ReadonlySet<string> | undefined;
const getDefaultEnvUpperSet = (): ReadonlySet<string> => (cachedDefaultEnvUpperSet ??= new Set(DEFAULT_ENV_ENTRIES.map(([, , upper]) => upper)));
const getDefaultEnvKeySet = (): ReadonlySet<string> => (cachedDefaultEnvKeySet ??= new Set(DEFAULT_ENV_ENTRIES.map(([k]) => k)));

function applyDefaultEnvFastPath(envOverrides: Record<string, string>): void {
  const existingKeys = Object.keys(envOverrides);
  if (existingKeys.length === 0) { Object.assign(envOverrides, DEFAULT_ENV_VARS); return; }
  const prevNodeOpts = envOverrides['NODE_OPTIONS'];
  const preserved: Array<[string, string]> = [];
  for (const k of existingKeys) { const val = envOverrides[k]; if (k !== 'NODE_OPTIONS' && val !== undefined) preserved.push([k, val]); }
  Object.assign(envOverrides, DEFAULT_ENV_VARS);
  for (const [k, val] of preserved) envOverrides[k] = val;
  if (prevNodeOpts !== undefined && prevNodeOpts.length > 0) {
    const defNodeOpts = DEFAULT_ENV_VARS['NODE_OPTIONS'] ?? '';
    envOverrides['NODE_OPTIONS'] = prevNodeOpts.includes(defNodeOpts) ? prevNodeOpts : `${defNodeOpts} ${prevNodeOpts}`;
  }
}

function collectOverlappingEnvKeys(payloadEnv: ExecPayload['env'], isWin: boolean): Set<string> | null {
  if (payloadEnv === undefined) return null;
  const targetSet = isWin ? getDefaultEnvUpperSet() : getDefaultEnvKeySet();
  for (const k in payloadEnv) {
    if (!Object.hasOwn(payloadEnv, k) || payloadEnv[k] === undefined) continue;
    const norm = isWin ? k.toUpperCase() : k;
    if (!targetSet.has(norm)) continue;
    const keys = new Set<string>();
    for (const k2 in payloadEnv) if (Object.hasOwn(payloadEnv, k2) && payloadEnv[k2] !== undefined) keys.add(isWin ? k2.toUpperCase() : k2);
    return keys;
  }
  return null;
}

export function applyDefaultEnvOverrides(envOverrides: Record<string, string>, payloadEnv: ExecPayload['env']): void {
  const isWin = process.platform === 'win32';
  const explicitKeys = collectOverlappingEnvKeys(payloadEnv, isWin);
  if (explicitKeys === null) { applyDefaultEnvFastPath(envOverrides); return; }
  for (const [k, v, upper] of DEFAULT_ENV_ENTRIES) {
    const overriddenByPayload = explicitKeys.has(isWin ? upper : k) && !IMMUTABLE_ENV_OVERRIDES.has(upper);
    if (k === 'NODE_OPTIONS' && envOverrides[k] !== undefined && envOverrides[k].length > 0) {
      if (!envOverrides[k].includes(v)) envOverrides[k] = `${v} ${envOverrides[k]}`;
    } else if (!overriddenByPayload && !(k in envOverrides)) {
      envOverrides[k] = v;
    }
  }
}
