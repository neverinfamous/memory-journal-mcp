/**
 * Lightweight standalone `--query-runs-stdin-json` reader for `dist/cli/commands/audit-trust.js`.
 *
 * [BOUNDARY] Zero ONNX, Commander, or MCP SDK imports so Bun/external CLI orchestrators
 * can query latest `audit_runs` + `projectRegistry` metadata across
 * multiple registered workspaces in a single Node SQLCipher subprocess.
 */

import * as fs from 'node:fs'
import * as path from 'node:path'
import type { AuditFindingCounts, AuditRunOutcome } from '../../database/core/audit-runs-interfaces.js'
import { DatabaseAdapter } from '../../database/sqlite-adapter/database-adapter.js'
import { ValidationError } from '../../types/errors.js'
import type { ProjectRegistryEntry } from '../../types/index.js'
import { AUDIT_PROFILE_SLUG_RE } from '../../utils/audit-profile-guards.js'
import { formatHandlerError } from '../../utils/error-helpers.js'
import { logger } from '../../utils/logger.js'
import { readCachedConfigObject } from '../../utils/registry-config-file.js'
import { createNullProtoRecord, isRecord } from '../../utils/type-guards.js'
import { isForbiddenProjectKey, PROJECT_KEY_CONTROL_CHAR_RE } from '../../utils/project-registry-guards.js'
import { findCanonicalRegistryKey } from '../../utils/workspace-registry-match.js'
import { defaultDbPath } from '../default-paths.js'
import {
    discoverDefaultConfigPath,
    hasSymlinkAncestorSync,
    isSafeCliPath,
    normalizeAuditProjectRegistry,
    parseEnvProjectRegistry,
    readBoundedStdin,
    withScopedSqlCipherEnv,
} from './audit-trust-env.js'
import { formatCliError, stripAnsiAndControlChars } from './cli-output.js'

const MAX_QUERY_WORKSPACES = 64
const MAX_CLI_PATH_LENGTH = 4096

function assertSafeRawQueryString(value: string, label: string, maxLen: number): string {
    if (value.length > maxLen || PROJECT_KEY_CONTROL_CHAR_RE.test(value)) {
        if (label === 'audit_kind' || label === 'auditKind') {
            const safeVal = stripAnsiAndControlChars(value, { preserveNewlines: false }).slice(0, 64)
            throw new ValidationError(`Invalid ${label} '${safeVal}'.`)
        }
        throw new ValidationError(`Unsafe ${label} rejected.`)
    }
    return value.trim()
}

function readSafeOptionalDbPath(value: unknown, label: string): string | undefined {
    if (typeof value !== 'string') return undefined
    if (value.length > MAX_CLI_PATH_LENGTH || PROJECT_KEY_CONTROL_CHAR_RE.test(value)) {
        throw new ValidationError(`Unsafe ${label} rejected.`)
    }
    if (value.trim() === '') return undefined
    if (value === ':memory:') {
        throw new ValidationError(`${label} requires an on-disk SQLite file (':memory:' is not supported).`)
    }
    if (!isSafeCliPath(value)) {
        throw new ValidationError(`Unsafe ${label} rejected.`)
    }
    return value.trim()
}

export interface QueryRunsLatestSummary {
    id: number
    head_sha: string
    outcome: AuditRunOutcome
    pass_count: number
    open_counts: AuditFindingCounts
    scope_paths: string[]
    audited_at: string
}

export interface QueryRunsWorkspaceSummary {
    registered: boolean
    project_number: number | null
    path: string | null
    audit_profile: readonly string[] | null
    audit_matchers: Readonly<Record<string, readonly string[]>> | null
    latest_run: QueryRunsLatestSummary | null
}

export interface QueryRunsResponse {
    success: true
    audit_kind: string
    workspaces: Record<string, QueryRunsWorkspaceSummary>
}

interface ParsedQueryRunsInput {
    cwd: string
    configPath?: string
    workspaces: string[]
    auditKind: string
    fullScopeOnly: boolean
}

const QUERY_ALLOWED_KEYS = new Set([
    'cwd',
    'config_path',
    'configPath',
    'workspaces',
    'audit_kind',
    'auditKind',
    'full_scope_only',
    'fullScopeOnly',
])

