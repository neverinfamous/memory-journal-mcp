/**
 * Repo Map — Compact Markdown Tree Renderer
 *
 * [INTENT] Renders bounded repo trees with single-block `<untrusted_remote_content>`
 * fencing, directory counts, single-pass git recency, live SQLite `entry_anchors`,
 * curated/header labels, and `code-map.md` section discovery (~400-900 tokens default).
 */

import { markUntrustedContent } from '../../../utils/security-utils.js'
import { fenceUntrustedInline, sanitizeDisplayIdentifier } from '../fencing-helpers.js'
import type {
    CodeMapSummary,
    RepoMapNode,
    RepoMapRenderInput,
} from './types.js'

const HEADER_SAFE_RE = /[\r\n\u2028\u2029\p{Cc}]+/gu
const PREFERRED_DRILL_DIRS = new Set(['src', 'app', 'apps', 'packages', 'lib', 'workers'])

function selectDrillTarget(nodes: readonly RepoMapNode[], relSubpath: string): string {
    const dirs = nodes.filter((node) => node.isDirectory)
    const preferred = dirs.find((node) => PREFERRED_DRILL_DIRS.has(node.name.toLowerCase()))
    if (preferred !== undefined) return preferred.relPath
    const nonHidden = dirs.find((node) => !node.name.startsWith('.'))
    if (nonHidden !== undefined) return nonHidden.relPath
    const firstDir = dirs[0]
    if (firstDir !== undefined) return firstDir.relPath
    return relSubpath || 'src'
}

function sliceSurrogateSafe(text: string, maxUnits: number): string {
    if (maxUnits <= 0) return ''
    if (text.length <= maxUnits) return text
    let end = maxUnits
    const prev = text.charCodeAt(end - 1)
    if (prev >= 0xd800 && prev <= 0xdbff) {
        end -= 1
    }
    return text.slice(0, end)
}

function sanitizeInlineFragment(raw: string, maxLen = 80): string {
    const cleaned = raw.replace(HEADER_SAFE_RE, ' ').replace(/\s+/g, ' ').trim()
    return sliceSurrogateSafe(cleaned, maxLen)
}

function formatShortDate(isoDate: string): string {
    return isoDate.length >= 10 ? isoDate.slice(5, 10) : isoDate
}

function buildNodeMetadata(node: RepoMapNode, input: RepoMapRenderInput): string {
    const parts: string[] = []
    if (node.isDirectory) {
        parts.push(`${String(node.fileCount)} ${node.fileCount === 1 ? 'file' : 'files'}`)
        const dirDate = input.gitRecency?.byDirDate.get(node.relPath)
        if (dirDate !== undefined) parts.push(dirDate)
    } else {
        const gitInfo = input.gitRecency?.byFile.get(node.relPath)
        if (gitInfo !== undefined) {
            parts.push(`${gitInfo.sha} ${formatShortDate(gitInfo.date)}`)
        }
    }

    const anchorInfo = input.anchors?.byPath.get(node.relPath)
    if (anchorInfo !== undefined && anchorInfo.totalCount > 0) {
        const idHint =
            anchorInfo.recentIds.length > 0
                ? ` ${anchorInfo.recentIds.map((id) => `#${String(id)}`).join(', ')}`
                : ''
        const staleTag = anchorInfo.staleCount > 0 ? ` (${String(anchorInfo.staleCount)} stale)` : ''
        parts.push(`📌 ${String(anchorInfo.totalCount)}${idHint}${staleTag}`)
    }

    return parts.length > 0 ? ` (${parts.join(' · ')})` : ''
}

interface TreeRenderState {
    lines: string[]
    renderedRows: number
    omittedRows: number
}

function countSubtreeNodes(node: RepoMapNode): number {
    let total = 1
    for (const child of node.children) {
        total += countSubtreeNodes(child)
    }
    return total
}

function renderNodes(
    nodes: readonly RepoMapNode[],
    prefix: string,
    input: RepoMapRenderInput,
    state: TreeRenderState
): void {
    const maxEntries = input.options.maxEntries
    for (let i = 0; i < nodes.length; i++) {
        const node = nodes[i]
        if (node === undefined) continue
        if (state.renderedRows >= maxEntries) {
            state.omittedRows += countSubtreeNodes(node)
            continue
        }
        const isLast = i === nodes.length - 1
        const connector = isLast ? '└── ' : '├── '
        const displayName = node.isDirectory ? `${node.name}/` : node.name
        const meta = buildNodeMetadata(node, input)
        const comment = node.label !== null ? `  # ${node.label}` : ''
        state.lines.push(`${prefix}${connector}${displayName}${meta}${comment}`)
        state.renderedRows += 1
        if (node.children.length > 0) {
            const childPrefix = `${prefix}${isLast ? '    ' : '│   '}`
            renderNodes(node.children, childPrefix, input, state)
        }
    }
}

