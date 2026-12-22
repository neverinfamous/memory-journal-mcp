/**
 * Lightweight standalone `--record-stdin-json` recorder for `dist/cli/commands/audit-trust.js`.
 *
 * [BOUNDARY] Zero ONNX, Commander, or MCP SDK imports so Bun/external CLI bridges can persist
 * validated `audit_runs` rows into encrypted SQLCipher or plaintext SQLite databases
 * with 100% validation parity against MCP `executeRecordAuditRun`.
 */

import * as fs from 'node:fs'
import * as fsPromises from 'node:fs/promises'
import * as path from 'node:path'
import type { AuditRunRecord } from '../../database/core/audit-runs-interfaces.js'
import { DatabaseAdapter } from '../../database/sqlite-adapter/database-adapter.js'
import {
    parseRecordAuditRunInput,
    type ValidatedRecordAuditRun,
} from '../../handlers/tools/audit-trust-schemas.js'
import { verifyGitCommitShaAsync } from '../../handlers/tools/audit-trust-git.js'
import { ValidationError } from '../../types/errors.js'
import type { ProjectRegistryEntry } from '../../types/index.js'
import { formatHandlerError } from '../../utils/error-helpers.js'
import { logger } from '../../utils/logger.js'
import {
    findProjectNumberConflict,
    isForbiddenProjectKey,
    isValidProjectPath,
} from '../../utils/project-registry-guards.js'
import { readCachedConfigObject } from '../../utils/registry-config-file.js'
import { createNullProtoRecord, isRecord } from '../../utils/type-guards.js'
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

function resolveRecordDbAndRegistry(
    cwd: string,
    configPath?: string
): { dbPath: string; registry: Record<string, ProjectRegistryEntry> | undefined } {
    const hasExplicitConfig = configPath !== undefined && configPath.trim() !== ''
    if (hasExplicitConfig && !isSafeCliPath(configPath.trim())) {
        throw new ValidationError('Unsafe config path rejected.')
    }
    const resolvedConfigFile = hasExplicitConfig
        ? path.resolve(cwd, configPath.trim())
        : discoverDefaultConfigPath(cwd)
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
    const envDb = process.env['DB_PATH']?.trim()
    const rawCfgDb =
        (typeof configObj?.['db'] === 'string' && configObj['db'].trim() !== ''
            ? configObj['db'].trim()
            : undefined) ??
        (typeof configObj?.['database'] === 'string' && configObj['database'].trim() !== ''
            ? configObj['database'].trim()
            : undefined) ??
        (typeof configObj?.['dbPath'] === 'string' && configObj['dbPath'].trim() !== ''
            ? configObj['dbPath'].trim()
            : undefined)
    const nonEmptyEnvDb = envDb !== undefined && envDb !== '' ? envDb : undefined
    const fromConfig =
        rawCfgDb !== undefined && (hasExplicitConfig || nonEmptyEnvDb === undefined)
    const rawCandidateDb = fromConfig ? rawCfgDb : (nonEmptyEnvDb ?? defaultDbPath)
    if (!isSafeCliPath(rawCandidateDb)) {
        throw new ValidationError('Unsafe database path rejected.')
    }
    const resolveCfgDb = (p: string): string =>
        path.isAbsolute(p) ? p : path.resolve(path.dirname(resolvedConfigFile), p)
    const candidateDb = fromConfig
        ? resolveCfgDb(rawCandidateDb)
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
    return { dbPath: candidateDb, registry: normalizeAuditProjectRegistry(rawReg) }
}

async function hasLocalGitDirAsync(dirPath: string | undefined): Promise<boolean> {
    if (dirPath === undefined || dirPath.trim() === '') return false
    return fsPromises.access(path.join(dirPath, '.git')).then(
        () => true,
        () => false
    )
}

