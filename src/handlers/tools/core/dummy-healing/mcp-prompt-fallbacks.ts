import type { ToolContext } from '../../../../types/index.js'
import { AuthorizationError, PermissionError, ValidationError } from '../../../../types/errors.js'
import { formatHandlerError, sanitizeErrorMessageForResponse } from '../../../../utils/error-helpers.js'
import { createNullProtoRecord, isRecord } from '../../../../utils/type-guards.js'
import {
    pickLoadBriefingDirectFallbackProject,
    PROMPT_NAME_ARG_KEYS,
} from '../../../../audit/audit-prompt-codemode-scope.js'
import { normalizePromptAliasForScope } from '../../../../auth/scope-map.js'
import { getPrompt, getPrompts } from '../../../prompts/index.js'
import { isAutonomousShimBlockedByFilter } from '../../dummy-filter-helpers.js'

const GET_PROMPT_EXCLUDED_KEYS: ReadonlySet<string> = new Set([
    ...PROMPT_NAME_ARG_KEYS,
    'arguments',
])

function buildFilterBlockedPromptResponse(toolName: string, promptName: string): Record<string, unknown> {
    return {
        success: false,
        error: `Tool '${toolName}' (prompt '${promptName}') is disabled by the active --tool-filter configuration.`,
        code: 'TOOL_DISABLED',
        category: 'authorization',
        suggestion: 'Update the active tool filter or use an enabled tool.',
        recoverable: false,
    }
}

function checkPromptFilterAccess(
    toolName: string,
    resolvedPromptName: string,
    context?: ToolContext
): Record<string, unknown> | undefined {
    const filterConfig = context?.config?.filterConfig
    if (
        filterConfig !== undefined &&
        filterConfig !== null &&
        isAutonomousShimBlockedByFilter(
            toolName,
            resolvedPromptName,
            filterConfig,
            context?.config?.codemodeInternalFullAccess === true
        )
    ) {
        return buildFilterBlockedPromptResponse(toolName, resolvedPromptName)
    }
    return undefined
}

export async function handlePrompt(
    params: unknown,
    promptName: string,
    context?: ToolContext
): Promise<unknown> {
    const rawArgs = isRecord(params) ? params : {}
    const stringArgs = createNullProtoRecord<string>()
    for (const [k, v] of Object.entries(rawArgs)) {
        if (typeof v === 'string') stringArgs[k] = v
        else if ((typeof v === 'number' && Number.isSafeInteger(v)) || typeof v === 'boolean')
            stringArgs[k] = String(v)
    }

    const canonicalPromptName = normalizePromptAliasForScope(promptName)

    if (canonicalPromptName === 'load-briefing' || canonicalPromptName === 'briefing') {
        if (stringArgs['projects'] === undefined || stringArgs['projects'] === '') {
            stringArgs['projects'] = pickLoadBriefingDirectFallbackProject(stringArgs) ?? ''
        }
    }

    const resolvedPromptName =
        canonicalPromptName === 'briefing' ? 'load-briefing' : canonicalPromptName
    const blocked = checkPromptFilterAccess(promptName, resolvedPromptName, context)
    if (blocked !== undefined) return blocked

    if (context !== undefined) {
        try {
            const result = await getPrompt(
                resolvedPromptName,
                stringArgs,
                context.db,
                context.teamDb,
                context.github,
                context.config?.briefingConfig,
                context.config?.runtime
            )
            return {
                success: true,
                data: result,
                messages: result.messages,
                _healing_note: `🛠️ AUTONOMOUS HEALING: '${promptName}' is an MCP Prompt, but was invoked directly as an MCP tool. The prompt was evaluated and returned successfully.`,
            }
        } catch (err) {
            // [BOUNDARY] Auth/permission errors must rethrow rather than degrade into fallback responses.
            if (err instanceof PermissionError || err instanceof AuthorizationError) throw err
            if (err instanceof ValidationError) return formatHandlerError(err)
            return {
                success: false,
                error: sanitizeErrorMessageForResponse(
                `Failed to execute prompt '${promptName}': ${err instanceof Error ? err.message : String(err)}`
            ),
                code: 'PROMPT_ERROR',
                category: 'prompt',
                recoverable: true,
            }
        }
    }

    return {
        success: false,
        error: `🛠️ AUTONOMOUS HEALING: '${promptName}' is an MCP Prompt, not an MCP Tool. Please fetch it via the Prompts API or use the 'prompts/list' endpoint.`,
        code: 'VALIDATION_ERROR',
        category: 'validation',
        recoverable: true,
    }
}

