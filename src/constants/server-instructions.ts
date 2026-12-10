/**
 * Server instructions for Memory Journal MCP.
 *
 * Slim instructions are sent to MCP clients during initialization.
 * Detailed help is available on-demand via memory://help resources.
 * Instructions are dynamically generated based on enabled tool groups.
 */

import type { ToolGroup } from '../types/index.js'
import { getEnabledGroups, isToolGroup } from '../filtering/tool-filter.js'
import { TOOL_GROUPS } from '../filtering/tool-constants.js'
import {
    sliceUntrustedInline,
    sanitizeDisplayIdentifier,
} from '../handlers/resources/fencing-helpers.js'
import { extractPreview } from '../handlers/resources/core/briefing/preview-helpers.js'

import { CORE_INSTRUCTIONS, CODE_MODE_INSTRUCTIONS } from './instructions/base.js'
import { CORE_HELP } from './instructions/core.js'
import { SEARCH_HELP } from './instructions/search.js'
import { ANALYTICS_HELP } from './instructions/analytics.js'
import { RELATIONSHIPS_HELP } from './instructions/relationships.js'
import { IO_HELP } from './instructions/io.js'
import { ADMIN_HELP } from './instructions/admin.js'
import { CODEMODE_HELP } from './instructions/codemode.js'
import { GIT_HELP } from './instructions/git.js'
import { GITHUB_HELP } from './instructions/github.js'
import { BACKUP_HELP } from './instructions/backup.js'
import { GOTCHAS_HELP } from './instructions/gotchas.js'
import { TEMPLATES_HELP } from './instructions/templates.js'
import { TEAM_HELP } from './instructions/team.js'

/**
 * Prompt definition for instruction generation
 */
export interface PromptDefinition {
    name: string
    description?: string
}

/**
 * Latest entry snapshot for initial briefing
 */
export interface LatestEntrySnapshot {
    id: number
    timestamp: string
    entryType: string
    content: string
}

// =============================================================================
// Composable Instruction Segments
// =============================================================================

/**
 * All help keys that have content (for dynamic help pointer generation).
 */
const HELP_GROUP_KEYS: readonly ToolGroup[] = [
    'core',
    'search',
    'analytics',
    'relationships',
    'io',
    'admin',
    'github',
    'git',
    'backup',
    'team',
    'codemode',
]

const LINE_BREAK_RE = /[\r\n\u2028\u2029]/

/** Constrain SQLite timestamp metadata to single-line ISO-safe tokens before header interpolation. */
function sanitizeEntryTimestamp(value: string): string {
    const firstLine = value.split(LINE_BREAK_RE, 1)[0] ?? ''
    return firstLine.replace(/[^0-9TtZz:.\-+ ]/g, '').trim().slice(0, 40)
}

/** Constrain SQLite entryType metadata to a single-line display identifier before header interpolation. */
function sanitizeEntryType(value: string): string {
    const firstLine = value.split(LINE_BREAK_RE, 1)[0] ?? ''
    return sanitizeDisplayIdentifier(firstLine, 64)
}

/**
 * Build dynamic help pointers listing only the enabled groups.
 */
function buildHelpPointers(groups: Set<ToolGroup>): string {
    const enabledHelpGroups = HELP_GROUP_KEYS.filter((k) => groups.has(k))
    if (enabledHelpGroups.length === 0) {
        return (
            '\n\nRead `memory://help/gotchas` for gotchas and critical usage patterns.\n' +
            'Read `memory://help/templates` for required entry content templates.'
        )
    }
    return '\n\n## Available Help\n\n' +
        'Read `memory://help/gotchas` for gotchas and critical usage patterns.\n' +
        'Read `memory://help/templates` for required entry content templates.\n' +
        'Read `memory://help/{group}` for: ' + enabledHelpGroups.join(', ') + '.'
}

/**
 * Build active groups summary listing enabled group names with tool counts.
 */
