/**
 * [BOUNDARY] CLI export/import commands validate scope and paths before opening SQLite (skipped only for `--dump-config`).
 * [INVARIANT] Rejects wildcard `'*'` on single-file/directory exports and import writes, requires explicit `--dest` on `:memory:`, and disposes dynamic `VectorSearchManager` instances.
 */
import type { Command } from 'commander'
import { type z } from 'zod'
import type { IDatabaseAdapter } from '../../database/core/interfaces.js'
import type { JournalEntry } from '../../types/index.js'
import { 
    ioExportJsonOptionsSchema,
    ioExportMarkdownOptionsSchema,
    ioImportMarkdownOptionsSchema,
    ioImportExternalOptionsSchema 
} from '../schemas.js'
import {
    assertSafeCliDir,
    assertSafeCliOutputFile,
    assertValidRawCliWorkspaceFlag,
    getCliCommandDb as getDb,
    resolveCliServerOptions,
    writeSafeCliOutputFile,
} from './db-helper.js'
import { formatCliError, stripAnsiAndControlChars, writeCliResult } from './cli-output.js'
import { exportEntriesToMarkdown, importMarkdownEntries, processImportBatch } from '../../markdown/index.js'
import type { VectorSearchManager } from '../../vector/vector-search-manager/index.js'
import { resolveCliQueryScope } from '../../utils/workspace-resolver.js'
import { collectExternalMarkdownFiles } from './io-external-helpers.js'
import { resolveImportWriteScope } from './io-import-scope.js'
export { resolveImportWriteScope } from './io-import-scope.js'
import * as path from 'node:path'

export const exportJsonSchema = ioExportJsonOptionsSchema
export const exportMarkdownSchema = ioExportMarkdownOptionsSchema
export const importMarkdownSchema = ioImportMarkdownOptionsSchema
export const importExternalSchema = ioImportExternalOptionsSchema

function fetchAllWorkspaceEntries(
    db: IDatabaseAdapter,
    workspaceId: string | undefined,
    projectNumber?: number
): JournalEntry[] {
    const PAGE_SIZE = 1000
    const entries: JournalEntry[] = []
    for (let offset = 0; ; offset += PAGE_SIZE) {
        const page = db.getEntriesPage(offset, PAGE_SIZE, workspaceId, projectNumber).entries
        entries.push(...page)
        if (page.length < PAGE_SIZE) break
    }
    return entries
}

/**
 * [INVARIANT] Validates single-file/directory export scope and rejects wildcard `'*'` before opening SQLite.
 */
function resolvePreDbExportScope(
    options: z.infer<typeof exportJsonSchema> | z.infer<typeof exportMarkdownSchema>,
    command: Command,
    modeLabel: 'single-file' | 'single-directory'
): { preResolved: ReturnType<typeof resolveCliServerOptions>; workspaceId: string | undefined; projectNumber: number | undefined } {
    assertValidRawCliWorkspaceFlag(options.workspace)
    if (
        options.workspace?.trim() === '*' ||
        (options.workspace === undefined && options.defaultWorkspaceId?.trim() === '*')
    ) {
        throw new Error(`Workspace '*' cannot be used for a ${modeLabel} export.`)
    }
    const preResolved = resolveCliServerOptions(options, command)
    const { workspaceId, projectNumber } = resolveCliQueryScope(
        options.workspace,
        options.defaultProject,
        preResolved.serverOptions
    )
    if (workspaceId === '*') throw new Error(`Workspace '*' cannot be used for a ${modeLabel} export.`)
    return { preResolved, workspaceId, projectNumber }
}

