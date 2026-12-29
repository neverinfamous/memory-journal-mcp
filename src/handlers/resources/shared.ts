/**
 * Memory Journal MCP Server - Resource Shared Types & Helpers
 *
 * Shared types, helpers, and utilities used by all resource group modules.
 */

import { ProtocolError, ProtocolErrorCode } from '@modelcontextprotocol/server'
import type { IDatabaseAdapter } from '../../database/core/interfaces.js'
import { ValidationError } from '../../types/errors.js'
import { isRecord } from '../../utils/type-guards.js'
import { fenceNonCanonicalRefOrKey } from '../../utils/security-utils.js'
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
import { ConfigManager } from '../../utils/config-manager.js'
import { isValidProjectPath } from '../../utils/project-registry-guards.js'
import { parseCanonicalPositiveInt } from '../../utils/safe-positive-int.js'
import { exactRegistryKey } from '../../utils/write-scope.js'
import type { BriefingConfig } from './briefing-config.js'
import { injectTokenEstimate } from '../../observability/token-estimator.js'
import {
    findCanonicalRegistryKey,
    getActiveSessionProject,
    isEffectiveNetworkTransport,
    resolveEffectiveProjectRegistry,
    resolveWorkspaceFromFilePath,
    sanitizeScopeConfigForNetwork,
} from '../../utils/workspace-resolver.js'
import {
    isForbiddenProjectKey,
    resolveOwnedDefaultProjectNumber,
    sameWorkspaceScope,
    uniqueWorkspaceForProject,
    workspaceForProject,
} from '../../utils/write-scope.js'
import {
    isResourceError,
    resolveGitHubRepo,
    type GitHubRepoResolved,
} from './github-repo-resolver.js'
import { sanitizeDisplayIdentifier } from './fencing-helpers.js'

export { isResourceError, resolveGitHubRepo, type GitHubRepoResolved }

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
    if (targetRepo !== undefined && trimmedTarget !== undefined && trimmedTarget !== '') {
        const resolved = await resolveGitHubRepo(
            context.github,
            context.briefingConfig,
            targetRepo,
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
    const reg = resolveEffectiveProjectRegistry(
        context.briefingConfig?.projectRegistry,
        context.runtime,
        context.briefingConfig?.allowedIoRoots
    )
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
                hint: `Workspace '${fenceNonCanonicalRefOrKey(effectiveTarget)}' does not have a registered repository path.`,
            }),
            annotations: { lastModified },
        }
    }
    const configuredDefault =
        context.briefingConfig?.defaultWorkspaceId?.trim().toLowerCase() === 'default'
    const isNetworkTransport = isEffectiveNetworkTransport(context.runtime)
    if (hasRegistry || configuredDefault || isNetworkTransport || (ws !== 'default' && ws !== '*')) {
        return {
            data: withResourceTokenMeta({
                error: 'GitHub integration not available',
                hint: `Workspace '${fenceNonCanonicalRefOrKey(ws)}' does not have a registered repository path.`,
            }),
            annotations: { lastModified },
        }
    }
    return resolveGitHubRepo(context.github, context.briefingConfig, undefined, context.runtime)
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
    const cfg = sanitizeScopeConfigForNetwork(context.briefingConfig, context.runtime)
    const registry = resolveEffectiveProjectRegistry(
        cfg?.projectRegistry,
        context.runtime,
        cfg?.allowedIoRoots
    )
    const canonicalize = (raw: string): string =>
        findCanonicalRegistryKey(raw, registry) ?? raw
    const rawDefId = cfg?.defaultWorkspaceId
    const rawCfgId = rawDefId?.trim()
    const configuredDefault =
        rawCfgId !== undefined &&
        findCanonicalRegistryKey(rawCfgId, registry) === undefined &&
        rawCfgId.toLowerCase() === 'default'
    if (
        rawDefId !== undefined &&
        rawCfgId !== undefined &&
        rawCfgId !== '' &&
        !isForbiddenProjectKey(rawDefId) &&
        !configuredDefault
    ) {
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
    const rawSessionId = sessionCtx.workspaceId
    const rawSessionWs = rawSessionId?.trim()
    if (
        rawSessionId !== undefined &&
        rawSessionWs !== undefined &&
        rawSessionWs !== '' &&
        !isForbiddenProjectKey(rawSessionId)
    ) {
        const matchedSession = findCanonicalRegistryKey(rawSessionWs, registry)
        if (matchedSession !== undefined) return matchedSession
        return rawSessionWs.toLowerCase() === 'default'
            ? (uniqueFor(sessionCtx.projectNumber) ?? 'default')
            : rawSessionWs
    }
    const bySessionProject = uniqueFor(sessionCtx.projectNumber)
    if (bySessionProject !== undefined) return bySessionProject
    const suppressHostCwd = isEffectiveNetworkTransport(context.runtime)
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
    const cfg = sanitizeScopeConfigForNetwork(context.briefingConfig, context.runtime)
    const registry = resolveEffectiveProjectRegistry(
        cfg?.projectRegistry,
        context.runtime,
        cfg?.allowedIoRoots
    )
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
    const rawSessionId = sessionCtx.workspaceId
    const sessionWs = rawSessionId?.trim()
    const canonicalSessionWs =
        rawSessionId !== undefined &&
        sessionWs !== undefined &&
        sessionWs !== '' &&
        !isForbiddenProjectKey(rawSessionId)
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
        } catch (err: unknown) {
            if (err instanceof ValidationError) return false
            throw err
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
    isRestrictedNetworkProjectSlug?: ((slug: string) => boolean) | undefined
    runtime?: ServerRuntime | undefined
    resourceCount?: number | undefined
}

