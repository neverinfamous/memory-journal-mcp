/** Import write-scope resolution helpers for CLI `io import-markdown` and `io import-external`. */

import type { ToolHandlerConfig } from '../../types/index.js'
import {
    findCanonicalRegistryKey,
    resolveProjectContext,
    resolveWorkspaceFromFilePath,
} from '../../utils/workspace-resolver.js'
import {
    activeProjectRegistry,
    pairStoredScope,
    uniqueWorkspaceForProject,
} from '../../utils/write-scope.js'

function concreteImportWorkspace(workspace: string | undefined): string | undefined {
    if (workspace === undefined) return undefined
    const trimmed = workspace.trim()
    if (trimmed === '' || trimmed === '*') return undefined
    return trimmed
}

function workspacesReferToSameProject(
    left: string,
    right: string,
    registry: ToolHandlerConfig['projectRegistry']
): boolean {
    const leftKey = findCanonicalRegistryKey(left, registry) ?? left
    const rightKey = findCanonicalRegistryKey(right, registry) ?? right
    return leftKey.toLowerCase() === rightKey.toLowerCase()
}

function resolveNamedImportScope(
    namedWorkspace: string,
    defaultProject: number | undefined,
    dirMatch: ReturnType<typeof resolveWorkspaceFromFilePath>,
    serverOptions: ToolHandlerConfig,
    registry: ReturnType<typeof activeProjectRegistry>
): { workspaceId: string | undefined; projectNumber: number | undefined } {
    if (defaultProject !== undefined) {
        pairStoredScope(namedWorkspace, defaultProject, registry)
    }
    // [INVARIANT] A named workspace keeps its registry project. An explicit
    // defaultProject applies only when that workspace has none. A directory
    // from a different repo must not supply project_number.
    const resolved = resolveProjectContext(
        {
            workspace_id: namedWorkspace,
            ...(defaultProject !== undefined ? { project_number: defaultProject } : {}),
        },
        serverOptions
    )
    const sameDirectory =
        dirMatch?.workspaceId !== undefined &&
        workspacesReferToSameProject(
            namedWorkspace,
            dirMatch.workspaceId,
            serverOptions.projectRegistry
        )
    const projectNumber =
        resolved.projectNumber ?? (sameDirectory ? dirMatch?.projectNumber : undefined)
    return { workspaceId: resolved.workspaceId, projectNumber }
}

function resolveDefaultImportScope(
    configuredDefaultWs: string,
    defaultProject: number | undefined,
    serverOptions: ToolHandlerConfig,
    registry: ReturnType<typeof activeProjectRegistry>
): { workspaceId: string | undefined; projectNumber: number | undefined } {
    const effectiveProj =
        defaultProject ??
        (configuredDefaultWs.toLowerCase() === 'default'
            ? undefined
            : serverOptions.defaultProjectNumber)
    if (effectiveProj !== undefined) {
        pairStoredScope(configuredDefaultWs, effectiveProj, registry)
    }
    const resolved = resolveProjectContext(
        {
            workspace_id: configuredDefaultWs,
            ...(effectiveProj !== undefined ? { project_number: effectiveProj } : {}),
        },
        serverOptions
    )
    return {
        workspaceId: resolved.workspaceId,
        projectNumber: resolved.projectNumber ?? effectiveProj,
    }
}

export function resolveImportWriteScope(
    options: { dir?: string | undefined; workspace?: string | undefined; defaultProject?: number | undefined },
    serverOptions: ToolHandlerConfig
): { workspaceId: string | undefined; projectNumber: number | undefined } {
    if (options.dir === undefined || options.dir.trim() === '') {
        throw new Error('--dir is required')
    }
    if (options.workspace?.trim() === '') {
        throw new Error('Workspace cannot be blank.')
    }
    if (options.workspace?.trim() === '*') {
        throw new Error("Workspace '*' cannot be used for import writes")
    }

    const dirMatch = resolveWorkspaceFromFilePath(options.dir, serverOptions)
    const namedWorkspace = concreteImportWorkspace(options.workspace)
    const registry = activeProjectRegistry(serverOptions.projectRegistry)
    if (namedWorkspace !== undefined) {
        return resolveNamedImportScope(
            namedWorkspace,
            options.defaultProject,
            dirMatch,
            serverOptions,
            registry
        )
    }

    if (
        options.workspace === undefined &&
        serverOptions.defaultWorkspaceId?.trim() === '*'
    ) {
        throw new Error("Workspace '*' cannot be used for import writes")
    }
    const configuredDefaultWs = concreteImportWorkspace(serverOptions.defaultWorkspaceId)
    if (
        dirMatch === undefined &&
        options.defaultProject === undefined &&
        configuredDefaultWs === undefined
    ) {
        return { workspaceId: undefined, projectNumber: undefined }
    }

    if (dirMatch === undefined && configuredDefaultWs !== undefined) {
        return resolveDefaultImportScope(
            configuredDefaultWs,
            options.defaultProject,
            serverOptions,
            registry
        )
    }

    // [INVARIANT] The configured default project is a fallback only (via `serverOptions`), never
    // an explicit project paired against the directory's workspace.
    const explicitProject = options.defaultProject ?? dirMatch?.projectNumber
    const projectOwner =
        options.defaultProject !== undefined && dirMatch === undefined
            ? uniqueWorkspaceForProject(options.defaultProject, registry)
            : undefined
    const resolved = resolveProjectContext(
        {
            ...(dirMatch?.workspaceId !== undefined
                ? { workspace_id: dirMatch.workspaceId }
                : projectOwner !== undefined
                  ? { workspace_id: projectOwner }
                  : {}),
            ...(explicitProject !== undefined ? { project_number: explicitProject } : {}),
        },
        serverOptions
    )
    return {
        workspaceId:
            dirMatch !== undefined || projectOwner !== undefined || options.defaultProject !== undefined
                ? resolved.workspaceId
                : undefined,
        projectNumber: explicitProject !== undefined ? (resolved.projectNumber ?? explicitProject) : undefined,
    }
}
