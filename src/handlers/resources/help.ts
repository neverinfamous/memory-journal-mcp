/**
 * Help Resource Definitions
 *
 * Dynamic help resources generated from live tool definitions.
 * - `memory://help` — Root help listing all tool groups
 * - `memory://help/{group}` — Per-group help with tool details (including `gotchas`, `templates`, `audit`)
 * - `memory://help/audit/{lang}` — Language-specific adversarial audit gates
 *
 * Content is generated at runtime from getTools(), so it automatically
 * stays in sync when tools are added or modified.
 */

import { ProtocolError, ProtocolErrorCode } from '@modelcontextprotocol/server'
import { ICON_BRIEFING } from '../../constants/icons.js'
import { HELP_CONTENT } from '../../constants/server-instructions.js'
import { ASSISTANT_FOCUSED, withCacheHints } from '../../utils/resource-annotations.js'
import { isToolVisibleForFilter } from '../../filtering/tool-filter.js'
import { sanitizeErrorEchoToken } from './fencing-helpers.js'
import {
    formatHelpLoadErrorMessage,
    getAllToolDefinitionsAsync,
    isStaleModuleNotFoundError,
    type MinimalToolDef,
} from './help-tool-loader.js'
import {
    getBaseUri,
    safeDecodeUriSegment,
    withResourceTokenMeta,
    type InternalResourceDef,
    type ResourceContext,
    type ResourceResult,
} from './shared.js'
import { hasCodemodeFullAccess } from './core/instructions.js'
import {
    extractParameters,
    GROUP_DESCRIPTIONS,
    peelZodType,
    type ParameterInfo,
} from './help-schema-params.js'
import {
    CONCRETE_AUDIT_LANGUAGES,
    LANGUAGE_PROFILE_MAP,
    resolveConcreteAuditLanguage,
} from '../prompts/language-profiles/index.js'

export { extractParameters, peelZodType, type ParameterInfo }
export { formatHelpLoadErrorMessage, isStaleModuleNotFoundError }

function filterVisibleHelpTools(
    rawTools: MinimalToolDef[],
    context: ResourceContext
): MinimalToolDef[] {
    const codemodeFull =
        (context.filterConfig?.enabledTools.has('mj_execute_code') ?? false) &&
        hasCodemodeFullAccess(context)
    const filterRaw = context.filterConfig?.raw
    return rawTools.filter((t) => {
        if (!isToolVisibleForFilter(t.name, t.annotations?.readOnlyHint, filterRaw)) {
            return false
        }
        if (!context.filterConfig || codemodeFull) return true
        return context.filterConfig.enabledTools.has(t.name)
    })
}

const HELP_GROUP_COLLATOR = new Intl.Collator('en')

// [BOUNDARY] All memory://help* handlers reject query parameters and fragments fail-closed before unconfigured/unresolved early returns.
function assertNoHelpQueryParams(uri: string): void {
    if (uri.includes('?')) {
        throw new ProtocolError(
            ProtocolErrorCode.InvalidParams,
            'Query parameters are not supported on memory://help resources.'
        )
    }
    if (uri.includes('#')) {
        throw new ProtocolError(
            ProtocolErrorCode.InvalidParams,
            'Query parameters and fragments are not supported on memory://help resources.'
        )
    }
}

function buildAuditProfilesOverview(): Record<string, unknown> {
    return {
        topic: 'audit',
        description:
            'Language-specific adversarial audit checklists (COMPLEXITY_OK, Code Quality, Comments, Performance, Security, and Shift-Left graduation targets).',
        languages: CONCRETE_AUDIT_LANGUAGES.map((id) => {
            const profile = LANGUAGE_PROFILE_MAP.get(id)
            return {
                language: id,
                displayName: profile?.displayName ?? id,
                manifests: profile?.manifests ?? '',
                extensions: profile?.extensions ?? [],
                uri: `memory://help/audit/${id}`,
            }
        }),
        hint: 'Read memory://help/audit/{lang} (typescript, python, powershell, go, rust) for the full markdown audit checklist.',
    }
}

