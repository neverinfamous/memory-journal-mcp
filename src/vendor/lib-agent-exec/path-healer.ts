// @ts-nocheck
import fs from 'node:fs';
import path from 'node:path';
import { convertToWslPath } from './command-utils.js';
import { hasUnsafeWin32PathSyntax } from './path-safety.js';
import { ANSI_RESET, ANSI_WARN, sanitizeBannerToken } from './ansi.js';

export const CANDIDATE_EXTENSIONS = [
  '.ts',
  '.js',
  '.json',
  '.md',
  '.tsx',
  '.jsx',
  '.py',
  '.sql',
  '.yml',
  '.yaml',
  '.sh',
] as const;

export const CANDIDATE_EXTENSION_SET: ReadonlySet<string> = new Set(CANDIDATE_EXTENSIONS);

export const BARREL_CANDIDATES = [
  'index.ts',
  'index.js',
  'index.tsx',
  'index.jsx',
  'index.mjs',
  'index.cjs',
  'index.json',
] as const;

export const JS_MODULE_EXTS: ReadonlySet<string> = new Set(['.js', '.mjs', '.cjs']);
export const TS_MODULE_EXTS: ReadonlySet<string> = new Set(['.ts', '.tsx', '.mts', '.cts']);

export const DIRECTORY_SYNONYMS: Record<string, readonly string[]> = {
  handlers: ['tools', 'controllers', 'routes', 'schemas', 'services', 'tool', 'handler'],
  handler: ['tools', 'tool', 'controller', 'route', 'schema', 'service', 'handlers'],
  services: ['tools', 'handlers', 'controllers', 'routes', 'service', 'schemas'],
  service: ['services', 'tools', 'handlers', 'tool', 'handler', 'schema'],
  methods: ['tools', 'handlers', 'controllers', 'routes', 'schemas', 'services', 'method'],
  method: ['methods', 'tools', 'handlers', 'schema', 'service'],
  core: ['tools', 'adapters', 'lib', 'src'],
  operations: ['tools', 'services', 'handlers', 'actions', 'methods', 'schemas'],
  operation: ['tools', 'services', 'handlers', 'actions', 'methods', 'schemas', 'tool', 'handler'],
  actions: ['tools', 'operations', 'handlers', 'services'],
  action: ['tools', 'operation', 'handler', 'service'],
  tools: ['handlers', 'commands', 'plugins', 'tool', 'handler', 'operations', 'actions'],
  tool: ['tools', 'handlers', 'handler', 'commands', 'plugins', 'operation', 'action'],
  controllers: ['routes', 'handlers', 'endpoints', 'controller'],
  controller: ['controllers', 'route', 'handler', 'endpoint', 'routes'],
  routes: ['controllers', 'handlers', 'endpoints', 'route'],
  route: ['routes', 'controller', 'handler', 'endpoint', 'controllers'],
  schemas: ['types', 'models', 'schema'],
  schema: ['schemas', 'types', 'models', 'type', 'model'],
  types: ['schemas', 'interfaces', 'type'],
  type: ['types', 'schemas', 'interfaces', 'schema'],
  models: ['schemas', 'entities', 'model'],
  model: ['models', 'schemas', 'entities', 'schema'],
  tests: ['__tests__', 'test', 'spec', 'specs'],
  test: ['__tests__', 'tests', 'spec', 'specs'],
  __tests__: ['tests', 'test', 'spec'],
  specs: ['tests', 'test', 'spec', '__tests__'],
  spec: ['specs', 'tests', 'test', '__tests__'],
  docs: ['documentation', 'doc'],
  doc: ['docs', 'documentation'],
  lib: ['src', 'utils'],
  src: ['lib'],
  dist: ['src', 'lib', 'build', 'out'],
  build: ['src', 'lib', 'dist', 'out'],
  out: ['src', 'lib', 'dist', 'build'],
  scripts: ['bin', 'tools'],
  bin: ['scripts', 'tools'],
  sqlite: ['sqlite-native'],
  'sqlite-native': ['sqlite'],
};

