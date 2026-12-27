/**
 * Memory Journal MCP Server - Repo Map Resource (`memory://repo-map`, `memory://repo-map/{+repo}`)
 *
 * [INTENT] Provides a live, read-only, token-budgeted repository file tree enriched with
 * directory file counts, single-pass cached git recency, live SQLite `entry_anchors`,
 * curated/header labels, and `code-map.md` section discovery for any registered or local repo.
 */

import * as path from 'node:path'
import { ProtocolError, ProtocolErrorCode } from '@modelcontextprotocol/server'

import { ICON_BRIEFING } from '../../../constants/icons.js'
import type { RepoMapAnchorSummary } from '../../../database/sqlite-adapter/repo-map-anchors.js'
import { logger } from '../../../utils/logger.js'
import { ASSISTANT_FOCUSED, withCacheHints, withPriority } from '../../../utils/resource-annotations.js'
import { parseCanonicalPositiveInt } from '../../../utils/safe-positive-int.js'
import { ConfigManager } from '../../../utils/config-manager.js'
import { isValidProjectPath } from '../../../utils/project-registry-guards.js'
import {
    isEffectiveNetworkTransport,
    type loadProjectRegistryFromConfig,
    resolveEffectiveProjectRegistry,
    sanitizeScopeConfigForNetwork,
} from '../../../utils/workspace-resolver.js'
import {
    exactRegistryKey,
    hasInvalidRepoPathSegments,
    isForbiddenProjectKey,
    sameWorkspaceScope,
    uniqueWorkspaceForProject,
} from '../../../utils/write-scope.js'
import { resolveToolHintName } from '../core/briefing/graph-pivots-section.js'
import { resolveHintCodemodeAccess } from '../core/instructions.js'
import { sanitizeDisplayIdentifier } from '../fencing-helpers.js'
import {
    getBaseUri,
    parseAllowedResourceQuery,
    resolveOwnedDefaultProjectNumber,
    resourceProjectNumber,
    resourceWorkspace,
    safeDecodeUriSegment,
    type InternalResourceDef,
    type ResourceContext,
    type ResourceResult,
} from '../shared.js'
import {
    generateRepoMapMarkdown,
    type GenerateRepoMapParams,
} from './generator.js'
import { clearRepoMapCache } from './cache.js'
import { validateRelativeSegments } from './scanner.js'
import {
    DEFAULT_REPO_MAP_DEPTH,
    DEFAULT_REPO_MAP_MAX_ENTRIES,
    MAX_REPO_MAP_DEPTH,
    MAX_REPO_MAP_MAX_ENTRIES,
    MIN_REPO_MAP_DEPTH,
    MIN_REPO_MAP_MAX_ENTRIES,
    type RepoMapQueryOptions,
} from './types.js'

export { clearRepoMapCache, generateRepoMapMarkdown, type GenerateRepoMapParams }

function parseStrictIntParam(
    params: URLSearchParams,
    key: string,
    fallback: number,
    min: number,
    max: number
): number {
    const raw = params.get(key)
    if (raw === null) return fallback
    const parsed = parseCanonicalPositiveInt(raw)
    if (parsed === undefined || parsed < min || parsed > max) {
        throw new ProtocolError(
            ProtocolErrorCode.InvalidParams,
            `Invalid '${key}' query parameter '${sanitizeDisplayIdentifier(raw, 64)}': expected an integer between ${String(min)} and ${String(max)}.`
        )
    }
    return parsed
}

function parseStrictBoolParam(
    params: URLSearchParams,
    key: string,
    fallback: boolean
): boolean {
    const raw = params.get(key)
    if (raw === null) return fallback
    const lower = raw.trim().toLowerCase()
    if (lower === 'true') return true
    if (lower === 'false') return false
    throw new ProtocolError(
        ProtocolErrorCode.InvalidParams,
        `Invalid '${key}' query parameter '${sanitizeDisplayIdentifier(raw, 64)}': expected 'true' or 'false'.`
    )
}

const ALLOWED_REPO_MAP_QUERY_KEYS = new Set([
    'path',
    'depth',
    'max_entries',
    'include_git',
    'include_anchors',
])