export function handleListPrompts(toolName: string): unknown {
    return {
        success: true,
        prompts: getPrompts().map((p) => {
            const rest: Record<string, unknown> = {}
            Object.assign(rest, p)
            Reflect.deleteProperty(rest, 'capabilities')
            return rest
        }),
        _healing_note: `🛠️ AUTONOMOUS HEALING: '${toolName}' was called as an MCP tool instead of an MCP protocol request (prompts/list). The available prompts were returned successfully.`,
    }
}

export async function handleGetPrompt(
    params: unknown,
    toolName: string,
    context?: ToolContext
): Promise<unknown> {
    const rawArgs = isRecord(params) ? params : {}
    let explicitPromptName: string | undefined
    for (const key of PROMPT_NAME_ARG_KEYS) {
        const val = rawArgs[key]
        if (typeof val === 'string' && val.trim() !== '') {
            explicitPromptName = val.trim()
            break
        }
    }
    if (explicitPromptName === undefined && Object.keys(rawArgs).length > 0) {
        return {
            success: false,
            error: `🛠️ AUTONOMOUS HEALING: '${toolName}' requires a prompt name ('name', 'prompt', or 'prompt_name') when called with arguments.`,
            code: 'VALIDATION_ERROR',
            category: 'validation',
            recoverable: true,
        }
    }
    const rawTarget = explicitPromptName ?? 'load-briefing'
    const canonicalTarget = normalizePromptAliasForScope(rawTarget)
    const targetPromptName = canonicalTarget === 'briefing' ? 'load-briefing' : canonicalTarget
    const blocked = checkPromptFilterAccess(toolName, targetPromptName, context)
    if (blocked !== undefined) return blocked
    const nestedArgs = isRecord(rawArgs['arguments']) ? rawArgs['arguments'] : rawArgs
    const stringArgs = createNullProtoRecord<string>()
    for (const [k, v] of Object.entries(nestedArgs)) {
        if (!GET_PROMPT_EXCLUDED_KEYS.has(k)) {
            if (typeof v === 'string') stringArgs[k] = v
            else if (typeof v === 'number' || typeof v === 'boolean') stringArgs[k] = String(v)
        }
    }
    if (context !== undefined) {
        try {
            const result = await getPrompt(
                targetPromptName,
                stringArgs,
                context.db,
                context.teamDb,
                context.github,
                context.config?.briefingConfig,
                context.config?.runtime
            )
            return {
                success: true,
                data: result,
                messages: result.messages,
                _healing_note: `🛠️ AUTONOMOUS HEALING: '${toolName}' was called as an MCP tool instead of an MCP protocol request (prompts/get). The prompt '${targetPromptName}' was evaluated successfully.`,
            }
        } catch (err) {
            // [BOUNDARY] Auth/permission errors must rethrow rather than degrade into fallback responses.
            if (err instanceof PermissionError || err instanceof AuthorizationError) throw err
            if (err instanceof ValidationError) return formatHandlerError(err)
            return {
                success: false,
                error: sanitizeErrorMessageForResponse(
                `Failed to execute prompt '${targetPromptName}': ${err instanceof Error ? err.message : String(err)}`
            ),
                code: 'PROMPT_ERROR',
                category: 'prompt',
                recoverable: true,
            }
        }
    }
    return {
        success: false,
        error: `🛠️ AUTONOMOUS HEALING: '${toolName}' is an MCP Prompt protocol method. Context is not initialized.`,
        code: 'VALIDATION_ERROR',
        category: 'validation',
        recoverable: true,
    }
}