export const FILE_STEM_SYNONYMS: Record<string, readonly string[]> = {
  utils: ['helpers', 'util', 'helper', 'common', 'shared'],
  util: ['helpers', 'utils', 'helper', 'common', 'shared'],
  helpers: ['utils', 'helper', 'util', 'common', 'shared'],
  helper: ['helpers', 'utils', 'util', 'common', 'shared'],
  schema: ['types', 'schemas', 'type', 'models', 'model'],
  schemas: ['types', 'schema', 'type', 'models', 'model'],
  types: ['schema', 'schemas', 'type', 'interfaces'],
  type: ['types', 'schema', 'schemas', 'interfaces'],
  config: ['constants', 'configuration', 'settings', 'options'],
  constants: ['config', 'configuration', 'settings'],
  index: ['main', 'entry', 'app'],
  main: ['index', 'entry', 'app'],
  'create-table': ['tables', 'table', 'alter-table', 'schema'],
  table: ['tables', 'schema', 'create-table'],
  tables: ['table', 'schema', 'create-table'],
  'geo-spatialite': ['spatialite', 'geo'],
  spatialite: ['geo', 'geo-spatialite'],
  'execute-code': ['codemode', 'code-mode', 'execute'],
  'code-mode': ['codemode', 'execute-code', 'code'],
  codemode: ['code-mode', 'execute-code'],
  execute: ['codemode', 'execute-code'],
};

export const BUILD_TO_SRC_SWAPS: Record<string, readonly string[]> = {
  dist: ['src', 'lib', 'build', 'out'],
  build: ['src', 'lib', 'dist', 'out'],
  out: ['src', 'lib', 'dist', 'build'],
  src: ['lib', 'dist', 'build', 'out'],
};

const ALT_TS_EXTS: readonly string[] = ['.ts', '.tsx', '.mts', '.cts'];
const ALT_JS_EXTS: readonly string[] = ['.js', '.mjs', '.cjs'];

export function altModuleExtensions(baseExt: string): readonly string[] | null {
  if (JS_MODULE_EXTS.has(baseExt)) return ALT_TS_EXTS;
  if (TS_MODULE_EXTS.has(baseExt)) return ALT_JS_EXTS;
  return null;
}

const NORM_ENTRY_SEP_RE = /[-_]/g;

export function normalizedEntryKey(value: string): string {
  const lower = value.toLowerCase();
  return !lower.includes('-') && !lower.includes('_') ? lower : lower.replace(NORM_ENTRY_SEP_RE, '');
}

export function isIgnoredEntryName(name: string, skipSkills = false): boolean {
  if (name.startsWith('.') || name === 'node_modules' || name === 'dist') return true;
  return skipSkills && name === 'skills';
}

export interface PathProbeCache {
  dirents: Map<string, readonly fs.Dirent[] | null>;
  direntMaps: Map<string, Map<string, fs.Dirent> | null>;
  kinds: Map<string, 'file' | 'dir' | null>;
  realpaths: Map<string, string | null>;
  lstats: Map<string, 'file' | 'dir' | 'symlink' | null>;
}

export function createPathProbeCache(): PathProbeCache {
  return { dirents: new Map(), direntMaps: new Map(), kinds: new Map(), realpaths: new Map(), lstats: new Map() };
}

export function cachedDirentMap(dirPath: string, cache?: PathProbeCache): Map<string, fs.Dirent> | null {
  if (cache !== undefined) {
    const cached = cache.direntMaps.get(dirPath);
    if (cached !== undefined) return cached;
  }
  const entries = cachedReaddirSync(dirPath, cache);
  if (entries === null) {
    cache?.direntMaps.set(dirPath, null);
    return null;
  }
  const map = new Map<string, fs.Dirent>();
  const isWin = process.platform === 'win32';
  for (const entry of entries) {
    map.set(isWin ? entry.name.toLowerCase() : entry.name, entry);
  }
  cache?.direntMaps.set(dirPath, map);
  return map;
}

// [INVARIANT]: Tri-state cache probe: `null` = definitively absent/non-regular; `undefined` = cache miss or symlink needing `statSync`.
function resolveKindFromDirentCache(targetPath: string, cache: PathProbeCache): 'file' | 'dir' | null | undefined {
  const parentDir = path.dirname(targetPath);
  if (parentDir === targetPath) return undefined;
  let dirMap = cache.direntMaps.get(parentDir);
  if (dirMap === undefined && cache.dirents.has(parentDir)) {
    dirMap = cachedDirentMap(parentDir, cache);
  }
  if (dirMap === null) return null;
  if (dirMap === undefined) return undefined;
  const base = path.basename(targetPath);
  const entry = dirMap.get(process.platform === 'win32' ? base.toLowerCase() : base);
  if (entry === undefined) return null;
  if (entry.isSymbolicLink()) return undefined;
  if (entry.isDirectory()) return 'dir';
  if (entry.isFile()) {
    return (targetPath.endsWith('/') || targetPath.endsWith('\\')) ? null : 'file';
  }
  return null;
}

