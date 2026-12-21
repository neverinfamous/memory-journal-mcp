import { describe, expect, it } from 'vitest'
import { findMemoryUriInArgs } from '../../src/audit/audit-line-parser.js'
import { extractAuditScopeFromUriDetails } from '../../src/audit/audit-query-helpers.js'
import { convertKeysToSnakeCase } from '../../src/codemode/api/key-normalizer.js'
import { CreateEntrySchema } from '../../src/handlers/tools/core/schemas.js'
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
})
