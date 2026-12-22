import {
    parseAllowedResourceQuery,
    type InternalResourceDef,
    type ResourceContext,
} from './shared.js'

const EMPTY_CATALOG_QUERY_KEYS = new Set<string>()
import type { getTools } from '../tools/index.js'
import type { getRuntimeWrapperConfig } from '../tools/tool-cache-helpers.js'
import { TOOL_GROUPS } from '../../filtering/tool-constants.js'
import { getAllToolNames, isToolVisibleForFilter } from '../../filtering/tool-filter.js'
import { ICON_TOOLS_CATALOG } from '../../constants/icons.js'
import { ASSISTANT_FOCUSED, withCacheHints, withPriority } from '../../utils/resource-annotations.js'
import { hasCodemodeFullAccess } from './core/instructions.js'

const CANONICAL_TOOL_NAMES = new Set(getAllToolNames())
const TOOL_GROUP_BY_NAME: ReadonlyMap<string, string> = (() => {
    const map = new Map<string, string>()
    for (const [groupName, names] of Object.entries(TOOL_GROUPS)) {
        for (const name of names) map.set(name, groupName)
    }
    return map
})()

let cachedToolsCatalogDeps: Promise<
    [{ getTools: typeof getTools }, { getRuntimeWrapperConfig: typeof getRuntimeWrapperConfig }]
> | null = null

function loadToolsCatalogDeps(): Promise<
    [{ getTools: typeof getTools }, { getRuntimeWrapperConfig: typeof getRuntimeWrapperConfig }]
> {
    cachedToolsCatalogDeps ??= Promise.all([
        import('../tools/index.js'),
        import('../tools/tool-cache-helpers.js'),
    ]).catch((err: unknown) => {
        cachedToolsCatalogDeps = null
        throw err
    })
    return cachedToolsCatalogDeps
}

export function getToolsCatalogResourceDefinitions(): InternalResourceDef[] {
    return [
        {
            uri: 'memory://tools/available',
            name: 'Tools Catalog',
            title: 'Tools Catalog',
            description: 'Discover all available tools and their current enabled/disabled state.',
            mimeType: 'text/markdown',
            icons: [ICON_TOOLS_CATALOG],
            annotations: withCacheHints(300_000, 'session', withPriority(0.8, ASSISTANT_FOCUSED)),
            handler: async (uri: string, context: ResourceContext) => {
                parseAllowedResourceQuery(uri, EMPTY_CATALOG_QUERY_KEYS, 'memory://tools/available')
                const [{ getTools }, { getRuntimeWrapperConfig }] = await loadToolsCatalogDeps()
                const { db, vectorManager, github, teamDb, filterConfig } = context

                // Pass null for filterConfig to get ALL tools regardless of active filter.
                // Exclude unregistered hallucination-trap dummy tools from the catalog.
                const allTools = getTools(
                    db,
                    null,
                    vectorManager,
                    github ?? undefined,
                    getRuntimeWrapperConfig(context.runtime),
                    teamDb,
                    undefined
                ).filter((t) => CANONICAL_TOOL_NAMES.has(t.name))

                const activeFilterRaw = filterConfig?.raw ?? 'full'
                const codemodeFull =
                    (filterConfig?.enabledTools.has('mj_execute_code') ?? false) &&
                    hasCodemodeFullAccess(context)
                
                // [INTENT] Group by the canonical TOOL_GROUPS membership; icon titles are
                // display metadata and drift from group names.
                const toolsByGroup = new Map<string, typeof allTools>()
                for (const tool of allTools) {
                    const group = TOOL_GROUP_BY_NAME.get(tool.name) ?? 'other'
                    let list = toolsByGroup.get(group)
                    if (list === undefined) {
                        list = []
                        toolsByGroup.set(group, list)
                    }
                    list.push(tool)
                }

                const groups = Array.from(toolsByGroup.keys()).sort()

                const lines: string[] = [
                    '## Available Tools\n',
                    '### Currently Enabled',
                    `Active filter: \`${activeFilterRaw}\`\n`,
                ]

                for (const group of groups) {
                    const toolsInGroup = toolsByGroup.get(group) ?? []
                    let enabledCount = 0
                    const toolLines: string[] = []
                    for (const tool of toolsInGroup) {
                        const isEnabled =
                            (!filterConfig ||
                                codemodeFull ||
                                filterConfig.enabledTools.has(tool.name)) &&
                            isToolVisibleForFilter(tool.name, tool.annotations?.readOnlyHint, filterConfig?.raw)
                        if (isEnabled) enabledCount++
                        toolLines.push(`- ${tool.name}: ${tool.description}${isEnabled ? '' : ' (disabled)'}`)
                    }
                    const statusEmoji = enabledCount > 0 ? '✅ enabled' : '❌ disabled'
                    lines.push(`### ${group} (${String(toolsInGroup.length)} tools) ${statusEmoji}`)
                    lines.push(...toolLines)
                    lines.push('')
                }

                lines.push('### Quick Reference')
                lines.push('To enable specific tools: `update_configuration({ tool_filter: "starter,+get_github_issues,+get_github_prs" })`')
                lines.push('To enable a group: `update_configuration({ tool_filter: "starter,github" })`')
                lines.push('To switch to minimal: `update_configuration({ tool_filter: "create_entry,search_entries" })`\n')

                return lines.join('\n')
            },
        },
    ]
}
