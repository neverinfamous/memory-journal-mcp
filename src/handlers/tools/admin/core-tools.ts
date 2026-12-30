// [SIDE-EFFECT] `executeDeleteEntry` treats vector index cleanup failures after `db.deleteEntry` as non-fatal (surfaced via `warning`), and `validateDeletePreconditions` matches `expected_version` across canonical registry keys before failing with `CONCURRENCY_ERROR`.
import type { ToolDefinition, ToolContext } from '../../../types/index.js'
import { formatHandlerError, sanitizeErrorMessageForResponse } from '../../../utils/error-helpers.js'
import { autoIndexEntry } from '../../../utils/vector-index-helpers.js'
import { resolveWorkspaceId } from '../../../utils/workspace-resolver.js'
import { activeProjectRegistry } from '../../../utils/write-scope.js'
import { findCanonicalRegistryKey } from '../../../utils/workspace-registry-match.js'
import { getRequestContext } from '../../../utils/request-context.js'
import { isRecord } from '../../../utils/type-guards.js'
import {
    coerceSignificanceAlias,
    healExistingSessionSummaryUpdateContent,
    normalizeSignificanceValue,
    shouldLookupEntryForSessionSummaryHealing,
} from '../schemas.js'
import {
    UpdateEntrySchema,
    UpdateEntrySchemaMcp,
    UpdateEntryOutputSchema,
    DeleteEntrySchema,
    DeleteEntrySchemaMcp,
    DeleteEntryOutputSchema,
} from './schemas.js'
import { createRestoreEntryTool, projectOwnershipMismatch } from './restore-entry-tool.js'
import {
    canonicalTargetWorkspace,
    resolveUpdateScope,
    type UpdateEntryParsed,
} from './update-scope-helpers.js'
import { DESTRUCTIVE, WRITE } from '../../../utils/annotations.js'

export { canonicalTargetWorkspace, projectOwnershipMismatch }

function resolveHealedUpdateContent(
    input: UpdateEntryParsed,
    existing: ReturnType<ToolContext['db']['getEntryById']> | undefined,
    wsId: string,
    db: ToolContext['db']
): string | undefined {
    let existingForHealing = existing
    if (
        existingForHealing === undefined &&
        typeof db.getEntryById === 'function' &&
        shouldLookupEntryForSessionSummaryHealing(input.content, input.tags, input.entry_type)
    ) {
        existingForHealing = db.getEntryById(input.entry_id, wsId)
    }
    return healExistingSessionSummaryUpdateContent({
        content: input.content,
        existingTags: existingForHealing?.tags,
        inputTags: input.tags,
        inputEntryType: input.entry_type,
    })
}

function buildUpdateEntryPayload(
    input: UpdateEntryParsed,
    content: string | undefined,
    wsId: string,
    projectNumberForUpdate: number | null | undefined,
    targetWorkspaceId: string | undefined
): Parameters<ToolContext['db']['updateEntry']>[1] {
    return {
        content,
        entryType: input.entry_type,
        isPersonal: input.is_personal,
        tags: input.tags,
        significanceType: input.significance_type,
        projectNumber: projectNumberForUpdate,
        projectOwner: input.project_owner,
        issueNumber: input.issue_number,
        issueUrl: input.issue_url,
        prNumber: input.pr_number,
        prUrl: input.pr_url,
        prStatus: input.pr_status,
        workflowRunId: input.workflow_run_id,
        workflowName: input.workflow_name,
        workflowStatus: input.workflow_status,
        isArchived: input.is_archived,
        expectedVersion: input.expected_version,
        autoContext: input.auto_context,
        workspaceId: wsId,
        targetWorkspaceId,
        impactScore: input.impact_score,
        trustScore: input.trust_score,
        validationStatus: input.validation_status,
        sessionId: input.session_id,
        ...(input.anchors !== undefined
            ? {
                  anchors: input.anchors.map((a) => ({
                      anchorPath: a.anchor_path,
                      anchorType: a.anchor_type,
                      status: a.status,
                  })),
              }
            : {}),
    }
}