function emitImportResult(
    label: string,
    result: { success: boolean; created: number; updated: number; skipped: number; errors: readonly unknown[] },
    json: boolean | undefined
): void {
    const summary = result.success
        ? `${label} import finished (${String(result.created)} created, ${String(result.updated)} updated, ${String(result.skipped)} skipped).`
        : `${label} import failed (${String(result.errors.length)} errors).`
    if (!result.success && json === false) {
        process.stderr.write(`${summary}\n`)
    } else {
        writeCliResult(result, json, summary)
    }
    if (!result.success) {
        process.exitCode = 1
    }
}

async function preValidateImportAction(
    options: z.infer<typeof importMarkdownSchema> | z.infer<typeof importExternalSchema>,
    command: Command,
    modeLabel: string,
    errorPrefix: string
): Promise<{ preResolved: ReturnType<typeof resolveCliServerOptions>; preResolvedDir: string } | undefined> {
    try {
        assertValidRawCliWorkspaceFlag(options.workspace)
        if (options.workspace?.trim() === '*') {
            throw new Error("Workspace '*' cannot be used for import writes")
        }
        const preResolved = resolveCliServerOptions(options, command)
        const preResolvedDir = await assertSafeCliDir(
            options.dir,
            modeLabel,
            preResolved.serverOptions.allowedIoRoots
        )
        resolveImportWriteScope(options, preResolved.serverOptions)
        return { preResolved, preResolvedDir }
    } catch (e) {
        process.stderr.write(`${errorPrefix}: ${formatCliError(e)}\n`)
        process.exitCode = 1
        return undefined
    }
}

export async function exportJsonAction(options: z.infer<typeof exportJsonSchema>, command: Command): Promise<void> {
    let preResolvedScope: ReturnType<typeof resolvePreDbExportScope> | undefined
    let defaultRawDest: string | undefined
    if (options.dumpConfig !== true) {
        try {
            preResolvedScope = resolvePreDbExportScope(options, command, 'single-file')
            if (options.dest === undefined && preResolvedScope.preResolved.serverOptions.dbPath === ':memory:') {
                throw new Error("Explicit --dest is required when exporting from ':memory:'.")
            }
            if (options.dest === undefined) {
                const timestamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
                defaultRawDest = path.resolve(
                    path.dirname(preResolvedScope.preResolved.serverOptions.dbPath),
                    'backups',
                    `journal_export_${timestamp}.json`
                )
            }
            await assertSafeCliOutputFile(
                options.dest ?? defaultRawDest ?? '',
                '--dest',
                preResolvedScope.preResolved.serverOptions.allowedIoRoots
            )
        } catch (e) {
            process.stderr.write(`JSON export failed: ${formatCliError(e)}\n`)
            process.exitCode = 1
            return
        }
    }
    const { db, serverOptions } = await getDb(
        options,
        command,
        preResolvedScope !== undefined ? { preResolved: preResolvedScope.preResolved } : undefined
    )
    let exitCode = 0
    try {
        const { workspaceId, projectNumber } =
            preResolvedScope ?? resolveCliQueryScope(options.workspace, options.defaultProject, serverOptions)
        if (workspaceId === '*') throw new Error("Workspace '*' cannot be used for a single-file export.")
        const entries = fetchAllWorkspaceEntries(db, workspaceId, projectNumber)

        if (options.dest === undefined && serverOptions.dbPath === ':memory:') {
            throw new Error("Explicit --dest is required when exporting from ':memory:'.")
        }
        let rawDest = options.dest ?? defaultRawDest
        if (rawDest === undefined) {
            const timestamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
            rawDest = path.resolve(
                path.dirname(serverOptions.dbPath),
                'backups',
                `journal_export_${timestamp}.json`
            )
        }
        const jsonPayload = JSON.stringify({ exportedAt: new Date().toISOString(), count: entries.length, entries }, null, 2)
        const destPath = await writeSafeCliOutputFile(
            rawDest,
            '--dest',
            jsonPayload,
            serverOptions.allowedIoRoots
        )
        const filename = path.basename(destPath)
        const sizeBytes = Buffer.byteLength(jsonPayload, 'utf-8')

        writeCliResult(
            { filename, path: destPath, sizeBytes, count: entries.length },
            options.json,
            `Exported ${String(entries.length)} entries to ${stripAnsiAndControlChars(destPath, { preserveNewlines: false })}.`
        )
    } catch (e) {
        process.stderr.write(`JSON export failed: ${formatCliError(e)}\n`)
        exitCode = 1
    } finally {
        db.close()
    }
    if (exitCode !== 0) {
        process.exitCode = exitCode
    }
}

