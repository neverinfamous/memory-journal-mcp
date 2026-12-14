/**
 * Memory Journal MCP Server - Resource Handlers
 *
 * Barrel file composing resource definitions from sub-modules.
 * Exports all MCP resources with annotations following MCP 2025-11-25 spec.
 */

import type { VectorSearchManager } from '../../vector/vector-search-manager/index.js'
import type { ToolFilterConfig } from '../../filtering/tool-filter.js'
import type { GitHubIntegration } from '../../github/github-integration/index.js'
import type { IDatabaseAdapter } from '../../database/core/interfaces.js'
import type { ServerRuntime } from '../../utils/maintenance-lock.js'
import { isRecord } from '../../utils/type-guards.js'
import { enforceAccessBoundary } from '../../auth/validation.js'

// Re-export shared types
export { getBaseUri } from './shared.js'
export type { ResourceContext, ResourceResult, InternalResourceDef } from './shared.js'

import { getCoreResourceDefinitions } from './core/index.js'
import { getDynamicGraphResourceDefinitions } from './graph.js'
import { getRepoMapResourceDefinitions, parseRepoMapQueryOptions } from './repo-map/index.js'
import { getGitHubResourceDefinitions } from './github.js'
import { getTemplateResourceDefinitions } from './templates.js'
import { getAgentContextResource, getAgentIdResource } from './core/agent-context.js'
import { enforceTeamResourceRbac, getTeamResourceDefinitions } from './team.js'
import { getHelpResourceDefinitions } from './help.js'
import { validateSubscriptionTemplateParam } from './help-schema-params.js'
import { getInsightResourceDefinitions } from './insights.js'
import { getStalenessResourceDefinitions } from './staleness.js'
import { getToolsCatalogResourceDefinitions } from './tools-catalog.js'
import {
    getBaseUri,
    parseAllowedResourceQuery,
    parsePinSessionOption,
    resourceWorkspace,
    type BriefingConfig,
    type InternalResourceDef,
    type ResourceContext,
    type ResourceResult,
} from './shared.js'
import { ProtocolError, ProtocolErrorCode } from '@modelcontextprotocol/server'
import { decodeResourceRepoSegment, hasRawUriTraversalSegments } from '../../audit/audit-line-parser.js'
import { ResourceNotFoundError, ValidationError } from '../../types/errors.js'
import { getAuditResourceDef } from '../../audit/index.js'
import { validateAuditResourceQueryParams } from '../../audit/audit-resource.js'
import { isForbiddenProjectKey } from '../../utils/project-registry-guards.js'
import { parseCanonicalPositiveInt } from '../../utils/safe-positive-int.js'
import { sanitizeScopeConfigForNetwork } from '../../utils/workspace-resolver.js'
import {
    hasInvalidRepoPathSegments,
    MAX_WORKSPACE_ID_LENGTH,
    PROJECT_KEY_CONTROL_CHAR_RE,
} from '../../utils/workspace-registry-paths.js'

const templateRegexCache = new Map<string, RegExp>()

function getTemplateRegex(uriTemplate: string): RegExp {
    let regex = templateRegexCache.get(uriTemplate)
    if (regex === undefined) {
        const escapedUri = uriTemplate.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
        const pattern = escapedUri.replace(
            /\\{([^}]+)\\}/g,
            (_match: string, paramName: string) => {
                const cleanParam = paramName.replace(/^\\?\+/, '')
                return cleanParam === 'repo' ? '(.+)' : '([^/]+)'
            }
        )
        regex = new RegExp(`^${pattern}$`)
        templateRegexCache.set(uriTemplate, regex)
    }
    return regex
}

interface IndexedResourceSet {
    all: InternalResourceDef[]
    exactMap: Map<string, InternalResourceDef>
    templates: InternalResourceDef[]
}

let cachedStaticResources: IndexedResourceSet | null = null
let cachedPublicResources: object[] | null = null
const runtimeResourcesCache = new WeakMap<ServerRuntime, IndexedResourceSet>()

function buildIndexedResourceSet(all: InternalResourceDef[]): IndexedResourceSet {
    const exactMap = new Map<string, InternalResourceDef>()
    const templates: InternalResourceDef[] = []
    for (const resource of all) {
        if (!exactMap.has(resource.uri)) exactMap.set(resource.uri, resource)
        if (resource.uri.includes('{')) templates.push(resource)
    }
    return { all, exactMap, templates }
}

/**
 * Get all resource definitions for MCP list
 */
