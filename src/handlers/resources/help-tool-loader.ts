/**
 * Lazy Tool-Definition Loader for Help & Tools-Catalog Resources
 *
 * [BOUNDARY] Leaf module isolating dynamic `handlers/tools/index.js` loading
 * and stale-`dist/` error formatting so `help.ts` and `tools-catalog.ts` share it
 * without circular imports.
 */

import { ProtocolError, ProtocolErrorCode } from '@modelcontextprotocol/server'
import { sanitizeErrorMessageForResponse } from '../../utils/error-helpers.js'
import { logger } from '../../utils/logger.js'
import { sanitizeErrorForLogging } from '../../utils/security-utils.js'
import { isRecord } from '../../utils/type-guards.js'
import { getAllToolNames, getToolGroup } from '../../filtering/tool-filter.js'
import { getRuntimeWrapperConfig } from '../tools/tool-cache-helpers.js'
import type { getTools } from '../../handlers/tools/index.js'
import type { ResourceContext } from './shared.js'

/**
 * Minimal tool definition shape needed for help generation.
 * Avoids importing the full ToolDefinition type to prevent circular deps.
 */
export interface MinimalToolDef {
    name: string
    title: string
    description: string
    group: string
    inputSchema: unknown
    outputSchema?: unknown
    annotations?: {
        readOnlyHint?: boolean
        destructiveHint?: boolean
        idempotentHint?: boolean
        openWorldHint?: boolean
        sensitiveHint?: boolean
    }
}

const CANONICAL_TOOL_NAMES = new Set(getAllToolNames())

/** Cached reference to handlers/tools/index.js to avoid per-import overhead. */
let toolIndexModule: { getTools: typeof getTools } | null = null

/** Detect stale hashed ESM chunk import failures after an out-of-process dist/ rebuild. */
export function isStaleModuleNotFoundError(err: unknown): boolean {
    if (typeof err === 'object' && err !== null && 'code' in err && err.code === 'ERR_MODULE_NOT_FOUND') {
        return true
    }
    const msg = err instanceof Error ? err.message : String(err)
    return /ERR_MODULE_NOT_FOUND|Cannot find module/i.test(msg)
}

/** Format tool-definition load errors with actionable restart guidance on stale dist/ chunks. */
export function formatHelpLoadErrorMessage(err: unknown): string {
    const stale = isStaleModuleNotFoundError(err)
    const message = sanitizeErrorMessageForResponse(err instanceof Error ? err.message : String(err))
    if (stale) {
        return `Failed to load tool definitions: ${message} 🛠️ AUTONOMOUS HEALING: dist/ was likely rebuilt while this MCP server process was running (rotating chunk hashes). Restart the memory-journal-mcp server or click Refresh in your MCP client.`
    }
    return `Failed to load tool definitions: ${message}`
}

function inferGroupFromName(name: string): string {
    if (name === 'mj_execute_code') return 'codemode'
    return getToolGroup(name) ?? 'core'
}

/**
 * Instantiate all canonical tool definitions bound to the request context.
 * Uses lazy dynamic import to avoid circular dependency with tools/index.ts.
 */
export async function getAllToolDefinitionsAsync(
    context: ResourceContext
): Promise<MinimalToolDef[]> {
    try {
        toolIndexModule ??= await import('../../handlers/tools/index.js')
        if (toolIndexModule === null) return []

        const tools = toolIndexModule.getTools(
            context.db,
            null,
            context.vectorManager,
            context.github ?? undefined,
            getRuntimeWrapperConfig(context.runtime),
            context.teamDb,
            context.teamVectorManager
        )
        return tools
            .filter((t) => CANONICAL_TOOL_NAMES.has(t.name))
            .map((t) => {
                const tObj: unknown = t
                const rawGroup = isRecord(tObj) ? tObj['group'] : undefined
                return {
                    name: t.name,
                    title: t.title ?? t.name,
                    description: t.description,
                    group:
                        typeof rawGroup === 'string' && rawGroup.length > 0
                            ? rawGroup
                            : inferGroupFromName(t.name),
                    inputSchema: t.inputSchema,
                    outputSchema: t.outputSchema,
                    annotations: t.annotations,
                }
            })
    } catch (e: unknown) {
        const message = e instanceof Error ? e.message : String(e)
        logger.error('HELP_LOAD_TOOLS_FAILED', { error: sanitizeErrorForLogging(message) })
        throw new ProtocolError(ProtocolErrorCode.InternalError, formatHelpLoadErrorMessage(e))
    }
}
