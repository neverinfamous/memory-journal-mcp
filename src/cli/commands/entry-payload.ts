import type { IDatabaseAdapter } from '../../database/core/interfaces.js'
import type {
    EntryType,
    RelationshipType,
    SignificanceType,
    ToolHandlerConfig,
} from '../../types/index.js'
import type { CliCommandLike } from '../../utils/config-resolver.js'
import type { ServerOptions } from '../../server/mcp-server/types.js'
import { resolveProjectContext } from '../../utils/workspace-resolver.js'
import { activeProjectRegistry, pairStoredScope } from '../../utils/write-scope.js'
import { ValidationError } from '../../types/errors.js'
import type { BaseEntryOptionsSchema } from '../schemas.js'
import { readBoundedCliInputFile, readPipedStdinWithTimeout } from './cli-input-reader.js'
import { CliExitError, getCliCommandDb } from './db-core.js'
import {
    assertNoForbiddenProtoKeys,
    createNullProtoRecord,
    parseFrontmatter,
    parseMetadataAnchors,
    sanitizeProtoSafeRecord,
} from './entry-payload-parsers.js'
export { parseFrontmatter }
import {
    UNKNOWN_RECORD_SCHEMA,
    applyCliEntryFlagAliases,
    parseRelationshipArray,
    relationshipsFromMetadata,
    resolveAutoContext,
    resolveEntryTypeAndTags,
    resolveExplicitProjectAndWorkspace,
    resolveScoresAndValidation,
    type HealedEntryOptions,
} from './entry-payload-helpers.js'

const POSITIVE_INT_RE = /^[1-9]\d*$/

export interface EntryPayload {
    entryType: EntryType | undefined
    significanceType: SignificanceType | undefined
    tags: string[] | undefined
    projectNumber: number | undefined
    workspaceId: string | undefined
    hasExplicitProject?: boolean
    hasExplicitWorkspace?: boolean
    trustScore: number | undefined
    impactScore: number | undefined
    validationStatus: 'passed' | 'failed' | 'none' | undefined
    sessionId: string | undefined
    autoContextStr: string | undefined
    relationships: { target_id: number; relation_type: RelationshipType }[]
    relatedIds: number[]
    anchors?: { anchor_path: string; anchor_type: string }[]
    autoLink?: boolean | undefined
}

export async function getDb(
    options: BaseEntryOptionsSchema,
    command: CliCommandLike,
    opts?: {
        throwOnExit?: boolean
        preResolved?: {
            serverOptions: ServerOptions
            dumpConfigPayload?: Record<string, unknown>
            teamDb: string | undefined
        }
    }
): Promise<{ db: IDatabaseAdapter; config: ToolHandlerConfig }> {
    const { db, serverOptions } = await getCliCommandDb(options, command, opts)
    return { db, config: serverOptions }
}

export async function parseContent(options: HealedEntryOptions): Promise<string> {
    const normalizedOptions: HealedEntryOptions = { ...options }
    applyCliEntryFlagAliases(normalizedOptions)
    const file = normalizedOptions.file
    const contentStr = normalizedOptions.content

    if (file !== undefined) {
        return readBoundedCliInputFile(file, '--file')
    }
    if (contentStr !== undefined) {
        return contentStr
    }

    if (!process.stdin.isTTY) {
        const stdinStr = await readPipedStdinWithTimeout()
        if (stdinStr.trim().length > 0) {
            return stdinStr
        }
    } else if (
        options.json !== true &&
        process.stdout.isTTY &&
        process.stderr.isTTY &&
        !process.env['CI'] &&
        !process.env['NonInteractive'] &&
        process.env['TERM']?.trim().toLowerCase() !== 'dumb'
    ) {
        const p = await import('@clack/prompts')
        p.intro('Interactive Entry Creation', { output: process.stderr })

        const titlePrompt = await p.text({
            message: 'Title (optional):',
            placeholder: 'My entry title',
            output: process.stderr,
        })

        if (p.isCancel(titlePrompt)) {
            p.cancel('Operation cancelled.', { output: process.stderr })
            throw new CliExitError(0)
        }

        const contentPrompt = await p.text({
            message: 'Content (for multiline, use --file):',
            placeholder: 'Write your short journal entry here...',
            output: process.stderr,
            validate: (value) => {
                if (!value) return 'Content is required.'
                return undefined
            },
        })

        if (p.isCancel(contentPrompt)) {
            p.cancel('Operation cancelled.', { output: process.stderr })
            throw new CliExitError(0)
        }

        if (titlePrompt) {
            options.title = titlePrompt
        }

        p.outro('Proceeding with entry creation...', { output: process.stderr })
        return contentPrompt
    }

    process.stderr.write(
        'Error: Must provide either --file, --content, pipe data to stdin, or run interactively\n'
    )
    throw new CliExitError(1)
}

