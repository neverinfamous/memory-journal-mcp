import { isRecord } from './shared-utils.js'

const GITHUB_METHODS: ReadonlySet<string> = new Set([
    'get_github_issues',
    'getGithubIssues',
    'get_github_prs',
    'getGithubPrs',
    'get_github_issue',
    'getGithubIssue',
    'get_github_pr',
    'getGithubPr',
    'get_github_context',
    'getGithubContext',
    'get_kanban_board',
    'getKanbanBoard',
    'move_kanban_item',
    'moveKanbanItem',
    'add_kanban_item',
    'addKanbanItem',
    'delete_kanban_item',
    'deleteKanbanItem',
    'create_github_project',
    'createGithubProject',
    'create_github_issue_with_entry',
    'createGithubIssueWithEntry',
    'close_github_issue_with_entry',
    'closeGithubIssueWithEntry',
    'get_github_milestones',
    'getGithubMilestones',
    'get_github_milestone',
    'getGithubMilestone',
    'create_github_milestone',
    'createGithubMilestone',
    'update_github_milestone',
    'updateGithubMilestone',
    'delete_github_milestone',
    'deleteGithubMilestone',
    'get_repo_insights',
    'getRepoInsights',
    'get_copilot_reviews',
    'getCopilotReviews',
])

const BACKUP_METHODS: ReadonlySet<string> = new Set([
    'backup_journal',
    'backupJournal',
    'team_backup',
    'teamBackup',
    'list_backups',
    'listBackups',
    'team_list_backups',
    'teamListBackups',
    'restore_backup',
    'restoreBackup',
    'team_restore_backup',
    'teamRestoreBackup',
    'cleanup_backups',
    'cleanupBackups',
    'team_cleanup_backups',
    'teamCleanupBackups',
])

const SINGULAR_MILESTONE_METHODS: ReadonlySet<string> = new Set([
    'get_github_milestone',
    'getGithubMilestone',
    'update_github_milestone',
    'updateGithubMilestone',
    'delete_github_milestone',
    'deleteGithubMilestone',
])
const SINGULAR_ISSUE_METHODS: ReadonlySet<string> = new Set([
    'get_github_issue',
    'getGithubIssue',
    'close_github_issue_with_entry',
    'closeGithubIssueWithEntry',
    'add_kanban_item',
    'addKanbanItem',
])
const SINGULAR_PR_METHODS: ReadonlySet<string> = new Set([
    'get_github_pr',
    'getGithubPr',
    'get_copilot_reviews',
    'getCopilotReviews',
])
const MILESTONE_CONFLICT_AWARE_ALIASES: ReadonlySet<string> = new Set(['milestone_id'])
const ISSUE_NUMBER_ALIASES = ['issue_id', 'issue'] as const
const ISSUE_CONFLICT_AWARE_ALIASES: ReadonlySet<string> = new Set(ISSUE_NUMBER_ALIASES)
const PR_NUMBER_ALIASES = ['pr_id', 'pull_number', 'pull_request_id', 'pr'] as const
const PR_CONFLICT_AWARE_ALIASES: ReadonlySet<string> = new Set(PR_NUMBER_ALIASES)

export function applyGithubAndBackupInterceptions(
    methodName: string,
    args: unknown[],
    alreadyCloned = false
): { args: unknown[] } | { error: Record<string, unknown> } {
    if (GITHUB_METHODS.has(methodName) && args.length === 1 && isRecord(args[0])) {
        const ghRes = applyGithubInterceptions(methodName, args[0], alreadyCloned)
        if ('error' in ghRes) return ghRes
        args[0] = ghRes.obj
    }

    if (BACKUP_METHODS.has(methodName) && args.length === 1 && isRecord(args[0])) {
        const bkRes = applyBackupInterceptions(methodName, args[0], alreadyCloned)
        if ('error' in bkRes) return bkRes
        args[0] = bkRes.obj
    }

    return { args }
}

function methodLeaf(methodName: string): string {
    const splitAt = Math.max(methodName.lastIndexOf('.'), methodName.lastIndexOf('/'))
    return splitAt === -1 ? methodName : methodName.slice(splitAt + 1)
}