export function parseRepoMapQueryOptions(uri: string): RepoMapQueryOptions {
    const params = parseAllowedResourceQuery(
        uri,
        ALLOWED_REPO_MAP_QUERY_KEYS,
        'memory://repo-map',
        (key) =>
            key === 'pin_session'
                ? ' memory://repo-map is stateless (never pins session scope); omit pin_session.'
                : ''
    )
    if (params.size === 0) {
        return {
            subpath: undefined,
            depth: DEFAULT_REPO_MAP_DEPTH,
            maxEntries: DEFAULT_REPO_MAP_MAX_ENTRIES,
            includeGit: true,
            includeAnchors: true,
        }
    }
    const rawPath = params.get('path')
    let validatedSubpath: string | undefined
    if (rawPath !== null) {
        if (rawPath.trim() === '') {
            throw new ProtocolError(
                ProtocolErrorCode.InvalidParams,
                "Invalid 'path' query parameter: expected a non-empty relative repository subpath."
            )
        }
        const pathCheck = validateRelativeSegments(rawPath)
        if (pathCheck.kind === 'error') {
            throw new ProtocolError(ProtocolErrorCode.InvalidParams, pathCheck.error)
        }
        validatedSubpath = pathCheck.kind === 'segments' ? pathCheck.normalized : undefined
    }
    return {
        subpath: validatedSubpath,
        depth: parseStrictIntParam(
            params,
            'depth',
            DEFAULT_REPO_MAP_DEPTH,
            MIN_REPO_MAP_DEPTH,
            MAX_REPO_MAP_DEPTH
        ),
        maxEntries: parseStrictIntParam(
            params,
            'max_entries',
            DEFAULT_REPO_MAP_MAX_ENTRIES,
            MIN_REPO_MAP_MAX_ENTRIES,
            MAX_REPO_MAP_MAX_ENTRIES
        ),
        includeGit: parseStrictBoolParam(params, 'include_git', true),
        includeAnchors: parseStrictBoolParam(params, 'include_anchors', true),
    }
}

interface ResolvedRepoTarget {
    workspaceId: string
    projectNumber?: number | undefined
    repoPath?: string | undefined
    unresolvedRepo?: string | undefined
}

/**
 * [BOUNDARY] Local-cwd fallback for stdio servers only. Over HTTP/stateless transports the server's
 * working directory belongs to the host, not the caller, so no path is returned (callers then see
 * the "no local path" guidance and must configure a registry `path`).
 */
function localCwdPath(context: ResourceContext): { repoPath?: string | undefined } {
    return isEffectiveNetworkTransport(context.runtime) ? {} : { repoPath: process.cwd() }
}

function resolveFallbackRepoMapTarget(
    context: ResourceContext,
    trimmed: string,
    registry: ReturnType<typeof loadProjectRegistryFromConfig>,
    hasRegistry: boolean
): ResolvedRepoTarget {
    if (trimmed.toLowerCase() === 'default') {
        const projectNumber = resolveOwnedDefaultProjectNumber(
            context.briefingConfig,
            'default',
            registry
        )
        return {
            workspaceId: 'default',
            ...(projectNumber !== undefined ? { projectNumber } : {}),
            ...localCwdPath(context),
        }
    }

    const rawConfiguredWs = context.briefingConfig?.defaultWorkspaceId
    const configuredDefaultWs = rawConfiguredWs?.trim()
    if (
        rawConfiguredWs !== undefined &&
        configuredDefaultWs !== undefined &&
        configuredDefaultWs !== '' &&
        !isForbiddenProjectKey(rawConfiguredWs) &&
        sameWorkspaceScope(configuredDefaultWs, trimmed, registry)
    ) {
        const projectNumber = resolveOwnedDefaultProjectNumber(
            context.briefingConfig,
            configuredDefaultWs,
            registry
        )
        return {
            workspaceId: configuredDefaultWs,
            ...(projectNumber !== undefined ? { projectNumber } : {}),
            ...(hasRegistry ? {} : localCwdPath(context)),
        }
    }

    if (
        !isEffectiveNetworkTransport(context.runtime) &&
        !hasRegistry &&
        path.basename(process.cwd()).toLowerCase() === trimmed.toLowerCase()
    ) {
        const projectNumber = resolveOwnedDefaultProjectNumber(
            context.briefingConfig,
            trimmed,
            registry
        )
        return {
            workspaceId: trimmed,
            ...(projectNumber !== undefined ? { projectNumber } : {}),
            ...localCwdPath(context),
        }
    }

    return { workspaceId: trimmed, unresolvedRepo: trimmed }
}

