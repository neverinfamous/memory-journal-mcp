/**
 * Core utility resources (`memory://rules`, etc.).
 * [INTENT] Serves operator-authored local rules with symlink/path-safety checks.
 * [BOUNDARY] Enforces `READ_NOFOLLOW_FLAGS`, `assertSafeFilePathAsync`, `assertOperatorPathNotSymlinkEscapeAsync`,
 * and `networkTransport` `allowedIoRoots`; caches `cachedRulesMap` for 5 minutes.
 */
import {
    ICON_CLOCK,
    ICON_STAR,
    ICON_BRIEFING,
} from '../../../constants/icons.js'
import {
    withCacheHints,
    withPriority,
    ASSISTANT_FOCUSED,
} from '../../../utils/resource-annotations.js'
import type { InternalResourceDef, ResourceContext, ResourceResult } from '../shared.js'
import {
    parseAllowedResourceQuery,
    resourceProjectNumber,
    resourceWorkspace,
    withResourceTokenMeta,
} from '../shared.js'
import * as fs from 'node:fs'
import * as path from 'node:path'

import { ProtocolError, ProtocolErrorCode } from '@modelcontextprotocol/server'

import { hasUncOrWinDevicePrefix } from '../../../utils/path-safety.js'
import { assertSafeFilePathAsync } from '../../../utils/security-utils.js'
import { isEffectiveNetworkTransport } from '../../../utils/workspace-resolver.js'
import { logger } from '../../../utils/logger.js'
import { normalizeSqliteUtcTimestamp } from '../../tools/git-staleness-noise.js'
import type { JournalEntry, Relationship } from '../../../types/index.js'
import {
    CAUSAL_RELATIONSHIP_TYPES,
    computeImportanceBreakdownAndScore,
    DEFAULT_DIRECTIONAL_WEIGHT,
    DEFAULT_TRUST_BASELINE,
    INBOUND_DIRECTIONAL_WEIGHTS,
    OUTBOUND_DIRECTIONAL_WEIGHTS,
    WEIGHT_MICRO_SCALE,
} from '../../../database/sqlite-adapter/entries/importance.js'
import {
    assertOperatorPathNotSymlinkEscapeAsync,
    READ_NOFOLLOW_FLAGS,
    skillsResource,
} from './utilities-skills.js'

export { skillsResource }

const EMPTY_UTILITY_QUERY_KEYS = new Set<string>()

export const recentResource: InternalResourceDef = {
    uri: 'memory://recent',
    name: 'Recent Entries',
    title: 'Recent Journal Entries',
    description: '10 most recent journal entries',
    mimeType: 'application/json',
    icons: [ICON_CLOCK],
    annotations: withCacheHints(0, 'none', withPriority(0.8, ASSISTANT_FOCUSED)),
    handler: (uri: string, context: ResourceContext): ResourceResult => {
        parseAllowedResourceQuery(uri, EMPTY_UTILITY_QUERY_KEYS, 'memory://recent')
        const wsId = resourceWorkspace(context)
        const projNum = resourceProjectNumber(context, wsId)
        const { entries } = context.db.getRecentEntries(
            10,
            undefined,
            'timestamp',
            undefined,
            false,
            wsId,
            projNum
        )
        const lastModified = entries[0]?.timestamp ?? new Date().toISOString()
        const payloadData = { entries, count: entries.length }
        return {
            data: withResourceTokenMeta(payloadData),
            annotations: { lastModified },
        }
    },
}

