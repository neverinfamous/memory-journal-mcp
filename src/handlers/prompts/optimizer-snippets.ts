/**
 * Snippet and section builders for the optimize-journal prompt (database health stats, unverified entries, workflow body, and standards/scripts).
 */

import type { IDatabaseAdapter } from '../../database/core/interfaces.js'
import { logger } from '../../utils/logger.js'
import { createNullProtoRecord, isRecord } from '../../utils/type-guards.js'
import { escapeCell, sliceUntrustedInline } from '../resources/fencing-helpers.js'
import { fenceNonCanonicalRefOrKey } from '../../utils/untrusted-fencing.js'

const MAX_OPTIMIZER_LOOKBACK = 2000
const MAX_OPTIMIZER_ENTRY_CHARS = 1200
const MAX_OPTIMIZER_SNIPPET_CHARS = 60_000
const OPTIMIZER_SNIPPET_NEWLINE_RE = /[\r\n\u2028\u2029]+/g

function readCountMap(raw: unknown): Record<string, number> | undefined {
    if (!isRecord(raw)) return undefined
    const out = createNullProtoRecord<number>()
    for (const [k, v] of Object.entries(raw)) {
        if (typeof v === 'number') out[k] = v
    }
    return out
}

function formatRelationshipTypes(stats: Record<string, unknown>): string {
    const relSource =
        readCountMap(stats['relationshipBreakdown']) ?? readCountMap(stats['causalMetrics'])
    if (relSource === undefined) return ''
    const ref = relSource['references'] ?? 0
    const imp = relSource['implements'] ?? 0
    const evo = relSource['evolves_from'] ?? 0
    const res = relSource['resolved'] ?? relSource['resolves'] ?? 0
    const blk = relSource['blocked_by'] ?? 0
    const cau = relSource['caused'] ?? 0
    const cla = relSource['clarifies'] ?? 0
    const rsp = relSource['response_to'] ?? 0
    return `\n  - Relationship Types: ${String(ref)} references | ${String(imp)} implements | ${String(evo)} evolves_from | ${String(res)} resolved | ${String(blk)} blocked_by | ${String(cau)} caused | ${String(cla)} clarifies | ${String(rsp)} response_to`
}

function formatProjectBreakdown(stats: Record<string, unknown>): string {
    const breakdown = stats['projectBreakdown']
    if (!Array.isArray(breakdown)) return ''
    let text = '\n\n**Project Breakdown:**\n| Project Name | Project # | Entries |\n|---|---|---|\n'
    for (const item of breakdown) {
        if (!isRecord(item)) continue
        const pNum = typeof item['project_number'] === 'number' ? item['project_number'] : 0
        const count = typeof item['entry_count'] === 'number' ? item['entry_count'] : 0
        const rawName =
            typeof item['name'] === 'string' && item['name'] !== ''
                ? item['name']
                : `Project ${String(pNum)}`
        text += `| ${escapeCell(sliceUntrustedInline(rawName, 120))} | ${String(pNum)} | ${String(count)} |\n`
    }
    return text
}

function formatTopEntryTypes(stats: Record<string, unknown>): string {
    const entriesByType = readCountMap(stats['entriesByType'])
    if (entriesByType === undefined) return ''
    const types = Object.entries(entriesByType)
        .sort((a, b) => b[1] - a[1])
        .slice(0, 5)
        .map(([k, v]) => `${sliceUntrustedInline(k, 80)} (${String(v)})`)
        .join(', ')
    return `\n- Top Entry Types: ${types}`
}