function resolveExplicitRepoMapTarget(
    context: ResourceContext,
    rawRepo: string,
    registry: ReturnType<typeof loadProjectRegistryFromConfig>,
    hasRegistry: boolean,
    unfilteredRegistry?: ReturnType<typeof loadProjectRegistryFromConfig>
): ResolvedRepoTarget {
    const trimmed = rawRepo.trim()
    if (
        rawRepo.length > 255 ||
        trimmed === '*' ||
        isForbiddenProjectKey(rawRepo) ||
        hasInvalidRepoPathSegments(rawRepo)
    ) {
        throw new ProtocolError(
            ProtocolErrorCode.InvalidParams,
            trimmed === '*'
                ? "Wildcard '*' is not supported for memory://repo-map/{+repo}. Specify a concrete repository name."
                : rawRepo.length > 255
                  ? 'Repository name exceeds maximum length of 255 characters for memory://repo-map/{+repo}.'
                  : `Invalid repository name '${sanitizeDisplayIdentifier(trimmed, 64)}' for memory://repo-map/{+repo}.`
        )
    }

    const numericTarget = /^#?(\d+)$/.exec(trimmed)
    const parsedNum =
        numericTarget?.[1] !== undefined ? parseCanonicalPositiveInt(numericTarget[1]) : undefined
    const matched =
        exactRegistryKey(trimmed, registry) ??
        (parsedNum !== undefined ? uniqueWorkspaceForProject(parsedNum, registry) : undefined)
    if (matched !== undefined && registry !== undefined) {
        const entry = registry[matched]
        const projectNumber =
            entry?.project_number ??
            resolveOwnedDefaultProjectNumber(context.briefingConfig, matched, registry)
        return {
            workspaceId: matched,
            ...(projectNumber !== undefined ? { projectNumber } : {}),
            ...(entry?.path !== undefined ? { repoPath: entry.path } : {}),
        }
    }
    // [BOUNDARY] Restricted out-of-sandbox network project slugs throw InvalidParams here (unlike briefing/agent-context stub responses).
    if (isEffectiveNetworkTransport(context.runtime)) {
        const mgr = context.runtime?.configManager
        const isRestricted =
            context.isRestrictedNetworkProjectSlug?.(trimmed) === true ||
            (mgr instanceof ConfigManager &&
                (mgr.hasRestrictedNetworkProjectKey(trimmed) ||
                    mgr.findHiddenNetworkScopeConflict(trimmed, parsedNum) !== undefined)) ||
            (() => {
                if (unfilteredRegistry === undefined) return false
                const unfilteredKey =
                    exactRegistryKey(trimmed, unfilteredRegistry) ??
                    (parsedNum !== undefined
                        ? uniqueWorkspaceForProject(parsedNum, unfilteredRegistry)
                        : undefined)
                const unfilteredPath =
                    unfilteredKey !== undefined ? unfilteredRegistry[unfilteredKey]?.path : undefined
                return (
                    typeof unfilteredPath === 'string' &&
                    unfilteredPath !== '' &&
                    !isValidProjectPath(unfilteredPath, context.briefingConfig?.allowedIoRoots ?? [])
                )
            })()
        if (isRestricted) {
            throw new ProtocolError(
                ProtocolErrorCode.InvalidParams,
                'Repository path failed path safety validation.'
            )
        }
    }

    return resolveFallbackRepoMapTarget(context, trimmed, registry, hasRegistry)
}

function resolveRepoMapTarget(
    context: ResourceContext,
    repo: string | undefined
): ResolvedRepoTarget {
    const unfilteredRegistry = context.briefingConfig?.projectRegistry
    const safeBriefingConfig = sanitizeScopeConfigForNetwork(
        context.briefingConfig,
        context.runtime
    )
    const safeContext: ResourceContext =
        safeBriefingConfig === context.briefingConfig
            ? context
            : { ...context, briefingConfig: safeBriefingConfig }
    const registry = resolveEffectiveProjectRegistry(
        unfilteredRegistry,
        context.runtime,
        context.briefingConfig?.allowedIoRoots
    )
    const hasRegistry = registry !== undefined && Object.keys(registry).length > 0

    if (repo === undefined) {
        const ws = resourceWorkspace(safeContext)
        if (ws === '*' || isForbiddenProjectKey(ws)) {
            throw new ProtocolError(
                ProtocolErrorCode.InvalidParams,
                ws === '*'
                    ? "Wildcard '*' is not supported for memory://repo-map. Specify a concrete repository name."
                    : `Invalid repository name '${sanitizeDisplayIdentifier(ws, 64)}' for memory://repo-map.`
            )
        }
        const matched = exactRegistryKey(ws, registry)
        if (matched !== undefined && registry !== undefined) {
            const entry = registry[matched]
            const projectNumber =
                entry?.project_number ?? resourceProjectNumber(safeContext, matched)
            return {
                workspaceId: matched,
                ...(projectNumber !== undefined ? { projectNumber } : {}),
                ...(entry?.path !== undefined ? { repoPath: entry.path } : {}),
            }
        }
        const projectNumber = resourceProjectNumber(safeContext, ws)
        return {
            workspaceId: ws,
            ...(projectNumber !== undefined ? { projectNumber } : {}),
            ...(hasRegistry && ws.toLowerCase() !== 'default' ? {} : localCwdPath(context)),
        }
    }

    return resolveExplicitRepoMapTarget(
        safeContext,
        repo,
        registry,
        hasRegistry,
        unfilteredRegistry
    )
}

