import { ResourceNotFoundError } from '../../types/errors.js'

interface ToolGroupIconMetadata {
    iconUrl: string
    title: string
    description: string
}

const TOOL_GROUP_ICON_METADATA: Record<string, ToolGroupIconMetadata> = {
    core: {
        iconUrl: 'https://cdn.jsdelivr.net/npm/@mdi/svg@7.4.47/svg/notebook.svg',
        title: 'Journal Core',
        description: 'Core journal operations',
    },
    search: {
        iconUrl: 'https://cdn.jsdelivr.net/npm/@mdi/svg@7.4.47/svg/magnify.svg',
        title: 'Search',
        description: 'Entry search operations',
    },
    analytics: {
        iconUrl: 'https://cdn.jsdelivr.net/npm/@mdi/svg@7.4.47/svg/chart-bar.svg',
        title: 'Analytics',
        description: 'Journal analytics',
    },
    relationships: {
        iconUrl: 'https://cdn.jsdelivr.net/npm/@mdi/svg@7.4.47/svg/graph-outline.svg',
        title: 'Relationships',
        description: 'Entry relationship management',
    },
    io: {
        iconUrl: 'https://cdn.jsdelivr.net/npm/@mdi/svg@7.4.47/svg/swap-horizontal.svg',
        title: 'IO',
        description: 'Import/export operations',
    },
    admin: {
        iconUrl: 'https://cdn.jsdelivr.net/npm/@mdi/svg@7.4.47/svg/cog.svg',
        title: 'Admin',
        description: 'Administrative operations',
    },
    github: {
        iconUrl: 'https://cdn.jsdelivr.net/npm/@mdi/svg@7.4.47/svg/github.svg',
        title: 'GitHub',
        description: 'GitHub integration',
    },
    backup: {
        iconUrl: 'https://cdn.jsdelivr.net/npm/@mdi/svg@7.4.47/svg/backup-restore.svg',
        title: 'Backup',
        description: 'Backup and restore',
    },
    team: {
        iconUrl: 'https://cdn.jsdelivr.net/npm/@mdi/svg@7.4.47/svg/account-group.svg',
        title: 'Team',
        description: 'Team collaboration',
    },
    codemode: {
        iconUrl: 'https://cdn.jsdelivr.net/npm/@mdi/svg@7.4.47/svg/code-braces.svg',
        title: 'Code Mode',
        description: 'Sandboxed code execution',
    },
    git: {
        iconUrl: 'https://cdn.jsdelivr.net/npm/@mdi/svg@7.4.47/svg/source-branch.svg',
        title: 'Git History',
        description: 'Git history operations',
    },
}

/**
 * Map a tool group identifier to its Material Design icon metadata.
 */
export function getToolIcon(group: string): ToolGroupIconMetadata | undefined {
    return Object.hasOwn(TOOL_GROUP_ICON_METADATA, group)
        ? TOOL_GROUP_ICON_METADATA[group]
        : undefined
}

const CODEMODE_FLAT_PREFIXES = [
    'mj_core_', 'mj_admin_', 'mj_search_', 'mj_analytics_', 'mj_relationships_',
    'mj_io_', 'mj_github_', 'mj_git_', 'mj_backup_', 'mj_team_',
]
const CORE_CODEMODE_HINTS: Record<string, string> = {
    create_entry: 'mj.core.createEntry', createEntry: 'mj.core.createEntry',
    insert_entry: 'mj.core.createEntry', insertEntry: 'mj.core.createEntry',
    add_entry: 'mj.core.createEntry', addEntry: 'mj.core.createEntry',
    search_entries: 'mj.search.searchEntries', searchEntries: 'mj.search.searchEntries',
    get_recent_entries: 'mj.core.getRecentEntries', getRecentEntries: 'mj.core.getRecentEntries',
    list_projects: 'mj.admin.listProjects', listProjects: 'mj.admin.listProjects',
    get_project: 'mj.admin.getProject', getProject: 'mj.admin.getProject',
}

/** Throw descriptive ResourceNotFoundError with Code Mode guidance when an unknown tool is called. */
export function throwToolNotFoundError(name: string): never {
    if (name === 'read_resource' || name === 'readResource') {
        throw new ResourceNotFoundError(
            'Tool',
            `${name}. Code Mode cannot directly call read_resource as an MCP tool. Use mj_execute_code or query tools directly.`
        )
    }
    const hintMethod = Object.hasOwn(CORE_CODEMODE_HINTS, name) ? CORE_CODEMODE_HINTS[name] : undefined
    if (hintMethod !== undefined) {
        throw new ResourceNotFoundError(
            'Tool',
            `${name}. memory-journal-mcp uses Code Mode: use 'mj_execute_code' with JavaScript (e.g. return await ${hintMethod}(...)).`
        )
    }
    if (
        name.includes('.') ||
        name.startsWith('mj.') ||
        CODEMODE_FLAT_PREFIXES.some((prefix) => name.startsWith(prefix))
    ) {
        throw new ResourceNotFoundError(
            'Tool',
            `${name}. '${name}' is a Code Mode JavaScript function/namespace, not a top-level MCP tool. Use 'mj_execute_code' with JavaScript (e.g. return await ${name}({ ... })).`
        )
    }
    throw new ResourceNotFoundError('Tool', name)
}
