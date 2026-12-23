import { runAutoPrune } from '../../server/auto-prune.js'
import type { Command } from 'commander'
import { type z } from 'zod'

import { ConfigResolver } from '../../utils/config-resolver.js'
import { buildServerOptions } from '../server-options-builder.js'
import { dumpConfigAndExit } from '../dump-config.js'
import { enforceCliTeamRbac, getCliCommandDb as getDb, resolveCliServerOptions } from './db-helper.js'
import { resolveAutoPruneScope } from '../../utils/workspace-resolver.js'
import { parseCanonicalPositiveInt } from '../../utils/safe-positive-int.js'
import { 
    adminBackupOptionsSchema, 
    adminRestoreOptionsSchema, 
    adminVacuumOptionsSchema, 
    adminPruneOptionsSchema,
    adminAuditSearchOptionsSchema,
    adminRebuildIndexOptionsSchema
} from '../schemas.js'

import { AuditLogger } from '../../audit/audit-logger.js'
import type { AuditEntry } from '../../audit/types.js'
import { DEFAULT_AUDIT_LOG_MAX_SIZE_BYTES } from '../../audit/types.js'
import { formatCliError, stripAnsiAndControlChars, writeCliResult } from './cli-output.js'
import { assertRawCliPathBounds, assertSyntacticallySafeCliPath } from './cli-input-reader.js'

export const backupSchema = adminBackupOptionsSchema
export const restoreSchema = adminRestoreOptionsSchema
export const vacuumSchema = adminVacuumOptionsSchema
export const pruneSchema = adminPruneOptionsSchema
export const auditSchema = adminAuditSearchOptionsSchema
export const rebuildIndexSchema = adminRebuildIndexOptionsSchema

export async function backupAction(options: z.infer<typeof backupSchema>, command: Command): Promise<void> {
    if (options.dumpConfig !== true && options.dest !== undefined) {
        try {
            assertRawCliPathBounds(options.dest, '--dest')
            const trimmedDest = options.dest.trim()
            if (trimmedDest === '') {
                throw new Error("Invalid --dest '': path cannot be empty or whitespace.")
            }
            assertSyntacticallySafeCliPath(trimmedDest, '--dest')
        } catch (e) {
            process.stderr.write(`Backup failed: ${formatCliError(e)}\n`)
            process.exit(1)
        }
    }
    const { db } = await getDb(options, command)
    const trimmedDest = options.dest?.trim()
    const dest = trimmedDest !== undefined && trimmedDest !== '' ? trimmedDest : undefined
    let exitCode = 0
    try {
        const result = await db.exportToFile(dest)
        if (options.json !== false) {
            process.stdout.write(JSON.stringify(result) + '\n')
        } else {
            process.stdout.write(`Backup successful: ${stripAnsiAndControlChars(result.path, { preserveNewlines: false })} (${String(result.sizeBytes)} bytes)\n`)
        }
    } catch (e) {
        process.stderr.write(`Backup failed: ${formatCliError(e)}\n`)
        exitCode = 1
    } finally {
        db.close()
    }
    if (exitCode !== 0) {
        process.exitCode = exitCode
    }
}

export async function restoreAction(file: string, options: z.infer<typeof restoreSchema>, command: Command): Promise<void> {
    const trimmedFile = file.trim()
    if (options.dumpConfig !== true) {
        try {
            assertRawCliPathBounds(file, 'backup file')
            if (trimmedFile === '') {
                throw new Error('backup file path cannot be blank.')
            }
            assertSyntacticallySafeCliPath(trimmedFile, 'backup file')
        } catch (e) {
            process.stderr.write(`Restore failed: ${formatCliError(e)}\n`)
            process.exit(1)
        }
    }
    const { db } = await getDb(options, command)
    let exitCode = 0
    try {
        const result = await db.restoreFromFile(trimmedFile)
        if (options.json !== false) {
            process.stdout.write(JSON.stringify(result) + '\n')
        } else {
            process.stdout.write(`Restore successful from ${stripAnsiAndControlChars(result.restoredFrom, { preserveNewlines: false })}. Previous entries: ${String(result.previousEntryCount)}, New entries: ${String(result.newEntryCount)}\n`)
        }
    } catch (e) {
        process.stderr.write(`Restore failed: ${formatCliError(e)}\n`)
        exitCode = 1
    } finally {
        db.close()
    }
    if (exitCode !== 0) {
        process.exitCode = exitCode
    }
}

