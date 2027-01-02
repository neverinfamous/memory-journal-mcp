/**
 * Search Group — Shared Helpers
 *
 * Contains merge/dedup logic and shared search helpers.
 */

import { MAX_QUERY_LIMIT } from '../schemas.js'
import type { IDatabaseAdapter } from '../../../database/core/interfaces.js'
import * as crypto from 'node:crypto'
import { enforceAccessBoundary } from '../../../auth/validation.js'
import { PermissionError, ValidationError } from '../../../types/errors.js'
import type { AuditLogger } from '../../../audit/index.js'
import type { JournalEntry, ToolHandlerConfig } from '../../../types/index.js'
import { activeProjectRegistry } from '../../../utils/write-scope.js'
import {
    canReadTeamEntriesRbac,
    enforceTeamRbac,
    getCallerIdentity,
} from '../team/rbac.js'
import {
    canAccessTeamSilently,
    collectTeamSearchEntries,
    isTeamDbReady,
    isTeamFilterAllowed,
    passMetadataFilters,
    toEntryType,
    type EntryWithSource,
    type ISearchFilters,
} from './team-search-helpers.js'
import { isRecord } from '../../../utils/type-guards.js'
import { collapseTeamMirrors } from '../../../utils/team-mirror.js'

export {
    canAccessTeamSilently,
    collectTeamSearchEntries,
    isTeamDbReady,
    isTeamFilterAllowed,
    passMetadataFilters,
    toEntryType,
    type EntryWithSource,
    type ISearchFilters,
}

function hasPlainIncludeTeam(record: Record<string, unknown>): boolean {
    return record['include_team'] === true || record['includeTeam'] === true
}

/** Return true if the caller explicitly passed `include_team: true` (top-level or nested filter). */
export function hasExplicitIncludeTeam(rawParams: unknown): boolean {
    if (!isRecord(rawParams)) {
        return false
    }
    if (hasPlainIncludeTeam(rawParams)) return true
    for (const key of ['filter', 'filters'] as const) {
        const nested = rawParams[key]
        if (isRecord(nested) && hasPlainIncludeTeam(nested)) {
            return true
        }
    }
    return false
}

/** Probe whether a missing personal entry exists in the team database (respecting scope & RBAC). */
export function probeMatchingTeamEntry(
    context: {
        teamDb?: IDatabaseAdapter | undefined
        config?: ToolHandlerConfig | undefined
    },
    entryId: number,
    wsId: string,
    projectNumber?: number,
    toolName = 'team_get_entry_by_id'
): boolean {
    const teamDb = context.teamDb
    if (
        !isTeamDbReady(teamDb) ||
        !canAccessTeamSilently(toolName, { teamDb, config: context.config }, wsId)
    ) {
        return false
    }
    const teamCandidate = teamDb.getEntryById(entryId, wsId)
    if (
        teamCandidate === null ||
        (teamCandidate.deletedAt !== undefined && teamCandidate.deletedAt !== null)
    ) {
        return false
    }
    return projectNumber === undefined || teamCandidate.projectNumber === projectNumber
}

/**
 * Batched Team DB probe for missing Personal entry IDs:
 * Excludes any IDs actually present as active entries in Personal DB (`context.db`) so colliding
 * Personal/Team rowids are never misreported, then runs a single RBAC check and batched `getEntriesByIds`.
 */
