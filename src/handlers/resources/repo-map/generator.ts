/**
 * Repo Map — Core Markdown Generator (decoupled from MCP resource/tool-filter registries
 * so CLI commands avoid pulling in heavy tool-filter or token-estimator graphs).
 */

import * as fs from 'node:fs'
import * as path from 'node:path'
import { ProtocolError, ProtocolErrorCode } from '@modelcontextprotocol/server'

import type { RepoMapAnchorSummary } from '../../../database/sqlite-adapter/repo-map-anchors.js'
import { hasUncOrWinDevicePrefix } from '../../../utils/path-safety.js'
import { assertSafeDirectoryPathAsync } from '../../../utils/path-safety-async.js'
import { assertOperatorPathNotSymlinkEscapeAsync } from '../../../utils/operator-path-safety.js'
import { sanitizeDisplayIdentifier } from '../fencing-helpers.js'
import { fetchGitRecencyAsync } from './git-recency.js'
import {
    getCachedGitRecency,
    getCachedScan,
    getCachedStaticRoot,
    getOrCreateInflightGitRecency,
    setCachedGitRecency,
    setCachedScan,
    setCachedStaticRoot,
} from './cache.js'
import { hydrateNodeLabelsAsync, parseStaticTreeLabelsAsync } from './labels.js'
import { renderRepoMapMarkdown } from './renderer.js'
import {
    detectCodeMapSummaryAsync,
    resolveSafeSubpathAsync,
    scanRepositoryTreeAsync,
} from './async-scanner.js'
import type {
    CodeMapSummary,
    GitRecencyResult,
    RepoMapQueryOptions,
    RepoMapScanResult,
} from './types.js'

export interface GenerateRepoMapParams {
    workspaceId: string
    repoPath: string
    options: RepoMapQueryOptions
    anchors: RepoMapAnchorSummary | null
    skipCache?: boolean | undefined
    allowedIoRoots?: string[] | undefined
    enforceAllowedRoots?: boolean | undefined
}

async function resolveStaticRootMetadata(
    rootKey: string,
    canonicalRoot: string,
    skipCache: boolean
): Promise<{
    staticLabels: Map<string, string>
    staticLabelSource: string | null
    codeMap: CodeMapSummary | null
}> {
    const cachedStatic = skipCache ? undefined : getCachedStaticRoot(rootKey)
    if (cachedStatic !== undefined) {
        return {
            staticLabels: cachedStatic.staticLabels,
            staticLabelSource: cachedStatic.staticLabelSource,
            codeMap: cachedStatic.codeMap,
        }
    }
    const [parsedStatic, codeMap] = await Promise.all([
        parseStaticTreeLabelsAsync(canonicalRoot),
        detectCodeMapSummaryAsync(canonicalRoot),
    ])
    if (!skipCache) {
        setCachedStaticRoot(rootKey, parsedStatic.labels, parsedStatic.source, codeMap)
    }
    return {
        staticLabels: parsedStatic.labels,
        staticLabelSource: parsedStatic.source,
        codeMap,
    }
}

async function resolveGitRecencyCached(
    rootKey: string,
    canonicalRoot: string,
    includeGit: boolean,
    skipCache: boolean,
    allowedIoRoots?: readonly string[]
): Promise<GitRecencyResult | null> {
    if (!includeGit) return null
    if (!skipCache) {
        const cached = getCachedGitRecency(rootKey)
        if (cached !== undefined) return cached.value
        const resolved = await getOrCreateInflightGitRecency(rootKey, () =>
            fetchGitRecencyAsync(canonicalRoot, allowedIoRoots)
        )
        setCachedGitRecency(rootKey, resolved)
        return resolved
    }
    return fetchGitRecencyAsync(canonicalRoot, allowedIoRoots)
}

