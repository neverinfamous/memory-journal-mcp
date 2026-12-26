/**
 * Validation, registry/DB resolution, and SHA token helpers for `commit-remap.ts`.
 *
 * [BOUNDARY] Leaf helper module with zero `audit-trust.ts` or `commit-remap.ts` imports
 * so `tsup` never hoists `commit-remap.ts` CLI entry checks into a shared chunk.
 */

import * as fs from 'node:fs'
import * as path from 'node:path'
import { z } from 'zod'
import { ValidationError } from '../../types/errors.js'
import type { ProjectRegistryEntry } from '../../types/index.js'
import {
    findProjectNumberConflict,
    isForbiddenProjectKey,
    PROJECT_KEY_CONTROL_CHAR_RE,
} from '../../utils/project-registry-guards.js'
import { readCachedConfigObject } from '../../utils/registry-config-file.js'
import { isRecord } from '../../utils/type-guards.js'
import {
    findBestMatchingPathEntry,
    findCanonicalRegistryKey,
} from '../../utils/workspace-registry-match.js'
import { defaultDbPath } from '../default-paths.js'
import {
    discoverDefaultConfigPath,
    hasSymlinkAncestorSync,
    isSafeCliPath,
    MAX_CLI_PATH_LENGTH,
    normalizeAuditProjectRegistry,
    parseEnvProjectRegistry,
} from './audit-trust-env.js'

const HEX_SHA_40_RE = /^[0-9a-f]{40}$/i
const HEX_SHA_PREFIX_RE = /^[0-9a-f]{7,40}$/i
const WIN32_DRIVE_PREFIX_RE = /^[A-Za-z]:/
const MAX_REMAP_MAPPINGS = 50
const MAX_TARGET_CONTENT_CHARS = 65_536
const MAX_TARGET_ANCHORS = 25

function isSafeRelativeAnchorPath(s: string): boolean {
    if (s.trim().length === 0 || PROJECT_KEY_CONTROL_CHAR_RE.test(s) || !isSafeCliPath(s)) {
        return false
    }
    const trimmed = s.trim()
    if (path.isAbsolute(trimmed) || WIN32_DRIVE_PREFIX_RE.test(trimmed)) return false
    return !trimmed.replace(/\\/g, '/').split('/').includes('..')
}

const shaMappingSchema = z
    .object({
        oldSha: z.string().trim().regex(HEX_SHA_40_RE, { error: 'oldSha must be a 40-char hex SHA.' }),
        newSha: z.string().trim().regex(HEX_SHA_40_RE, { error: 'newSha must be a 40-char hex SHA.' }),
    })
    .strict()
    .transform((m) => ({ oldSha: m.oldSha.toLowerCase(), newSha: m.newSha.toLowerCase() }))

const updatedTargetSchema = z
    .object({
        oldSha: z.string().trim().regex(HEX_SHA_40_RE, { error: 'updatedTarget.oldSha must be a 40-char hex SHA.' }),
        newSha: z.string().trim().regex(HEX_SHA_40_RE, { error: 'updatedTarget.newSha must be a 40-char hex SHA.' }),
        impactScore: z.number().min(0).max(1).optional(),
        trustScore: z.number().min(0).max(1).optional(),
        validationStatus: z.enum(['passed', 'none', 'failed']).optional(),
        contentBody: z
            .string()
            .max(MAX_TARGET_CONTENT_CHARS)
            .refine((s) => !s.includes('\0'), { error: 'contentBody must not contain NUL bytes.' })
            .optional(),
        anchors: z
            .array(
                z
                    .string()
                    .min(1)
                    .max(512)
                    .refine(isSafeRelativeAnchorPath, {
                        error: 'anchor path must be a safe repo-relative path without .. or drive prefixes.',
                    })
                    .transform((s) => s.trim())
            )
            .max(MAX_TARGET_ANCHORS)
            .optional(),
    })
    .strict()
    .transform((t) => ({
        ...t,
        oldSha: t.oldSha.toLowerCase(),
        newSha: t.newSha.toLowerCase(),
    }))

