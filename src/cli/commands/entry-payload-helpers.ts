import type { z } from 'zod'
import type { EntryType, SignificanceType } from '../../types/index.js'
import { ENTRY_TYPES, SIGNIFICANCE_TYPES } from '../../types/entities.js'
import { ValidationError } from '../../types/errors.js'
import { normalizeSignificanceValue } from '../../handlers/tools/schemas/constants-and-primitives.js'
import type { createEntryOptionsSchema } from '../schemas.js'
import { parsePositiveProjectNumber } from '../../utils/safe-positive-int.js'
import { isForbiddenProjectKey } from '../../utils/project-registry-guards.js'
import { isRecord } from '../../utils/type-guards.js'
import { readBoundedCliInputFile } from './cli-input-reader.js'
import {
    applyCliEntryFlagAliases,
    assertNoInvalidCliValidationOption,
    extractHealedEntryOptions,
    extractLooseCliOptions,
    type HealedEntryOptions,
} from './entry-option-aliases.js'
import {
    CLI_MAX_CONTENT_LENGTH,
    UNKNOWN_RECORD_SCHEMA,
    assertNoForbiddenProtoKeys,
    entryTypeSchema,
    firstNonBlankString,
    normalizeValidationStatus,
    parseRelationshipArray,
    relationTypeSchema,
    relationshipsFromMetadata,
    validateCliEntryContent,
} from './entry-payload-parsers.js'

export {
    applyCliEntryFlagAliases,
    assertNoInvalidCliValidationOption,
    CLI_MAX_CONTENT_LENGTH,
    extractHealedEntryOptions,
    extractLooseCliOptions,
    UNKNOWN_RECORD_SCHEMA,
    entryTypeSchema,
    firstNonBlankString,
    normalizeValidationStatus,
    parseRelationshipArray,
    relationTypeSchema,
    relationshipsFromMetadata,
    validateCliEntryContent,
    type HealedEntryOptions,
}

const TAG_SPLIT_RE = /[,\s]+/
const PROJECT_PREFIX_RE = /^p/i
const PREFIXED_POSITIVE_INT_RE = /^p?[1-9]\d*$/i
const MAX_AUTO_CONTEXT_LENGTH = 100_000
const MAX_ENTRY_TAGS = 100
const MAX_ENTRY_TAG_LENGTH = 100
const MAX_SESSION_ID_LENGTH = 255

function serializeValidatedAutoContextObject(value: unknown, sourceLabel: string): string {
    if (!isRecord(value)) {
        throw new ValidationError(`${sourceLabel} must be a JSON object.`)
    }
    assertNoForbiddenProtoKeys(value, sourceLabel)
    let serialized: string | undefined
    try {
        serialized = JSON.stringify(value)
    } catch {
        throw new ValidationError(`Invalid JSON-serializable value in ${sourceLabel}.`)
    }
    if (serialized === undefined) {
        throw new ValidationError(`Invalid JSON-serializable value in ${sourceLabel}.`)
    }
    return serialized
}

function validateAutoContextJson(raw: string, sourceLabel: string): void {
    let parsed: unknown
    try {
        parsed = JSON.parse(raw)
    } catch {
        throw new ValidationError(`Invalid JSON syntax in ${sourceLabel}.`)
    }
    if (!isRecord(parsed)) {
        throw new ValidationError(`${sourceLabel} must be a JSON object.`)
    }
    assertNoForbiddenProtoKeys(parsed, sourceLabel)
}

function normalizeMetadataAutoContext(
    raw: unknown,
    sourceLabel: string
): { serialized: string; needsJsonParse: boolean } {
    if (typeof raw === 'string') {
        if (raw.trim() === '') {
            throw new ValidationError(`${sourceLabel} cannot be blank.`)
        }
        return { serialized: raw, needsJsonParse: true }
    }
    return { serialized: serializeValidatedAutoContextObject(raw, sourceLabel), needsJsonParse: false }
}

