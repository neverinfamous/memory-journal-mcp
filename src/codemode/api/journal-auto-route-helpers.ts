/**
 * Argument normalization helpers for silent team-DB fallback auto-routing.
 */

import { isUseTestDbKey } from '../../utils/use-test-db-key.js'
import { getRequestContext } from '../../utils/request-context.js'
import { healIncludeRelationshipsField } from '../../handlers/tools/schemas/hallucination-healer-fields.js'
import { isRecord } from '../normalizers/shared-utils.js'

function firstNonBlankValue(...values: unknown[]): unknown {
    for (const val of values) {
        if (val !== undefined && val !== null && !(typeof val === 'string' && val.trim() === '')) {
            return val
        }
    }
    return undefined
}

export function normalizeAutoRouteArg(
    args: unknown[],
    allowPositionalEntryId: boolean
): Record<string, unknown> | null {
    const firstArg = args[0]
    if (allowPositionalEntryId && (typeof firstArg === 'number' || typeof firstArg === 'string')) {
        const extra = isRecord(args[1]) ? args[1] : undefined
        const entryId = firstArg
        const workspaceExtra = firstNonBlankValue(
            extra?.['workspace_id'],
            extra?.['workspaceId'],
            extra?.['workspace']
        )
        const projectExtra = firstNonBlankValue(extra?.['project_number'], extra?.['projectNumber'])
        const sessionExtra = firstNonBlankValue(extra?.['session_id'], extra?.['sessionId'])
        const normalized: Record<string, unknown> = {
            ...(extra ?? {}),
            entry_id: entryId,
            ...(workspaceExtra !== undefined ? { workspace_id: workspaceExtra } : {}),
            ...(projectExtra !== undefined ? { project_number: projectExtra } : {}),
            ...(sessionExtra !== undefined ? { session_id: sessionExtra } : {}),
        }
        if (getRequestContext()?.agentHealing !== false) {
            healIncludeRelationshipsField(normalized)
        }
        return normalized
    }
    if (!isRecord(firstArg)) return null
    const extra = isRecord(args[1]) ? args[1] : undefined
    const sourceRec: Record<string, unknown> = extra !== undefined ? { ...extra, ...firstArg } : firstArg
    const entryId = firstNonBlankValue(sourceRec['entry_id'], sourceRec['entryId'], sourceRec['id'])
    const workspaceId = firstNonBlankValue(
        sourceRec['workspace_id'],
        sourceRec['workspaceId'],
        sourceRec['workspace']
    )
    const projectNumber = firstNonBlankValue(sourceRec['project_number'], sourceRec['projectNumber'])
    const sessionId = firstNonBlankValue(sourceRec['session_id'], sourceRec['sessionId'])
    const normalized: Record<string, unknown> = {
        ...sourceRec,
        ...(entryId !== undefined ? { entry_id: entryId } : {}),
        ...(workspaceId !== undefined ? { workspace_id: workspaceId } : {}),
        ...(projectNumber !== undefined ? { project_number: projectNumber } : {}),
        ...(sessionId !== undefined ? { session_id: sessionId } : {}),
    }
    if (getRequestContext()?.agentHealing !== false) {
        healIncludeRelationshipsField(normalized)
    }
    return normalized
}

export function extractAutoRouteUseTestDb(normalized: Record<string, unknown>): boolean | undefined {
    const scan = (rec: Record<string, unknown>): boolean | undefined => {
        for (const [k, v] of Object.entries(rec)) {
            if (isUseTestDbKey(k) && typeof v === 'boolean') {
                return v
            }
        }
        return undefined
    }
    const top = scan(normalized)
    if (top !== undefined) return top
    let cur: unknown = normalized['filter']
    for (let depth = 0; depth < 5 && isRecord(cur); depth++) {
        const nested = scan(cur)
        if (nested !== undefined) return nested
        cur = cur['filter']
    }
    return undefined
}
