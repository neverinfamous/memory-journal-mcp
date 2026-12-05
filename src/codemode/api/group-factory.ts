/**
 * Group API factory for Code Mode.
 *
 * Creates namespaced API objects from tool definitions, with method aliases
 * and help() for discoverability.
 */

import { ZodError } from 'zod'
import type { ToolDefinition } from '../../types/index.js'
import { MemoryJournalMcpError } from '../../types/errors.js'
import { formatHandlerError } from '../../utils/error-helpers.js'
import {
    METHOD_ALIASES,
    GROUP_EXAMPLES,
    GROUP_PREFIX_MAP,
    KEEP_PREFIX_GROUPS,
} from '../api-constants.js'
import type { ToolDispatcher, GroupApiRecord } from './types.js'
import { normalizeParams } from './param-normalizer.js'
import { isRecord } from '../normalizers/shared-utils.js'
import {
    DEFAULT_MAX_TOOL_INPUT_ELEMENTS,
    exceedsMaxToolInputElements,
    getValidatedToolInputMax,
    markValidatedToolInput,
} from '../../utils/tool-input-bounds.js'
import { sanitizeErrorForLogging } from '../../utils/security-utils.js'

/**
 * Convert tool name to camelCase method name.
 *
 * Examples:
 *   create_entry (core)         → createEntry
 *   search_entries (search)     → searchEntries
 *   get_github_issues (github)  → getGithubIssues
 *   team_create_entry (team)    → teamCreateEntry
 *   backup_journal (backup)     → backupJournal
 */
export function toolNameToMethodName(toolName: string, groupName: string): string {
    let name = toolName

    // For groups not in KEEP_PREFIX_GROUPS, strip the group prefix
    if (!KEEP_PREFIX_GROUPS.has(groupName)) {
        const groupPrefix = GROUP_PREFIX_MAP[groupName] ?? ''
        if (groupPrefix && name.startsWith(groupPrefix)) {
            name = name.substring(groupPrefix.length)
        }
    }

    // Convert snake_case to camelCase
    return name.replace(/_([a-z])/g, (_, letter: string) => letter.toUpperCase())
}

/**
 * Create a group API from tool definitions.
 * Each tool becomes a method on the group object.
 *
 * @param groupName - Tool group name (e.g., 'core', 'search')
 * @param tools - Tool definitions for this group
 * @param dispatcher - Optional SEC-1.1 dispatch gate; when provided, calls go
 *   through callTool() rather than tool.handler() for full middleware enforcement.
 */
/** Verify normalized params did not expand nested collections beyond already-validated input bounds. */
function canReuseGroupBoundsMark(rawArg: unknown, normalized: Record<string, unknown>): boolean {
    if (normalized === rawArg) return true
    if (!isRecord(rawArg)) {
        return Object.keys(normalized).length === 0
    }
    const rawKeyCount = Object.keys(rawArg).length
    const nextKeyCount = Object.keys(normalized).length
    if (nextKeyCount > rawKeyCount + 4 || (rawKeyCount > 100 && nextKeyCount > rawKeyCount)) {
        return false
    }
    for (const key in normalized) {
        if (!Object.hasOwn(normalized, key)) continue
        const val = normalized[key]
        if (val !== null && typeof val === 'object') {
            if (!Object.hasOwn(rawArg, key) || rawArg[key] !== val) return false
        }
    }
    return true
}

function invokeGroupToolMethod(
    tool: ToolDefinition,
    methodName: string,
    dispatcher: ToolDispatcher | undefined,
    healingEnabled = true
): (...args: unknown[]) => Promise<unknown> {
    return async (...args: unknown[]): Promise<unknown> => {
        try {
            let rpcValidatedMax: number | undefined
            if (args.length > 0) {
                rpcValidatedMax =
                    args.length === 1 ? getValidatedToolInputMax(args[0]) : undefined
                if (
                    rpcValidatedMax === undefined &&
                    exceedsMaxToolInputElements(args, DEFAULT_MAX_TOOL_INPUT_ELEMENTS)
                ) {
                    return {
                        success: false,
                        error: `Tool input exceeds maximum of ${String(DEFAULT_MAX_TOOL_INPUT_ELEMENTS)} elements.`,
                        code: 'VALIDATION_ERROR',
                        category: 'validation',
                        recoverable: false,
                    }
                }
                rpcValidatedMax ??= DEFAULT_MAX_TOOL_INPUT_ELEMENTS
            }
            const normalizedParams = healingEnabled
                ? (normalizeParams(methodName, args) ?? {})
                : (isRecord(args[0]) ? args[0] : {})
            if (
                rpcValidatedMax !== undefined &&
                isRecord(normalizedParams) &&
                (!healingEnabled || canReuseGroupBoundsMark(args[0], normalizedParams))
            ) {
                markValidatedToolInput(normalizedParams, rpcValidatedMax)
            }
            if (dispatcher) {
                return await dispatcher(tool.name, normalizedParams)
            }
            let cleanDirectParams = normalizedParams
            if (isRecord(normalizedParams) && Object.hasOwn(normalizedParams, '_alias_derived_workspace')) {
                const rest: Record<string, unknown> = {}
                for (const key in normalizedParams) {
                    if (Object.hasOwn(normalizedParams, key) && key !== '_alias_derived_workspace') {
                        rest[key] = normalizedParams[key]
                    }
                }
                cleanDirectParams = rest
            }
            return await Promise.resolve(tool.handler(cleanDirectParams))
        } catch (error) {
            if (
                error instanceof MemoryJournalMcpError ||
                error instanceof ZodError ||
                (typeof AggregateError !== 'undefined' && error instanceof AggregateError)
            ) {
                return formatHandlerError(error)
            }
            return {
                success: false,
                error: sanitizeErrorForLogging(
                    error instanceof Error ? error.message : String(error)
                ),
                code:
                    isRecord(error) && typeof error['code'] === 'string'
                        ? error['code']
                        : error instanceof Error
                          ? error.name
                          : undefined,
                category: 'internal',
                recoverable: false,
            }
        }
    }
}

export function createGroupApi(
    groupName: string,
    tools: ToolDefinition[],
    dispatcher?: ToolDispatcher,
    healingEnabled = true
): GroupApiRecord {
    const api: GroupApiRecord = {}

    for (const tool of tools) {
        const methodName = toolNameToMethodName(tool.name, groupName)
        api[methodName] = invokeGroupToolMethod(tool, methodName, dispatcher, healingEnabled)

        // Attach original snake_case tool name for backward compatibility with tests and agents
        if (tool.name !== methodName) {
            api[tool.name] = api[methodName]
        }
    }

    // Add method aliases when agent healing is enabled
    const aliases = healingEnabled ? METHOD_ALIASES[groupName] : undefined
    if (aliases) {
        for (const [aliasName, canonicalName] of Object.entries(aliases)) {
            if (api[canonicalName] !== undefined) {
                api[aliasName] = api[canonicalName]
            }
        }
    }

    // Add help() for discoverability
    api['help'] = (): Promise<{
        group: string
        methods: string[]
        examples: string[]
    }> => {
        const methods = Object.keys(api)
            .filter((k) => k !== 'help')
            .sort()

        return Promise.resolve({
            group: groupName,
            methods,
            examples: [...(GROUP_EXAMPLES[groupName] ?? [])],
        })
    }

    return api
}