export function getResources(): object[] {
    if (cachedPublicResources !== null) return cachedPublicResources
    const { all } = getAllResourceDefinitions()
    cachedPublicResources = all.map((r) => ({
        uri: r.uri,
        name: r.name,
        ...(r.title !== undefined ? { title: r.title } : {}),
        description: r.description,
        mimeType: r.mimeType,
        annotations: r.annotations,
        icons: r.icons,
        ...(r.capabilities !== undefined ? { capabilities: r.capabilities } : {}),
    }))
    return cachedPublicResources
}

/**
 * Check if a result is a ResourceResult with annotations
 */
function isResourceResult(result: unknown): result is ResourceResult {
    return isRecord(result) && result['data'] !== undefined
}

/**
 * Read a resource by URI - returns data and optional annotations/mimeType
 */
export async function readResource(
    uri: string,
    db: IDatabaseAdapter,
    vectorManager?: VectorSearchManager,
    filterConfig?: ToolFilterConfig | null,
    github?: GitHubIntegration | null,
    teamDb?: IDatabaseAdapter,
    briefingConfig?: BriefingConfig,
    runtime?: ServerRuntime,
    teamVectorManager?: VectorSearchManager
): Promise<{
    data: unknown
    mimeType?: string | undefined
    annotations?: { lastModified?: string | undefined } | undefined
}> {
    if (Buffer.byteLength(uri, 'utf8') > 8192) {
        throw new ProtocolError(
            ProtocolErrorCode.InvalidParams,
            'Resource URI exceeds maximum length of 8192 bytes'
        )
    }
    if (hasRawUriTraversalSegments(uri)) {
        enforceAccessBoundary(uri, 'resource', undefined, runtime?.auditLogger)
        throw new ProtocolError(
            ProtocolErrorCode.InvalidParams,
            'Invalid resource URI path segments'
        )
    }
    const { all: resources, exactMap, templates } = getAllResourceDefinitions(runtime)
    const safeBriefingConfig = sanitizeScopeConfigForNetwork(briefingConfig, runtime)
    const context = {
        db,
        teamDb,
        vectorManager,
        teamVectorManager,
        filterConfig,
        github,
        briefingConfig: safeBriefingConfig,
        rawUnfilteredProjectRegistry: briefingConfig?.projectRegistry,
        runtime,
        resourceCount: resources.length,
    }

    // Strip query parameters for matching, but pass full URI to handler
    const baseUri = getBaseUri(uri)

    // Check for exact match first (using base URI without query params)
    const exactMatch = exactMap.get(baseUri)
    if (exactMatch) {
        // Authorization Hook: Enforce scope if auth context exists
        enforceAccessBoundary(baseUri, 'resource', exactMatch.capabilities, runtime?.auditLogger)

        // Pass full URI (with query params) to handler so it can parse them
        const result = await Promise.resolve(exactMatch.handler(uri, context))
        if (isResourceResult(result)) {
            return {
                data: result.data,
                ...(result.mimeType !== undefined ? { mimeType: result.mimeType } : {}),
                annotations: result.annotations,
            }
        }
        return { data: result }
    }

    // Check for template matches (also use base URI)
    const templateMatch = templates.find((resource) => getTemplateRegex(resource.uri).test(baseUri))
    if (templateMatch !== undefined) {
        // Authorization Hook: Enforce scope if auth context exists
        enforceAccessBoundary(
            baseUri,
            'resource',
            templateMatch.capabilities,
            runtime?.auditLogger
        )

        const result = await Promise.resolve(templateMatch.handler(uri, context))
        if (isResourceResult(result)) {
            return {
                data: result.data,
                ...(result.mimeType !== undefined ? { mimeType: result.mimeType } : {}),
                annotations: result.annotations,
            }
        }
        return { data: result }
    }

    throw new ResourceNotFoundError('Resource', uri)
}

/**
 * Common hallucinated resource URIs mapped to their canonical equivalents.
 * Agents frequently prefix paths with 'journal/' or 'entries/' when the
 * actual URIs are flat (e.g., 'memory://recent', not 'memory://journal/recent').
 */
const RESOURCE_URI_ALIASES: Record<string, string> = {
    'memory://journal/recent': 'memory://recent',
    'memory://journal/briefing': 'memory://briefing',
    'memory://journal/repo-map': 'memory://repo-map',
    'memory://journal/graph': 'memory://graph',
    'memory://journal/agent-id': 'memory://agent-context/default',
    'memory://journal/agent-context': 'memory://agent-context/default',
    'memory://entries/recent': 'memory://recent',
    'memory://status': 'memory://health',
    'memory://server': 'memory://health',
    'memory://tools': 'memory://help',
    'memory://agent-id': 'memory://agent-context/default',
    'memory://agent-context': 'memory://agent-context/default',
}

/**
 * Generate alias resource definitions for common hallucinated URIs.
 * Each alias clones the canonical resource with the alias URI and
 * forwards the caller's URI to the canonical handler so bare aliases
 * resolve context without forcing `/default`.
 */