const CREATE_ISSUE_LEAVES: ReadonlySet<string> = new Set([
    'create_github_issue', 'createGithubIssue',
    'create_github_issue_with_entry', 'createGithubIssueWithEntry',
])
const MILESTONE_WRITE_LEAVES: ReadonlySet<string> = new Set([
    'create_github_milestone', 'createGithubMilestone',
    'update_github_milestone', 'updateGithubMilestone',
])
const CREATE_PROJECT_LEAVES: ReadonlySet<string> = new Set([
    'create_github_project', 'createGithubProject',
])
const TEMPLATE_PROJECT_ALIASES = ['template_project', 'template'] as const
const TEMPLATE_PROJECT_CONFLICT_AWARE_ALIASES: ReadonlySet<string> = new Set(
    TEMPLATE_PROJECT_ALIASES
)
const CLOSE_ISSUE_LEAVES: ReadonlySet<string> = new Set([
    'close_github_issue', 'closeGithubIssue',
    'close_github_issue_with_entry', 'closeGithubIssueWithEntry',
])
const STATE_PARAM_LEAVES: ReadonlySet<string> = new Set([
    'get_github_issues', 'getGithubIssues',
    'get_github_prs', 'getGithubPrs',
    'get_github_milestones', 'getGithubMilestones',
])
const GITHUB_CONTEXT_LEAVES: ReadonlySet<string> = new Set(['get_github_context', 'getGithubContext'])
const BACKUP_CREATE_METHODS: ReadonlySet<string> = new Set(['backup_journal', 'backupJournal', 'team_backup', 'teamBackup'])
const BACKUP_LIST_METHODS: ReadonlySet<string> = new Set(['list_backups', 'listBackups', 'team_list_backups', 'teamListBackups'])
const BACKUP_RESTORE_METHODS: ReadonlySet<string> = new Set(['restore_backup', 'restoreBackup', 'team_restore_backup', 'teamRestoreBackup'])
const BACKUP_CLEANUP_METHODS: ReadonlySet<string> = new Set(['cleanup_backups', 'cleanupBackups', 'team_cleanup_backups', 'teamCleanupBackups'])

function leafEquals(methodName: string, names: ReadonlySet<string>): boolean {
    return names.has(methodLeaf(methodName))
}

function mapGithubTextKeys(methodName: string, obj: Record<string, unknown>): void {
    const isCreateIssue = leafEquals(methodName, CREATE_ISSUE_LEAVES)
    const isMilestoneWrite = leafEquals(methodName, MILESTONE_WRITE_LEAVES)
    const isCreateProject = leafEquals(methodName, CREATE_PROJECT_LEAVES)
    const isCloseIssue = leafEquals(methodName, CLOSE_ISSUE_LEAVES)

    if (isCreateProject) {
        if (obj['name'] !== undefined) {
            if (obj['title'] === undefined) {
                obj['title'] = obj['name']
                Reflect.deleteProperty(obj, 'name')
            } else if (Object.is(obj['title'], obj['name'])) {
                Reflect.deleteProperty(obj, 'name')
            }
        }
        if (obj['short_description'] !== undefined) {
            if (obj['description'] === undefined) {
                obj['description'] = obj['short_description']
                Reflect.deleteProperty(obj, 'short_description')
            } else if (Object.is(obj['description'], obj['short_description'])) {
                Reflect.deleteProperty(obj, 'short_description')
            }
        }
        remapSingularNumberAliases(
            obj,
            'template_project_number',
            TEMPLATE_PROJECT_ALIASES,
            TEMPLATE_PROJECT_CONFLICT_AWARE_ALIASES
        )
    }

    for (const key of ['text', 'message', 'description'] as const) {
        if (obj[key] === undefined) continue
        if (isCreateIssue) {
            if (obj['journal_content'] !== undefined) {
                if (obj['entry_content'] === undefined) {
                    obj['entry_content'] = obj['journal_content']
                    Reflect.deleteProperty(obj, 'journal_content')
                } else if (obj['entry_content'] === obj['journal_content']) {
                    Reflect.deleteProperty(obj, 'journal_content')
                }
            }
            if (obj['body'] === undefined) {
                obj['body'] = obj[key]
                Reflect.deleteProperty(obj, key)
            }
        } else if (isMilestoneWrite || isCreateProject) {
            if (key !== 'description' && obj['title'] === undefined) {
                obj['title'] = obj[key]
                Reflect.deleteProperty(obj, key)
            }
        } else if (isCloseIssue) {
            if (obj['comment'] === undefined && key !== 'description') {
                obj['comment'] = obj[key]
                Reflect.deleteProperty(obj, key)
            } else if (obj['resolution_notes'] === undefined && key === 'description') {
                obj['resolution_notes'] = obj[key]
                delete obj['description']
            }
        }
    }
}