async function resolveVerifiedRegistryTargetAsync(
    validated: ValidatedRecordAuditRun,
    registry: Record<string, ProjectRegistryEntry> | undefined
): Promise<{ canonicalKey: string; headSha: string }> {
    const canonicalKey =
        registry !== undefined ? findCanonicalRegistryKey(validated.workspaceId, registry) : undefined
    const regEntry =
        canonicalKey !== undefined && registry !== undefined ? registry[canonicalKey] : undefined
    if (canonicalKey === undefined || regEntry === undefined) {
        throw new ValidationError(
            `Workspace '${validated.workspaceId}' is not registered in projectRegistry.`
        )
    }
    if (regEntry.project_number !== undefined && regEntry.project_number !== validated.projectNumber) {
        throw new ValidationError(
            `project_number ${String(validated.projectNumber)} does not match registered project ${String(regEntry.project_number)} for workspace '${canonicalKey}'.`
        )
    }
    const conflictOwner =
        registry !== undefined
            ? findProjectNumberConflict(registry, validated.projectNumber, [canonicalKey])
            : undefined
    if (conflictOwner !== undefined) {
        throw new ValidationError(
            `project_number ${String(validated.projectNumber)} belongs to workspace '${conflictOwner}', not '${canonicalKey}'.`
        )
    }
    let headSha = validated.headSha
    if (isValidProjectPath(regEntry.path) && (await hasLocalGitDirAsync(regEntry.path))) {
        headSha = await verifyGitCommitShaAsync(regEntry.path, validated.headSha)
    }
    return { canonicalKey, headSha }
}

function serializeCliAuditRunRecord(created: AuditRunRecord): Record<string, unknown> {
    return {
        id: created.id,
        workspace_id: created.workspaceId,
        project_number: created.projectNumber,
        audit_kind: created.auditKind,
        tier: created.tier,
        scope_paths: created.scopePaths,
        head_sha: created.headSha,
        pass_count: created.passCount,
        outcome: created.outcome,
        open_counts: { ...created.openCounts },
        fixed_counts: created.fixedCounts !== null ? { ...created.fixedCounts } : null,
        entry_id: created.entryId,
        model: created.model,
        audited_at: created.auditedAt,
    }
}

function resolveRecordPayloadLocation(rawPayload: Record<string, unknown>): {
    cwd: string
    configPath: string | undefined
} {
    let cwd = process.cwd()
    if (Object.hasOwn(rawPayload, 'cwd') && rawPayload['cwd'] !== undefined) {
        const rawCwd = rawPayload['cwd']
        if (typeof rawCwd !== 'string' || rawCwd.trim() === '') {
            throw new ValidationError('record-stdin-json requires a non-empty string cwd when provided.')
        }
        const trimmedCwd = rawCwd.trim()
        if (!isSafeCliPath(trimmedCwd)) {
            throw new ValidationError('record-stdin-json received an unsafe cwd path.')
        }
        cwd = path.resolve(trimmedCwd)
    }
    const hasSnakeCfg = Object.hasOwn(rawPayload, 'config_path') && rawPayload['config_path'] !== undefined
    const hasCamelCfg = Object.hasOwn(rawPayload, 'configPath') && rawPayload['configPath'] !== undefined
    let snakeCfg: string | undefined
    if (hasSnakeCfg) {
        const v = rawPayload['config_path']
        if (typeof v !== 'string' || v.trim() === '') {
            throw new ValidationError('record-stdin-json requires a non-empty string config_path when provided.')
        }
        snakeCfg = v.trim()
        if (!isSafeCliPath(snakeCfg)) {
            throw new ValidationError('record-stdin-json received an unsafe config_path.')
        }
    }
    let camelCfg: string | undefined
    if (hasCamelCfg) {
        const v = rawPayload['configPath']
        if (typeof v !== 'string' || v.trim() === '') {
            throw new ValidationError('record-stdin-json requires a non-empty string configPath when provided.')
        }
        camelCfg = v.trim()
        if (!isSafeCliPath(camelCfg)) {
            throw new ValidationError('record-stdin-json received an unsafe configPath.')
        }
    }
    if (snakeCfg !== undefined && camelCfg !== undefined && snakeCfg !== camelCfg) {
        throw new ValidationError("Conflicting values provided for 'config_path' and 'configPath'.")
    }
    return { cwd, configPath: snakeCfg ?? camelCfg }
}