function readOptionalPairString(
    raw: Record<string, unknown>,
    snakeKey: string,
    camelKey: string,
    maxLen: number
): string | undefined {
    const snakeVal = raw[snakeKey]
    const camelVal = raw[camelKey]
    if (snakeVal !== undefined && typeof snakeVal !== 'string') {
        throw new ValidationError(`${snakeKey} must be a string.`)
    }
    if (camelVal !== undefined && typeof camelVal !== 'string') {
        throw new ValidationError(`${camelKey} must be a string.`)
    }
    const trimmedSnake = snakeVal !== undefined ? assertSafeRawQueryString(snakeVal, snakeKey, maxLen) : undefined
    const trimmedCamel = camelVal !== undefined ? assertSafeRawQueryString(camelVal, camelKey, maxLen) : undefined
    if (trimmedSnake !== undefined && trimmedCamel !== undefined && trimmedSnake !== trimmedCamel) {
        throw new ValidationError(`Conflicting ${snakeKey} and ${camelKey} values.`)
    }
    return trimmedSnake ?? trimmedCamel
}

function parseOptionalFullScopeOnly(raw: Record<string, unknown>): boolean {
    const snakeFull = raw['full_scope_only']
    const camelFull = raw['fullScopeOnly']
    if (snakeFull !== undefined && typeof snakeFull !== 'boolean') {
        throw new ValidationError('full_scope_only must be a boolean.')
    }
    if (camelFull !== undefined && typeof camelFull !== 'boolean') {
        throw new ValidationError('fullScopeOnly must be a boolean.')
    }
    if (snakeFull !== undefined && camelFull !== undefined && snakeFull !== camelFull) {
        throw new ValidationError('Conflicting full_scope_only and fullScopeOnly values.')
    }
    return snakeFull ?? camelFull ?? false
}

function buildWorkspaceFullScopes(
    resolvedPairs: readonly { entry: ProjectRegistryEntry | undefined; effectiveWs: string }[],
    auditKind: string
): Map<string, readonly string[]> {
    const map = new Map<string, readonly string[]>()
    for (const { entry, effectiveWs } of resolvedPairs) {
        const matchers = entry?.audit_matchers
        if (matchers === undefined || !Object.hasOwn(matchers, auditKind)) continue
        const rawPrefixes = matchers[auditKind]
        if (rawPrefixes === undefined || rawPrefixes.length === 0) continue
        const normalized = rawPrefixes
            .map((p) => p.replace(/\\/g, '/').replace(/\/+$/, ''))
            .filter((p) => p.length > 0)
        if (normalized.length > 0) map.set(effectiveWs, normalized)
    }
    return map
}

