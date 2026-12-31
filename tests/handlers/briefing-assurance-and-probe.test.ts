import { execFileSync, spawnSync } from 'node:child_process'
import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { resolveStagedAuditTrustInProcess } from '../../src/cli/commands/audit-trust.js'
import { DatabaseAdapter } from '../../src/database/sqlite-adapter/database-adapter.js'
import {
    clearBriefingAssuranceCache,
    formatBriefingAssuranceLine,
    loadBriefingAuditAssuranceAsync,
} from '../../src/handlers/resources/core/briefing/audit-section.js'
import { formatUserMessage } from '../../src/handlers/resources/core/briefing/user-message.js'
import * as auditGitMod from '../../src/handlers/tools/audit-trust-git.js'

function gitExec(cwd: string, args: string[]): string {
    return execFileSync('git', args, {
        cwd,
        encoding: 'utf-8',
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
    }).trim()
}

describe('Phase 3 — Briefing Assurance section & standalone CLI audit-trust probe', () => {
    let tempDir: string
    let repoDir: string
    let dbPath: string
    let configPath: string
    let db: DatabaseAdapter

    beforeEach(async () => {
        clearBriefingAssuranceCache()
        tempDir = path.join(os.tmpdir(), `mj-phase3-${crypto.randomUUID()}`)
        repoDir = path.join(tempDir, 'sample-repo')
        fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true })

        gitExec(repoDir, ['init'])
        gitExec(repoDir, ['config', 'user.name', 'Test'])
        gitExec(repoDir, ['config', 'user.email', 'test@example.com'])
        fs.writeFileSync(
            path.join(repoDir, 'src', 'core.ts'),
            'export const a = 1\nexport const b = 2\nexport const c = 3\n'
        )
        gitExec(repoDir, ['add', '.'])
        gitExec(repoDir, ['commit', '-m', 'feat: initial'])

        dbPath = path.join(tempDir, 'journal.db')
        db = new DatabaseAdapter(dbPath)
        await db.initialize()

        configPath = path.join(tempDir, 'memory-journal.config.json')
        fs.writeFileSync(
            configPath,
            JSON.stringify({
                dbPath,
                projectRegistry: {
                    'sample-repo': {
                        path: repoDir,
                        project_number: 5,
                        audit_profile: ['doc-audit'],
                    },
                },
            }),
            'utf-8'
        )
    })

    afterEach(() => {
        vi.restoreAllMocks()
        clearBriefingAssuranceCache()
        db.close()
        fs.rmSync(tempDir, { recursive: true, force: true })
    })

    it('uses O(1) SQLite 0-run fast-path in briefing with zero Git subprocesses', async () => {
        const spy = vi.spyOn(auditGitMod, 'buildGitAncestrySnapshotAsync')
        const assurance = await loadBriefingAuditAssuranceAsync({
            db,
            workspaceId: 'sample-repo',
            repoRoot: repoDir,
        })
        expect(spy).not.toHaveBeenCalled()
        expect(assurance).toEqual({
            trustScore: 0.25,
            coreActive: 0,
            suppActive: 0,
            suppTotal: 1,
            driftedFilesCount: 0,
            criticalBlocker: false,
            mode: 'baseline',
        })
        expect(formatBriefingAssuranceLine(assurance)).toBe('0.25 (baseline · 0/4 Big4 · 0/1 Supp)')

        const rendered = formatUserMessage({
            repoName: 'neverinfamous/sample-repo',
            branchName: 'main',
            ciStatus: 'passing',
            totalEntries: 1,
            latestPreviews: ['#1: note'],
            github: null,
            auditAssurance: assurance,
        })
        expect(rendered).toContain('| **Assurance** | 0.25 (baseline · 0/4 Big4 · 0/1 Supp) |')
    })

    it('caches raw BriefingAuditAssurance in 60s LRU and falls back to DB-only on networkTransport without local repo', async () => {
        const headSha = gitExec(repoDir, ['rev-parse', 'HEAD'])
        for (const kind of ['code-quality', 'comments', 'performance', 'security', 'doc-audit']) {
            db.recordAuditRun({
                workspaceId: 'sample-repo',
                projectNumber: 5,
                auditKind: kind,
                tier: kind === 'doc-audit' ? 'supplementary' : 'core',
                scopePaths: ['*'],
                headSha,
                passCount: 2,
                outcome: 'converged',
            })
        }

        const spy = vi.spyOn(auditGitMod, 'buildGitAncestrySnapshotAsync')
        const first = await loadBriefingAuditAssuranceAsync({
            db,
            workspaceId: 'sample-repo',
            repoRoot: repoDir,
            headHashHint: headSha.slice(0, 8),
        })
        const second = await loadBriefingAuditAssuranceAsync({
            db,
            workspaceId: 'sample-repo',
            repoRoot: repoDir,
            headHashHint: headSha.slice(0, 8),
        })
        expect(spy).toHaveBeenCalledTimes(1)
        expect(second).toEqual(first)
        expect(formatBriefingAssuranceLine(first)).toBe('1.00 (4/4 Big4 · 1/1 Supp)')

        const netOnly = await loadBriefingAuditAssuranceAsync({
            db,
            workspaceId: 'sample-repo',
            repoRoot: null,
            networkTransport: true,
        })
        expect(netOnly?.mode).toBe('db_only')
        expect(netOnly?.trustScore).toBe(0.25)
    })

    it('skips ASSURANCE_CACHE when readFastGitHeadTokenAsync returns empty on a valid safeGitRoot even with headHashHint', async () => {
        const headSha = gitExec(repoDir, ['rev-parse', 'HEAD'])
        db.recordAuditRun({
            workspaceId: 'sample-repo',
            projectNumber: 5,
            auditKind: 'code-quality',
            tier: 'core',
            scopePaths: ['*'],
            headSha,
            passCount: 2,
            outcome: 'converged',
        })

        const headSpy = vi.spyOn(auditGitMod, 'readFastGitHeadTokenAsync').mockResolvedValue('')
        const snapSpy = vi.spyOn(auditGitMod, 'buildGitAncestrySnapshotAsync')
        try {
            await loadBriefingAuditAssuranceAsync({
                db,
                workspaceId: 'sample-repo',
                repoRoot: repoDir,
                headHashHint: headSha.slice(0, 8),
            })
            await loadBriefingAuditAssuranceAsync({
                db,
                workspaceId: 'sample-repo',
                repoRoot: repoDir,
                headHashHint: headSha.slice(0, 8),
            })
            expect(headSpy).toHaveBeenCalledTimes(2)
            expect(snapSpy).toHaveBeenCalledTimes(2)
        } finally {
            headSpy.mockRestore()
            snapSpy.mockRestore()
        }
    })

    it('evaluates staged audit trust in-process and over --stdin-json CLI subprocess without creating stray DBs', async () => {
        // Missing DB -> returns 0.25 fallback and NEVER creates a stray .db file
        const missingDbDir = path.join(tempDir, 'no-db-here')
        fs.mkdirSync(missingDbDir, { recursive: true })
        const missingCfg = path.join(missingDbDir, 'cfg.json')
        fs.writeFileSync(
            missingCfg,
            JSON.stringify({
                dbPath: path.join(missingDbDir, 'nonexistent.db'),
                projectRegistry: { 'sample-repo': { path: repoDir, project_number: 5 } },
            })
        )
        const noDbRes = await resolveStagedAuditTrustInProcess({
            cwd: repoDir,
            configPath: missingCfg,
            stagedPaths: ['src/core.ts'],
            modifiedPaths: ['src/core.ts'],
        })
        expect(noDbRes).toEqual({
            trustScore: 0.25,
            baselineScore: 0.25,
            criticalBlocker: false,
            mode: 'fallback',
        })
        expect(fs.existsSync(path.join(missingDbDir, 'nonexistent.db'))).toBe(false)

        // Converged repo -> modified staged file receives +1 pending edit decay (75% core freshness = 0.86), brand-new file receives 0.25
        const headSha = gitExec(repoDir, ['rev-parse', 'HEAD'])
        for (const kind of ['code-quality', 'comments', 'performance', 'security', 'doc-audit']) {
            db.recordAuditRun({
                workspaceId: 'sample-repo',
                projectNumber: 5,
                auditKind: kind,
                tier: kind === 'doc-audit' ? 'supplementary' : 'core',
                scopePaths: ['*'],
                headSha,
                passCount: 2,
                outcome: 'converged',
            })
        }

        const modInProc = await resolveStagedAuditTrustInProcess({
            cwd: repoDir,
            configPath,
            stagedPaths: ['src/core.ts'],
            modifiedPaths: ['src/core.ts'],
        })
        // 0.25 + (0.55 * 0.75) + 0.20 = 0.8625 -> 0.86
        expect(modInProc.trustScore).toBe(0.86)
        expect(modInProc.mode).toBe('git')

        const newFileInProc = await resolveStagedAuditTrustInProcess({
            cwd: repoDir,
            configPath,
            stagedPaths: ['src/brand-new.ts'],
            modifiedPaths: [],
        })
        expect(newFileInProc.trustScore).toBe(0.25)

        // Subprocess --stdin-json check against built dist/cli/commands/audit-trust.js
        const builtScript = path.resolve(process.cwd(), 'dist', 'cli', 'commands', 'audit-trust.js')
        expect(fs.existsSync(builtScript)).toBe(true)
        const subRes = spawnSync(process.execPath, [builtScript, '--stdin-json'], {
            input: JSON.stringify({
                cwd: repoDir,
                configPath,
                stagedPaths: ['src/core.ts'],
                modifiedPaths: ['src/core.ts'],
            }),
            encoding: 'utf-8',
            timeout: 30_000,
            windowsHide: true,
        })
        expect(subRes.status).toBe(0)
        const parsedOut = JSON.parse(subRes.stdout.trim()) as {
            trustScore: number
            mode: string
        }
        expect(parsedOut.trustScore).toBe(0.86)
        expect(parsedOut.mode).toBe('git')

        // Encrypted SQLCipher DB opened cleanly via co-located secrets.env when process.env lacks MJ_DB_ENCRYPTION_KEY
        const encDir = path.join(tempDir, 'encrypted-probe')
        fs.mkdirSync(encDir, { recursive: true })
        const encDbPath = path.join(encDir, 'enc.db')
        const testCipherKey = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'
        const savedMj = process.env['MJ_DB_ENCRYPTION_KEY']
        const savedDb = process.env['DB_ENCRYPTION_KEY']
        try {
            process.env['MJ_DB_ENCRYPTION_KEY'] = testCipherKey
            Reflect.deleteProperty(process.env, 'DB_ENCRYPTION_KEY')
            const encAdapter = new DatabaseAdapter(encDbPath)
            await encAdapter.initialize()
            for (const kind of ['code-quality', 'comments', 'performance', 'security', 'doc-audit']) {
                encAdapter.recordAuditRun({
                    workspaceId: 'sample-repo',
                    projectNumber: 5,
                    auditKind: kind,
                    tier: kind === 'doc-audit' ? 'supplementary' : 'core',
                    scopePaths: ['*'],
                    headSha,
                    passCount: 2,
                    outcome: 'converged',
                })
            }
            encAdapter.close()

            Reflect.deleteProperty(process.env, 'MJ_DB_ENCRYPTION_KEY')
            fs.writeFileSync(path.join(encDir, 'secrets.env'), `MJ_DB_ENCRYPTION_KEY=${testCipherKey}\n`)
            const encCfgPath = path.join(encDir, 'enc-config.json')
            fs.writeFileSync(
                encCfgPath,
                JSON.stringify({
                    dbPath: encDbPath,
                    projectRegistry: { 'sample-repo': { path: repoDir, project_number: 5 } },
                })
            )

            const encProbeRes = await resolveStagedAuditTrustInProcess({
                cwd: repoDir,
                configPath: encCfgPath,
                stagedPaths: ['src/core.ts'],
                modifiedPaths: ['src/core.ts'],
            })
            expect(encProbeRes.trustScore).toBe(0.86)
            expect(encProbeRes.mode).toBe('git')
            expect(process.env['MJ_DB_ENCRYPTION_KEY']).toBeUndefined()
        } finally {
            if (savedMj !== undefined) process.env['MJ_DB_ENCRYPTION_KEY'] = savedMj
            else Reflect.deleteProperty(process.env, 'MJ_DB_ENCRYPTION_KEY')
            if (savedDb !== undefined) process.env['DB_ENCRYPTION_KEY'] = savedDb
            else Reflect.deleteProperty(process.env, 'DB_ENCRYPTION_KEY')
        }
    }, 45_000)

    it('does not negative-cache db_only fallback when buildGitAncestrySnapshotAsync throws transiently', async () => {
        const headSha = gitExec(repoDir, ['rev-parse', 'HEAD'])
        db.recordAuditRun({
            workspaceId: 'sample-repo',
            projectNumber: 5,
            auditKind: 'code-quality',
            tier: 'core',
            scopePaths: ['*'],
            headSha,
            passCount: 2,
            outcome: 'converged',
        })

        const spy = vi
            .spyOn(auditGitMod, 'buildGitAncestrySnapshotAsync')
            .mockRejectedValueOnce(new Error('transient git lock'))

        const degraded = await loadBriefingAuditAssuranceAsync({
            db,
            workspaceId: 'sample-repo',
            repoRoot: repoDir,
        })
        expect(degraded.mode).toBe('db_only')
        expect(spy).toHaveBeenCalledTimes(1)

        spy.mockRestore()
        const recovered = await loadBriefingAuditAssuranceAsync({
            db,
            workspaceId: 'sample-repo',
            repoRoot: repoDir,
        })
        expect(recovered.mode).toBe('git')
    })

    it('evicts cached assurance entry when host clock steps backward', async () => {
        const headSha = gitExec(repoDir, ['rev-parse', 'HEAD'])
        db.recordAuditRun({
            workspaceId: 'sample-repo',
            projectNumber: 5,
            auditKind: 'code-quality',
            tier: 'core',
            scopePaths: ['*'],
            headSha,
            passCount: 2,
            outcome: 'converged',
        })

        const baseNow = 1_700_000_000_000
        const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(baseNow)
        const gitSpy = vi.spyOn(auditGitMod, 'buildGitAncestrySnapshotAsync')
        try {
            clearBriefingAssuranceCache()
            const first = await loadBriefingAuditAssuranceAsync({
                db,
                workspaceId: 'sample-repo',
                repoRoot: repoDir,
            })
            expect(first.mode).toBe('git')
            expect(gitSpy).toHaveBeenCalledTimes(1)

            // Forward within TTL -> served from cache
            nowSpy.mockReturnValue(baseNow + 10_000)
            const cached = await loadBriefingAuditAssuranceAsync({
                db,
                workspaceId: 'sample-repo',
                repoRoot: repoDir,
            })
            expect(cached.mode).toBe('git')
            expect(gitSpy).toHaveBeenCalledTimes(1)

            // Step clock backward -> evicted and recomputed
            nowSpy.mockReturnValue(baseNow - 1_000)
            const refreshed = await loadBriefingAuditAssuranceAsync({
                db,
                workspaceId: 'sample-repo',
                repoRoot: repoDir,
            })
            expect(refreshed.mode).toBe('git')
            expect(gitSpy).toHaveBeenCalledTimes(2)
        } finally {
            gitSpy.mockRestore()
            nowSpy.mockRestore()
            clearBriefingAssuranceCache()
        }
    })
})