const COUNT_OBJECT_KEYS = new Set(['open_counts', 'openCounts', 'fixed_counts', 'fixedCounts'])

function assertNoForbiddenNestedCountKeys(key: string, value: unknown): void {
    if (!COUNT_OBJECT_KEYS.has(key) || !isRecord(value)) return
    for (const nestedKey of Object.keys(value)) {
        if (isForbiddenProjectKey(nestedKey)) {
            throw new ValidationError(`Forbidden nested key '${nestedKey}' in '${key}'.`)
        }
    }
}

function formatRecordError(err: unknown): ReturnType<typeof formatHandlerError> {
    const formatted = formatHandlerError(err)
    return {
        ...formatted,
        error: stripAnsiAndControlChars(formatted.error, { preserveNewlines: true }),
        ...(typeof formatted.suggestion === 'string'
            ? { suggestion: stripAnsiAndControlChars(formatted.suggestion, { preserveNewlines: true }) }
            : {}),
    }
}

export async function recordAuditRunFromPayload(
    rawPayload: unknown
): Promise<Record<string, unknown>> {
    const prevLevel = logger.getLevel()
    logger.setLevel('error')
    try {
        if (!isRecord(rawPayload)) {
            throw new ValidationError('record-stdin-json requires a JSON object payload.')
        }
        const { cwd, configPath } = resolveRecordPayloadLocation(rawPayload)

        const runInputObj = createNullProtoRecord()
        for (const [k, v] of Object.entries(rawPayload)) {
            if (isForbiddenProjectKey(k)) {
                throw new ValidationError(`Forbidden payload key '${k}'.`)
            }
            assertNoForbiddenNestedCountKeys(k, v)
            if (k === 'cwd' || k === 'config_path' || k === 'configPath') continue
            runInputObj[k] = v
        }

        const { dbPath, registry } = resolveRecordDbAndRegistry(cwd, configPath)
        const validated = parseRecordAuditRunInput(runInputObj, registry)
        const { canonicalKey, headSha } = await resolveVerifiedRegistryTargetAsync(validated, registry)

        const restoreCipherEnv = withScopedSqlCipherEnv(dbPath, cwd)
        try {
            const db = new DatabaseAdapter(dbPath)
            try {
                try {
                    await db.initialize()
                } finally {
                    restoreCipherEnv()
                }
                const created = db.recordAuditRun({
                    workspaceId: canonicalKey,
                    projectNumber: validated.projectNumber,
                    auditKind: validated.auditKind,
                    tier: validated.tier,
                    scopePaths: validated.scopePaths,
                    headSha,
                    passCount: validated.passCount,
                    outcome: validated.outcome,
                    openCounts: validated.openCounts,
                    ...(validated.fixedCounts !== undefined ? { fixedCounts: validated.fixedCounts } : {}),
                    ...(validated.entryId !== undefined ? { entryId: validated.entryId } : {}),
                    ...(validated.model !== undefined ? { model: validated.model } : {}),
                    ...(validated.auditedAt !== undefined ? { auditedAt: validated.auditedAt } : {}),
                })
                db.flushSave()
                return { success: true, run: serializeCliAuditRunRecord(created) }
            } finally {
                db.close()
            }
        } finally {
            restoreCipherEnv()
        }
    } catch (err: unknown) {
        return { ...formatRecordError(err) }
    } finally {
        logger.setLevel(prevLevel)
    }
}

export async function runRecordStdinJsonCli(): Promise<void> {
    try {
        const raw = await readBoundedStdin()
        const parsedJson: unknown = JSON.parse(raw)
        const result = await recordAuditRunFromPayload(parsedJson)
        process.stdout.write(`${JSON.stringify(result)}\n`)
        if (result['success'] !== true) {
            process.exitCode = 1
        }
    } catch (err: unknown) {
        process.stdout.write(`${JSON.stringify(formatRecordError(err))}\n`)
        process.exitCode = 1
    }
}