export async function vacuumAction(options: z.infer<typeof vacuumSchema>, command: Command): Promise<void> {
    const { db } = await getDb(options, command)
    let exitCode = 0
    try {
        db.pragma('optimize')
        db.flushSave()
        if (options.json !== false) {
            process.stdout.write(JSON.stringify({ status: 'success', action: 'vacuum' }) + '\n')
        } else {
            process.stdout.write("Vacuum and optimize successful.\n")
        }
    } catch (e) {
        process.stderr.write(`Vacuum failed: ${formatCliError(e)}\n`)
        exitCode = 1
    } finally {
        db.close()
    }
    if (exitCode !== 0) {
        process.exitCode = exitCode
    }
}

type CliAdminServerOptions = Awaited<ReturnType<typeof getDb>>['serverOptions']

function resolveCliPruneScope(
    options: z.infer<typeof pruneSchema>,
    serverOptions: CliAdminServerOptions
): { workspaceId: string; projectNumber?: number } {
    if (options.workspace?.trim() === '') {
        throw new Error("Invalid --workspace '': expected a non-empty workspace identifier.")
    }
    const requestedWs = options.workspace?.trim()
    const requestedProject = options.defaultProject
    if (options.allWorkspaces === true && requestedWs !== '*') {
        throw new Error(
            "Conflicting flags: --all-workspaces in prune requires explicit '--workspace *' confirmation."
        )
    }
    if (requestedWs === '*') {
        if (options.allWorkspaces !== true) {
            throw new Error(
                "Refusing wildcard '--workspace *' in prune without explicit confirmation. Pass --all-workspaces alongside --workspace '*' to prune all workspaces."
            )
        }
        return {
            workspaceId: '*',
            ...(requestedProject !== undefined ? { projectNumber: requestedProject } : {}),
        }
    }
    const hasExplicitWs = requestedWs !== undefined && requestedWs !== ''
    const targetWs = hasExplicitWs
        ? requestedWs
        : requestedProject === undefined
          ? serverOptions.defaultWorkspaceId
          : undefined
    const targetProj =
        requestedProject ?? (!hasExplicitWs ? serverOptions.defaultProjectNumber : undefined)
    return resolveAutoPruneScope(targetWs, targetProj, serverOptions.projectRegistry, {
        explicitWorkspace: hasExplicitWs,
    })
}

function buildCliPruneConfig(
    options: z.infer<typeof pruneSchema>,
    serverOptions: CliAdminServerOptions,
    command: Command,
    parsedExcludeTags: string[],
    pruneScope: { workspaceId: string; projectNumber?: number }
): Parameters<typeof runAutoPrune>[1] {
    const fromCli = (key: string): boolean => command.getOptionValueSource(key) === 'cli'
    return {
        archiveOlderThanDays:
            (fromCli('archiveOlderThanDays') ? options.archiveOlderThanDays : undefined) ??
            serverOptions.archiveOlderThanDays ??
            0,
        pruneOlderThanDays:
            (fromCli('pruneOlderThanDays') ? options.pruneOlderThanDays : undefined) ??
            serverOptions.pruneOlderThanDays ??
            0,
        hardDeleteOlderThanDays:
            (fromCli('hardDeleteOlderThanDays') ? options.hardDeleteOlderThanDays : undefined) ??
            serverOptions.hardDeleteOlderThanDays ??
            0,
        importanceThreshold:
            options.importanceThreshold ??
            (fromCli('pruneImportanceThreshold') ? options.pruneImportanceThreshold : undefined) ??
            serverOptions.pruneImportanceThreshold ??
            0.15,
        dryRun:
            options.dryRun === true ||
            (fromCli('pruneDryRun') && options.pruneDryRun === true) ||
            serverOptions.pruneDryRun === true,
        excludeTags: parsedExcludeTags,
        workspaceId: pruneScope.workspaceId,
        ...(pruneScope.projectNumber !== undefined
            ? { projectNumber: pruneScope.projectNumber }
            : {}),
    }
}