async function executeUpdateEntry(
    params: unknown,
    context: ToolContext
): Promise<Record<string, unknown>> {
    const { db, vectorManager } = context
    let paramsToParse: unknown = params
    if (
        getRequestContext()?.agentHealing !== false &&
        isRecord(params) &&
        typeof params['significance_type'] === 'string' &&
        normalizeSignificanceValue(params['significance_type']) !== params['significance_type']
    ) {
        const cloned = { ...params }
        coerceSignificanceAlias(cloned)
        paramsToParse = cloned
    }
    const input = UpdateEntrySchema.parse(paramsToParse)
    const targetWorkspaceId = canonicalTargetWorkspace(input.target_workspace_id, context.config)
    const scope = resolveUpdateScope(input, targetWorkspaceId, db, context.config)
    if ('errorResponse' in scope) {
        return scope.errorResponse
    }

    const content = resolveHealedUpdateContent(input, scope.existing, scope.wsId, db)
    const entry = db.updateEntry(
        input.entry_id,
        buildUpdateEntryPayload(
            input,
            content,
            scope.wsId,
            scope.projectNumberForUpdate,
            targetWorkspaceId
        )
    )
    if (!entry) {
        return {
            success: false,
            error: `Entry ${String(input.entry_id)} not found`,
            code: 'RESOURCE_NOT_FOUND',
            category: 'resource',
            suggestion: 'Verify the entry ID and try again',
            recoverable: true,
        }
    }

    // Re-index if content, metadata, anchors, or workspace moved so vector search reflects new metadata
    let indexStatus: string | undefined
    let warning: string | undefined
    if (
        input.auto_index !== false &&
        (input.content !== undefined ||
            targetWorkspaceId !== undefined ||
            input.tags !== undefined ||
            input.entry_type !== undefined ||
            input.anchors !== undefined)
    ) {
        indexStatus = await autoIndexEntry(vectorManager, db, entry, entry.workspaceId ?? scope.wsId)
        if (indexStatus === 'failed') {
            warning = 'Entry updated, but vector re-indexing failed.'
        }
    }
    return {
        success: true,
        entry,
        ...(indexStatus ? { indexStatus } : {}),
        ...(warning !== undefined ? { warning } : {}),
    }
}

function validateDeletePreconditions(
    entryId: number,
    permanent: boolean,
    expectedVersion: number | undefined,
    projectNumber: number | undefined,
    wsId: string,
    existingByPk: ReturnType<ToolContext['db']['getEntryByIdIncludeDeleted']> | undefined,
    registry: ReturnType<typeof activeProjectRegistry>
): Record<string, unknown> | undefined {
    // [INVARIANT] Check project ownership before `expectedVersion` so cross-project callers receive
    // RESOURCE_NOT_FOUND rather than an existence/version oracle via CONCURRENCY_ERROR.
    if (
        projectNumber !== undefined &&
        projectOwnershipMismatch(projectNumber, existingByPk?.projectNumber)
    ) {
        return {
            success: false,
            entryId,
            permanent,
            error: `Entry ${String(entryId)} not found`,
            code: 'RESOURCE_NOT_FOUND',
            category: 'resource',
            suggestion: 'Verify the entry ID and project number, and try again',
            recoverable: true,
        }
    }

    if (expectedVersion !== undefined) {
        let scopeMatches = wsId === '*' || existingByPk?.workspaceId === undefined
        if (!scopeMatches && existingByPk?.workspaceId !== undefined) {
            const leftKey = findCanonicalRegistryKey(existingByPk.workspaceId, registry)
            const rightKey = findCanonicalRegistryKey(wsId, registry)
            scopeMatches =
                leftKey !== undefined && rightKey !== undefined
                    ? leftKey.toLowerCase() === rightKey.toLowerCase()
                    : existingByPk.workspaceId === wsId
        }
        const existing = scopeMatches ? existingByPk : null
        if (existing && existing.version !== expectedVersion) {
            return {
                success: false,
                error: `Concurrency conflict: Expected version ${String(expectedVersion)} but found ${String(existing.version)}. Please get the latest entry before deleting.`,
                code: 'CONCURRENCY_ERROR',
                category: 'validation',
                suggestion: 'Get the latest entry and use its version',
                recoverable: true,
            }
        }
    }

    return undefined
}