/** Auto-context from CLI option, --auto-context-file, or metadata (auto_context / autoContext). */
export function resolveAutoContext(
    autoContext: string | undefined,
    autoContextFile: string | undefined,
    metadata: Record<string, unknown>
): string | undefined {
    if (autoContext !== undefined && autoContextFile !== undefined) {
        throw new ValidationError(
            'Conflicting CLI options: cannot specify both --auto-context and --auto-context-file.'
        )
    }
    let autoContextStr = autoContext
    let sourceLabel = '--auto-context'
    let needsJsonParse = autoContextStr !== undefined
    if (autoContext?.trim() === '') {
        throw new ValidationError('--auto-context cannot be blank.')
    }
    if (autoContextFile !== undefined) {
        sourceLabel = '--auto-context-file'
        needsJsonParse = true
        try {
            autoContextStr = readBoundedCliInputFile(autoContextFile, '--auto-context-file')
        } catch (e) {
            if (e instanceof ValidationError) throw e
            throw new Error(
                `Failed to read --auto-context-file: ${e instanceof Error ? e.message : String(e)}`,
                { cause: e }
            )
        }
        if (autoContextStr.trim() === '') {
            throw new ValidationError('--auto-context-file cannot be blank.')
        }
    } else if (autoContextStr === undefined) {
        const hasSnake = metadata['auto_context'] !== undefined && metadata['auto_context'] !== null
        const hasCamel = metadata['autoContext'] !== undefined && metadata['autoContext'] !== null
        if (hasSnake && hasCamel) {
            const snake = normalizeMetadataAutoContext(metadata['auto_context'], 'metadata.auto_context')
            const camel = normalizeMetadataAutoContext(metadata['autoContext'], 'metadata.autoContext')
            if (snake.serialized !== camel.serialized) {
                throw new ValidationError(
                    'Conflicting metadata keys: auto_context and autoContext have different values.'
                )
            }
            autoContextStr = snake.serialized
            sourceLabel = 'metadata.auto_context'
            needsJsonParse = snake.needsJsonParse
        } else if (hasSnake) {
            const res = normalizeMetadataAutoContext(metadata['auto_context'], 'metadata.auto_context')
            autoContextStr = res.serialized
            sourceLabel = 'metadata.auto_context'
            needsJsonParse = res.needsJsonParse
        } else if (hasCamel) {
            const res = normalizeMetadataAutoContext(metadata['autoContext'], 'metadata.autoContext')
            autoContextStr = res.serialized
            sourceLabel = 'metadata.autoContext'
            needsJsonParse = res.needsJsonParse
        }
    }
    if (autoContextStr !== undefined && autoContextStr.length > MAX_AUTO_CONTEXT_LENGTH) {
        throw new ValidationError(
            `auto_context exceeds maximum length of ${String(MAX_AUTO_CONTEXT_LENGTH)} characters.`
        )
    }
    if (autoContextStr !== undefined && needsJsonParse) {
        validateAutoContextJson(autoContextStr, sourceLabel)
    }
    return autoContextStr
}

export function resolveEntryTypeAndTags(
    options: z.infer<typeof createEntryOptionsSchema>,
    metadata: Record<string, unknown>
): { entryType: EntryType | undefined; tags: string[] | undefined } {
    const entryTypeStr: unknown =
        options.type ??
        options.category ??
        metadata['type'] ??
        metadata['entry_type'] ??
        metadata['entryType']
    let entryType: EntryType | undefined
    if (entryTypeStr !== undefined && entryTypeStr !== null) {
        const parsed = entryTypeSchema.safeParse(entryTypeStr)
        if (!parsed.success) {
            throw new Error(
                `Invalid entry_type '${typeof entryTypeStr === 'string' ? entryTypeStr : JSON.stringify(entryTypeStr)}'. Expected one of: ${ENTRY_TYPES.join(', ')}`
            )
        }
        entryType = parsed.data
    }

    const tagsStr = options.tags ?? options.tag
    let tags: string[] | undefined
    if (tagsStr !== undefined) {
        tags = []
        for (const rawTag of tagsStr.split(TAG_SPLIT_RE)) {
            const trimmed = rawTag.trim()
            if (trimmed.length === 0) continue
            if (tags.length >= MAX_ENTRY_TAGS) {
                throw new ValidationError(
                    `Too many tags (exceeds maximum allowed of ${String(MAX_ENTRY_TAGS)}).`
                )
            }
            if (trimmed.length > MAX_ENTRY_TAG_LENGTH) {
                throw new ValidationError(
                    `Tag exceeds maximum length of ${String(MAX_ENTRY_TAG_LENGTH)} characters.`
                )
            }
            tags.push(trimmed)
        }
    } else if (metadata['tags'] !== undefined && metadata['tags'] !== null) {
        if (!Array.isArray(metadata['tags'])) {
            throw new ValidationError('Invalid metadata.tags: expected an array of non-empty strings.')
        }
        if (metadata['tags'].length > MAX_ENTRY_TAGS) {
            throw new ValidationError(
                `Too many tags (${String(metadata['tags'].length)}). Maximum allowed is ${String(MAX_ENTRY_TAGS)}.`
            )
        }
        tags = metadata['tags'].map((t, idx) => {
            if (typeof t !== 'string' || t.trim().length === 0) {
                throw new ValidationError(
                    `Invalid metadata.tags[${String(idx)}]: expected a non-empty string.`
                )
            }
            const trimmed = t.trim()
            if (trimmed.length > MAX_ENTRY_TAG_LENGTH) {
                throw new ValidationError(
                    `Tag exceeds maximum length of ${String(MAX_ENTRY_TAG_LENGTH)} characters.`
                )
            }
            return trimmed
        })
    }
    return { entryType, tags }
}

