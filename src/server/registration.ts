/**
 * MCP Server Registration Helpers
 *
 * Handles resource and prompt registration with the MCP SDK.
 */

import type { McpServer } from '@modelcontextprotocol/server'
import { ResourceTemplate } from '@modelcontextprotocol/server'

import type { ServerRuntime } from '../utils/maintenance-lock.js'
import {
    attachResourceQueryHandler,
    createAuditedResourceCallback,
} from './resource-query-registration.js'

export { registerPrompts, type PromptDefinition } from './registration-prompts.js'

/** Raw resource definition from getResources() */
export interface ResourceDefinition {
    uri: string
    name: string
    title?: string
    description?: string
    mimeType?: string
    icons?: { src: string; mimeType?: string; sizes?: string[] }[]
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
}

/** Callback that reads a resource by URI and returns structured content. */
export type ResourceReadHandler = (
    uri: URL,
    mimeType: string
) => Promise<{
    contents: {
        uri: string
        mimeType: string
        text: string
        annotations?: Record<string, unknown>
    }[]
}>

const resourceTemplateCache = new Map<string, ResourceTemplate>()
const resourceMetaCache = new WeakMap<ResourceDefinition, Map<string, ResourceRegistrationMeta>>()

function getCachedResourceTemplate(uri: string): ResourceTemplate {
    let template = resourceTemplateCache.get(uri)
    if (template === undefined) {
        template = new ResourceTemplate(uri, { list: undefined })
        resourceTemplateCache.set(uri, template)
    }
    return template
}

interface ResourceRegistrationMeta {
    title?: string
    description: string
    mimeType: string
    icons?: ResourceDefinition['icons']
    annotations?: {
        audience?: ('user' | 'assistant')[]
        priority?: number
        lastModified?: string
    }
    cacheHint?: {
        ttlMs?: number
        cacheScope?: 'public' | 'private'
    }
    _meta?: Record<string, unknown>
}

// [INTENT] Maps cacheScope 'none' -> ttlMs: 0 and 'global' -> 'public' (else 'private') for MCP cacheHint while preserving raw annotation fields in _meta.
function buildResourceRegistrationMeta(
    resDef: ResourceDefinition,
    mimeType: string
): ResourceRegistrationMeta {
    let byMime = resourceMetaCache.get(resDef)
    const cached = byMime?.get(mimeType)
    if (cached !== undefined) return cached

    const rawAnn = resDef.annotations
    const specAnnotations: {
        audience?: ('user' | 'assistant')[]
        priority?: number
        lastModified?: string
    } = {}
    if (rawAnn?.audience !== undefined) specAnnotations.audience = rawAnn.audience
    if (rawAnn?.priority !== undefined) specAnnotations.priority = rawAnn.priority
    if (rawAnn?.lastModified !== undefined) specAnnotations.lastModified = rawAnn.lastModified
    const hasSpecAnnotations = Object.keys(specAnnotations).length > 0

    const customMeta: Record<string, unknown> = {}
    if (rawAnn?.autoRead !== undefined) customMeta['autoRead'] = rawAnn.autoRead
    if (rawAnn?.sessionInit !== undefined) customMeta['sessionInit'] = rawAnn.sessionInit
    if (rawAnn?.ttlMs !== undefined) customMeta['ttlMs'] = rawAnn.ttlMs
    if (rawAnn?.cacheScope !== undefined) customMeta['cacheScope'] = rawAnn.cacheScope
    const hasCustomMeta = Object.keys(customMeta).length > 0

    let cacheHint: { ttlMs?: number; cacheScope?: 'public' | 'private' } | undefined
    if (rawAnn?.ttlMs !== undefined || rawAnn?.cacheScope !== undefined) {
        const resolvedTtlMs = rawAnn.cacheScope === 'none' ? 0 : rawAnn.ttlMs
        cacheHint = {
            ...(resolvedTtlMs !== undefined ? { ttlMs: resolvedTtlMs } : {}),
            cacheScope: rawAnn.cacheScope === 'global' ? 'public' : 'private',
        }
    }

    const meta: ResourceRegistrationMeta = {
        ...(resDef.title !== undefined ? { title: resDef.title } : {}),
        description: resDef.description ?? '',
        mimeType,
        ...(resDef.icons ? { icons: resDef.icons } : {}),
        ...(hasSpecAnnotations ? { annotations: specAnnotations } : {}),
        ...(cacheHint !== undefined ? { cacheHint } : {}),
        ...(hasCustomMeta ? { _meta: customMeta } : {}),
    }
    if (byMime === undefined) {
        byMime = new Map<string, ResourceRegistrationMeta>()
        resourceMetaCache.set(resDef, byMime)
    }
    byMime.set(mimeType, meta)
    return meta
}

/**
 * Register all resources with the MCP server.
 *
 * Handles both static URIs and template URIs (containing `{variable}` patterns),
 * and wraps `resources/read` so `?query` parameters match base registrations cleanly.
 */
export function registerResources(
    server: McpServer,
    resources: ResourceDefinition[],
    handleResourceRead: ResourceReadHandler,
    runtime?: ServerRuntime
): void {
    for (const resDef of resources) {
        const mimeType = resDef.mimeType ?? 'application/json'
        const meta = buildResourceRegistrationMeta(resDef, mimeType)
        const readCallback = createAuditedResourceCallback(
            resDef,
            mimeType,
            handleResourceRead,
            runtime
        )

        if (resDef.uri.includes('{')) {
            server.registerResource(
                resDef.name,
                getCachedResourceTemplate(resDef.uri),
                meta,
                readCallback
            )
        } else {
            server.registerResource(resDef.name, resDef.uri, meta, readCallback)
        }
    }

    attachResourceQueryHandler(server, runtime)
}
