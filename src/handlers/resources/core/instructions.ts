import { ProtocolError, ProtocolErrorCode } from '@modelcontextprotocol/server'
import type { getTools } from '../../tools/index.js'
import type { getRuntimeWrapperConfig } from '../../tools/tool-cache-helpers.js'
import {
    getAllToolNames,
    getEnabledGroups,
    isReadonlyMetaActive,
    isToolVisibleForFilter,
} from '../../../filtering/tool-filter.js'
import {
    generateStandardInstructions,
    generateCodeModeInstructions,
} from '../../../constants/server-instructions.js'
import { TOOL_GROUPS } from '../../../filtering/tool-constants.js'
import type { ToolGroup } from '../../../types/index.js'
import { getPrompts } from '../../prompts/index.js'
import { ICON_BRIEFING } from '../../../constants/icons.js'
import { logger } from '../../../utils/logger.js'
import { sanitizeErrorForLogging } from '../../../utils/security-utils.js'
import { sanitizeScopeConfigForNetwork } from '../../../utils/workspace-resolver.js'
import { withCacheHints, withPriority, ASSISTANT_FOCUSED } from '../../../utils/resource-annotations.js'
import { isRecord } from '../../../utils/type-guards.js'
import type { InternalResourceDef, ResourceContext, ResourceResult } from '../shared.js'
import { parseAllowedResourceQuery } from '../shared.js'

const EMPTY_INSTRUCTIONS_QUERY_KEYS = new Set<string>()

let cachedInstructionsToolDeps: Promise<
    [{ getTools: typeof getTools }, { getRuntimeWrapperConfig: typeof getRuntimeWrapperConfig }]
> | null = null

function loadInstructionsToolDeps(): Promise<
    [{ getTools: typeof getTools }, { getRuntimeWrapperConfig: typeof getRuntimeWrapperConfig }]
> {
    cachedInstructionsToolDeps ??= Promise.all([
        import('../../tools/index.js'),
        import('../../tools/tool-cache-helpers.js'),
    ]).catch((err: unknown) => {
        cachedInstructionsToolDeps = null
        throw err
    })
    return cachedInstructionsToolDeps
}

async function filterReadonlyTools(
    allToolNames: Set<string>,
    enabledTools: Set<string>,
    filterRaw: string | undefined,
    context: ResourceContext
): Promise<{
    enabledTools: Set<string>
    readOnlyHints: Map<string, boolean | undefined>
}> {
    let getToolsFn: typeof getTools
    let getRuntimeWrapperConfigFn: typeof getRuntimeWrapperConfig
    try {
        ;[{ getTools: getToolsFn }, { getRuntimeWrapperConfig: getRuntimeWrapperConfigFn }] =
            await loadInstructionsToolDeps()
    } catch (err: unknown) {
        logger.warning('Failed to load tool definitions for readonly instructions filter', {
            module: 'InstructionsResource',
            error: sanitizeErrorForLogging(err instanceof Error ? err.message : String(err)),
        })
        throw new ProtocolError(
            ProtocolErrorCode.InternalError,
            'Failed to load tool definitions for readonly instructions filter.'
        )
    }
    const toolDefs = getToolsFn(
        context.db,
        null,
        context.vectorManager,
        context.github ?? undefined,
        getRuntimeWrapperConfigFn(context.runtime),
        context.teamDb,
        context.teamVectorManager
    ).filter((t) => allToolNames.has(t.name))
    const readOnlyHints = new Map(toolDefs.map((t) => [t.name, t.annotations?.readOnlyHint]))
    const filtered = new Set(
        [...enabledTools].filter((name) =>
            isToolVisibleForFilter(name, readOnlyHints.get(name), filterRaw)
        )
    )
    return { enabledTools: filtered, readOnlyHints }
}

function hasGetConfigMethod(val: unknown): val is { getConfig: () => unknown } {
    return isRecord(val) && typeof val['getConfig'] === 'function'
}

export function hasCodemodeFullAccess(context: ResourceContext | undefined): boolean {
    const rawMgr = context?.runtime?.configManager
    if (!hasGetConfigMethod(rawMgr)) {
        return false
    }
    const currentConfig: unknown = rawMgr.getConfig()
    return isRecord(currentConfig) && currentConfig['codemodeInternalFullAccess'] === true
}