function parseQueryRunsInput(raw: unknown): ParsedQueryRunsInput {
    if (!isRecord(raw)) throw new ValidationError('Query payload must be a JSON object.')
    for (const key of Object.keys(raw)) {
        if (!QUERY_ALLOWED_KEYS.has(key)) {
            const safeKey = stripAnsiAndControlChars(key, { preserveNewlines: false }).slice(0, 200)
            throw new ValidationError(`Unknown query payload key '${safeKey}'.`)
        }
    }
    if (raw['cwd'] !== undefined && typeof raw['cwd'] !== 'string') {
        throw new ValidationError('cwd must be a string.')
    }
    const rawCwdInput = typeof raw['cwd'] === 'string' ? raw['cwd'] : process.cwd()
    if (
        rawCwdInput.length > MAX_CLI_PATH_LENGTH ||
        PROJECT_KEY_CONTROL_CHAR_RE.test(rawCwdInput) ||
        !isSafeCliPath(rawCwdInput)
    ) {
        throw new ValidationError('Unsafe cwd rejected.')
    }
    const rawCwd = rawCwdInput.trim()
    if (rawCwd.length === 0) throw new ValidationError('Unsafe cwd rejected.')
    const snakeCfg = raw['config_path']
    const camelCfg = raw['configPath']
    if (snakeCfg !== undefined && typeof snakeCfg !== 'string') {
        throw new ValidationError('config_path must be a string.')
    }
    if (camelCfg !== undefined && typeof camelCfg !== 'string') {
        throw new ValidationError('configPath must be a string.')
    }
    for (const candidate of [snakeCfg, camelCfg]) {
        if (
            candidate !== undefined &&
            (candidate.length > MAX_CLI_PATH_LENGTH ||
                PROJECT_KEY_CONTROL_CHAR_RE.test(candidate) ||
                !isSafeCliPath(candidate))
        ) {
            throw new ValidationError('Unsafe config_path rejected.')
        }
    }
    if (
        snakeCfg !== undefined &&
        camelCfg !== undefined &&
        snakeCfg.trim() !== camelCfg.trim()
    ) {
        throw new ValidationError('Conflicting config_path and configPath values.')
    }
    const rawCfgInput = snakeCfg ?? camelCfg
    let rawCfg: string | undefined
    if (rawCfgInput !== undefined) {
        rawCfg = rawCfgInput.trim()
        if (rawCfg.length === 0) throw new ValidationError('Unsafe config_path rejected.')
    }
    const rawKind = readOptionalPairString(raw, 'audit_kind', 'auditKind', 64) ?? 'test-audit'
    if (!AUDIT_PROFILE_SLUG_RE.test(rawKind)) {
        throw new ValidationError(`Invalid audit_kind '${rawKind}'.`)
    }
    const workspaces: string[] = []
    if (raw['workspaces'] !== undefined) {
        if (!Array.isArray(raw['workspaces']) || raw['workspaces'].length > MAX_QUERY_WORKSPACES) {
            throw new ValidationError(`workspaces must be an array of at most ${String(MAX_QUERY_WORKSPACES)} names.`)
        }
        for (const item of raw['workspaces']) {
            if (typeof item !== 'string') {
                throw new ValidationError('Each workspace name must be a non-empty string (<= 255 chars).')
            }
            const trimmed = assertSafeRawQueryString(item, 'workspace name', 255)
            if (trimmed === '' || trimmed === '*' || isForbiddenProjectKey(item) || isForbiddenProjectKey(trimmed)) {
                throw new ValidationError('Forbidden workspace name.')
            }
            workspaces.push(trimmed)
        }
    }
    return {
        cwd: rawCwd,
        ...(rawCfg !== undefined ? { configPath: rawCfg } : {}),
        workspaces,
        auditKind: rawKind,
        fullScopeOnly: parseOptionalFullScopeOnly(raw),
    }
}

function resolveQueryDbAndRegistry(
    cwd: string,
    configPath?: string,
    env: NodeJS.ProcessEnv = process.env
): { dbPath: string; registry: Record<string, ProjectRegistryEntry> | undefined } {
    const hasExplicitConfig = configPath !== undefined
    const resolvedConfigFile = hasExplicitConfig ? path.resolve(cwd, configPath) : discoverDefaultConfigPath(cwd, env)
    if (!isSafeCliPath(resolvedConfigFile) || hasSymlinkAncestorSync(resolvedConfigFile)) {
        throw new ValidationError('Unsafe resolved config path rejected.')
    }
    let configObj: Record<string, unknown> | undefined
    try {
        configObj = readCachedConfigObject(resolvedConfigFile)
    } catch (err: unknown) {
        throw new ValidationError(`Failed to read config file: ${formatCliError(err)}`)
    }
    // [INVARIANT] readCachedConfigObject returns undefined on ENOENT; fail closed for explicit configs.
    if (hasExplicitConfig && configObj === undefined) {
        throw new ValidationError(`Config file not found: '${resolvedConfigFile}'.`)
    }
    const rawCfgDb =
        readSafeOptionalDbPath(configObj?.['db'], 'database path') ??
        readSafeOptionalDbPath(configObj?.['database'], 'database path') ??
        readSafeOptionalDbPath(configObj?.['dbPath'], 'database path')
    const hasExplicitCfgDb = hasExplicitConfig && rawCfgDb !== undefined
    const nonEmptyEnvDb = hasExplicitCfgDb ? undefined : readSafeOptionalDbPath(env['DB_PATH'], 'DB_PATH')
    const fromConfig = rawCfgDb !== undefined && (hasExplicitConfig || nonEmptyEnvDb === undefined)
    const rawCandidateDb = fromConfig ? rawCfgDb : (nonEmptyEnvDb ?? defaultDbPath)
    if (!isSafeCliPath(rawCandidateDb)) throw new ValidationError('Unsafe database path rejected.')
    const candidateDb = fromConfig
        ? path.isAbsolute(rawCandidateDb)
            ? rawCandidateDb
            : path.resolve(path.dirname(resolvedConfigFile), rawCandidateDb)
        : path.resolve(cwd, rawCandidateDb)
    if (!isSafeCliPath(candidateDb) || hasSymlinkAncestorSync(candidateDb)) {
        throw new ValidationError('Unsafe resolved database path rejected.')
    }
    const dbStat = fs.lstatSync(candidateDb, { throwIfNoEntry: false })
    if (dbStat === undefined || dbStat.isSymbolicLink() || !dbStat.isFile()) {
        throw new ValidationError(`Database file not found or unsafe: '${candidateDb}'.`)
    }
    const rawReg =
        (!hasExplicitConfig ? parseEnvProjectRegistry(env) : undefined) ??
        (isRecord(configObj?.['projectRegistry']) ? configObj['projectRegistry'] : undefined)
    return { dbPath: candidateDb, registry: normalizeAuditProjectRegistry(rawReg) }
}

