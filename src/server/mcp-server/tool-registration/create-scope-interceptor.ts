import type { ProjectRegistryEntry, ToolHandlerConfig } from '../../../types/index.js'
import { parsePositiveProjectNumber } from '../../../utils/safe-positive-int.js'
import {
    isEffectiveNetworkTransport,
    resolveEffectiveProjectRegistry,
    resolveProjectContext,
} from '../../../utils/workspace-resolver.js'
import { activeProjectRegistry, pairStoredScope } from '../../../utils/write-scope.js'
import { DUMMY_ENTRY_CREATION_TOOL_NAMES } from '../../../handlers/tools/core/dummy-healing/alias-catalog.js'
import { isRecord } from '../../../utils/type-guards.js'

const DUMMY_CREATE_SCOPE_SET = new Set<string>(DUMMY_ENTRY_CREATION_TOOL_NAMES)

export { parsePositiveProjectNumber }

/**
 * Resolve omitted `workspace_id` for direct MCP `create_entry` (and alias) calls
 * using live server configuration before `inputSchema` (`CreateEntrySchemaMcp`) runs.
 */
function resolveSingleCreateScope(
    toolArgs: Record<string, unknown>,
    resolverConfig: ToolHandlerConfig
): void {
    if (toolArgs['workspace_id'] !== undefined) return
    const parsedProj = parsePositiveProjectNumber(toolArgs['project_number'])
    try {
        const resolved = resolveProjectContext(
            {
                ...(parsedProj !== undefined ? { project_number: parsedProj } : {}),
            },
            resolverConfig
        )
        toolArgs['workspace_id'] = resolved.workspaceId
        if (toolArgs['project_number'] === undefined && resolved.projectNumber !== undefined) {
            toolArgs['project_number'] = resolved.projectNumber
        }
    } catch {
        // Defer validation errors (e.g. ambiguous project_number) to the tool handler.
    }
}

function applyWildcardRootToBatch(entries: unknown[]): void {
    for (const entry of entries) {
        if (!isRecord(entry)) continue
        if (entry['workspace_id'] === undefined) {
            entry['workspace_id'] = '*'
        }
    }
}

function resolveBatchCreateItemScope(
    entry: unknown,
    rawRootWs: string | undefined,
    rootProj: number | undefined,
    registry: ReturnType<typeof activeProjectRegistry>,
    resolverConfig: ToolHandlerConfig
): void {
    if (!isRecord(entry)) return
    const item = entry
    if (item['workspace_id'] !== undefined) {
        return
    }
    const itemProj = parsePositiveProjectNumber(item['project_number'])

    const candidateProj = itemProj ?? rootProj
    if (rawRootWs !== undefined && candidateProj !== undefined) {
        try {
            const paired = pairStoredScope(rawRootWs, candidateProj, registry)
            item['workspace_id'] = paired.workspaceId
            if (item['project_number'] === undefined && paired.projectNumber !== undefined) {
                item['project_number'] = paired.projectNumber
            }
        } catch {
            // Defer validation errors (e.g. mismatched root/item scope) to the handler.
        }
        return
    }

    try {
        const resolved = resolveProjectContext(
            {
                ...(rawRootWs !== undefined ? { workspace_id: rawRootWs } : {}),
                ...(candidateProj !== undefined ? { project_number: candidateProj } : {}),
            },
            resolverConfig
        )
        const paired = pairStoredScope(
            resolved.workspaceId,
            candidateProj ?? resolved.projectNumber,
            registry
        )
        item['workspace_id'] = paired.workspaceId
        if (item['project_number'] === undefined && paired.projectNumber !== undefined) {
            item['project_number'] = paired.projectNumber
        }
    } catch {
        // Do not stamp unvalidated rawRootWs when scope resolution or pairing failed.
    }
}

function resolveBatchDefaultScope(
    rawRootWs: string | undefined,
    rootProj: number | undefined,
    registry: Record<string, ProjectRegistryEntry> | undefined,
    effectiveConfig: ToolHandlerConfig
): { workspaceId: string | undefined; projectNumber: number | null | undefined } | null {
    try {
        const resolved = resolveProjectContext(
            {
                ...(rawRootWs !== undefined ? { workspace_id: rawRootWs } : {}),
                ...(rootProj !== undefined ? { project_number: rootProj } : {}),
            },
            effectiveConfig
        )
        const paired = pairStoredScope(resolved.workspaceId, rootProj ?? resolved.projectNumber, registry)
        return {
            workspaceId: paired.workspaceId,
            projectNumber: paired.projectNumber,
        }
    } catch {
        // Defer validation or pairing errors to the underlying tool handler for structured error reporting.
        return null
    }
}