/**
 * Resolve whether `mj.*` Code Mode tool hints are callable for non-directly-enabled tools.
 * Enforces `ConfigManager.getConfig().codemodeInternalFullAccess` whenever a runtime `ConfigManager`
 * is attached (all live server instances), defaulting to `true` only in unit fixtures lacking one.
 */
export function resolveHintCodemodeAccess(context: ResourceContext | undefined): boolean {
    const rawMgr = context?.runtime?.configManager
    if (!hasGetConfigMethod(rawMgr)) {
        return true
    }
    const currentConfig: unknown = rawMgr.getConfig()
    return isRecord(currentConfig) && currentConfig['codemodeInternalFullAccess'] === true
}

function resolveSandboxEnabledGroups(
    context: ResourceContext,
    filterRaw: string | undefined,
    allToolNames: Set<string>,
    readOnlyHints: Map<string, boolean | undefined> | undefined,
    fallbackGroups: Set<ToolGroup> | undefined
): Set<ToolGroup> | undefined {
    if (!hasCodemodeFullAccess(context)) {
        return fallbackGroups
    }
    const sandboxVisibleTools =
        isReadonlyMetaActive(filterRaw) && readOnlyHints !== undefined
            ? new Set(
                  [...allToolNames].filter((name) =>
                      isToolVisibleForFilter(name, readOnlyHints.get(name), filterRaw)
                  )
              )
            : allToolNames
    return isReadonlyMetaActive(filterRaw)
        ? getEnabledGroups(sandboxVisibleTools)
        : new Set<ToolGroup>(
              Object.keys(TOOL_GROUPS).filter((k): k is ToolGroup => k in TOOL_GROUPS)
          )
}

async function handleInstructionsResource(
    uri: string,
    context: ResourceContext
): Promise<ResourceResult> {
    parseAllowedResourceQuery(uri, EMPTY_INSTRUCTIONS_QUERY_KEYS, 'memory://instructions')
    const allToolNames = new Set(getAllToolNames())
    const filterRaw = context.filterConfig?.raw
    let enabledTools = context.filterConfig?.enabledTools ?? allToolNames
    let readOnlyHints: Map<string, boolean | undefined> | undefined

    if (isReadonlyMetaActive(filterRaw)) {
        const filtered = await filterReadonlyTools(allToolNames, enabledTools, filterRaw, context)
        enabledTools = filtered.enabledTools
        readOnlyHints = filtered.readOnlyHints
    }

    const enabledGroups = context.filterConfig ? getEnabledGroups(enabledTools) : undefined
    const prompts = getPrompts().flatMap((p) => {
        if (!('name' in p) || typeof p.name !== 'string') return []
        const desc = 'description' in p && typeof p.description === 'string' ? p.description : undefined
        return [{ name: p.name, ...(desc !== undefined ? { description: desc } : {}) }]
    })

    const isCodeModeOnly =
        filterRaw?.trim() === 'codemode' ||
        (enabledTools.has('mj_execute_code') &&
            [...enabledTools].every((t) => t === 'mj_execute_code' || t === 'update_configuration'))
    const generatorFn = isCodeModeOnly ? generateCodeModeInstructions : generateStandardInstructions

    // [INTENT] Active Tools reflects actually registered MCP tools (`enabledTools`),
    // while `finalEnabledGroups` advertises sandbox-accessible `memory://help/{group}` docs.
    const finalEnabledGroups = isCodeModeOnly
        ? resolveSandboxEnabledGroups(context, filterRaw, allToolNames, readOnlyHints, enabledGroups)
        : enabledGroups

    const instructions = generatorFn(
        enabledTools,
        prompts,
        undefined,
        finalEnabledGroups,
        sanitizeScopeConfigForNetwork(context.briefingConfig, context.runtime)
    )
    return { data: instructions }
}

export const instructionsResource: InternalResourceDef = {
    uri: 'memory://instructions',
    name: 'Server Instructions',
    title: 'Full Server Behavioral Guidance',
    description: 'Full server instructions for AI agents.',
    mimeType: 'text/markdown',
    icons: [ICON_BRIEFING],
    annotations: withCacheHints(300_000, 'session', withPriority(0.95, ASSISTANT_FOCUSED)),
    handler: handleInstructionsResource,
}