export function parseRelatedTo(relatedToStr: unknown): number[] {
    if (relatedToStr === undefined || relatedToStr === null) return []
    if (typeof relatedToStr !== 'string') {
        throw new ValidationError('Invalid --related-to value. Expected comma-separated positive integers.')
    }
    const trimmedAll = relatedToStr.trim()
    if (trimmedAll === '') {
        throw new ValidationError('Invalid --related-to value: cannot be blank.')
    }
    return trimmedAll
        .split(',')
        .map((s) => {
            const token = s.trim()
            if (token === '' || !POSITIVE_INT_RE.test(token)) {
                throw new ValidationError(
                    `Invalid --related-to entry ID '${token}'. Expected positive integers separated by commas.`
                )
            }
            const parsed = Number(token)
            if (!Number.isSafeInteger(parsed) || parsed < 1 || String(parsed) !== token) {
                throw new ValidationError(
                    `Invalid --related-to entry ID '${token}'. Expected a positive integer.`
                )
            }
            return parsed
        })
}

export function parseRelationships(
    relationshipsStr: unknown,
    relFileStr: unknown
): { target_id: number; relation_type: RelationshipType }[] {
    let str = relationshipsStr
    const source = typeof relFileStr === 'string' ? '--rel-file' : '--relationships'
    if (typeof relFileStr === 'string') {
        try {
            str = readBoundedCliInputFile(relFileStr, '--rel-file')
        } catch (e) {
            throw new Error(
                `Failed to read --rel-file: ${e instanceof Error ? e.message : String(e)}`,
                { cause: e }
            )
        }
    }

    if (typeof str !== 'string') return []
    let parsed: unknown
    try {
        parsed = JSON.parse(str)
    } catch (e) {
        throw new Error(
            `Failed to parse relationships JSON: ${e instanceof Error ? e.message : String(e)}`,
            { cause: e }
        )
    }
    if (!Array.isArray(parsed)) {
        throw new Error('Failed to parse relationships JSON: expected a JSON array')
    }
    return parseRelationshipArray(parsed, source)
}

export function parseMetadata(metadataFile: unknown): Record<string, unknown> {
    if (typeof metadataFile !== 'string') return createNullProtoRecord()
    let parsed: unknown
    try {
        const str = readBoundedCliInputFile(metadataFile, '--metadata')
        parsed = JSON.parse(str)
    } catch (e) {
        throw new ValidationError(
            `Failed to parse --metadata JSON: ${e instanceof Error ? e.message : String(e)}`
        )
    }
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
        assertNoForbiddenProtoKeys(parsed, '--metadata')
        return sanitizeProtoSafeRecord(UNKNOWN_RECORD_SCHEMA.parse(parsed))
    }
    throw new ValidationError('Failed to parse --metadata JSON: expected a JSON object')
}

function resolvePayloadScope(
    explicitWorkspaceId: string | undefined,
    explicitProjectNum: number | undefined,
    fallbackWorkspaceId: string | undefined,
    config?: ToolHandlerConfig
): { projectNumber: number | undefined; workspaceId: string | undefined } {
    const resolved = resolveProjectContext(
        {
            workspace_id: explicitWorkspaceId ?? fallbackWorkspaceId,
            project_number: explicitProjectNum,
            preferCwdOverKeywords: true,
        },
        config
    )
    const paired = pairStoredScope(
        resolved.workspaceId,
        explicitProjectNum ?? resolved.projectNumber,
        activeProjectRegistry(config?.projectRegistry)
    )
    return {
        projectNumber: paired.projectNumber ?? explicitProjectNum,
        workspaceId: paired.workspaceId ?? resolved.workspaceId,
    }
}