function parseStrictPositiveProjectNumber(raw: unknown): number | undefined {
    if (raw === undefined || raw === null) return undefined
    if (typeof raw !== 'string' && typeof raw !== 'number') {
        throw new ValidationError('Invalid project number. Expected a positive integer.')
    }
    if (typeof raw === 'string' && raw.trim() === '') {
        throw new ValidationError('Invalid project number: cannot be blank.')
    }
    const canonicalSource = typeof raw === 'string' ? raw.trim().replace(PROJECT_PREFIX_RE, '') : raw
    const parsed = parsePositiveProjectNumber(canonicalSource)
    if (parsed === undefined || (typeof raw === 'string' && !PREFIXED_POSITIVE_INT_RE.test(raw.trim()))) {
        throw new ValidationError(`Invalid project number '${String(raw)}'. Expected a positive integer.`)
    }
    return parsed
}

function firstDefinedProjectRaw(...values: readonly unknown[]): unknown {
    let firstBlank: unknown
    for (const val of values) {
        if (val === undefined || val === null) continue
        // [INTENT] Skip blank alias strings when a non-blank sibling alias exists; preserve lone blank to fail closed.
        if (typeof val === 'string' && val.trim().length === 0) {
            if (firstBlank === undefined) firstBlank = val
            continue
        }
        return val
    }
    return firstBlank
}

export function resolveExplicitProjectAndWorkspace(
    options: HealedEntryOptions,
    metadata: Record<string, unknown>
): { explicitProjectNum: number | undefined; explicitWorkspaceId: string | undefined } {
    const projectRaw = firstDefinedProjectRaw(
        options.project,
        options.projectNumber,
        options.project_number,
        metadata['project'],
        metadata['projectNumber'],
        metadata['project_number']
    )
    const explicitProjectNum = parseStrictPositiveProjectNumber(projectRaw)

    const optsRec = UNKNOWN_RECORD_SCHEMA.parse(options)
    const cliWsCandidates = [optsRec['workspaceId'], optsRec['workspace_id'], optsRec['workspace']]
    for (const candidate of cliWsCandidates) {
        if (typeof candidate !== 'string') continue
        const trimmed = candidate.trim()
        if (trimmed === '') {
            throw new ValidationError('Workspace cannot be blank.')
        }
        if (trimmed === '*') {
            throw new ValidationError(
                "Workspace '*' cannot be used for entry writes. Pass a concrete workspace.",
                { workspaceId: '*' }
            )
        }
        if (isForbiddenProjectKey(candidate)) {
            throw new ValidationError('Invalid workspace identifier.')
        }
    }
    const metaWsCandidates = [metadata['workspace_id'], metadata['workspaceId'], metadata['workspace']]
    for (const candidate of metaWsCandidates) {
        if (typeof candidate !== 'string') continue
        const trimmed = candidate.trim()
        if (trimmed === '*') {
            throw new ValidationError(
                "Workspace '*' cannot be used for entry writes. Pass a concrete workspace.",
                { workspaceId: '*' }
            )
        }
        if (trimmed !== '' && isForbiddenProjectKey(candidate)) {
            throw new ValidationError('Invalid workspace identifier.')
        }
    }
    const explicitWorkspaceId = firstNonBlankString(
        ...cliWsCandidates,
        ...metaWsCandidates
    )
    return { explicitProjectNum, explicitWorkspaceId }
}