function generateResourceAliases(resources: InternalResourceDef[]): InternalResourceDef[] {
    const aliases: InternalResourceDef[] = []
    for (const [aliasUri, canonicalUri] of Object.entries(RESOURCE_URI_ALIASES)) {
        const canonical = resources.find((r) => {
            if (r.uri === canonicalUri) return true
            if (r.uri.includes('{')) {
                return getTemplateRegex(r.uri).test(canonicalUri)
            }
            return false
        })
        if (canonical !== undefined) {
            const aliasName =
                aliasUri === 'memory://agent-id'
                    ? 'Agent ID (alias)'
                    : `${canonical.name} (alias)`
            aliases.push({
                ...canonical,
                uri: aliasUri,
                name: aliasName,
                // Delegate to canonical handler with caller's URI so bare aliases resolve context without forcing `/default`
                handler: (uri, context) => canonical.handler(uri, context),
            })
        }
    }
    return aliases
}

/**
 * Get all resource definitions by composing sub-module definitions
 */
function getAllResourceDefinitions(runtime?: ServerRuntime): IndexedResourceSet {
    if (runtime !== undefined) {
        const cached = runtimeResourcesCache.get(runtime)
        if (cached !== undefined) return cached
    } else if (cachedStaticResources !== null) {
        return cachedStaticResources
    }

    const coreResources = [
        ...getCoreResourceDefinitions(),
        ...getDynamicGraphResourceDefinitions(),
        ...getRepoMapResourceDefinitions(),
        ...getGitHubResourceDefinitions(),
        ...getTemplateResourceDefinitions(),
        getAgentContextResource(),
        getAgentIdResource(),
        ...getTeamResourceDefinitions(),
        ...getHelpResourceDefinitions(),
        ...getInsightResourceDefinitions(),
        ...getStalenessResourceDefinitions(),
        ...getToolsCatalogResourceDefinitions(),
        // Audit resource — bound to the runtime's instance audit logger
        getAuditResourceDef(() => runtime?.auditLogger ?? null),
    ]
    const all = [...coreResources, ...generateResourceAliases(coreResources)]
    const indexed = buildIndexedResourceSet(all)
    if (runtime !== undefined) {
        runtimeResourcesCache.set(runtime, indexed)
    } else {
        cachedStaticResources = indexed
    }
    return indexed
}

const NUMERIC_SUBSCRIPTION_PARAMS = new Set(['number', 'issue_number', 'pr_number', 'project_number'])
const SUB_AGENT_CTX_QUERY_KEYS = new Set(['session_id', 'pin_session'])
const SUB_GRAPH_QUERY_KEYS = new Set(['days', 'limit'])
const EMPTY_SUB_QUERY_KEYS = new Set<string>()

function validateSubscriptionTemplateMatch(uriTemplate: string, match: RegExpExecArray): void {
    const paramNames = Array.from(uriTemplate.matchAll(/\{([^}]+)\}/g), (m) =>
        (m[1] ?? '').replace(/^\+/, '')
    )
    for (let idx = 0; idx < paramNames.length; idx += 1) {
        const paramName = paramNames[idx] ?? ''
        const rawGroup = match[idx + 1]
        const decoded = decodeResourceRepoSegment(rawGroup)
        if (
            decoded === null ||
            decoded === undefined ||
            decoded.length > MAX_WORKSPACE_ID_LENGTH ||
            PROJECT_KEY_CONTROL_CHAR_RE.test(decoded) ||
            isForbiddenProjectKey(decoded)
        ) {
            throw new ProtocolError(ProtocolErrorCode.InvalidParams, 'Invalid resource subscription URI parameter')
        }
        if (paramName === 'repo' && (decoded.trim() === '*' || hasInvalidRepoPathSegments(decoded))) {
            throw new ProtocolError(ProtocolErrorCode.InvalidParams, 'Invalid repository path in resource subscription URI')
        }
        validateSubscriptionTemplateParam(uriTemplate, paramName, decoded)
        if (
            NUMERIC_SUBSCRIPTION_PARAMS.has(paramName) &&
            (rawGroup === undefined ||
                !/^[1-9]\d*$/.test(rawGroup) ||
                parseCanonicalPositiveInt(rawGroup) === undefined)
        ) {
            throw new ProtocolError(ProtocolErrorCode.InvalidParams, `Invalid numeric '${paramName}' in resource subscription URI`)
        }
    }
}