async function handleHelpRootResource(
    uri: string,
    context: ResourceContext
): Promise<ResourceResult> {
    assertNoHelpQueryParams(uri)
    const tools = filterVisibleHelpTools(await getAllToolDefinitionsAsync(context), context)
    const groups = new Map<string, { names: string[]; readOnly: boolean }>()
    for (const tool of tools) {
        const existing = groups.get(tool.group)
        if (existing) {
            existing.names.push(tool.name)
            if (!tool.annotations?.readOnlyHint) existing.readOnly = false
        } else {
            groups.set(tool.group, {
                names: [tool.name],
                readOnly: tool.annotations?.readOnlyHint ?? false,
            })
        }
    }

    const groupList = Array.from(groups.entries())
        .sort(([a], [b]) => HELP_GROUP_COLLATOR.compare(a, b))
        .map(([name, info]) => ({
            name,
            description: Object.hasOwn(GROUP_DESCRIPTIONS, name) ? GROUP_DESCRIPTIONS[name] : name,
            toolCount: info.names.length,
            readOnly: info.readOnly,
            tools: info.names.sort(),
            helpUri: `memory://help/${name}`,
        }))

    const data = {
        totalTools: tools.length,
        totalGroups: groupList.length,
        staticTopics: ['gotchas', 'templates'],
        auditProfiles: [...CONCRETE_AUDIT_LANGUAGES],
        auditHelpUri: 'memory://help/audit/{lang}',
        groups: groupList,
        hint: 'Read memory://help/{group} for detailed parameter info on each tool, memory://help/gotchas / memory://help/templates, or memory://help/audit/{lang} for language-specific adversarial audit gates.',
    }
    return { data: withResourceTokenMeta(data) }
}

interface HelpToolDetail {
    name: string
    title: string
    description: string
    parameters: readonly ParameterInfo[]
    annotations: {
        readOnly: boolean
        destructive: boolean
        idempotent: boolean
        openWorld: boolean
        sensitive: boolean
    }
    hasOutputSchema: boolean
}

