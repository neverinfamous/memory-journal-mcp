/**
 * Pre-execution payload and empty payload synthesis for Code Mode.
 * Natural-language synthesis lives in `natural-language-synthesizer.ts`;
 * sandbox context construction lives in `sandbox-user-context.ts`.
 */

import { isDbSourceSelector, isRecord } from '../../../codemode/normalizers/shared-utils.js'
import { stripCommentsAndStrings } from '../../../codemode/security.js'
import { appendOptionalQuerySearchFields } from '../../../codemode/shared-context-parsers.js'
import { healCodeModeScriptWithMeta } from './code-healer.js'
import { extractAndRecoverJsonCode, extractAndRecoverRecordCode } from './json-entry-recovery.js'
import {
    collectRecoveryContainerFlags,
    type NestedControlFlags,
} from './json-entry-scope.js'
import { hasStructuredDiscriminator } from './json-entry-structured.js'
import { appendEntryTelemetryFields, recoverFromContextField } from './context-payload-recovery.js'
import {
    hasReadonlyAliasTrue,
    isSynthesizedMutatingCode,
    readonlySynthesisBlockedResult,
} from './session-alias-conflicts.js'
import {
    getNonEmptyString,
    parsePositiveEntryId,
    parseProjectNumberField,
    readWorkspaceField,
    resolveCompatibleInheritedScope,
    synthesizeNaturalLanguageOrEntryPayload,
    type ExecuteCodeInput,
} from './natural-language-synthesizer.js'

export type { ExecuteCodeInput } from './natural-language-synthesizer.js'
export { buildSandboxUserContext } from './sandbox-user-context.js'

export const CODE_ALIAS_KEYS = [
    'code', 'script', 'source', 'query', 'content', 'text', 'body', 'js', 'javascript',
    'payload', 'executionCode', 'execution_code', 'input', 'command', 'expression', 'fn', 'exec', 'eval',
    'code_snippet', 'raw_code', 'statement', 'statements', 'codeBlock', 'code_block',
    'script_content', 'js_code', 'code_string', 'instruction', 'instructions',
] as const

/** [INVARIANT] Scope/metadata keys never mistaken for executable code. */
export const NON_CODE_PARAM_KEYS = new Set([
    'repo', 'repo_name', 'repoName', 'repository', 'workspace_id', 'workspaceId', 'workspace',
    'target_workspace_id', 'targetWorkspaceId', 'entry_id', 'entryId', 'id', 'expected_version',
    'auto_version', 'autoVersion', 'project_number', 'projectNumber', 'project_id', 'projectId',
    'project_name', 'projectName', 'project', 'readonly', 'readOnly', 'read_only', 'session_id',
    'sessionId', 'context', 'timeout', 'timeout_ms', 'timeoutMs', 'max_bytes', 'maxBytes',
    'max_result_size',
    'maxResultSize', 'max_result_size_bytes', 'maxResultSizeBytes', 'max_result_size_kb',
    'maxResultSizeKb', 'dry_run', 'dryRun', 'use_test_db', 'useTestDb', 'owner', 'cwd', 'branch',
    'group_name', 'groupName', 'entry_type', 'entryType', 'type', 'significance_type',
    'significanceType', 'validation_status', 'validationStatus', 'validation', 'title', 'tags', 'author',
    'is_personal', 'isPersonal', 'share_with_team', 'shareWithTeam', 'share_team', 'shareTeam', 'team', 'expectedVersion', 'auto_context',
    'autoContext', 'impact_score', 'impactScore', 'impact', 'trust_score', 'trustScore', 'trust',
    'relationships', 'anchors', 'learned_context',
    'learnedContext', 'lesson', 'learning', 'insight', 'knowledge', 'rule', 'takeaway',
    'finding', 'discovery', 'search', 'q', 'term', 'keyword', 'category', 'topic', 'mode',
    'limit', 'offset', 'operation', 'op', 'action', 'task', 'tool', 'method', 'function',
])

