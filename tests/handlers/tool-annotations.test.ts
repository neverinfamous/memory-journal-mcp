/**
 * Tool Annotations Invariant Test
 *
 * Structural enforcement: verifies every registered tool has complete MCP
 * behavioral annotations (`readOnlyHint`, `openWorldHint`, `destructiveHint`,
 * `idempotentHint`), non-empty title, contradiction-free hints, and exact
 * allowlist parity for canonical `TOOL_GROUPS` tools.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { getTools } from '../../src/handlers/tools/index.js'
import {
    ALWAYS_ENABLED_TOOLS,
    getAllToolNames,
    parseToolFilter,
} from '../../src/filtering/tool-filter.js'
import { getRequiredScope } from '../../src/auth/scope-map.js'
import { DatabaseAdapterFactory } from '../../src/database/adapter-factory.js'
import type { IDatabaseAdapter } from '../../src/database/core/interfaces.js'
import type { ToolRegistration } from '../../src/types/index.js'

const OPEN_WORLD_ALLOWLIST = [
    'add_kanban_item',
    'close_github_issue_with_entry',
    'create_github_issue_with_entry',
    'create_github_milestone',
    'create_github_project',
    'delete_github_milestone',
    'delete_kanban_item',
    'export_markdown',
    'get_copilot_reviews',
    'get_github_context',
    'get_github_issue',
    'get_github_issues',
    'get_github_milestone',
    'get_github_milestones',
    'get_github_pr',
    'get_github_prs',
    'get_kanban_board',
    'get_repo_insights',
    'import_external',
    'import_markdown',
    'mj_execute_code',
    'move_kanban_item',
    'team_export_markdown',
    'team_import_external',
    'team_import_markdown',
    'update_github_milestone',
]

const DESTRUCTIVE_ALLOWLIST = [
    'batch_delete_entries',
    'cleanup_backups',
    'delete_entry',
    'delete_github_milestone',
    'delete_kanban_item',
    'delete_project',
    'merge_tags',
    'mj_execute_code',
    'restore_backup',
    'run_auto_prune',
    'team_batch_delete_entries',
    'team_consolidate_authors',
    'team_delete_entry',
    'team_merge_tags',
    'team_remove_author_alias',
    'team_remove_member',
    'team_unlink_entries',
    'unlink_entries',
]

const IDEMPOTENT_WRITE_ALLOWLIST = [
    'add_kanban_item',
    'add_to_vector_index',
    'check_entry_staleness',
    'cleanup_backups',
    'export_markdown',
    'link_entries',
    'mark_anchors_stale',
    'move_kanban_item',
    'optimize_database',
    'rebuild_vector_index',
    'register_project',
    'team_add_author_alias',
    'team_add_to_vector_index',
    'team_export_markdown',
    'team_link_entries',
    'team_rebuild_vector_index',
    'team_unlink_entries',
    'team_update_member_role',
    'unlink_entries',
    'update_configuration',
    'update_github_milestone',
]

const SENSITIVE_ALLOWLIST = [
    'backup_journal',
    'cleanup_backups',
    'delete_project',
    'export_markdown',
    'get_consolidation_plan',
    'import_external',
    'import_markdown',
    'list_backups',
    'mj_execute_code',
    'optimize_database',
    'rebuild_vector_index',
    'register_project',
    'restore_backup',
    'run_auto_prune',
    'search_audit_log',
    'team_add_author_alias',
    'team_add_member',
    'team_backup',
    'team_consolidate_authors',
    'team_export_markdown',
    'team_get_member',
    'team_import_external',
    'team_import_markdown',
    'team_list_author_aliases',
    'team_list_backups',
    'team_list_members',
    'team_rebuild_vector_index',
    'team_remove_author_alias',
    'team_remove_member',
    'team_resolve_author',
    'team_update_member_role',
    'update_configuration',
    'update_project',
]

const READ_ONLY_ALLOWLIST = [
    'analyze_commit_patterns',
    'cross_team_search',
    'export_entries',
    'get_audit_trust',
    'get_commit_history',
    'get_consolidation_plan',
    'get_copilot_reviews',
    'get_cross_project_insights',
    'get_entry_by_id',
    'get_entry_history',
    'get_github_context',
    'get_github_issue',
    'get_github_issues',
    'get_github_milestone',
    'get_github_milestones',
    'get_github_pr',
    'get_github_prs',
    'get_kanban_board',
    'get_project',
    'get_recent_entries',
    'get_release_info',
    'get_repo_insights',
    'get_statistics',
    'get_unreleased_commits',
    'get_vector_index_stats',
    'list_audit_runs',
    'list_backups',
    'list_deleted_entries',
    'list_projects',
    'list_tags',
    'search_audit_log',
    'search_by_date_range',
    'search_commits',
    'search_entries',
    'semantic_search',
    'team_export_entries',
    'team_get_collaboration_matrix',
    'team_get_cross_project_insights',
    'team_get_entry_by_id',
    'team_get_member',
    'team_get_recent',
    'team_get_statistics',
    'team_get_vector_index_stats',
    'team_list_author_aliases',
    'team_list_backups',
    'team_list_deleted_entries',
    'team_list_members',
    'team_list_tags',
    'team_resolve_author',
    'team_search',
    'team_search_by_date_range',
    'team_semantic_search',
    'team_visualize_relationships',
    'test_error_handling',
    'test_simple',
    'trigger_progress',
    'visualize_relationships',
]

describe('Tool Annotations Invariant', () => {
    let db: IDatabaseAdapter
    let tools: ToolRegistration[]
    let canonicalTools: ToolRegistration[]
    let prevDbKey: string | undefined
    let prevMjKey: string | undefined

    beforeAll(async () => {
        prevDbKey = process.env['DB_ENCRYPTION_KEY']
        prevMjKey = process.env['MJ_DB_ENCRYPTION_KEY']
        process.env['DB_ENCRYPTION_KEY'] = ''
        process.env['MJ_DB_ENCRYPTION_KEY'] = ''

        db = await DatabaseAdapterFactory.create(':memory:')
        await db.initialize()
        tools = getTools(db, null)
        const canonicalSet = new Set(getAllToolNames())
        canonicalTools = tools.filter((t) => canonicalSet.has(t.name))
    })

    afterAll(() => {
        db.close()
        if (prevDbKey !== undefined) process.env['DB_ENCRYPTION_KEY'] = prevDbKey
        else delete process.env['DB_ENCRYPTION_KEY']
        if (prevMjKey !== undefined) process.env['MJ_DB_ENCRYPTION_KEY'] = prevMjKey
        else delete process.env['MJ_DB_ENCRYPTION_KEY']
    })

    it('canonical tool inventory contains 117 tools', () => {
        expect(canonicalTools).toHaveLength(117)
    })

    it('every registered tool has complete 5-hint annotations, unique name, and non-empty title', () => {
        const names = tools.map((t) => t.name)
        expect(new Set(names).size).toBe(names.length)

        for (const tool of tools) {
            expect(tool.name.length).toBeGreaterThan(0)
            expect(tool.name.length).toBeLessThanOrEqual(128)
            expect(tool.annotations, `Tool "${tool.name}" is missing annotations`).toBeDefined()
            expect(
                typeof tool.annotations?.readOnlyHint,
                `Tool "${tool.name}" is missing readOnlyHint`
            ).toBe('boolean')
            expect(
                typeof tool.annotations?.destructiveHint,
                `Tool "${tool.name}" is missing destructiveHint`
            ).toBe('boolean')
            expect(
                typeof tool.annotations?.idempotentHint,
                `Tool "${tool.name}" is missing idempotentHint`
            ).toBe('boolean')
            expect(
                typeof tool.annotations?.openWorldHint,
                `Tool "${tool.name}" is missing openWorldHint`
            ).toBe('boolean')
            expect(
                typeof tool.annotations?.sensitiveHint,
                `Tool "${tool.name}" is missing sensitiveHint`
            ).toBe('boolean')
            expect(
                typeof tool.title === 'string' && tool.title.length > 0,
                `Tool "${tool.name}" is missing non-empty title`
            ).toBe(true)
        }
    })

    it('0 tools have readOnlyHint=true and destructiveHint=true contradictions', () => {
        const contradictions = tools.filter(
            (t) => t.annotations?.readOnlyHint === true && t.annotations?.destructiveHint === true
        )
        expect(contradictions.map((t) => t.name)).toEqual([])
    })

    it('every read-only registered tool has idempotentHint=true', () => {
        const nonIdempotent = tools.filter(
            (t) => t.annotations?.readOnlyHint === true && t.annotations?.idempotentHint !== true
        )
        expect(nonIdempotent.map((t) => t.name)).toEqual([])
    })

    it('canonical tools have unique Title Case titles', () => {
        const titles = canonicalTools.map((t) => t.title ?? '')
        expect(new Set(titles).size).toBe(titles.length)

        const minorWords = new Set([
            'a',
            'an',
            'the',
            'and',
            'but',
            'or',
            'for',
            'nor',
            'on',
            'at',
            'to',
            'from',
            'by',
            'in',
            'of',
            'with',
            'via',
        ])
        for (const tool of canonicalTools) {
            const words = (tool.title ?? '').split(/\s+/)
            for (let i = 0; i < words.length; i++) {
                const word = (words[i] ?? '').replace(/^[("']|[)"']$/g, '')
                if (word.length === 0) continue
                if (/^[a-z]/.test(word)) {
                    expect(
                        i > 0 && minorWords.has(word),
                        `Canonical tool "${tool.name}" title "${tool.title ?? ''}" has non-Title-Case word "${word}"`
                    ).toBe(true)
                }
            }
        }
    })

    it('openWorldHint=true, destructiveHint=true, readOnlyHint=true, idempotent writes, and sensitiveHint=true match canonical allowlists', () => {
        const openWorld = canonicalTools
            .filter((t) => t.annotations?.openWorldHint === true)
            .map((t) => t.name)
            .sort()
        const destructive = canonicalTools
            .filter((t) => t.annotations?.destructiveHint === true)
            .map((t) => t.name)
            .sort()
        const readOnly = canonicalTools
            .filter((t) => t.annotations?.readOnlyHint === true)
            .map((t) => t.name)
            .sort()
        const idempotentWrites = canonicalTools
            .filter(
                (t) => t.annotations?.readOnlyHint === false && t.annotations?.idempotentHint === true
            )
            .map((t) => t.name)
            .sort()
        const sensitive = canonicalTools
            .filter((t) => t.annotations?.sensitiveHint === true)
            .map((t) => t.name)
            .sort()

        expect(openWorld).toEqual([...OPEN_WORLD_ALLOWLIST].sort())
        expect(destructive).toEqual([...DESTRUCTIVE_ALLOWLIST].sort())
        expect(readOnly).toEqual([...READ_ONLY_ALLOWLIST].sort())
        expect(idempotentWrites).toEqual([...IDEMPOTENT_WRITE_ALLOWLIST].sort())
        expect(sensitive).toEqual([...SENSITIVE_ALLOWLIST].sort())
    })

    it('maintains 1:1 Personal <-> Team annotation parity across all mirrored pairs', () => {
        const byName = new Map(canonicalTools.map((t) => [t.name, t]))
        const explicitPersonalMap: Record<string, string> = {
            team_get_recent: 'get_recent_entries',
            team_search: 'search_entries',
            team_backup: 'backup_journal',
        }
        const mirroredTeamTools = canonicalTools.filter((t) => {
            if (!t.name.startsWith('team_')) return false
            const personalName = explicitPersonalMap[t.name] ?? t.name.replace(/^team_/, '')
            return byName.has(personalName)
        })
        expect(mirroredTeamTools).toHaveLength(29)

        for (const teamTool of mirroredTeamTools) {
            const personalName =
                explicitPersonalMap[teamTool.name] ?? teamTool.name.replace(/^team_/, '')
            const personalTool = byName.get(personalName)
            expect(personalTool).toBeDefined()
            expect(teamTool.annotations).toEqual(personalTool?.annotations)
        }
    })

    it('keeps MUTATING_NON_EXEMPT_TOOLS (-write filter) in 1:1 sync with readOnlyHint=false canonical tools', () => {
        const alwaysSet = new Set<string>(ALWAYS_ENABLED_TOOLS)
        const noWrite = parseToolFilter('-write')
        const leakedMutators = canonicalTools
            .filter(
                (t) =>
                    t.annotations?.readOnlyHint === false &&
                    !alwaysSet.has(t.name) &&
                    noWrite.enabledTools.has(t.name)
            )
            .map((t) => t.name)
        const excludedReadOnly = canonicalTools
            .filter((t) => t.annotations?.readOnlyHint === true && !noWrite.enabledTools.has(t.name))
            .map((t) => t.name)

        expect(leakedMutators).toEqual([])
        expect(excludedReadOnly).toEqual([])
    })

    it('marks Code Mode, SQL execution fallbacks, and delete fallbacks with accurate destructive/sensitive hints', () => {
        const byName = new Map(tools.map((t) => [t.name, t]))
        for (const execName of ['mj_execute_code', 'sqlite_execute_code']) {
            const t = byName.get(execName)
            expect(t?.annotations).toEqual({
                readOnlyHint: false,
                destructiveHint: true,
                idempotentHint: false,
                openWorldHint: true,
                sensitiveHint: true,
            })
        }
        for (const delName of ['mj_core_delete_entry', 'mj.core.deleteEntry', 'mj.core.delete_entry']) {
            const t = byName.get(delName)
            expect(t?.annotations?.destructiveHint).toBe(true)
            expect(t?.annotations?.readOnlyHint).toBe(false)
        }
    })

    it('preserves OAuth scope mapping independence from tool annotations', () => {
        expect(getRequiredScope('get_github_issues')).toBe('write')
        expect(getRequiredScope('mj_execute_code')).toBe('admin')
        expect(getRequiredScope('search_audit_log')).toBe('audit')
        expect(getRequiredScope('team_get_entry_by_id')).toBe('team')
    })
})
