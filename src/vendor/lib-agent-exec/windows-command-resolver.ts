// @ts-nocheck
import fs from 'node:fs';
import path from 'node:path';
import { hasUnsafeWin32PathSyntax } from './path-safety.js';
import { sanitizeBannerToken } from './ansi.js';

function stripEdgeDoubleQuotes(s: string): string {
  return s.length >= 2 && s.startsWith('"') && s.endsWith('"') ? s.slice(1, -1) : s;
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
const WINDOWS_REL_CMD_CACHE = new Map<string, { resolved: string; checkedAt: number }>();
const WINDOWS_REL_CMD_CACHE_LIMIT = 256;
const WINDOWS_REL_CMD_CACHE_TTL_MS = 2000;
let lastPathEnvKey: string | undefined;
let lastPathCacheEntry: WindowsPathCacheEntry | undefined;

function tryFallbackLstatFile(candidate: string): boolean {
  try { const lst = fs.lstatSync(candidate, { throwIfNoEntry: false }); return lst !== undefined && !lst.isDirectory(); }
  catch (err: unknown) { const code = err !== null && typeof err === 'object' && 'code' in err ? err.code : undefined; if (code !== 'ENOENT' && code !== 'ENOTDIR' && code !== 'EACCES') console.error(`⚠️ lstat fallback warning (${sanitizeBannerToken(candidate)}): ${sanitizeBannerToken(err instanceof Error ? err.message : String(err))}`); return false; }
}

export function isExistingWindowsCommandFile(candidate: string): boolean {
  try { const st = fs.statSync(candidate, { throwIfNoEntry: false }); return st !== undefined && st.isFile(); }
  catch (err: unknown) { const code = err !== null && typeof err === 'object' && 'code' in err ? err.code : undefined; if (code === 'EACCES' || code === 'EPERM') return tryFallbackLstatFile(candidate); if (code !== 'ENOENT' && code !== 'ENOTDIR') console.error(`⚠️ Command stat warning (${sanitizeBannerToken(candidate)}): ${sanitizeBannerToken(err instanceof Error ? err.message : String(err))}`); return false; }
}

function readCiPath(source: Record<string, unknown> | undefined): string | undefined {
  if (!source) return undefined;
  // [INVARIANT]: process.env is natively case-insensitive on Win32; never enumerate it with for..in + Object.hasOwn.
  if (source === process.env) {
    const val = process.env['PATH'];
    return typeof val === 'string' && val.length > 0 ? val : undefined;
  }
  if (typeof source['PATH'] === 'string' && source['PATH'].length > 0) return source['PATH'];
  if (typeof source['Path'] === 'string' && source['Path'].length > 0) return source['Path'];
  for (const k of Object.keys(source)) {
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
    if (p.length === 0 || !path.isAbsolute(p) || hasUnsafeWin32PathSyntax(p)) continue;
    const dirKey = p.toLowerCase();
    if (seenDirs.has(dirKey)) continue;
    seenDirs.add(dirKey);
    dirs.push(p);
  }
  entry.dirs = dirs;
  return dirs;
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
    else { console.error(`⚠️ PATH directory read warning (${sanitizeBannerToken(dirPath)}): ${sanitizeBannerToken(err instanceof Error ? err.message : String(err))}`); }
    return null;
  }
}

function scanWindowsPathDirs(cmd: string, pathEnv: string, pathEntry: WindowsPathCacheEntry, extsToCheck: readonly string[]): string {
  const dirs = parseWindowsPathDirs(pathEnv, pathEntry);
  const cmdLower = cmd.toLowerCase();
  for (const p of dirs) {
    if (pathEntry.dirExists.get(p) === false) continue;
    const entries = getCachedWindowsDirEntries(p, pathEntry);
    if (pathEntry.dirExists.get(p) === false) continue;
    for (const ext of extsToCheck) {
      if (entries !== null && !entries.has(cmdLower + ext)) continue;
      const fullPath = path.join(p, cmd + ext);
      if (isExistingWindowsCommandFile(fullPath)) return fullPath;
    }
  }
  return cmd;
}

// [BOUNDARY]: Rejects unsafe Win32 path syntax and caches per-PATH lookups to avoid repeated cold misses.
export function resolveWindowsCommand(cmd: string, cwd: string, payloadEnv?: Record<string, string | undefined>): string {
  if (process.platform === 'win32' && payloadEnv === undefined && cmd.length > 0 && !cmd.includes('\\') && !cmd.includes('/') && !cmd.includes(':') && !cmd.includes(' ') && !cmd.endsWith('.')) {
    const cached = getWindowsPathCacheEntry(readCiPath(process.env) ?? '').cmds.get(cmd.toLowerCase());
    if (cached !== undefined) return cached;
  }
  const trimmedCmd = cmd.trim();
  if (hasUnsafeWin32PathSyntax(cmd) || (process.platform === 'win32' && (/[. \t\r\n]$/.test(cmd) || /[. ]$/.test(path.basename(trimmedCmd))))) {
    throw new Error('Refusing unsafe Win32 UNC/device/ADS/drive-relative or trailing-dot path command.');
  }
  if (process.platform !== 'win32') return cmd;
  if (cmd.includes('\\') || cmd.includes('/')) {
    const useRelCache = process.env['BENCHMARK'] === 'true' || process.env['NODE_ENV'] !== 'test';
    const resolvedRel = path.isAbsolute(cmd) ? cmd : path.resolve(cwd, cmd);
    const relKey = resolvedRel.toLowerCase();
    if (useRelCache) {
      const cachedRel = WINDOWS_REL_CMD_CACHE.get(relKey);
      if (cachedRel !== undefined && Date.now() - cachedRel.checkedAt < WINDOWS_REL_CMD_CACHE_TTL_MS) {
        return cachedRel.resolved;
      }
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
      WINDOWS_REL_CMD_CACHE.set(relKey, { resolved: resolvedOut, checkedAt: Date.now() });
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
      const whichPath = parseWindowsPathDirs(pathEnv, pathEntry).join(path.delimiter);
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