export function probeMatchingTeamEntries(
    context: {
        db?: IDatabaseAdapter | undefined
        teamDb?: IDatabaseAdapter | undefined
        config?: ToolHandlerConfig | undefined
    },
    candidateIds: readonly number[],
    wsId: string,
    projectNumber?: number,
    toolName = 'team_get_entry_by_id'
): number[] {
    const teamDb = context.teamDb
    if (
        candidateIds.length === 0 ||
        !isTeamDbReady(teamDb) ||
        !canAccessTeamSilently(toolName, { teamDb, config: context.config }, wsId)
    ) {
        return []
    }
    const uniqueIds: number[] = []
    const seen = new Set<number>()
    for (const id of candidateIds) {
        if (!seen.has(id)) {
            seen.add(id)
            uniqueIds.push(id)
        }
    }
    const personalFound =
        context.db !== undefined
            ? context.db.getEntriesByIds(uniqueIds, wsId)
            : new Map<number, JournalEntry>()
    const missingFromPersonal = uniqueIds.filter((id) => {
        const p = personalFound.get(id)
        if (p === undefined || (p.deletedAt !== undefined && p.deletedAt !== null)) return true
        return projectNumber !== undefined && p.projectNumber !== projectNumber
    })
    if (missingFromPersonal.length === 0) return []

    const teamFound = teamDb.getEntriesByIds(missingFromPersonal, wsId)
    return missingFromPersonal.filter((id) => {
        const t = teamFound.get(id)
        if (t === undefined || (t.deletedAt !== undefined && t.deletedAt !== null)) return false
        return projectNumber === undefined || t.projectNumber === projectNumber
    })
}

/**
 * [BOUNDARY] Authorize team-DB merging on personal search tools:
 * - Explicit `include_team: true` enforces tool filter, scoped project_number, OAuth team scope, and Team RBAC.
 * - Defaulted `include_team` silently drops team results when unauthorized or unscoped so personal searches still work.
 */
export function resolveAuthorizedIncludeTeam(
    toolName: string,
    parsedIncludeTeam: boolean,
    rawParams: unknown,
    auditLogger?: AuditLogger | null,
    teamDb?: IDatabaseAdapter,
    config?: ToolHandlerConfig,
    workspaceId?: string,
    projectNumber?: number
): boolean {
    if (!parsedIncludeTeam) return false
    const explicit = hasExplicitIncludeTeam(rawParams)
    if (!isTeamFilterAllowed('team_search', config)) {
        if (explicit) {
            throw new PermissionError("Tool 'team_search' is disabled by active tool filter.")
        }
        return false
    }
    const registry = activeProjectRegistry(config?.projectRegistry, config)
    const hasActiveRegistry = registry !== undefined && Object.keys(registry).length > 0
    if (projectNumber === undefined && (workspaceId === '*' || hasActiveRegistry)) {
        if (explicit) {
            throw new ValidationError(
                'Missing project_number. Including team entries in wildcard or multi-project workspaces requires a resolved project_number.'
            )
        }
        return false
    }
    if (explicit) {
        enforceAccessBoundary(toolName, 'tool', { requiresTeamScope: true }, auditLogger)
    } else if (!canAccessTeamSilently(toolName, { config }, workspaceId)) {
        return false
    }
    if (teamDb !== undefined && !isTeamDbReady(teamDb)) {
        return false
    }
    if (teamDb?.isTeamRbacActive?.() === true) {
        if (explicit) {
            enforceTeamRbac(
                { db: teamDb, teamDb, ...(config !== undefined ? { config } : {}) },
                getCallerIdentity(),
                'viewer',
                workspaceId
            )
        } else if (!canReadTeamEntriesRbac(teamDb, config, workspaceId)) {
            return false
        }
    }
    return true
}

/**
 * When merging across personal + team DBs, fetch more per-DB so BM25
 * ranking in one DB doesn't silently drop entries before the merge.
 */
export function calcPerDbLimit(limit: number, hasTeamDb: boolean): number {
    return hasTeamDb ? Math.min(limit * 2, MAX_QUERY_LIMIT) : limit
}

/**
 * Team DB: stamp `originPersonalId` (migration 020) onto same-store team hits so
 * `collapseTeamMirrors` can match them precisely. No-op without team support.
 */