function printCliPruneResult(
    result: Awaited<ReturnType<typeof runAutoPrune>>,
    jsonOutput: boolean | undefined
): void {
    if (jsonOutput !== false) {
        process.stdout.write(JSON.stringify(result) + '\n')
        return
    }
    process.stdout.write(`Prune result:\n`)
    process.stdout.write(`  Archived:     ${String(result.archivedCount)}\n`)
    process.stdout.write(`  Soft Deleted: ${String(result.prunedCount)}\n`)
    process.stdout.write(`  Hard Deleted: ${String(result.hardDeletedCount)}\n`)
    if (result.backupFile) {
        process.stdout.write(`  Safety backup created: ${stripAnsiAndControlChars(result.backupFile, { preserveNewlines: false })}\n`)
    }
    if (result.aborted === true) {
        process.stderr.write('  Safety backup failed. No rows were changed.\n')
    }
}

export async function pruneAction(options: z.infer<typeof pruneSchema>, command: Command): Promise<void> {
    const preResolved = resolveCliServerOptions(options, command)
    let pruneScope: { workspaceId: string; projectNumber?: number } | undefined
    if (options.dumpConfig !== true) {
        try {
            pruneScope = resolveCliPruneScope(options, preResolved.serverOptions)
        } catch (e) {
            process.stderr.write(`Prune failed: ${formatCliError(e)}\n`)
            process.exit(1)
        }
    }
    const { db, serverOptions } = await getDb(options, command, { preResolved })
    let exitCode = 0

    try {
        const rawExcludeTags = options.excludeTags ?? options.pruneExcludeTags
        const parsedExcludeTags =
            rawExcludeTags !== undefined
                ? rawExcludeTags
                      .split(',')
                      .map((tag) => tag.trim())
                      .filter((tag) => tag !== '')
                : (serverOptions.pruneExcludeTags ?? [])
        const resolvedPruneScope = pruneScope ?? resolveCliPruneScope(options, serverOptions)
        const result = await runAutoPrune(
            db,
            buildCliPruneConfig(options, serverOptions, command, parsedExcludeTags, resolvedPruneScope)
        )
        printCliPruneResult(result, options.json)
        if (result.aborted === true) {
            exitCode = 1
        }
    } catch (e) {
        process.stderr.write(`Prune failed: ${formatCliError(e)}\n`)
        exitCode = 1
    } finally {
        db.close()
    }
    if (exitCode !== 0) {
        process.exitCode = exitCode
    }
}