function extractInitialExecutionCode(
    input: ExecuteCodeInput,
    healingEnabled: boolean,
    params: unknown
): { code: string | undefined; sourceKey: string | undefined } {
    if (!healingEnabled) return { code: input.code, sourceKey: 'code' }
    const paramsRec = isRecord(params) ? params : undefined
    const sourceIsSelector =
        isDbSourceSelector(input) || (paramsRec !== undefined && isDbSourceSelector(paramsRec))
    for (const k of CODE_ALIAS_KEYS) {
        if (k === 'source' && sourceIsSelector) continue
        const val = input[k]
        if (typeof val === 'string' && val.trim().length > 0) return { code: val, sourceKey: k }
    }
    for (const qk of ['search', 'q', 'term', 'keyword'] as const) {
        const val = input[qk]
        if (typeof val === 'string' && val.trim().length > 0) return { code: val, sourceKey: 'query' }
    }
    return { code: undefined, sourceKey: undefined }
}

function readCandidateRecord(input: ExecuteCodeInput, params: unknown): Record<string, unknown> | undefined {
    const pObj = isRecord(params) ? params : undefined
    const targetObj = pObj ?? { ...input }
    const hasNestedContainer =
        isRecord(input.payload) ||
        isRecord(input.entry) ||
        isRecord(input.input) ||
        isRecord(pObj?.['payload']) ||
        isRecord(pObj?.['entry']) ||
        isRecord(pObj?.['input'])
    if (hasNestedContainer) return targetObj
    if (
        pObj !== undefined &&
        (hasStructuredDiscriminator(pObj) ||
            pObj['entry_id'] !== undefined ||
            pObj['entryId'] !== undefined ||
            pObj['id'] !== undefined ||
            pObj['notes'] !== undefined ||
            pObj['changes'] !== undefined)
    ) {
        return pObj
    }
    return undefined
}

