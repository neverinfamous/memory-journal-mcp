/**
 * Regression tests for Performance Audit Pass 204.
 */

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import * as crypto from 'node:crypto'
import { afterEach, describe, expect, it } from 'vitest'
import { extractBatchArgsScope } from '../../src/audit/audit-batch-scope.js'
import { isPromptDispatchToolName } from '../../src/audit/audit-prompt-codemode-scope.js'
import { applyStalenessRepoInterception } from '../../src/codemode/normalizers/staleness-repo-interceptions.js'
import { wrapResult } from '../../src/codemode/worker-result-proxy.js'
import { DatabaseAdapter } from '../../src/database/sqlite-adapter/index.js'
import { buildConsolidationPlan } from '../../src/database/sqlite-adapter/consolidation-plan.js'
import { findActiveCriticalCandidateForFile } from '../../src/handlers/tools/audit-trust-critical-helpers.js'
import type { AncestrySnapshot } from '../../src/handlers/tools/audit-trust-git.js'
import type { AuditRunRecord } from '../../src/database/core/audit-runs-interfaces.js'
import { MetricsAccumulator } from '../../src/observability/metrics.js'
import { maskBacktickSpans } from '../../src/handlers/resources/core/briefing/preview-markdown-helpers.js'
import { hasUnsafeAdsColon } from '../../src/utils/path-safety.js'

const tempDirs: string[] = []

afterEach(() => {
    while (tempDirs.length > 0) {
        const dir = tempDirs.pop()
        if (dir !== undefined) {
            try {
                fs.rmSync(dir, { recursive: true, force: true })
            } catch {
                // Best-effort cleanup on Windows.
            }
        }
    }
})

