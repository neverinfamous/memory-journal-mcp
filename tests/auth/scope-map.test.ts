/**
 * memory-journal-mcp — Scope Map Unit Tests
 *
 * Tests for the tool-to-scope reverse lookup.
 */

import { describe, it, expect } from 'vitest'
import { getRequiredScope, getToolScopeMap } from '../../src/auth/scope-map.js'
import { TOOL_GROUPS } from '../../src/filtering/tool-filter.js'
import { TOOL_GROUP_SCOPES } from '../../src/auth/scopes.js'
import type { ToolGroup } from '../../src/types/index.js'

describe('scope-map', () => {
    describe('getRequiredScope', () => {
        it('should return read for read-only core tools', () => {
            expect(getRequiredScope('get_recent_entries')).toBe('read')
        })

        it('should return write for github tools', () => {
            const githubTools = TOOL_GROUPS['github']
            if (githubTools && githubTools.length > 0) {
                const firstTool = githubTools[0]!
                expect(getRequiredScope(firstTool)).toBe('write')
            }
        })

        it('should return admin for admin tools', () => {
            const adminTools = TOOL_GROUPS['admin']
            if (adminTools && adminTools.length > 0) {
                const firstTool = adminTools[0]!
                expect(getRequiredScope(firstTool)).toBe('admin')
            }
        })

        it('should return correct scope for synthetic and prefixed tools', () => {
            expect(getRequiredScope('mj_core_create_entry')).toBe('write')
            expect(getRequiredScope('mj_core_search_entries')).toBe('read')
            expect(getRequiredScope('mj_admin_get_project')).toBe('read')
        })

        it('should throw error for unknown tools', () => {
            expect(() => getRequiredScope('nonexistent_tool_xyz')).toThrow(
                'CRITICAL SECURITY FAILURE'
            )
        })
    })

    describe('getToolScopeMap', () => {
        it('should return a ReadonlyMap', () => {
            const map = getToolScopeMap()
            expect(map).toBeInstanceOf(Map)
        })

        it('should contain entries for every tool in TOOL_GROUPS', () => {
            const map = getToolScopeMap()

            for (const [group, tools] of Object.entries(TOOL_GROUPS)) {
                const expectedScope = TOOL_GROUP_SCOPES[group as ToolGroup]
                for (const tool of tools) {
                    let expected = expectedScope
                    // import_markdown (personal journal) stays at write
                    // team_import_markdown now requires team scope (SEC-1.3)
                    if (tool === 'import_markdown') {
                        expected = 'write'
                    } else if (tool === 'team_import_markdown' || tool === 'cross_team_search') {
                        expected = 'team'
                    } else if (tool === 'search_audit_log') {
                        expected = 'audit'
                    } else if (
                        [
                            'create_entry',
                            'create_entry_minimal',
                            'link_entries',
                            'unlink_entries',
                            'export_markdown',
                            'import_external',
                            'mark_anchors_stale',
                            'check_entry_staleness',
                            'record_audit_run',
                            'record_search_feedback',
                        ].includes(tool)
                    ) {
                        expected = 'write'
                    } else if (
                        [
                            'team_add_member',
                            'team_remove_member',
                            'team_update_member_role',
                            'team_backup',
                            'team_list_backups',
                            'team_merge_tags',
                            'team_rebuild_vector_index',
                            'team_export_markdown',
                            'team_add_author_alias',
                            'team_remove_author_alias',
                            'team_list_author_aliases',
                            'team_resolve_author',
                            'team_consolidate_authors',
                        ].includes(tool)
                    ) {
                        expected = 'admin'
                    } else if (
                        [
                            'list_projects',
                            'listProjects',
                            'get_projects',
                            'getProjects',
                            'get_project',
                            'getProject'
                        ].includes(tool)
                    ) {
                        expected = 'read'
                    }
                    expect(map.get(tool)).toBe(expected)
                }
            }
        })

        it('should not be empty', () => {
            const map = getToolScopeMap()
            expect(map.size).toBeGreaterThan(0)
        })
    })
})
