// @ts-nocheck
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parse as parseYaml } from 'yaml';
import { z } from 'zod';
import { assertSafeCliPath, readBoundedFdUtf8, redactSensitiveText, tryRealpath } from './commit-security.js';

const FORBIDDEN_REGISTRY_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
  '*',
]);

const AUDIT_PROFILE_SLUG_RE = /^[a-z][a-z0-9-]{1,63}$/;

function isSafeRegistryPath(val: string): boolean {
  try {
    assertSafeCliPath(val, 'projectRegistry.path');
    return true;
  } catch {
    return false;
  }
}

const projectRegistryEntrySchema = z.object({
  path: z.string().trim().min(1).refine(isSafeRegistryPath, { message: 'Unsafe projectRegistry path' }),
  project_number: z
    .number()
    .int()
    .positive()
    .refine((n) => Number.isSafeInteger(n))
    .optional(),
  audit_profile: z
    .array(z.string().trim().toLowerCase().regex(AUDIT_PROFILE_SLUG_RE))
    .min(1)
    .max(32)
    .transform((arr) => Array.from(new Set(arr)))
    .optional(),
});

export type ProjectRegistryEntry = z.infer<typeof projectRegistryEntrySchema>;
export type ProjectRegistry = Record<string, ProjectRegistryEntry>;

export interface NormalizedRegistryEntry {
  workspaceId: string;
  normalizedPath: string;
  canonicalNormalizedPath?: string;
  projectNumber?: number;
  auditProfile?: readonly string[];
}

interface CachedConfigEntry {
  mtimeMs: number;
  size: number;
  configDir: string;
  projectRegistry: ProjectRegistry | undefined;
  normalizedEntries: readonly NormalizedRegistryEntry[] | undefined;
}

const MAX_CONFIG_CACHE_ENTRIES = 16;
const configCache = new Map<string, CachedConfigEntry>();
const WIN32_DRIVE_PATH_RE = /^[a-zA-Z]:[\\/]/;

export function normalizeRegistryPath(targetPath: string, baseDir?: string): string {
  const isWinDrive = WIN32_DRIVE_PATH_RE.test(targetPath);
  const isWinSyntax = process.platform === 'win32' || isWinDrive;
  const resolved = isWinDrive
    ? path.win32.resolve(targetPath)
    : baseDir !== undefined && !path.isAbsolute(targetPath)
      ? path.resolve(baseDir, targetPath)
      : path.resolve(targetPath);
  const slashed = resolved.replace(/\\/g, '/').replace(/\/+$/, '');
  return isWinSyntax ? slashed.toLowerCase() : slashed;
}

function normalizeRegistryEntryPaths(
  rawEntryPath: string,
  configDir: string
): { normalizedPath: string; canonicalNormalizedPath?: string } {
  const isCrossOsWinPath = process.platform !== 'win32' && WIN32_DRIVE_PATH_RE.test(rawEntryPath);
  const absPath = isCrossOsWinPath
    ? path.win32.resolve(rawEntryPath)
    : path.isAbsolute(rawEntryPath)
      ? path.resolve(rawEntryPath)
      : path.resolve(configDir, rawEntryPath);
  const normalizedPath = normalizeRegistryPath(absPath);
  if (isCrossOsWinPath) {
    return { normalizedPath };
  }
  const realPath = tryRealpath(absPath);
  if (realPath === null) {
    return { normalizedPath };
  }
  const canonicalNormalizedPath = normalizeRegistryPath(realPath);
  return canonicalNormalizedPath !== normalizedPath
    ? { normalizedPath, canonicalNormalizedPath }
    : { normalizedPath };
}

const YAML_CONFIG_EXT_RE = /\.ya?ml$/i;

function getGlobalDefaultConfigCandidates(): string[] {
  const home = os.homedir();
  return [
    path.join(home, '.gemini', 'config', 'memory-journal.config.json'),
    path.join(home, '.gemini', 'config', 'memory-journal.config.yaml'),
    path.join(home, '.memory-journal', 'config.json'),
  ];
}

function getLocalConfigCandidates(cwd: string): string[] {
  const resolvedCwd = path.resolve(cwd);
  return [
    path.join(resolvedCwd, 'memory-journal.config.yaml'),
    path.join(resolvedCwd, 'memory-journal.config.yml'),
    path.join(resolvedCwd, 'memory-journal.config.json'),
  ];
}