function createCliAuditLogger(
    options: z.infer<typeof auditSchema>,
    command: Command,
    serverOptions: ReturnType<typeof buildServerOptions>['serverOptions'],
    configPath: string | undefined
): AuditLogger {
    const auditDefaults = serverOptions.auditConfig
    const allowConfigLogPath =
        configPath !== undefined ||
        (process.env['NODE_ENV'] !== 'test' && process.env['VITEST'] !== 'true')
    const isCliAuditLog = command.getOptionValueSource('auditLog') === 'cli'
    if (isCliAuditLog) {
        if (typeof options.auditLog !== 'string' || options.auditLog.trim() === '') {
            throw new Error('Invalid blank --audit-log path.')
        }
    }
    const envAuditLog =
        process.env['AUDIT_LOG_PATH'] !== undefined && process.env['AUDIT_LOG_PATH'].trim() !== ''
            ? process.env['AUDIT_LOG_PATH'].trim()
            : process.env['MEMORY_JOURNAL_AUDIT_LOG'] !== undefined &&
                process.env['MEMORY_JOURNAL_AUDIT_LOG'].trim() !== ''
              ? process.env['MEMORY_JOURNAL_AUDIT_LOG'].trim()
              : undefined
    const rawAuditLog = isCliAuditLog
        ? options.auditLog
        : (envAuditLog ?? (allowConfigLogPath ? auditDefaults?.logPath : undefined))
    const auditLogPath = typeof rawAuditLog === 'string' ? rawAuditLog.trim() : ''
    if (auditLogPath === '') {
        throw new Error('Audit log path not configured (--audit-log or AUDIT_LOG_PATH)')
    }
    let maxSizeBytes = auditDefaults?.maxSizeBytes ?? DEFAULT_AUDIT_LOG_MAX_SIZE_BYTES
    if (command.getOptionValueSource('auditLogMaxSize') === 'cli' && options.auditLogMaxSize !== undefined) {
        const parsedMaxSize = parseCanonicalPositiveInt(options.auditLogMaxSize)
        if (parsedMaxSize === undefined) {
            process.stderr.write(`Error: Invalid --audit-log-max-size '${formatCliError(options.auditLogMaxSize)}'. Expected a positive safe integer.\n`)
            process.exit(1)
        }
        maxSizeBytes = parsedMaxSize
    }
    return new AuditLogger({
        logPath: auditLogPath,
        enabled: true,
        redact:
            (command.getOptionValueSource('auditRedact') === 'cli'
                ? options.auditRedact
                : undefined) ??
            auditDefaults?.redact ??
            true,
        auditReads:
            (command.getOptionValueSource('auditReads') === 'cli'
                ? options.auditReads
                : undefined) ??
            auditDefaults?.auditReads ??
            false,
        maxSizeBytes,
    })
}

export async function auditAction(options: z.infer<typeof auditSchema>, command: Command): Promise<void> {
    try {
        let resolver: ConfigResolver
        const envConfig = process.env['MEMORY_JOURNAL_CONFIG']?.trim()
        const configPath = options.config ?? (envConfig !== undefined && envConfig !== '' ? envConfig : undefined)
        const configErrors: string[] = []
        try {
            resolver = new ConfigResolver(command, options, configPath)
        } catch (err) {
            configErrors.push(err instanceof Error ? err.message : String(err))
            resolver = new ConfigResolver(command, {}, undefined, { skipConfigFile: true })
        }
        const { serverOptions, dumpConfigPayload } = buildServerOptions(resolver, options, command, configErrors)
        if (configErrors.length > 0) {
            process.stderr.write('Startup Configuration Errors:\n')
            configErrors.forEach((err) => process.stderr.write(` - ${formatCliError(err)}\n`))
            process.exit(1)
        }
        if (options.dumpConfig === true) {
            dumpConfigAndExit(dumpConfigPayload)
            return
        }

        if (options.tool?.trim() === '') {
            process.stderr.write('Audit search failed: --tool cannot be blank.\n')
            process.exit(1)
        }
        if (options.user?.trim() === '') {
            process.stderr.write('Audit search failed: --user cannot be blank.\n')
            process.exit(1)
        }
        const logger = createCliAuditLogger(options, command, serverOptions, configPath)
        const statusFilter = options.status === 'success' ? true : (options.status === 'error' ? false : undefined)

        let result: AuditEntry[]
        try {
            result = await logger.search({
                limit: options.limit,
                tool_name: options.tool,
                user: options.user,
                category: options.category,
                status: statusFilter,
            })
        } finally {
            await Promise.resolve(logger.close()).catch(() => undefined)
        }

        writeCliResult(result, options.json, `Audit entries matched: ${String(result.length)}`)
    } catch (e) {
        process.stderr.write(`Audit search failed: ${formatCliError(e)}\n`)
        process.exitCode = 1
        return
    }
}