/** Build the "Global Database Health" markdown block, or a placeholder if stats are unavailable. */
export function buildStatsSnippet(
    db: IDatabaseAdapter,
    workspaceId = '*',
    projectNumber?: number
): string {
    let statsSnippet = '_Could not fetch database statistics_'
    try {
        const stats = db.getStatistics(
            'week',
            undefined,
            undefined,
            projectNumber === undefined,
            workspaceId,
            projectNumber
        )
        const totalEntries =
            typeof stats['totalEntries'] === 'number' ? stats['totalEntries'] : 'Unknown'

        let totalRelationships: number | string = 'Unknown'
        let avgPerEntry: number | string = 'Unknown'
        let graphDensity = 'Unknown'
        const rc = stats['relationshipComplexity']
        if (isRecord(rc)) {
            totalRelationships =
                typeof rc['totalRelationships'] === 'number' ? rc['totalRelationships'] : 'Unknown'
            avgPerEntry = typeof rc['avgPerEntry'] === 'number' ? rc['avgPerEntry'] : 'Unknown'
            if (typeof rc['density'] === 'number') {
                graphDensity = (rc['density'] * 100).toFixed(2) + '%'
            }
        }

        let orphanCount: number | string = 'Unknown'
        let orphanDensity = 'Unknown'
        if (workspaceId === '*' && projectNumber !== undefined) {
            orphanCount = 'N/A (filtered by project_number)'
        } else {
            try {
                orphanCount = db.getOrphanCount(workspaceId)
                if (typeof totalEntries === 'number' && totalEntries > 0) {
                    orphanDensity = String(Math.round((orphanCount / totalEntries) * 100)) + '%'
                }
            } catch (orphanErr) {
                logger.debug('Failed to fetch orphan count for health snippet', { error: orphanErr })
            }
        }

        const projectBreakdownText = formatProjectBreakdown(stats)
        const causalMetricsText = formatRelationshipTypes(stats)
        const entryTypesText = formatTopEntryTypes(stats)

        const totalTags =
            typeof db.countTags === 'function'
                ? db.countTags(workspaceId, projectNumber)
                : typeof db.listTags === 'function'
                  ? db.listTags(workspaceId, projectNumber).length
                  : 0

        statsSnippet = `**Global Database Health & Relationship Graph Metrics:**
- Total Entries: ${String(totalEntries)}
- Total Unique Tags: ${String(totalTags)}
- Active Relationship Links: ${String(totalRelationships)} (Avg: ${String(avgPerEntry)}/entry | Density: ${graphDensity})${causalMetricsText}${entryTypesText}
- Orphans: ${String(orphanCount)} (${orphanDensity} density)${projectBreakdownText}`
    } catch (err) {
        logger.debug('Could not compute optimizer database health stats', {
            module: 'Optimizer',
            error: err instanceof Error ? err.message : String(err),
        })
    }
    return statsSnippet
}

// [INVARIANT] Docs/config commit-narrative entries intentionally record validationStatus: 'none'
// at the 0.25 baseline; exempt only that exact baseline so inflated 'none' scores or unverified
// non-commit entries still surface for verification.
function isUnverifiedEntry(entry: unknown): entry is Record<string, unknown> {
    if (!isRecord(entry)) return false
    const status = entry['validationStatus']
    const trust = entry['trustScore']
    if (typeof trust !== 'number' || !Number.isFinite(trust)) return true
    if (status === 'none') {
        const tags = entry['tags']
        const isCommitNarrative =
            entry['entryType'] === 'technical_note' &&
            Array.isArray(tags) &&
            tags.includes('commit-narrative')
        return !(isCommitNarrative && trust === 0.25)
    }
    if (status !== 'passed' && status !== 'failed') return true
    return status === 'failed' ? trust !== 0 : trust < 0.25 || trust > 1
}

function formatSnippetPrimitive(val: unknown): string {
    if (val === undefined) return 'undefined'
    if (val === null) return 'null'
    if (typeof val === 'number' || typeof val === 'boolean') return String(val)
    if (typeof val === 'string') return val.replace(OPTIMIZER_SNIPPET_NEWLINE_RE, ' ')
    return 'invalid'
}