const commitRemapRequestSchema = z
    .object({
        cwd: z.string().min(1).max(MAX_CLI_PATH_LENGTH),
        workspaceId: z.string().min(1).max(255).optional(),
        projectNumber: z
            .number()
            .int()
            .positive()
            .refine((n) => Number.isSafeInteger(n), { error: 'projectNumber must be a safe positive integer.' })
            .optional(),
        configPath: z.string().min(1).max(MAX_CLI_PATH_LENGTH).optional(),
        mappings: z.array(shaMappingSchema).min(1).max(MAX_REMAP_MAPPINGS),
        updatedTarget: updatedTargetSchema.optional(),
    })
    .strict()

export type CommitRemapRequest = z.infer<typeof commitRemapRequestSchema>

export interface CommitRemapResult {
    success: true
    workspaceId: string
    remappedEntries: number
    remappedAuditRuns: number
    targetEntryUpdated: boolean
}

export function parseCommitRemapRequest(raw: unknown): CommitRemapRequest {
    const parsed = commitRemapRequestSchema.safeParse(raw)
    if (!parsed.success) {
        const first = parsed.error.issues[0]
        const prefix = first !== undefined && first.path.length > 0 ? `${first.path.join('.')}: ` : ''
        throw new ValidationError(`${prefix}${first?.message ?? 'Invalid commit-remap payload.'}`)
    }
    const rawData = parsed.data
    if (PROJECT_KEY_CONTROL_CHAR_RE.test(rawData.cwd) || !isSafeCliPath(rawData.cwd)) {
        throw new ValidationError('Unsafe cwd path rejected.')
    }
    const trimmedCwd = rawData.cwd.trim()
    if (trimmedCwd.length === 0) {
        throw new ValidationError('cwd cannot be blank.')
    }
    let trimmedConfigPath: string | undefined
    if (rawData.configPath !== undefined) {
        if (PROJECT_KEY_CONTROL_CHAR_RE.test(rawData.configPath) || !isSafeCliPath(rawData.configPath)) {
            throw new ValidationError('Unsafe configPath rejected.')
        }
        trimmedConfigPath = rawData.configPath.trim()
        if (trimmedConfigPath.length === 0) {
            throw new ValidationError('configPath cannot be blank.')
        }
    }
    let trimmedWorkspaceId: string | undefined
    if (rawData.workspaceId !== undefined) {
        if (PROJECT_KEY_CONTROL_CHAR_RE.test(rawData.workspaceId)) {
            throw new ValidationError('Forbidden or wildcard workspaceId rejected.')
        }
        trimmedWorkspaceId = rawData.workspaceId.trim()
        if (
            trimmedWorkspaceId.length === 0 ||
            trimmedWorkspaceId === '*' ||
            isForbiddenProjectKey(trimmedWorkspaceId)
        ) {
            throw new ValidationError('Forbidden or wildcard workspaceId rejected.')
        }
    }
    const data: CommitRemapRequest = {
        ...rawData,
        cwd: trimmedCwd,
        ...(trimmedConfigPath !== undefined ? { configPath: trimmedConfigPath } : {}),
        ...(trimmedWorkspaceId !== undefined ? { workspaceId: trimmedWorkspaceId } : {}),
    }
    const seenOld = new Map<string, string>()
    for (const pair of data.mappings) {
        if (pair.oldSha === pair.newSha) {
            throw new ValidationError(`Mapping oldSha and newSha must differ (${pair.oldSha}).`)
        }
        if (seenOld.has(pair.oldSha)) {
            throw new ValidationError(`Duplicate oldSha '${pair.oldSha}' in mappings.`)
        }
        seenOld.set(pair.oldSha, pair.newSha)
    }
    if (data.updatedTarget !== undefined && seenOld.get(data.updatedTarget.oldSha) !== data.updatedTarget.newSha) {
        throw new ValidationError('updatedTarget (oldSha, newSha) must match an entry in mappings.')
    }
    return data
}

