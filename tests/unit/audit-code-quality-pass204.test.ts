import { describe, it, expect, vi } from 'vitest'
import * as os from 'node:os'
import * as path from 'node:path'
import { parseSqlStatement } from '../../src/codemode/sql-positional-binder.js'
import { assignColumn } from '../../src/codemode/sql-record-bind-helpers.js'
import { assertSafeDirectoryPathAsync } from '../../src/utils/path-safety-async.js'
import {
    isModelCachedOnDisk,
    loadPipelineWithRetry,
    type TransformersPipelineModule,
} from '../../src/vector/vector-search-manager/model-cache.js'
import { clampPositiveLimit } from '../../src/github/github-integration/cache-helpers.js'
import { parseCommitReferences } from '../../src/github/commit-references/parser.js'
import { parseRepoSlug } from '../../src/handlers/tools/github/repo-scope-helpers.js'
import { normalizeBatchDispatchItems } from '../../src/handlers/tools/codemode/dispatch-batch-scope.js'
import { estimatePayloadTokens } from '../../src/observability/token-estimator.js'
import { applyArgInterceptions } from '../../src/codemode/param-normalizer.js'

describe('Pass 204 code-quality audit regressions', () => {
    it('rejects blank target_workspace_id in batch_update_entries instead of deleting it (H2)', () => {
        const res = normalizeBatchDispatchItems(
            'updates',
            {
                updates: [{ entry_id: 1, title: 'x', target_workspace_id: '   ' }],
            },
            undefined,
            {
                resolvedSessionProject: undefined,
                resolvedSessionWorkspace: undefined,
                isNetworkTransport: false,
                coerceProjectNumberField: () => undefined,
                resolveProjectFromWorkspace: () => undefined,
            } as unknown as Parameters<typeof normalizeBatchDispatchItems>[3]
        )
        expect(res).toBeDefined()
        if (res && 'errorResult' in res) {
            expect(res.errorResult['success']).toBe(false)
            expect(res.errorResult['code']).toBe('VALIDATION_ERROR')
            expect(String(res.errorResult['error'])).toContain('target_workspace_id')
        } else {
            expect.unreachable('Expected validation error for blank target_workspace_id')
        }
    })

    it('rejects quoted FROM literal combined with COUNT(*) in parseSqlStatement (M3)', () => {
        const parsed = parseSqlStatement(
            "SELECT 'from', COUNT(*) FROM memory_journal WHERE id = 1",
            []
        )
        expect(parsed.action).toBe('unmapped')
    })

    it('validates is_personal strictly in assignColumn (M4)', () => {
        const payload: Record<string, unknown> = {}
        expect(assignColumn(payload, 'is_personal', 'yes')).toBe(false)
        expect(assignColumn(payload, 'is_personal', 2)).toBe(false)
        expect(assignColumn(payload, 'is_personal', 'TRUE')).toBe(true)
        expect(payload['is_personal']).toBe(true)
        expect(assignColumn(payload, 'is_personal', '0')).toBe(true)
        expect(payload['is_personal']).toBe(false)
    })

    it('skips blank roots in assertSafeDirectoryPathAsync (M5)', async () => {
        await expect(assertSafeDirectoryPathAsync(os.tmpdir(), [''])).rejects.toThrow()
    })

    it('rejects traversal model names and restores allowRemoteModels on failure (M8)', async () => {
        const cacheDir = path.join(os.tmpdir(), 'mj-model-cache-test')
        expect(isModelCachedOnDisk(cacheDir, '../../etc/passwd')).toBe(false)
        expect(isModelCachedOnDisk(cacheDir, 'org/../other')).toBe(false)

        const mockTransformers: TransformersPipelineModule = {
            env: { allowRemoteModels: false },
            pipeline: vi.fn().mockRejectedValue(new Error('EPERM: locked')),
        }
        await expect(
            loadPipelineWithRetry(mockTransformers, 'Xenova/all-MiniLM-L6-v2', cacheDir, true, 1, 2)
        ).rejects.toThrow('EPERM')
        expect(mockTransformers.env['allowRemoteModels']).toBe(false)
    })

    it('clamps non-finite GitHub limits and rejects invalid commit ref numbers (D8)', () => {
        expect(clampPositiveLimit(NaN, 20, 100)).toBe(20)
        expect(clampPositiveLimit(-5, 20, 100)).toBe(1)
        expect(clampPositiveLimit(500, 20, 100)).toBe(100)

        const refs = parseCommitReferences('fixes #0 #9999999999999999999999 Owner/Repo#7 owner/repo#7')
        expect(refs.map((r) => r.number)).toEqual([7])
    })

    it('parses GitHub URLs via native URL and rejects userinfo on http(s) (D3)', () => {
        expect(parseRepoSlug('https://github.com/octocat/hello-world.git')).toMatchObject({
            owner: 'octocat',
            repo: 'hello-world',
        })
        expect(parseRepoSlug('https://user:pass@github.com/octocat/hello-world')).toMatchObject({
            invalidPath: true,
        })
    })

    it('preserves conflicting owner vs repo slug in applyArgInterceptions (M2)', () => {
        const res = applyArgInterceptions('get_github_issues', [
            { owner: 'org-a', repo: 'org-b/my-repo' },
        ])
        expect('args' in res).toBe(true)
        if ('args' in res) {
            expect((res.args[0] as Record<string, unknown>)['repo']).toBe('org-b/my-repo')
        }
    })

    it('ignores non-finite or negative cached _meta.tokenEstimate (L3)', () => {
        const payload = { _meta: { tokenEstimate: NaN }, text: 'hello world' }
        const est = estimatePayloadTokens(payload)
        expect(Number.isFinite(est)).toBe(true)
        expect(est).toBeGreaterThan(0)
    })
})
