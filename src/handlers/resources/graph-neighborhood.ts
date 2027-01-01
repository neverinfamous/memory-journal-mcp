/**
 * memory://graph neighborhood renderer.
 *
 * [INTENT] The briefing only carries one-hop pointers; this resource is the lazily-read
 * "relevant slice of the whole graph": the newest edges touching recent entries, with
 * short fenced labels and link degrees, so agents can move between journal, git and graph
 * without pulling full entry content (~400-800 tokens at defaults).
 */

import { ProtocolError, ProtocolErrorCode } from '@modelcontextprotocol/server'
import {
    isoDaysAgo,
    type RecentNeighborhood,
} from '../../database/sqlite-adapter/graph-pivots.js'
import { isFilterEffectivelyReadOnly } from '../../filtering/tool-filter.js'
import { logger } from '../../utils/logger.js'
import { parseCanonicalPositiveInt } from '../../utils/safe-positive-int.js'
import { fenceNonCanonicalRefOrKey, markUntrustedContent } from '../../utils/security-utils.js'
import { filterRegistryForNetworkTransport } from '../../utils/project-registry-guards.js'
import {
    isEffectiveNetworkTransport,
    loadProjectRegistryFromConfig,
    sanitizeScopeConfigForNetwork,
} from '../../utils/workspace-resolver.js'
import {
    exactRegistryKey,
    hasInvalidRepoPathSegments,
    isForbiddenProjectKey,
    sameWorkspaceScope,
    uniqueWorkspaceForProject,
} from '../../utils/write-scope.js'
import {
    previewLabelText,
    resolveToolHintName,
} from './core/briefing/graph-pivots-section.js'
import { resolveHintCodemodeAccess } from './core/instructions.js'
import { sanitizeDisplayIdentifier } from './fencing-helpers.js'
import { parseAllowedResourceQuery, resourceWorkspace, type ResourceContext } from './shared.js'

const DEFAULT_DAYS = 14
const MAX_DAYS = 90
/** ~600 tokens at defaults (edges cap nodes at ≤ 2× limit). */
const DEFAULT_EDGE_LIMIT = 15
const MAX_EDGE_LIMIT = 100
const MAX_UNLINKED_IDS = 20
const ALLOWED_GRAPH_QUERY_KEYS = new Set(['days', 'limit'])

function readIntParam(
    params: URLSearchParams,
    key: string,
    fallback: number,
    min: number,
    max: number
): number {
    const raw = params.get(key)
    if (raw === null) return fallback
    const parsed = /^[1-9]\d*$/.test(raw) ? parseCanonicalPositiveInt(raw) : undefined
    if (parsed === undefined || parsed < min || parsed > max) {
        throw new ProtocolError(
            ProtocolErrorCode.InvalidParams,
            `Invalid '${key}' query parameter for memory://graph: expected integer ${String(min)}-${String(max)}.`
        )
    }
    return parsed
}

