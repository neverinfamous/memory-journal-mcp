/**
 * Memory Journal MCP Server - Resource Shared Types & Helpers
 *
 * Shared types, helpers, and utilities used by all resource group modules.
 */

import { ProtocolError, ProtocolErrorCode } from '@modelcontextprotocol/server'
import type { IDatabaseAdapter } from '../../database/core/interfaces.js'
import { isRecord } from '../../utils/type-guards.js'
export {
    safeDecodeUriSegment,
    fenceUntrustedInline,
    sliceUntrustedInline,
    getBaseUri,
} from './uri-and-fencing.js'
import type { VectorSearchManager } from '../../vector/vector-search-manager/index.js'
import type { ToolFilterConfig } from '../../filtering/tool-filter.js'
import type { McpIcon } from '../../types/index.js'
import type { GitHubIntegration } from '../../github/github-integration/index.js'
import type { ServerRuntime } from '../../utils/maintenance-lock.js'
import type { BriefingConfig } from './briefing-config.js'
import { injectTokenEstimate } from '../../observability/token-estimator.js'
import {
    findCanonicalRegistryKey,
    getActiveSessionProject,
    loadProjectRegistryFromConfig,
    resolveWorkspaceFromFilePath,
} from '../../utils/workspace-resolver.js'
import {
    isForbiddenProjectKey,
    resolveOwnedDefaultProjectNumber,
    sameWorkspaceScope,
    uniqueWorkspaceForProject,
    workspaceForProject,
} from '../../utils/write-scope.js'
import {
    resolveMissingRepoFallback,
    resolveTargetRepoGithub,
} from './github-repo-resolver.js'
import { sanitizeDisplayIdentifier } from './fencing-helpers.js'

// ============================================================================
// GitHub Resource Guard
// ============================================================================

/** Successful result from resolveGitHubRepo */
export interface GitHubRepoResolved {
    owner: string
    repo: string
    branch: string | null
    lastModified: string
    /** Narrowed non-null reference — safe to use without `!` after guard */
    github: GitHubIntegration
    /** Canonical project registry key when resolved through PROJECT_REGISTRY */
    registryKey?: string
}

/**
 * Resolve GitHub owner/repo or return a ResourceResult error.
 *
 * Encapsulates the three-step guard pattern used by all GitHub resource
 * handlers: check github integration → getRepoInfo → validate owner/repo.
 *
 * @param github - The default GitHub integration instance
 * @param config - The briefing configuration containing project registry
 * @param targetRepo - Optional target repository name to dynamically resolve
 * @param runtime - Optional server runtime for per-instance GitHub integration caching
 * @returns Resolved repo info, or a ResourceResult error to return directly
 */
export async function resolveGitHubRepo(
    github: GitHubIntegration | null | undefined,
    config?: BriefingConfig,
    targetRepo?: string,
    runtime?: ServerRuntime
): Promise<GitHubRepoResolved | ResourceResult> {
    const lastModified = new Date().toISOString()

    const trimmedTarget = targetRepo?.trim()
    const normalizedTarget = trimmedTarget !== undefined && trimmedTarget !== '' ? trimmedTarget : undefined
    let activeGithub =
        normalizedTarget === undefined && runtime?.networkTransport === true ? undefined : github
    let expectedOwner: string | undefined
    let registryKey: string | undefined
    if (normalizedTarget !== undefined) {
        const target = resolveTargetRepoGithub(config, normalizedTarget, runtime, lastModified)
        if ('data' in target) return target
        activeGithub = target.github
        expectedOwner = target.expectedOwner
        registryKey = target.registryKey
    }

    if (!activeGithub) {
        const hasRegistry =
            config?.projectRegistry && Object.keys(config.projectRegistry).length > 0
        return {
            data: withResourceTokenMeta({
                error: 'GitHub integration not available',
                hint: hasRegistry
                    ? 'Set GITHUB_TOKEN, or assure the dynamic repo URI correctly matches a registered project.'
                    : 'Set GITHUB_TOKEN securely.',
            }),
            annotations: { lastModified },
        }
    }

    const repoInfo = await activeGithub.getRepoInfo()

    const owner = repoInfo.owner
    const repo = repoInfo.repo

    if (
        expectedOwner !== undefined &&
        owner !== null &&
        owner !== '' &&
        owner.toLowerCase() !== expectedOwner.toLowerCase()
    ) {
        return {
            data: withResourceTokenMeta({
                error: `Repository owner mismatch: expected '${expectedOwner}', got '${owner}'`,
            }),
            annotations: { lastModified },
        }
    }

    if (!owner || !repo) {
        return resolveMissingRepoFallback(config, normalizedTarget, runtime, lastModified, repoInfo.branch)
    }

    return {
        owner,
        repo,
        branch: repoInfo.branch ?? null,
        lastModified,
        github: activeGithub,
        ...(registryKey !== undefined ? { registryKey } : {}),
    }
}