/** Build a zero-egress predicate checking whether a repo slug matches a hidden out-of-sandbox host project. */
export function buildRestrictedProjectSlugChecker(
    briefingConfig: BriefingConfig | undefined,
    runtime: ServerRuntime | undefined
): ((slug: string) => boolean) | undefined {
    if (!isEffectiveNetworkTransport(runtime)) return undefined
    const mgr = runtime?.configManager
    if (mgr instanceof ConfigManager) {
        return (slug: string): boolean => mgr.hasRestrictedNetworkProjectKey(slug)
    }
    const rawReg = briefingConfig?.projectRegistry
    if (rawReg === undefined) return undefined
    const roots = briefingConfig?.allowedIoRoots ?? []
    return (slug: string): boolean => {
        const trimmed = slug.trim()
        const numericTarget = /^#?(\d+)$/.exec(trimmed)
        const parsedNum =
            numericTarget?.[1] !== undefined
                ? parseCanonicalPositiveInt(numericTarget[1])
                : undefined
        let key = exactRegistryKey(trimmed, rawReg)
        if (key === undefined && parsedNum !== undefined) {
            const matches = Object.keys(rawReg).filter(
                (k) => rawReg[k]?.project_number === parsedNum
            )
            if (matches.length === 1) key = matches[0]
        }
        const rawPath = key !== undefined ? rawReg[key]?.path : undefined
        return typeof rawPath === 'string' && rawPath !== '' && !isValidProjectPath(rawPath, roots)
    }
}

/**
 * Resource handler result with optional MCP annotations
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
    icons?: McpIcon[]
    annotations?: {
        audience?: readonly ('user' | 'assistant')[]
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
 * rejecting URI fragments (`#`), unknown keys, or duplicate keys with `ProtocolErrorCode.InvalidParams`.
 */
export function parseAllowedResourceQuery(
    uri: string,
    allowedKeys: ReadonlySet<string>,
    resourceLabel: string,
    unknownKeyHint?: (key: string) => string
): URLSearchParams {
    if (uri.includes('#')) {
        throw new ProtocolError(
            ProtocolErrorCode.InvalidParams,
            `${resourceLabel} resources do not accept URI fragments.`
        )
    }
    const queryIdx = uri.indexOf('?')
    if (queryIdx === -1) return new URLSearchParams()
    const params = new URLSearchParams(uri.slice(queryIdx + 1))
    const seenKeys = new Set<string>()
    for (const key of params.keys()) {
        if (!allowedKeys.has(key)) {
            const hint = unknownKeyHint !== undefined ? unknownKeyHint(key) : ''
            const supportedSuffix =
                allowedKeys.size > 0
                    ? ` Supported parameters: ${Array.from(allowedKeys).join(', ')}.`
                    : ' Query parameters are not supported.'
            throw new ProtocolError(
                ProtocolErrorCode.InvalidParams,
                `Unknown '${sanitizeDisplayIdentifier(key, 64)}' query parameter for ${resourceLabel}.${hint}${supportedSuffix}`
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
 * Strictly parse `?pin_session=true|false` from a resource URI, rejecting URI fragments (`#`),
 * unknown keys, duplicates, or non-boolean values with `ProtocolErrorCode.InvalidParams`
 * (via `parseAllowedResourceQuery`). Defaults to `true`.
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