function resolveGraphWorkspace(
    context: ResourceContext,
    repo: string | undefined
): { ws: string; unresolvedRepo?: string } {
    if (repo === undefined) return { ws: resourceWorkspace(context) }
    const trimmed = repo.trim()
    if (
        repo.length > 255 ||
        trimmed === '*' ||
        isForbiddenProjectKey(repo) ||
        hasInvalidRepoPathSegments(repo)
    ) {
        throw new ProtocolError(
            ProtocolErrorCode.InvalidParams,
            trimmed === '*'
                ? "Wildcard '*' is not supported for memory://graph/{+repo}. Specify a concrete repository name."
                : repo.length > 255
                  ? 'Repository name exceeds maximum length of 255 characters for memory://graph/{+repo}.'
                  : `Invalid repository name '${sanitizeDisplayIdentifier(trimmed, 64)}' for memory://graph/{+repo}.`
        )
    }
    const isNetwork = isEffectiveNetworkTransport(context.runtime)
    const safeBriefingConfig = sanitizeScopeConfigForNetwork(context.briefingConfig, context.runtime)
    const registry = filterRegistryForNetworkTransport(
        safeBriefingConfig?.projectRegistry ??
            (isNetwork ? undefined : loadProjectRegistryFromConfig()),
        isNetwork,
        isNetwork ? (safeBriefingConfig?.allowedIoRoots ?? []) : safeBriefingConfig?.allowedIoRoots
    )
    const hasRegistry = registry !== undefined && Object.keys(registry).length > 0
    const numericTarget = /^#?(\d+)$/.exec(trimmed)
    const parsedNum =
        numericTarget?.[1] !== undefined ? parseCanonicalPositiveInt(numericTarget[1]) : undefined
    const matched =
        exactRegistryKey(trimmed, registry) ??
        (parsedNum !== undefined ? uniqueWorkspaceForProject(parsedNum, registry) : undefined)
    if (matched !== undefined) return { ws: matched }
    if (
        isNetwork &&
        (context.isRestrictedNetworkProjectSlug?.(trimmed) === true ||
            (parsedNum !== undefined &&
                context.isRestrictedNetworkProjectSlug?.(String(parsedNum)) === true))
    ) {
        return { ws: trimmed, unresolvedRepo: trimmed }
    }
    if (trimmed.toLowerCase() === 'default') return { ws: 'default' }
    const rawConfiguredWs = safeBriefingConfig?.defaultWorkspaceId
    const configuredDefaultWs = rawConfiguredWs?.trim()
    if (
        rawConfiguredWs !== undefined &&
        configuredDefaultWs !== undefined &&
        configuredDefaultWs !== '' &&
        !isForbiddenProjectKey(rawConfiguredWs) &&
        sameWorkspaceScope(configuredDefaultWs, trimmed, registry)
    ) {
        return { ws: configuredDefaultWs }
    }
    if (hasRegistry) {
        return { ws: trimmed, unresolvedRepo: trimmed }
    }
    return { ws: trimmed }
}

function renderNeighborhood(
    rawWs: string,
    days: number,
    hood: RecentNeighborhood,
    degrees: Map<number, number>,
    filterConfig: ResourceContext['filterConfig'],
    codemodeFullAccess: boolean
): string {
    // [BOUNDARY] Workspace ids can come from the request URI; constrain them before echoing.
    const ws = sanitizeDisplayIdentifier(rawWs, 255)
    const lines: string[] = [
        `# Graph neighborhood · ${ws} · last ${String(days)}d`,
        `${String(hood.nodes.length)} nodes · ${String(hood.edges.length)} edges (prioritized, newest first) · unlinked ${String(hood.unlinkedIds.length)}/${String(hood.recentEntries)} recent entries`,
    ]
    if (hood.edges.length > 0) {
        // [INTENT] One block fence around all node labels instead of ~121 chars nonce-fenced (~55 chars static fallback) per node.
        const nodeLines = hood.nodes.map((n) => {
            const degree = degrees.get(n.id)
            const degreeText = degree !== undefined ? ` ↔${String(degree)}` : ''
            return `- #${String(n.id)} ${n.entryType}${degreeText} ${n.timestamp.slice(5, 10)} — ${previewLabelText(n.content)}`
        })
        lines.push('', '## Nodes', markUntrustedContent(nodeLines.join('\n')))
        lines.push('', '## Edges')
        for (const e of hood.edges) {
            lines.push(`- #${String(e.from)} -${fenceNonCanonicalRefOrKey(e.type)}-> #${String(e.to)}`)
        }
    }
    if (hood.unlinkedIds.length > 0) {
        const shown = hood.unlinkedIds.slice(0, MAX_UNLINKED_IDS).map((id) => `#${String(id)}`)
        const more = hood.unlinkedIds.length > MAX_UNLINKED_IDS ? ` (+${String(hood.unlinkedIds.length - MAX_UNLINKED_IDS)} more)` : ''
        lines.push('', `## Unlinked (${String(days)}d)`, `${shown.join(' ')}${more}`)
    }
    const expandTool = resolveToolHintName(
        filterConfig,
        'visualize_relationships',
        'mj.relationships.visualizeRelationships({ entry_id, depth: 2 })',
        'visualize_relationships',
        codemodeFullAccess
    )
    const isReadonly = filterConfig ? isFilterEffectivelyReadOnly(filterConfig) : false
    const linkHint = isReadonly
        ? ''
        : resolveToolHintName(
              filterConfig,
              'link_entries',
              'mj.relationships.linkEntries(...)',
              'link_entries',
              codemodeFullAccess
          )
    const footerParts: string[] = []
    if (expandTool !== '') footerParts.push(`Expand: \`${expandTool}\``)
    if (linkHint !== '') footerParts.push(`Link: \`${linkHint}\``)
    const footerPrefix = footerParts.length > 0 ? `${footerParts.join(' · ')} ` : ''
    lines.push('', `${footerPrefix}(workspace_id: '${ws}')`)
    return lines.join('\n')
}