/**
 * [INVARIANT] Resource-scoped wrapper around `resolveGitHubRepo`:
 * when `targetRepo` is omitted in multi-project setups or when `defaultWorkspaceId: 'default'`
 * has no registered path, resolve via `resourceWorkspace(context)` instead of leaking
 * the server process CWD's `context.github`.
 */
export async function resolveScopedGitHubRepo(
    context: ResourceContext,
    targetRepo?: string
): Promise<GitHubRepoResolved | ResourceResult> {
    const lastModified = new Date().toISOString()
    const trimmedTarget = targetRepo?.trim()
    if (trimmedTarget !== undefined && trimmedTarget !== '') {
        const resolved = await resolveGitHubRepo(
            context.github,
            context.briefingConfig,
            trimmedTarget,
            context.runtime
        )
        if (
            isResourceError(resolved) &&
            isRecord(resolved.data) &&
            typeof resolved.data['error'] === 'string' &&
            (resolved.data['error'] === 'Invalid repository name format' ||
                resolved.data['error'].startsWith('Repository owner mismatch:'))
        ) {
            throw new ProtocolError(ProtocolErrorCode.InvalidParams, resolved.data['error'])
        }
        return resolved
    }
    const ws = resourceWorkspace(context)
    const reg = context.briefingConfig?.projectRegistry ?? loadProjectRegistryFromConfig()
    const hasRegistry = reg !== undefined && Object.keys(reg).length > 0
    const effectiveTarget = findCanonicalRegistryKey(ws, reg)

    if (effectiveTarget !== undefined) {
        const entryPath =
            reg !== undefined && Object.hasOwn(reg, effectiveTarget)
                ? reg[effectiveTarget]?.path
                : undefined
        if (entryPath !== undefined && entryPath.trim() !== '') {
            return resolveGitHubRepo(
                context.github,
                context.briefingConfig,
                effectiveTarget,
                context.runtime
            )
        }
        return {
            data: withResourceTokenMeta({
                error: 'GitHub integration not available',
                hint: `Workspace '${effectiveTarget}' does not have a registered repository path.`,
            }),
            annotations: { lastModified },
        }
    }
    const configuredDefault =
        context.briefingConfig?.defaultWorkspaceId?.trim().toLowerCase() === 'default'
    const isNetworkTransport = context.runtime?.networkTransport === true
    if (hasRegistry || configuredDefault || isNetworkTransport || (ws !== 'default' && ws !== '*')) {
        return {
            data: withResourceTokenMeta({
                error: 'GitHub integration not available',
                hint: `Workspace '${ws}' does not have a registered repository path.`,
            }),
            annotations: { lastModified },
        }
    }
    return resolveGitHubRepo(context.github, context.briefingConfig, undefined, context.runtime)
}

/**
 * Type guard: returns true if the result is a ResourceResult error.
 */
export function isResourceError(
    result: GitHubRepoResolved | ResourceResult
): result is ResourceResult {
    return 'data' in result
}

export { DEFAULT_BRIEFING_CONFIG, type BriefingConfig } from './briefing-config.js'

/**
 * Resolve the workspace a resource/prompt read should scope to.
 * Priority: configured non-`default` workspace > configured project number (unless the
 * configured workspace is `default`) > session workspace > session project > registered cwd
 * > `default`.
 * [INVARIANT] A configured `defaultWorkspaceId: 'default'` must not short-circuit session
 * context; session is consulted before cwd.
 */