function remapSingularNumberAliases(
    obj: Record<string, unknown>,
    canonicalKey: string,
    aliases: readonly string[],
    conflictAwareAliases: ReadonlySet<string>
): void {
    for (const alias of aliases) {
        const val = obj[alias]
        if (val === undefined) continue
        if (obj[canonicalKey] === undefined) {
            obj[canonicalKey] = val
            Reflect.deleteProperty(obj, alias)
        } else if (conflictAwareAliases.has(alias) && Object.is(obj[canonicalKey], val)) {
            Reflect.deleteProperty(obj, alias)
        }
    }
}

function mapKanbanAndMilestoneKeepAliases(methodName: string, obj: Record<string, unknown>): void {
    if (methodName === 'get_kanban_board' || methodName === 'getKanbanBoard') {
        for (const k of ['keep', 'path']) {
            if (obj[k] !== undefined && obj['project_number'] === undefined) {
                obj['project_number'] = obj[k]
                Reflect.deleteProperty(obj, k)
            }
        }
    }
    if (methodName === 'move_kanban_item' || methodName === 'moveKanbanItem') {
        if (obj['keep'] !== undefined && obj['item_id'] === undefined) {
            obj['item_id'] = obj['keep']
            delete obj['keep']
        }
        if (obj['path'] !== undefined && obj['target_status'] === undefined) {
            obj['target_status'] = obj['path']
            delete obj['path']
        }
    }
    if (methodName === 'add_kanban_item' || methodName === 'addKanbanItem') {
        if (obj['keep'] !== undefined && obj['issue_number'] === undefined) {
            obj['issue_number'] = obj['keep']
            delete obj['keep']
        }
    }
    if (methodName === 'delete_kanban_item' || methodName === 'deleteKanbanItem') {
        if (obj['keep'] !== undefined && obj['item_id'] === undefined) {
            obj['item_id'] = obj['keep']
            delete obj['keep']
        }
    }
    if (SINGULAR_MILESTONE_METHODS.has(methodName)) {
        remapSingularNumberAliases(
            obj,
            'milestone_number',
            ['keep', 'milestone_id'],
            MILESTONE_CONFLICT_AWARE_ALIASES
        )
    }
    if (SINGULAR_ISSUE_METHODS.has(methodName)) {
        remapSingularNumberAliases(
            obj,
            'issue_number',
            ISSUE_NUMBER_ALIASES,
            ISSUE_CONFLICT_AWARE_ALIASES
        )
    }
    if (SINGULAR_PR_METHODS.has(methodName)) {
        remapSingularNumberAliases(
            obj,
            'pr_number',
            PR_NUMBER_ALIASES,
            PR_CONFLICT_AWARE_ALIASES
        )
    }
}

function splitOwnerRepoSlug(obj: Record<string, unknown>): void {
    if (typeof obj['repo'] !== 'string' || !obj['repo'].includes('/') || obj['repo'].includes('\\')) return
    const parts = obj['repo'].trim().split('/')
    const isSlug =
        parts.length === 2 &&
        Boolean(parts[0]) &&
        Boolean(parts[1]) &&
        parts[0] !== '.' &&
        parts[0] !== '..' &&
        !/^[a-zA-Z]:$/.test(parts[0] ?? '')
    if (isSlug && parts[0] && parts[1]) {
        if (obj['owner'] === undefined) obj['owner'] = parts[0]
        obj['repo'] = parts[1].replace(/\.git$/i, '')
    }
}

const BACKUP_NAME_ALIASES = ['description', 'message', 'text', 'path', 'q', 'keep', 'mode'] as const
const BACKUP_RESTORE_ALIASES = ['path', 'file', 'text', 'message', 'description', 'q', 'keep', 'mode'] as const
const BACKUP_CLEANUP_ALIASES = ['keep', 'limit', 'q', 'mode', 'text', 'message', 'description', 'path'] as const

function promoteFirstBackupAlias(
    obj: Record<string, unknown>,
    aliases: readonly string[],
    canonicalKey: string
): void {
    if (obj[canonicalKey] !== undefined) return
    for (const k of aliases) {
        const val = obj[k]
        if (val !== undefined && obj[canonicalKey] === undefined) {
            obj[canonicalKey] = val
            Reflect.deleteProperty(obj, k)
        } else if (val === undefined) {
            Reflect.deleteProperty(obj, k)
        }
    }
}