function resolveDefaultConfigWithStat(cwd?: string): { path: string; stats?: fs.Stats | undefined } {
  const envConfig = process.env['MEMORY_JOURNAL_CONFIG'];
  if (envConfig !== undefined && envConfig.trim().length > 0) {
    return { path: path.resolve(envConfig.trim()) };
  }
  const candidates = [
    ...(cwd !== undefined && cwd.trim().length > 0 ? getLocalConfigCandidates(cwd) : []),
    ...getGlobalDefaultConfigCandidates(),
  ];
  for (const candidate of candidates) {
    const stats = fs.lstatSync(candidate, { throwIfNoEntry: false });
    if (stats !== undefined) {
      return { path: candidate, stats };
    }
  }
  return { path: path.join(os.homedir(), '.gemini', 'config', 'memory-journal.config.json') };
}

export function getDefaultConfigPath(cwd?: string): string {
  return resolveDefaultConfigWithStat(cwd).path;
}

function sanitizeProjectRegistry(raw: unknown, configPath: string): ProjectRegistry | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    console.warn(`⚠️ Ignoring malformed projectRegistry in ${configPath}: expected a JSON object.`);
    return undefined;
  }
  const clean: ProjectRegistry = {};
  Object.setPrototypeOf(clean, null);
  const skippedKeys: string[] = [];
  for (const [workspaceId, value] of Object.entries(raw)) {
    if (workspaceId.trim().length === 0 || FORBIDDEN_REGISTRY_KEYS.has(workspaceId)) {
      skippedKeys.push(workspaceId);
      continue;
    }
    const parsed = projectRegistryEntrySchema.safeParse(value);
    if (parsed.success) {
      clean[workspaceId] = parsed.data;
    } else {
      skippedKeys.push(workspaceId);
    }
  }
  if (skippedKeys.length > 0) {
    const safeKeys = skippedKeys.map((k) => JSON.stringify(k.replace(/\p{Cc}/gu, ' '))).join(', ');
    console.warn(`⚠️ Skipped malformed projectRegistry entry(s) in ${configPath}: ${safeKeys}`);
  }
  return Object.keys(clean).length > 0 ? clean : undefined;
}

const MAX_CONFIG_FILE_BYTES = 5 * 1024 * 1024;
let cachedEnvRegistryRaw: string | undefined;
let cachedEnvRegistryEntry: CachedConfigEntry | undefined;

function buildNormalizedEntries(
  projectRegistry: ProjectRegistry | undefined,
  baseDir: string
): readonly NormalizedRegistryEntry[] | undefined {
  if (projectRegistry === undefined) return undefined;
  return Object.entries(projectRegistry).map(([workspaceId, entry]) => {
    const paths = normalizeRegistryEntryPaths(entry.path, baseDir);
    return {
      workspaceId,
      normalizedPath: paths.normalizedPath,
      ...(paths.canonicalNormalizedPath !== undefined
        ? { canonicalNormalizedPath: paths.canonicalNormalizedPath }
        : {}),
      ...(entry.project_number !== undefined ? { projectNumber: entry.project_number } : {}),
      ...(entry.audit_profile !== undefined ? { auditProfile: entry.audit_profile } : {}),
    };
  });
}

function readEnvProjectRegistryEntry(cwd?: string): CachedConfigEntry | undefined {
  const rawEnv = process.env['PROJECT_REGISTRY'];
  if (rawEnv === undefined || rawEnv.trim().length === 0) {
    cachedEnvRegistryRaw = undefined;
    cachedEnvRegistryEntry = undefined;
    return undefined;
  }
  if (rawEnv.length > MAX_CONFIG_FILE_BYTES) {
    console.warn('⚠️ Ignoring PROJECT_REGISTRY env var: exceeds 5 MiB limit.');
    return undefined;
  }
  const baseDir = cwd !== undefined && cwd.trim().length > 0 ? path.resolve(cwd) : process.cwd();
  const cacheKey = `${baseDir}\0${rawEnv}`;
  if (cachedEnvRegistryRaw === cacheKey && cachedEnvRegistryEntry !== undefined) {
    return cachedEnvRegistryEntry;
  }
  try {
    const parsedJson: unknown = JSON.parse(rawEnv);
    const projectRegistry = sanitizeProjectRegistry(parsedJson, 'PROJECT_REGISTRY');
    const entry: CachedConfigEntry = {
      mtimeMs: 0,
      size: rawEnv.length,
      configDir: baseDir,
      projectRegistry,
      normalizedEntries: undefined,
    };
    cachedEnvRegistryRaw = cacheKey;
    cachedEnvRegistryEntry = entry;
    return entry;
  } catch (err: unknown) {
    const rawMsg = err instanceof Error ? err.message : String(err);
    console.warn(`⚠️ Failed to parse PROJECT_REGISTRY env var: ${redactSensitiveText(rawMsg)}`);
    return undefined;
  }
}