async function validateRepoRootPathAsync(params: GenerateRepoMapParams): Promise<string> {
    const roots = params.allowedIoRoots ?? []
    // [BOUNDARY] Never self-authorize UNC/Win32 device paths when enforceAllowedRoots is false; require explicit allowedIoRoots membership.
    const safeRoots =
        params.enforceAllowedRoots === true
            ? [...roots]
            : hasUncOrWinDevicePrefix(params.repoPath, roots)
              ? [...roots]
              : [...roots, params.repoPath]
    try {
        if (params.enforceAllowedRoots === true && !path.isAbsolute(params.repoPath)) {
            throw new Error('Repository path must be absolute on network transports')
        }
        await assertSafeDirectoryPathAsync(params.repoPath, safeRoots)
        await assertOperatorPathNotSymlinkEscapeAsync(params.repoPath, roots, true)
    } catch {
        throw new ProtocolError(
            ProtocolErrorCode.InvalidParams,
            `Repository path for '${sanitizeDisplayIdentifier(params.workspaceId)}' failed path safety validation.`
        )
    }
    try {
        const stat = await fs.promises.stat(params.repoPath)
        if (!stat.isDirectory()) {
            throw new ProtocolError(
                ProtocolErrorCode.InvalidParams,
                `Repository path for '${sanitizeDisplayIdentifier(params.workspaceId)}' is not a directory.`
            )
        }
        return await fs.promises.realpath(params.repoPath)
    } catch (error) {
        if (error instanceof ProtocolError) throw error
        throw new ProtocolError(
            ProtocolErrorCode.InvalidParams,
            `Repository path for '${sanitizeDisplayIdentifier(params.workspaceId)}' is inaccessible.`
        )
    }
}

function buildAllowedRootsCacheKey(allowedIoRoots?: readonly string[]): string {
    if (allowedIoRoots === undefined || allowedIoRoots.length === 0) return ''
    const isWin = process.platform === 'win32'
    const normalized = allowedIoRoots
        .filter((r) => r.length > 0)
        .map((r) => {
            const unified = isWin ? r.replace(/\\/g, '/').toLowerCase() : r
            if (isWin && /^[a-z]:\/+$/i.test(unified)) return unified.slice(0, 3)
            return unified.replace(/\/+$/, '') || (isWin ? '' : '/')
        })
    return [...new Set(normalized)].sort().join('\x1f')
}

export async function generateRepoMapMarkdown(params: GenerateRepoMapParams): Promise<string> {
    const canonicalRoot = await validateRepoRootPathAsync(params)

    const sub = await resolveSafeSubpathAsync(canonicalRoot, params.options.subpath)
    if (!sub.ok) throw new ProtocolError(ProtocolErrorCode.InvalidParams, sub.error)

    const rootKey = process.platform === 'win32' ? canonicalRoot.toLowerCase() : canonicalRoot
    const rootsKey = buildAllowedRootsCacheKey(params.allowedIoRoots)
    // [BOUNDARY] Include normalized allowedIoRoots because .git gitdir: containment depends on caller IO roots.
    const gitCacheKey = `${rootKey}\0${rootsKey}`
    const cacheKey = `${rootKey}\0${sub.relPosix}\0${String(params.options.depth)}\0${rootsKey}`
    const skipCache = params.skipCache === true
    const cached = skipCache ? undefined : getCachedScan(cacheKey)

    let scan: RepoMapScanResult
    let gitRecency: GitRecencyResult | null
    if (cached !== undefined) {
        scan = cached.scan
        gitRecency = await resolveGitRecencyCached(
            gitCacheKey,
            canonicalRoot,
            params.options.includeGit,
            skipCache,
            params.allowedIoRoots
        )
    } else {
        const [scanSettled, gitSettled] = await Promise.allSettled([
            (async () => {
                const [treeRes, staticRes] = await Promise.all([
                    scanRepositoryTreeAsync(
                        sub.targetDir,
                        sub.relPosix,
                        params.options.depth,
                        canonicalRoot,
                        params.allowedIoRoots
                    ),
                    resolveStaticRootMetadata(rootKey, canonicalRoot, skipCache),
                ])
                const used = await hydrateNodeLabelsAsync(
                    canonicalRoot,
                    treeRes.nodes,
                    staticRes.staticLabels
                )
                return { tree: treeRes, staticRoot: staticRes, headerLabelsUsed: used }
            })(),
            resolveGitRecencyCached(
                gitCacheKey,
                canonicalRoot,
                params.options.includeGit,
                skipCache,
                params.allowedIoRoots
            ),
        ])
        if (scanSettled.status === 'rejected') throw scanSettled.reason
        if (gitSettled.status === 'rejected') throw gitSettled.reason
        const { tree, staticRoot, headerLabelsUsed } = scanSettled.value
        gitRecency = gitSettled.value
        scan = {
            canonicalRoot,
            relSubpath: sub.relPosix,
            nodes: tree.nodes,
            totalFiles: tree.totalFiles,
            walkTruncated: tree.walkTruncated,
            codeMap: staticRoot.codeMap,
            staticLabelSource: staticRoot.staticLabelSource,
            headerLabelsUsed,
        }
        if (!skipCache) setCachedScan(cacheKey, scan)
    }

    return renderRepoMapMarkdown({
        workspaceId: params.workspaceId,
        scan,
        options: params.options,
        gitRecency,
        anchors: params.options.includeAnchors ? params.anchors : null,
    })
}
