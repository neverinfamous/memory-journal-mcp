import type { IDatabaseAdapter } from '../../database/core/interfaces.js'
import type { RelationshipType, ToolHandlerConfig } from '../../types/index.js'
import { z } from 'zod'
import { AuthorizationError, ValidationError } from '../../types/errors.js'
import type { CliCommandLike } from '../../utils/config-resolver.js'
import { isRecord } from '../../utils/type-guards.js'
import { CliExitError, resolveCliServerOptions } from './db-core.js'
import { resolveEntryAnchors } from '../../handlers/tools/core/entry-anchors.js'
import { linkRequestedRelationships } from '../../handlers/tools/relationship-linking.js'
import { formatCliError } from './cli-output.js'
import {
    getDb,
    parseContent,
    parseFrontmatter,
    parseMetadata,
    buildEntryPayload,
    type EntryPayload,
} from './entry-payload.js'
import {
    applyCliEntryFlagAliases,
    extractHealedEntryOptions,
    validateCliEntryContent,
    type HealedEntryOptions,
} from './entry-payload-helpers.js'
import { createNullProtoRecord } from './entry-payload-parsers.js'
import {
    autoPopulateCliSuggestedLinks,
    handleCliDryRunLinks,
} from './entry-link-helpers.js'

export { getDb, parseContent, parseFrontmatter, buildEntryPayload, type EntryPayload }
export { updateEntryAction } from './entry-update-action.js'

export function handleCliEntryError(e: unknown, actionLabel: 'create' | 'update'): number {
    if (e instanceof CliExitError) {
        return e.exitCode
    }
    if (e instanceof z.ZodError) {
        const issues = e.issues
        if (issues.length > 0) {
            process.stderr.write(
                `Validation Error:\n${issues.map((err) => `- ${formatCliError(err.path.join('.'))}: ${formatCliError(err.message)}`).join('\n')}\n`
            )
        } else {
            process.stderr.write(`Validation Error:\n${formatCliError(e)}\n`)
        }
    } else if (e instanceof Error && e.message.includes('FOREIGN KEY constraint failed')) {
        process.stderr.write(
            `🛠️ AUTONOMOUS HEALING: A FOREIGN KEY constraint failed. This usually means a target_id specified in relationships (or relatedIds) does not exist, or the project ID is invalid. Ensure you are passing a valid Entry ID (not a project ID) for relationships, and a valid project ID.\n`
        )
    } else {
        process.stderr.write(
            `Failed to ${actionLabel} entry: ${formatCliError(e)}\n`
        )
    }
    return 1
}

async function loadCliEntryContentAndPayload(
    options: HealedEntryOptions,
    config: ToolHandlerConfig
): Promise<{
    content: string
    metadata: Record<string, unknown>
    payload: EntryPayload
}> {
    const rawContent = await parseContent(options)
    const { frontmatter, body } = parseFrontmatter(rawContent)
    let content = body

    if (options.title !== undefined) {
        const trimmedTitle = options.title.trim()
        if (trimmedTitle === '') {
            throw new ValidationError('--title cannot be blank.')
        }
        if (!content.startsWith('# ')) {
            content = `# ${trimmedTitle}\n\n${content}`
        }
    }
    validateCliEntryContent(content)

    const metadata = createNullProtoRecord()
    Object.assign(metadata, frontmatter, parseMetadata(options.metadata))
    const payload = buildEntryPayload(options, metadata, config, content)
    return { content, metadata, payload }
}

function parseLinkWarning(msg: string): { targetId: number; error: string } | null {
    const marker = '-> #'
    const suffix = ' was not created: '
    let searchFrom = 0
    while (searchFrom < msg.length) {
        const markerIdx = msg.indexOf(marker, searchFrom)
        if (markerIdx === -1) return null
        const digitsStart = markerIdx + marker.length
        let digitsEnd = digitsStart
        while (digitsEnd < msg.length) {
            const code = msg.charCodeAt(digitsEnd)
            if (code < 48 || code > 57) break
            digitsEnd++
        }
        if (digitsEnd > digitsStart && msg.startsWith(suffix, digitsEnd)) {
            const errorStart = digitsEnd + suffix.length
            if (errorStart < msg.length) {
                return {
                    targetId: Number(msg.slice(digitsStart, digitsEnd)),
                    error: msg.slice(errorStart),
                }
            }
        }
        searchFrom = digitsStart
    }
    return null
}

export function linkCliEntryRelationships(
    db: IDatabaseAdapter,
    entryId: number,
    payload: EntryPayload,
    workspaceId: string | undefined,
    projectNumber: number | undefined
): { target_id: number; error: string }[] {
    const linkRequests: { targetId: number; relationType: RelationshipType }[] = [
        ...payload.relatedIds.map((targetId) => ({ targetId, relationType: 'references' as const })),
        ...payload.relationships.map((rel) => ({
            targetId: rel.target_id,
            relationType: rel.relation_type,
        })),
    ]
    if (linkRequests.length === 0) return []
    const warnings = linkRequestedRelationships(
        db,
        entryId,
        linkRequests,
        workspaceId,
        projectNumber
    )
    return warnings.map((msg) => {
        const parsed = parseLinkWarning(msg)
        return {
            target_id: parsed !== null ? parsed.targetId : 0,
            error: parsed !== null ? parsed.error : msg,
        }
    })
}