export async function exportMarkdownAction(options: z.infer<typeof exportMarkdownSchema>, command: Command): Promise<void> {
    let preResolvedDir: string | undefined
    let preResolvedScope: ReturnType<typeof resolvePreDbExportScope> | undefined
    if (options.dumpConfig !== true) {
        try {
            preResolvedScope = resolvePreDbExportScope(options, command, 'single-directory')
            preResolvedDir = await assertSafeCliDir(
                options.dir,
                'markdown export',
                preResolvedScope.preResolved.serverOptions.allowedIoRoots
            )
        } catch (e) {
            process.stderr.write(`Markdown export failed: ${formatCliError(e)}\n`)
            process.exitCode = 1
            return
        }
    }
    const { db, serverOptions } = await getDb(
        options,
        command,
        preResolvedScope !== undefined ? { preResolved: preResolvedScope.preResolved } : undefined
    )
    let exitCode = 0
    try {
        const resolvedDir =
            preResolvedDir ??
            (await assertSafeCliDir(options.dir, 'markdown export', serverOptions.allowedIoRoots))
        const { workspaceId, projectNumber } =
            preResolvedScope ?? resolveCliQueryScope(options.workspace, options.defaultProject, serverOptions)
        if (workspaceId === '*') throw new Error("Workspace '*' cannot be used for a single-directory export.")
        const entries = fetchAllWorkspaceEntries(db, workspaceId, projectNumber)
        
        const exportable = entries.map(e => ({
            id: e.id,
            content: e.content,
            entryType: e.entryType,
            timestamp: e.timestamp,
            tags: e.tags,
            ...(e.significanceType !== null ? { significance: e.significanceType } : {}),
            ...(e.workspaceId !== undefined ? { workspaceId: e.workspaceId } : {}),
            ...(e.projectNumber !== undefined && e.projectNumber !== null ? { projectNumber: e.projectNumber } : {}),
        }))

        const effectiveRoots =
            serverOptions.allowedIoRoots !== undefined && serverOptions.allowedIoRoots.length > 0
                ? serverOptions.allowedIoRoots
                : [resolvedDir]
        const result = await exportEntriesToMarkdown(exportable, resolvedDir, db, effectiveRoots)
        const summary = result.success
            ? `Markdown export finished (${String(result.exported_count)} entries).`
            : `Markdown export failed (${String((result.errors ?? []).length)} errors).`
        if (!result.success && options.json === false) {
            process.stderr.write(`${summary}\n`)
        } else {
            writeCliResult(result, options.json, summary)
        }
        if (!result.success) {
            process.exitCode = 1
        }
    } catch (e) {
        process.stderr.write(`Export markdown failed: ${formatCliError(e)}\n`)
        exitCode = 1
    } finally {
        db.close()
    }
    if (exitCode !== 0) {
        process.exitCode = exitCode
    }
}

