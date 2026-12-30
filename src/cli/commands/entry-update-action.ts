import type { IDatabaseAdapter } from '../../database/core/interfaces.js'
import type { RelationshipType, ToolHandlerConfig } from '../../types/index.js'
import { ValidationError, AuthorizationError } from '../../types/errors.js'
import { readBoundedCliInputFile } from './cli-input-reader.js'
import { CliExitError, resolveCliServerOptions } from './db-core.js'
import {
    extractUpdateEntryCliOptions,
    prepareCliEntryUpdate,
    validateCliUpdateArgsAndTarget,
} from './entry-update-helpers.js'
import {
    getDb,
    parseContent,
    parseFrontmatter,
    parseMetadata,
    parseRelationships,
    buildEntryPayload,
    type EntryPayload,
} from './entry-payload.js'
import {
    applyCliEntryFlagAliases,
    firstNonBlankString,
    validateCliEntryContent,
    type HealedEntryOptions,
} from './entry-payload-helpers.js'
import {
    extractCliCommandAndRawOptions,
    handleCliEntryError,
    linkCliEntryRelationships,
    writeCliEntryResult,
} from './entry.js'

interface PreReadUpdateInputs {
    parsedMetadata?: Record<string, unknown> | undefined
    parsedRelationships?: { target_id: number; relation_type: RelationshipType }[] | undefined
    autoContextFileContent?: string | undefined
}

function readPreValidatedUpdateInputs(options: HealedEntryOptions): PreReadUpdateInputs {
    const preRead: PreReadUpdateInputs = {}
    if (typeof options.metadata === 'string') {
        preRead.parsedMetadata = parseMetadata(options.metadata)
    }
    if (typeof options.relFile === 'string') {
        preRead.parsedRelationships = parseRelationships(options.relationships, options.relFile)
    }
    if (typeof options.autoContextFile === 'string') {
        if (options.autoContext !== undefined) {
            throw new ValidationError(
                'Conflicting CLI options: cannot specify both --auto-context and --auto-context-file.'
            )
        }
        try {
            preRead.autoContextFileContent = readBoundedCliInputFile(
                options.autoContextFile,
                '--auto-context-file'
            )
        } catch (e) {
            throw new Error(
                `Failed to read --auto-context-file: ${e instanceof Error ? e.message : String(e)}`,
                { cause: e }
            )
        }
    }
    return preRead
}

function buildUpdatedEntryPayload(
    options: HealedEntryOptions,
    config: ToolHandlerConfig,
    rawContent: string,
    trimmedTargetWs: string | undefined,
    existingWorkspaceId: string | undefined,
    preReadInputs?: PreReadUpdateInputs
): { content: string; payload: EntryPayload; metaSourceWs: string | undefined } {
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
    const metadata: Record<string, unknown> = {}
    Object.setPrototypeOf(metadata, null)
    const parsedMeta = preReadInputs?.parsedMetadata ?? parseMetadata(options.metadata)
    Object.assign(metadata, frontmatter, parsedMeta)
    const metaSourceWs = firstNonBlankString(
        metadata['workspace_id'],
        metadata['workspaceId'],
        metadata['workspace']
    )
    if (metaSourceWs === '*') {
        throw new ValidationError(
            "workspace_id '*' cannot be used to update an entry. Pass a concrete workspace.",
            { workspaceId: '*' }
        )
    }
    const baseOptions: HealedEntryOptions = {
        ...options,
        ...(preReadInputs?.autoContextFileContent !== undefined
            ? { autoContext: preReadInputs.autoContextFileContent, autoContextFile: undefined }
            : {}),
    }
    const effectiveOptions =
        trimmedTargetWs !== undefined
            ? {
                  ...baseOptions,
                  workspaceId: trimmedTargetWs,
                  workspace: trimmedTargetWs,
                  workspace_id: trimmedTargetWs,
              }
            : baseOptions
    let effectiveMetadata = metadata
    if (trimmedTargetWs !== undefined) {
        effectiveMetadata = {}
        Object.setPrototypeOf(effectiveMetadata, null)
        Object.assign(effectiveMetadata, metadata, {
            workspace_id: trimmedTargetWs,
            workspace: trimmedTargetWs,
        })
    }
    const payload = buildEntryPayload(
        effectiveOptions,
        effectiveMetadata,
        config,
        content,
        existingWorkspaceId,
        preReadInputs?.parsedRelationships
    )
    return { content, payload, metaSourceWs }
}

// [INVARIANT] Cross-workspace reassignment must verify 'member' RBAC on both source and target workspaces before ownership check.
async function enforceCliUpdateTeamPermissions(
    db: IDatabaseAdapter,
    config: ToolHandlerConfig,
    entryId: number,
    existingEntry: ReturnType<IDatabaseAdapter['getEntryById']>,
    trimmedTargetWs: string | undefined,
    rawWorkspaceOpt: string | undefined
): Promise<void> {
    const [{ enforceCliTeamRbac }, { checkSingleTeamOwnership }] = await Promise.all([
        import('./db-helper.js'),
        import('../../handlers/tools/team/admin-tools/ownership-helper.js'),
    ])
    enforceCliTeamRbac(db, config, 'member', existingEntry?.workspaceId ?? trimmedTargetWs ?? rawWorkspaceOpt)
    if (
        trimmedTargetWs !== undefined &&
        existingEntry?.workspaceId !== undefined &&
        existingEntry.workspaceId.toLowerCase() !== trimmedTargetWs.toLowerCase()
    ) {
        enforceCliTeamRbac(db, config, 'member', trimmedTargetWs)
    }
    if (existingEntry !== null && existingEntry !== undefined) {
        const denied = checkSingleTeamOwnership(db, { db, teamDb: db, config }, entryId, 'modify', existingEntry.workspaceId)
        if (denied !== null) throw new AuthorizationError(String(denied['error']))
    }
}