function renderCodeMapLine(codeMap: CodeMapSummary): string {
    const details: string[] = []
    if (codeMap.lastUpdated !== null) {
        const safeUpdated = sanitizeInlineFragment(codeMap.lastUpdated, 40)
        if (safeUpdated !== '') {
            details.push(`updated ${safeUpdated}`)
        }
    }
    if (codeMap.sections.length > 0) {
        const safeSections = codeMap.sections
            .map((s) => sanitizeInlineFragment(s, 40))
            .filter(Boolean)
            .join(', ')
        if (safeSections !== '') {
            details.push(`sections: ${safeSections}`)
        }
    }
    const suffix = details.length > 0 ? ` (${fenceUntrustedInline(details.join(' · '))})` : ''
    return `Code map: \`${codeMap.relPath}\`${suffix}`
}

export function renderRepoMapMarkdown(input: RepoMapRenderInput): string {
    const ws = sanitizeDisplayIdentifier(input.workspaceId)
    const scopeLabel =
        input.scan.relSubpath !== ''
            ? sanitizeDisplayIdentifier(input.scan.relSubpath)
            : 'root'

    const state: TreeRenderState = {
        lines: [],
        renderedRows: 0,
        omittedRows: 0,
    }
    renderNodes(input.scan.nodes, '', input, state)

    const truncSuffix = input.scan.walkTruncated ? '+' : ''
    const headerStats = [
        `depth ${String(input.options.depth)}`,
        `${String(state.renderedRows)} rows`,
        `${String(input.scan.totalFiles)}${truncSuffix} files`,
    ]
    const out: string[] = [`# Repo Map · ${ws} · ${scopeLabel} (${headerStats.join(' · ')})`]

    if (input.scan.codeMap !== null) {
        out.push(renderCodeMapLine(input.scan.codeMap))
    }

    const metaParts: string[] = []
    if (input.anchors !== null && (input.anchors.totalActive > 0 || input.anchors.totalStale > 0)) {
        const stalePart =
            input.anchors.totalStale > 0 ? `, ${String(input.anchors.totalStale)} stale` : ''
        metaParts.push(
            `Anchors: ${String(input.anchors.totalActive)} active${stalePart} across ${String(input.anchors.distinctPaths)} paths`
        )
    }
    if (input.scan.staticLabelSource !== null) {
        const fallbackNote = input.scan.headerLabelsUsed > 0 ? ' + header fallback' : ''
        metaParts.push(`Labels: ${input.scan.staticLabelSource}${fallbackNote}`)
    } else if (input.scan.headerLabelsUsed > 0) {
        metaParts.push('Labels: header fallback')
    }
    if (input.options.includeGit && input.gitRecency?.gitAvailable === false) {
        metaParts.push('Git: unavailable')
    }
    if (metaParts.length > 0) {
        out.push(metaParts.join(' · '))
    }

    if (state.lines.length === 0) {
        out.push('', '_No visible non-ignored files found in target directory._')
    } else {
        if (state.omittedRows > 0) {
            state.lines.push(
                `... (+${String(state.omittedRows)} omitted at max_entries=${String(input.options.maxEntries)})`
            )
        }
        // [INTENT] Single block fence around the entire filesystem/label/git tree saves ~121 chars/row nonce-fenced (~55 chars static fallback).
        out.push('', markUntrustedContent(state.lines.join('\n')))
    }

    const drillTarget = selectDrillTarget(input.scan.nodes, input.scan.relSubpath)
    const boundedDrillTarget = /^[A-Za-z0-9._/-]{1,64}$/.test(drillTarget)
        ? drillTarget
        : /^[A-Za-z0-9._/-]{1,64}$/.test(input.scan.relSubpath)
          ? input.scan.relSubpath
          : null
    const drillUri =
        boundedDrillTarget !== null
            ? `memory://repo-map/${ws}?path=${encodeURIComponent(boundedDrillTarget).replace(/%2F/g, '/')}&depth=2`
            : `memory://repo-map/${ws}?depth=2`
    out.push('', `Drill down: \`${drillUri}\` · Graph: \`memory://graph/${ws}\``)
    return out.join('\n')
}