export function buildGraphNeighborhoodMarkdown(
    uri: string,
    context: ResourceContext,
    repo: string | undefined
): string {
    const queryParams = parseAllowedResourceQuery(uri, ALLOWED_GRAPH_QUERY_KEYS, 'memory://graph')
    const days = readIntParam(queryParams, 'days', DEFAULT_DAYS, 1, MAX_DAYS)
    const limit = readIntParam(queryParams, 'limit', DEFAULT_EDGE_LIMIT, 1, MAX_EDGE_LIMIT)
    const codemodeFullAccess = resolveHintCodemodeAccess(context)
    const { ws, unresolvedRepo } = resolveGraphWorkspace(context, repo)
    if (unresolvedRepo !== undefined) {
        const safeRepo = sanitizeDisplayIdentifier(unresolvedRepo, 255)
        const listHint = resolveToolHintName(
            context.filterConfig,
            'list_projects',
            'mj.admin.listProjects',
            'list_projects',
            codemodeFullAccess
        )
        const discoveryGuidance =
            listHint !== ''
                ? `Use ${listHint} (or the project registry) to find the correct repo`
                : 'Check the project registry to find the correct repo'
        return `# Graph neighborhood · ${safeRepo} · unresolved\n'${safeRepo}' is not a registered project. ${discoveryGuidance}, then re-read memory://graph/{repo}.`
    }
    const ctx: Partial<ResourceContext> | undefined = context
    const db = ctx?.db
    if (db === undefined || db === null || typeof db.getRecentNeighborhood !== 'function') {
        return `# Graph neighborhood\nGraph neighborhood queries are unavailable on this database adapter.`
    }
    let hood: RecentNeighborhood
    try {
        hood = db.getRecentNeighborhood(isoDaysAgo(days), limit, ws)
    } catch (error) {
        logger.warning('Graph neighborhood query failed (degraded)', {
            module: 'RESOURCES',
            operation: 'graph-neighborhood',
            error: error instanceof Error ? error.message : String(error),
        })
        return `# Graph neighborhood\nGraph neighborhood is temporarily unavailable (database query failed).`
    }
    let degrees = new Map<number, number>()
    if (typeof db.getRelationshipDegrees === 'function' && hood.nodes.length > 0) {
        try {
            degrees = db.getRelationshipDegrees(
                hood.nodes.map((n) => n.id),
                ws
            )
        } catch (error) {
            logger.warning('Graph neighborhood degree lookup failed (non-critical)', {
                module: 'RESOURCES',
                operation: 'graph-neighborhood-degrees',
                error: error instanceof Error ? error.message : String(error),
            })
        }
    }
    return renderNeighborhood(ws, days, hood, degrees, context.filterConfig, codemodeFullAccess)
}