export function resourceWorkspace(context: {
    briefingConfig?: Partial<BriefingConfig> | undefined
    runtime?: ServerRuntime | object | null | undefined
}): string {
    const cfg = context.briefingConfig
    const registry = cfg?.projectRegistry ?? loadProjectRegistryFromConfig()
    const canonicalize = (raw: string): string =>
        findCanonicalRegistryKey(raw, registry) ?? raw
    const rawCfgId = cfg?.defaultWorkspaceId?.trim()
    const configuredDefault =
        rawCfgId !== undefined &&
        findCanonicalRegistryKey(rawCfgId, registry) === undefined &&
        rawCfgId.toLowerCase() === 'default'
    if (rawCfgId !== undefined && !isForbiddenProjectKey(rawCfgId) && !configuredDefault) {
        return canonicalize(rawCfgId)
    }
    // [INTENT] A configured `default` is never rewritten from the configured project or cwd,
    // but an active session still wins over it.
    const sessionCtx = getActiveSessionProject(context.runtime)
    const uniqueFor = (projNum: number | undefined): string | undefined =>
        projNum !== undefined && registry !== undefined
            ? uniqueWorkspaceForProject(projNum, registry)
            : undefined

    const byConfiguredProject = configuredDefault ? undefined : uniqueFor(cfg?.defaultProjectNumber)
    if (byConfiguredProject !== undefined) return byConfiguredProject
    const rawSessionWs = sessionCtx.workspaceId?.trim()
    if (rawSessionWs !== undefined && !isForbiddenProjectKey(rawSessionWs)) {
        const matchedSession = findCanonicalRegistryKey(rawSessionWs, registry)
        if (matchedSession !== undefined) return matchedSession
        return rawSessionWs.toLowerCase() === 'default'
            ? (uniqueFor(sessionCtx.projectNumber) ?? 'default')
            : rawSessionWs
    }
    const bySessionProject = uniqueFor(sessionCtx.projectNumber)
    if (bySessionProject !== undefined) return bySessionProject
    const suppressHostCwd =
        isRecord(context.runtime) && context.runtime['networkTransport'] === true
    if (
        !suppressHostCwd &&
        !configuredDefault &&
        registry !== undefined &&
        process.env['NODE_ENV'] !== 'test' &&
        process.env['VITEST'] !== 'true'
    ) {
        const byCwd = resolveWorkspaceFromFilePath(process.cwd(), { projectRegistry: registry })
        if (byCwd !== undefined && byCwd.workspaceId.toLowerCase() !== 'test') {
            return canonicalize(byCwd.workspaceId)
        }
    }
    return canonicalize('default')
}

export { resolveOwnedDefaultProjectNumber }

/**
 * Resolve the positive `project_number` active for `wsId` so team and analytics
 * resources sharing a workspace key stay isolated by project.
 */
export function resourceProjectNumber(
    context: {
        briefingConfig?: Partial<BriefingConfig> | undefined
        runtime?: ServerRuntime | object | null | undefined
    },
    wsId: string
): number | undefined {
    const cfg = context.briefingConfig
    const registry = cfg?.projectRegistry ?? loadProjectRegistryFromConfig()
    const canonical =
        registry !== undefined ? (findCanonicalRegistryKey(wsId, registry) ?? wsId) : wsId
    const registryProject =
        registry !== undefined && Object.hasOwn(registry, canonical)
            ? registry[canonical]?.project_number
            : undefined
    if (registryProject !== undefined) return registryProject

    const ownedDefault = resolveOwnedDefaultProjectNumber(cfg, canonical, registry)
    if (ownedDefault !== undefined) return ownedDefault

    const sessionCtx = getActiveSessionProject(context.runtime)
    const sessionWs = sessionCtx.workspaceId?.trim()
    const canonicalSessionWs =
        sessionWs !== undefined && !isForbiddenProjectKey(sessionWs)
            ? registry !== undefined
                ? (findCanonicalRegistryKey(sessionWs, registry) ?? sessionWs)
                : sessionWs
            : undefined
    const defaultOwner =
        registry !== undefined ? (findCanonicalRegistryKey('default', registry) ?? 'default') : 'default'
    const sessionScopeWs = canonicalSessionWs ?? defaultOwner

    const matchesOwner = (projNum: number): boolean => {
        try {
            const owner = workspaceForProject(projNum, registry)
            return owner === undefined || sameWorkspaceScope(owner, canonical, registry)
        } catch {
            return false
        }
    }

    if (
        sessionCtx.projectNumber !== undefined &&
        sameWorkspaceScope(sessionScopeWs, canonical, registry) &&
        matchesOwner(sessionCtx.projectNumber)
    ) {
        return sessionCtx.projectNumber
    }
    return undefined
}

