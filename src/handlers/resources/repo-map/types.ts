/**
 * Repo Map Resource — Shared Types & Bounds
 *
 * [INTENT] Centralizes strict traversal, cache, and rendering constants shared by
 * `memory://repo-map`, `memory://repo-map/{+repo}`, and the `admin repo-map` CLI.
 */

import type { RepoMapAnchorSummary } from '../../../database/sqlite-adapter/repo-map-anchors.js'

export const DEFAULT_REPO_MAP_DEPTH = 2
export const MIN_REPO_MAP_DEPTH = 1
export const MAX_REPO_MAP_DEPTH = 4

export const DEFAULT_REPO_MAP_MAX_ENTRIES = 120
export const MIN_REPO_MAP_MAX_ENTRIES = 1
export const MAX_REPO_MAP_MAX_ENTRIES = 250

export const MAX_WALK_ENTRIES = 5_000
export const MAX_HEADER_READS = 40
export const MAX_HEADER_BYTES = 1_024
export const MAX_LABEL_LEN = 72

export const SCAN_CACHE_TTL_MS = 60_000
export const SCAN_CACHE_MAX_ENTRIES = 32

export const CODE_MAP_CANDIDATES = [
    'test-server/code-map.md',
    'docs/code-map.md',
    'code-map.md',
] as const

export interface RepoMapQueryOptions {
    subpath: string | undefined
    depth: number
    maxEntries: number
    includeGit: boolean
    includeAnchors: boolean
}

export interface RepoMapNode {
    name: string
    relPath: string
    isDirectory: boolean
    fileCount: number
    children: RepoMapNode[]
    label: string | null
    labelSource: 'static' | 'header' | null
}

export interface GitRecencyEntry {
    sha: string
    date: string
}

export interface GitRecencyResult {
    gitAvailable: boolean
    byFile: Map<string, GitRecencyEntry>
    byDirDate: Map<string, string>
}

export interface CodeMapSummary {
    relPath: string
    lastUpdated: string | null
    sections: string[]
}

export interface RepoMapScanResult {
    canonicalRoot: string
    relSubpath: string
    nodes: RepoMapNode[]
    totalFiles: number
    walkTruncated: boolean
    codeMap: CodeMapSummary | null
    staticLabelSource: string | null
    headerLabelsUsed: number
}

export interface RepoMapRenderInput {
    workspaceId: string
    scan: RepoMapScanResult
    options: RepoMapQueryOptions
    gitRecency: GitRecencyResult | null
    anchors: RepoMapAnchorSummary | null
    repoHintPath?: string | undefined
}