function computeMockFallbackSignificantImportance(
    entry: JournalEntry,
    relationships: readonly Relationship[],
    nowMs: number
): number {
    let relMicro = 0
    let causalMicro = 0
    let relCount = 0
    for (const r of relationships) {
        if (r.fromEntryId === r.toEntryId) continue
        if (r.fromEntryId !== entry.id && r.toEntryId !== entry.id) continue
        relCount++
        const dirWeight =
            r.fromEntryId === entry.id
                ? (OUTBOUND_DIRECTIONAL_WEIGHTS.get(r.relationshipType) ?? DEFAULT_DIRECTIONAL_WEIGHT)
                : (INBOUND_DIRECTIONAL_WEIGHTS.get(r.relationshipType) ?? DEFAULT_DIRECTIONAL_WEIGHT)
        const micro = Math.round(dirWeight * DEFAULT_TRUST_BASELINE * WEIGHT_MICRO_SCALE)
        relMicro += micro
        if (CAUSAL_RELATIONSHIP_TYPES.has(r.relationshipType)) {
            causalMicro += micro
        }
    }
    return computeImportanceBreakdownAndScore({
        entryType: entry.entryType ?? null,
        impactScore: entry.impactScore ?? null,
        significanceType: entry.significanceType ?? 'milestone',
        trustScore: entry.trustScore ?? null,
        validationStatus: entry.validationStatus ?? null,
        timestamp: entry.timestamp,
        relCount,
        relWeight: relMicro / WEIGHT_MICRO_SCALE,
        causalWeight: causalMicro / WEIGHT_MICRO_SCALE,
        maxNonMaintSupTrust: 0,
        maxAnySupTrust: 0,
        worstStatusRank: 3,
        usefulCount: 0,
        notUsefulCount: 0,
        nowMs,
    }).score
}

export const significantResource: InternalResourceDef = {
    uri: 'memory://significant',
    name: 'Significant Entries',
    title: 'Significant Milestones',
    description: 'Significant milestones and breakthroughs',
    mimeType: 'application/json',
    icons: [ICON_STAR],
    annotations: withCacheHints(0, 'none', withPriority(0.7, ASSISTANT_FOCUSED)),
    handler: (uri: string, context: ResourceContext) => {
        parseAllowedResourceQuery(uri, EMPTY_UTILITY_QUERY_KEYS, 'memory://significant')
        const wsId = resourceWorkspace(context)
        const projNum = resourceProjectNumber(context, wsId)
        const entries = context.db.getSignificantEntries(100, projNum, wsId)

        const now = Date.now()
        const entryIds = entries.map((e) => e.id)
        const directScores =
            entries.length > 0 && typeof context.db.getImportanceScoresByIds === 'function'
                ? context.db.getImportanceScoresByIds(entryIds, wsId)
                : undefined
        const hydratedScores =
            directScores === undefined &&
            entries.length > 0 &&
            typeof context.db.getEntriesByIdsWithImportance === 'function'
                ? context.db.getEntriesByIdsWithImportance(entryIds, wsId)
                : undefined
        const fallbackRelationshipsMap =
            directScores === undefined && hydratedScores === undefined && entries.length > 0
                ? context.db.getRelationshipsForEntries(entryIds, wsId)
                : undefined

        const rankedTuples = entries.map((entry) => {
            const rawTimestampMs = Date.parse(normalizeSqliteUtcTimestamp(entry.timestamp))
            const timestampMs = Number.isFinite(rawTimestampMs) ? rawTimestampMs : 0
            const importance =
                directScores !== undefined
                    ? (directScores.get(entry.id)?.score ?? 0)
                    : hydratedScores !== undefined
                      ? (hydratedScores.get(entry.id)?.importance.score ?? 0)
                      : computeMockFallbackSignificantImportance(
                            entry,
                            fallbackRelationshipsMap?.get(entry.id) ?? [],
                            now
                        )

            return { entry, importance, timestampMs }
        })

        rankedTuples.sort((a, b) => {
            if (b.importance !== a.importance) {
                return b.importance - a.importance
            }
            if (b.timestampMs !== a.timestampMs) {
                return b.timestampMs - a.timestampMs
            }
            return b.entry.id - a.entry.id
        })
        const top20 = rankedTuples.slice(0, 20).map((item) => ({
            ...item.entry,
            importance: item.importance,
            timestampMs: item.timestampMs,
        }))
        const payloadData = { entries: top20, count: top20.length }
        return {
            data: withResourceTokenMeta(payloadData),
        }
    },
}