function queryLiveAnchors(
    context: ResourceContext,
    workspaceId: string,
    projectNumber: number | undefined
): RepoMapAnchorSummary | null {
    const db = context.db
    if (typeof db.getRepoMapAnchors !== 'function') return null
    try {
        return db.getRepoMapAnchors(workspaceId, projectNumber)
    } catch (error) {
        logger.warning('Repo map anchor query failed (non-critical)', {
            module: 'RESOURCES',
            operation: 'repo-map-anchors',
            error: error instanceof Error ? error.message : String(error),
        })
        return null
    }
}

export async function buildRepoMapResourceMarkdown(
    uri: string,
    context: ResourceContext,
    repo: string | undefined
): Promise<string> {
    const options = parseRepoMapQueryOptions(uri)
    const target = resolveRepoMapTarget(context, repo)

    if (target.unresolvedRepo !== undefined) {
        const safeRepo = sanitizeDisplayIdentifier(target.unresolvedRepo, 255)
        const listHint = resolveToolHintName(
            context.filterConfig,
            'list_projects',
            'mj.admin.listProjects',
            'list_projects',
            resolveHintCodemodeAccess(context)
        )
        const discoveryGuidance =
            listHint !== ''
                ? `Use \`${listHint}\` (or register its path in \`PROJECT_REGISTRY\`) to inspect it`
                : 'Register its path in `PROJECT_REGISTRY` to inspect it'
        return `# Repo Map · ${safeRepo} · unresolved\n'${safeRepo}' is not a registered project. ${discoveryGuidance}, then re-read \`memory://repo-map/{repo}\`.`
    }

    if (target.repoPath === undefined || target.repoPath.trim() === '') {
        const safeWs = sanitizeDisplayIdentifier(target.workspaceId, 255)
        return `# Repo Map · ${safeWs} · no local path\nRegistered project '${safeWs}' has no local filesystem \`path\` configured in \`PROJECT_REGISTRY\`. Add a \`path\` entry to enable live repo maps.`
    }

    const anchors = options.includeAnchors
        ? queryLiveAnchors(context, target.workspaceId, target.projectNumber)
        : null

    return generateRepoMapMarkdown({
        workspaceId: target.workspaceId,
        repoPath: target.repoPath,
        options,
        anchors,
        allowedIoRoots: context.briefingConfig?.allowedIoRoots,
        enforceAllowedRoots: isEffectiveNetworkTransport(context.runtime),
    })
}

/** `memory://repo-map` resources (static + dynamic repo template). */
export function getRepoMapResourceDefinitions(): InternalResourceDef[] {
    const handler = async (uri: string, context: ResourceContext): Promise<ResourceResult> => {
        const base = getBaseUri(uri)
        const match = /^memory:\/\/(?:journal\/)?repo-map(?:\/(.+))?$/.exec(base)
        const repo = match?.[1] !== undefined ? safeDecodeUriSegment(match[1]) : undefined
        const markdown = await buildRepoMapResourceMarkdown(uri, context, repo)
        return {
            data: markdown,
            annotations: { lastModified: new Date().toISOString() },
        }
    }
    const baseDef = {
        mimeType: 'text/markdown',
        icons: [ICON_BRIEFING],
        annotations: withCacheHints(
            0,
            'none',
            withPriority(0.85, ASSISTANT_FOCUSED)
        ),
        handler,
    }
    return [
        {
            ...baseDef,
            uri: 'memory://repo-map',
            name: 'Repo Map',
            title: 'Live Repository Map',
            description:
                'Live, read-only, stateless file tree (never pins session scope) with directory counts, single-pass cached git recency, SQLite entry anchors, curated/header labels, and code-map discovery. Query: ?path=<dir>&depth=1-4&max_entries=1-250&include_git=true|false&include_anchors=true|false.',
        },
        {
            ...baseDef,
            uri: 'memory://repo-map/{+repo}',
            name: 'Repo Map (Dynamic)',
            title: 'Project Repository Map',
            description:
                'Same as memory://repo-map for an explicit registered repository/workspace (e.g. memory://repo-map/my-repo?path=src&depth=2).',
        },
    ]
}