function readOptionalSafeDbPath(val: unknown): string | undefined {
    if (val === undefined || val === null) return undefined
    if (typeof val !== 'string') {
        throw new ValidationError('Invalid database path: expected a string.')
    }
    if (val.length > MAX_CLI_PATH_LENGTH || PROJECT_KEY_CONTROL_CHAR_RE.test(val)) {
        throw new ValidationError('Unsafe database path rejected.')
    }
    const trimmed = val.trim()
    if (trimmed === '') return undefined
    if (trimmed === ':memory:') {
        throw new ValidationError("Database path requires an on-disk SQLite file (':memory:' is not supported).")
    }
    if (!isSafeCliPath(val)) {
        throw new ValidationError('Unsafe database path rejected.')
    }
    return trimmed
}

function assertCwdMatchesTargetWorkspace(
    cwd: string,
    resolvedKey: string,
    registry: Record<string, ProjectRegistryEntry>
): void {
    const cwdMatch = findBestMatchingPathEntry(cwd, registry)
    if (cwdMatch !== undefined && cwdMatch.workspaceId.toLowerCase() !== resolvedKey.toLowerCase()) {
        throw new ValidationError(
            `cwd belongs to workspace '${cwdMatch.workspaceId}', conflicting with requested workspace '${resolvedKey}'.`
        )
    }
}

function resolveTargetWorkspaceId(
    request: CommitRemapRequest,
    cwd: string,
    registry: Record<string, ProjectRegistryEntry> | undefined
): string {
    if (request.workspaceId !== undefined) {
        const canon =
            registry !== undefined ? findCanonicalRegistryKey(request.workspaceId, registry) : undefined
        if (registry !== undefined && canon === undefined) {
            throw new ValidationError(`Unregistered workspaceId '${request.workspaceId}' rejected.`)
        }
        const resolvedKey = canon ?? request.workspaceId
        if (registry !== undefined) {
            assertCwdMatchesTargetWorkspace(cwd, resolvedKey, registry)
        }
        if (request.projectNumber !== undefined && registry !== undefined) {
            const regProj = canon !== undefined ? registry[canon]?.project_number : undefined
            if (regProj !== undefined && regProj !== request.projectNumber) {
                throw new ValidationError(
                    `projectNumber ${String(request.projectNumber)} conflicts with registered workspace '${resolvedKey}' (#${String(regProj)}).`
                )
            }
            const conflict = findProjectNumberConflict(
                registry,
                request.projectNumber,
                canon !== undefined ? [canon] : []
            )
            if (conflict !== undefined) {
                throw new ValidationError(
                    `projectNumber ${String(request.projectNumber)} belongs to workspace '${conflict}', not '${resolvedKey}'.`
                )
            }
        }
        return resolvedKey
    }
    if (registry !== undefined && request.projectNumber !== undefined) {
        const matches = Object.entries(registry)
            .filter(([, entry]) => entry.project_number === request.projectNumber)
            .map(([k]) => k)
        if (matches.length === 1 && matches[0] !== undefined) {
            assertCwdMatchesTargetWorkspace(cwd, matches[0], registry)
            return matches[0]
        }
        throw new ValidationError(
            `Could not uniquely resolve workspace for projectNumber ${String(request.projectNumber)}.`
        )
    }
    if (registry !== undefined) {
        const matched = findBestMatchingPathEntry(cwd, registry)
        if (matched !== undefined) return matched.workspaceId
    }
    throw new ValidationError('Could not resolve target workspaceId from request or projectRegistry.')
}

