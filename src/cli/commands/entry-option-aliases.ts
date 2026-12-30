/**
 * [INTENT] CLI entry option extraction, validation-flag checks, and alias normalization.
 */

import type { z } from 'zod'
import { ValidationError } from '../../types/errors.js'
import { isRecord } from '../../utils/type-guards.js'
import { createEntryOptionsSchema } from '../schemas.js'
import { normalizeValidationStatus } from './entry-payload-parsers.js'

export type HealedEntryOptions = z.infer<typeof createEntryOptionsSchema> & {
    tag?: string | undefined
    contentFile?: string | undefined
    body?: string | undefined
}

export function extractLooseCliOptions<T extends z.ZodRawShape>(
    schema: z.ZodObject<T>,
    raw: unknown
): z.infer<ReturnType<z.ZodObject<T>['loose']>> {
    const looseSchema = schema.loose()
    if (!isRecord(raw)) {
        return looseSchema.parse({})
    }
    const parsed = looseSchema.safeParse(raw)
    if (parsed.success) {
        return parsed.data
    }
    for (const issue of parsed.error.issues) {
        const key = issue.path[0]
        if (key === 'validationStatus' || key === 'validation_status' || key === 'validation') {
            normalizeValidationStatus(raw[key])
        }
    }
    const issueMessages = parsed.error.issues
        .map((issue) => `${issue.path.map(String).join('.')}: ${issue.message}`)
        .join('; ')
    throw new ValidationError(`Invalid CLI entry options: ${issueMessages}`)
}

/** Reject unrecognized CLI validation flags missing from an extracted options object. */
export function assertNoInvalidCliValidationOption(
    raw: unknown,
    extracted: Record<string, unknown>
): void {
    if (!isRecord(raw)) return
    for (const k of ['validationStatus', 'validation_status', 'validation'] as const) {
        const rawVal = raw[k]
        if (rawVal !== undefined && rawVal !== null && rawVal !== '' && extracted[k] === undefined) {
            normalizeValidationStatus(rawVal)
        }
    }
}

export function extractHealedEntryOptions(raw: unknown): HealedEntryOptions {
    const out: HealedEntryOptions = { ...extractLooseCliOptions(createEntryOptionsSchema, raw) }
    if (isRecord(raw)) {
        if (typeof raw['tag'] === 'string') out.tag = raw['tag']
        if (typeof raw['contentFile'] === 'string') out.contentFile = raw['contentFile']
        if (typeof raw['body'] === 'string') out.body = raw['body']
        assertNoInvalidCliValidationOption(raw, out)
    }
    return out
}

const PROJECT_PREFIX_RE = /^p/i
const CANONICAL_DECIMAL_RE = /^(?:0|[1-9]\d*)(?:\.\d+)?$/

type AliasNormalizer = 'trimmed' | 'lower' | 'project' | 'number'
type AliasEntry = readonly [keyof HealedEntryOptions, string]

interface AliasGroup {
    readonly name: string
    readonly normalizer: AliasNormalizer
    readonly entries: readonly AliasEntry[]
}

const CLI_ALIAS_GROUPS: readonly AliasGroup[] = [
    {
        name: 'workspace',
        normalizer: 'trimmed',
        entries: [
            ['workspaceId', '--workspace-id'],
            ['workspace_id', '--workspace_id'],
            ['workspace', '--workspace'],
        ],
    },
    {
        name: 'project',
        normalizer: 'project',
        entries: [
            ['projectNumber', '--project-number'],
            ['project_number', '--project_number'],
            ['project', '--project'],
        ],
    },
    {
        name: 'file',
        normalizer: 'trimmed',
        entries: [
            ['file', '--file'],
            ['contentFile', '--content-file'],
        ],
    },
    {
        name: 'content',
        normalizer: 'trimmed',
        entries: [
            ['content', '--content'],
            ['body', '--body'],
            ['description', '--description'],
        ],
    },
    {
        name: 'title',
        normalizer: 'trimmed',
        entries: [
            ['title', '--title'],
            ['summary', '--summary'],
        ],
    },
    {
        name: 'type',
        normalizer: 'trimmed',
        entries: [
            ['type', '--type'],
            ['category', '--category'],
        ],
    },
    {
        name: 'tags',
        normalizer: 'trimmed',
        entries: [
            ['tags', '--tags'],
            ['tag', '--tag'],
        ],
    },
    {
        name: 'significance',
        normalizer: 'lower',
        entries: [
            ['significanceType', '--significance-type'],
            ['significance_type', '--significance_type'],
            ['significance', '--significance'],
        ],
    },
    {
        name: 'trust',
        normalizer: 'number',
        entries: [
            ['trustScore', '--trust-score'],
            ['trust_score', '--trust_score'],
            ['trust', '--trust'],
            ['confidence', '--confidence'],
        ],
    },
    {
        name: 'impact',
        normalizer: 'number',
        entries: [
            ['impactScore', '--impact-score'],
            ['impact_score', '--impact_score'],
            ['impact', '--impact'],
        ],
    },
    {
        name: 'validation',
        normalizer: 'lower',
        entries: [
            ['validationStatus', '--validation-status'],
            ['validation_status', '--validation_status'],
            ['validation', '--validation'],
        ],
    },
    {
        name: 'session',
        normalizer: 'trimmed',
        entries: [
            ['sessionId', '--session-id'],
            ['session_id', '--session_id'],
            ['session', '--session'],
        ],
    },
    {
        name: 'relationships',
        normalizer: 'trimmed',
        entries: [
            ['relationships', '--relationships'],
            ['rel', '--rel'],
        ],
    },
]