function resolveSignificanceType(
    options: z.infer<typeof createEntryOptionsSchema>,
    metadata: Record<string, unknown>
): SignificanceType | undefined {
    const sigRaw =
        options.significanceType ??
        options.significance ??
        options.significance_type ??
        metadata['significance_type'] ??
        metadata['significanceType'] ??
        metadata['significance']
    if (sigRaw === undefined || sigRaw === null) return undefined
    if (typeof sigRaw !== 'string' || sigRaw.trim() === '') {
        const display = typeof sigRaw === 'string' ? sigRaw : typeof sigRaw
        throw new ValidationError(
            `Invalid significance_type '${display}'. Expected one of: ${SIGNIFICANCE_TYPES.join(', ')}`
        )
    }
    const normalized = normalizeSignificanceValue(sigRaw)
    if (normalized === undefined) return undefined
    const matched = SIGNIFICANCE_TYPES.find((t) => t === normalized)
    if (matched === undefined) {
        throw new ValidationError(
            `Invalid significance_type '${sigRaw}'. Expected one of: ${SIGNIFICANCE_TYPES.join(', ')}`
        )
    }
    return matched
}

const CANONICAL_SCORE_RE = /^(?:0|[1-9]\d*)(?:\.\d+)?$/

function parseStrictUnitScore(raw: unknown, label: string): number | undefined {
    if (raw === undefined || raw === null) return undefined
    let parsed: number
    if (typeof raw === 'number') {
        parsed = Object.is(raw, -0) ? 0 : raw
    } else if (typeof raw === 'string') {
        const trimmed = raw.trim()
        parsed = CANONICAL_SCORE_RE.test(trimmed) ? Number(trimmed) : Number.NaN
    } else {
        parsed = Number.NaN
    }
    if (!Number.isFinite(parsed) || parsed < 0 || parsed > 1) {
        const display =
            typeof raw === 'string' || typeof raw === 'number' || typeof raw === 'boolean'
                ? String(raw)
                : JSON.stringify(raw)
        throw new ValidationError(
            `Invalid ${label} '${display}'. Expected a number between 0 and 1.`
        )
    }
    return parsed
}

export function resolveScoresAndValidation(
    options: z.infer<typeof createEntryOptionsSchema>,
    metadata: Record<string, unknown>
): {
    trustScore: number | undefined
    impactScore: number | undefined
    validationStatus: 'passed' | 'failed' | 'none' | undefined
    sessionId: string | undefined
    significanceType: SignificanceType | undefined
} {
    const trustRaw =
        options.trustScore ??
        options.trust_score ??
        options.confidence ??
        options.trust ??
        metadata['trust'] ??
        metadata['trustScore'] ??
        metadata['trust_score'] ??
        metadata['confidence']
    const trustScore = parseStrictUnitScore(trustRaw, 'trust/confidence score')

    const impactRaw =
        options.impactScore ??
        options.impact_score ??
        options.impact ??
        metadata['impact'] ??
        metadata['impactScore'] ??
        metadata['impact_score']
    const impactScore = parseStrictUnitScore(impactRaw, 'impact score')

    const valStatusRaw =
        options.validationStatus ??
        options.validation_status ??
        options.validation ??
        metadata['validation_status'] ??
        metadata['validationStatus'] ??
        metadata['validation']
    const validationStatus = normalizeValidationStatus(valStatusRaw)

    for (const cliSession of [options.sessionId, options.session_id, options.session]) {
        if (typeof cliSession === 'string' && cliSession.trim() === '') {
            throw new ValidationError('Session ID cannot be blank.')
        }
    }
    const sessionId = firstNonBlankString(
        options.sessionId,
        options.session_id,
        options.session,
        metadata['session_id'],
        metadata['sessionId']
    )
    if (sessionId !== undefined && sessionId.length > MAX_SESSION_ID_LENGTH) {
        throw new ValidationError(
            `Session ID exceeds maximum length of ${String(MAX_SESSION_ID_LENGTH)} characters.`
        )
    }

    return {
        trustScore,
        impactScore,
        validationStatus,
        sessionId,
        significanceType: resolveSignificanceType(options, metadata),
    }
}
