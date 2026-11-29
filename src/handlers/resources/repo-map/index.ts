/**
 * Memory Journal MCP Server - Repo Map Resource (`memory://repo-map`, `memory://repo-map/{+repo}`)
 *
 * [INTENT] Provides a live, read-only, token-budgeted repository file tree enriched with
 * directory file counts, single-pass cached git recency, live SQLite `entry_anchors`,
 * curated/header labels, and `code-map.md` section discovery for any registered or local repo.
 */

import * as fs from 'node:fs'
import * as path from 'node:path'
import { ProtocolError, ProtocolErrorCode } from '@modelcontextprotocol/server'

import { ICON_BRIEFING } from '../../../constants/icons.js'
import type { RepoMapAnchorSummary } from '../../../database/sqlite-adapter/repo-map-anchors.js'
import { logger } from '../../../utils/logger.js'
import { ASSISTANT_FOCUSED, withCacheHints, withPriority } from '../../../utils/resource-annotations.js'
import { parseCanonicalPositiveInt } from '../../../utils/safe-positive-int.js'
import { loadProjectRegistryFromConfig } from '../../../utils/workspace-resolver.js'
import {
    exactRegistryKey,
    isForbiddenProjectKey,
    sameWorkspaceScope,
    uniqueWorkspaceForProject,
} from '../../../utils/write-scope.js'
import { resolveToolHintName } from '../core/briefing/graph-pivots-section.js'
import { sanitizeDisplayIdentifier } from '../fencing-helpers.js'
import {
    getBaseUri,
    resourceWorkspace,
    safeDecodeUriSegment,
    type InternalResourceDef,
    type ResourceContext,
    type ResourceResult,
} from '../shared.js'
import { fetchGitRecencyAsync } from './git-recency.js'
import { hydrateNodeLabels, parseStaticTreeLabels } from './labels.js'
import { renderRepoMapMarkdown } from './renderer.js'
import { detectCodeMapSummary, resolveSafeSubpath, scanRepositoryTree } from './scanner.js'
import {
    DEFAULT_REPO_MAP_DEPTH,
    DEFAULT_REPO_MAP_MAX_ENTRIES,
    MAX_REPO_MAP_DEPTH,
    MAX_REPO_MAP_MAX_ENTRIES,
    MIN_REPO_MAP_DEPTH,
    MIN_REPO_MAP_MAX_ENTRIES,
    SCAN_CACHE_MAX_ENTRIES,
    SCAN_CACHE_TTL_MS,
    type GitRecencyResult,
    type RepoMapQueryOptions,
    type RepoMapScanResult,
} from './types.js'

interface CachedScanPayload {
    scan: RepoMapScanResult
    gitRecency: GitRecencyResult | null
    expiresAt: number
}

const scanCache = new Map<string, CachedScanPayload>()

/** Clear cached FS/git scans (primarily for tests). */
export function clearRepoMapCache(): void {
    scanCache.clear()
}

function getCachedScan(key: string): CachedScanPayload | undefined {
    const entry = scanCache.get(key)
    if (entry === undefined) return undefined
    if (Date.now() > entry.expiresAt) {
        scanCache.delete(key)
        return undefined
    }
    scanCache.delete(key)
    scanCache.set(key, entry)
    return entry
}

function setCachedScan(key: string, scan: RepoMapScanResult, gitRecency: GitRecencyResult | null): void {
    const now = Date.now()
    scanCache.delete(key)
    if (scanCache.size >= SCAN_CACHE_MAX_ENTRIES) {
        for (const [k, v] of scanCache) {
            if (now > v.expiresAt) scanCache.delete(k)
        }
        while (scanCache.size >= SCAN_CACHE_MAX_ENTRIES) {
            const oldest = scanCache.keys().next()
            if (oldest.done === true) break
            scanCache.delete(oldest.value)
        }
    }
    scanCache.set(key, { scan, gitRecency, expiresAt: now + SCAN_CACHE_TTL_MS })
}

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
            `Invalid '${key}' query parameter '${raw}': expected an integer between ${String(min)} and ${String(max)}.`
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
        `Invalid '${key}' query parameter '${raw}': expected 'true' or 'false'.`
    )
}

