/**
 * Leaf-isolated stdin request parser for the standalone `audit-trust` CLI probe.
 *
 * [BOUNDARY] Must NOT statically import `audit-trust.ts` so `tsup` never hoists `directCliMode()`
 * into a shared chunk.
 */

import { BASELINE_TRUST_SCORE } from '../../handlers/tools/audit-trust-scoring.js'
import { isForbiddenProjectKey, PROJECT_KEY_CONTROL_CHAR_RE } from '../../utils/project-registry-guards.js'
import { isRecord } from '../../utils/type-guards.js'

export interface StagedAuditTrustRequest {
    cwd: string
    workspaceId?: string | undefined
    projectNumber?: number | undefined
    configPath?: string | undefined
    stagedPaths?: readonly string[] | undefined
    modifiedPaths?: readonly string[] | undefined
}

export interface StagedAuditTrustResult {
    trustScore: number
    baselineScore: number
    criticalBlocker: boolean
    mode: 'git' | 'fast_baseline' | 'fallback'
}

export function fallbackAuditTrustResult(): StagedAuditTrustResult {
    return {
        trustScore: BASELINE_TRUST_SCORE,
        baselineScore: BASELINE_TRUST_SCORE,
        criticalBlocker: false,
        mode: 'fallback',
    }
}

const STDIN_ALLOWED_KEYS = new Set([
    'cwd',
    'workspaceId',
    'projectNumber',
    'configPath',
    'stagedPaths',
    'modifiedPaths',
])

function isBoundedStringArray(val: unknown): val is string[] {
    if (!Array.isArray(val) || val.length > 5000) return false
    for (const item of val) {
        if (typeof item !== 'string' || item.length > 4096) return false
    }
    return true
}

export function parseStdinAuditTrustRequest(raw: unknown): StagedAuditTrustRequest | null {
    if (!isRecord(raw)) return null
    for (const key of Object.keys(raw)) {
        if (!STDIN_ALLOWED_KEYS.has(key)) return null
    }
    if (typeof raw['cwd'] !== 'string') return null
    if (raw['cwd'].length > 4096 || PROJECT_KEY_CONTROL_CHAR_RE.test(raw['cwd'])) return null
    const cwd = raw['cwd'].trim()
    if (cwd.length === 0) return null
    const out: StagedAuditTrustRequest = { cwd }
    if (raw['workspaceId'] !== undefined) {
        if (
            typeof raw['workspaceId'] !== 'string' ||
            raw['workspaceId'].length > 255 ||
            isForbiddenProjectKey(raw['workspaceId']) ||
            raw['workspaceId'].trim() === '*'
        ) {
            return null
        }
        out.workspaceId = raw['workspaceId']
    }
    if (raw['projectNumber'] !== undefined) {
        const num = raw['projectNumber']
        if (typeof num !== 'number' || !Number.isSafeInteger(num) || num <= 0) return null
        out.projectNumber = num
    }
    if (raw['configPath'] !== undefined) {
        if (
            typeof raw['configPath'] !== 'string' ||
            raw['configPath'].length > 4096 ||
            PROJECT_KEY_CONTROL_CHAR_RE.test(raw['configPath']) ||
            raw['configPath'].trim() === ''
        ) {
            return null
        }
        out.configPath = raw['configPath']
    }
    if (raw['stagedPaths'] !== undefined) {
        if (!isBoundedStringArray(raw['stagedPaths'])) return null
        out.stagedPaths = raw['stagedPaths']
    }
    if (raw['modifiedPaths'] !== undefined) {
        if (!isBoundedStringArray(raw['modifiedPaths'])) return null
        out.modifiedPaths = raw['modifiedPaths']
    }
    return out
}
