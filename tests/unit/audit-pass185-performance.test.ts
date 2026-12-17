import { describe, expect, it, vi } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import * as crypto from 'node:crypto'
import type { AuditRunRecord } from '../../src/database/core/audit-runs-interfaces.js'
import { evaluateGitAuditTrust, type GitAncestrySnapshot } from '../../src/handlers/tools/audit-trust-scoring.js'
import { parseGitAllowedPathsOutput } from '../../src/handlers/resources/repo-map/git-files.js'
import { scanRepositoryTreeAsync } from '../../src/handlers/resources/repo-map/async-scanner.js'
import { findForbiddenRawAuditMatcherKey } from '../../src/handlers/tools/admin/schemas/project-schemas.js'

function makeSuppRun(id: number, auditKind: string, headSha: string): AuditRunRecord {
    return {
        id,
        workspaceId: 'memory-journal-mcp',
        projectNumber: 5,
        auditKind,
        tier: 'supplementary',
        scopePaths: ['*'],
        headSha,
        passCount: 2,
        outcome: 'converged',
        openCounts: { critical: 0, high: 0, moderate: 0, low: 0 },
        fixedCounts: { critical: 0, high: 0, moderate: 0, low: 0 },
        entryId: null,
        model: null,
        auditedAt: '2026-12-17T00:00:00.000Z',
    }
}

describe('Pass 185 performance regressions', () => {
    it('prefix-sum supplementary scoring skips nonSemantic commits for non-doc-audit and honors doc-audit', () => {
        const sha4 = '4'.repeat(40)
        const sha3 = '3'.repeat(40)
        const sha2 = '2'.repeat(40)
        const sha1 = '1'.repeat(40)
        const snapshot: GitAncestrySnapshot = {
            headSha: sha4,
            commits: [
                { sha: sha4, nonSemantic: true, isFilesTruncated: false, files: [{ file: 'README.md' }] },
                { sha: sha3, nonSemantic: false, isFilesTruncated: false, files: [{ file: 'src/cli/a.ts' }] },
                { sha: sha2, nonSemantic: true, isFilesTruncated: false, files: [{ file: 'docs/x.md' }] },
                { sha: sha1, nonSemantic: false, isFilesTruncated: false, files: [{ file: 'docs/y.md' }] },
            ],
            headTreeFiles: new Set(['src/cli/a.ts', 'README.md', 'docs/x.md', 'docs/y.md']),
            treeBySha: new Map([
                [sha3, new Set(['src/cli/a.ts', 'README.md', 'docs/x.md', 'docs/y.md'])],
                [sha1, new Set(['src/cli/a.ts', 'README.md', 'docs/x.md', 'docs/y.md'])],
            ]),
            truncated: false,
        }
        const res = evaluateGitAuditTrust({
            runs: [
                makeSuppRun(1, 'cli-audit', sha3),
                makeSuppRun(2, 'cli-audit', sha1),
                makeSuppRun(3, 'doc-audit', sha3),
                makeSuppRun(4, 'doc-audit', sha1),
            ],
            snapshot,
            configuredProfile: ['cli-audit', 'doc-audit'],
            auditMatchers: { 'cli-audit': ['src/'] },
        })
        // cli-audit @ c3: c4 is nonSemantic README.md -> skipped -> commits_since = 0
        expect(res.byAuditKind['cli-audit']?.commits_since).toBe(0)
        // doc-audit @ c3: c4 touches README.md (doc-audit does not skip nonSemantic) -> commits_since = 1
        expect(res.byAuditKind['doc-audit']?.commits_since).toBe(1)
    })

    it('parseGitAllowedPathsOutput preserves foo..bar while rejecting .. segments and populates ancestors', () => {
        const raw = [
            'src/foo..bar/file.ts',
            '../escape.ts',
            'a/../b.ts',
            'src\\win\\nested.ts',
            '',
        ].join('\0')
        const parsed = parseGitAllowedPathsOutput(raw, false)
        expect(parsed.files.has('src/foo..bar/file.ts')).toBe(true)
        expect(parsed.files.has('src/win/nested.ts')).toBe(true)
        expect(parsed.files.has('../escape.ts')).toBe(false)
        expect(parsed.files.has('a/../b.ts')).toBe(false)
        expect(parsed.dirs.has('src')).toBe(true)
        expect(parsed.dirs.has('src/foo..bar')).toBe(true)
        expect(parsed.dirs.has('src/win')).toBe(true)
    })

    it('scanRepositoryTreeAsync bounds walk-wide concurrent readdir calls to <= 6', async () => {
        const tmpRoot = path.join(os.tmpdir(), `mj-scan-cap-${crypto.randomUUID()}`)
        try {
            for (let i = 0; i < 10; i++) {
                const d = path.join(tmpRoot, `dir-${i}`)
                fs.mkdirSync(path.join(d, 'sub-a'), { recursive: true })
                fs.mkdirSync(path.join(d, 'sub-b'), { recursive: true })
                fs.writeFileSync(path.join(d, 'sub-a', 'f.ts'), 'export {}\n')
                fs.writeFileSync(path.join(d, 'sub-b', 'g.ts'), 'export {}\n')
            }
            const realReaddir = fs.promises.readdir.bind(fs.promises)
            let active = 0
            let maxActive = 0
            const spy = vi.spyOn(fs.promises, 'readdir').mockImplementation((async (
                target: fs.PathLike,
                opts?: unknown
            ) => {
                active += 1
                if (active > maxActive) maxActive = active
                try {
                    return await realReaddir(target, opts as Parameters<typeof fs.promises.readdir>[1])
                } finally {
                    active -= 1
                }
            }) as typeof fs.promises.readdir)
            try {
                const res = await scanRepositoryTreeAsync(tmpRoot, '', 3)
                expect(res.totalFiles).toBe(20)
                expect(maxActive).toBeLessThanOrEqual(6)
                expect(maxActive).toBeGreaterThanOrEqual(1)
            } finally {
                spy.mockRestore()
            }
        } finally {
            fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
        }
    })

    it('findForbiddenRawAuditMatcherKey detects __proto__, constructor, and prototype', () => {
        const protoPayload = JSON.parse('{"audit_matchers":{"__proto__":["src/"]}}')
        expect(findForbiddenRawAuditMatcherKey(protoPayload)).toBe('__proto__')
        expect(findForbiddenRawAuditMatcherKey({ audit_matchers: { constructor: ['src/'] } })).toBe('constructor')
        expect(findForbiddenRawAuditMatcherKey({ audit_matchers: { prototype: ['src/'] } })).toBe('prototype')
        expect(findForbiddenRawAuditMatcherKey({ audit_matchers: { 'doc-audit': ['docs/'] } })).toBeUndefined()
    })
})
