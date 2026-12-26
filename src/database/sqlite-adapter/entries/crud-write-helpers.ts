import type { JournalEntry } from '../../../types/index.js'
import type { CreateEntryInput } from '../../core/interfaces.js'
import type { EntriesSharedContext } from './shared.js'
import { ValidationError } from '../../../types/errors.js'
import { effectiveWorkspace } from '../../workspace-scope.js'
import { isEffectiveNetworkTransport } from '../../../utils/workspace-resolver.js'
import { stripRemovedNetworkDefaultScope } from '../../../utils/project-registry-guards.js'
import { resolveProjectContextWithRegistry } from '../../../utils/workspace-resolver-pure.js'
import { activeProjectRegistry, pairStoredScope } from '../../../utils/write-scope.js'
import { guardEntryTypeWrite } from './entry-type-guard.js'

export const ENTRY_INSERT_COLUMNS = [
    'entry_type',
    'content',
    'timestamp',
    'is_personal',
    'significance_type',
    'auto_context',
    'project_number',
    'project_owner',
    'issue_number',
    'issue_url',
    'pr_number',
    'pr_url',
    'pr_status',
    'workflow_run_id',
    'workflow_name',
    'workflow_status',
    'is_archived',
    'workspace_id',
    'trust_score',
    'validation_status',
    'impact_score',
    'session_id',
] as const

interface CachedJournalColumns {
    schemaVersion: number
    hasAuthor: boolean
    hasOrigin: boolean
}

const journalColumnsCache = new WeakMap<object, CachedJournalColumns>()

function getSchemaVersion(db: EntriesSharedContext['db']): number | undefined {
    if (typeof db.pragma !== 'function') return undefined
    const raw = db.pragma('schema_version', { simple: true })
    return typeof raw === 'number' ? raw : undefined
}

function getJournalOptionalColumns(db: EntriesSharedContext['db']): {
    hasAuthor: boolean
    hasOrigin: boolean
} {
    const schemaVersion = getSchemaVersion(db)
    const cached = journalColumnsCache.get(db)
    if (
        cached !== undefined &&
        (schemaVersion === undefined || cached.schemaVersion === schemaVersion)
    ) {
        return cached
    }
    const rows = db.prepare('PRAGMA table_info(memory_journal)').all()
    let hasAuthor = false
    let hasOrigin = false
    if (Array.isArray(rows)) {
        for (const row of rows) {
            if (typeof row !== 'object' || row === null || !('name' in row)) continue
            const name: unknown = Object.getOwnPropertyDescriptor(row, 'name')?.value
            if (name === 'author') hasAuthor = true
            else if (name === 'origin_personal_id') hasOrigin = true
        }
    }
    if (hasAuthor || hasOrigin || schemaVersion !== undefined) {
        journalColumnsCache.set(db, {
            schemaVersion: schemaVersion ?? -1,
            hasAuthor,
            hasOrigin,
        })
    }
    return { hasAuthor, hasOrigin }
}

const nonEmpty = (s: string | null | undefined): string | null =>
    s !== undefined && s !== null && s !== '' ? s : null

function resolveInsertScope(
    context: EntriesSharedContext,
    input: CreateEntryInput
): { finalProjNum: number | null; finalWsId: string } {
    const trimmedWorkspace = input.workspaceId?.trim()
    const omittedWorkspace = trimmedWorkspace === undefined || trimmedWorkspace.length === 0
    const effectiveRegistry = activeProjectRegistry(context.config?.projectRegistry, context.config)
    const isNetwork = isEffectiveNetworkTransport(context.config?.runtime)
    // [BOUNDARY] Network transport strips removed registry default scopes so remote callers cannot inherit stale workspace/project defaults.
    const effectiveCfg =
        isNetwork && context.config !== undefined
            ? (() => {
                  const stripped = stripRemovedNetworkDefaultScope(
                      context.config.projectRegistry,
                      effectiveRegistry,
                      context.config.defaultWorkspaceId,
                      context.config.defaultProjectNumber
                  )
                  return {
                      ...context.config,
                      projectRegistry: effectiveRegistry,
                      defaultWorkspaceId: stripped.defaultWorkspaceId,
                      defaultProjectNumber: stripped.defaultProjectNumber,
                  }
              })()
            : context.config
    const resolutionInput = {
        ...(omittedWorkspace ? {} : { workspace_id: trimmedWorkspace }),
        ...(input.projectNumber !== undefined ? { project_number: input.projectNumber } : {}),
    }
    const resolved = resolveProjectContextWithRegistry(
        resolutionInput,
        effectiveCfg,
        effectiveRegistry,
        isNetwork
    )
    const paired = pairStoredScope(
        resolved.workspaceId,
        input.projectNumber ?? resolved.projectNumber,
        effectiveRegistry
    )
    const finalProjNum = paired.projectNumber ?? null
    const finalWsId = effectiveWorkspace(paired.workspaceId)
    if (finalWsId === '*') {
        throw new ValidationError(
            "Wildcard workspace_id '*' cannot be used when creating entries. Specify a concrete workspace_id."
        )
    }
    return { finalProjNum, finalWsId }
}

