// @ts-nocheck
// [INTENT]: Builds sanitized WSL2 env args, resolves cached package.json scripts, and applies default env overrides.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BUN_PRE_INLINE_STOP_FLAGS, BUN_PRE_VALUE_FLAGS, isPmCommonValueFlag } from './argv/tool-specs.js';
import { classifyJsInlineShortFlag } from './argv/shell-cli-parsers.js';
import { DEFAULT_ENV_ENTRIES, DEFAULT_ENV_VARS, hasUnsafeNodeOptions, IMMUTABLE_ENV_OVERRIDES, isBlockedPayloadEnvKey } from './environment.js';
import type { ExecPayload } from './schema.js';
import { convertToWindowsPath, convertToWslPath } from './path-convert.js';
import { hasUnsafeWin32PathSyntax, readSmallNoFollowFile } from './path-safety.js';
import { sanitizeBannerToken } from './ansi.js';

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
      if ((strVal.length === 0 && typeof v !== 'string') || strVal.includes('\0')) continue;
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
    // [BOUNDARY]: AGENT_EXEC_INLINE_CWD is exempted only for trusted internal envOverrides, never untrusted payloadEnv.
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

// [BOUNDARY]: Rejects unsafe paths, symlinks, non-files, and >1 MiB `package.json`; negative lookups cache for 2s outside test mode.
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
  const rawContent = readSmallNoFollowFile(pkgPath, 1_048_576, true, st);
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
      console.error(`⚠️ package.json script lookup warning: ${sanitizeBannerToken(err instanceof Error ? err.message : String(err))}`);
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
    if (base === 'bun' && nonFlagArgs.length === 0) {
      if (BUN_PRE_INLINE_STOP_FLAGS.has(flagKey) || classifyJsInlineShortFlag('bun', flagKey) !== null) return '';
      if (eqIdx === -1 && BUN_PRE_VALUE_FLAGS.has(flagKey)) {
        i += 1;
        continue;
      }
    }
    if (isPmCommonValueFlag(base, a) || a === '-c') {
      if (PKG_DIR_FLAGS.has(a) && args[i + 1] !== undefined) dirFlagVal = args[i + 1];
      i += 1;
      continue;
    }
    if (a.startsWith('-C') && a.length > 2) {
      dirFlagVal = a.slice(2);
      continue;
    }
    if (a.startsWith('-')) continue;
    nonFlagArgs.push(a);
  }
  if (nonFlagArgs[0] === 'exec' || nonFlagArgs[0] === 'dlx' || (base === 'bun' && nonFlagArgs[0] === 'x')) return '';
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
      console.error(`⚠️ package.json script lookup warning: ${sanitizeBannerToken(err instanceof Error ? err.message : String(err))}`);
    }
    return '';
  }
}

export { isExistingWindowsCommandFile, resolveWindowsCommand } from './windows-command-resolver.js';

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
    } else if (!overriddenByPayload && envOverrides[k] === undefined) {
      envOverrides[k] = v;
    }
  }
}