function formatUnverifiedEntryBlock(entry: Record<string, unknown>): string {
    const idText = formatSnippetPrimitive(entry['id'])
    const safeType =
        typeof entry['entryType'] === 'string'
            ? entry['entryType'].replace(OPTIMIZER_SNIPPET_NEWLINE_RE, ' ')
            : 'unknown'
    const rawTags = Array.isArray(entry['tags']) ? entry['tags'] : []
    const safeTags = rawTags
        .filter((t): t is string => typeof t === 'string')
        .map((t) => t.replace(OPTIMIZER_SNIPPET_NEWLINE_RE, ' '))
        .join(', ')
    const trustText = formatSnippetPrimitive(entry['trustScore'])
    const impactText = formatSnippetPrimitive(entry['impactScore'])
    const valText = formatSnippetPrimitive(entry['validationStatus'])
    const rawContent = typeof entry['content'] === 'string' ? entry['content'] : ''
    const body =
        rawContent.length > MAX_OPTIMIZER_ENTRY_CHARS
            ? `${rawContent.slice(0, MAX_OPTIMIZER_ENTRY_CHARS)}... [truncated]`
            : rawContent
    return `ID: ${idText} | Type: ${safeType} | Tags: ${safeTags}\nTrust: ${trustText} | Impact: ${impactText} | Validation: ${valText}\nContent:\n${body}\n---`
}

/** Build the list of recent entries that are unverified or have invalid/out-of-range trust scores. */
export function buildUnverifiedSnippet(
    db: IDatabaseAdapter,
    lookback: number,
    workspaceId = '*',
    projectNumber?: number
): string {
    const safeLookback =
        Number.isSafeInteger(lookback) && lookback > 0
            ? Math.min(lookback, MAX_OPTIMIZER_LOOKBACK)
            : 0
    if (safeLookback === 0) {
        return '_No unverified entries found._'
    }
    let unverifiedSnippet = '_No unverified entries found._'
    try {
        const fetchLimit = Math.min(Math.max(safeLookback * 3, 50), MAX_OPTIMIZER_LOOKBACK)
        const { entries } = db.getRecentEntries(
            fetchLimit,
            undefined,
            'timestamp',
            undefined,
            false,
            workspaceId,
            projectNumber
        )
        const chunks: string[] = []
        let totalChars = 0
        let truncatedByBudget = false
        for (const entry of entries) {
            if (!isUnverifiedEntry(entry)) continue
            const block = formatUnverifiedEntryBlock(entry)
            const sepLen = chunks.length > 0 ? 1 : 0
            const remaining = MAX_OPTIMIZER_SNIPPET_CHARS - totalChars - sepLen
            if (remaining <= 0) {
                truncatedByBudget = true
                break
            }
            if (block.length > remaining) {
                chunks.push(block.slice(0, remaining))
                truncatedByBudget = true
                break
            }
            chunks.push(block)
            totalChars += sepLen + block.length
            if (chunks.length >= safeLookback) break
        }
        if (chunks.length > 0) {
            unverifiedSnippet = truncatedByBudget
                ? `${chunks.join('\n')}\n... [additional entries truncated]`
                : chunks.join('\n')
        }
    } catch (err) {
        logger.debug('Failed to fetch unverified entries for snippet', { error: err })
        unverifiedSnippet = '_Could not fetch unverified entries_'
    }
    return unverifiedSnippet
}

export function formatAutoPruneScopeArg(
    target: string | { workspaceId: string; projectNumber?: number } | undefined
): string {
    if (target === undefined || target === '') return '{ workspace_id: "*" }'
    if (typeof target !== 'string') {
        if (target.workspaceId === '*') {
            return target.projectNumber !== undefined
                ? `{ project_number: ${String(target.projectNumber)} }`
                : '{ workspace_id: "*" }'
        }
        return target.projectNumber !== undefined
            ? `{ workspace_id: ${JSON.stringify(fenceNonCanonicalRefOrKey(target.workspaceId))}, project_number: ${String(target.projectNumber)} }`
            : `{ workspace_id: ${JSON.stringify(fenceNonCanonicalRefOrKey(target.workspaceId))} }`
    }
    const numMatch = /^#?([1-9]\d*)$/.exec(target.trim())
    if (numMatch?.[1] !== undefined) {
        const parsed = Number(numMatch[1])
        if (Number.isSafeInteger(parsed) && parsed > 0) {
            return `{ project_number: ${String(parsed)} }`
        }
    }
    return `{ workspace_id: ${JSON.stringify(fenceNonCanonicalRefOrKey(target))} }`
}

export {
    type OptimizeWorkflowBodyInput,
    buildOptimizeWorkflowBody,
    buildOptimizeStandardsAndScripts,
} from './optimizer-workflow-sections.js'