export interface ResourceContext {
    db: IDatabaseAdapter
    teamDb?: IDatabaseAdapter | undefined
    vectorManager?: VectorSearchManager | undefined
    teamVectorManager?: VectorSearchManager | undefined
    filterConfig?: ToolFilterConfig | null | undefined
    github?: GitHubIntegration | null | undefined
    briefingConfig?: BriefingConfig | undefined
    runtime?: ServerRuntime | undefined
    resourceCount?: number | undefined
}

/**
 * Resource handler result with optional annotations for MCP 2025-11-25
 */
export interface ResourceResult {
    data: unknown
    mimeType?: string | undefined
    annotations?: {
        lastModified?: string | undefined // ISO 8601 timestamp
    } | undefined
}

/**
 * Internal resource definition with db handler
 */
export interface InternalResourceDef {
    uri: string
    name: string
    title: string
    description: string
    mimeType: string
    icons?: McpIcon[] // MCP 2025-11-25 icons
    annotations?: {
        audience?: ('user' | 'assistant')[]
        priority?: number
        lastModified?: string
        autoRead?: boolean
        sessionInit?: boolean
        ttlMs?: number
        cacheScope?: 'session' | 'global' | 'none'
    }
    capabilities?: {
        requiresTeamScope?: boolean
        requiresAdminScope?: boolean
        requiresAuditScope?: boolean
    }
    handler: (uri: string, context: ResourceContext) => unknown
}

/**
 * Calculate milestone completion percentage from open/closed issue counts.
 * Shared helper to avoid duplicated logic across resource handlers.
 */
export function milestoneCompletionPct(openIssues: number, closedIssues: number): number {
    const total = openIssues + closedIssues
    return total > 0 ? Math.round((closedIssues / total) * 100) : 0
}

/**
 * Attach `_meta.tokenEstimate` to a JSON resource payload via `injectTokenEstimate`, populating
 * `serializedPayloadCache` in one pass so `createResourceReadHandler` avoids a second stringify.
 */
export function withResourceTokenMeta(payload: object): unknown {
    return injectTokenEstimate(payload)
}

const ALLOWED_PIN_SESSION_ONLY_KEYS = new Set(['pin_session'])

/**
 * Strictly validate query parameter keys on a resource URI against an explicit allowlist,
 * rejecting unknown or duplicate keys with `ProtocolErrorCode.InvalidParams`.
 */
export function parseAllowedResourceQuery(
    uri: string,
    allowedKeys: ReadonlySet<string>,
    resourceLabel: string,
    unknownKeyHint?: (key: string) => string
): URLSearchParams {
    const hashIdx = uri.indexOf('#')
    const withoutHash = hashIdx === -1 ? uri : uri.slice(0, hashIdx)
    const queryIdx = withoutHash.indexOf('?')
    if (queryIdx === -1) return new URLSearchParams()
    const params = new URLSearchParams(withoutHash.slice(queryIdx + 1))
    const seenKeys = new Set<string>()
    for (const key of params.keys()) {
        if (!allowedKeys.has(key)) {
            const hint = unknownKeyHint !== undefined ? unknownKeyHint(key) : ''
            throw new ProtocolError(
                ProtocolErrorCode.InvalidParams,
                `Unknown '${sanitizeDisplayIdentifier(key, 64)}' query parameter for ${resourceLabel}.${hint} Supported parameters: ${Array.from(allowedKeys).join(', ')}.`
            )
        }
        if (seenKeys.has(key)) {
            throw new ProtocolError(
                ProtocolErrorCode.InvalidParams,
                `Duplicate '${key}' query parameter for ${resourceLabel}.`
            )
        }
        seenKeys.add(key)
    }
    return params
}

/**
 * Strictly parse `?pin_session=true|false` from a resource URI, rejecting unknown keys,
 * duplicates, or non-boolean values with `ProtocolErrorCode.InvalidParams`. Defaults to `true`.
 */
export function parsePinSessionOption(
    uri: string,
    allowedKeys: ReadonlySet<string> = ALLOWED_PIN_SESSION_ONLY_KEYS,
    resourceLabel = 'memory://briefing'
): boolean {
    const params = parseAllowedResourceQuery(uri, allowedKeys, resourceLabel)
    const raw = params.get('pin_session')
    if (raw === null) return true
    const normalized = raw.trim().toLowerCase()
    if (normalized === 'true') return true
    if (normalized === 'false') return false
    throw new ProtocolError(
        ProtocolErrorCode.InvalidParams,
        "Invalid 'pin_session' query parameter: expected 'true' or 'false'"
    )
}