function assertNoSelfReferentialEntryLinks(entryId: number, payload: EntryPayload): void {
    if (
        payload.relatedIds.includes(entryId) ||
        payload.relationships.some((rel) => rel.target_id === entryId)
    ) {
        throw new ValidationError(
            `Self-referential relationship rejected: entry #${String(entryId)} cannot link to itself.`
        )
    }
}

async function preValidateAndOpenUpdateDb(
    entryId: number,
    options: HealedEntryOptions,
    command: Parameters<typeof getDb>[1],
    trimmedTargetWs: string | undefined,
    rawWorkspaceOpt: string | undefined
): Promise<{
    db: IDatabaseAdapter
    config: ToolHandlerConfig
    preParsedContent: string | undefined
    preReadInputs: PreReadUpdateInputs
}> {
    const preResolved = resolveCliServerOptions(options, command, { throwOnExit: true })
    const hasExplicitContent = options.file !== undefined || options.content !== undefined
    const preParsedContent = hasExplicitContent ? await parseContent(options) : undefined
    const preReadInputs = readPreValidatedUpdateInputs(options)
    // Validate supplied payload/metadata/relationship/auto-context/type/significance/session-id flags before opening DB.
    const { payload } = buildUpdatedEntryPayload(
        options,
        preResolved.serverOptions,
        preParsedContent ?? 'placeholder',
        trimmedTargetWs,
        rawWorkspaceOpt,
        preReadInputs
    )
    assertNoSelfReferentialEntryLinks(entryId, payload)
    const opened = await getDb(options, command, { throwOnExit: true, preResolved })
    return { db: opened.db, config: opened.config, preParsedContent, preReadInputs }
}

export async function updateEntryAction(...args: unknown[]): Promise<void> {
    const { command, rawOptions, restArgs } = extractCliCommandAndRawOptions(args, 'update')
    let db: IDatabaseAdapter | undefined
    let exitCode: number | undefined
    try {
        const options = extractUpdateEntryCliOptions(rawOptions)
        applyCliEntryFlagAliases(options, restArgs)
        if (options.dumpConfig === true) {
            await getDb(options, command)
            return
        }
        const { entryId, version, rawWorkspaceOpt, trimmedTargetWs } = validateCliUpdateArgsAndTarget(options)
        const opened = await preValidateAndOpenUpdateDb(
            entryId,
            options,
            command,
            trimmedTargetWs,
            rawWorkspaceOpt
        )
        db = opened.db
        const config = opened.config

        const existingEntry = db.getEntryById(entryId, '*')
        // [INVARIANT] Check team RBAC before the null-entry branch so non-members cannot probe entry existence.
        if (options.team === true) {
            await enforceCliUpdateTeamPermissions(db, config, entryId, existingEntry, trimmedTargetWs, rawWorkspaceOpt)
        }
        if (existingEntry === null) {
            process.stderr.write(`Error: Entry #${String(entryId)} not found or version mismatch.\n`)
            throw new CliExitError(1)
        }
        const rawContent = opened.preParsedContent ?? existingEntry.content ?? (await parseContent(options))
        const { content, payload, metaSourceWs } = buildUpdatedEntryPayload(
            options,
            config,
            rawContent,
            trimmedTargetWs,
            existingEntry.workspaceId,
            opened.preReadInputs
        )
        assertNoSelfReferentialEntryLinks(entryId, payload)
        const updates = await prepareCliEntryUpdate({
            entryId,
            version,
            existingEntry,
            rawWorkspaceOpt,
            trimmedTargetWs,
            metaSourceWs,
            content,
            payload,
            config,
            db,
            isTeam: Boolean(options.team),
        })
        const result = db.updateEntry(entryId, updates)
        if (result === null) {
            process.stderr.write(`Error: Entry #${String(entryId)} not found or version mismatch.\n`)
            throw new CliExitError(1)
        }
        const effectiveProjectNumber =
            typeof result.projectNumber === 'number' && result.projectNumber > 0
                ? result.projectNumber
                : payload.projectNumber
        const linkFailures = linkCliEntryRelationships(
            db,
            entryId,
            payload,
            result.workspaceId ?? payload.workspaceId,
            effectiveProjectNumber
        )
        db.flushSave()
        writeCliEntryResult(result, linkFailures, options.json, 'updated')
    } catch (e) {
        exitCode = handleCliEntryError(e, 'update')
    } finally {
        db?.close()
    }
    if (exitCode !== undefined) process.exit(exitCode)
}