interface CachedRuleEntry {
    content: string
    timestamp: number
    mtimeMs: number
    lastModified: string
}
const cachedRulesMap = new Map<string, CachedRuleEntry>()
const RULES_CACHE_TTL_MS = 5 * 60 * 1000

const RULES_CACHE_MAX = 100

function setCachedRuleEntry(rulesPath: string, entry: CachedRuleEntry): void {
    const now = entry.timestamp
    cachedRulesMap.delete(rulesPath)
    if (cachedRulesMap.size >= RULES_CACHE_MAX) {
        for (const [k, v] of cachedRulesMap) {
            if (now - v.timestamp >= RULES_CACHE_TTL_MS) cachedRulesMap.delete(k)
        }
        while (cachedRulesMap.size >= RULES_CACHE_MAX) {
            const oldestKey = cachedRulesMap.keys().next().value
            if (oldestKey === undefined) break
            cachedRulesMap.delete(oldestKey)
        }
    }
    cachedRulesMap.set(rulesPath, entry)
}

async function readRulesFileContent(rulesPath: string): Promise<ResourceResult> {
    const cached = cachedRulesMap.get(rulesPath)
    if (cached && Date.now() - cached.timestamp < RULES_CACHE_TTL_MS) {
        const stat = await fs.promises.lstat(rulesPath).catch(() => null)
        if (stat?.isFile() === true && stat.mtimeMs === cached.mtimeMs) {
            cachedRulesMap.delete(rulesPath)
            cachedRulesMap.set(rulesPath, cached)
            return {
                data: cached.content,
                annotations: { lastModified: cached.lastModified },
            }
        }
    }

    const file = await fs.promises.open(rulesPath, READ_NOFOLLOW_FLAGS)
    let entry: CachedRuleEntry
    try {
        const stat = await file.stat()
        if (typeof stat.isFile === 'function' && !stat.isFile()) {
            throw new Error('Rules path is not a regular file')
        }
        const maxBytes = 1024 * 1024
        if (stat.size > maxBytes) {
            throw new Error('Rules file exceeds 1MB limit')
        }
        const initialAlloc = Math.min(maxBytes + 1, Math.max(stat.size + 1, 1))
        const buf = Buffer.allocUnsafe(initialAlloc)
        const { bytesRead } = await file.read(buf, 0, initialAlloc, 0)
        if (bytesRead > maxBytes) {
            throw new Error('Rules file exceeds 1MB limit')
        }
        let content: string
        if (bytesRead === initialAlloc && initialAlloc < maxBytes + 1) {
            const extraBuf = Buffer.allocUnsafe(maxBytes + 1 - bytesRead)
            const { bytesRead: extraRead } = await file.read(extraBuf, 0, extraBuf.length, bytesRead)
            if (bytesRead + extraRead > maxBytes) {
                throw new Error('Rules file exceeds 1MB limit')
            }
            content = Buffer.concat([buf.subarray(0, bytesRead), extraBuf.subarray(0, extraRead)]).toString('utf8')
        } else {
            content = buf.subarray(0, bytesRead).toString('utf8')
        }
        const mtimeMs = typeof stat.mtimeMs === 'number' ? stat.mtimeMs : Date.now()
        entry = {
            content,
            timestamp: Date.now(),
            mtimeMs,
            lastModified: new Date(mtimeMs).toISOString(),
        }
        setCachedRuleEntry(rulesPath, entry)
    } finally {
        await Promise.resolve(file.close()).catch(() => undefined)
    }

    return {
        data: entry.content,
        annotations: {
            lastModified: entry.lastModified,
        },
    }
}