function applyGithubInterceptions(
    methodName: string,
    rawObj: Record<string, unknown>,
    alreadyCloned: boolean
): { obj: Record<string, unknown> } | { error: Record<string, unknown> } {
    const obj = alreadyCloned ? rawObj : { ...rawObj }

    for (const aliasKey of ['repo_name', 'repoName', 'repository'] as const) {
        if (!(aliasKey in obj)) continue
        const aliasVal = obj[aliasKey]
        if (aliasVal === undefined) {
            Reflect.deleteProperty(obj, aliasKey)
            continue
        }
        if (obj['repo'] === undefined) {
            obj['repo'] = aliasVal
            Reflect.deleteProperty(obj, aliasKey)
            continue
        }
        if (
            typeof obj['repo'] === 'string' &&
            typeof aliasVal === 'string' &&
            obj['repo'].trim().toLowerCase() === aliasVal.trim().toLowerCase()
        ) {
            Reflect.deleteProperty(obj, aliasKey)
            continue
        }
        return {
            error: {
                success: false,
                error: `Conflicting values provided for 'repo' and '${aliasKey}'.`,
                code: 'VALIDATION_ERROR',
                category: 'validation',
                suggestion: "Pass only the canonical 'repo' parameter.",
                recoverable: true,
            },
        }
    }

    splitOwnerRepoSlug(obj)
    mapGithubTextKeys(methodName, obj)

    const hasStateParam = leafEquals(methodName, STATE_PARAM_LEAVES)
    if (hasStateParam && obj['keep'] !== undefined && obj['state'] === undefined) {
        if (obj['keep'] === true) obj['state'] = 'open'
        else if (obj['keep'] === false) obj['state'] = 'closed'
        else if (typeof obj['keep'] === 'string') obj['state'] = obj['keep']
        delete obj['keep']
    }

    mapKanbanAndMilestoneKeepAliases(methodName, obj)

    if (
        obj['summary_only'] === undefined &&
        (obj['mode'] === 'summary' || obj['mode'] === 'full')
    ) {
        obj['summary_only'] = obj['mode'] === 'summary'
        delete obj['mode']
    }

    if (hasStateParam && (obj['q'] !== undefined || obj['query'] !== undefined || obj['search'] !== undefined)) {
        return {
            error: {
                success: false,
                error: `${methodName} does not support search queries (q/query/search). It only supports listing by state (open/closed).`,
                code: 'VALIDATION_ERROR',
                category: 'validation',
                suggestion: 'Remove the query parameter to list items, or use GitHub directly for complex searches.',
                recoverable: true,
            },
        }
    }

    if (leafEquals(methodName, GITHUB_CONTEXT_LEAVES) && obj['path'] !== undefined) {
        return {
            error: {
                success: false,
                error: "get_github_context does not take a 'path' parameter. It returns repository-wide context.",
                code: 'VALIDATION_ERROR',
                category: 'validation',
                suggestion: 'Remove the path parameter.',
                recoverable: true,
            },
        }
    }

    return { obj }
}

function applyBackupInterceptions(
    methodName: string,
    rawObj: Record<string, unknown>,
    alreadyCloned: boolean
): { obj: Record<string, unknown> } | { error: Record<string, unknown> } {
    const obj = alreadyCloned ? rawObj : { ...rawObj }

    if (BACKUP_CREATE_METHODS.has(methodName)) {
        promoteFirstBackupAlias(obj, BACKUP_NAME_ALIASES, 'name')
    }

    if (BACKUP_LIST_METHODS.has(methodName)) {
        if (
            obj['q'] !== undefined ||
            obj['query'] !== undefined ||
            obj['search'] !== undefined ||
            obj['text'] !== undefined ||
            obj['message'] !== undefined ||
            obj['description'] !== undefined ||
            obj['path'] !== undefined ||
            obj['keep'] !== undefined ||
            obj['mode'] !== undefined
        ) {
            return {
                error: {
                    success: false,
                    error: `${methodName} does not support search queries or other parameters. It lists all available backups.`,
                    code: 'VALIDATION_ERROR',
                    category: 'validation',
                    suggestion: 'Remove these parameters.',
                    recoverable: true,
                },
            }
        }
        if (obj['limit'] !== undefined) {
            return {
                error: {
                    success: false,
                    error: `${methodName} does not support a limit parameter.`,
                    code: 'VALIDATION_ERROR',
                    category: 'validation',
                    suggestion: 'Remove the limit parameter.',
                    recoverable: true,
                },
            }
        }
    }

    if (BACKUP_RESTORE_METHODS.has(methodName)) {
        promoteFirstBackupAlias(obj, BACKUP_RESTORE_ALIASES, 'filename')
    }

    if (BACKUP_CLEANUP_METHODS.has(methodName)) {
        promoteFirstBackupAlias(obj, BACKUP_CLEANUP_ALIASES, 'keep_count')
    }

    return { obj }
}
