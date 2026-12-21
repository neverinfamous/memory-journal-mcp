/**
 * Lightweight standalone `--query-runs-stdin-json` reader for `dist/cli/commands/audit-trust.js`.
 *
 * [BOUNDARY] Zero ONNX, Commander, or MCP SDK imports so Bun/external CLI orchestrators
 * (`run-delta-tests.ts`) can query latest `audit_runs` + `projectRegistry` metadata across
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
import { parseAuditMatchersRecord, parseAuditProfileArray } from '../../utils/project-registry-guards.js'
import { readCachedConfigObject } from '../../utils/registry-config-file.js'
import { createNullProtoRecord, isRecord } from '../../utils/type-guards.js'
import { findCanonicalRegistryKey } from '../../utils/workspace-registry-match.js'
import { defaultDbPath } from '../default-paths.js'
import {
    discoverDefaultConfigPath,
    hasSymlinkAncestorSync,
    isSafeCliPath,
    parseEnvProjectRegistry,
    readBoundedStdin,
    withScopedSqlCipherEnv,
} from './audit-trust-env.js'

const MAX_QUERY_WORKSPACES = 64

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
}

const QUERY_ALLOWED_KEYS = new Set(['cwd', 'config_path', 'configPath', 'workspaces', 'audit_kind', 'auditKind'])

function buildCleanRegistry(
    rawReg: Record<string, unknown> | undefined
): Record<string, ProjectRegistryEntry> | undefined {
    if (rawReg === undefined) return undefined
    const clean = createNullProtoRecord<ProjectRegistryEntry>()
    for (const [k, v] of Object.entries(rawReg)) {
        if (k === '__proto__' || k === 'constructor' || k === 'prototype' || !isRecord(v)) continue
        const prof = parseAuditProfileArray(v['audit_profile'])
        const matchers = parseAuditMatchersRecord(v['audit_matchers'])
        clean[k] = {
            path: typeof v['path'] === 'string' ? v['path'] : '',
            ...(typeof v['project_number'] === 'number' ? { project_number: v['project_number'] } : {}),
            ...(prof !== undefined ? { audit_profile: prof } : {}),
            ...(matchers !== undefined ? { audit_matchers: matchers } : {}),
        }
    }
    return clean
}

const FORBIDDEN_WORKSPACE_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

function readOptionalPairString(
    raw: Record<string, unknown>,
    snakeKey: string,
    camelKey: string
): string | undefined {
    const snakeVal = raw[snakeKey]
    const camelVal = raw[camelKey]
    if (snakeVal !== undefined && typeof snakeVal !== 'string') {
        throw new ValidationError(`${snakeKey} must be a string.`)
    }
    if (camelVal !== undefined && typeof camelVal !== 'string') {
        throw new ValidationError(`${camelKey} must be a string.`)
    }
    const trimmedSnake = snakeVal?.trim()
    const trimmedCamel = camelVal?.trim()
    if (trimmedSnake !== undefined && trimmedCamel !== undefined && trimmedSnake !== trimmedCamel) {
        throw new ValidationError(`Conflicting ${snakeKey} and ${camelKey} values.`)
    }
    return trimmedSnake ?? trimmedCamel
}

function parseQueryRunsInput(raw: unknown): ParsedQueryRunsInput {
    if (!isRecord(raw)) throw new ValidationError('Query payload must be a JSON object.')
    for (const key of Object.keys(raw)) {
        if (!QUERY_ALLOWED_KEYS.has(key)) throw new ValidationError(`Unknown query payload key '${key}'.`)
    }
    if (raw['cwd'] !== undefined && typeof raw['cwd'] !== 'string') {
        throw new ValidationError('cwd must be a string.')
    }
    const rawCwd = typeof raw['cwd'] === 'string' ? raw['cwd'].trim() : process.cwd()
    if (rawCwd.length === 0 || !isSafeCliPath(rawCwd)) throw new ValidationError('Unsafe cwd rejected.')
    const rawCfg = readOptionalPairString(raw, 'config_path', 'configPath')
    if (rawCfg !== undefined && (rawCfg.length === 0 || !isSafeCliPath(rawCfg))) {
        throw new ValidationError('Unsafe config_path rejected.')
    }
    const rawKind = readOptionalPairString(raw, 'audit_kind', 'auditKind') ?? 'test-audit'
    if (!AUDIT_PROFILE_SLUG_RE.test(rawKind)) {
        throw new ValidationError(`Invalid audit_kind '${rawKind}'.`)
    }
    const workspaces: string[] = []
    if (raw['workspaces'] !== undefined) {
        if (!Array.isArray(raw['workspaces']) || raw['workspaces'].length > MAX_QUERY_WORKSPACES) {
            throw new ValidationError(`workspaces must be an array of at most ${String(MAX_QUERY_WORKSPACES)} names.`)
        }
        for (const item of raw['workspaces']) {
            if (typeof item !== 'string' || item.trim() === '' || item.length > 255) {
                throw new ValidationError('Each workspace name must be a non-empty string (<= 255 chars).')
            }
            const trimmed = item.trim()
            if (trimmed === '*' || FORBIDDEN_WORKSPACE_KEYS.has(trimmed)) {
                throw new ValidationError(`Forbidden workspace name '${trimmed}'.`)
            }
            workspaces.push(trimmed)
        }
    }
    return {
        cwd: rawCwd,
        ...(rawCfg !== undefined ? { configPath: rawCfg } : {}),
        workspaces,
        auditKind: rawKind,
    }
}

function resolveQueryDbAndRegistry(
    cwd: string,
    configPath?: string
): { dbPath: string; registry: Record<string, ProjectRegistryEntry> | undefined } {
    const hasExplicitConfig = configPath !== undefined
    const resolvedConfigFile = hasExplicitConfig ? path.resolve(configPath) : discoverDefaultConfigPath(cwd)
    if (!isSafeCliPath(resolvedConfigFile) || hasSymlinkAncestorSync(resolvedConfigFile)) {
        throw new ValidationError('Unsafe resolved config path rejected.')
    }
    let configObj: Record<string, unknown> | undefined
    try {
        configObj = readCachedConfigObject(resolvedConfigFile)
    } catch (err: unknown) {
        if (hasExplicitConfig) {
            throw new ValidationError(
                `Failed to read config file '${resolvedConfigFile}': ${err instanceof Error ? err.message : String(err)}`
            )
        }
        configObj = undefined
    }
    const envDb = process.env['DB_PATH']?.trim()
    const pickStr = (k: string): string | undefined =>
        typeof configObj?.[k] === 'string' && configObj[k].trim() !== '' ? configObj[k].trim() : undefined
    const rawCfgDb = pickStr('db') ?? pickStr('database') ?? pickStr('dbPath')
    const nonEmptyEnvDb = envDb !== undefined && envDb !== '' ? envDb : undefined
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
        (!hasExplicitConfig ? parseEnvProjectRegistry() : undefined) ??
        (isRecord(configObj?.['projectRegistry']) ? configObj['projectRegistry'] : undefined)
    return { dbPath: candidateDb, registry: buildCleanRegistry(rawReg) }
}

export async function queryAuditRunsFromPayload(
    raw: unknown
): Promise<QueryRunsResponse | ReturnType<typeof formatHandlerError>> {
    const prevLevel = logger.getLevel()
    logger.setLevel('error')
    try {
        const parsed = parseQueryRunsInput(raw)
        const { dbPath, registry } = resolveQueryDbAndRegistry(parsed.cwd, parsed.configPath)
        const targetWorkspaces =
            parsed.workspaces.length > 0 ? parsed.workspaces : Object.keys(registry ?? {})
        const db = new DatabaseAdapter(dbPath)
        try {
            const restoreCipherEnv = withScopedSqlCipherEnv(dbPath, parsed.cwd)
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
                resolvedPairs.map((p) => p.effectiveWs)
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
        return formatHandlerError(err)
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
        process.stdout.write(`${JSON.stringify(formatHandlerError(err))}\n`)
        process.exitCode = 1
    }
}