export function statPathKind(targetPath: string, cache?: PathProbeCache, skipSyntaxCheck = false): 'file' | 'dir' | null {
  if (cache !== undefined) {
    const cached = cache.kinds.get(targetPath);
    if (cached !== undefined) return cached;
  }
  if (!skipSyntaxCheck && hasUnsafeWin32PathSyntax(targetPath)) return null;
  if (cache !== undefined) {
    const direntHit = resolveKindFromDirentCache(targetPath, cache);
    if (direntHit !== undefined) {
      cache.kinds.set(targetPath, direntHit);
      return direntHit;
    }
  }
  let kind: 'file' | 'dir' | null = null;
  try {
    const st = fs.statSync(targetPath, { throwIfNoEntry: false });
    if (st !== undefined) kind = st.isDirectory() ? 'dir' : (st.isFile() ? 'file' : null);
  } catch (err: unknown) {
    const code = err !== null && typeof err === 'object' && 'code' in err ? err.code : undefined;
    if (code !== 'ENOENT' && code !== 'ENOTDIR' && code !== 'EACCES' && code !== 'EPERM' && code !== 'ENAMETOOLONG') {
      console.error(`⚠️ Path stat warning (${sanitizeBannerToken(targetPath)}): ${sanitizeBannerToken(err instanceof Error ? err.message : String(err))}`);
    }
  }
  cache?.kinds.set(targetPath, kind);
  return kind;
}

export function cachedReaddirSync(dirPath: string, cache?: PathProbeCache): readonly fs.Dirent[] | null {
  if (cache !== undefined) {
    const cached = cache.dirents.get(dirPath);
    if (cached !== undefined) return cached;
    const knownKind = cache.kinds.get(dirPath);
    if (knownKind === null || knownKind === 'file') {
      cache.dirents.set(dirPath, null);
      return null;
    }
  }
  if (hasUnsafeWin32PathSyntax(dirPath)) return null;
  let entries: readonly fs.Dirent[] | null = null;
  try {
    entries = fs.readdirSync(dirPath, { withFileTypes: true });
    cache?.kinds.set(dirPath, 'dir');
  } catch (err: unknown) {
    const code = err !== null && typeof err === 'object' && 'code' in err ? err.code : undefined;
    if (code === 'ENOENT') cache?.kinds.set(dirPath, null);
    if (code !== 'ENOENT' && code !== 'ENOTDIR' && code !== 'EACCES' && code !== 'EPERM' && code !== 'ENAMETOOLONG') {
      console.error(`⚠️ Directory read warning (${sanitizeBannerToken(dirPath)}): ${sanitizeBannerToken(err instanceof Error ? err.message : String(err))}`);
    }
  }
  cache?.dirents.set(dirPath, entries);
  return entries;
}

export function isDirectoryPath(dir: string, cache?: PathProbeCache): boolean {
  return statPathKind(dir, cache) === 'dir';
}

export function isFilePath(filePath: string, cache?: PathProbeCache): boolean {
  return statPathKind(filePath, cache) === 'file';
}

export const WSL_DRIVE_MNT_RE = /^\/mnt\/[a-zA-Z](?:\/|$)/i;
const WSL_DRIVE_MNT_CAPTURE_RE = /^\/mnt\/([a-zA-Z])(?:\/(.*))?$/i;

export function normalizeMntPath(raw: string): string {
  if (!WSL_DRIVE_MNT_RE.test(raw)) return raw;
  return raw.replace(WSL_DRIVE_MNT_CAPTURE_RE, (_match: string, drive: string, rest?: string) => `${drive.toUpperCase()}:/${rest ?? ''}`);
}

export function normalizeMntPathForHost(raw: string): string {
  return process.platform === 'win32' && WSL_DRIVE_MNT_RE.test(raw) ? normalizeMntPath(raw) : raw;
}

export function preserveQuotes(original: string, updated: string): string {
  if (original.startsWith('"') && original.endsWith('"')) return `"${updated}"`;
  if (original.startsWith("'") && original.endsWith("'")) return `'${updated}'`;
  return updated;
}