type EntryTemplate = Omit<JournalEntry, 'id' | 'tags'>

function buildEntryInsertTemplate(
    context: EntriesSharedContext,
    input: CreateEntryInput,
    timestamp: string
): EntryTemplate {
    const { finalProjNum, finalWsId } = resolveInsertScope(context, input)
    // [INVARIANT] Write guard: only canonical ENTRY_TYPES reach storage.
    const guarded = guardEntryTypeWrite(input.entryType ?? 'personal_reflection')
    const rawSig = input.significanceType
    return {
        entryType: guarded.entryType,
        content: input.content,
        timestamp,
        isPersonal: input.isPersonal ?? true,
        significanceType:
            rawSig !== undefined && rawSig !== null && rawSig.length > 0
                ? rawSig
                : (guarded.defaultSignificance ?? null),
        autoContext: nonEmpty(input.autoContext),
        deletedAt: null,
        isArchived: input.isArchived === true,
        version: 1,
        projectNumber: finalProjNum,
        projectOwner: nonEmpty(input.projectOwner),
        issueNumber: input.issueNumber ?? null,
        issueUrl: nonEmpty(input.issueUrl),
        prNumber: input.prNumber ?? null,
        prUrl: nonEmpty(input.prUrl),
        prStatus: nonEmpty(input.prStatus),
        workflowRunId: input.workflowRunId ?? null,
        workflowName: nonEmpty(input.workflowName),
        workflowStatus: nonEmpty(input.workflowStatus),
        sessionId: nonEmpty(input.sessionId),
        trustScore: input.trustScore ?? 0.5,
        impactScore: input.impactScore ?? 0.0,
        validationStatus: input.validationStatus ?? 'none',
        workspaceId: finalWsId,
    }
}

/** Build the ordered column names, bound SQL values, and in-memory `JournalEntry` template for inserting a row. */
export function buildEntryInsertPayload(
    context: EntriesSharedContext,
    input: CreateEntryInput,
    timestamp: string
): {
    columns: string[]
    values: unknown[]
    entryTemplate: EntryTemplate
} {
    const entryTemplate = buildEntryInsertTemplate(context, input, timestamp)
    const columns: string[] = [...ENTRY_INSERT_COLUMNS]
    const values: unknown[] = [
        entryTemplate.entryType,
        entryTemplate.content,
        entryTemplate.timestamp,
        entryTemplate.isPersonal ? 1 : 0,
        entryTemplate.significanceType,
        entryTemplate.autoContext,
        entryTemplate.projectNumber,
        entryTemplate.projectOwner,
        entryTemplate.issueNumber,
        entryTemplate.issueUrl,
        entryTemplate.prNumber,
        entryTemplate.prUrl,
        entryTemplate.prStatus,
        entryTemplate.workflowRunId,
        entryTemplate.workflowName,
        entryTemplate.workflowStatus,
        entryTemplate.isArchived ? 1 : 0,
        entryTemplate.workspaceId,
        entryTemplate.trustScore,
        entryTemplate.validationStatus,
        entryTemplate.impactScore,
        entryTemplate.sessionId,
    ]

    if (input.author !== undefined || input.originPersonalId !== undefined) {
        const optionalCols = getJournalOptionalColumns(context.db)
        if (input.author !== undefined && optionalCols.hasAuthor) {
            columns.push('author')
            values.push(input.author)
        }
        if (input.originPersonalId !== undefined && optionalCols.hasOrigin) {
            columns.push('origin_personal_id')
            values.push(input.originPersonalId)
        }
    }

    return { columns, values, entryTemplate }
}
