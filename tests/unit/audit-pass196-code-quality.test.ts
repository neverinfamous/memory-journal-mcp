import { describe, expect, it } from 'vitest'
import {
    extractProjectRegistryNamedWorkspace,
    findMemoryUriInArgs,
} from '../../src/audit/audit-line-parser.js'
import { extractAuditScopeFromUriDetails } from '../../src/audit/audit-query-helpers.js'
import { convertKeysToSnakeCase } from '../../src/codemode/api/key-normalizer.js'
import { getAuditTrustTools } from '../../src/handlers/tools/audit-trust.js'
import { CreateEntrySchema } from '../../src/handlers/tools/core/schemas.js'
import type { IDatabaseAdapter } from '../../src/database/core/interfaces.js'
import type { ToolContext } from '../../src/handlers/tools/types.js'
import { requestContextStorage } from '../../src/utils/request-context.js'

describe('audit pass 196 code-quality regressions', () => {
    describe('M1: canonicalizeMemorySchemeUri preserves control chars for fail-closed audit scope', () => {
        it('preserves embedded newlines and tabs so extractAuditScopeFromUriDetails fails closed', () => {
            const newlineUri = findMemoryUriInArgs({ uri: 'memory://briefing/alpha\nbeta' })
            expect(newlineUri).toBe('memory://briefing/alpha\nbeta')
            const newlineDetails = extractAuditScopeFromUriDetails(newlineUri ?? '')
            expect(newlineDetails.scope.workspaceId).toBeUndefined()
            expect(newlineDetails.explicitInvalidWorkspace).toBe(true)

            const tabUri = findMemoryUriInArgs({ uri: 'memory://team/alpha\tbeta' })
            expect(tabUri).toBe('memory://team/alpha\tbeta')
            const tabDetails = extractAuditScopeFromUriDetails(tabUri ?? '')
            expect(tabDetails.scope.workspaceId).toBeUndefined()
            expect(tabDetails.explicitInvalidWorkspace).toBe(true)

            const wrappedUri = findMemoryUriInArgs({ uri: '\nmemory://briefing/alpha\n' })
            expect(wrappedUri).toBe('memory://\nmemory://briefing/alpha\n')
            const wrappedDetails = extractAuditScopeFromUriDetails(wrappedUri ?? '')
            expect(wrappedDetails.scope.workspaceId).toBeUndefined()
            expect(wrappedDetails.explicitInvalidWorkspace).toBe(true)

            const crRootUri = findMemoryUriInArgs({ uri: 'briefing/alpha\rbeta' })
            expect(crRootUri).toBe('memory://briefing/alpha\rbeta')
            const crRootDetails = extractAuditScopeFromUriDetails(crRootUri ?? '')
            expect(crRootDetails.scope.workspaceId).toBeUndefined()
            expect(crRootDetails.explicitInvalidWorkspace).toBe(true)
        })

        it('still canonicalizes clean URIs normally', () => {
            const cleanUri = findMemoryUriInArgs({ uri: '  MEMORY://briefing/my-repo  ' })
            expect(cleanUri).toBe('memory://briefing/my-repo')
            const cleanDetails = extractAuditScopeFromUriDetails(cleanUri ?? '')
            expect(cleanDetails.scope.workspaceId).toBe('my-repo')
            expect(cleanDetails.explicitInvalidWorkspace).toBeUndefined()
        })
    })

    describe('M2: FAST_BLOCKED_KEYS routes all-snake_case scope_path through postProcessNormalizedKeys', () => {
        it('heals scope_path to scope_paths on all-snake_case record_audit_run payloads', () => {
            const normalized = convertKeysToSnakeCase(
                {
                    workspace_id: 'memory-journal-mcp',
                    project_number: 5,
                    audit_kind: 'code-quality',
                    scope_path: 'src/a.ts',
                    head_sha: '1234567',
                    pass_count: 1,
                    outcome: 'passed',
                },
                'record_audit_run'
            )

            expect(normalized['scope_paths']).toEqual(['src/a.ts'])
            expect(Object.hasOwn(normalized, 'scope_path')).toBe(false)
        })
    })

    describe('P2-C-M1: isCleanCanonicalSnakeRecord trims entry_type before alias lookup', () => {
        it('does not short-circuit padded entry_type aliases', () => {
            const normalized = convertKeysToSnakeCase({
                content: 'x',
                entry_type: ' architecture ',
            })

            expect(normalized['entry_type']).toBe('project_decision')
            expect(normalized['significance_type']).toBe('architecture')
        })
    })

    describe('P2-D-M9: session-summary H2 validation requires exact start-of-line H2s outside fences', () => {
        it('rejects h3/lowercase, inline, and fenced-code-block headings when agentHealing is disabled', () => {
            requestContextStorage.run({ agentHealing: false }, () => {
                const h3Lower = CreateEntrySchema.safeParse({
                    entry_type: 'retrospective',
                    tags: ['session-summary'],
                    content:
                        '### accomplished\n### unfinished / blocked\n### context for next session\n### commits',
                })
                expect(h3Lower.success).toBe(false)

                const inlineHeading = CreateEntrySchema.safeParse({
                    entry_type: 'retrospective',
                    tags: ['session-summary'],
                    content:
                        'Note ## Accomplished\n## Unfinished / Blocked\n## Context for Next Session\n## Commits',
                })
                expect(inlineHeading.success).toBe(false)

                const fenced = CreateEntrySchema.safeParse({
                    entry_type: 'retrospective',
                    tags: ['session-summary'],
                    content:
                        '```md\n## Accomplished\n## Unfinished / Blocked\n## Context for Next Session\n## Commits\n```',
                })
                expect(fenced.success).toBe(false)
            })
        })

        it('accepts exact H2 headings with optional trailing whitespace', () => {
            const valid = CreateEntrySchema.safeParse({
                entry_type: 'retrospective',
                tags: ['session-summary'],
                content:
                    '## Accomplished \nDone.\n## Unfinished / Blocked\nNone.\n## Context for Next Session\nNext.\n## Commits\nNone.',
            })
            expect(valid.success).toBe(true)
        })
    })

    describe('P3-A-M1: extractProjectRegistryNamedWorkspace rejects conflicting new_name/newName', () => {
        it('returns invalid when new_name and newName disagree or contain forbidden keys', () => {
            expect(
                extractProjectRegistryNamedWorkspace({
                    name: 'repo-a',
                    new_name: 'repo-a',
                    newName: 'repo-b',
                })
            ).toEqual({ kind: 'invalid' })

            expect(
                extractProjectRegistryNamedWorkspace({
                    name: 'repo-a',
                    new_name: 'repo-a',
                    newName: '__proto__',
                })
            ).toEqual({ kind: 'invalid' })

            expect(
                extractProjectRegistryNamedWorkspace({
                    name: 'repo-a',
                    new_name: 'repo-a',
                    newName: 'REPO-A',
                })
            ).toEqual({ kind: 'valid', workspaceId: 'repo-a' })
        })
    })

    describe('P3-C-M1: coerceNumericValue trims entry_type before alias lookup', () => {
        it('maps padded entry_type aliases through ENTRY_TYPE_ALIASES', () => {
            const bugNormalized = convertKeysToSnakeCase({
                entry_type: ' bug ',
                content: 'x',
            })
            expect(bugNormalized['entry_type']).toBe('bug_fix')

            const decisionNormalized = convertKeysToSnakeCase({
                entry_type: ' decision ',
                content: 'x',
            })
            expect(decisionNormalized['entry_type']).toBe('project_decision')
            expect(decisionNormalized['significance_type']).toBe('decision')
        })
    })

    describe('P4-C-M1: flattenFilterObject preserves conflicting project/projectNumber aliases', () => {
        it('does not overwrite or drop conflicting projectNumber when project alias is present in nested filter', () => {
            const conflicting = convertKeysToSnakeCase({
                filter: {
                    filter: { project: 1, projectNumber: 2 },
                },
            })
            expect(conflicting['project']).toBe(1)
            expect(conflicting['project_number']).toBe(2)

            const nonConflicting = convertKeysToSnakeCase({
                filter: {
                    filter: { project: 3 },
                },
            })
            expect(nonConflicting['project_number']).toBe(3)
            expect(Object.hasOwn(nonConflicting, 'project')).toBe(false)

            const outerConflict = convertKeysToSnakeCase({
                project_number: 5,
                filter: { filter: { project_id: 99 } },
            })
            expect(outerConflict['project_number']).toBe(5)
            expect(outerConflict['project_id']).toBe(99)

            const siblingConflict = convertKeysToSnakeCase({
                filter: { filter: { project: 5, project_id: 99 } },
            })
            expect(siblingConflict['project_number']).toBe(5)
            expect(siblingConflict['project_id']).toBe(99)
        })
    })

    describe('P6-C-M1: preserve conflicting camel/snake and outer/nested keys in nested filter/entry helpers', () => {
        it('preserves conflicting sibling camel/snake keys in double-nested filter', () => {
            const wsConflict = convertKeysToSnakeCase(
                { filter: { filter: { workspace_id: 'ws-a', workspaceId: 'ws-b' } } },
                'searchEntries'
            )
            expect(wsConflict['workspace_id']).toBe('ws-a')
            expect(wsConflict['workspaceId']).toBe('ws-b')

            const projConflict = convertKeysToSnakeCase(
                { filter: { filter: { project_number: 5, projectNumber: 9 } } },
                'createEntry'
            )
            expect(projConflict['project_number']).toBe(5)
            expect(projConflict['projectNumber']).toBe(9)
        })

        it('preserves conflicting outer vs nested and intra-nested keys in entry/filter unwraps while deduplicating equal values', () => {
            const outerVsNested = convertKeysToSnakeCase(
                { workspace_id: 'ws-a', entry: { workspace_id: 'ws-b', content: 'hi' } },
                'createEntry'
            )
            expect(outerVsNested['workspace_id']).toBe('ws-a')
            expect(outerVsNested['entry_workspace_id']).toBe('ws-b')

            const outerCamelVsNestedSnake = convertKeysToSnakeCase(
                { workspaceId: 'repo-b', entry: { workspace_id: 'repo-a', content: 'hi' } },
                'createEntry'
            )
            expect(outerCamelVsNestedSnake['workspace_id']).toBe('repo-b')
            expect(outerCamelVsNestedSnake['entry_workspace_id']).toBe('repo-a')

            const intraEntry = convertKeysToSnakeCase(
                { entry: { project_number: 5, projectNumber: 9, content: 'hi' } },
                'createEntry'
            )
            expect(intraEntry['project_number']).toBe(5)
            expect(intraEntry['projectNumber']).toBe(9)

            const intraFilter = convertKeysToSnakeCase(
                { filter: { workspace_id: 'ws-a', workspaceId: 'ws-b' } },
                'searchEntries'
            )
            expect(intraFilter['workspace_id']).toBe('ws-a')
            expect(intraFilter['workspaceId']).toBe('ws-b')

            const equalDedup = convertKeysToSnakeCase(
                { workspace_id: 'ws-a', entry: { workspace_id: 'ws-a', content: 'hi' } },
                'createEntry'
            )
            expect(equalDedup['workspace_id']).toBe('ws-a')
            expect(Object.hasOwn(equalDedup, 'entry_workspace_id')).toBe(false)
        })
    })

    describe('P4-D-M9: get_audit_trust and list_audit_runs fail closed when adapter methods are absent', () => {
        it('returns structured error instead of empty success:true payload', async () => {
            const stubDb = {} as IDatabaseAdapter
            const ctx: ToolContext = {
                db: stubDb,
                config: { projectRegistry: { 'my-repo': { path: process.cwd(), project_number: 1 } } },
            }
            const tools = getAuditTrustTools(ctx)
            const getTrust = tools.find((t) => t.name === 'get_audit_trust')
            const listRuns = tools.find((t) => t.name === 'list_audit_runs')
            expect(getTrust).toBeDefined()
            expect(listRuns).toBeDefined()
            const trustRes = await getTrust?.handler({ workspace_id: 'my-repo', project_number: 1 })
            expect(trustRes).toMatchObject({ success: false, code: 'QUERY_FAILED' })
            const listRes = await listRuns?.handler({ workspace_id: 'my-repo', project_number: 1 })
            expect(listRes).toMatchObject({ success: false, code: 'QUERY_FAILED' })
        })
    })
})