function executeDeleteEntry(params: unknown, context: ToolContext): Record<string, unknown> {
    const { db, vectorManager } = context
    const { entry_id, permanent, expected_version, workspace_id, project_number } =
        DeleteEntrySchema.parse(params)
    const needsLookup =
        (workspace_id === undefined && project_number === undefined) ||
        expected_version !== undefined ||
        project_number !== undefined
    const existingByPk =
        needsLookup && typeof db.getEntryByIdIncludeDeleted === 'function'
            ? db.getEntryByIdIncludeDeleted(entry_id, '*')
            : undefined

    let wsId = resolveWorkspaceId(workspace_id, project_number, context.config)
    if (workspace_id === undefined && project_number === undefined) {
        if (existingByPk?.workspaceId !== undefined) wsId = existingByPk.workspaceId
    }

    const preconditionError = validateDeletePreconditions(
        entry_id,
        permanent,
        expected_version,
        project_number,
        wsId,
        existingByPk,
        activeProjectRegistry(context.config?.projectRegistry, context.config)
    )
    if (preconditionError !== undefined) return preconditionError

    const success = db.deleteEntry(entry_id, permanent, wsId)
    if (!success.success) {
        return {
            success: false,
            entryId: entry_id,
            permanent,
            error: `Entry ${String(entry_id)} not found`,
            code: 'RESOURCE_NOT_FOUND',
            category: 'resource',
            suggestion: 'Verify the entry ID and try again',
            recoverable: true,
        }
    }

    let warning = success.warning
    if (vectorManager) {
        try {
            vectorManager.removeEntry(entry_id)
        } catch (err) {
            const vectorWarning = `Vector index cleanup failed: ${sanitizeErrorMessageForResponse(err instanceof Error ? err.message : String(err))}`
            warning = warning !== undefined ? `${warning}; ${vectorWarning}` : vectorWarning
        }
    }
    return {
        success: success.success,
        entryId: entry_id,
        permanent,
        ...(warning ? { warning } : {}),
    }
}

export function getCoreTools(context: ToolContext): ToolDefinition[] {
    return [
        {
            name: 'update_entry',
            title: 'Update Entry',
            description:
                'Update an existing journal entry. When updating content, preserve the ' +
                'existing markdown structure (## section headers). Do NOT restructure or ' +
                'add new top-level sections unless explicitly requested. ' +
                'Pass null to clear nullable metadata fields. Supports content, type, tags, and ' +
                'metadata fields including significance, project, issue, PR, workflow, archive state, auto_context, scores, session_id, workspace move, and anchors.',
            group: 'admin',
            inputSchema: UpdateEntrySchemaMcp,
            outputSchema: UpdateEntryOutputSchema,
            annotations: WRITE,
            handler: async (params: unknown) => {
                try {
                    return await executeUpdateEntry(params, context)
                } catch (err) {
                    return formatHandlerError(err)
                }
            },
        },
        {
            name: 'delete_entry',
            title: 'Delete Entry',
            description:
                'Delete a journal entry (soft delete with timestamp). Calling with permanent: true on a previously soft-deleted entry works. Returns success: false for nonexistent entries.',
            group: 'admin',
            inputSchema: DeleteEntrySchemaMcp,
            outputSchema: DeleteEntryOutputSchema,
            annotations: DESTRUCTIVE,
            handler: (params: unknown) => {
                try {
                    return executeDeleteEntry(params, context)
                } catch (err) {
                    return formatHandlerError(err)
                }
            },
        },
        createRestoreEntryTool(context),
    ]
}