// [BOUNDARY]: Static yaml parser enforces maxAliasCount: 25 to block YAML alias-expansion (billion-laughs) DoS in untrusted config files.
function parseConfigText(cleanContent: string, effectiveConfigPath: string): unknown {
  if (YAML_CONFIG_EXT_RE.test(effectiveConfigPath)) {
    return parseYaml(cleanContent, { maxAliasCount: 25 });
  }
  return JSON.parse(cleanContent);
}

export type ConfigPathResolution =
  | { readonly status: 'none' }
  | { readonly status: 'ok'; readonly path: string }
  | { readonly status: 'invalid'; readonly message: string };

// [INVARIANT]: Callers receiving an explicit unsafe configPath must fail closed instead of falling back to ambient PROJECT_REGISTRY or MEMORY_JOURNAL_CONFIG defaults.
export function resolveConfigPathSelection(configPath?: string): ConfigPathResolution {
  const trimmed = configPath?.trim();
  if (trimmed === undefined || trimmed.length === 0) return { status: 'none' };
  const resolved = path.resolve(trimmed);
  try {
    assertSafeCliPath(trimmed, 'config');
    assertSafeCliPath(resolved, 'config');
    return { status: 'ok', path: resolved };
  } catch (err: unknown) {
    const rawMsg = err instanceof Error ? err.message : String(err);
    const message = redactSensitiveText(rawMsg);
    console.warn(`⚠️ Ignoring unsafe memory-journal config path: ${message}`);
    return { status: 'invalid', message };
  }
}

export function resolveSafeConfigPath(configPath?: string): string | undefined {
  const selection = resolveConfigPathSelection(configPath);
  return selection.status === 'ok' ? selection.path : undefined;
}

function extractRawProjectRegistry(parsedJson: unknown, effectiveConfigPath: string): unknown {
  if (parsedJson === null || typeof parsedJson !== 'object' || Array.isArray(parsedJson)) {
    console.warn(
      `⚠️ Ignoring malformed memory-journal config at ${effectiveConfigPath}: expected a top-level object.`
    );
    return undefined;
  }
  return Object.hasOwn(parsedJson, 'projectRegistry') && 'projectRegistry' in parsedJson
    ? parsedJson.projectRegistry
    : undefined;
}