function normalizeAliasValue(value: unknown, normalizer: AliasNormalizer): string {
    if (normalizer === 'number') {
        if (typeof value === 'number' && Number.isFinite(value)) {
            return String(Object.is(value, -0) ? 0 : value)
        }
        if (typeof value === 'string') {
            const trimmed = value.trim()
            if (CANONICAL_DECIMAL_RE.test(trimmed)) {
                const parsed = Number(trimmed)
                if (Number.isFinite(parsed)) {
                    return String(Object.is(parsed, -0) ? 0 : parsed)
                }
            }
            return trimmed
        }
        return String(value)
    }
    const raw = typeof value === 'string' ? value.trim() : String(value)
    if (normalizer === 'lower') return raw.toLowerCase()
    if (normalizer === 'project') return raw.replace(PROJECT_PREFIX_RE, '')
    return raw
}

/** Reject blank paired aliases, conflicting values across any CLI entry flag alias group, and cross-group file vs inline content flag combinations. */
export function assertNoConflictingCliAliases(options: HealedEntryOptions): void {
    for (const group of CLI_ALIAS_GROUPS) {
        const defined: { flag: string; value: unknown }[] = []
        for (const [key, flag] of group.entries) {
            const value = options[key]
            if (value !== undefined) {
                defined.push({ flag, value })
            }
        }
        const [first, second] = defined
        if (first === undefined || second === undefined) continue
        for (const entry of defined) {
            if (typeof entry.value === 'string' && entry.value.trim() === '') {
                const other = entry === first ? second : first
                throw new ValidationError(
                    `Conflicting CLI options for ${group.name}: ${entry.flag} cannot be blank when paired with ${other.flag}.`
                )
            }
        }
        const baseline = normalizeAliasValue(first.value, group.normalizer)
        for (const candidate of defined.slice(1)) {
            if (normalizeAliasValue(candidate.value, group.normalizer) !== baseline) {
                throw new ValidationError(
                    `Conflicting CLI options for ${group.name}: ${first.flag} and ${candidate.flag} have different values. Provide only one or matching values.`
                )
            }
        }
    }
    const fileFlag =
        options.file !== undefined
            ? '--file'
            : options.contentFile !== undefined
              ? '--content-file'
              : undefined
    const contentFlag =
        options.content !== undefined
            ? '--content'
            : options.body !== undefined
              ? '--body'
              : options.description !== undefined
                ? '--description'
                : undefined
    if (fileFlag !== undefined && contentFlag !== undefined) {
        throw new ValidationError(
            `Conflicting CLI options: cannot specify both ${fileFlag} and ${contentFlag}.`
        )
    }
}

function applyPositionalContentFallback(
    options: HealedEntryOptions,
    restArgs: unknown[]
): void {
    if (options.content !== undefined || options.file !== undefined || restArgs.length === 0) {
        return
    }
    const rawParts: unknown[] = []
    for (const arg of restArgs) {
        if (Array.isArray(arg)) {
            for (const item of arg) rawParts.push(item)
        } else {
            rawParts.push(arg)
        }
    }
    const positionalParts = rawParts.filter(
        (arg): arg is string => typeof arg === 'string' && arg.trim() !== ''
    )
    if (positionalParts.length > 0) {
        options.content = positionalParts.join(' ')
    }
}

/** Fail closed on conflicting paired aliases, then normalize CLI entry flag aliases (workspace, tags, file, content, title, validation, significance, trust/impact, session, relationships) and positional content. */
export function applyCliEntryFlagAliases(
    options: HealedEntryOptions,
    restArgs: unknown[] = []
): void {
    assertNoConflictingCliAliases(options)
    if (
        options.workspace_id !== undefined &&
        options.workspaceId === undefined &&
        options.workspace_id.trim() !== ''
    ) {
        options.workspaceId = options.workspace_id
    }
    if (
        options.workspace !== undefined &&
        options.workspaceId === undefined &&
        options.workspace.trim() !== ''
    ) {
        options.workspaceId = options.workspace
    }
    if (options.tag !== undefined && options.tags === undefined) options.tags = options.tag
    if (options.contentFile !== undefined && options.file === undefined) {
        options.file = options.contentFile
    }
    if (options.body !== undefined && options.content === undefined) options.content = options.body
    if (
        options.description !== undefined &&
        options.content === undefined &&
        options.file === undefined
    ) {
        options.content = options.description
    }
    if (options.validation !== undefined && options.validationStatus === undefined) {
        options.validationStatus = options.validation
    }
    if (options.validation_status !== undefined && options.validationStatus === undefined) {
        options.validationStatus = options.validation_status
    }
    if (options.significance !== undefined && options.significanceType === undefined) {
        options.significanceType = options.significance
    }
    if (options.significance_type !== undefined && options.significanceType === undefined) {
        options.significanceType = options.significance_type
    }
    if (options.trust !== undefined && options.trustScore === undefined) {
        options.trustScore = options.trust
    }
    if (options.impact !== undefined && options.impactScore === undefined) {
        options.impactScore = options.impact
    }
    if (options.session !== undefined && options.sessionId === undefined) {
        options.sessionId = options.session
    }
    if (options.rel !== undefined && options.relationships === undefined) {
        options.relationships = options.rel
    }

    for (const [key, flag] of [
        ['title', '--title'],
        ['summary', '--summary'],
    ] as const) {
        const val = options[key]
        if (typeof val === 'string' && val.trim() === '') {
            throw new ValidationError(`${flag} cannot be blank.`)
        }
    }

    applyPositionalContentFallback(options, restArgs)
    if (options.summary !== undefined && options.title === undefined) {
        options.title = options.summary
    }
}