export async function importMarkdownAction(options: z.infer<typeof importMarkdownSchema>, command: Command): Promise<void> {
    const preCheck =
        options.dumpConfig !== true
            ? await preValidateImportAction(options, command, 'markdown import', 'Import markdown failed')
            : undefined
    if (options.dumpConfig !== true && preCheck === undefined) return
    const { db, serverOptions } = await getDb(options, command, { preResolved: preCheck?.preResolved })
    let exitCode = 0
    let vectorManager: VectorSearchManager | undefined
    try {
        const resolvedDir =
            preCheck?.preResolvedDir ??
            (await assertSafeCliDir(options.dir, 'markdown import', serverOptions.allowedIoRoots))
        const { workspaceId, projectNumber } = resolveImportWriteScope(options, serverOptions)
        const { VectorSearchManager: VectorSearchManagerCtor } = await import(
            '../../vector/vector-search-manager/index.js'
        )
        vectorManager = new VectorSearchManagerCtor(db, { modelName: serverOptions.embeddingModel })

        const effectiveRoots =
            serverOptions.allowedIoRoots !== undefined && serverOptions.allowedIoRoots.length > 0
                ? serverOptions.allowedIoRoots
                : [resolvedDir]
        const result = await importMarkdownEntries(
            resolvedDir,
            db,
            {
                limit: 100000,
                ...(workspaceId !== undefined ? { workspaceId } : {}),
                ...(projectNumber !== undefined ? { project_number: projectNumber } : {}),
                config: serverOptions,
            },
            vectorManager,
            effectiveRoots
        )

        emitImportResult('Markdown', result, options.json)
    } catch (e) {
        process.stderr.write(`Import markdown failed: ${formatCliError(e)}\n`)
        exitCode = 1
    } finally {
        if (vectorManager !== undefined) {
            try {
                await vectorManager.dispose()
            } catch (err: unknown) {
                process.stderr.write(`Import teardown warning (vectorManager.dispose): ${formatCliError(err)}\n`)
            }
        }
        db.close()
    }
    if (exitCode !== 0) {
        process.exitCode = exitCode
    }
}

export async function importExternalAction(options: z.infer<typeof importExternalSchema>, command: Command): Promise<void> {
    let preCheck: Awaited<ReturnType<typeof preValidateImportAction>>
    if (options.dumpConfig !== true) {
        if (!options.format) {
            process.stderr.write('Import external failed: --format is required for external import\n')
            process.exitCode = 1
            return
        }
        preCheck = await preValidateImportAction(options, command, 'external import', 'Import external failed')
        if (preCheck === undefined) return
    }
    const { db, serverOptions } = await getDb(options, command, { preResolved: preCheck?.preResolved })
    let exitCode = 0
    let vectorManager: VectorSearchManager | undefined
    try {
        if (!options.format) throw new Error('--format is required for external import')
        const resolvedDir =
            preCheck?.preResolvedDir ??
            (await assertSafeCliDir(options.dir, 'external import', serverOptions.allowedIoRoots))
        const { workspaceId, projectNumber } = resolveImportWriteScope(options, serverOptions)
        const { VectorSearchManager: VectorSearchManagerCtor } = await import(
            '../../vector/vector-search-manager/index.js'
        )
        vectorManager = new VectorSearchManagerCtor(db, { modelName: serverOptions.embeddingModel })
        const { parsedFiles, errors } = await collectExternalMarkdownFiles(
            resolvedDir,
            options.format,
            options.limit ?? 500,
            serverOptions.allowedIoRoots
        )
        const result = await processImportBatch(
            parsedFiles,
            db,
            {
                ...(workspaceId !== undefined ? { workspaceId } : {}),
                ...(projectNumber !== undefined ? { project_number: projectNumber } : {}),
                config: serverOptions,
            },
            vectorManager
        )
        if (errors.length > 0) {
            result.success = false
            result.errors.push(...errors)
        }
        emitImportResult('External', result, options.json)
    } catch (e) {
        process.stderr.write(`Import external failed: ${formatCliError(e)}\n`)
        exitCode = 1
    } finally {
        if (vectorManager !== undefined) {
            try {
                await vectorManager.dispose()
            } catch (err: unknown) {
                process.stderr.write(`Import teardown warning (vectorManager.dispose): ${formatCliError(err)}\n`)
            }
        }
        db.close()
    }
    if (exitCode !== 0) {
        process.exitCode = exitCode
    }
}
