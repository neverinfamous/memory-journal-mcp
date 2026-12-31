import { ProtocolError, ProtocolErrorCode } from '@modelcontextprotocol/server'
import { ICON_GITHUB } from '../../constants/icons.js'
import { MEDIUM_PRIORITY, withCacheHints } from '../../utils/resource-annotations.js'
import { ValidationError } from '../../types/errors.js'
import {
    hasInvalidRepoPathSegments,
    isForbiddenProjectKey,
    pairStoredScope,
} from '../../utils/write-scope.js'
import {
    findCanonicalRegistryKey,
    resolveEffectiveProjectRegistry,
} from '../../utils/workspace-resolver.js'
import type { KanbanBoard } from '../../types/index.js'
import { isRecord } from '../../utils/type-guards.js'
import { sanitizeDisplayIdentifier } from './fencing-helpers.js'
import type { InternalResourceDef, ResourceContext } from './shared.js'
import {
    fenceUntrustedInline,
    getBaseUri,
    isResourceError,
    parseAllowedResourceQuery,
    resolveScopedGitHubRepo,
    safeDecodeUriSegment,
    withResourceTokenMeta,
} from './shared.js'
import { resolveProjectScope } from './template-helpers.js'
import { fenceKanbanStatus } from '../tools/github/fencing-helpers.js'

export const fenceInline = fenceUntrustedInline

function validateKanbanTargetScope(
    targetRepo: string,
    projectNumber: number,
    context: ResourceContext
): void {
    const cleanSlug = targetRepo.startsWith('@') ? targetRepo.slice(1) : targetRepo
    const slugSegments = cleanSlug.split('/')
    if (
        !/^@?[a-zA-Z0-9_.-]+(\/[a-zA-Z0-9_.-]+)?$/.test(targetRepo) ||
        slugSegments.some((segment) => segment === '.' || segment === '..')
    ) {
        throw new ProtocolError(ProtocolErrorCode.InvalidParams, 'Invalid repository name format')
    }
    const registry = resolveEffectiveProjectRegistry(
        context.briefingConfig?.projectRegistry,
        context.runtime,
        context.briefingConfig?.allowedIoRoots
    )
    const directKey = registry !== undefined ? findCanonicalRegistryKey(targetRepo, registry) : undefined
    let scopeWorkspace = directKey ?? targetRepo
    if (registry !== undefined && directKey === undefined) {
        // [BOUNDARY] Map owner/repo slugs to registered short keys so pairStoredScope enforces project_number isolation, and cap reflected slug length in error messages.
        const slashParts = targetRepo.split('/')
        const ownerPart = slashParts[0]
        const repoPart = slashParts[1]
        if (
            slashParts.length === 2 &&
            ownerPart !== undefined &&
            !ownerPart.startsWith('@') &&
            repoPart !== undefined &&
            repoPart !== ''
        ) {
            const matchedRepo = findCanonicalRegistryKey(repoPart, registry)
            if (matchedRepo !== undefined) {
                scopeWorkspace = matchedRepo
            }
        }
    }
    try {
        pairStoredScope(scopeWorkspace, projectNumber, registry)
    } catch (err: unknown) {
        if (err instanceof ValidationError) {
            const safeMsg =
                directKey === undefined && scopeWorkspace.length > 64
                    ? err.message.replace(
                          `'${scopeWorkspace}'`,
                          `'${sanitizeDisplayIdentifier(scopeWorkspace, 64)}'`
                      )
                    : err.message
            throw new ProtocolError(ProtocolErrorCode.InvalidParams, safeMsg)
        }
        throw err
    }
}

export function sanitizeKanbanBoard(board: KanbanBoard): KanbanBoard {
    // [INVARIANT] Return cloned columns/items so cached board data is never mutated.
    return {
        ...board,
        projectTitle: fenceInline(board.projectTitle),
        statusOptions: board.statusOptions.map((opt) => ({
            ...opt,
            name: fenceKanbanStatus(opt.name),
        })),
        columns: board.columns.map((column) => ({
            ...column,
            status: fenceKanbanStatus(column.status),
            items: column.items.map((item) => ({
                id: item.id,
                title: fenceInline(item.title),
                url: fenceInline(item.url),
                type: item.type,
                status: item.status !== null ? fenceKanbanStatus(item.status) : null,
                createdAt: item.createdAt,
                updatedAt: item.updatedAt,
                ...(item.number !== undefined ? { number: item.number } : {}),
                ...(item.labels !== undefined
                    ? { labels: item.labels.map((label) => fenceInline(label)) }
                    : {}),
                ...(item.assignees !== undefined
                    ? { assignees: item.assignees.map((assignee) => fenceInline(assignee)) }
                    : {}),
            })),
        })),
    }
}

