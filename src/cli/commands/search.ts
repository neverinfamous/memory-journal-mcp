import type { Command } from 'commander'
import { type z } from 'zod'
import { ValidationError } from '../../types/errors.js'
import { searchOptionsSchema } from '../schemas.js'
import { isRecord } from '../../utils/type-guards.js'
import {
    assertValidRawCliWorkspaceFlag,
    getCliCommandDb as getDb,
    resolveCliReadScope,
    resolveCliServerOptions,
} from './db-helper.js'
import { resolveCliQueryScope } from '../../utils/workspace-resolver.js'
import { formatCliError, writeCliResult } from './cli-output.js'

export const searchSchema = searchOptionsSchema

function preValidateSearchScope(
    options: z.infer<typeof searchSchema>,
    command: Command
): ReturnType<typeof resolveCliServerOptions> {
    const preResolved = resolveCliServerOptions(options, command)
    const trimmedWs = options.workspace?.trim()
    resolveCliQueryScope(
        trimmedWs !== undefined && trimmedWs !== '' ? trimmedWs : undefined,
        options.defaultProject,
        preResolved.serverOptions
    )
    return preResolved
}

function resolveSearchQuery(
    query: string | undefined,
    options: z.infer<typeof searchSchema>
): string | undefined {
    const candidates: readonly (readonly [string, string | undefined])[] = [
        ['query', query],
        ['--query', options.query],
        ['--term', options.term],
        ['--keyword', options.keyword],
    ]
    let resolved: { label: string; value: string } | undefined
    for (const [label, raw] of candidates) {
        if (raw === undefined) continue
        const trimmed = raw.trim()
        if (trimmed === '') {
            throw new ValidationError(`Search query ${label} cannot be blank.`)
        }
        if (resolved !== undefined && resolved.value !== trimmed) {
            throw new ValidationError(
                `Conflicting search query values provided via ${resolved.label} and ${label}.`
            )
        }
        resolved ??= { label, value: trimmed }
    }
    return resolved?.value
}

async function executeCliSearch(
    db: Awaited<ReturnType<typeof getDb>>['db'],
    serverOptions: Awaited<ReturnType<typeof getDb>>['serverOptions'],
    finalQuery: string,
    options: z.infer<typeof searchSchema>
): Promise<unknown> {
    const mode = options.mode ?? 'auto'
    // [INTENT] Match live `search --help` default ("50").
    const limit = options.limit ?? 50
    const { workspaceId, projectNumber } = resolveCliReadScope(db, serverOptions, options)
    const workspaceFilter = workspaceId !== undefined ? { workspaceId } : {}
    const projectFilter = projectNumber !== undefined ? { projectNumber } : {}

    if (mode === 'semantic' || mode === 'hybrid') {
        const { VectorSearchManager } = await import('../../vector/vector-search-manager/index.js')
        const manager = new VectorSearchManager(db, { modelName: serverOptions.embeddingModel })
        try {
            if (mode === 'semantic') {
                return await manager.search(finalQuery, limit, 0.25, workspaceId, projectNumber)
            }
            const { hybridSearch } = await import('../../handlers/tools/search/hybrid.js')
            return await hybridSearch(finalQuery, db, manager, { limit, ...workspaceFilter, ...projectFilter })
        } finally {
            await manager.dispose().catch((err: unknown) => {
                process.stderr.write(`Warning: failed to dispose vector manager: ${formatCliError(err)}\n`)
            })
        }
    }
    return db.searchEntries(finalQuery, {
        limit,
        fuzzy_match: mode === 'auto',
        auto_correct: mode === 'auto',
        ...workspaceFilter,
        ...projectFilter,
    })
}

export async function searchAction(query: string | undefined, options: z.infer<typeof searchSchema>, command: Command): Promise<void> {
    if (options.dumpConfig === true) {
        let preResolved: ReturnType<typeof resolveCliServerOptions>
        try {
            assertValidRawCliWorkspaceFlag(options.workspace)
            preResolved = preValidateSearchScope(options, command)
        } catch (e) {
            process.stderr.write(`Search failed: ${formatCliError(e)}\n`)
            process.exitCode = 1
            return
        }
        await getDb(options, command, { preResolved })
        return
    }
    let finalQuery: string | undefined
    try {
        assertValidRawCliWorkspaceFlag(options.workspace)
        finalQuery = resolveSearchQuery(query, options)
    } catch (e) {
        process.stderr.write(`Search failed: ${formatCliError(e)}\n`)
        process.exitCode = 1
        return
    }
    if (finalQuery === undefined) {
        process.stderr.write("🛠️ AUTONOMOUS HEALING: Missing search query. You must provide a query as a positional argument (e.g. `memory-journal-mcp search \"query\"`) or via a flag (e.g. `memory-journal-mcp search --query \"query\"`).\n")
        process.exitCode = 1
        return
    }

    let preResolved: ReturnType<typeof resolveCliServerOptions>
    try {
        preResolved = preValidateSearchScope(options, command)
    } catch (e) {
        process.stderr.write(`Search failed: ${formatCliError(e)}\n`)
        process.exitCode = 1
        return
    }
    const { db, serverOptions } = await getDb(options, command, { preResolved })
    let failed = false

    try {
        const result = await executeCliSearch(db, serverOptions, finalQuery, options)
        const matchCount = Array.isArray(result)
            ? result.length
            : isRecord(result) && Array.isArray(result['results'])
              ? result['results'].length
              : 0
        writeCliResult(result, options.json, `Search matched ${String(matchCount)} entries.`)
    } catch (e) {
        failed = true
        process.stderr.write(`Search failed: ${formatCliError(e)}\n`)
    } finally {
        db.close()
    }
    if (failed) {
        process.exitCode = 1
    }
}

function resolveSessionSearchQuery(
    args: readonly string[],
    options: z.infer<typeof searchSchema>
): string {
    const cleanedArgs: string[] = []
    for (const arg of args) {
        const trimmed = arg.trim()
        if (trimmed === '') {
            throw new ValidationError('Search query argument cannot be blank.')
        }
        cleanedArgs.push(trimmed)
    }
    const flagQuery = resolveSearchQuery(undefined, options)
    const terms = [...cleanedArgs, ...(flagQuery !== undefined ? [flagQuery] : [])]
    return terms.length > 0 ? `session ${terms.join(' ')}` : 'session summary'
}

export async function sessionAction(
    args: string[],
    options: z.infer<typeof searchSchema>,
    command: Command
): Promise<void> {
    if (options.dumpConfig === true) {
        await searchAction(undefined, options, command)
        return
    }
    let finalQuery: string
    try {
        finalQuery = resolveSessionSearchQuery(args, options)
    } catch (e) {
        process.stderr.write(`Search failed: ${formatCliError(e)}\n`)
        process.exitCode = 1
        return
    }
    // [INVARIANT] Omit alias flags without `delete` (avoids dictionary-mode transition) so searchAction does not conflict the synthesized positional query against the original flag.
    const rest = Object.fromEntries(
        Object.entries(options).filter(([k]) => k !== 'query' && k !== 'term' && k !== 'keyword')
    ) as z.infer<typeof searchSchema>
    await searchAction(finalQuery, rest, command)
}