export function writeCliEntryResult(
    entry: { id: number; version?: number | undefined },
    linkFailures: { target_id: number; error: string }[],
    jsonOutput: boolean | undefined,
    verb: 'created' | 'updated',
    mutateProcessExitCode = true
): void {
    if (linkFailures.length > 0 && mutateProcessExitCode) {
        process.exitCode = 1
    }

    if (jsonOutput === true) {
        const sanitizedLinkFailures = linkFailures.map((f) => ({
            target_id: f.target_id,
            error: formatCliError(f.error),
        }))
        process.stdout.write(
            JSON.stringify({
                status: linkFailures.length > 0 ? 'partial' : 'success',
                id: entry.id,
                version: entry.version,
                ...(sanitizedLinkFailures.length > 0
                    ? { entryPersisted: true, linkFailures: sanitizedLinkFailures }
                    : {}),
            }) + '\n'
        )
    } else {
        const versionSuffix =
            verb === 'updated' && entry.version !== undefined ? ` to version ${String(entry.version)}` : ''
        process.stdout.write(`Successfully ${verb} entry #${String(entry.id)}${versionSuffix}\n`)
        for (const failure of linkFailures) {
            process.stderr.write(
                `Warning: entry #${String(entry.id)} was ${verb}, but linking to #${String(failure.target_id)} failed: ${formatCliError(failure.error)}\n`
            )
        }
    }
}

const CLI_CREATE_SCOPE_SCHEMA = z.object({
    workspace_id: z
        .string()
        .min(
            1,
            'workspace_id (repository name) is required. It could not be auto-resolved from project_number or current directory.'
        )
        .max(255, 'workspace_id must be 255 characters or fewer.'),
    project_number: z
        .number({
            error: 'project_number is required. Entries must be assigned to a valid project.',
        })
        .int()
        .positive('project_number must be a positive project id.'),
})

function validateCliCreateScope(payload: EntryPayload): string {
    let resolvedWs = payload.workspaceId?.trim()
    // [INVARIANT] `*` is an admin read override and can never be a write target.
    if (resolvedWs === '*') {
        throw new ValidationError(
            "workspace_id '*' cannot be used to create an entry. Pass a concrete workspace.",
            { workspaceId: '*' }
        )
    }
    // [INVARIANT] Treat literal 'test' as unresolved so CLI creates fail closed on test-fixture leakage or fallback directory names.
    if (resolvedWs === undefined || resolvedWs === '' || resolvedWs.toLowerCase() === 'test') {
        resolvedWs = undefined
    }
    const parsedScope = CLI_CREATE_SCOPE_SCHEMA.parse({
        workspace_id: resolvedWs,
        project_number: payload.projectNumber,
    })
    return parsedScope.workspace_id
}

async function resolveCliCreateAuthor(
    options: HealedEntryOptions,
    resolvedWs: string,
    db: IDatabaseAdapter,
    config: ToolHandlerConfig
): Promise<string | undefined> {
    if (options.team !== true) return undefined
    const [{ resolveTeamCreateAuthor }, { canonicalizeTeamAuthor }] = await Promise.all([
        import('../../handlers/tools/team/admin-tools/create-author-helper.js'),
        import('../../handlers/tools/team/rbac.js'),
    ])
    const authorResult = resolveTeamCreateAuthor(undefined, db, config, resolvedWs)
    if ('errorResponse' in authorResult) {
        throw new AuthorizationError(String(authorResult.errorResponse['error']))
    }
    return canonicalizeTeamAuthor(db, authorResult.author, resolvedWs)
}

async function persistAndLinkCliEntry(params: {
    db: IDatabaseAdapter
    content: string
    payload: Awaited<ReturnType<typeof loadCliEntryContentAndPayload>>['payload']
    resolvedWs: string
    resolvedAnchors: Awaited<ReturnType<typeof resolveEntryAnchors>>
    resolvedAuthor: string | undefined
    isTeam: boolean
    json: boolean | undefined
    inProcess: boolean
}): Promise<number | undefined> {
    const { db, content, payload, resolvedWs, resolvedAnchors, resolvedAuthor, isTeam, json, inProcess } = params
    const newEntry = db.createEntry({
        content,
        entryType: payload.entryType,
        significanceType: payload.significanceType,
        tags: payload.tags,
        projectNumber: payload.projectNumber,
        workspaceId: resolvedWs,
        trustScore: payload.trustScore,
        impactScore: payload.impactScore,
        validationStatus: payload.validationStatus,
        sessionId: payload.sessionId,
        autoContext: payload.autoContextStr,
        ...(resolvedAnchors !== undefined ? { anchors: resolvedAnchors } : {}),
        ...(isTeam && resolvedAuthor !== undefined
            ? { isPersonal: false, author: resolvedAuthor }
            : {}),
    })
    await autoPopulateCliSuggestedLinks({
        db, entry: newEntry, workspaceId: resolvedWs, projectNumber: payload.projectNumber,
        sessionId: payload.sessionId, relationships: payload.relationships,
        relatedIds: payload.relatedIds, autoLink: payload.autoLink,
    })
    const effectiveProjectNumber =
        typeof newEntry.projectNumber === 'number' && newEntry.projectNumber > 0
            ? newEntry.projectNumber
            : payload.projectNumber
    const linkFailures = linkCliEntryRelationships(db, newEntry.id, payload, resolvedWs, effectiveProjectNumber)
    db.flushSave()
    writeCliEntryResult(newEntry, linkFailures, json, 'created', !inProcess)
    return linkFailures.length > 0 && inProcess ? 1 : undefined
}