function validateSubscriptionQueryParams(uri: string, baseUri: string): void {
    if (
        (baseUri === 'memory://help' || baseUri.startsWith('memory://help/') || baseUri === 'memory://tools') &&
        (uri.includes('?') || uri.includes('#'))
    ) {
        throw new ProtocolError(
            ProtocolErrorCode.InvalidParams,
            'memory://help resources do not accept query parameters or fragments'
        )
    }
    if (!uri.includes('?')) return
    if (baseUri === 'memory://briefing' || baseUri === 'memory://journal/briefing' || baseUri.startsWith('memory://briefing/')) {
        parsePinSessionOption(uri)
        return
    }
    if (
        baseUri === 'memory://agent-context' ||
        baseUri === 'memory://agent-id' ||
        baseUri === 'memory://journal/agent-context' ||
        baseUri === 'memory://journal/agent-id' ||
        baseUri.startsWith('memory://agent-context/') ||
        baseUri.startsWith('memory://agent-id/')
    ) {
        parsePinSessionOption(uri, SUB_AGENT_CTX_QUERY_KEYS, 'memory://agent-context')
        return
    }
    if (baseUri === 'memory://graph' || baseUri === 'memory://journal/graph' || baseUri.startsWith('memory://graph/')) {
        const p = parseAllowedResourceQuery(uri, SUB_GRAPH_QUERY_KEYS, 'memory://graph')
        const rawDays = p.get('days')
        const rawLimit = p.get('limit')
        if (rawDays !== null) {
            const d = parseCanonicalPositiveInt(rawDays)
            if (d === undefined || d < 1 || d > 90) throw new ProtocolError(ProtocolErrorCode.InvalidParams, "Invalid 'days' query parameter for memory://graph")
        }
        if (rawLimit !== null) {
            const l = parseCanonicalPositiveInt(rawLimit)
            if (l === undefined || l < 1 || l > 100) throw new ProtocolError(ProtocolErrorCode.InvalidParams, "Invalid 'limit' query parameter for memory://graph")
        }
        return
    }
    if (baseUri === 'memory://repo-map' || baseUri === 'memory://journal/repo-map' || baseUri.startsWith('memory://repo-map/')) {
        parseRepoMapQueryOptions(uri)
        return
    }
    if (baseUri === 'memory://audit') {
        try {
            validateAuditResourceQueryParams(uri)
        } catch (err: unknown) {
            if (err instanceof ValidationError) {
                throw new ProtocolError(ProtocolErrorCode.InvalidParams, err.message)
            }
            throw err
        }
        return
    }
    parseAllowedResourceQuery(uri, EMPTY_SUB_QUERY_KEYS, baseUri)
}

/**
 * Validates whether the current request is authorized to subscribe to a resource.
 * Throws an error if the URI is not found or the user lacks the required scope.
 */
export function validateResourceSubscription(
    uri: string,
    runtime?: ServerRuntime,
    teamDb?: IDatabaseAdapter,
    briefingConfig?: BriefingConfig
): void {
    if (Buffer.byteLength(uri, 'utf8') > 8192) {
        throw new ProtocolError(
            ProtocolErrorCode.InvalidParams,
            'Resource URI exceeds maximum length of 8192 bytes'
        )
    }
    if (hasRawUriTraversalSegments(uri)) {
        enforceAccessBoundary(uri, 'resource', undefined, runtime?.auditLogger)
        throw new ProtocolError(
            ProtocolErrorCode.InvalidParams,
            'Invalid resource URI path segments'
        )
    }
    const { exactMap, templates } = getAllResourceDefinitions(runtime)
    const baseUri = getBaseUri(uri)

    const checkTeamSubscriptionRbac = (capabilities: InternalResourceDef['capabilities']): void => {
        if (capabilities?.requiresTeamScope !== true || teamDb === undefined) return
        const subCtx: ResourceContext = {
            db: teamDb,
            teamDb,
            ...(briefingConfig !== undefined ? { briefingConfig } : {}),
            ...(runtime !== undefined ? { runtime } : {}),
        }
        enforceTeamResourceRbac(subCtx, resourceWorkspace(subCtx))
    }

    const exactMatch = exactMap.get(baseUri)
    if (exactMatch) {
        enforceAccessBoundary(baseUri, 'resource', exactMatch.capabilities, runtime?.auditLogger)
        checkTeamSubscriptionRbac(exactMatch.capabilities)
        validateSubscriptionQueryParams(uri, baseUri)
        return
    }

    // Check for template matches
    for (const resource of templates) {
        const match = getTemplateRegex(resource.uri).exec(baseUri)
        if (match !== null) {
            enforceAccessBoundary(
                baseUri,
                'resource',
                resource.capabilities,
                runtime?.auditLogger
            )
            checkTeamSubscriptionRbac(resource.capabilities)
            validateSubscriptionTemplateMatch(resource.uri, match)
            validateSubscriptionQueryParams(uri, baseUri)
            return
        }
    }

    throw new ResourceNotFoundError('Resource', uri)
}