function parseMetadataRelatedTo(raw: unknown): number[] {
    if (!Array.isArray(raw)) {
        throw new ValidationError(
            'Invalid metadata related_to: expected an array of positive integers.'
        )
    }
    return raw.map((item) => {
        if (typeof item === 'number') {
            if (Number.isSafeInteger(item) && item > 0) {
                return item
            }
            throw new ValidationError(
                `Invalid metadata related_to entry '${String(item)}': expected a positive integer.`
            )
        }
        if (typeof item === 'string' && POSITIVE_INT_RE.test(item)) {
            const parsed = Number(item)
            if (Number.isSafeInteger(parsed) && parsed > 0) {
                return parsed
            }
        }
        throw new ValidationError(
            `Invalid metadata related_to entry '${String(item)}': expected a positive integer.`
        )
    })
}

function resolvePayloadRelationships(
    options: HealedEntryOptions,
    metadata: Record<string, unknown>
): {
    relationships: { target_id: number; relation_type: RelationshipType }[]
    relatedIds: number[]
    anchors?: { anchor_path: string; anchor_type: string }[]
} {
    const rawMetaRels = metadata['relationships']
    if (rawMetaRels !== undefined && rawMetaRels !== null && !Array.isArray(rawMetaRels)) {
        throw new ValidationError('Invalid metadata.relationships: expected an array.')
    }
    const hasCliRels = options.relationships !== undefined || options.relFile !== undefined
    const relationships = hasCliRels
        ? parseRelationships(options.relationships, options.relFile)
        : Array.isArray(rawMetaRels)
          ? relationshipsFromMetadata(rawMetaRels)
          : []

    let relatedIds = parseRelatedTo(options.relatedTo)
    if (metadata['related_to'] !== undefined && metadata['related_to'] !== null) {
        const metaRelatedIds = parseMetadataRelatedTo(metadata['related_to'])
        if (relatedIds.length === 0) {
            relatedIds = metaRelatedIds
        }
    }
    return { relationships, relatedIds }
}

export function buildEntryPayload(
    options: HealedEntryOptions,
    metadata: Record<string, unknown>,
    config?: ToolHandlerConfig,
    _content?: string,
    fallbackWorkspaceId?: string
): EntryPayload {
    const normalizedOptions: HealedEntryOptions = { ...options }
    applyCliEntryFlagAliases(normalizedOptions)
    const { entryType, tags } = resolveEntryTypeAndTags(normalizedOptions, metadata)
    const { explicitProjectNum, explicitWorkspaceId } = resolveExplicitProjectAndWorkspace(
        normalizedOptions,
        metadata
    )

    const { projectNumber, workspaceId } = resolvePayloadScope(
        explicitWorkspaceId,
        explicitProjectNum,
        fallbackWorkspaceId,
        config
    )

    const { trustScore, impactScore, validationStatus, sessionId, significanceType } =
        resolveScoresAndValidation(normalizedOptions, metadata)
    const autoContextStr = resolveAutoContext(
        normalizedOptions.autoContext,
        normalizedOptions.autoContextFile,
        metadata
    )
    const { relationships, relatedIds } = resolvePayloadRelationships(normalizedOptions, metadata)
    const anchors = parseMetadataAnchors(metadata['anchors'])

    const autoLink =
        normalizedOptions.autoLink ??
        (metadata['auto_link'] === true || metadata['autoLink'] === true ? true : undefined)

    return {
        entryType,
        significanceType,
        tags,
        projectNumber,
        workspaceId,
        hasExplicitProject: explicitProjectNum !== undefined,
        hasExplicitWorkspace:
            typeof explicitWorkspaceId === 'string' &&
            explicitWorkspaceId.trim().length > 0 &&
            explicitWorkspaceId.trim() !== '*',
        trustScore,
        impactScore,
        validationStatus,
        sessionId,
        autoContextStr,
        relationships,
        relatedIds,
        ...(anchors !== undefined ? { anchors } : {}),
        ...(autoLink !== undefined ? { autoLink } : {}),
    }
}
