/**
 * Context-field payload recovery and entry telemetry helpers.
 */

import { safeJsonForJs } from './safe-json-js.js'
import { appendOptionalQuerySearchFields } from '../../../codemode/shared-context-parsers.js'
import { isRecord } from '../../../codemode/normalizers/shared-utils.js'
import { extractAndRecoverRecordCode } from './json-entry-recovery.js'
import { hasUseTestDbFlag, resolveNestedControlFlags } from './json-entry-scope.js'
import { hasStructuredDiscriminator } from './json-entry-structured.js'
import {
    appendSharedEntryFlags,
    getNonEmptyString,
    parsePositiveEntryId,
    resolveCompatibleInheritedScope,
} from './natural-language-synthesizer.js'

const MAX_RECOVERED_CONTEXT_CODE_BYTES = 50 * 1024

function recoveryValidationFailure(error: string): { earlyReturn: Record<string, unknown> } {
    return {
        earlyReturn: {
            success: false,
            error,
            code: 'VALIDATION_ERROR',
            category: 'validation',
            recoverable: true,
            project_id: undefined,
            executionTimeMs: 0,
        },
    }
}

function oversizedContextFailure(): { earlyReturn: Record<string, unknown> } {
    return recoveryValidationFailure(
        `Recovered context code exceeds maximum length of ${String(MAX_RECOVERED_CONTEXT_CODE_BYTES)} bytes.`
    )
}

export function appendEntryTelemetryFields(
    payload: Record<string, unknown>,
    primary: Record<string, unknown>,
    secondary: Record<string, unknown>
): void {
    const sessVal = getNonEmptyString(primary, secondary, ['session_id', 'sessionId'])
    if (sessVal !== undefined) payload['session_id'] = sessVal
    const impactVal =
        primary['impact_score'] ?? primary['impactScore'] ?? primary['impact'] ??
        secondary['impact_score'] ?? secondary['impactScore'] ?? secondary['impact']
    if (typeof impactVal === 'number' && Number.isFinite(impactVal)) payload['impact_score'] = impactVal
    const trustVal =
        primary['trust_score'] ?? primary['trustScore'] ?? primary['trust'] ??
        secondary['trust_score'] ?? secondary['trustScore'] ?? secondary['trust']
    if (typeof trustVal === 'number' && Number.isFinite(trustVal)) payload['trust_score'] = trustVal
    const valStatus = getNonEmptyString(primary, secondary, ['validation_status', 'validationStatus', 'validation'])
    if (valStatus !== undefined) payload['validation_status'] = valStatus
    const autoCtx =
        primary['auto_context'] ?? primary['autoContext'] ??
        secondary['auto_context'] ?? secondary['autoContext']
    if (autoCtx !== undefined) payload['auto_context'] = autoCtx
    appendSharedEntryFlags(payload, primary, secondary)
}

function synthesizeContextEntryCall(
    ctxVal: Record<string, unknown>,
    outerFallback: Record<string, unknown>,
    rawBody: string,
    wsVal: string | undefined,
    projVal: number | string | undefined
): string | { earlyReturn: Record<string, unknown> } {
    if (Buffer.byteLength(rawBody, 'utf-8') > MAX_RECOVERED_CONTEXT_CODE_BYTES) {
        return oversizedContextFailure()
    }
    const numericEntryId = parsePositiveEntryId(ctxVal, outerFallback)
    const isUpdate = numericEntryId !== undefined
    const explicitTitle = getNonEmptyString(ctxVal, {}, ['title'])
    const explicitType = getNonEmptyString(ctxVal, {}, ['type', 'entry_type', 'category'])
    const entryPayload: Record<string, unknown> = { content: rawBody }
    if (!isUpdate || explicitTitle !== undefined) {
        entryPayload['title'] = explicitTitle ?? 'Journal Entry'
    }
    if (explicitType !== undefined) entryPayload['entry_type'] = explicitType
    else if (!isUpdate) entryPayload['entry_type'] = 'technical_note'
    const rawTagsVal = ctxVal['tags'] !== undefined ? ctxVal['tags'] : outerFallback['tags']
    if (Array.isArray(rawTagsVal)) {
        const cleanTags = rawTagsVal.filter((t): t is string => typeof t === 'string')
        if (cleanTags.length > 0 || isUpdate || rawTagsVal === ctxVal['tags']) {
            entryPayload['tags'] = cleanTags
        }
    }
    if (numericEntryId !== undefined) entryPayload['entry_id'] = numericEntryId
    if (wsVal !== undefined) entryPayload['workspace_id'] = wsVal
    if (projVal !== undefined) entryPayload['project_number'] = projVal
    appendEntryTelemetryFields(entryPayload, ctxVal, outerFallback)
    const fnName = isUpdate ? 'mj.updateEntry' : 'mj.createEntry'
    const synthesized = `return await ${fnName}(${safeJsonForJs(entryPayload)});`
    return Buffer.byteLength(synthesized, 'utf-8') <= MAX_RECOVERED_CONTEXT_CODE_BYTES
        ? synthesized
        : oversizedContextFailure()
}

