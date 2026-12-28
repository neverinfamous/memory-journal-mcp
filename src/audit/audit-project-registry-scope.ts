/**
 * Project-registry named-call audit scope extraction helpers.
 *
 * [INTENT]: Isolated from `audit-line-parser.ts` to keep both modules well below
 * the 470-line proactive split threshold while preserving exact named-call
 * workspace/project attribution semantics.
 * [BOUNDARY]: Requires cross-alias agreement, case-insensitive `new_name`/`newName`
 * equality, and propagates `overlong` flags for downstream audit clamping.
 */

import { methodTokens } from '../codemode/method-tokens.js'
import { getToolGroup } from '../filtering/tool-filter.js'
import { projectAliasTarget } from '../handlers/tools/core/dummy-healing/alias-catalog.js'
import { isForbiddenProjectKey } from '../utils/project-registry-guards.js'
import { parsePositiveProjectNumber } from '../utils/safe-positive-int.js'
import { scrubBoundedLogString } from '../utils/sanitize-value-helpers.js'
import { sanitizeErrorForLogging } from '../utils/security-utils.js'

const PROJECT_REGISTRY_NAMED_TOOLS = new Set([
    'register_project',
    'update_project',
    'delete_project',
    'get_project',
])
const PROJECT_REGISTRY_PREFIX_TOKENS = new Set(['mj', 'core', 'admin', 'projects'])
const PROJECT_REGISTRY_SHORT_VERBS = new Set(['register', 'update', 'delete', 'get'])
const PROJECT_REGISTRY_NAME_KEYS = [
    'name',
    'project_name',
    'projectName',
    'project',
    'Project',
    'repo',
    'repo_name',
    'repoName',
    'repository',
] as const
const PROJECT_REGISTRY_HINT_KEYS = [
    'absolute_path',
    'absolutePath',
    'new_name',
    'newName',
    'audit_profile',
    'auditProfile',
] as const

function isNumericProjValue(val: unknown): boolean {
    if (typeof val === 'number') return true
    if (typeof val !== 'string') return false
    return parsePositiveProjectNumber(val) !== undefined || /^-?\d+$/.test(val.trim())
}

export function isProjectRegistryNamedCall(
    rec: Record<string, unknown>,
    toolName?: string
): boolean {
    if (toolName !== undefined) {
        if (PROJECT_REGISTRY_NAMED_TOOLS.has(toolName)) return true
        if (projectAliasTarget(toolName) === 'get_project') return true
        if (getToolGroup(toolName) !== undefined) return false
        const tokens = methodTokens(toolName)
        const hadProjectsNs =
            tokens[0] === 'projects' || (tokens[0] === 'mj' && tokens[1] === 'projects')
        let start = 0
        while (start < tokens.length - 1 && PROJECT_REGISTRY_PREFIX_TOKENS.has(tokens[start] ?? '')) {
            start += 1
        }
        const key = tokens.slice(start).join('_')
        return (
            PROJECT_REGISTRY_NAMED_TOOLS.has(key) ||
            (hadProjectsNs && PROJECT_REGISTRY_SHORT_VERBS.has(key))
        )
    }
    return (
        Object.hasOwn(rec, 'name') &&
        PROJECT_REGISTRY_HINT_KEYS.some((k) => Object.hasOwn(rec, k) && rec[k] !== undefined)
    )
}

// [BOUNDARY] Requires cross-alias agreement, case-insensitive new_name/newName equality, and propagates overlong flags.
export function extractProjectRegistryNamedWorkspace(
    rec: Record<string, unknown>
):
    | { kind: 'absent' }
    | { kind: 'invalid' }
    | { kind: 'valid'; workspaceId: string; overlong?: boolean } {
    const candidates: unknown[] = []
    for (const k of PROJECT_REGISTRY_NAME_KEYS) {
        if (Object.hasOwn(rec, k) && rec[k] !== undefined) {
            if ((k === 'project' || k === 'Project') && isNumericProjValue(rec[k])) continue
            candidates.push(rec[k])
        }
    }
    if (Object.hasOwn(rec, 'id') && rec['id'] !== undefined && !isNumericProjValue(rec['id'])) {
        candidates.push(rec['id'])
    }
    if (candidates.length === 0) return { kind: 'absent' }
    let agreed: string | undefined
    let overlong = false
    for (const rawVal of candidates) {
        if (typeof rawVal !== 'string' || /[\p{Cc}\u2028\u2029]/u.test(rawVal)) return { kind: 'invalid' }
        const trimmed = rawVal.trim()
        if (trimmed === '' || trimmed === '*' || isForbiddenProjectKey(rawVal)) return { kind: 'invalid' }
        const cleaned = scrubBoundedLogString(trimmed, sanitizeErrorForLogging, 255)
        if (agreed !== undefined && agreed.toLowerCase() !== cleaned.toLowerCase()) {
            return { kind: 'invalid' }
        }
        agreed = cleaned
        if (rawVal.length > 255) overlong = true
    }
    for (const nk of ['new_name', 'newName'] as const) {
        if (!Object.hasOwn(rec, nk) || rec[nk] === undefined) continue
        const rawNew = rec[nk]
        if (
            typeof rawNew !== 'string' ||
            rawNew.length > 255 ||
            /[\p{Cc}\u2028\u2029]/u.test(rawNew) ||
            rawNew.trim() === '' ||
            rawNew.trim() === '*' ||
            isForbiddenProjectKey(rawNew) ||
            rawNew.trim().toLowerCase() !== agreed?.toLowerCase()
        ) {
            return { kind: 'invalid' }
        }
    }
    return agreed !== undefined
        ? { kind: 'valid', workspaceId: agreed, ...(overlong ? { overlong: true } : {}) }
        : { kind: 'invalid' }
}

export function extractProjectRegistryNamedProject(
    rec: Record<string, unknown>
): { kind: 'absent' } | { kind: 'invalid' } | { kind: 'valid'; projectNumber: number } {
    const vals: unknown[] = []
    for (const k of ['project', 'Project', 'id'] as const) {
        if (Object.hasOwn(rec, k) && rec[k] !== undefined && isNumericProjValue(rec[k])) {
            vals.push(rec[k])
        }
    }
    if (vals.length === 0) return { kind: 'absent' }
    let agreed: number | undefined
    for (const v of vals) {
        const parsed = parsePositiveProjectNumber(v)
        if (parsed === undefined) return { kind: 'invalid' }
        if (agreed !== undefined && agreed !== parsed) return { kind: 'invalid' }
        agreed = parsed
    }
    return agreed !== undefined ? { kind: 'valid', projectNumber: agreed } : { kind: 'invalid' }
}
