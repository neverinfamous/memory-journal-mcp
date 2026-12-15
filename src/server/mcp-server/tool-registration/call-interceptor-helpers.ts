import {
    DUMMY_RESOURCE_TOOL_NAMES,
    DUMMY_LIST_RESOURCE_TOOL_NAMES,
    DUMMY_LIST_PROMPT_TOOL_NAMES,
    DUMMY_GET_PROMPT_TOOL_NAMES,
    DUMMY_FILE_VIEW_TOOL_NAMES,
    extractUriFromArgs,
    handleReadResource,
    handlePrompt,
    handleListResources,
    handleListPrompts,
    handleGetPrompt,
} from '../../../handlers/tools/core/dummy-healing.js'
import {
    extractEntryToResourceRewriteTarget,
    extractMemoryUriFromFileViewArgs,
} from '../../../audit/audit-filter-helpers.js'
import { PROMPT_NAME_ARG_KEYS } from '../../../audit/audit-prompt-codemode-scope.js'
import { getBaseUri } from '../../../handlers/resources/shared.js'
import {
    getSerializedPayloadJson,
    injectTokenEstimate,
} from '../../../observability/token-estimator.js'
import type { ProjectRegistryEntry, ToolContext } from '../../../types/index.js'
import type { PromptDefinition } from '../../registration.js'
import type { FallbackAccessTarget } from './fallback-interceptors.js'
import { TOOL_GROUPS } from '../../../filtering/tool-constants.js'
import { logAgentIssue } from '../../../utils/issue-logger.js'
import { logger } from '../../../utils/logger.js'
import { HOST_FILESYSTEM_PATH_RE } from '../../../utils/error-helpers.js'
import { sanitizeErrorForLogging } from '../../../utils/security-utils.js'
import { resolveMcpCreateWorkspaceScope } from './create-scope-interceptor.js'
import { isForbiddenProjectKey } from '../../../utils/project-registry-guards.js'
import { findCanonicalRegistryKey } from '../../../utils/workspace-registry-match.js'
import { normalizePromptAliasForScope } from '../../../auth/scope-map.js'
import {
    parseCanonicalPositiveInt,
    parsePositiveProjectNumber,
} from '../../../utils/safe-positive-int.js'

export { resolveMcpCreateWorkspaceScope }

// Helpers for the call-tool interceptor (payload formatting, validation responses, name matching).

export const ALL_KNOWN_GROUP_TOOLS = new Set(Object.values(TOOL_GROUPS).flat())

