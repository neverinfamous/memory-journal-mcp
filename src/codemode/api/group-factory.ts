/**
 * Group API factory for Code Mode.
 *
 * Creates namespaced API objects from tool definitions, with method aliases
 * and help() for discoverability.
 */

import { ZodError } from 'zod'
import type { ToolDefinition } from '../../types/index.js'
import { MemoryJournalMcpError } from '../../types/errors.js'
import { formatHandlerError, sanitizeErrorMessageForResponse } from '../../utils/error-helpers.js'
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
    canReuseInputBoundsMark,
    DEFAULT_MAX_TOOL_INPUT_ELEMENTS,
    exceedsMaxToolInputElements,
    getValidatedToolInputMax,
    markValidatedToolInput,
} from '../../utils/tool-input-bounds.js'
import { isCrossRealmError } from '../../utils/sanitize-value-helpers.js'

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

    if (!KEEP_PREFIX_GROUPS.has(groupName)) {
        const groupPrefix = GROUP_PREFIX_MAP[groupName] ?? ''
        if (groupPrefix && name.startsWith(groupPrefix)) {
            name = name.substring(groupPrefix.length)
        }
    }

    return name.replace(/_([a-z])/g, (_, letter: string) => letter.toUpperCase())
}

function normalizeGroupMethodArgs(
    methodName: string,
    args: unknown[],
    healingEnabled: boolean
): { ok: true; params: unknown } | { ok: false; error: Record<string, unknown> } {
    if (
        !healingEnabled &&
        (args.length > 1 || (args.length === 1 && args[0] !== undefined && !isRecord(args[0])))
    ) {
        return {
            ok: false,
            error: {
                success: false,
                error: `${methodName} expects a single options object when agent healing is disabled.`,
                code: 'VALIDATION_ERROR',
                category: 'validation',
                recoverable: true,
            },
        }
    }
    return {
        ok: true,
        params: healingEnabled ? (normalizeParams(methodName, args) ?? {}) : (args[0] ?? {}),
    }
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
            let alreadyMarked = false
            if (args.length > 0) {
                rpcValidatedMax =
                    args.length === 1 ? getValidatedToolInputMax(args[0]) : undefined
                alreadyMarked = args.length === 1 && rpcValidatedMax !== undefined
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
            const normalized = normalizeGroupMethodArgs(methodName, args, healingEnabled)
            if (!normalized.ok) return normalized.error
            const normalizedParams = normalized.params
            if (
                rpcValidatedMax !== undefined &&
                !(alreadyMarked && normalizedParams === args[0]) &&
                isRecord(normalizedParams) &&
                (!healingEnabled || canReuseInputBoundsMark(args[0], normalizedParams))
            ) {
                markValidatedToolInput(normalizedParams, rpcValidatedMax)
            }
            if (dispatcher) {
                return await dispatcher(tool.name, normalizedParams)
            }
            let cleanDirectParams = normalizedParams
            // [BOUNDARY] Direct tool.handler() bypasses secure-dispatcher.ts middleware; strip internal _alias_derived_workspace before invocation.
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
                error: sanitizeErrorMessageForResponse(
                    isCrossRealmError(error) ? error.message : String(error)
                ),
                code:
                    isRecord(error) && typeof error['code'] === 'string'
                        ? error['code']
                        : isCrossRealmError(error)
                          ? error.name
                          : undefined,
                category: 'internal',
                recoverable: false,
            }
        }
    }
}

/**
 * Create a group API from tool definitions.
 * Each tool becomes a method on the group object.
 *
 * @param groupName - Tool group name (e.g., 'core', 'search')
 * @param tools - Tool definitions for this group
 * @param dispatcher - Optional dispatch gate; when provided, calls go
 *   through the injected secure dispatcher gate (`secure-dispatcher.ts`) rather
 *   than `tool.handler()` for full middleware enforcement.
 * @param healingEnabled - Whether agent-healing parameter normalization (`normalizeParams`) and `METHOD_ALIASES` are enabled.
 */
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

    const aliases = healingEnabled ? METHOD_ALIASES[groupName] : undefined
    if (aliases) {
        for (const [aliasName, canonicalName] of Object.entries(aliases)) {
            if (aliasName === '__proto__' || aliasName === 'constructor' || aliasName === 'prototype') {
                continue
            }
            if (!Object.hasOwn(api, aliasName) && Object.hasOwn(api, canonicalName)) {
                const target = api[canonicalName]
                if (target !== undefined) {
                    api[aliasName] = target
                }
            }
        }
    }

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
