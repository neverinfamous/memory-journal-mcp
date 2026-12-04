/**
 * Uniform batch-item scope extraction helpers for audit logging.
 * Extracted from `audit-query-helpers.ts` to keep file lengths <= 450 lines.
 */

import { parsePositiveProjectNumber } from '../utils/safe-positive-int.js'
import { sanitizeErrorForLogging } from '../utils/security-utils.js'
import { sliceForLogScrub } from '../utils/sanitize-value-helpers.js'
import { isRecord } from '../utils/type-guards.js'

export function firstNonEmptyString(a: unknown, b: unknown, c: unknown): string | undefined {
    if (typeof a === 'string' && a.trim() !== '') return a
    if (typeof b === 'string' && b.trim() !== '') return b
    return typeof c === 'string' && c.trim() !== '' ? c : undefined
}

export function firstDefinedNonBlank(a: unknown, b: unknown): unknown {
    if (a !== undefined && !(typeof a === 'string' && a.trim() === '')) return a
    return b !== undefined && !(typeof b === 'string' && b.trim() === '') ? b : undefined
}

export interface BatchArgsScopeResult {
    workspaceId?: string
    projectNumber?: number
    explicitWildcardWorkspace: boolean
    explicitZeroProject: boolean
    suppressFallback: boolean
}

const EMPTY_BATCH_SCOPE: BatchArgsScopeResult = {
    explicitWildcardWorkspace: false,
    explicitZeroProject: false,
    suppressFallback: false,
}

const MAX_AUDIT_BATCH_SCOPE_ITEMS = 100

/**
 * [INTENT] Batch tools (`batch_create_entries`, `batch_update_entries`, and their team mirrors)
 * often carry `workspace_id` / `project_number` only on individual items in `entries` / `updates`
 * rather than at the top level. Extract uniform item scope so audit logs record the actual target
 * workspace/project instead of falling back to an unrelated active session project.
 */
export function extractBatchArgsScope(args: Record<string, unknown>): BatchArgsScopeResult {
    const rawItems = Array.isArray(args['entries'])
        ? (args['entries'] as unknown[])
        : Array.isArray(args['updates'])
          ? (args['updates'] as unknown[])
          : Array.isArray(args['items'])
            ? (args['items'] as unknown[])
            : undefined
    if (
        rawItems === undefined ||
        rawItems.length === 0 ||
        rawItems.length > MAX_AUDIT_BATCH_SCOPE_ITEMS
    ) {
        return EMPTY_BATCH_SCOPE
    }

    let firstWs: string | undefined
    let allItemsHaveWs = true
    let hasMixedWs = false
    let anyWildcardWs = false

    let firstProj: number | undefined
    let allItemsHaveProj = true
    let hasMixedProj = false
    let anyInvalidProj = false

    for (const item of rawItems) {
        if (!isRecord(item)) return EMPTY_BATCH_SCOPE
        const rawWs = firstNonEmptyString(item['workspace_id'], item['workspaceId'], item['workspace'])
        if (rawWs === undefined) {
            allItemsHaveWs = false
        } else {
            const trimmedWs = rawWs.trim()
            if (trimmedWs === '*') {
                anyWildcardWs = true
                allItemsHaveWs = false
            } else {
                const cleanWs = sanitizeErrorForLogging(sliceForLogScrub(trimmedWs)).slice(0, 255)
                if (firstWs === undefined) firstWs = cleanWs
                else if (firstWs.toLowerCase() !== cleanWs.toLowerCase()) hasMixedWs = true
            }
        }

        const rawProj = firstDefinedNonBlank(item['project_number'], item['projectNumber'])
        if (rawProj === undefined) {
            allItemsHaveProj = false
        } else {
            const parsedProj = parsePositiveProjectNumber(rawProj)
            if (parsedProj === undefined) {
                anyInvalidProj = true
                allItemsHaveProj = false
            } else if (firstProj === undefined) {
                firstProj = parsedProj
            } else if (firstProj !== parsedProj) {
                hasMixedProj = true
            }
        }
    }

    const uniformWs =
        !hasMixedWs && allItemsHaveWs && !anyWildcardWs ? firstWs : undefined
    const uniformProj =
        !hasMixedProj && !hasMixedWs && allItemsHaveProj && !anyInvalidProj ? firstProj : undefined
    return {
        ...(uniformWs !== undefined ? { workspaceId: uniformWs } : {}),
        ...(uniformProj !== undefined ? { projectNumber: uniformProj } : {}),
        explicitWildcardWorkspace: anyWildcardWs,
        explicitZeroProject: anyInvalidProj,
        suppressFallback: hasMixedWs || hasMixedProj,
    }
}

export const AUDIT_URI_KEYS = [
    'uri', 'Uri', '_uri', 'resourceUri', 'resource_uri', 'url', 'Url', 'resource',
    'Resource', 'path', 'Path', 'target', 'Target', 'name', 'Name', 'ServerName', 'server_name',
    'target_file', 'targetFile', 'absolute_path', 'AbsolutePath', 'file', 'File',
    'filename', 'fileName',
] as const

export const AUDIT_URI_KEY_PAIRS: readonly { key: string; baseKey: string }[] = (() => {
    const pairs: { key: string; baseKey: string }[] = []
    for (const baseKey of AUDIT_URI_KEYS) {
        pairs.push({ key: baseKey, baseKey })
        if (!baseKey.startsWith('_')) {
            pairs.push({ key: `_${baseKey}`, baseKey })
        }
    }
    return pairs
})()

const AUDIT_URI_KEY_MAP: ReadonlyMap<string, string> = new Map(
    AUDIT_URI_KEY_PAIRS.map(({ key, baseKey }) => [key, baseKey])
)

/** Return `(rawKey, canonicalKey, value)` entries for `AUDIT_URI_KEYS` and leading-underscore variants. */
export function iterAuditUriEntries(
    rec: Record<string, unknown>
): { key: string; baseKey: string; val: unknown }[] {
    const out: { key: string; baseKey: string; val: unknown }[] = []
    for (const key in rec) {
        if (!Object.hasOwn(rec, key)) continue
        const baseKey = AUDIT_URI_KEY_MAP.get(key)
        if (baseKey !== undefined) {
            out.push({ key, baseKey, val: rec[key] })
        }
    }
    return out
}