async function runCreateEntry(
    options: HealedEntryOptions,
    command: CliCommandLike,
    inProcess = false
): Promise<number | undefined> {
    let db: IDatabaseAdapter | undefined
    let exitCode: number | undefined

    try {
        const preResolved = resolveCliServerOptions(options, command, { throwOnExit: inProcess })
        if (options.dumpConfig === true) {
            const { dumpConfigAndExit } = await import('../dump-config.js')
            await dumpConfigAndExit(
                preResolved.dumpConfigPayload,
                inProcess ? { exit: () => { throw new CliExitError(0) } } : undefined
            )
            return undefined
        }
        const { content, payload } = await loadCliEntryContentAndPayload(options, preResolved.serverOptions)
        const resolvedWs = validateCliCreateScope(payload)
        const loaded = await getDb(options, command, { throwOnExit: inProcess, preResolved })
        db = loaded.db
        const { config } = loaded
        const resolvedAuthor = await resolveCliCreateAuthor(options, resolvedWs, db, config)
        const resolvedAnchors = await resolveEntryAnchors(
            payload.anchors,
            payload.autoContextStr,
            resolvedWs,
            { db, config }
        )

        if (options.dryRunLinks === true) {
            handleCliDryRunLinks({
                db,
                workspaceId: resolvedWs,
                projectNumber: payload.projectNumber,
                sessionId: payload.sessionId,
                anchors: resolvedAnchors,
                json: options.json,
            })
            return undefined
        }

        exitCode = await persistAndLinkCliEntry({
            db, content, payload, resolvedWs, resolvedAnchors, resolvedAuthor,
            isTeam: options.team === true, json: options.json, inProcess,
        })
    } catch (e) {
        exitCode = handleCliEntryError(e, 'create')
    } finally {
        db?.close()
    }
    return exitCode
}

function isCliCommandLike(val: unknown): val is CliCommandLike {
    return (
        isRecord(val) &&
        typeof val['name'] === 'function' &&
        typeof val['getOptionValueSource'] === 'function'
    )
}

export function extractCliCommandAndRawOptions(
    args: unknown[],
    fallbackName: string
): { command: CliCommandLike; rawOptions: unknown; restArgs: unknown[] } {
    const rawCommand = args.length > 0 ? args[args.length - 1] : undefined
    const command: CliCommandLike = isCliCommandLike(rawCommand)
        ? rawCommand
        : { name: () => fallbackName, getOptionValueSource: () => undefined }
    const rawOptions = args.length > 1 ? args[args.length - 2] : {}
    const restArgs = args.length > 2 ? args.slice(0, args.length - 2) : []
    return { command, rawOptions, restArgs }
}

export async function createEntryAction(...args: unknown[]): Promise<void> {
    const { command, rawOptions, restArgs } = extractCliCommandAndRawOptions(args, 'create')
    let options: HealedEntryOptions
    try {
        options = extractHealedEntryOptions(rawOptions)
        applyCliEntryFlagAliases(options, restArgs)
    } catch (e) {
        const exitCode = handleCliEntryError(e, 'create')
        process.exit(exitCode)
    }
    const exitCode = await runCreateEntry(options, command)
    if (exitCode !== undefined) process.exit(exitCode)
}

export async function createEntryFromFileInProcess(options: {
    file: string
    dryRunLinks?: boolean | undefined
}): Promise<number> {
    if (options.file.trim().length === 0) {
        process.stderr.write('Error: Must provide a non-empty --file path for in-process entry creation.\n')
        return 1
    }
    const healedOptions: HealedEntryOptions = {
        file: options.file,
        ...(options.dryRunLinks === true ? { dryRunLinks: true } : {}),
    }
    const stubCommand: CliCommandLike = {
        name: () => 'create',
        getOptionValueSource: (key: string) =>
            Object.hasOwn(healedOptions, key) ? 'cli' : 'default',
    }
    const exitCode = await runCreateEntry(healedOptions, stubCommand, true)
    return exitCode ?? 0
}