// [BOUNDARY] Runs resolveNestedControlFlags fail-closed before dispatch; raw inputs and synthesized JS are capped at 50 KiB.
export function recoverFromContextField(
    ctxVal: unknown,
    outerParams?: Record<string, unknown>,
    unrecoverableMessage = 'Could not recover executable code from the supplied payload/entry. Pass JavaScript in `code` (e.g. `return await mj.core.createEntry({...})`).'
): string | { earlyReturn: Record<string, unknown> } | undefined {
    if (typeof ctxVal === 'string' && ctxVal.trim().length > 0) {
        return Buffer.byteLength(ctxVal, 'utf-8') <= MAX_RECOVERED_CONTEXT_CODE_BYTES
            ? ctxVal
            : oversizedContextFailure()
    }
    if (!isRecord(ctxVal)) return undefined

    const outerFallback = outerParams ?? {}
    resolveNestedControlFlags(outerFallback, ctxVal)
    if (typeof ctxVal['code'] === 'string' && ctxVal['code'].trim().length > 0) {
        return Buffer.byteLength(ctxVal['code'], 'utf-8') <= MAX_RECOVERED_CONTEXT_CODE_BYTES
            ? ctxVal['code']
            : oversizedContextFailure()
    }
    if (typeof ctxVal['script'] === 'string' && ctxVal['script'].trim().length > 0) {
        return Buffer.byteLength(ctxVal['script'], 'utf-8') <= MAX_RECOVERED_CONTEXT_CODE_BYTES
            ? ctxVal['script']
            : oversizedContextFailure()
    }
    if (hasStructuredDiscriminator(ctxVal)) {
        const recoveredCtx = extractAndRecoverRecordCode(ctxVal, outerParams)
        if (recoveredCtx === null) return recoveryValidationFailure(unrecoverableMessage)
        return Buffer.byteLength(recoveredCtx, 'utf-8') <= MAX_RECOVERED_CONTEXT_CODE_BYTES
            ? recoveredCtx
            : oversizedContextFailure()
    }
    if (typeof ctxVal['query'] === 'string' && ctxVal['query'].trim().length > 0) {
        if (Buffer.byteLength(ctxVal['query'], 'utf-8') > MAX_RECOVERED_CONTEXT_CODE_BYTES) {
            return oversizedContextFailure()
        }
        const { wsVal, projVal } = resolveCompatibleInheritedScope(ctxVal, outerFallback, false)
        const searchPayload: Record<string, unknown> = { query: ctxVal['query'] }
        if (wsVal !== undefined) searchPayload['workspace_id'] = wsVal
        if (projVal !== undefined) searchPayload['project_number'] = projVal
        if (hasUseTestDbFlag(ctxVal, outerFallback)) searchPayload['use_test_db'] = true
        appendOptionalQuerySearchFields(searchPayload, ctxVal, outerFallback['limit'])
        const synthesized = `return await mj.searchEntries(${safeJsonForJs(searchPayload)});`
        return Buffer.byteLength(synthesized, 'utf-8') <= MAX_RECOVERED_CONTEXT_CODE_BYTES
            ? synthesized
            : oversizedContextFailure()
    }
    const { wsVal, projVal } = resolveCompatibleInheritedScope(ctxVal, outerFallback, true)
    const rawBody =
        typeof ctxVal['content'] === 'string'
            ? ctxVal['content']
            : typeof ctxVal['instructions'] === 'string'
              ? ctxVal['instructions']
              : undefined
    if (rawBody !== undefined && rawBody.trim().length > 0) {
        return synthesizeContextEntryCall(ctxVal, outerFallback, rawBody, wsVal, projVal)
    }
    return undefined
}

export function buildActiveSandboxStatusResponse(start: number): { earlyReturn: Record<string, unknown> } {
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
                example: 'return await mj.search.searchEntries({ query: "example" })',
                discovery: 'Use mj.help() or return await mj.search.searchEntries.schema() to inspect parameters.',
            },
            _healing_note:
                '🛠️ AUTONOMOUS HEALING: `mj_execute_code` was called without a `code` parameter or with an empty payload. Returned active sandbox status, available namespaces, and execution examples.',
            project_id: undefined,
            executionTimeMs: Math.round(performance.now() - start),
        },
    }
}

export function validationFailure(error: string): { earlyReturn: Record<string, unknown> } {
    return {
        earlyReturn: {
            success: false, error, code: 'VALIDATION_ERROR', category: 'validation',
            recoverable: true, project_id: undefined, executionTimeMs: 0,
        },
    }
}

export const CODE_ALIAS_KEYS = [
    'code', 'script', 'source', 'query', 'content', 'text', 'body', 'js', 'javascript',
    'payload', 'executionCode', 'execution_code', 'input', 'command', 'expression', 'fn', 'exec', 'eval',
    'code_snippet', 'raw_code', 'statement', 'statements', 'codeBlock', 'code_block',
    'script_content', 'js_code', 'code_string', 'instruction', 'instructions',
] as const

export const JS_CODE_ALIAS_KEYS = [
    'code', 'script', 'js', 'javascript', 'eval', 'source', 'expression', 'fn', 'exec', 'command',
    'executionCode', 'execution_code', 'code_snippet', 'raw_code', 'statement', 'statements', 'codeBlock', 'code_block',
    'script_content', 'js_code', 'code_string',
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