// [INVARIANT] Handles blank root `workspace_id` early return, `'*'` wildcard stamping (`applyWildcardRootToBatch`), mismatched root `(workspace_id, project_number)` early return, and cached `resolveBatchDefaultScope` for entries omitting both fields before falling back to `resolveBatchCreateItemScope` (swallowing resolution errors so the handler fails closed).
function resolveBatchCreateScope(
    toolArgs: Record<string, unknown>,
    entries: unknown[],
    resolverConfig: ToolHandlerConfig
): void {
    const rawRootWs =
        typeof toolArgs['workspace_id'] === 'string' && toolArgs['workspace_id'].trim() !== ''
            ? toolArgs['workspace_id'].trim()
            : undefined
    if (toolArgs['workspace_id'] !== undefined && rawRootWs === undefined) {
        return
    }
    if (rawRootWs === '*') {
        applyWildcardRootToBatch(entries)
        return
    }

    const isNetwork = isEffectiveNetworkTransport(resolverConfig.runtime)
    const rootProj = parsePositiveProjectNumber(toolArgs['project_number'])
    const registry = activeProjectRegistry(
        resolveEffectiveProjectRegistry(
            resolverConfig.projectRegistry,
            resolverConfig.runtime,
            resolverConfig.allowedIoRoots
        ),
        isNetwork
    )
    if (rawRootWs !== undefined && rootProj !== undefined) {
        try {
            pairStoredScope(rawRootWs, rootProj, registry)
        } catch {
            // Defer mismatched root (workspace_id, project_number) error to the handler.
            return
        }
    }

    const effectiveConfig =
        registry !== undefined && resolverConfig.projectRegistry === undefined
            ? { ...resolverConfig, projectRegistry: registry }
            : resolverConfig
    let cachedDefaultScope:
        | { workspaceId: string | undefined; projectNumber: number | null | undefined }
        | null
        | undefined
    for (const entry of entries) {
        if (!isRecord(entry)) continue
        if (entry['workspace_id'] === undefined && entry['project_number'] === undefined) {
            cachedDefaultScope ??= resolveBatchDefaultScope(rawRootWs, rootProj, registry, effectiveConfig)
            if (cachedDefaultScope !== null) {
                entry['workspace_id'] = cachedDefaultScope.workspaceId
                if (cachedDefaultScope.projectNumber !== undefined && cachedDefaultScope.projectNumber !== null) {
                    entry['project_number'] = cachedDefaultScope.projectNumber
                }
            }
            continue
        }
        resolveBatchCreateItemScope(entry, rawRootWs, rootProj, registry, effectiveConfig)
    }
}

export function isCreateWorkspaceScopeTool(toolName: string | undefined): boolean {
    return (
        toolName === 'create_entry' ||
        toolName === 'batch_create_entries' ||
        (toolName !== undefined && DUMMY_CREATE_SCOPE_SET.has(toolName))
    )
}

/**
 * Resolve omitted `workspace_id` for direct MCP `create_entry` / `batch_create_entries` calls
 * using live server configuration before `inputSchema` runs.
 */
export function resolveMcpCreateWorkspaceScope(
    toolName: string | undefined,
    toolArgs: Record<string, unknown>,
    resolverConfig: ToolHandlerConfig
): void {
    if (typeof toolArgs !== 'object' || toolArgs === null || Array.isArray(toolArgs)) {
        return
    }
    if (toolName === 'create_entry' || (toolName !== undefined && DUMMY_CREATE_SCOPE_SET.has(toolName))) {
        resolveSingleCreateScope(toolArgs, resolverConfig)
        return
    }
    if (toolName === 'batch_create_entries' && Array.isArray(toolArgs['entries'])) {
        resolveBatchCreateScope(toolArgs, toolArgs['entries'], resolverConfig)
    }
}
