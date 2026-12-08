/**
 * Shared helper for linking a newly created entry to its requested relationship targets.
 */

import type { RelationshipType } from '../../types/index.js'
import { logger } from '../../utils/logger.js'
import { sanitizeErrorMessageForResponse } from '../../utils/error-helpers.js'
import { sanitizeErrorForLogging } from '../../utils/security-utils.js'

/** A relationship request as accepted by the create tools (after schema parsing). */
interface RequestedRelationship {
    targetId: number
    relationType:
        | RelationshipType
        | 'resolves'
        | 'relates_to'
        | 'related_to'
        | 'duplicates'
        | 'depends_on'
        | 'builds_on'
        | 'continues'
        | 'evolves'
        | 'supersedes'
    description?: string | undefined
}

/** Minimal adapter surface needed to create a relationship. */
interface RelationshipLinker {
    getEntryById?(id: number, workspaceId?: string): { projectNumber?: number | null } | null
    getEntriesByIds?(
        ids: number[],
        workspaceId?: string
    ): Map<number, { projectNumber?: number | null }>
    linkEntries(
        fromId: number,
        toId: number,
        type: RelationshipType,
        description?: string,
        workspaceId?: string
    ): unknown
}

/** Map accepted relationship aliases onto the canonical stored relationship type. */
function toCanonicalRelationType(relationType: RequestedRelationship['relationType']): RelationshipType {
    switch (relationType) {
        case 'resolves':
            return 'resolved'
        case 'relates_to':
        case 'related_to':
        case 'duplicates':
            return 'references'
        case 'depends_on':
            return 'blocked_by'
        case 'builds_on':
        case 'continues':
        case 'evolves':
        case 'supersedes':
            return 'evolves_from'
        case 'blocked_by':
        case 'caused':
        case 'clarifies':
        case 'evolves_from':
        case 'implements':
        case 'references':
        case 'resolved':
        case 'response_to':
            return relationType
    }
}

function lookupTargetProjectNumber(
    db: RelationshipLinker,
    targetId: number,
    workspaceId: string | undefined,
    prefetchedTargets: Map<number, { projectNumber?: number | null }> | undefined
): number | null | undefined {
    const target =
        prefetchedTargets !== undefined
            ? prefetchedTargets.get(targetId)
            : typeof db.getEntryById === 'function'
              ? db.getEntryById(targetId, workspaceId)
              : undefined
    return target?.projectNumber
}

function deduplicateRequestedRelationships(
    relationships: readonly RequestedRelationship[]
): RequestedRelationship[] {
    const byPair = new Map<string, RequestedRelationship>()
    for (const rel of relationships) {
        const canonical = toCanonicalRelationType(rel.relationType)
        const key = `${String(rel.targetId)}:${canonical}`
        const existing = byPair.get(key)
        if (existing === undefined) {
            byPair.set(key, { ...rel, relationType: canonical })
        } else if (existing.description === undefined && rel.description !== undefined) {
            byPair.set(key, { ...existing, description: rel.description })
        }
    }
    return Array.from(byPair.values())
}

/**
 * Link `entryId` to each requested target and return a warning per link that failed,
 * so the caller can report dropped relationships instead of claiming a clean success.
 */
export function linkRequestedRelationships(
    db: RelationshipLinker,
    entryId: number,
    relationships: readonly RequestedRelationship[] | undefined,
    workspaceId?: string,
    projectNumber?: number,
    prefetchedTargetsOverride?: Map<number, { projectNumber?: number | null }>
): string[] {
    const warnings: string[] = []
    if (relationships === undefined || relationships.length === 0) return warnings
    const deduped = deduplicateRequestedRelationships(relationships)

    const prefetchedTargets =
        prefetchedTargetsOverride ??
        (projectNumber !== undefined &&
        deduped.length > 1 &&
        typeof db.getEntriesByIds === 'function'
            ? db.getEntriesByIds(
                  Array.from(new Set(deduped.map((rel) => rel.targetId))),
                  workspaceId
              )
            : undefined)

    for (const rel of deduped) {
        try {
            const targetProject =
                projectNumber !== undefined
                    ? lookupTargetProjectNumber(db, rel.targetId, workspaceId, prefetchedTargets)
                    : undefined
            if (
                projectNumber !== undefined &&
                targetProject !== undefined &&
                targetProject !== projectNumber
            ) {
                const reason =
                    targetProject === null
                        ? `Target entry #${String(rel.targetId)} has no project_number, expected project #${String(projectNumber)}`
                        : `Target entry #${String(rel.targetId)} belongs to project #${String(targetProject)}, not project #${String(projectNumber)}`
                logger.warning(`Relationship link skipped: ${reason}`, {
                    module: 'RelationshipLinking',
                })
                warnings.push(
                    `Relationship ${rel.relationType} #${String(entryId)} -> #${String(rel.targetId)} was not created: ${reason}`
                )
                continue
            }
            const type = toCanonicalRelationType(rel.relationType)
            if (workspaceId !== undefined) {
                db.linkEntries(entryId, rel.targetId, type, rel.description, workspaceId)
            } else if (rel.description !== undefined) {
                db.linkEntries(entryId, rel.targetId, type, rel.description)
            } else {
                db.linkEntries(entryId, rel.targetId, type)
            }
        } catch (err) {
            const reason = err instanceof Error ? err.message : String(err)
            logger.warning(`Relationship link failed: ${sanitizeErrorForLogging(reason)}`, {
                module: 'RelationshipLinking',
            })
            warnings.push(
                sanitizeErrorMessageForResponse(
                    `Relationship ${rel.relationType} #${String(entryId)} -> #${String(rel.targetId)} was not created: ${reason}`
                )
            )
        }
    }
    return warnings
}