function formatQueryError(err: unknown): ReturnType<typeof formatHandlerError> {
    const formatted = formatHandlerError(err)
    return {
        ...formatted,
        error: stripAnsiAndControlChars(formatted.error, { preserveNewlines: true }),
        ...(typeof formatted.suggestion === 'string'
            ? { suggestion: stripAnsiAndControlChars(formatted.suggestion, { preserveNewlines: true }) }
            : {}),
    }
}

export async function queryAuditRunsFromPayload(
    raw: unknown,
    env: NodeJS.ProcessEnv = process.env
): Promise<QueryRunsResponse | ReturnType<typeof formatHandlerError>> {
    const prevLevel = logger.getLevel()
    logger.setLevel('error')
    try {
        const parsed = parseQueryRunsInput(raw)
        const { dbPath, registry } = resolveQueryDbAndRegistry(parsed.cwd, parsed.configPath, env)
        const targetWorkspaces =
            parsed.workspaces.length > 0 ? parsed.workspaces : Object.keys(registry ?? {})
        const db = new DatabaseAdapter(dbPath)
        try {
            const restoreCipherEnv = withScopedSqlCipherEnv(dbPath, parsed.cwd, env)
            try {
                await db.initialize()
            } finally {
                restoreCipherEnv()
            }
            const resolvedPairs = targetWorkspaces.map((ws) => {
                const canonicalKey =
                    registry !== undefined ? findCanonicalRegistryKey(ws, registry) : undefined
                const entry =
                    canonicalKey !== undefined && registry !== undefined ? registry[canonicalKey] : undefined
                return { ws, entry, effectiveWs: canonicalKey ?? ws }
            })
            const latestByWs = db.getLatestAuditRunsByWorkspaces(
                parsed.auditKind,
                resolvedPairs.map((p) => p.effectiveWs),
                parsed.fullScopeOnly
                    ? { fullScopeOnly: true, workspaceFullScopes: buildWorkspaceFullScopes(resolvedPairs, parsed.auditKind) }
                    : undefined
            )
            const workspacesOut = createNullProtoRecord<QueryRunsWorkspaceSummary>()
            for (const { ws, entry, effectiveWs } of resolvedPairs) {
                const latest = latestByWs.get(effectiveWs)
                workspacesOut[ws] = {
                    registered: entry !== undefined,
                    project_number: entry?.project_number ?? null,
                    path: entry?.path !== undefined && entry.path.trim() !== '' ? entry.path : null,
                    audit_profile: entry?.audit_profile ?? null,
                    audit_matchers: entry?.audit_matchers ?? null,
                    latest_run:
                        latest !== undefined
                            ? {
                                  id: latest.id,
                                  head_sha: latest.headSha,
                                  outcome: latest.outcome,
                                  pass_count: latest.passCount,
                                  open_counts: latest.openCounts,
                                  scope_paths: latest.scopePaths,
                                  audited_at: latest.auditedAt,
                              }
                            : null,
                }
            }
            return {
                success: true,
                audit_kind: parsed.auditKind,
                workspaces: workspacesOut,
            }
        } finally {
            db.close()
        }
    } catch (err: unknown) {
        return formatQueryError(err)
    } finally {
        logger.setLevel(prevLevel)
    }
}

export async function runQueryRunsStdinJsonCli(): Promise<void> {
    try {
        const raw = await readBoundedStdin()
        const parsedJson: unknown = JSON.parse(raw)
        const res = await queryAuditRunsFromPayload(parsedJson)
        process.stdout.write(`${JSON.stringify(res)}\n`)
        if (!res.success) process.exitCode = 1
    } catch (err: unknown) {
        process.stdout.write(`${JSON.stringify(formatQueryError(err))}\n`)
        process.exitCode = 1
    }
}