export function parseRepoMapQueryOptions(uri: string): RepoMapQueryOptions {
    const hashIdx = uri.indexOf('#')
    const withoutHash = hashIdx === -1 ? uri : uri.slice(0, hashIdx)
    const queryIdx = withoutHash.indexOf('?')
    if (queryIdx === -1) {
        return {
            subpath: undefined,
            depth: DEFAULT_REPO_MAP_DEPTH,
            maxEntries: DEFAULT_REPO_MAP_MAX_ENTRIES,
            includeGit: true,
            includeAnchors: true,
        }
    }
    const params = new URLSearchParams(withoutHash.slice(queryIdx + 1))
    const rawPath = params.get('path')
    if (rawPath !== null && rawPath.trim() === '') {
        throw new ProtocolError(
            ProtocolErrorCode.InvalidParams,
            "Invalid 'path' query parameter: expected a non-empty relative repository subpath."
        )
    }
    return {
        subpath: rawPath !== null ? rawPath.trim() : undefined,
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
    return context.runtime?.networkTransport === true ? {} : { repoPath: process.cwd() }
}

function resolveRepoMapTarget(
    context: ResourceContext,
    repo: string | undefined
): ResolvedRepoTarget {
    const registry = context.briefingConfig?.projectRegistry ?? loadProjectRegistryFromConfig()
    const hasRegistry = registry !== undefined && Object.keys(registry).length > 0

    if (repo === undefined || repo.trim() === '') {
        const ws = resourceWorkspace(context)
        if (ws === '*' || isForbiddenProjectKey(ws)) {
            throw new ProtocolError(
                ProtocolErrorCode.InvalidParams,
                ws === '*'
                    ? "Wildcard '*' is not supported for memory://repo-map. Specify a concrete repository name."
                    : `Invalid repository name '${ws}' for memory://repo-map.`
            )
        }
        const matched = exactRegistryKey(ws, registry)
        if (matched !== undefined && registry !== undefined) {
            const entry = registry[matched]
            return {
                workspaceId: matched,
                ...(entry?.project_number !== undefined ? { projectNumber: entry.project_number } : {}),
                ...(entry?.path !== undefined ? { repoPath: entry.path } : {}),
            }
        }
        return { workspaceId: ws, ...localCwdPath(context) }
    }

    const trimmed = repo.trim()
    if (trimmed === '*' || isForbiddenProjectKey(trimmed)) {
        throw new ProtocolError(
            ProtocolErrorCode.InvalidParams,
            trimmed === '*'
                ? "Wildcard '*' is not supported for memory://repo-map/{+repo}. Specify a concrete repository name."
                : `Invalid repository name '${trimmed}' for memory://repo-map/{+repo}.`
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
        return {
            workspaceId: matched,
            ...(entry?.project_number !== undefined ? { projectNumber: entry.project_number } : {}),
            ...(entry?.path !== undefined ? { repoPath: entry.path } : {}),
        }
    }

    if (trimmed.toLowerCase() === 'default') {
        return { workspaceId: 'default', ...localCwdPath(context) }
    }

    const configuredDefaultWs = context.briefingConfig?.defaultWorkspaceId?.trim()
    if (
        configuredDefaultWs !== undefined &&
        !isForbiddenProjectKey(configuredDefaultWs) &&
        sameWorkspaceScope(configuredDefaultWs, trimmed, registry)
    ) {
        return { workspaceId: configuredDefaultWs, ...localCwdPath(context) }
    }

    if (
        context.runtime?.networkTransport !== true &&
        !hasRegistry &&
        path.basename(process.cwd()).toLowerCase() === trimmed.toLowerCase()
    ) {
        return { workspaceId: trimmed, ...localCwdPath(context) }
    }

    return { workspaceId: trimmed, unresolvedRepo: trimmed }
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

export interface GenerateRepoMapParams {
    workspaceId: string
    repoPath: string
    options: RepoMapQueryOptions
    anchors: RepoMapAnchorSummary | null
    skipCache?: boolean | undefined
}

export async function generateRepoMapMarkdown(params: GenerateRepoMapParams): Promise<string> {
    let canonicalRoot: string
    try {
        const stat = fs.statSync(params.repoPath)
        if (!stat.isDirectory()) {
            throw new ProtocolError(
                ProtocolErrorCode.InvalidParams,
                `Repository path for '${sanitizeDisplayIdentifier(params.workspaceId)}' is not a directory.`
            )
        }
        canonicalRoot = fs.realpathSync.native(params.repoPath)
    } catch (error) {
        if (error instanceof ProtocolError) throw error
        throw new ProtocolError(
            ProtocolErrorCode.InvalidParams,
            `Repository path for '${sanitizeDisplayIdentifier(params.workspaceId)}' is inaccessible.`
        )
    }

    const sub = resolveSafeSubpath(canonicalRoot, params.options.subpath)
    if (!sub.ok) {
        throw new ProtocolError(ProtocolErrorCode.InvalidParams, sub.error)
    }

    const rootKey = process.platform === 'win32' ? canonicalRoot.toLowerCase() : canonicalRoot
    const cacheKey = `${rootKey}\0${sub.relPosix}\0${String(params.options.depth)}\0${String(params.options.includeGit)}`
    const cached = params.skipCache === true ? undefined : getCachedScan(cacheKey)

    let scan: RepoMapScanResult
    let gitRecency: GitRecencyResult | null

    if (cached !== undefined) {
        scan = cached.scan
        gitRecency = cached.gitRecency
    } else {
        const gitPromise = params.options.includeGit
            ? fetchGitRecencyAsync(canonicalRoot)
            : Promise.resolve(null)
        const tree = scanRepositoryTree(sub.targetDir, sub.relPosix, params.options.depth, canonicalRoot)
        const { labels: staticLabels, source: staticLabelSource } = parseStaticTreeLabels(canonicalRoot)
        const headerLabelsUsed = hydrateNodeLabels(canonicalRoot, tree.nodes, staticLabels)
        const codeMap = detectCodeMapSummary(canonicalRoot)
        scan = {
            canonicalRoot,
            relSubpath: sub.relPosix,
            nodes: tree.nodes,
            totalFiles: tree.totalFiles,
            walkTruncated: tree.walkTruncated,
            codeMap,
            staticLabelSource,
            headerLabelsUsed,
        }
        gitRecency = await gitPromise
        if (params.skipCache !== true) {
            setCachedScan(cacheKey, scan, gitRecency)
        }
    }

    return renderRepoMapMarkdown({
        workspaceId: params.workspaceId,
        scan,
        options: params.options,
        gitRecency,
        anchors: params.options.includeAnchors ? params.anchors : null,
    })
}

export async function buildRepoMapResourceMarkdown(
    uri: string,
    context: ResourceContext,
    repo: string | undefined
): Promise<string> {
    const options = parseRepoMapQueryOptions(uri)
    const target = resolveRepoMapTarget(context, repo)

    if (target.unresolvedRepo !== undefined) {
        const safeRepo = sanitizeDisplayIdentifier(target.unresolvedRepo)
        const listHint = resolveToolHintName(
            context.filterConfig,
            'list_projects',
            'mj.admin.listProjects'
        )
        return `# Repo Map · ${safeRepo} · unresolved\n'${safeRepo}' is not a registered project. Use \`${listHint}\` (or register its path in \`PROJECT_REGISTRY\`) to inspect it, then re-read \`memory://repo-map/{repo}\`.`
    }

    if (target.repoPath === undefined || target.repoPath.trim() === '') {
        const safeWs = sanitizeDisplayIdentifier(target.workspaceId)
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
            SCAN_CACHE_TTL_MS,
            'session',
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
                'Live, read-only file tree with directory counts, single-pass cached git recency, SQLite entry anchors, curated/header labels, and code-map discovery. Query: ?path=<dir>&depth=1-4&max_entries=1-250&include_git=true|false&include_anchors=true|false.',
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