function resolveCliRebuildScope(
    options: z.infer<typeof rebuildIndexSchema>,
    serverOptions: CliAdminServerOptions
): { workspaceId: string; projectNumber?: number } {
    if (options.workspace?.trim() === '') {
        throw new Error("Invalid --workspace '': expected a non-empty workspace identifier.")
    }
    const explicitWs = options.workspace?.trim()
    const requestedProj = options.defaultProject
    if (options.allWorkspaces === true) {
        if (explicitWs !== undefined && explicitWs !== '' && explicitWs !== '*') {
            throw new Error(
                `Conflicting --all-workspaces and --workspace '${explicitWs}'. Omit --workspace or pass '--workspace *' with --all-workspaces.`
            )
        }
        if (requestedProj !== undefined) {
            throw new Error(
                'Conflicting --all-workspaces and --default-project. Omit --default-project when rebuilding all workspaces.'
            )
        }
        return { workspaceId: '*' }
    }
    if (explicitWs === '*') {
        throw new Error(
            "Refusing wildcard '--workspace *' in rebuild-index without explicit confirmation. Pass --all-workspaces to rebuild all workspaces."
        )
    }
    const hasExplicitWs = explicitWs !== undefined && explicitWs !== ''
    const targetWs = hasExplicitWs
        ? explicitWs
        : requestedProj === undefined
          ? serverOptions.defaultWorkspaceId
          : undefined
    const targetProj =
        requestedProj ?? (!hasExplicitWs ? serverOptions.defaultProjectNumber : undefined)
    return resolveAutoPruneScope(targetWs, targetProj, serverOptions.projectRegistry, {
        explicitWorkspace: hasExplicitWs,
    })
}

export async function rebuildIndexAction(options: z.infer<typeof rebuildIndexSchema>, command: Command): Promise<void> {
    const preResolved = resolveCliServerOptions(options, command)
    let preValidatedScope: { workspaceId: string; projectNumber?: number } | undefined
    if (options.dumpConfig !== true) {
        try {
            preValidatedScope = resolveCliRebuildScope(options, preResolved.serverOptions)
        } catch (e) {
            process.stderr.write(`Rebuild index failed: ${formatCliError(e)}\n`)
            process.exit(1)
        }
    }
    const { db, serverOptions } = await getDb(options, command, { preResolved })
    let exitCode = 0
    let vectorManager: { dispose(): Promise<void> } | undefined
    try {
        const rebuildScope = preValidatedScope ?? resolveCliRebuildScope(options, serverOptions)
        if (options.team === true) {
            enforceCliTeamRbac(db, serverOptions, 'admin', rebuildScope.workspaceId)
        }
        const { VectorSearchManager } = await import('../../vector/vector-search-manager/index.js')
        const createdVectorManager = new VectorSearchManager(db, {
            modelName: serverOptions.embeddingModel,
        })
        vectorManager = createdVectorManager

        if (options.json === false) {
            process.stderr.write('Rebuilding vector index...\n')
        }
        const result = await createdVectorManager.rebuildIndex(undefined, {
            workspaceId: rebuildScope.workspaceId,
            ...(rebuildScope.projectNumber !== undefined
                ? { projectNumber: rebuildScope.projectNumber }
                : {}),
        })
        const stats = createdVectorManager.getStats()

        if (!result.success) {
            const firstErr = result.firstError !== null ? ` (${formatCliError(result.firstError)})` : ''
            process.stderr.write(
                `Rebuild index failed: ${String(result.failed)} entries could not be indexed${firstErr}\n`
            )
            if (options.json !== false) {
                process.stdout.write(JSON.stringify({ status: 'failed', ...result, stats }, null, 2) + '\n')
            }
            exitCode = 1
        } else {
            writeCliResult(
                { status: 'success', stats },
                options.json,
                `Rebuilt vector index (${String(stats.itemCount)} vectors)`
            )
        }
    } catch (e) {
        process.stderr.write(`Rebuild index failed: ${formatCliError(e)}\n`)
        exitCode = 1
    } finally {
        await vectorManager?.dispose().catch(() => undefined)
        db.close()
    }
    if (exitCode !== 0) {
        process.exitCode = exitCode
    }
}