const SNAKE_TO_CAMEL_RE = /_([a-z])/g
const HELP_GROUP_URI_RE = /^memory:\/\/help\/([^/?#]+)$/
const HELP_AUDIT_LANG_URI_RE = /^memory:\/\/help\/audit\/([^/?#]+)$/

function formatGroupToolDetails(
    groupTools: MinimalToolDef[],
    context: ResourceContext
): HelpToolDetail[] {
    const filterRaw = context.filterConfig?.raw
    const enabledSet = context.filterConfig?.enabledTools
    const isCodemodeOnly =
        filterRaw?.trim() === 'codemode' ||
        (enabledSet !== undefined &&
            enabledSet.has('mj_execute_code') &&
            (enabledSet.size === 1 ||
                (enabledSet.size === 2 && enabledSet.has('update_configuration'))))

    return groupTools.map((tool) => {
        let displayName = tool.name
        if (
            isCodemodeOnly &&
            tool.name !== 'mj_execute_code' &&
            tool.name !== 'update_configuration'
        ) {
            const camelCase = tool.name.replace(SNAKE_TO_CAMEL_RE, (_: string, letter: string) =>
                letter.toUpperCase()
            )
            displayName = `mj.${tool.group}.${camelCase}`
        }
        return {
            name: displayName,
            title: tool.title,
            description: tool.description,
            parameters: extractParameters(tool.inputSchema),
            annotations: {
                readOnly: tool.annotations?.readOnlyHint ?? false,
                destructive: tool.annotations?.destructiveHint ?? false,
                idempotent: tool.annotations?.idempotentHint ?? false,
                openWorld: tool.annotations?.openWorldHint ?? false,
                sensitive: tool.annotations?.sensitiveHint ?? false,
            },
            hasOutputSchema: tool.outputSchema !== undefined,
        }
    })
}

function throwUnknownHelpGroupError(
    groupName: string,
    context: ResourceContext,
    availableGroups?: readonly string[]
): never {
    const staticKeys = [
        ...[...HELP_CONTENT.keys()].filter((k) => !Object.hasOwn(GROUP_DESCRIPTIONS, k)),
        'audit',
    ]
    let availableGroupsHint: string
    if (availableGroups !== undefined) {
        availableGroupsHint =
            availableGroups.length > 0
                ? ` Available groups: ${availableGroups.join(', ')}.`
                : ' Available groups: none.'
    // Do not advertise potentially filtered-out tool groups when a tool filter is active.
    } else if (context.filterConfig !== undefined && context.filterConfig !== null) {
        availableGroupsHint = ' Read memory://help for available groups.'
    } else {
        availableGroupsHint = ` Available groups: ${Object.keys(GROUP_DESCRIPTIONS).sort().join(', ')}.`
    }
    const prefix =
        groupName === '*'
            ? 'Wildcard "*" is not supported for memory://help/{group}.'
            : `Group "${sanitizeErrorEchoToken(groupName, 64)}" not found.`
    throw new ProtocolError(
        ProtocolErrorCode.InvalidParams,
        `${prefix}${availableGroupsHint} Static help: ${staticKeys.join(', ')}.`
    )
}

async function handleHelpGroupResource(
    uri: string,
    context: ResourceContext
): Promise<ResourceResult> {
    assertNoHelpQueryParams(uri)
    const match = HELP_GROUP_URI_RE.exec(getBaseUri(uri))
    const rawGroupName = match?.[1] ? safeDecodeUriSegment(match[1]).trim() : undefined
    const groupName = rawGroupName === 'export' ? 'io' : rawGroupName

    if (!groupName) {
        throw new ProtocolError(
            ProtocolErrorCode.InvalidParams,
            'Invalid group name in URI. Read memory://help for a list of available groups.'
        )
    }

    if (groupName === 'audit') {
        return { data: withResourceTokenMeta(buildAuditProfilesOverview()) }
    }

    const staticContent = HELP_CONTENT.get(groupName)
    // [INVARIANT] Static-only topics (e.g., `gotchas`, `templates`) do not belong to any tool
    // group; return them immediately without triggering the lazy tools/index.js dynamic import.
    if (staticContent !== undefined && !Object.hasOwn(GROUP_DESCRIPTIONS, groupName)) {
        return { data: staticContent, mimeType: 'text/markdown' }
    }

    // [INVARIANT] Reject wildcards and unknown non-group/non-static keys before triggering the
    // lazy tools/index.js dynamic import so invalid URIs return InvalidParams even on stale dist/.
    if (
        groupName === '*' ||
        (staticContent === undefined && !Object.hasOwn(GROUP_DESCRIPTIONS, groupName))
    ) {
        throwUnknownHelpGroupError(groupName, context)
    }

    let rawTools: MinimalToolDef[]
    try {
        rawTools = await getAllToolDefinitionsAsync(context)
    } catch (err: unknown) {
        if (staticContent !== undefined && isStaleModuleNotFoundError(err)) {
            return { data: staticContent, mimeType: 'text/markdown' }
        }
        throw err
    }

    const tools = filterVisibleHelpTools(rawTools, context)
    const groupTools = tools.filter((t) => t.group === groupName)

    if (groupTools.length > 0) {
        const toolDetails = formatGroupToolDetails(groupTools, context)
        const result: Record<string, unknown> = {
            group: groupName,
            description: Object.hasOwn(GROUP_DESCRIPTIONS, groupName)
                ? GROUP_DESCRIPTIONS[groupName]
                : groupName,
            toolCount: toolDetails.length,
            tools: toolDetails,
        }
        if (staticContent) {
            result['helpContent'] = staticContent
        }
        return { data: withResourceTokenMeta(result) }
    }

    if (staticContent) {
        return { data: staticContent, mimeType: 'text/markdown' }
    }

    throwUnknownHelpGroupError(groupName, context, [...new Set(tools.map((t) => t.group))].sort())
}

/** [INTENT]: Maps Big Four audit axis slugs mistakenly passed as `{lang}` to their canonical MCP prompt names. */
const AUDIT_AXIS_TO_PROMPT: ReadonlyMap<string, string> = new Map([
    ['code-quality', 'adversarial-audit-code-quality'],
    ['code_quality', 'adversarial-audit-code-quality'],
    ['comments', 'adversarial-audit-comments'],
    ['performance', 'adversarial-audit-performance'],
    ['security', 'adversarial-audit-security'],
])
const MAX_AUDIT_AXIS_LENGTH = 12

function handleHelpAuditLanguageResource(uri: string): ResourceResult {
    assertNoHelpQueryParams(uri)
    const match = HELP_AUDIT_LANG_URI_RE.exec(getBaseUri(uri))
    const rawLang = match?.[1] ? safeDecodeUriSegment(match[1]).trim() : undefined
    const canonical = rawLang !== undefined ? resolveConcreteAuditLanguage(rawLang) : undefined
    const profile = canonical !== undefined ? LANGUAGE_PROFILE_MAP.get(canonical) : undefined

    if (profile === undefined) {
        const axisPrompt =
            rawLang !== undefined && rawLang.length <= MAX_AUDIT_AXIS_LENGTH
                ? AUDIT_AXIS_TO_PROMPT.get(rawLang.toLowerCase())
                : undefined
        const prefix =
            rawLang === '*'
                ? 'Wildcard "*" is not supported for memory://help/audit/{lang}.'
                : axisPrompt !== undefined
                  ? `"${sanitizeErrorEchoToken(rawLang ?? '', 64)}" is an audit axis, not a language — invoke the ${axisPrompt} MCP prompt instead and pass a language to memory://help/audit/{lang}.`
                  : `Audit language "${sanitizeErrorEchoToken(rawLang ?? '', 64)}" not found.`
        throw new ProtocolError(
            ProtocolErrorCode.InvalidParams,
            `${prefix} Supported languages: ${CONCRETE_AUDIT_LANGUAGES.join(', ')}.`
        )
    }
    return { data: profile.fullMarkdown, mimeType: 'text/markdown' }
}

export function getHelpResourceDefinitions(): InternalResourceDef[] {
    return [
        {
            uri: 'memory://help',
            name: 'Help — Tool Groups',
            title: 'Tool Group Overview',
            description:
                'Lists all tool groups with tool counts, descriptions, and available language audit profiles. Read memory://help/{group} or memory://help/audit/{lang}.',
            mimeType: 'application/json',
            icons: [ICON_BRIEFING],
            annotations: withCacheHints(300_000, 'session', ASSISTANT_FOCUSED),
            handler: handleHelpRootResource,
        },
        {
            uri: 'memory://help/audit/{lang}',
            name: 'Help — Adversarial Audit Language Gates',
            title: 'Language-Specific Adversarial Audit Gates',
            description:
                'Adversarial Code Quality, Comments, Performance, Security, and COMPLEXITY_OK audit gates for typescript, python, powershell, go, or rust.',
            mimeType: 'text/markdown',
            icons: [ICON_BRIEFING],
            annotations: withCacheHints(300_000, 'session', ASSISTANT_FOCUSED),
            handler: (uri) => handleHelpAuditLanguageResource(uri),
        },
        {
            uri: 'memory://help/{group}',
            name: 'Help — Tool Group Detail',
            title: 'Per-Group Tool Reference',
            description:
                'Detailed tool reference for a specific group with parameters and annotations (or memory://help/audit for the language audit index).',
            mimeType: 'application/json',
            icons: [ICON_BRIEFING],
            annotations: withCacheHints(300_000, 'session', ASSISTANT_FOCUSED),
            handler: handleHelpGroupResource,
        },
    ]
}