describe('audit-pass204-performance regressions', () => {
    it('MetricsAccumulator.record() keeps cache-hit fast path, skips forbidden keys, and buckets >256-char keys', () => {
        const acc = new MetricsAccumulator()
        acc.record({ toolName: 'search_entries', durationMs: 5, inputTokens: 10, outputTokens: 20, isError: false })
        acc.record({ toolName: 'search_entries', durationMs: 15, inputTokens: 10, outputTokens: 20, isError: true })
        acc.record({ toolName: '__proto__', durationMs: 1, inputTokens: 0, outputTokens: 0, isError: false })
        acc.record({ toolName: 'x'.repeat(300), durationMs: 2, inputTokens: 1, outputTokens: 1, isError: false })
        acc.recordUser('alice')
        acc.recordUser('alice')
        acc.recordUser('__proto__')
        acc.recordUser('u'.repeat(300))

        const summary = acc.getSummary()
        expect(summary.toolBreakdown['search_entries']?.callCount).toBe(2)
        expect(summary.toolBreakdown['search_entries']?.errorCount).toBe(1)
        expect(summary.toolBreakdown['other']?.callCount).toBe(1)
        expect(Object.hasOwn(summary.toolBreakdown, '__proto__')).toBe(false)

        const users = acc.getUserBreakdown()
        expect(users['alice']).toBe(2)
        expect(users['other']).toBe(1)
        expect(Object.hasOwn(users, '__proto__')).toBe(false)
    })

    it('isPromptDispatchToolName short-circuits canonical non-prompt tools while matching prompts', () => {
        expect(isPromptDispatchToolName('search_entries')).toBe(false)
        expect(isPromptDispatchToolName('batch_create_entries')).toBe(false)
        expect(isPromptDispatchToolName('get_prompt')).toBe(true)
        expect(isPromptDispatchToolName('load-briefing')).toBe(true)
        expect(isPromptDispatchToolName('create_entry')).toBe(false)
    })

    it('extractBatchArgsScope fuses workspace + project extraction accurately', () => {
        const uniform = extractBatchArgsScope({
            entries: [
                { workspace_id: 'ws-a', project_number: 5, content: 'one' },
                { workspaceId: 'ws-a', projectNumber: 5, content: 'two' },
            ],
        })
        expect(uniform.workspaceId).toBe('ws-a')
        expect(uniform.projectNumber).toBe(5)
        expect(uniform.hasMixedWs).toBe(false)
        expect(uniform.hasMixedProj).toBe(false)

        const mixedProj = extractBatchArgsScope({
            entries: [
                { workspace_id: 'ws-a', project_number: 5, content: 'one' },
                { workspace_id: 'ws-a', project_number: 6, content: 'two' },
            ],
        })
        expect(mixedProj.workspaceId).toBe('ws-a')
        expect(mixedProj.projectNumber).toBeUndefined()
        expect(mixedProj.hasMixedProj).toBe(true)

        const orphanTarget = extractBatchArgsScope({
            entries: [{ target_workspace_id: 'ws-b', content: 'x' }],
        })
        expect(orphanTarget.anyInvalidWs).toBe(true)

        const invalidNonScalarProject = extractBatchArgsScope({
            entries: [{ project: null, content: 'x' }],
        })
        expect(invalidNonScalarProject.anyInvalidWs).toBe(true)
        expect(invalidNonScalarProject.explicitZeroProject).toBe(true)
    })

    it('findActiveCriticalCandidateForFile uses precomputed clear candidates and honors wildcard clears', () => {
        const makeRun = (
            id: number,
            headSha: string,
            scopePaths: string[],
            critical: number
        ): AuditRunRecord => ({
            id,
            workspaceId: 'ws-a',
            projectNumber: 5,
            auditKind: 'security',
            tier: 'core',
            scopePaths,
            headSha,
            passCount: 1,
            outcome: critical > 0 ? 'findings_open' : 'passed',
            openCounts: { critical, high: 0, moderate: 0, low: 0 },
            fixedCounts: null,
            entryId: null,
            model: null,
            auditedAt: '2026-12-24T00:00:00.000Z',
        })
        const snapshot: AncestrySnapshot = {
            headSha: 'b'.repeat(40),
            commits: [
                { sha: 'b'.repeat(40), files: [], isFilesTruncated: false, nonSemantic: false },
                { sha: 'a'.repeat(40), files: [], isFilesTruncated: false, nonSemantic: false },
            ],
            treeBySha: new Map(),
        }

        const cleared = [makeRun(2, 'b'.repeat(40), ['*'], 0), makeRun(1, 'a'.repeat(40), ['src/a.ts'], 1)]
        expect(findActiveCriticalCandidateForFile(cleared, 'src/a.ts', snapshot, new Set())).toBeUndefined()

        const stillOpen = [makeRun(1, 'a'.repeat(40), ['src/a.ts'], 1)]
        expect(findActiveCriticalCandidateForFile(stillOpen, 'src/a.ts', snapshot, new Set())?.run.id).toBe(1)
    })

    it('applyStalenessRepoInterception avoids cloning canonical payloads', () => {
        const canonical = { workspace_id: 'memory-journal-mcp' }
        const args: unknown[] = [canonical]
        const err = applyStalenessRepoInterception('get_audit_trust', args, false)
        expect(err).toBeUndefined()
        expect(args[0]).toBe(canonical)
    })

    it('wrapResult memoizes forwarded array methods on object result proxies', () => {
        const wrapped = wrapResult({ entries: [{ id: 1 }, { id: 2 }] }) as Record<string, unknown>
        const m1 = wrapped['map']
        const m2 = wrapped['map']
        const s1 = wrapped['sort']
        const s2 = wrapped['sort']
        expect(typeof m1).toBe('function')
        expect(m1).toBe(m2)
        expect(s1).toBe(s2)
    })

    it('buildConsolidationPlan orders deterministically and counts tags via COUNT(et.entry_id)', async () => {
        const dir = path.join(os.tmpdir(), `mj-p204-${crypto.randomUUID()}`)
        fs.mkdirSync(dir, { recursive: true })
        tempDirs.push(dir)
        const adapter = new DatabaseAdapter(path.join(dir, 'test.db'))
        try {
            await adapter.initialize()
            adapter.createEntry({
                workspaceId: 'ws-a',
                projectNumber: 5,
                content: 'Alpha note',
                entryType: 'technical_note',
                tags: ['audit-check', 'audit-checks'],
            })
            adapter.createEntry({
                workspaceId: 'ws-a',
                projectNumber: 5,
                content: 'Beta note',
                entryType: 'technical_note',
                tags: ['audit-check'],
            })
            const db = adapter.connection.getNativeDb()
            const plan = buildConsolidationPlan(db, { workspaceId: 'ws-a' })
            expect(plan.activeEntryCount).toBe(2)
            expect(plan.synonymTagGroups.groups.length).toBe(1)
            const firstTag = plan.synonymTagGroups.groups[0]?.tags.find((t) => t.name === 'audit-check')
            expect(firstTag?.usageCount).toBe(2)
        } finally {
            adapter.close()
        }
    })

    it('maskBacktickSpans and hasUnsafeAdsColon handle edge cases cleanly', () => {
        expect(maskBacktickSpans('`a `` b `c` d')).toContain('\0\0\0')
        expect(hasUnsafeAdsColon('src/utils/path.ts')).toBe(false)
        expect(hasUnsafeAdsColon('C:\\repo\\file.ts')).toBe(false)
        expect(hasUnsafeAdsColon('C:\\repo\\file.ts:stream')).toBe(true)
        expect(hasUnsafeAdsColon('C:relative')).toBe(true)
    })
})