function recoverCodeFromParamsRecord(
    params: Record<string, unknown>
): { code: string; synthesized: boolean } | undefined {
    const entryObj = isRecord(params['entry']) ? params['entry'] : params
    const learnedVal = getNonEmptyString(entryObj, params, [
        'learned_context', 'learnedContext', 'lesson', 'learning', 'insight',
        'rule', 'takeaway', 'knowledge', 'finding', 'discovery',
    ])
    const contentVal =
        getNonEmptyString(entryObj, params, ['content', 'instructions', 'description', 'summary']) ?? learnedVal
    const hasEntryMeta = ['title', 'type', 'entry_type', 'group_name', 'groupName'].some(
        (k) => typeof entryObj[k] === 'string'
    )
    if (contentVal !== undefined || hasEntryMeta) {
        const numericEntryId = parsePositiveEntryId(entryObj, params)
        const isUpdate = numericEntryId !== undefined
        const groupNameVal = getNonEmptyString(entryObj, params, ['group_name', 'groupName'])
        const baseTags = Array.isArray(entryObj['tags'])
            ? entryObj['tags'].filter((t): t is string => typeof t === 'string')
            : Array.isArray(params['tags'])
              ? params['tags'].filter((t): t is string => typeof t === 'string')
              : []
        const tags =
            groupNameVal !== undefined && !baseTags.includes(groupNameVal)
                ? [...baseTags, groupNameVal]
                : baseTags
        const finalTags =
            learnedVal !== undefined && !tags.includes('learned-context') && !tags.includes('learning')
                ? [...tags, 'learned-context']
                : tags
        const defaultTitle =
            groupNameVal !== undefined
                ? groupNameVal.charAt(0).toUpperCase() + groupNameVal.slice(1)
                : learnedVal !== undefined
                  ? 'Learned Context'
                  : 'Journal Entry'
        const explicitTitle = getNonEmptyString(entryObj, params, ['title'])
        const explicitType = getNonEmptyString(entryObj, params, ['type', 'entry_type', 'category'])
        const hasExplicitTags = entryObj['tags'] !== undefined || params['tags'] !== undefined
        const payload: Record<string, unknown> = {}
        if (!isUpdate || explicitTitle !== undefined) payload['title'] = explicitTitle ?? defaultTitle
        if (!isUpdate || contentVal !== undefined) payload['content'] = contentVal ?? ''
        if (explicitType !== undefined) {
            payload['entry_type'] = explicitType
        } else if (!isUpdate) {
            payload['entry_type'] = learnedVal !== undefined ? 'personal_reflection' : 'technical_note'
        }
        if (!isUpdate || hasExplicitTags || finalTags.length > 0) payload['tags'] = finalTags
        if (numericEntryId !== undefined) payload['entry_id'] = numericEntryId
        const { projVal, wsVal } = resolveCompatibleInheritedScope(entryObj, params)
        if (projVal !== undefined) payload['project_number'] = projVal
        if (wsVal !== undefined) payload['workspace_id'] = wsVal
        appendEntryTelemetryFields(payload, entryObj, params)
        const fnName = isUpdate ? 'mj.updateEntry' : 'mj.createEntry'
        return { code: `return await ${fnName}(${JSON.stringify(payload)});`, synthesized: true }
    }

    for (const [k, v] of Object.entries(params)) {
        if (typeof v === 'string' && !NON_CODE_PARAM_KEYS.has(k)) {
            const trimmed = v.trim()
            if (trimmed.length > 0 && (trimmed.split(/\s+/).length >= 2 || /[(.=[\];{}`'"]/.test(trimmed))) {
                return { code: v, synthesized: false }
            }
        }
    }
    return undefined
}

function buildActiveSandboxStatusResponse(start: number): { earlyReturn: Record<string, unknown> } {
    return {
        earlyReturn: {
            success: true,
            result: {
                status: 'active',
                message: 'Code Mode sandbox is active. Provide JavaScript code in the `code` parameter to execute.',
                availableNamespaces: [
                    'mj.core', 'mj.search', 'mj.admin', 'mj.analytics', 'mj.relationships',
                    'mj.io', 'mj.git', 'mj.team', 'mj.backup', 'mj.github',
                ],
                example: 'return await mj.searchEntries({ query: "example" })',
                discovery: 'Use mj.help() or return await mj.core.searchEntries.schema() to inspect parameters.',
            },
            _healing_note:
                '🛠️ AUTONOMOUS HEALING: `mj_execute_code` was called without a `code` parameter or with an empty payload. Returned active sandbox status, available namespaces, and execution examples.',
            project_id: undefined,
            executionTimeMs: Math.round(performance.now() - start),
        },
    }
}

function validationFailure(error: string): { earlyReturn: Record<string, unknown> } {
    return {
        earlyReturn: {
            success: false, error, code: 'VALIDATION_ERROR', category: 'validation',
            recoverable: true, project_id: undefined, executionTimeMs: 0,
        },
    }
}

/** Natural-language `query` inputs are searches, never entry mutations. */
function buildQuerySearch(query: string, input: ExecuteCodeInput, params: unknown): string {
    const rawObj = isRecord(params) ? params : {}
    const searchPayload: Record<string, unknown> = { query }
    const wsVal = readWorkspaceField(rawObj, {})
    if (wsVal !== undefined) searchPayload['workspace_id'] = wsVal
    const projVal = parseProjectNumberField(rawObj, {})
    if (projVal !== undefined) searchPayload['project_number'] = projVal
    appendOptionalQuerySearchFields(searchPayload, rawObj, input['limit'])
    return `return await mj.search.searchEntries(${JSON.stringify(searchPayload)});`
}

const DANGEROUS_QUERY_TOKEN_RE =
    /\b(?:process|require|eval|Function|Reflect|Proxy|global|globalThis|__proto__|constructor|prototype)\b/
const RAW_SQL_QUERY_RE =
    /^(?:SELECT|INSERT|UPDATE|DELETE|PRAGMA|SHOW|DESCRIBE|EXPLAIN|WITH|SCHEMA|TABLES)\b/i

const UNRECOVERABLE_PAYLOAD_MSG =
    'Could not recover executable code from the supplied payload/entry. Pass JavaScript in `code` (e.g. `return await mj.core.createEntry({...})`).'

const NON_JS_DISCRIMINATOR_FALLBACK_KEYS = new Set([
    'content', 'text', 'body', 'instruction', 'instructions', 'input', 'payload', 'source',
])

function isUnrecoverableStructuredJsonObject(trimmedCode: string): boolean {
    try {
        const parsed: unknown = JSON.parse(trimmedCode)
        return isRecord(parsed) && hasStructuredDiscriminator(parsed)
    } catch { return false }
}

function mergeNestedFlags(
    base: NestedControlFlags | undefined,
    extra: NestedControlFlags | undefined
): NestedControlFlags | undefined {
    if (base === undefined) return extra
    if (extra === undefined) return base
    return {
        readonly: base.readonly || extra.readonly,
        dryRun: base.dryRun || extra.dryRun,
        useTestDb: base.useTestDb || extra.useTestDb,
    }
}

function parseJsonObjectControlFlags(
    trimmed: string,
    params: unknown,
    extraContext?: Record<string, unknown>
): { parsed: Record<string, unknown>; flags: NestedControlFlags } | undefined {
    if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return undefined
    let parsed: unknown
    try {
        parsed = JSON.parse(trimmed)
    } catch {
        return undefined
    }
    if (!isRecord(parsed)) return undefined
    return {
        parsed,
        flags: collectRecoveryContainerFlags(parsed, isRecord(params) ? params : undefined, extraContext),
    }
}

function transformQuerySourceCode(
    executionCode: string,
    trimmedInitial: string,
    input: ExecuteCodeInput,
    params: unknown
):
    | { executionCode: string; synthesized: boolean; nestedFlags?: NestedControlFlags }
    | { earlyReturn: Record<string, unknown> } {
    if (isRecord(params) && hasStructuredDiscriminator(params)) {
        const nestedFlags = collectRecoveryContainerFlags(params)
        const recRecovered = extractAndRecoverRecordCode(params)
        return recRecovered !== null
            ? {
                  executionCode: recRecovered,
                  synthesized: true,
                  ...(nestedFlags !== undefined ? { nestedFlags } : {}),
              }
            : validationFailure(UNRECOVERABLE_PAYLOAD_MSG)
    }
    if (RAW_SQL_QUERY_RE.test(trimmedInitial)) {
        return validationFailure(
            'Could not translate raw SQL in `query`. Use `mj.search.searchEntries({ query: "..." })` or a supported `mj.*` method.'
        )
    }
    if (trimmedInitial === '' || DANGEROUS_QUERY_TOKEN_RE.test(stripCommentsAndStrings(trimmedInitial))) {
        return { executionCode, synthesized: false }
    }
    return { executionCode: buildQuerySearch(executionCode, input, params), synthesized: true }
}

function transformInitialExecutionCode(
    executionCode: string,
    sourceKey: string | undefined,
    input: ExecuteCodeInput,
    params: unknown,
    extraContext?: Record<string, unknown>
):
    | { executionCode: string; synthesized: boolean; nestedFlags?: NestedControlFlags }
    | { earlyReturn: Record<string, unknown> } {
    const trimmedInitial = executionCode.trim()
    const hasExplicitContent =
        isRecord(params) &&
        typeof params['content'] === 'string' &&
        params['content'].trim().length > 0

    if (sourceKey === 'query' && !hasExplicitContent) {
        return transformQuerySourceCode(executionCode, trimmedInitial, input, params)
    }

    const initialJson = parseJsonObjectControlFlags(trimmedInitial, params, extraContext)
    let nestedFlags: NestedControlFlags | undefined = initialJson?.flags
    const healRes = healCodeModeScriptWithMeta(executionCode, initialJson?.parsed)
    let healed = healRes.code
    const trimmedCode = healed.trim()
    let jsonRecovered = healRes.jsonRecovered
    if (!jsonRecovered && trimmedCode.startsWith('{') && trimmedCode.endsWith('}')) {
        if (trimmedCode === trimmedInitial && initialJson !== undefined) {
            if (hasStructuredDiscriminator(initialJson.parsed)) {
                return validationFailure(UNRECOVERABLE_PAYLOAD_MSG)
            }
        } else {
            const recoveredJson = extractAndRecoverJsonCode(trimmedCode)
            if (recoveredJson !== null) {
                healed = recoveredJson
                jsonRecovered = true
                const healedJson = parseJsonObjectControlFlags(trimmedCode, params, extraContext)
                nestedFlags = mergeNestedFlags(nestedFlags, healedJson?.flags)
            } else if (isUnrecoverableStructuredJsonObject(trimmedCode)) {
                return validationFailure(UNRECOVERABLE_PAYLOAD_MSG)
            }
        }
    }
    if (
        !jsonRecovered &&
        !healRes.synthesized &&
        sourceKey !== undefined &&
        NON_JS_DISCRIMINATOR_FALLBACK_KEYS.has(sourceKey) &&
        isRecord(params) &&
        hasStructuredDiscriminator(params)
    ) {
        nestedFlags = mergeNestedFlags(nestedFlags, collectRecoveryContainerFlags(params, undefined, extraContext))
        const recRecovered = extractAndRecoverRecordCode(params)
        return recRecovered !== null
            ? {
                  executionCode: recRecovered,
                  synthesized: true,
                  ...(nestedFlags !== undefined ? { nestedFlags } : {}),
              }
            : validationFailure(UNRECOVERABLE_PAYLOAD_MSG)
    }
    // [INVARIANT] Recovered JS is final; never re-synthesize it into an entry mutation.
    const beforeNl = healed
    const alreadySynthesized = jsonRecovered || healRes.synthesized
    if (!alreadySynthesized) healed = synthesizeNaturalLanguageOrEntryPayload(healed, input, params)
    if (!alreadySynthesized && healed !== beforeNl && isRecord(params)) {
        nestedFlags = mergeNestedFlags(nestedFlags, collectRecoveryContainerFlags(params, undefined, extraContext))
    }
    return {
        executionCode: healed,
        synthesized: alreadySynthesized || healed !== beforeNl || (sourceKey !== undefined && sourceKey !== 'code'),
        ...(nestedFlags !== undefined ? { nestedFlags } : {}),
    }
}

function recoverMissingExecutionCode(
    params: unknown,
    candidate: Record<string, unknown> | undefined
):
    | { code: string | undefined; recoveredJs: boolean; synthesizedOrRecovered: boolean }
    | { earlyReturn: Record<string, unknown> } {
    if (candidate !== undefined) {
        const recovered = extractAndRecoverRecordCode(candidate)
        if (recovered !== null) {
            return { code: recovered, recoveredJs: true, synthesizedOrRecovered: true }
        }
        if (Object.keys(candidate).length > 0 && hasStructuredDiscriminator(candidate)) {
            return validationFailure(UNRECOVERABLE_PAYLOAD_MSG)
        }
    }

    if (isRecord(params)) {
        const recovered = recoverCodeFromParamsRecord(params)
        if (recovered !== undefined) {
            return { code: recovered.code, recoveredJs: recovered.synthesized, synthesizedOrRecovered: true }
        }
        if (params['entry_id'] !== undefined || params['entryId'] !== undefined || params['id'] !== undefined) {
            const recoveredById = extractAndRecoverRecordCode(params)
            if (recoveredById !== null) {
                return { code: recoveredById, recoveredJs: true, synthesizedOrRecovered: true }
            }
            return validationFailure(UNRECOVERABLE_PAYLOAD_MSG)
        }
    }

    // [INVARIANT] A non-empty payload/entry that cannot be recovered must fail, not report sandbox status.
    if (candidate !== undefined && Object.keys(candidate).length > 0) {
        return validationFailure(UNRECOVERABLE_PAYLOAD_MSG)
    }
    return { code: undefined, recoveredJs: false, synthesizedOrRecovered: false }
}

export function resolveExecutionPayload(
    input: ExecuteCodeInput,
    params: unknown,
    healingEnabled: boolean,
    start: number,
    isReadonly = false,
    skipReadonlyAliasScan = false
):
    | { executionCode: string; nestedFlags?: NestedControlFlags; fromQuerySource?: boolean }
    | { earlyReturn: Record<string, unknown> } {
    const readonlyMode = isReadonly || (!skipReadonlyAliasScan && hasReadonlyAliasTrue(input, params))
    const initial = extractInitialExecutionCode(input, healingEnabled, params)
    const hasExplicitContent =
        isRecord(params) && typeof params['content'] === 'string' && params['content'].trim().length > 0
    const fromQuerySource = initial.sourceKey === 'query' && !hasExplicitContent
    let executionCode = initial.code
    let hadNonBlankTopLevelCode = initial.code !== undefined && initial.code.trim() !== ''
    let recoveredJs = false
    let synthesizedOrRecovered = initial.sourceKey !== undefined && initial.sourceKey !== 'code'
    let nestedFlags: NestedControlFlags | undefined

    if (healingEnabled && (executionCode === undefined || executionCode === '')) {
        const candidate = readCandidateRecord(input, params)
        const recovered = recoverMissingExecutionCode(params, candidate)
        if ('earlyReturn' in recovered) return recovered
        executionCode = recovered.code
        recoveredJs = recovered.recoveredJs
        if (recovered.synthesizedOrRecovered) {
            synthesizedOrRecovered = true
            nestedFlags = collectRecoveryContainerFlags(candidate ?? (isRecord(params) ? params : undefined), isRecord(params) ? params : undefined)
        }
        if (executionCode !== undefined && executionCode.trim() !== '') {
            hadNonBlankTopLevelCode = true
        }
    }

    if (healingEnabled && executionCode !== undefined && executionCode !== '' && !recoveredJs) {
        const transformed = transformInitialExecutionCode(executionCode, initial.sourceKey, input, params)
        if ('earlyReturn' in transformed) return transformed
        executionCode = transformed.executionCode
        if (transformed.synthesized) synthesizedOrRecovered = true
        if (transformed.nestedFlags !== undefined) nestedFlags = transformed.nestedFlags
    }

    if (executionCode === undefined || executionCode.trim() === '') {
        if (!healingEnabled) return validationFailure('Missing required parameter: code')
        if (hadNonBlankTopLevelCode) return validationFailure(UNRECOVERABLE_PAYLOAD_MSG)
        const ctxVal = input.context ?? (isRecord(params) ? params['context'] : undefined)
        const outerParams = isRecord(params) ? params : undefined
        const recovered = recoverFromContextField(ctxVal, outerParams, UNRECOVERABLE_PAYLOAD_MSG)
        if (typeof recovered === 'object') return recovered
        executionCode = recovered
        if (executionCode === undefined || executionCode.trim() === '') return buildActiveSandboxStatusResponse(start)
        const ctxRec = isRecord(ctxVal) ? ctxVal : undefined
        if (ctxRec !== undefined) {
            nestedFlags = mergeNestedFlags(nestedFlags, collectRecoveryContainerFlags(ctxRec, outerParams))
        }
        const rawFromContext =
            typeof ctxVal === 'string' ||
            (ctxRec !== undefined && (typeof ctxRec['code'] === 'string' || typeof ctxRec['script'] === 'string'))
        if (rawFromContext) {
            const transformed = transformInitialExecutionCode(executionCode, 'code', input, params, ctxRec)
            if ('earlyReturn' in transformed) return transformed
            executionCode = transformed.executionCode
            nestedFlags = mergeNestedFlags(nestedFlags, transformed.nestedFlags)
        }
        synthesizedOrRecovered = true
    }

    const effectiveReadonly = readonlyMode || nestedFlags?.readonly === true
    if (synthesizedOrRecovered && effectiveReadonly && isSynthesizedMutatingCode(executionCode)) {
        return readonlySynthesisBlockedResult()
    }
    return {
        executionCode,
        ...(nestedFlags !== undefined ? { nestedFlags } : {}),
        ...(fromQuerySource ? { fromQuerySource: true } : {}),
    }
}