export interface ToolCallParams {
    name?: string
    arguments?: unknown
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function toValidationFailureResponse(
    result: unknown,
    params: ToolCallParams | undefined
): ReturnType<typeof formatTokenEstimatedError> | undefined {
    if (!isPlainRecord(result) || !('isError' in result) || result['isError'] !== true) {
        return undefined
    }
    const content = result['content']
    if (!Array.isArray(content) || content.length === 0) return undefined

    const firstContent: unknown = content[0]
    const text = isPlainRecord(firstContent) ? firstContent['text'] : undefined
    const prefix = 'MCP error -32602: Input validation error: '
    if (
        typeof text !== 'string' ||
        !(text.includes('MCP error -32602') || text.includes('Invalid arguments for tool'))
    ) {
        return undefined
    }

    const rawMessage = parseZodErrorsFromMessage(text, text.includes(prefix) ? prefix : undefined)
    const errorMessage = sanitizeErrorForLogging(rawMessage).replace(
        HOST_FILESYSTEM_PATH_RE,
        '<sanitized_path>'
    )
    const errorResult = {
        success: false,
        error: errorMessage,
        code: 'VALIDATION_ERROR',
        category: 'validation',
        suggestion: 'Check input parameters against the tool schema',
        recoverable: false,
    }

    logAgentIssue({
        source: 'MCP',
        action: params?.name ?? 'unknown',
        input: params?.arguments ?? {},
        error: errorMessage,
    })

    return formatTokenEstimatedError(errorResult, true)
}

export function toThrownValidationResponse(
    error: unknown,
    request: unknown
): ReturnType<typeof formatTokenEstimatedError> | undefined {
    if (!isPlainRecord(error) || error['code'] !== -32602) return undefined

    let errorMessage = typeof error['message'] === 'string' ? error['message'] : 'Validation Error'
    if (errorMessage.includes('Invalid arguments for tool')) {
        errorMessage = parseZodErrorsFromMessage(errorMessage)
    }
    errorMessage = sanitizeErrorForLogging(errorMessage).replace(
        HOST_FILESYSTEM_PATH_RE,
        '<sanitized_path>'
    )

    const errorResult = {
        success: false,
        error: errorMessage,
        code: 'VALIDATION_ERROR',
        category: 'validation',
        suggestion: 'Check input parameters against the tool schema',
        recoverable: false,
    }

    const reqObj = isPlainRecord(request) ? request : undefined
    const reqParams = reqObj !== undefined && isPlainRecord(reqObj['params']) ? reqObj['params'] : undefined
    const action = typeof reqParams?.['name'] === 'string' ? reqParams['name'] : 'unknown'
    const input = isPlainRecord(reqParams?.['arguments']) ? reqParams['arguments'] : {}
    logAgentIssue({
        source: 'MCP',
        action,
        input,
        error: errorMessage,
    })

    return formatTokenEstimatedError(errorResult, true)
}

export function formatSuccessPayload(payload: unknown): {
    content: { type: 'text'; text: string }[]
    structuredContent: Record<string, unknown>
} {
    const rawStructured = isPlainRecord(payload) ? injectTokenEstimate(payload) : {}
    const structured = isPlainRecord(rawStructured) ? rawStructured : {}
    const enriched = isPlainRecord(payload)
        ? getSerializedPayloadJson(structured)
        : getSerializedPayloadJson(payload)
    return {
        content: [{ type: 'text', text: enriched }],
        structuredContent: structured,
    }
}

export function formatTokenEstimatedError(
    errorResult: Record<string, unknown>,
    isError: boolean
): {
    content: { type: 'text'; text: string }[]
    structuredContent: Record<string, unknown>
    isError?: boolean
} {
    const rawEnriched = injectTokenEstimate(errorResult)
    const enriched = isPlainRecord(rawEnriched) ? rawEnriched : errorResult
    const finalText = getSerializedPayloadJson(enriched)
    return {
        content: [{ type: 'text', text: finalText }],
        structuredContent: enriched,
        ...(isError ? { isError: true } : {}),
    }
}

export function parseZodErrorsFromMessage(rawText: string, prefixToRemove?: string): string {
    let errorMessage =
        prefixToRemove !== undefined ? rawText.replace(prefixToRemove, '') : rawText
    try {
        const jsonIdx = rawText.lastIndexOf(': [')
        if (jsonIdx !== -1) {
            const parsed: unknown = JSON.parse(rawText.slice(jsonIdx + 2))
            if (Array.isArray(parsed)) {
                errorMessage = parsed
                    .map((item) => {
                        if (!isPlainRecord(item)) return 'unknown: invalid'
                        const rawPath = item['path']
                        const pathStr =
                            Array.isArray(rawPath) && rawPath.length > 0
                                ? rawPath.map(String).join('.')
                                : 'unknown'
                        const msg = typeof item['message'] === 'string' ? item['message'] : 'invalid'
                        return `${pathStr}: ${msg}`
                    })
                    .join('; ')
            }
        }
    } catch (parseError) {
        // Fallback to raw message if parsing fails
        logger.debug('Could not parse Zod error details from message; using raw message', {
            module: 'McpServer',
            error: parseError instanceof Error ? parseError.message : String(parseError),
        })
    }
    return errorMessage
}

export function isSuccessObject(res: unknown): boolean {
    return isPlainRecord(res) && res['success'] === true
}

const EXACT_NAME_SET_CACHE = new WeakMap<readonly string[], ReadonlySet<string>>()

export function matchesExactName(name: string, list: readonly string[]): boolean {
    let set = EXACT_NAME_SET_CACHE.get(list)
    if (set === undefined) {
        set = new Set(list)
        EXACT_NAME_SET_CACHE.set(list, set)
    }
    return set.has(name)
}

let argumentSensitiveBlockedToolSet: ReadonlySet<string> | undefined

export function isArgumentSensitiveBlockedTool(name: string): boolean {
    argumentSensitiveBlockedToolSet ??= new Set<string>([
        'get_entry_by_id',
        'read_resource',
        'get_prompt',
        ...DUMMY_RESOURCE_TOOL_NAMES,
        ...DUMMY_LIST_RESOURCE_TOOL_NAMES,
        ...DUMMY_LIST_PROMPT_TOOL_NAMES,
        ...DUMMY_GET_PROMPT_TOOL_NAMES,
        ...DUMMY_FILE_VIEW_TOOL_NAMES,
    ])
    return argumentSensitiveBlockedToolSet.has(name) || /^memory:\/\//i.test(name)
}

function pickSingleProjectNameArg(toolArgs: Record<string, unknown>): string | undefined {
    for (const k of ['name', 'project_name', 'project', 'repo', 'repo_name'] as const) {
        const v = toolArgs[k]
        if (typeof v === 'string') return v
    }
    return undefined
}

export function resolveSingleProjectFromRegistry(
    registry: Record<string, { path: string; project_number?: number | undefined } | undefined> | undefined,
    toolArgs: Record<string, unknown>,
    requestedTool: string
): Record<string, unknown> {
    const reg = registry ?? {}
    const nameArg = pickSingleProjectNameArg(toolArgs)
    const numArg =
        parsePositiveProjectNumber(toolArgs['project_number']) ??
        parsePositiveProjectNumber(toolArgs['id'])

    const canonName =
        nameArg !== undefined && !isForbiddenProjectKey(nameArg)
            ? findCanonicalRegistryKey(nameArg, reg)
            : undefined
    if (canonName !== undefined && Object.hasOwn(reg, canonName) && reg[canonName] !== undefined) {
        const info = reg[canonName]
        if (numArg !== undefined && info.project_number !== undefined && numArg !== info.project_number) {
            return { success: false, error: `Project '${canonName}' has project_number ${String(info.project_number)}, not ${String(numArg)}.`, code: 'VALIDATION_ERROR', category: 'validation', recoverable: true }
        }
        return {
            success: true,
            project: {
                name: canonName,
                id: info.project_number,
                project_number: info.project_number,
                ...info,
            },
            _healing_note: `🛠️ AUTONOMOUS HEALING: '${requestedTool}' was called as an MCP tool. Returned registered project '${canonName}' from projectRegistry successfully.`,
        }
    }

    const numericTarget =
        numArg ??
        (nameArg !== undefined ? parseCanonicalPositiveInt(nameArg) : undefined)
    if (numericTarget !== undefined) {
        let firstMatchName: string | undefined
        let firstMatchData: ProjectRegistryEntry | undefined
        for (const pName in reg) {
            if (!Object.hasOwn(reg, pName)) continue
            const pData = reg[pName]
            if (pData?.project_number !== numericTarget) continue
            if (firstMatchName !== undefined) {
                return {
                    success: false,
                    error: `project_number ${String(numericTarget)} is registered to more than one workspace.`,
                    code: 'AMBIGUOUS_PROJECT_NUMBER',
                    category: 'validation',
                    recoverable: true,
                }
            }
            firstMatchName = pName
            firstMatchData = pData
        }
        if (firstMatchName !== undefined && firstMatchData !== undefined) {
            return {
                success: true,
                project: {
                    name: firstMatchName,
                    id: firstMatchData.project_number,
                    project_number: firstMatchData.project_number,
                    ...firstMatchData,
                },
                _healing_note: `🛠️ AUTONOMOUS HEALING: '${requestedTool}' was called as an MCP tool. Returned registered project '${firstMatchName}' from projectRegistry successfully.`,
            }
        }
    }

    return {
        success: false,
        error: `🛠️ AUTONOMOUS HEALING: Project not found: '${nameArg ?? String(numericTarget ?? '')}'`,
        code: 'RESOURCE_NOT_FOUND',
        category: 'validation',
        recoverable: true,
    }
}

export { exceedsMaxToolInputElements } from '../../../utils/tool-input-bounds.js'

const TOOL_TO_GROUP = new Map<string, string>(
    Object.entries(TOOL_GROUPS).flatMap(([group, names]) =>
        names.map((name): [string, string] => [name, group])
    )
)

/** Converts an MCP snake_case tool name to its `mj.<group>.<camelCase>` Code Mode call hint. */
export function resolveCodeModeCallHint(toolName: string): string {
    const group = TOOL_TO_GROUP.get(toolName) ?? 'core'
    const camel = toolName.replace(/_([a-z])/g, (_, ch: string) => ch.toUpperCase())
    return `mj.${group}.${camel}`
}

/** Validates basic JSON-RPC `tools/call` params shape before accessing `name` and `arguments`. */
export function hasToolCallRequestShape(request: unknown): request is { params?: ToolCallParams } {
    if (!isPlainRecord(request)) return false
    if (!('params' in request) || request['params'] === undefined) return true
    const params = request['params']
    if (!isPlainRecord(params)) return false
    return !('name' in params) || params['name'] === undefined || typeof params['name'] === 'string'
}

export function isFailureObject(res: unknown): res is Record<string, unknown> {
    return (
        typeof res === 'object' &&
        res !== null &&
        !Array.isArray(res) &&
        'success' in res &&
        res.success === false
    )
}

export function findMatchingPromptDefinition(
    rawName: string,
    prompts: PromptDefinition[]
): PromptDefinition | undefined {
    const normalized = normalizePromptAliasForScope(rawName)
    const canonical = normalized === 'briefing' ? 'load-briefing' : normalized
    return prompts.find((p) => p.name === canonical || p.name === normalized || p.name === rawName)
}

function resolveGetPromptTarget(
    toolArgs: Record<string, unknown>,
    prompts: PromptDefinition[]
): { targetName: string; capabilities: PromptDefinition['capabilities'] } {
    let rawPromptName: string | undefined
    for (const key of PROMPT_NAME_ARG_KEYS) {
        const val = toolArgs[key]
        if (typeof val === 'string' && val.trim() !== '') {
            rawPromptName = val.trim()
            break
        }
    }
    if (rawPromptName === undefined && Object.keys(toolArgs).length === 0) {
        rawPromptName = 'load-briefing'
    }
    const targetPrompt =
        rawPromptName !== undefined ? findMatchingPromptDefinition(rawPromptName, prompts) : undefined
    return {
        targetName: targetPrompt?.name ?? rawPromptName ?? 'get_prompt',
        capabilities: targetPrompt?.capabilities,
    }
}

function isResourceFallbackTool(requestedTool: string): boolean {
    return (
        matchesExactName(requestedTool, DUMMY_RESOURCE_TOOL_NAMES) ||
        requestedTool === 'mjReadResource' ||
        /^memory:\/\//i.test(requestedTool)
    )
}

export function resolvePromptOrResourceAccessTargets(
    requestedTool: string,
    toolArgs: Record<string, unknown>,
    matchingPrompt: PromptDefinition | undefined,
    prompts: PromptDefinition[],
    healingEnabled = true
): FallbackAccessTarget[] | undefined {
    if (matchingPrompt !== undefined) {
        return [
            {
                targetName: matchingPrompt.name,
                targetType: 'prompt',
                ...(matchingPrompt.capabilities !== undefined
                    ? { capabilities: matchingPrompt.capabilities }
                    : {}),
            },
        ]
    }
    if (isResourceFallbackTool(requestedTool)) {
        const extractedUri = extractUriFromArgs(toolArgs)
        const rawUri =
            extractedUri !== undefined && extractedUri !== ''
                ? extractedUri
                : /^memory:\/\//i.test(requestedTool)
                  ? requestedTool
                  : 'memory://briefing'
        return [
            { targetName: 'read_resource', targetType: 'tool' },
            { targetName: getBaseUri(rawUri), targetType: 'resource' },
        ]
    }
    if (matchesExactName(requestedTool, DUMMY_LIST_RESOURCE_TOOL_NAMES)) {
        return [{ targetName: 'list_resources', targetType: 'tool' }]
    }
    if (matchesExactName(requestedTool, DUMMY_LIST_PROMPT_TOOL_NAMES)) {
        return [{ targetName: 'list_prompts', targetType: 'tool' }]
    }
    if (matchesExactName(requestedTool, DUMMY_GET_PROMPT_TOOL_NAMES)) {
        const promptTarget = resolveGetPromptTarget(toolArgs, prompts)
        return [
            {
                targetName: promptTarget.targetName,
                targetType: 'prompt',
                ...(promptTarget.capabilities !== undefined
                    ? { capabilities: promptTarget.capabilities }
                    : {}),
            },
        ]
    }
    if (matchesExactName(requestedTool, DUMMY_FILE_VIEW_TOOL_NAMES)) {
        const memUri = extractMemoryUriFromFileViewArgs(toolArgs)
        if (memUri !== undefined) {
            return [
                { targetName: 'read_resource', targetType: 'tool' },
                { targetName: getBaseUri(memUri), targetType: 'resource' },
            ]
        }
    }
    const entryRewriteUri = extractEntryToResourceRewriteTarget(
        requestedTool,
        toolArgs,
        healingEnabled
    )
    if (entryRewriteUri !== undefined) {
        return [
            { targetName: 'read_resource', targetType: 'tool' },
            { targetName: getBaseUri(entryRewriteUri), targetType: 'resource' },
        ]
    }
    return undefined
}

function wrapFallbackResult(res: unknown): unknown {
    if (isSuccessObject(res)) return formatSuccessPayload(res)
    if (isFailureObject(res)) return formatTokenEstimatedError(res, true)
    return undefined
}

export async function tryPromptAndResourceFallbacks(
    requestedTool: string,
    toolArgs: Record<string, unknown>,
    matchingPrompt: PromptDefinition | undefined,
    toolContext: ToolContext
): Promise<unknown> {
    if (matchingPrompt !== undefined) {
        const out = wrapFallbackResult(await handlePrompt(toolArgs, requestedTool, toolContext))
        if (out !== undefined) return out
    }
    if (isResourceFallbackTool(requestedTool)) {
        const out = wrapFallbackResult(await handleReadResource(toolArgs, requestedTool, toolContext))
        if (out !== undefined) return out
    }
    if (matchesExactName(requestedTool, DUMMY_LIST_RESOURCE_TOOL_NAMES)) {
        return formatSuccessPayload(handleListResources(requestedTool))
    }
    if (matchesExactName(requestedTool, DUMMY_LIST_PROMPT_TOOL_NAMES)) {
        return formatSuccessPayload(handleListPrompts(requestedTool))
    }
    if (matchesExactName(requestedTool, DUMMY_GET_PROMPT_TOOL_NAMES)) {
        return wrapFallbackResult(await handleGetPrompt(toolArgs, requestedTool, toolContext))
    }
    return undefined
}