function buildActiveGroupsSummary(enabledTools: Set<string>): string {
    const activeGroups: { group: ToolGroup; tools: string[] }[] = []

    for (const group of Object.keys(TOOL_GROUPS)) {
        if (!isToolGroup(group)) continue
        const enabledInGroup = TOOL_GROUPS[group].filter((tool) => enabledTools.has(tool))
        if (enabledInGroup.length > 0) {
            activeGroups.push({ group, tools: enabledInGroup })
        }
    }

    if (activeGroups.length === 0) return ''

    const activeCount = activeGroups.reduce((sum, g) => sum + g.tools.length, 0)
    let summary = `\n\n## Active Tools (${String(activeCount)})\n`
    for (const { group, tools } of activeGroups) {
        summary += `**${group}**: ${tools.map((t) => `\`${t}\``).join(', ')}\n`
    }
    return summary
}

// =============================================================================
// Public API
// =============================================================================

export type InstructionLevel = 'essential' | 'detailed' | 'full'

/**
 * Generate dynamic instructions based on enabled tool groups and instruction level.
 *
 * Sections are conditionally included based on which tool groups are enabled.
 *
 * @param enabledTools - Set of enabled tool names
 * @param prompts - Available prompt definitions
 * @param latestEntry - Optional latest entry for context snapshot
 * @param enabledGroups - Optional pre-computed enabled groups; derived from enabledTools if omitted
 * @param config - Server configuration for context
 */
export function generateStandardInstructions(
    enabledTools: Set<string>,
    prompts: PromptDefinition[],
    latestEntry?: LatestEntrySnapshot,
    enabledGroups?: Set<ToolGroup>,
    config?: { defaultWorkspaceId?: string | undefined; instructionLevel?: InstructionLevel | undefined }
): string {
    const level = config?.instructionLevel ?? 'detailed'
    // Derive enabled groups from enabled tools if not provided (backward compat)
    const groups = enabledGroups ?? getEnabledGroups(enabledTools)

    // Always start with core instructions (overview + behaviors)
    let instructions = CORE_INSTRUCTIONS

    const rawWorkspace = config?.defaultWorkspaceId?.trim()
    if (rawWorkspace !== undefined && rawWorkspace !== '' && rawWorkspace !== '*') {
        const safeWorkspace = sanitizeDisplayIdentifier(rawWorkspace)
        if (safeWorkspace.length > 0) {
            instructions += `\n\n### Multi-Tenancy\n**Active Workspace:** \`${safeWorkspace}\`\nAll entries and searches are isolated to this workspace by default. Prefer passing explicit \`workspace_id\` and \`project_number\` on writes (and \`workspace_id\` on reads/searches to override the active workspace). When omitted, \`workspace_id\` resolves from \`project_number\`, \`projectRegistry\`, or the active workspace.`
        }
    }

    // Code Mode snippet — only when codemode group is enabled
    if (level !== 'essential' && groups.has('codemode')) {
        instructions += CODE_MODE_INSTRUCTIONS
    }

    // Add latest entry snapshot for immediate context (compact format)
    if (level !== 'essential' && latestEntry) {
        const safeTimestamp = sanitizeEntryTimestamp(latestEntry.timestamp)
        const safeEntryType = sanitizeEntryType(latestEntry.entryType)
        const fencedPreview = sliceUntrustedInline(extractPreview(latestEntry.content, 120), 121)
        instructions += `\n\n**Latest**: #${String(latestEntry.id)} (${safeTimestamp}) ${safeEntryType}\n> ${fencedPreview}`
    }

    // Always include help pointers; gate active groups summary and prompts on level !== 'essential'
    instructions += buildHelpPointers(groups)
    if (level !== 'essential') {
        instructions += buildActiveGroupsSummary(enabledTools)
    }

    // Add prompts section
    if (level !== 'essential' && prompts.length > 0) {
        instructions += `\n## Prompts (${String(prompts.length)})\n`
        instructions += 'Pre-built templates and guided workflows:\n'
        for (const prompt of prompts) {
            const safeName = prompt.name.replace(/[\r\n\u2028\u2029`]+/g, ' ').trim()
            const safeDesc = prompt.description?.replace(/[\r\n\u2028\u2029]+/g, ' ').trim()
            instructions +=
                safeDesc !== undefined && safeDesc !== ''
                    ? `- \`${safeName}\` - ${safeDesc}\n`
                    : `- \`${safeName}\`\n`
        }
    }

    if (level === 'full') {
        instructions = `${instructions.trimEnd()}\n\n${GOTCHAS_HELP}`
    }

    return instructions
}

/**
 * Generate instructions optimized for Code Mode (consolidated API reference).
 */
export function generateCodeModeInstructions(
    enabledTools: Set<string>,
    prompts: PromptDefinition[],
    latestEntry?: LatestEntrySnapshot,
    enabledGroups?: Set<ToolGroup>,
    config?: { defaultWorkspaceId?: string | undefined; instructionLevel?: InstructionLevel | undefined }
): string {
    const resolvedGroups = enabledGroups ?? getEnabledGroups(enabledTools)
    const standard = generateStandardInstructions(
        enabledTools,
        prompts,
        latestEntry,
        resolvedGroups,
        config
    )
    if (config?.instructionLevel === 'essential') {
        return standard
    }
    return `${standard.trimEnd()}\n\n${CODEMODE_HELP}`
}

/**
 * Help content keyed by group name.
 * 'gotchas' and 'templates' are the always-available help keys (memory://help/gotchas, memory://help/templates).
 * Other keys are feature-specific help (memory://help/{key}).
 */
export const HELP_CONTENT: ReadonlyMap<string, string> = new Map([
    ['core', CORE_HELP],
    ['search', SEARCH_HELP],
    ['analytics', ANALYTICS_HELP],
    ['relationships', RELATIONSHIPS_HELP],
    ['io', IO_HELP],
    ['admin', ADMIN_HELP],
    ['github', GITHUB_HELP],
    ['git', GIT_HELP],
    ['backup', BACKUP_HELP],
    ['team', TEAM_HELP],
    ['codemode', CODEMODE_HELP],
    ['gotchas', GOTCHAS_HELP],
    ['templates', TEMPLATES_HELP],
])