export function resolveRemapDbAndWorkspace(
    request: CommitRemapRequest,
    env: NodeJS.ProcessEnv = process.env
): { dbPath: string; workspaceId: string; registry: Record<string, ProjectRegistryEntry> | undefined } {
    const symlinkCache = new Map<string, boolean>()
    const cwd = path.resolve(request.cwd)
    const hasExplicitConfig = request.configPath !== undefined
    const resolvedConfigFile = hasExplicitConfig
        ? path.resolve(cwd, request.configPath ?? '')
        : discoverDefaultConfigPath(cwd, env)
    if (!isSafeCliPath(resolvedConfigFile) || hasSymlinkAncestorSync(resolvedConfigFile, symlinkCache)) {
        throw new ValidationError('Unsafe resolved config path rejected.')
    }
    let configObj: Record<string, unknown> | undefined
    try {
        configObj = readCachedConfigObject(resolvedConfigFile)
    } catch (err: unknown) {
        throw new ValidationError(`Failed to read config file: ${err instanceof Error ? err.message : String(err)}`)
    }
    if (hasExplicitConfig && configObj === undefined) {
        throw new ValidationError(`Config file not found: '${resolvedConfigFile}'.`)
    }
    const rawCfgDb =
        readOptionalSafeDbPath(configObj?.['db']) ??
        readOptionalSafeDbPath(configObj?.['database']) ??
        readOptionalSafeDbPath(configObj?.['dbPath'])
    const nonEmptyEnvDb =
        hasExplicitConfig && rawCfgDb !== undefined ? undefined : readOptionalSafeDbPath(env['DB_PATH'])
    const fromConfig = rawCfgDb !== undefined && (hasExplicitConfig || nonEmptyEnvDb === undefined)
    const rawCandidateDb = fromConfig ? rawCfgDb : (nonEmptyEnvDb ?? defaultDbPath)
    if (!isSafeCliPath(rawCandidateDb)) {
        throw new ValidationError('Unsafe database path rejected.')
    }
    const candidateDb = fromConfig
        ? (path.isAbsolute(rawCandidateDb)
              ? rawCandidateDb
              : path.resolve(path.dirname(resolvedConfigFile), rawCandidateDb))
        : path.resolve(cwd, rawCandidateDb)
    if (!isSafeCliPath(candidateDb) || hasSymlinkAncestorSync(candidateDb, symlinkCache)) {
        throw new ValidationError('Unsafe resolved database path rejected.')
    }
    const dbStat = fs.lstatSync(candidateDb, { throwIfNoEntry: false })
    if (dbStat === undefined || dbStat.isSymbolicLink() || !dbStat.isFile()) {
        throw new ValidationError(`Database file not found or unsafe: '${candidateDb}'.`)
    }
    const rawReg =
        (!hasExplicitConfig ? parseEnvProjectRegistry(env) : undefined) ??
        (isRecord(configObj?.['projectRegistry']) ? configObj['projectRegistry'] : undefined)
    const registry = normalizeAuditProjectRegistry(rawReg)
    const workspaceId = resolveTargetWorkspaceId(request, cwd, registry)
    return { dbPath: candidateDb, workspaceId, registry }
}

export function remapShaToken(
    rawToken: string,
    exactMap: ReadonlyMap<string, string>,
    mappings: readonly { oldSha: string; newSha: string }[]
): string | null {
    const trimmed = rawToken.trim()
    if (!HEX_SHA_PREFIX_RE.test(trimmed)) return null
    const lower = trimmed.toLowerCase()
    const exact = exactMap.get(lower)
    if (exact !== undefined) return exact
    if (lower.length === 40) return null
    let matchedNew: string | null = null
    for (const pair of mappings) {
        if (pair.oldSha.startsWith(lower)) {
            if (matchedNew !== null) return null
            matchedNew = pair.newSha.slice(0, trimmed.length)
        }
    }
    return matchedNew
}

export function remapContentCommitTrailers(
    content: string,
    exactMap: ReadonlyMap<string, string>,
    mappings: readonly { oldSha: string; newSha: string }[]
): { content: string; changed: boolean } {
    if (!content.includes('Commit: ')) return { content, changed: false }
    const lines = content.split('\n')
    let changed = false
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i] ?? ''
        const trimmed = line.trim()
        if (!trimmed.startsWith('Commit: ')) continue
        const token = trimmed.slice('Commit: '.length).trim()
        const replacement = remapShaToken(token, exactMap, mappings)
        if (replacement !== null && replacement !== token) {
            lines[i] = `Commit: ${replacement}`
            changed = true
        }
    }
    return { content: changed ? lines.join('\n') : content, changed }
}