// [INVARIANT]: 5-tier config precedence across readCachedConfigEntry/getDefaultConfigPath: configPath > PROJECT_REGISTRY > MEMORY_JOURNAL_CONFIG > repo-local cwd > global defaults.
function readCachedConfigEntry(configPath?: string, cwd?: string): CachedConfigEntry | undefined {
  const trimmedConfigPath = configPath?.trim();
  const hasExplicitConfigPath = trimmedConfigPath !== undefined && trimmedConfigPath.length > 0;
  if (!hasExplicitConfigPath) {
    const envEntry = readEnvProjectRegistryEntry(cwd);
    if (envEntry?.projectRegistry !== undefined) {
      return envEntry;
    }
  }
  const resolvedDefault = hasExplicitConfigPath ? undefined : resolveDefaultConfigWithStat(cwd);
  const rawEnvConfig = !hasExplicitConfigPath ? process.env['MEMORY_JOURNAL_CONFIG']?.trim() : undefined;
  const effectiveConfigPath = hasExplicitConfigPath
    ? path.resolve(trimmedConfigPath)
    : (resolvedDefault?.path ?? getDefaultConfigPath(cwd));

  try {
    if (hasExplicitConfigPath) {
      assertSafeCliPath(trimmedConfigPath, 'config');
    } else if (rawEnvConfig !== undefined && rawEnvConfig.length > 0) {
      assertSafeCliPath(rawEnvConfig, 'config');
    }
    assertSafeCliPath(effectiveConfigPath, 'config');
  } catch (err: unknown) {
    configCache.delete(effectiveConfigPath);
    const rawMsg = err instanceof Error ? err.message : String(err);
    console.warn(`⚠️ Ignoring unsafe memory-journal config path: ${redactSensitiveText(rawMsg)}`);
    return undefined;
  }

  const stats = resolvedDefault?.stats ?? fs.lstatSync(effectiveConfigPath, { throwIfNoEntry: false });
  if (stats === undefined || stats.isSymbolicLink() || !stats.isFile() || stats.size > MAX_CONFIG_FILE_BYTES) {
    if (stats !== undefined && (stats.isSymbolicLink() || stats.size > MAX_CONFIG_FILE_BYTES)) {
      console.warn(
        `⚠️ Ignoring unsafe memory-journal config at ${effectiveConfigPath} (symlink or exceeds 5 MiB limit).`
      );
    }
    configCache.delete(effectiveConfigPath);
    return undefined;
  }

  const cached = configCache.get(effectiveConfigPath);
  if (cached !== undefined && cached.mtimeMs === stats.mtimeMs && cached.size === stats.size) {
    return cached;
  }

  try {
    const rawContent = readBoundedFdUtf8(effectiveConfigPath, stats, MAX_CONFIG_FILE_BYTES);
    const cleanContent = rawContent.charCodeAt(0) === 0xfeff ? rawContent.slice(1) : rawContent;
    const parsedJson: unknown = parseConfigText(cleanContent, effectiveConfigPath);
    const rawRegistry = extractRawProjectRegistry(parsedJson, effectiveConfigPath);
    const projectRegistry = sanitizeProjectRegistry(rawRegistry, effectiveConfigPath);
    const configDir = path.dirname(effectiveConfigPath);
    if (configCache.size >= MAX_CONFIG_CACHE_ENTRIES && !configCache.has(effectiveConfigPath)) {
      const oldestKey = configCache.keys().next().value;
      if (oldestKey !== undefined) {
        configCache.delete(oldestKey);
      }
    }
    const entry: CachedConfigEntry = {
      mtimeMs: stats.mtimeMs,
      size: stats.size,
      configDir,
      projectRegistry,
      normalizedEntries: undefined,
    };
    configCache.set(effectiveConfigPath, entry);
    return entry;
  } catch (err: unknown) {
    configCache.delete(effectiveConfigPath);
    const rawMsg = err instanceof Error ? err.message : String(err);
    console.warn(
      `⚠️ Failed to parse memory-journal config at ${effectiveConfigPath}: ${redactSensitiveText(rawMsg)}`
    );
    return undefined;
  }
}

/**
 * [INTENT]: Memoized config loader keyed by `(effectiveConfigPath, mtimeMs, size)` so a single
 * commit does not repeatedly read, parse, and Zod-validate `memory-journal.config.{json,yaml,yml}`.
 * Deliberately omits `cwd` local config discovery so untrusted repositories cannot hijack CLI binary resolution.
 */
export function readMemoryJournalRegistry(configPath?: string): ProjectRegistry | undefined {
  return readCachedConfigEntry(configPath)?.projectRegistry;
}

export function readMemoryJournalRegistryWithDir(
  configPath?: string
): { readonly registry: ProjectRegistry; readonly configDir: string } | undefined {
  const entry = readCachedConfigEntry(configPath);
  if (entry?.projectRegistry === undefined) {
    return undefined;
  }
  return { registry: entry.projectRegistry, configDir: entry.configDir };
}

export function readNormalizedMemoryJournalRegistry(
  configPath?: string,
  cwd?: string
): readonly NormalizedRegistryEntry[] | undefined {
  const entry = readCachedConfigEntry(configPath, cwd);
  if (entry?.projectRegistry === undefined) {
    return undefined;
  }
  if (entry.normalizedEntries === undefined) {
    entry.normalizedEntries = buildNormalizedEntries(entry.projectRegistry, entry.configDir);
  }
  return entry.normalizedEntries;
}