const EMPTY_KANBAN_QUERY_KEYS = new Set<string>()

async function handleKanbanResource(uri: string, context: ResourceContext): Promise<unknown> {
    parseAllowedResourceQuery(uri, EMPTY_KANBAN_QUERY_KEYS, 'memory://kanban')
    const match = /^memory:\/\/kanban\/(?:(.+)\/)?([1-9]\d*)$/.exec(getBaseUri(uri))
    const decodedSeg = match?.[1] !== undefined ? safeDecodeUriSegment(match[1]) : undefined
    if (decodedSeg !== undefined && decodedSeg.length > 255) {
        throw new ProtocolError(
            ProtocolErrorCode.InvalidParams,
            'Repository name exceeds maximum length of 255 characters for memory://kanban/{+repo}/{project_number}'
        )
    }
    if (
        decodedSeg !== undefined &&
        (isForbiddenProjectKey(decodedSeg) || hasInvalidRepoPathSegments(decodedSeg))
    ) {
        throw new ProtocolError(
            ProtocolErrorCode.InvalidParams,
            'Repository segment cannot be empty or invalid in memory://kanban/{+repo}/{project_number}'
        )
    }
    const targetRepo = decodedSeg?.trim()
    const projectNumber = match?.[2] ? Number.parseInt(match[2], 10) : null

    if (projectNumber === null || !Number.isSafeInteger(projectNumber) || projectNumber <= 0) {
        throw new ProtocolError(ProtocolErrorCode.InvalidParams, 'Invalid project number')
    }

    if (targetRepo !== undefined) {
        validateKanbanTargetScope(targetRepo, projectNumber, context)
    }

    const projScope =
        targetRepo === undefined ? resolveProjectScope(context, projectNumber) : undefined
    if (projScope?.hint !== undefined) {
        return withResourceTokenMeta({
            projectNumber,
            status: 'unresolved',
            error: projScope.hint,
            hint: projScope.hint,
        })
    }
    const kanbanTarget =
        targetRepo ??
        (projScope !== undefined && (projScope.hasRegistry || projScope.workspaceId !== 'default')
            ? projScope.workspaceId
            : undefined)
    const resolved = await resolveScopedGitHubRepo(context, kanbanTarget)
    if (isResourceError(resolved)) {
        return isRecord(resolved.data) ? withResourceTokenMeta(resolved.data) : resolved.data
    }
    const { owner, repo, github } = resolved

    const board = await github.getProjectKanban(owner, projectNumber, repo)
    if (!board) {
        throw new ProtocolError(
            ProtocolErrorCode.ResourceNotFound,
            `Project #${String(projectNumber)} not found or Status field not configured`,
            { uri }
        )
    }

    const sanitizedBoard = sanitizeKanbanBoard(board)
    return withResourceTokenMeta(sanitizedBoard)
}

/** Build Kanban board resource definitions, including dynamic `{+repo}` variants. */
export function getKanbanTemplateDefinitions(): InternalResourceDef[] {
    const baseDefinitions: InternalResourceDef[] = [
        {
            uri: 'memory://kanban/{project_number}',
            name: 'Kanban Board',
            title: 'GitHub Project Kanban Board',
            description: 'View a GitHub Project v2 as a Kanban board with items grouped by Status',
            mimeType: 'application/json',
            icons: [ICON_GITHUB],
            annotations: withCacheHints(0, 'none', { ...MEDIUM_PRIORITY, audience: ['assistant'] }),
            handler: handleKanbanResource,
        },
    ]

    const dynamicDefinitions: InternalResourceDef[] = baseDefinitions.map((def) => ({
        ...def,
        uri: def.uri.replace('{project_number}', '{+repo}/{project_number}'),
        name: `${def.name} (Dynamic)`,
        description: `${def.description} (Supports explicit multi-project repository targeting via {repo})`,
    }))

    return [...baseDefinitions, ...dynamicDefinitions]
}