export const rulesResource: InternalResourceDef = {
    uri: 'memory://rules',
    name: 'Rules File',
    title: 'Agent Rules & Coding Standards',
    description: 'Contents of the configured RULES_FILE_PATH (agent rules / GEMINI.md)',
    mimeType: 'text/markdown',
    icons: [ICON_BRIEFING],
    annotations: withCacheHints(0, 'none', withPriority(0.7, ASSISTANT_FOCUSED)),
    handler: async (uri: string, context: ResourceContext): Promise<ResourceResult> => {
        parseAllowedResourceQuery(uri, EMPTY_UTILITY_QUERY_KEYS, 'memory://rules')
        const rawRulesPath = context.briefingConfig?.rulesFilePath ?? process.env['RULES_FILE_PATH']
        const rulesPath = rawRulesPath?.trim()
        if (!rulesPath) {
            throw new ProtocolError(
                ProtocolErrorCode.InvalidParams,
                'RULES_FILE_PATH is not configured. Set this env var to serve rules content.'
            )
        }
        try {
            const allowedRoots = context.briefingConfig?.allowedIoRoots ?? []
            const enforceAllowedRoots = isEffectiveNetworkTransport(context.runtime)
            const safeRoots = enforceAllowedRoots
                ? [...allowedRoots]
                : hasUncOrWinDevicePrefix(rulesPath, allowedRoots)
                  ? [...allowedRoots]
                  : [...allowedRoots, path.dirname(rulesPath)]
            if (enforceAllowedRoots && !path.isAbsolute(rulesPath)) {
                throw new Error('RULES_FILE_PATH must be an absolute path on network transports')
            }
            await assertSafeFilePathAsync(rulesPath, safeRoots)
            await assertOperatorPathNotSymlinkEscapeAsync(rulesPath, allowedRoots, false)
        } catch (err) {
            logger.warning('Configured RULES_FILE_PATH failed path safety validation', {
                module: 'UtilitiesResource',
                error: err instanceof Error ? err.message : String(err),
            })
            throw new ProtocolError(
                ProtocolErrorCode.InvalidParams,
                'Configured RULES_FILE_PATH failed path safety validation.'
            )
        }

        try {
            return await readRulesFileContent(rulesPath)
        } catch (err) {
            logger.warning('Could not read rules file', {
                module: 'UtilitiesResource',
                error: err instanceof Error ? err.message : String(err),
            })
            throw new ProtocolError(ProtocolErrorCode.InternalError, 'Could not read rules file')
        }
    },
}

export const workflowsResource: InternalResourceDef = {
    uri: 'memory://workflows',
    name: 'Workflows',
    title: 'Agent Workflow Summaries',
    description:
        'Configured agent workflow summary string (from --workflow-summary, workflowSummary, or MEMORY_JOURNAL_WORKFLOW_SUMMARY)',
    mimeType: 'application/json',
    icons: [ICON_BRIEFING],
    annotations: withCacheHints(0, 'none', withPriority(0.6, ASSISTANT_FOCUSED)),
    handler: (uri: string, context: ResourceContext): ResourceResult => {
        parseAllowedResourceQuery(uri, EMPTY_UTILITY_QUERY_KEYS, 'memory://workflows')
        // Prefer briefingConfig.workflowSummary (set via CLI --workflow-summary or
        // MEMORY_JOURNAL_WORKFLOW_SUMMARY env var in src/cli/server-options-builder.ts). Fall back to env var
        // for callers that don't pass a briefingConfig (e.g., tests, direct readResource).
        const rawWorkflowSummary: string | undefined =
            context.briefingConfig?.workflowSummary ??
            process.env['MEMORY_JOURNAL_WORKFLOW_SUMMARY']
        const workflowSummary = rawWorkflowSummary?.trim()
        if (workflowSummary === undefined || workflowSummary === '') {
            throw new ProtocolError(ProtocolErrorCode.InvalidParams, 
                'No workflow summary is available. Set MEMORY_JOURNAL_WORKFLOW_SUMMARY env var or use --workflow-summary.'
            )
        }
        const payloadData = {
            configured: true,
            summary: workflowSummary,
        }
        return {
            data: withResourceTokenMeta(payloadData),
        }
    },
}