export function attachTeamMirrorOrigins(
    teamDb: IDatabaseAdapter | undefined,
    entries: EntryWithSource[]
): EntryWithSource[] {
    if (teamDb === undefined || typeof teamDb.getMirrorOrigins !== 'function') return entries
    const teamIds: number[] = []
    for (const entry of entries) {
        const id = entry['id']
        if (entry.source === 'team' && entry.team_db === undefined && typeof id === 'number') {
            teamIds.push(id)
        }
    }
    if (teamIds.length === 0) return entries
    const origins = teamDb.getMirrorOrigins(teamIds)
    if (origins.size === 0) return entries
    return entries.map((entry) => {
        const id = entry['id']
        const origin =
            entry.source === 'team' && typeof id === 'number' ? origins.get(id) : undefined
        return origin !== undefined ? { ...entry, originPersonalId: origin } : entry
    })
}

/**
 * Merge multiple arrays of entries, deduplicate by `source[:team_db]:id`, collapse
 * personal/team mirror pairs (keeping the personal hit annotated with `alsoInTeam`),
 * and sort by timestamp, importance, similarity, or preserve existing rank order.
 * Pass `teamDb` to match mirrors precisely via `origin_personal_id`; without it,
 * mirrors are matched by normalized-content sha256 + workspace.
 */
export function mergeMultipleSources(
    sources: EntryWithSource[][],
    limit?: number,
    sortBy: 'timestamp' | 'importance' | 'similarity' | 'preserve' = 'timestamp',
    teamDb?: IDatabaseAdapter
): EntryWithSource[] {
    const seen = new Set<string>()
    const merged: EntryWithSource[] = []

    const flattened = sources.flat()
    const all =
        sortBy === 'preserve'
            ? flattened
            : flattened.sort((a, b) => {
                  if (sortBy === 'importance') {
                      const scoreA = Number(a['importanceScore']) || 0
                      const scoreB = Number(b['importanceScore']) || 0
                      if (scoreA !== scoreB) {
                          return scoreB - scoreA
                      }
                  } else if (sortBy === 'similarity') {
                      const simA = Number(a['similarity']) || 0
                      const simB = Number(b['similarity']) || 0
                      if (simA !== simB) {
                          return simB - simA
                      }
                  }
                  const tsA = a.timestamp ?? ''
                  const tsB = b.timestamp ?? ''
                  if (tsB !== tsA) return tsB > tsA ? 1 : -1
                  const aId = typeof a['id'] === 'number' ? a['id'] : -1
                  const bId = typeof b['id'] === 'number' ? b['id'] : -1
                  if (bId !== aId) return bId - aId
                  const srcA = a.source ?? 'personal'
                  const srcB = b.source ?? 'personal'
                  return srcA === srcB ? 0 : srcA < srcB ? -1 : 1
              })

    for (const entry of all) {
        const entryId =
            typeof entry['id'] === 'number' || typeof entry['id'] === 'string'
                ? String(entry['id'])
                : ''
        // Use team_db label if available to prevent colliding IDs across team DBs
        const sourceKey = entry.team_db ? `${entry.source}:${entry.team_db}` : entry.source
        const key = entryId
            ? `${sourceKey}:${entryId}`
            : crypto.createHash('sha256').update(`${sourceKey}:${entry.content}`).digest('hex')
        if (!seen.has(key)) {
            seen.add(key)
            merged.push(entry)
        }
    }

    const collapsed = collapseTeamMirrors(attachTeamMirrorOrigins(teamDb, merged))
    return limit !== undefined ? collapsed.slice(0, limit) : collapsed
}

/**
 * Merge personal and team results (see `mergeMultipleSources` for dedupe and mirror collapse),
 * and sort by timestamp, importance, similarity, or preserve existing rank order.
 */
export function mergeAndDedup(
    personal: EntryWithSource[],
    team: EntryWithSource[],
    limit?: number,
    sortBy: 'timestamp' | 'importance' | 'similarity' | 'preserve' = 'timestamp',
    teamDb?: IDatabaseAdapter
): EntryWithSource[] {
    return mergeMultipleSources([personal, team], limit, sortBy, teamDb)
}
