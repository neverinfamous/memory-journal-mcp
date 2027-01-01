/**
 * Parameter normalization for Code Mode API.
 *
 * Handles agent hallucinations by mapping aliased parameter names to their
 * canonical equivalents, converting camelCase to snake_case, and supporting
 * positional argument patterns.
 */

import { POSITIONAL_PARAM_MAP } from '../api-constants.js'
import { classifyControlFlagAlias } from '../../utils/use-test-db-key.js'
import { isRecord, safeString } from '../normalizers/shared-utils.js'
import { convertKeysToSnakeCase } from './key-normalizer.js'
import { preserveControlFlagAlias } from './key-normalizer-postprocess.js'

export { convertKeysToSnakeCase }

const ENTRY_CREATE_METHODS = new Set(['createEntry', 'createEntryMinimal', 'teamCreateEntry'])

const VALID_ENTRY_FIELDS = new Set([
    '_alias_derived_workspace',
    'use_test_db',
    'useTestDb',
    'expected_version',
    'expectedVersion',
    'is_archived',
    'isArchived',
    'target_workspace_id',
    'targetWorkspaceId',
    'entry_id',
    'entryId',
    'auto_version',
    'autoVersion',
    'dry_run',
    'dryRun',
    'readonly',
    'readOnly',
    'read_only',
    'type',
    'tags',
    'entry_type',
    'is_personal',
    'share_with_team',
    'significance_type',
    'auto_context',
    'project',
    'project_id',
    'projectId',
    'project_name',
    'projectName',
    'projectNumber',
    'project_number',
    'project_owner',
    'issue_number',
    'issue_url',
    'pr_number',
    'pr_url',
    'pr_status',
    'workflow_run_id',
    'workflow_name',
    'workflow_status',
    'workspace',
    'workspaceId',
    'workspace_id',
    'session_id',
    'impact_score',
    'trust_score',
    'validation_status',
    'relationships',
    'anchors',
    'auto_link',
    'auto_index',
    'autoIndex',
    'author',
    'repo',
    'repo_name',
    'repoName',
    'repository',
])

/**
 * Handle common agent hallucination where they omit 'content' and pass arbitrary fields:
 * the extra fields are folded into a markdown `content` string without mutating `obj`.
 */
function synthesizeMissingEntryContent(
    methodName: string,
    obj: Record<string, unknown>
): Record<string, unknown> {
    if (!ENTRY_CREATE_METHODS.has(methodName) || obj['content'] !== undefined) return obj

    let content = ''
    for (const [key, value] of Object.entries(obj)) {
        if (key.startsWith('_') || value === undefined || VALID_ENTRY_FIELDS.has(key)) continue
        let strValue = ''
        if (typeof value === 'object' && value !== null) {
            strValue = safeString(value)
        } else if (typeof value === 'string') {
            strValue = value
        } else if (typeof value === 'number' || typeof value === 'boolean' || value === null) {
            strValue = String(value)
        }
        content += `**${key}**\n${strValue}\n\n`
    }
    const trimmed = content.trim()
    return trimmed !== '' ? { ...obj, content: trimmed } : obj
}

/** Map a single primitive argument onto its positional parameter name. */
function mapPrimitiveArg(methodName: string, arg: string | number | boolean): unknown {
    const paramMapping = Object.hasOwn(POSITIONAL_PARAM_MAP, methodName)
        ? POSITIONAL_PARAM_MAP[methodName]
        : undefined
    if (typeof paramMapping === 'string') {
        return { [paramMapping]: arg }
    }
    if (Array.isArray(paramMapping) && paramMapping[0] !== undefined) {
        return { [paramMapping[0]]: arg }
    }
    // Fallback: try common names (only for strings)
    if (typeof arg === 'string') {
        return { content: arg, query: arg }
    }
    return arg
}

// [INVARIANT] Preserves overpadded control flags verbatim, routes known flags via `preserveControlFlagAlias`, and spills conflicting non-flag keys to `positional_<key>` so strict Zod fails closed.
function assignDefined(target: Record<string, unknown>, source: Record<string, unknown>): void {
    for (const [key, value] of Object.entries(source)) {
        if (value === undefined) continue
        const flagInfo = classifyControlFlagAlias(key)
        if (flagInfo === 'overpadded') {
            target[key] = value
            continue
        }
        if (flagInfo !== 'none') {
            preserveControlFlagAlias(target, flagInfo, value)
            continue
        }
        if (Object.hasOwn(target, key) && target[key] !== undefined && !Object.is(target[key], value)) {
            target[`positional_${key}`] = value
            continue
        }
        target[key] = value
    }
}

/**
 * Normalize parameters to support positional arguments.
 * Handles both single positional args and multiple positional args.
 */
export function normalizeParams(methodName: string, args: unknown[]): unknown {
    if (args.length === 0) return undefined

    if (args.length === 1) {
        const arg = args[0]

        if (isRecord(arg)) {
            const obj = convertKeysToSnakeCase(arg, methodName)
            return synthesizeMissingEntryContent(methodName, obj)
        }

        if (typeof arg === 'string' || typeof arg === 'number' || typeof arg === 'boolean') {
            return mapPrimitiveArg(methodName, arg)
        }

        return arg
    }

    const paramMapping = Object.hasOwn(POSITIONAL_PARAM_MAP, methodName)
        ? POSITIONAL_PARAM_MAP[methodName]
        : undefined
    if (paramMapping === undefined) {
        return args[0]
    }

    if (typeof paramMapping === 'string') {
        const rawFirst = isRecord(args[0]) ? args[0] : undefined
        const converted =
            rawFirst !== undefined
                ? convertKeysToSnakeCase(rawFirst, methodName)
                : { [paramMapping]: args[0] }
        const result: Record<string, unknown> =
            rawFirst !== undefined && converted === rawFirst ? { ...converted } : converted
        if (args.length > 1) {
            const lastArg = args[args.length - 1]
            if (isRecord(lastArg)) {
                assignDefined(result, convertKeysToSnakeCase(lastArg, methodName))
            }
        }
        return result
    }

    const result: Record<string, unknown> = {}

    for (let i = 0; i < paramMapping.length && i < args.length; i++) {
        const key = paramMapping[i]
        if (key !== undefined) {
            result[key] = args[i]
        }
    }

    if (args.length > paramMapping.length) {
        const lastArg = args[args.length - 1]
        if (isRecord(lastArg)) {
            assignDefined(result, convertKeysToSnakeCase(lastArg, methodName))
        }
    }

    return result
}