export function logPathHeal(hint: string, action: string): void {
  console.error(`\n${ANSI_WARN}   💡 AGENT HINT: ${sanitizeBannerToken(hint)}${ANSI_RESET}`);
  console.error(`${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: ${sanitizeBannerToken(action)}${ANSI_RESET}`);
}

function isIgnorablePathProbeError(err: unknown): boolean {
  const code = err !== null && typeof err === 'object' && 'code' in err ? err.code : undefined;
  return code === 'ENOENT' || code === 'ENOTDIR' || code === 'ENAMETOOLONG' || code === 'EINVAL' || code === 'EACCES';
}

export function isRepositoryRoot(dir: string, cache?: PathProbeCache): boolean {
  return statPathKind(path.join(dir, '.git'), cache) !== null || statPathKind(path.join(dir, '.agents'), cache) !== null;
}

export function isFileSystemRoot(dir: string): boolean {
  return path.dirname(dir) === dir;
}

export function formatHealedPath(originalArg: string, candidatePath: string, cwd: string, isWslPath: boolean): string {
  const rawPath = originalArg.replace(/^['"]|['"]$/g, '');
  let formatted: string;
  if (isWslPath) {
    formatted = convertToWslPath(candidatePath);
  } else if (path.isAbsolute(rawPath)) {
    formatted = candidatePath;
    if (rawPath.includes('/') && !rawPath.includes('\\')) formatted = formatted.replace(/\\/g, '/');
  } else {
    formatted = path.relative(cwd, candidatePath);
    if (formatted.length === 0) formatted = '.';
    if (rawPath.includes('/') || !rawPath.includes('\\')) formatted = formatted.replace(/\\/g, '/');
    // [INVARIANT]: Never emit a leading-hyphen relative path (e.g. `-delete`, `--pre`) that downstream CLIs would parse as a flag.
    if (formatted.startsWith('-')) formatted = `${rawPath.includes('\\') && !rawPath.includes('/') ? '.\\' : './'}${formatted}`;
  }
  return preserveQuotes(originalArg, formatted);
}

const JOINED_PATH_EXT_RE = /\.[a-zA-Z0-9]{1,8}$/;

function isJoinedPathToken(token: string, cwd: string, cache?: PathProbeCache): { pathLike: boolean; exists: boolean } {
  if (token.length === 0 || token.startsWith('-') || hasUnsafeWin32PathSyntax(token)) return { pathLike: false, exists: false };
  const hostToken = WSL_DRIVE_MNT_RE.test(token) ? normalizeMntPathForHost(token) : token;
  let exists = false;
  try {
    const resolved = path.isAbsolute(hostToken) ? path.normalize(hostToken) : path.resolve(cwd, hostToken);
    exists = statPathKind(resolved, cache) !== null;
  } catch (err: unknown) {
    if (!isIgnorablePathProbeError(err)) console.error(`⚠️ Joined token probe warning (${sanitizeBannerToken(token)}): ${sanitizeBannerToken(err instanceof Error ? err.message : String(err))}`);
  }
  const hasPathShape = exists || token.includes('/') || token.includes('\\') || JOINED_PATH_EXT_RE.test(token);
  return { pathLike: hasPathShape, exists };
}

const EDGE_QUOTE_RE = /^['"]|['"]$/g;
const ANY_WS_RE = /\s/;
const WS_SPLIT_RE = /\s+/;

/**
 * [INTENT]: Split a single non-existent or pre-stat whitespace-separated multi-target argument (e.g. `"a.ts b.ts c.ts"`)
 * into individual path arguments when all tokens look path-like and at least two resolve on disk.
 */
export function splitJoinedFileArg(arg: string, cwd: string, cache?: PathProbeCache): string[] | null {
  if (!arg.includes(' ') && !arg.includes('\t')) return null;
  const raw = arg.replace(EDGE_QUOTE_RE, '').trim();
  if (!ANY_WS_RE.test(raw) || raw.includes('\n') || raw.includes('\r')) return null;
  const parts = raw.split(WS_SPLIT_RE).filter(Boolean);
  if (parts.length < 2) return null;
  let existingCount = 0;
  for (const part of parts) {
    const info = isJoinedPathToken(part, cwd, cache);
    if (!info.pathLike) return null;
    if (info.exists) existingCount += 1;
  }
  return existingCount >= 2 ? parts : null;
}
