import { execFileSync } from 'node:child_process'
import * as crypto from 'node:crypto'
import { EventEmitter } from 'node:events'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { getRequiredScope } from '../../src/auth/scope-map.js'
import { resolveStagedAuditTrustInProcess } from '../../src/cli/commands/audit-trust.js'
import {
    hasSymlinkAncestorSync,
    isSafeCliPath,
    normalizeAuditProjectRegistry,
    readBoundedStdin,
} from '../../src/cli/commands/audit-trust-env.js'
import { extractStoredProjectRegistry } from '../../src/cli/commands/project-config-helper.js'
import { recordAuditRunFromPayload } from '../../src/cli/commands/audit-trust-record.js'
import { queryAuditRunsFromPayload } from '../../src/cli/commands/audit-trust-query.js'
import { walkTrackedPathAndTouches } from '../../src/handlers/tools/audit-trust-critical-helpers.js'
import { buildAncestryIndex } from '../../src/handlers/tools/audit-trust-ancestry-index.js'
import { DatabaseAdapter } from '../../src/database/sqlite-adapter/database-adapter.js'
import { isFilterEffectivelyReadOnly, isToolVisibleForFilter, parseToolFilter } from '../../src/filtering/tool-filter.js'
import {
    buildGitAncestrySnapshotAsync,
    computeOutcomeWeight,
    evaluateDbOnlyAuditTrust,
    evaluateGitAuditTrust,
    isDomainRelevantTouch,
    resolveAuditWeightAllocation,
    verifyGitCommitShaAsync,
    type GitAncestrySnapshot,
} from '../../src/handlers/tools/audit-trust-scoring.js'
import {
    assertAllowedAuditKind,
    assertMonotonicOutcomeCounts,
    KNOWN_DOMAIN_AUDIT_SET,
    normalizeAuditRepoPath,
    normalizeScopePathsList,
    resolveEffectiveAuditProfile,
} from '../../src/handlers/tools/audit-trust-paths.js'
import { readLooseGitHeadOidAsync } from '../../src/handlers/tools/audit-trust-git-helpers.js'
import { parseAuditProfileArray } from '../../src/utils/audit-profile-guards.js'
import { applyStalenessRepoInterception } from '../../src/codemode/normalizers/staleness-repo-interceptions.js'
import { readFastGitHeadTokenAsync } from '../../src/handlers/tools/audit-trust-git.js'
import { populateSnapshotTreesAsync } from '../../src/handlers/tools/audit-trust-git-trees.js'
import {
    normalizeAuditReadAliases,
    parseRecordAuditRunInput,
} from '../../src/handlers/tools/audit-trust-schemas.js'
import { requestContextStorage } from '../../src/utils/request-context.js'
import { getGitTools } from '../../src/handlers/tools/git.js'
import type { ToolContext } from '../../src/types/index.js'

function gitExec(cwd: string, args: string[]): string {
    return execFileSync('git', args, {
        cwd,
        encoding: 'utf-8',
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
    }).trim()
}

function gitCommit(cwd: string, message: string): void {
    gitExec(cwd, [
        '-c',
        'user.name=Test',
        '-c',
        'user.email=test@example.com',
        '-c',
        'commit.gpgsign=false',
        'commit',
        '-m',
        message,
    ])
}

describe('Phase 2 — Audit-driven trust scoring engine & MCP git tools', () => {
    it('enforces OAuth scope (SCOPES.WRITE) and readonly filter blocking on record_audit_run', () => {
        expect(getRequiredScope('record_audit_run')).toBe('write')
        expect(getRequiredScope('get_audit_trust')).toBe('read')
        expect(getRequiredScope('list_audit_runs')).toBe('read')

        expect(isToolVisibleForFilter('record_audit_run', false, 'readonly')).toBe(false)
        expect(isToolVisibleForFilter('get_audit_trust', true, 'readonly')).toBe(true)
        expect(isToolVisibleForFilter('list_audit_runs', true, 'readonly')).toBe(true)
        expect(isFilterEffectivelyReadOnly(parseToolFilter('readonly'))).toBe(true)
        expect(isFilterEffectivelyReadOnly(parseToolFilter('readonly,+record_audit_run'))).toBe(false)
    })

    it('enforces monotonic outcome weights without penalizing fixed_counts', () => {
        const clean1Pass = computeOutcomeWeight({
            outcome: 'passed',
            passCount: 1,
            openCounts: { critical: 0, high: 0, moderate: 0, low: 0 },
        })
        const clean2Pass = computeOutcomeWeight({
            outcome: 'converged',
            passCount: 2,
            openCounts: { critical: 0, high: 0, moderate: 0, low: 0 },
        })
        const low1Pass = computeOutcomeWeight({
            outcome: 'findings_open',
            passCount: 1,
            openCounts: { critical: 0, high: 0, moderate: 0, low: 3 },
        })
        const low2Pass = computeOutcomeWeight({
            outcome: 'findings_open',
            passCount: 2,
            openCounts: { critical: 0, high: 0, moderate: 0, low: 1 },
        })
        const modOpen = computeOutcomeWeight({
            outcome: 'findings_open',
            passCount: 2,
            openCounts: { critical: 0, high: 0, moderate: 1, low: 2 },
        })
        const highOpen = computeOutcomeWeight({
            outcome: 'findings_open',
            passCount: 2,
            openCounts: { critical: 0, high: 1, moderate: 1, low: 2 },
        })
        const critOpen = computeOutcomeWeight({
            outcome: 'findings_open',
            passCount: 2,
            openCounts: { critical: 1, high: 0, moderate: 0, low: 0 },
        })

        expect(clean2Pass.outcomeWeight).toBe(1.0)
        expect(low2Pass.outcomeWeight).toBe(0.85)
        expect(clean1Pass.outcomeWeight).toBe(0.65)
        expect(low1Pass.outcomeWeight).toBe(0.55)
        expect(modOpen.outcomeWeight).toBe(0.45)
        expect(highOpen.outcomeWeight).toBe(0.2)
        expect(critOpen).toEqual({ outcomeWeight: 0, criticalBlocker: true })
        expect(low1Pass.outcomeWeight).toBeLessThan(clean1Pass.outcomeWeight)
        expect(low2Pass.outcomeWeight).toBeLessThan(clean2Pass.outcomeWeight)
    })

    describe('Git-backed & SQLite integration flows', () => {
        let tempDir: string
        let repoDir: string
        let db: DatabaseAdapter
        let context: ToolContext

        beforeEach(async () => {
            tempDir = path.join(os.tmpdir(), `mj-audit-trust-${crypto.randomUUID()}`)
            repoDir = path.join(tempDir, 'sample-repo')
            fs.mkdirSync(path.join(repoDir, 'src', 'auth'), { recursive: true })
            fs.mkdirSync(path.join(repoDir, 'src', 'db'), { recursive: true })

            gitExec(repoDir, ['init'])

            fs.writeFileSync(path.join(repoDir, 'README.md'), '# Sample\n')
            fs.writeFileSync(
                path.join(repoDir, 'src', 'auth', 'login.ts'),
                'export const a = 1\nexport const b = 2\nexport const c = 3\nexport const d = 4\n'
            )
            fs.writeFileSync(path.join(repoDir, 'src', 'db', 'store.ts'), 'export const s = 1\n')
            gitExec(repoDir, ['add', '.'])
            gitCommit(repoDir, 'feat: initial commit')

            db = new DatabaseAdapter(path.join(tempDir, 'journal.db'))
            await db.initialize()
            context = {
                db,
                config: {
                    defaultWorkspaceId: 'sample-repo',
                    defaultProjectNumber: 5,
                    projectRegistry: {
                        'sample-repo': {
                            path: repoDir,
                            project_number: 5,
                            audit_profile: ['doc-audit', 'briefing-audit'],
                        },
                        'remote-only': {
                            path: path.join(tempDir, 'missing-dir'),
                            project_number: 9,
                        },
                    },
                },
            }
        })

        afterEach(() => {
            db.close()
            fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
        })

    it('rejects monotonic violations, scope mismatches, path traversal/UNC/ADS, and cross-workspace entry_id on record_audit_run', async () => {
        const tools = getGitTools(context)
        const recordTool = tools.find((t) => t.name === 'record_audit_run')!
        const getTrustTool = tools.find((t) => t.name === 'get_audit_trust')!
        const headSha = gitExec(repoDir, ['rev-parse', 'HEAD'])

        // Converged with pass_count 1 -> VALIDATION_ERROR
        const badPass = (await recordTool.handler({
            workspace_id: 'sample-repo',
            project_number: 5,
            audit_kind: 'security',
            head_sha: headSha.slice(0, 8),
            pass_count: 1,
            outcome: 'converged',
        })) as { success: boolean; code?: string }
        expect(badPass.success).toBe(false)
        expect(badPass.code).toBe('VALIDATION_ERROR')

        // Passed with open findings -> VALIDATION_ERROR
        const badOpen = (await recordTool.handler({
            workspace_id: 'sample-repo',
            project_number: 5,
            audit_kind: 'security',
            head_sha: headSha,
            pass_count: 2,
            outcome: 'passed',
            open_counts: { low: 1 },
        })) as { success: boolean; code?: string }
        expect(badOpen.success).toBe(false)
        expect(badOpen.code).toBe('VALIDATION_ERROR')

        // findings_open with 0 open findings -> VALIDATION_ERROR
        const badZeroOpen = (await recordTool.handler({
            workspace_id: 'sample-repo',
            project_number: 5,
            audit_kind: 'security',
            head_sha: headSha,
            pass_count: 1,
            outcome: 'findings_open',
        })) as { success: boolean; code?: string }
        expect(badZeroOpen.success).toBe(false)
        expect(badZeroOpen.code).toBe('VALIDATION_ERROR')

        // Path traversal, UNC, ADS rejections
        for (const badPath of ['../secret.ts', '//server/share', '\\\\server\\share', 'src/foo:ads', '/etc/passwd']) {
            const res = (await recordTool.handler({
                workspace_id: 'sample-repo',
                project_number: 5,
                audit_kind: 'security',
                scope_paths: [badPath],
                head_sha: headSha,
                pass_count: 2,
                outcome: 'converged',
            })) as { success: boolean; code?: string }
            expect(res.success).toBe(false)
            expect(res.code).toBe('VALIDATION_ERROR')

            const trustRes = (await getTrustTool.handler({
                workspace_id: 'sample-repo',
                paths: [badPath],
            })) as { success: boolean; code?: string }
            expect(trustRes.success).toBe(false)
            expect(trustRes.code).toBe('VALIDATION_ERROR')
        }

        // Nonexistent git SHA -> VALIDATION_ERROR
        const badSha = (await recordTool.handler({
            workspace_id: 'sample-repo',
            project_number: 5,
            audit_kind: 'security',
            head_sha: 'deadbeefdeadbeef',
            pass_count: 2,
            outcome: 'converged',
        })) as { success: boolean; code?: string }
        expect(badSha.success).toBe(false)
        expect(badSha.code).toBe('VALIDATION_ERROR')
    })

    it('computes 0.25 baseline, 1.00 full convergence, domain-isolated decay, brand-new file 0% credit, rename tracking, scoped layering, and 0.00 critical blocker', async () => {
        const tools = getGitTools(context)
        const recordTool = tools.find((t) => t.name === 'record_audit_run')!
        const getTrustTool = tools.find((t) => t.name === 'get_audit_trust')!
        const listTool = tools.find((t) => t.name === 'list_audit_runs')!

        // 0 runs -> 0.25 baseline
        const baseline = (await getTrustTool.handler({ workspace_id: 'sample-repo' })) as {
            success: boolean
            trust_score: number
        }
        expect(baseline.success).toBe(true)
        expect(baseline.trust_score).toBe(0.25)

        // Record full convergence across Big Four + configured audit_profile (doc-audit, briefing-audit)
        const sha0 = gitExec(repoDir, ['rev-parse', 'HEAD'])
        for (const kind of [
            'code-quality',
            'comments',
            'performance',
            'security',
            'doc-audit',
            'briefing-audit',
        ]) {
            const rec = (await recordTool.handler({
                workspace_id: 'sample-repo',
                project_number: 5,
                audit_kind: kind,
                head_sha: sha0.slice(0, 10),
                pass_count: 2,
                outcome: 'converged',
                fixed_counts: { high: 3, moderate: 2 },
            })) as { success: boolean; run?: { head_sha: string } }
            expect(rec.success).toBe(true)
            expect(rec.run?.head_sha).toBe(sha0)
        }

        const converged = (await getTrustTool.handler({ workspace_id: 'sample-repo' })) as {
            success: boolean
            trust_score: number
            drifted_files_count: number
        }
        expect(converged.trust_score).toBe(1.0)
        expect(converged.drifted_files_count).toBe(0)

        // Non-semantic docs commit decays doc-audit (1 commit -> 75%) WITHOUT decaying code audits on src/auth/login.ts
        fs.writeFileSync(path.join(repoDir, 'README.md'), '# Sample v2\n')
        gitExec(repoDir, ['add', 'README.md'])
        gitCommit(repoDir, 'docs: update readme')

        const afterDocs = (await getTrustTool.handler({
            workspace_id: 'sample-repo',
            paths: ['src/auth/login.ts'],
        })) as {
            trust_score: number
            core_score: number
            supplementary_score: number
        }
        expect(afterDocs.core_score).toBe(0.55)
        // doc-audit (0.10 * 0.75 = 0.075) + briefing-audit (0.10 * 1.0 = 0.10) = 0.175
        expect(afterDocs.supplementary_score).toBe(0.175)
        expect(afterDocs.trust_score).toBe(0.98)

        // Brand-new file added after sha0 receives 0% credit from older runs -> 0.25 baseline!
        fs.writeFileSync(path.join(repoDir, 'src', 'db', 'brand-new.ts'), 'export const n = 1\n')
        gitExec(repoDir, ['add', 'src/db/brand-new.ts'])
        gitCommit(repoDir, 'feat(db): add brand-new module')

        const newFileTrust = (await getTrustTool.handler({
            workspace_id: 'sample-repo',
            paths: ['src/db/brand-new.ts'],
        })) as { trust_score: number }
        expect(newFileTrust.trust_score).toBe(0.25)

        // Rename src/auth/login.ts -> src/auth/session.ts (1 semantic commit -> 75% core freshness, NOT 0% new-file!)
        gitExec(repoDir, ['mv', 'src/auth/login.ts', 'src/auth/session.ts'])
        fs.appendFileSync(path.join(repoDir, 'src', 'auth', 'session.ts'), 'export const v2 = 2\n')
        gitExec(repoDir, ['add', '-A'])
        gitCommit(repoDir, 'refactor(auth): rename login to session')

        const renamedTrust = (await getTrustTool.handler({
            workspace_id: 'sample-repo',
            paths: ['src/auth/session.ts'],
        })) as { core_score: number; trust_score: number }
        // 0.55 * 0.75 = 0.4125
        expect(renamedTrust.core_score).toBe(0.4125)
        expect(renamedTrust.trust_score).toBeGreaterThan(0.8)

        // Scoped ['src/auth'] security audit layers over older ['*'] without erasing ['*'] on src/db/store.ts!
        // First add 1 semantic edit to src/db/store.ts so store.ts is at 75% (1 commit)
        fs.appendFileSync(path.join(repoDir, 'src', 'db', 'store.ts'), 'export const s2 = 2\n')
        gitExec(repoDir, ['add', 'src/db/store.ts'])
        gitCommit(repoDir, 'feat(db): extend store')

        const headAfterAuth = gitExec(repoDir, ['rev-parse', 'HEAD'])
        await recordTool.handler({
            workspace_id: 'sample-repo',
            project_number: 5,
            audit_kind: 'security',
            scope_paths: ['src/auth'],
            head_sha: headAfterAuth,
            pass_count: 2,
            outcome: 'converged',
        })

        const authVsDb = (await getTrustTool.handler({
            workspace_id: 'sample-repo',
            paths: ['src/auth/session.ts', 'src/db/store.ts'],
        })) as { file_scores: { path: string; trust_score: number }[] }
        const authScore = authVsDb.file_scores.find((f) => f.path === 'src/auth/session.ts')?.trust_score ?? 0
        const dbScore = authVsDb.file_scores.find((f) => f.path === 'src/db/store.ts')?.trust_score ?? 0
        expect(authScore).toBeGreaterThan(dbScore)

        // Open Critical finding on ['src/auth'] forces src/auth/session.ts to 0.00 while src/db/store.ts stays > 0!
        await recordTool.handler({
            workspace_id: 'sample-repo',
            project_number: 5,
            audit_kind: 'security',
            scope_paths: ['src/auth'],
            head_sha: headAfterAuth,
            pass_count: 1,
            outcome: 'findings_open',
            open_counts: { critical: 1 },
        })
        const critAuth = (await getTrustTool.handler({
            workspace_id: 'sample-repo',
            paths: ['src/auth/session.ts'],
        })) as { trust_score: number; critical_blocker: boolean }
        expect(critAuth.critical_blocker).toBe(true)
        expect(critAuth.trust_score).toBe(0.0)

        const unaffectedDb = (await getTrustTool.handler({
            workspace_id: 'sample-repo',
            paths: ['src/db/store.ts'],
        })) as { trust_score: number; critical_blocker: boolean }
        expect(unaffectedDb.critical_blocker).toBe(false)
        expect(unaffectedDb.trust_score).toBeGreaterThan(0.5)

        const listed = (await listTool.handler({
            workspace_id: 'sample-repo',
            audit_kind: 'security',
        })) as { success: boolean; total: number }
        expect(listed.success).toBe(true)
        expect(listed.total).toBe(3)
    }, 60_000)

    it('fails closed to 0% freshness on isFilesTruncated or head_sha outside 501-commit window and suppresses CWD on networkTransport', async () => {
        const sha = 'f'.repeat(40)
        const run = db.recordAuditRun({
            workspaceId: 'remote-only',
            projectNumber: 9,
            auditKind: 'security',
            tier: 'core',
            scopePaths: ['*'],
            headSha: sha,
            passCount: 2,
            outcome: 'converged',
        })

        // Synthetic truncated commit between HEAD and run.headSha -> 0% core freshness
        const truncatedSnapshot: GitAncestrySnapshot = {
            headSha: 'e'.repeat(40),
            commits: [
                {
                    sha: 'e'.repeat(40),
                    subject: 'feat: huge commit',
                    nonSemantic: false,
                    files: [{ file: 'src/other.ts' }],
                    isFilesTruncated: true,
                },
                {
                    sha,
                    subject: 'chore: base',
                    nonSemantic: true,
                    files: [],
                    isFilesTruncated: false,
                },
            ],
            headTreeFiles: new Set(['src/a.ts']),
            treeBySha: new Map([
                ['e'.repeat(40), new Set(['src/a.ts'])],
                [sha, new Set(['src/a.ts'])],
            ]),
        }
        const evalTrunc = evaluateGitAuditTrust({
            runs: [run],
            snapshot: truncatedSnapshot,
        })
        expect(evalTrunc.coreScore).toBe(0)
        expect(evalTrunc.trustScore).toBe(0.25)

        // networkTransport === true with no local git repo -> db_only fallback (never touches process.cwd())
        const netContext: ToolContext = {
            db,
            config: {
                ...context.config,
                runtime: { networkTransport: true } as NonNullable<ToolContext['config']>['runtime'],
            },
        }
        const getTrustNet = getGitTools(netContext).find((t) => t.name === 'get_audit_trust')!
        const dbOnlyRes = (await getTrustNet.handler({ workspace_id: 'remote-only' })) as {
            success: boolean
            mode: string
            git_available: boolean
            trust_score: number
        }
        expect(dbOnlyRes.success).toBe(true)
        expect(dbOnlyRes.mode).toBe('db_only')
        expect(dbOnlyRes.git_available).toBe(false)
        expect(dbOnlyRes.trust_score).toBe(0.25)
    })

    it('rejects rogue audit_kind slugs outside Big Four, built-in domain audits, and workspace audit_profile', async () => {
        const tools = getGitTools(context)
        const recordTool = tools.find((t) => t.name === 'record_audit_run')!
        const sha = gitExec(repoDir, ['rev-parse', 'HEAD'])

        const rogueObs = (await recordTool.handler({
            workspace_id: 'sample-repo',
            project_number: 5,
            audit_kind: 'observability',
            head_sha: sha,
            pass_count: 1,
            outcome: 'passed',
        })) as { success: boolean; error?: string }
        expect(rogueObs.success).toBe(false)
        expect(rogueObs.error).toContain("Unrecognized audit_kind 'observability'")
        expect(rogueObs.error).toContain("Did you mean 'observability-audit'?")

        const rogueUnknown = (await recordTool.handler({
            workspace_id: 'sample-repo',
            project_number: 5,
            audit_kind: 'rogue-typo',
            head_sha: sha,
            pass_count: 1,
            outcome: 'passed',
        })) as { success: boolean; error?: string }
        expect(rogueUnknown.success).toBe(false)
        expect(rogueUnknown.error).toContain("Unrecognized audit_kind 'rogue-typo'")
        expect(rogueUnknown.error).toContain('onboard-audit')

        const validObs = (await recordTool.handler({
            workspace_id: 'sample-repo',
            project_number: 5,
            audit_kind: 'observability-audit',
            head_sha: sha,
            pass_count: 1,
            outcome: 'passed',
        })) as { success: boolean; run?: { audit_kind: string; tier: string } }
        expect(validObs.success).toBe(true)
        expect(validObs.run?.audit_kind).toBe('observability-audit')
        expect(validObs.run?.tier).toBe('domain')
    })

    it('promotes open_counts.medium and fixed_counts.medium to moderate while failing closed on conflicts', async () => {
        const tools = getGitTools(context)
        const recordTool = tools.find((t) => t.name === 'record_audit_run')!
        const sha = gitExec(repoDir, ['rev-parse', 'HEAD'])

        const okMedium = (await recordTool.handler({
            workspace_id: 'sample-repo',
            project_number: 5,
            audit_kind: 'doc-audit',
            head_sha: sha,
            pass_count: 1,
            outcome: 'findings_open',
            open_counts: { critical: 0, high: 0, medium: 2, low: 0 },
            fixed_counts: { critical: 0, high: 1, medium: 4, low: 3 },
        })) as {
            success: boolean
            run?: { open_counts: { moderate: number }; fixed_counts: { moderate: number } }
        }
        expect(okMedium.success).toBe(true)
        expect(okMedium.run?.open_counts.moderate).toBe(2)
        expect(okMedium.run?.fixed_counts.moderate).toBe(4)

        const okCamelEqual = (await recordTool.handler({
            workspace_id: 'sample-repo',
            project_number: 5,
            audit_kind: 'briefing-audit',
            head_sha: sha,
            pass_count: 2,
            outcome: 'converged',
            openCounts: { critical: 0, high: 0, moderate: 0, medium: 0, low: 0 },
            fixedCounts: { critical: 0, high: 0, medium: 3, low: 0 },
        })) as {
            success: boolean
            run?: { open_counts: { moderate: number }; fixed_counts: { moderate: number } }
        }
        expect(okCamelEqual.success).toBe(true)
        expect(okCamelEqual.run?.open_counts.moderate).toBe(0)
        expect(okCamelEqual.run?.fixed_counts.moderate).toBe(3)

        const conflictRes = (await recordTool.handler({
            workspace_id: 'sample-repo',
            project_number: 5,
            audit_kind: 'doc-audit',
            head_sha: sha,
            pass_count: 1,
            outcome: 'findings_open',
            open_counts: { critical: 0, high: 0, moderate: 1, medium: 2, low: 0 },
        })) as { success: boolean; error?: string }
        expect(conflictRes.success).toBe(false)
        expect(conflictRes.error).toContain("Conflicting values provided for 'moderate' and 'medium'")

        const negRes = (await recordTool.handler({
            workspace_id: 'sample-repo',
            project_number: 5,
            audit_kind: 'doc-audit',
            head_sha: sha,
            pass_count: 1,
            outcome: 'findings_open',
            open_counts: { medium: -1 },
        })) as { success: boolean }
        expect(negRes.success).toBe(false)

        for (const badAlias of [[1], Object.create(null) as unknown, { toString: () => '1' }]) {
            const badRes = (await recordTool.handler({
                workspace_id: 'sample-repo',
                project_number: 5,
                audit_kind: 'doc-audit',
                head_sha: sha,
                pass_count: 1,
                outcome: 'findings_open',
                open_counts: { moderate: 1, medium: badAlias },
            })) as { success: boolean; error?: string }
            expect(badRes.success).toBe(false)
            expect(badRes.error).toContain("Conflicting values provided for 'moderate' and 'medium'")
        }

        // Packed-refs + subdirectory --full-tree + fail-closed ValidationError invariants
        gitExec(repoDir, ['pack-refs', '--all', '--prune'])
        expect(await readFastGitHeadTokenAsync(repoDir)).toBe(sha)
        const packedSnap = await buildGitAncestrySnapshotAsync(repoDir, [])
        expect(packedSnap.headSha).toBe(sha)
        expect(packedSnap.commits).toHaveLength(0)
        expect(packedSnap.headTreeFiles.has('src/auth/login.ts')).toBe(true)

        const subdirSnap = await buildGitAncestrySnapshotAsync(path.join(repoDir, 'src'), [])
        expect(subdirSnap.headSha).toBe(sha)
        expect(subdirSnap.headTreeFiles.has('src/auth/login.ts')).toBe(true)
        expect(subdirSnap.headTreeFiles.has('README.md')).toBe(true)

        await expect(verifyGitCommitShaAsync('   ', sha)).rejects.toThrow('cwd must not be empty')
        await expect(verifyGitCommitShaAsync(repoDir, '0'.repeat(40))).rejects.toThrow(
            "Run 'git rev-parse HEAD' or check mj.git.getAuditTrust({ workspace_id }).head_sha"
        )
        await expect(buildGitAncestrySnapshotAsync('', [])).rejects.toThrow('cwd must not be empty')
        await expect(buildGitAncestrySnapshotAsync(repoDir, [], 0)).rejects.toThrow(
            'maxCommits must be a positive safe integer'
        )
        await expect(buildGitAncestrySnapshotAsync(repoDir, [], -1)).rejects.toThrow(
            'maxCommits must be a positive safe integer'
        )
    })
    })

    it('reports domain tier for 0-run KNOWN_DOMAIN_AUDIT_SET slugs, rejects trailing invalid scope paths, and scores narrow queryPaths via cat-file', () => {
        const domainSlugs = Array.from(KNOWN_DOMAIN_AUDIT_SET)
        const dbEval = evaluateDbOnlyAuditTrust([], domainSlugs)
        for (const slug of domainSlugs) {
            expect(dbEval.byAuditKind[slug]?.tier).toBe('domain')
        }
        const emptySnap: GitAncestrySnapshot = {
            headSha: 'a'.repeat(40),
            commits: [],
            headTreeFiles: new Set(['README.md']),
            treeBySha: new Map([['a'.repeat(40), new Set(['README.md'])]]),
        }
        const gitEval = evaluateGitAuditTrust({ runs: [], snapshot: emptySnap, configuredProfile: domainSlugs })
        for (const slug of domainSlugs) {
            expect(gitEval.byAuditKind[slug]?.tier).toBe('domain')
        }
        expect(() => normalizeScopePathsList(['*', '../escape'])).toThrow()
    })

    it('populates treeBySha accurately for narrow queryPaths across renames and brand-new files', async () => {
        const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mj-narrow-snap-'))
        try {
            gitExec(repoDir, ['init', '-b', 'main'])
            fs.writeFileSync(path.join(repoDir, 'old.ts'), 'export const x = 1\n', 'utf-8')
            gitExec(repoDir, ['add', '.'])
            gitCommit(repoDir, 'feat: initial old.ts')
            const sha1 = gitExec(repoDir, ['rev-parse', 'HEAD'])

            gitExec(repoDir, ['mv', 'old.ts', 'new.ts'])
            gitCommit(repoDir, 'refactor: rename old.ts to new.ts')
            const sha2 = gitExec(repoDir, ['rev-parse', 'HEAD'])

            fs.writeFileSync(path.join(repoDir, 'brand-new.ts'), 'export const y = 2\n', 'utf-8')
            gitExec(repoDir, ['add', '.'])
            gitCommit(repoDir, 'feat: add brand-new.ts')
            const sha3 = gitExec(repoDir, ['rev-parse', 'HEAD'])

            const fakeRuns = [
                {
                    id: 1,
                    workspaceId: 'sample',
                    projectNumber: 1,
                    auditKind: 'security',
                    tier: 'core' as const,
                    scopePaths: ['*'],
                    headSha: sha1,
                    passCount: 2,
                    outcome: 'converged' as const,
                    openCounts: { critical: 0, high: 0, moderate: 0, low: 0 },
                    fixedCounts: { critical: 0, high: 0, moderate: 0, low: 0 },
                    entryId: null,
                    auditedAt: '2026-12-17T00:00:00Z',
                    model: null,
                },
                {
                    id: 2,
                    workspaceId: 'sample',
                    projectNumber: 1,
                    auditKind: 'code-quality',
                    tier: 'core' as const,
                    scopePaths: ['*'],
                    headSha: sha2,
                    passCount: 2,
                    outcome: 'converged' as const,
                    openCounts: { critical: 0, high: 0, moderate: 0, low: 0 },
                    fixedCounts: { critical: 0, high: 0, moderate: 0, low: 0 },
                    entryId: null,
                    auditedAt: '2026-12-17T00:01:00Z',
                    model: null,
                },
            ]
            const narrowSnap = await buildGitAncestrySnapshotAsync(repoDir, fakeRuns, undefined, [
                'new.ts',
                'brand-new.ts',
            ])
            expect(narrowSnap.headSha).toBe(sha3)
            expect(narrowSnap.treeBySha.get(sha1)?.has('old.ts')).toBe(true)
            expect(narrowSnap.treeBySha.get(sha1)?.has('brand-new.ts')).toBe(false)
            expect(narrowSnap.treeBySha.get(sha2)?.has('new.ts')).toBe(true)
            expect(narrowSnap.treeBySha.get(sha2)?.has('brand-new.ts')).toBe(false)
            expect(narrowSnap.treeBySha.get(sha3)?.has('new.ts')).toBe(true)
            expect(narrowSnap.treeBySha.get(sha3)?.has('brand-new.ts')).toBe(true)
        } finally {
            fs.rmSync(repoDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
        }
    }, 60_000)

    it('heals getAuditTrust scope_paths/include_drifted_files and mitigates unsupported keys + recordAuditRun outcome:clean', () => {
        // 1. Prevent: scope_paths -> paths when paths is absent
        const scopeArgs: unknown[] = [{ workspace_id: 'test-ws', scope_paths: ['src/auth.ts'] }]
        expect(applyStalenessRepoInterception('getAuditTrust', scopeArgs, false)).toBeUndefined()
        expect(scopeArgs[0]).toEqual({ workspace_id: 'test-ws', paths: ['src/auth.ts'] })

        // Batch check_entry_staleness entry_ids passes through to strict handler schema
        const batchStalenessArgs: unknown[] = [{ workspace_id: 'test-ws', entry_ids: [1, 2] }]
        expect(applyStalenessRepoInterception('checkEntryStaleness', batchStalenessArgs, false)).toBeUndefined()
        expect(batchStalenessArgs[0]).toEqual({ workspace_id: 'test-ws', entry_ids: [1, 2] })

        // Conflicting scope_paths + paths stays intact so strict schema fails closed
        const conflictArgs: unknown[] = [
            { workspace_id: 'test-ws', paths: ['src/a.ts'], scope_paths: ['src/b.ts'] },
        ]
        expect(applyStalenessRepoInterception('getAuditTrust', conflictArgs, false)).toBeUndefined()
        expect(conflictArgs[0]).toEqual({
            workspace_id: 'test-ws',
            paths: ['src/a.ts'],
            scope_paths: ['src/b.ts'],
        })

        // 2. Prevent: strip no-op include_drifted_files: true, preserve false
        const driftedTrue: unknown[] = [{ workspace_id: 'test-ws', include_drifted_files: true }]
        expect(applyStalenessRepoInterception('get_audit_trust', driftedTrue, false)).toBeUndefined()
        expect(driftedTrue[0]).toEqual({ workspace_id: 'test-ws' })

        const driftedFalse: unknown[] = [{ workspace_id: 'test-ws', include_drifted_files: false }]
        expect(applyStalenessRepoInterception('get_audit_trust', driftedFalse, false)).toBeUndefined()
        expect(driftedFalse[0]).toEqual({ workspace_id: 'test-ws', include_drifted_files: false })

        const detailsTrue: unknown[] = [{ workspace_id: 'test-ws', include_details: true }]
        expect(applyStalenessRepoInterception('get_audit_trust', detailsTrue, false)).toBeUndefined()
        expect(detailsTrue[0]).toEqual({ workspace_id: 'test-ws' })

        const detailsFalse: unknown[] = [{ workspace_id: 'test-ws', includeDetails: false }]
        expect(applyStalenessRepoInterception('getAuditTrust', detailsFalse, false)).toBeUndefined()
        expect(detailsFalse[0]).toEqual({ workspace_id: 'test-ws', includeDetails: false })

        // 3. Mitigate: include_runs / include_history / audit_kind on get_audit_trust
        const includeRunsRes = applyStalenessRepoInterception(
            'getAuditTrust',
            [{ workspace_id: 'test-ws', include_runs: true }],
            false
        )
        expect(includeRunsRes?.error['error']).toContain('🛠️ AUTONOMOUS HEALING:')
        expect(includeRunsRes?.error['suggestion']).toContain('listAuditRuns')

        const includeHistoryRes = applyStalenessRepoInterception(
            'get_audit_trust',
            [{ workspace_id: 'test-ws', include_history: true }],
            false
        )
        expect(includeHistoryRes?.error['error']).toContain('🛠️ AUTONOMOUS HEALING:')
        expect(includeHistoryRes?.error['error']).toContain("'include_history'")
        expect(includeHistoryRes?.error['suggestion']).toContain('listAuditRuns')

        const auditKindRes = applyStalenessRepoInterception(
            'get_audit_trust',
            [{ workspace_id: 'test-ws', audit_kind: 'security' }],
            false
        )
        expect(auditKindRes?.error['error']).toContain('🛠️ AUTONOMOUS HEALING:')
        expect(auditKindRes?.error['error']).toContain("'audit_kind'")

        // 4. Mitigate: outcome: 'clean' and 'pass' on record_audit_run
        const cleanOutcomeRes = applyStalenessRepoInterception(
            'recordAuditRun',
            [{ workspace_id: 'test-ws', outcome: 'clean', pass_count: 2 }],
            false
        )
        expect(cleanOutcomeRes?.error['error']).toContain('🛠️ AUTONOMOUS HEALING:')
        expect(cleanOutcomeRes?.error['error']).toContain("outcome: 'clean'")

        const passOutcomeRes = applyStalenessRepoInterception(
            'record_audit_run',
            [{ workspace_id: 'test-ws', outcome: 'pass', pass_count: 9 }],
            false
        )
        expect(passOutcomeRes?.error['error']).toContain('🛠️ AUTONOMOUS HEALING:')
        expect(passOutcomeRes?.error['error']).toContain("outcome: 'pass'")

        // 5. Prevent: snake_case underscore audit_kind -> kebab-case on record_audit_run & list_audit_runs
        const snakeKindArgs: unknown[] = [
            { workspace_id: 'test-ws', audit_kind: 'code_quality', outcome: 'passed' },
        ]
        expect(applyStalenessRepoInterception('recordAuditRun', snakeKindArgs, false)).toBeUndefined()
        expect(snakeKindArgs[0]).toEqual({
            workspace_id: 'test-ws',
            audit_kind: 'code-quality',
            outcome: 'passed',
        })

        const listSnakeKindArgs: unknown[] = [{ workspace_id: 'test-ws', auditKind: 'doc_audit' }]
        expect(applyStalenessRepoInterception('listAuditRuns', listSnakeKindArgs, false)).toBeUndefined()
        expect(listSnakeKindArgs[0]).toEqual({ workspace_id: 'test-ws', auditKind: 'doc-audit' })

        // Conflicting audit_kind + auditKind stays untouched so strict schema fails closed
        const conflictKindArgs: unknown[] = [
            { workspace_id: 'test-ws', audit_kind: 'code_quality', auditKind: 'security' },
        ]
        expect(applyStalenessRepoInterception('recordAuditRun', conflictKindArgs, false)).toBeUndefined()
        expect(conflictKindArgs[0]).toEqual({
            workspace_id: 'test-ws',
            audit_kind: 'code_quality',
            auditKind: 'security',
        })

        // 6. Monotonic outcome error includes actionable hints for pass_count < 2 and open findings (including low)
        expect(() =>
            assertMonotonicOutcomeCounts('converged', 1, { critical: 0, high: 0, moderate: 0, low: 0 })
        ).toThrow("use outcome: 'passed'")
        expect(() =>
            assertMonotonicOutcomeCounts('converged', 3, { critical: 0, high: 0, moderate: 0, low: 5 })
        ).toThrow("requires 0 open findings (including low); use 'findings_open'")
        expect(() =>
            assertMonotonicOutcomeCounts('passed', 1, { critical: 0, high: 0, moderate: 0, low: 2 })
        ).toThrow("requires 0 open findings (including low); use 'findings_open'")
    })

    it('rejects readBoundedStdin when stream closes prematurely without end or error', async () => {
        const emitter = new EventEmitter()
        const promise = readBoundedStdin({
            stream: emitter as unknown as NodeJS.ReadableStream,
            idleTimeoutMs: 5_000,
            totalTimeoutMs: 5_000,
        })
        emitter.emit('data', Buffer.from('{"cwd":"', 'utf-8'))
        emitter.emit('close')
        await expect(promise).rejects.toThrow('stdin closed prematurely before end')
    })

    it('promotes dynamic-test to a 0.20 runtime slot without penalizing repos without it', () => {
        expect(KNOWN_DOMAIN_AUDIT_SET.has('dynamic-test')).toBe(true)
        expect(KNOWN_DOMAIN_AUDIT_SET.has('fuzz-test')).toBe(true)

        // Standard profile without dynamic-test keeps exact 0.25 + 0.55 + 0.20 split
        const stdAlloc = resolveAuditWeightAllocation(['doc-audit', 'dynamic-audit'])
        expect(stdAlloc.hasRuntimeTestSlot).toBe(false)
        expect(stdAlloc.coreEach).toBeCloseTo(0.1375, 6)
        expect(stdAlloc.weightForProfileSlug('doc-audit')).toBeCloseTo(0.1, 6)
        expect(stdAlloc.weightForProfileSlug('dynamic-audit')).toBeCloseTo(0.1, 6)

        // Profile with dynamic-test promotes it to 0.20, Big Four 0.10 each, remaining 0.15 / (N - 1)
        const rtProfile = ['doc-audit', 'dynamic-audit', 'dynamic-test']
        const rtAlloc = resolveAuditWeightAllocation(rtProfile)
        expect(rtAlloc.hasRuntimeTestSlot).toBe(true)
        expect(rtAlloc.coreEach).toBeCloseTo(0.1, 6)
        expect(rtAlloc.weightForProfileSlug('dynamic-test')).toBeCloseTo(0.2, 6)
        expect(rtAlloc.weightForProfileSlug('doc-audit')).toBeCloseTo(0.075, 6)
        expect(rtAlloc.weightForProfileSlug('dynamic-audit')).toBeCloseTo(0.075, 6)

        // Edge case: empty profile returns 0 for all weights and unknown slugs return 0
        const emptyAlloc = resolveAuditWeightAllocation([])
        expect(emptyAlloc.otherSuppTotal).toBe(0)
        expect(emptyAlloc.weightForProfileSlug('unknown')).toBe(0)
        expect(rtAlloc.weightForProfileSlug('not-in-profile')).toBe(0)

        // Edge case: duplicate slugs deduplicate cleanly
        const dupAlloc = resolveAuditWeightAllocation(['dynamic-test', 'dynamic-test', 'doc-audit'])
        expect(dupAlloc.weightForProfileSlug('dynamic-test')).toBeCloseTo(0.2, 6)
        expect(dupAlloc.weightForProfileSlug('doc-audit')).toBeCloseTo(0.15, 6)

        // Edge case: dynamic-test alone absorbs the full 0.35 non-core budget
        const soloAlloc = resolveAuditWeightAllocation(['dynamic-test'])
        expect(soloAlloc.coreEach).toBeCloseTo(0.1, 6)
        expect(soloAlloc.weightForProfileSlug('dynamic-test')).toBeCloseTo(0.35, 6)

        // Domain path isolation: README.md does not decay dynamic-test; tool code does
        expect(isDomainRelevantTouch('dynamic-test', ['*'], 'README.md', false)).toBe(false)
        expect(isDomainRelevantTouch('dynamic-test', ['*'], 'src/handlers/tools/foo.ts', false)).toBe(true)
        expect(isDomainRelevantTouch('dynamic-test', ['*'], 'src/cli/index.ts', false)).toBe(true)
        expect(isDomainRelevantTouch('fuzz-test', ['*'], 'test-server/usability/test-core.md', false)).toBe(true)
        expect(isDomainRelevantTouch('fuzz-test', ['*'], 'README.md', false)).toBe(false)

        // Full convergence in Git mode reaches 1.00 with exact per-kind weights
        const sha = 'a'.repeat(40)
        const mkRun = (id: number, auditKind: string, tier: 'core' | 'supplementary' | 'domain') => ({
            id,
            workspaceId: 'test-ws',
            projectNumber: 1,
            auditKind,
            tier,
            scopePaths: ['*'],
            headSha: sha,
            passCount: 2,
            outcome: 'converged' as const,
            openCounts: { critical: 0, high: 0, moderate: 0, low: 0 },
            fixedCounts: null,
            entryId: null,
            model: null,
            auditedAt: '2026-12-19T00:00:00.000Z',
        })
        const runs = [
            mkRun(1, 'code-quality', 'core'),
            mkRun(2, 'comments', 'core'),
            mkRun(3, 'performance', 'core'),
            mkRun(4, 'security', 'core'),
            mkRun(5, 'doc-audit', 'supplementary'),
            mkRun(6, 'dynamic-audit', 'domain'),
            mkRun(7, 'dynamic-test', 'domain'),
        ]
        const tree = new Set(['src/handlers/tools/foo.ts', 'README.md'])
        const snapshot: GitAncestrySnapshot = {
            headSha: sha,
            commits: [{ sha, nonSemantic: false, isFilesTruncated: false, files: [] }],
            headTreeFiles: tree,
            treeBySha: new Map([[sha, tree]]),
        }
        const gitEval = evaluateGitAuditTrust({ runs, snapshot, configuredProfile: rtProfile })
        expect(gitEval.trustScore).toBe(1)
        expect(gitEval.coreScore).toBeCloseTo(0.4, 4)
        expect(gitEval.supplementaryScore).toBeCloseTo(0.35, 4)
        expect(gitEval.byAuditKind['code-quality']?.weight).toBe(0.1)
        expect(gitEval.byAuditKind['dynamic-test']?.weight).toBe(0.2)
        expect(gitEval.byAuditKind['doc-audit']?.weight).toBe(0.075)
        expect(gitEval.byAuditKind['dynamic-audit']?.weight).toBe(0.075)

        // DB-only parity matches Git mode weights
        const dbEval = evaluateDbOnlyAuditTrust(runs, rtProfile)
        expect(dbEval.byAuditKind['code-quality']?.weight).toBe(0.1)
        expect(dbEval.byAuditKind['dynamic-test']?.weight).toBe(0.2)
        expect(dbEval.byAuditKind['doc-audit']?.weight).toBe(0.075)
        expect(dbEval.byAuditKind['dynamic-audit']?.weight).toBe(0.075)
        expect(dbEval.byAuditKind['dynamic-test']?.tier).toBe('domain')
    })

    it('preserves strict rank order (dynamic-test > coreEach > test-audit > otherSuppEach) across all N >= 1 and supports --query-runs-stdin-json', async () => {
        expect(KNOWN_DOMAIN_AUDIT_SET.has('test-audit')).toBe(true)

        // Mode 3 (!dynamic-test && test-audit) across N = 1..10
        const mode3Solo = resolveAuditWeightAllocation(['test-audit'])
        expect(mode3Solo.hasRuntimeTestSlot).toBe(false)
        expect(mode3Solo.hasTestAuditSlot).toBe(true)
        expect(mode3Solo.coreEach).toBeGreaterThan(mode3Solo.testAuditWeight)
        expect(0.25 + mode3Solo.coreTotal + mode3Solo.testAuditWeight + mode3Solo.otherSuppTotal).toBeCloseTo(1.0, 6)

        for (let extra = 1; extra <= 9; extra++) {
            const others = Array.from({ length: extra }, (_, i) => `extra-${String(i)}`)
            const alloc = resolveAuditWeightAllocation(['test-audit', ...others])
            expect(alloc.coreEach).toBeGreaterThan(alloc.testAuditWeight)
            expect(alloc.testAuditWeight).toBeGreaterThan(alloc.otherSuppEach)
            expect(0.25 + alloc.coreTotal + alloc.testAuditWeight + alloc.otherSuppTotal).toBeCloseTo(1.0, 6)
        }

        // Mode 4 (dynamic-test && test-audit) across N = 2..12
        const mode4Pair = resolveAuditWeightAllocation(['dynamic-test', 'test-audit'])
        expect(mode4Pair.hasRuntimeTestSlot).toBe(true)
        expect(mode4Pair.hasTestAuditSlot).toBe(true)
        expect(mode4Pair.runtimeWeight).toBeGreaterThan(mode4Pair.coreEach)
        expect(mode4Pair.coreEach).toBeGreaterThan(mode4Pair.testAuditWeight)
        expect(0.25 + mode4Pair.coreTotal + mode4Pair.runtimeWeight + mode4Pair.testAuditWeight).toBeCloseTo(1.0, 6)

        for (let extra = 1; extra <= 10; extra++) {
            const others = Array.from({ length: extra }, (_, i) => `extra-${String(i)}`)
            const alloc = resolveAuditWeightAllocation(['dynamic-test', 'test-audit', ...others])
            expect(alloc.runtimeWeight).toBeGreaterThan(alloc.coreEach)
            expect(alloc.coreEach).toBeGreaterThan(alloc.testAuditWeight)
            expect(alloc.testAuditWeight).toBeGreaterThan(alloc.otherSuppEach)
            expect(
                0.25 + alloc.coreTotal + alloc.runtimeWeight + alloc.testAuditWeight + alloc.otherSuppTotal
            ).toBeCloseTo(1.0, 6)
        }

        // Built-in test-audit path matcher covers code/tests/configs and ignores Markdown & instruction trees
        expect(isDomainRelevantTouch('test-audit', ['*'], 'src/handlers/tools/git.ts', false)).toBe(true)
        expect(isDomainRelevantTouch('test-audit', ['*'], 'tests/e2e/http.spec.ts', false)).toBe(true)
        expect(isDomainRelevantTouch('test-audit', ['*'], 'config/hooks/lib/guard.mjs', false)).toBe(true)
        expect(isDomainRelevantTouch('test-audit', ['*'], 'vitest.config.ts', false)).toBe(true)
        expect(isDomainRelevantTouch('test-audit', ['*'], 'README.md', false)).toBe(false)
        expect(isDomainRelevantTouch('test-audit', ['*'], 'src/vendor/lib/AGENT_README.md', false)).toBe(false)
        expect(isDomainRelevantTouch('test-audit', ['*'], 'src/constants/instructions/git.ts', false)).toBe(false)
        expect(isDomainRelevantTouch('test-audit', ['*'], 'src/constants/server-instructions/core.ts', false)).toBe(false)

        // Batch --query-runs-stdin-json handler reads latest test-audit run & registry metadata
        const tmpDir = path.join(os.tmpdir(), `mj-query-runs-${crypto.randomUUID()}`)
        fs.mkdirSync(tmpDir, { recursive: true })
        const dbFile = path.join(tmpDir, 'q.db')
        const cfgFile = path.join(tmpDir, 'cfg.json')
        try {
            const adapter = new DatabaseAdapter(dbFile)
            try {
                await adapter.initialize()
                adapter.recordAuditRun({
                    workspaceId: 'alpha-repo',
                    projectNumber: 11,
                    auditKind: 'test-audit',
                    tier: 'domain',
                    scopePaths: ['*'],
                    headSha: 'b'.repeat(40),
                    passCount: 2,
                    outcome: 'converged',
                })
            } finally {
                adapter.close()
            }
            fs.writeFileSync(
                cfgFile,
                JSON.stringify({
                    db: dbFile,
                    projectRegistry: {
                        'alpha-repo': { path: tmpDir, project_number: 11, audit_profile: ['doc-audit', 'test-audit'] },
                        'beta-repo': { path: tmpDir, project_number: 12 },
                    },
                }),
                'utf8'
            )
            const res = (await queryAuditRunsFromPayload({
                cwd: tmpDir,
                config_path: cfgFile,
                workspaces: ['alpha-repo', 'beta-repo', 'missing-repo'],
                audit_kind: 'test-audit',
            })) as {
                success: boolean
                workspaces: Record<string, { registered: boolean; latest_run: { head_sha: string } | null }>
            }
            expect(res.success).toBe(true)
            expect(res.workspaces['alpha-repo']?.registered).toBe(true)
            expect(res.workspaces['alpha-repo']?.latest_run?.head_sha).toBe('b'.repeat(40))
            expect(res.workspaces['beta-repo']?.registered).toBe(true)
            expect(res.workspaces['beta-repo']?.latest_run).toBeNull()
            expect(res.workspaces['missing-repo']?.registered).toBe(false)
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
        }
    })

    it('keeps assertAllowedAuditKind in read/write parity with resolveEffectiveAuditProfile (#20512)', () => {
        const cases: Array<{ label: string; audit_profile?: readonly string[] }> = [
            { label: 'omitted profile' },
            { label: 'empty profile', audit_profile: [] },
            { label: 'big-four only', audit_profile: ['security'] },
            { label: 'custom profile', audit_profile: ['doc-audit', 'custom-audit'] },
        ]
        for (const c of cases) {
            const registry = {
                'test-ws': c.audit_profile !== undefined
                    ? { path: '/repo/test-ws', audit_profile: [...c.audit_profile] }
                    : { path: '/repo/test-ws' },
            }
            const effective = resolveEffectiveAuditProfile(c.audit_profile)
            expect(effective.length).toBeGreaterThan(0)
            for (const slug of effective) {
                expect(() => assertAllowedAuditKind(slug, 'test-ws', registry)).not.toThrow()
            }
            expect(() => assertAllowedAuditKind('observability', 'test-ws', registry)).toThrow(/observability-audit/)
            expect(() => assertAllowedAuditKind('doc', 'test-ws', registry)).toThrow(/doc-audit/)
            expect(() => assertAllowedAuditKind('code-quality-audit', 'test-ws', registry)).toThrow(/Did you mean 'code-quality'\?/)
            expect(() => assertAllowedAuditKind('comments-audit', 'test-ws', registry)).toThrow(/Did you mean 'comments'\?/)
            expect(() => assertAllowedAuditKind('performance-audit', 'test-ws', registry)).toThrow(/Did you mean 'performance'\?/)
            expect(() => assertAllowedAuditKind('security-audit', 'test-ws', registry)).toThrow(/Did you mean 'security'\?/)
        }
    })

    it('rejects unsafe paths in recordAuditRunFromPayload and survives throwing destroy() in readBoundedStdin', async () => {
        expect(isSafeCliPath('\\\\server\\share\\db.sqlite')).toBe(false)
        expect(isSafeCliPath('C:\\tmp\\file.db:ads')).toBe(false)
        expect(isSafeCliPath('C:\\tmp\\bad\0path')).toBe(false)
        expect(isSafeCliPath('C:\\tmp\\bad\x07path')).toBe(false)
        expect(isSafeCliPath('C:\\tmp\\bad\npath')).toBe(false)
        expect(isSafeCliPath('C:\\tmp\\bad\x7fpath')).toBe(false)
        expect(isSafeCliPath('\\??\\C:\\tmp\\file.db')).toBe(false)
        expect(isSafeCliPath('/??/tmp/file.db')).toBe(false)
        expect(isSafeCliPath('a'.repeat(4097))).toBe(false)
        expect(isSafeCliPath('C:\\tmp\\safe.db')).toBe(true)

        // Post-walk memoization: a symlinked ancestor must never be masked by a descendant cached as false
        const symTmp = path.join(os.tmpdir(), `mj-sym-cache-${crypto.randomUUID()}`)
        const realParent = path.join(symTmp, 'real')
        const realChild = path.join(realParent, 'child')
        const linkParent = path.join(symTmp, 'link')
        fs.mkdirSync(realChild, { recursive: true })
        try {
            fs.symlinkSync(realParent, linkParent, process.platform === 'win32' ? 'junction' : 'dir')
            const sharedCache = new Map<string, boolean>()
            const targetFile = path.join(linkParent, 'child', 'file.db')
            expect(hasSymlinkAncestorSync(targetFile, sharedCache)).toBe(true)
            expect(sharedCache.get(path.join(linkParent, 'child'))).toBe(true)
            expect(hasSymlinkAncestorSync(targetFile, sharedCache)).toBe(true)
            expect(hasSymlinkAncestorSync(path.join(realChild, 'file.db'), sharedCache)).toBe(false)
            expect(sharedCache.get(realChild)).toBe(false)
        } finally {
            fs.rmSync(symTmp, { recursive: true, force: true })
        }

        await expect(
            recordAuditRunFromPayload({ cwd: '\\\\server\\share\\repo' })
        ).resolves.toMatchObject({
            success: false,
            code: 'VALIDATION_ERROR',
            error: expect.stringMatching(/unsafe cwd/i),
        })
        await expect(
            recordAuditRunFromPayload({ config_path: 'C:\\tmp\\cfg.json:stream' })
        ).resolves.toMatchObject({
            success: false,
            code: 'VALIDATION_ERROR',
            error: expect.stringMatching(/unsafe config_path/i),
        })
        await expect(
            recordAuditRunFromPayload({ configPath: `C:\\tmp\\${'a'.repeat(4097)}.json` })
        ).resolves.toMatchObject({
            success: false,
            code: 'VALIDATION_ERROR',
            error: expect.stringMatching(/unsafe configPath/i),
        })

        const prevDbPath = process.env['DB_PATH']
        process.env['DB_PATH'] = 'C:\\tmp\\bad\0.db'
        try {
            await expect(recordAuditRunFromPayload({})).resolves.toMatchObject({
                success: false,
                code: 'VALIDATION_ERROR',
                error: expect.stringMatching(/Unsafe database path rejected/i),
            })
        } finally {
            if (prevDbPath === undefined) delete process.env['DB_PATH']
            else process.env['DB_PATH'] = prevDbPath
        }

        const emitter = new EventEmitter()
        Object.assign(emitter, {
            destroy: () => {
                throw new Error('destroy boom')
            },
        })
        const promise = readBoundedStdin({
            stream: emitter as unknown as NodeJS.ReadableStream,
            maxBytes: 4,
        })
        emitter.emit('data', Buffer.from('123456'))
        await expect(promise).rejects.toThrow(/exceeds 4-byte cap/i)
    })

    it('exempts macOS root OS symlinks (/var, /tmp, /etc) in hasSymlinkAncestorSync only on darwin', async () => {
        const actualFs = await vi.importActual<typeof fs>('node:fs')
        const actualPath = await vi.importActual<typeof path>('node:path')
        const platformSpy = vi.spyOn(process, 'platform', 'get')
        try {
            vi.resetModules()
            vi.doMock('node:path', () => ({
                ...actualPath,
                default: {
                    ...actualPath.default,
                    resolve: (...segs: string[]) => actualPath.posix.resolve(...segs),
                    dirname: (p: string) => actualPath.posix.dirname(p),
                },
                resolve: (...segs: string[]) => actualPath.posix.resolve(...segs),
                dirname: (p: string) => actualPath.posix.dirname(p),
            }))
            vi.doMock('node:fs', () => ({
                ...actualFs,
                lstatSync: (target: fs.PathLike) => {
                    const p = String(target)
                    if (p === '/var' || p === '/var/folders/evil') {
                        return {
                            isSymbolicLink: () => true,
                            isDirectory: () => false,
                        } as fs.Stats
                    }
                    return {
                        isSymbolicLink: () => false,
                        isDirectory: () => true,
                    } as fs.Stats
                },
            }))

            const { hasSymlinkAncestorSync: mockedHasSymlinkAncestorSync } = await import(
                '../../src/cli/commands/audit-trust-env.js'
            )

            platformSpy.mockReturnValue('darwin')
            expect(mockedHasSymlinkAncestorSync('/var/folders/x/file.db')).toBe(false)
            expect(mockedHasSymlinkAncestorSync('/var/folders/evil/file.db')).toBe(true)

            platformSpy.mockReturnValue('linux')
            expect(mockedHasSymlinkAncestorSync('/var/folders/x/file.db')).toBe(true)
        } finally {
            platformSpy.mockRestore()
            vi.doUnmock('node:fs')
            vi.doUnmock('node:path')
            vi.resetModules()
        }
    })

    it('fails closed on corrupt non-explicit MEMORY_JOURNAL_CONFIG across query, record, and probe', async () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mj-corrupt-cfg-'))
        const corruptCfg = path.join(tmpDir, 'memory-journal.config.json')
        fs.writeFileSync(corruptCfg, '{invalid json', 'utf-8')
        const prevCfg = process.env['MEMORY_JOURNAL_CONFIG']
        const prevDb = process.env['DB_PATH']
        const prevReg = process.env['PROJECT_REGISTRY']
        process.env['MEMORY_JOURNAL_CONFIG'] = corruptCfg
        delete process.env['DB_PATH']
        process.env['PROJECT_REGISTRY'] = JSON.stringify({
            'my-ws': { path: tmpDir, project_number: 1 },
        })
        try {
            await expect(
                queryAuditRunsFromPayload({ cwd: tmpDir, workspaces: ['my-ws'] })
            ).resolves.toMatchObject({
                success: false,
                code: 'VALIDATION_ERROR',
                error: expect.stringMatching(/Failed to read config file/i),
            })

            await expect(recordAuditRunFromPayload({ cwd: tmpDir })).resolves.toMatchObject({
                success: false,
                code: 'VALIDATION_ERROR',
                error: expect.stringMatching(/Failed to read config file/i),
            })

            await expect(
                resolveStagedAuditTrustInProcess({ cwd: tmpDir, stagedPaths: ['src/foo.ts'] })
            ).resolves.toMatchObject({
                mode: 'fallback',
            })
        } finally {
            if (prevCfg === undefined) delete process.env['MEMORY_JOURNAL_CONFIG']
            else process.env['MEMORY_JOURNAL_CONFIG'] = prevCfg
            if (prevDb === undefined) delete process.env['DB_PATH']
            else process.env['DB_PATH'] = prevDb
            if (prevReg === undefined) delete process.env['PROJECT_REGISTRY']
            else process.env['PROJECT_REGISTRY'] = prevReg
            fs.rmSync(tmpDir, { recursive: true, force: true })
        }
    })

    it('normalizes audit projectRegistry strictly (drops invalid profile/matchers and non-positive project_number)', () => {
        const reg = normalizeAuditProjectRegistry({
            valid: { path: '/repo/valid', project_number: 5, audit_profile: ['doc-audit'] },
            badProjNum: { path: '/repo/num', project_number: -1 },
            floatProjNum: { path: '/repo/float', project_number: 1.5 },
            badProfile: { path: '/repo/prof', project_number: 2, audit_profile: [] },
            badMatchers: { path: '/repo/match', project_number: 3, audit_matchers: { security: ['src/'] } },
        })
        expect(reg).toBeDefined()
        expect(reg?.['valid']).toEqual({ path: '/repo/valid', project_number: 5, audit_profile: ['doc-audit'] })
        expect(reg?.['badProjNum']).toBeUndefined()
        expect(reg?.['floatProjNum']).toBeUndefined()
        expect(reg?.['badProfile']).toBeUndefined()
        expect(reg?.['badMatchers']).toBeUndefined()

        const stored = extractStoredProjectRegistry({
            valid: { path: '/repo/valid', project_number: 5, audit_profile: ['doc-audit'] },
            badProjNum: { path: '/repo/num', project_number: -1 },
            floatProjNum: { path: '/repo/float', project_number: 1.5 },
        })
        expect(stored['valid']).toEqual({ path: '/repo/valid', project_number: 5, audit_profile: ['doc-audit'] })
        expect(stored['badProjNum']).toBeUndefined()
        expect(stored['floatProjNum']).toBeUndefined()
    })

    it('resolves relative explicit config_path against payload cwd instead of process.cwd()', async () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mj-rel-cfg-'))
        const relCfg = 'local-corrupt.config.json'
        const absCfg = path.join(tmpDir, relCfg)
        fs.writeFileSync(absCfg, '{not json', 'utf-8')
        try {
            await expect(
                queryAuditRunsFromPayload({ cwd: tmpDir, config_path: relCfg, workspaces: ['my-ws'] })
            ).resolves.toMatchObject({
                success: false,
                code: 'VALIDATION_ERROR',
                error: expect.stringMatching(/Failed to read config file.*invalid JSON/i),
            })

            await expect(
                recordAuditRunFromPayload({ cwd: tmpDir, config_path: relCfg })
            ).resolves.toMatchObject({
                success: false,
                code: 'VALIDATION_ERROR',
                error: expect.stringMatching(/Failed to read config file.*invalid JSON/i),
            })

            await expect(
                resolveStagedAuditTrustInProcess({ cwd: tmpDir, configPath: relCfg, stagedPaths: ['src/a.ts'] })
            ).resolves.toMatchObject({ mode: 'fallback' })

            await expect(
                queryAuditRunsFromPayload({ cwd: tmpDir, config_path: 'missing.config.json', workspaces: ['my-ws'] })
            ).resolves.toMatchObject({
                success: false,
                code: 'VALIDATION_ERROR',
                error: expect.stringMatching(/Config file not found/i),
            })

            await expect(
                recordAuditRunFromPayload({ cwd: tmpDir, config_path: 'missing.config.json' })
            ).resolves.toMatchObject({
                success: false,
                code: 'VALIDATION_ERROR',
                error: expect.stringMatching(/Config file not found/i),
            })

            await expect(
                resolveStagedAuditTrustInProcess({ cwd: tmpDir, configPath: 'missing.config.json', stagedPaths: ['src/a.ts'] })
            ).resolves.toMatchObject({ mode: 'fallback' })
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true })
        }
    })

    it('rejects non-ISO, rollover calendar, and control-char audited_at values fail-closed', () => {
        const base = {
            workspace_id: 'memory-journal-mcp',
            project_number: 5,
            audit_kind: 'code-quality',
            scope_paths: ['src/index.ts'],
            head_sha: 'a'.repeat(40),
            pass_count: 1,
            outcome: 'passed',
        }
        expect(() => parseRecordAuditRunInput({ ...base, audited_at: '1' })).toThrow(/ISO-8601/i)
        expect(() => parseRecordAuditRunInput({ ...base, audited_at: '2026-02-31' })).toThrow(/ISO-8601/i)
        expect(() => parseRecordAuditRunInput({ ...base, audited_at: '2026-12-22T00:00:00Z\n' })).toThrow(/ISO-8601/i)
        const ok = parseRecordAuditRunInput({ ...base, audited_at: ' 2026-12-22T05:00:00Z ' })
        expect(ok.auditedAt).toBe('2026-12-22T05:00:00.000Z')
    })

    it('accepts semantically identical open_counts/openCounts aliases regardless of key order or medium alias', () => {
        const base = {
            workspace_id: 'memory-journal-mcp',
            project_number: 5,
            audit_kind: 'code-quality',
            scope_paths: ['src/index.ts'],
            head_sha: 'a'.repeat(40),
            pass_count: 1,
            outcome: 'findings_open',
        }
        const ok = parseRecordAuditRunInput({
            ...base,
            open_counts: { low: 1, moderate: 2, high: 0, critical: 0 },
            openCounts: { critical: 0, high: 0, medium: 2, low: 1 },
        })
        expect(ok.openCounts).toEqual({ critical: 0, high: 0, moderate: 2, low: 1 })
        expect(() =>
            parseRecordAuditRunInput({
                ...base,
                open_counts: { moderate: 2 },
                openCounts: { medium: 3 },
            })
        ).toThrow(/Conflicting values/i)
    })

    it('returns truncated: true in walkTrackedPathAndTouches when an earlier commit is truncated (L1)', () => {
        const snapshot: GitAncestrySnapshot = {
            headSha: 'a'.repeat(40),
            commits: [
                {
                    sha: 'a'.repeat(40),
                    subject: 'feat: huge commit',
                    nonSemantic: false,
                    files: [{ status: 'M', file: 'src/other.ts' }],
                    isFilesTruncated: true,
                },
                {
                    sha: 'b'.repeat(40),
                    subject: 'feat: baseline',
                    nonSemantic: false,
                    files: [{ status: 'M', file: 'src/target.ts' }],
                    isFilesTruncated: false,
                },
            ],
            shaToIndex: new Map([
                ['a'.repeat(40), 0],
                ['b'.repeat(40), 1],
            ]),
            treeBySha: new Map(),
            truncated: true,
        }
        const index = buildAncestryIndex(snapshot.commits, [
            {
                id: 1,
                workspaceId: 'memory-journal-mcp',
                projectNumber: 5,
                auditKind: 'code-quality',
                tier: 'core',
                scopePaths: ['src/target.ts'],
                headSha: 'b'.repeat(40),
                passCount: 1,
                outcome: 'passed',
                openCounts: { critical: 0, high: 0, moderate: 0, low: 0 },
                fixedCounts: { critical: 0, high: 0, moderate: 0, low: 0 },
                entryId: null,
                model: null,
                auditedAt: '2026-12-24T00:00:00.000Z',
            },
        ])
        const res = walkTrackedPathAndTouches('src/target.ts', 1, snapshot, new Set(), index)
        expect(res.truncated).toBe(true)
    })

    it('rejects control-char and oversized raw fields before trimming in queryAuditRunsFromPayload (M3/M4)', async () => {
        const tmpDir = path.join(os.tmpdir(), `mj-query-ctrl-${crypto.randomUUID()}`)
        fs.mkdirSync(tmpDir, { recursive: true })
        const dbFile = path.join(tmpDir, 'q.db')
        const cfgFile = path.join(tmpDir, 'cfg.json')
        try {
            const adapter = new DatabaseAdapter(dbFile)
            try {
                await adapter.initialize()
            } finally {
                adapter.close()
            }
            fs.writeFileSync(cfgFile, JSON.stringify({ db: dbFile, projectRegistry: {} }), 'utf8')
            const badCwd = (await queryAuditRunsFromPayload({ cwd: `\n${tmpDir}\r`, config_path: cfgFile })) as { success: boolean }
            expect(badCwd.success).toBe(false)
            const badCfg = (await queryAuditRunsFromPayload({ cwd: tmpDir, config_path: `\t${cfgFile}\n` })) as { success: boolean }
            expect(badCfg.success).toBe(false)
            const badKind = (await queryAuditRunsFromPayload({ cwd: tmpDir, config_path: cfgFile, audit_kind: '\ntest-audit\r' })) as { success: boolean }
            expect(badKind.success).toBe(false)
            const badWs = (await queryAuditRunsFromPayload({ cwd: tmpDir, config_path: cfgFile, workspaces: ['\nmy-repo\r'] })) as { success: boolean }
            expect(badWs.success).toBe(false)

            // M4: control-char-only config.db must fail closed instead of falling through to dbPath
            const badDbCfg = path.join(tmpDir, 'bad-db.json')
            fs.writeFileSync(badDbCfg, JSON.stringify({ db: '\n\r', dbPath: dbFile, projectRegistry: {} }), 'utf8')
            const badDbRes = (await queryAuditRunsFromPayload({ cwd: tmpDir, config_path: badDbCfg })) as { success: boolean }
            expect(badDbRes.success).toBe(false)
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
        }
    })

    it('slices full FIELD_SEPARATOR on commit subjects and keeps narrow cat-file fast path active when an older commit is truncated', async () => {
        const tmpRepo = path.join(os.tmpdir(), `mj-audit-narrow-${crypto.randomUUID()}`)
        fs.mkdirSync(tmpRepo, { recursive: true })
        try {
            const git = (args: string[]) =>
                execFileSync('git', args, {
                    cwd: tmpRepo,
                    encoding: 'utf8',
                    env: {
                        ...process.env,
                        GIT_AUTHOR_NAME: 'Test',
                        GIT_AUTHOR_EMAIL: 'test@example.com',
                        GIT_COMMITTER_NAME: 'Test',
                        GIT_COMMITTER_EMAIL: 'test@example.com',
                    },
                }).trim()
            git(['init', '-b', 'main'])
            fs.writeFileSync(path.join(tmpRepo, 'a.ts'), 'export const a = 1\n', 'utf8')
            git(['add', 'a.ts'])
            git(['commit', '-m', 'feat(core): initial commit'])
            const sha1 = git(['rev-parse', 'HEAD'])

            fs.writeFileSync(path.join(tmpRepo, 'README.md'), '# Docs\n', 'utf8')
            git(['add', 'README.md'])
            git(['commit', '-m', 'docs(readme): update notes'])
            const sha2 = git(['rev-parse', 'HEAD'])

            const snap = await buildGitAncestrySnapshotAsync(tmpRepo, [
                {
                    id: 1,
                    workspaceId: 'tmp',
                    projectNumber: 1,
                    auditKind: 'code-quality',
                    tier: 'core',
                    scopePaths: ['a.ts'],
                    headSha: sha1,
                    passCount: 1,
                    outcome: 'passed',
                    openCounts: { critical: 0, high: 0, moderate: 0, low: 0 },
                    fixedCounts: null,
                    entryId: null,
                    model: null,
                    auditedAt: '2026-12-24T00:00:00.000Z',
                },
            ])
            const headCommit = snap.commits.find((c) => c.sha === sha2)
            expect(headCommit?.subject).toBe('docs(readme): update notes')
            expect(headCommit?.nonSemantic).toBe(true)

            const fallbackSpy = vi.fn(async () => undefined)
            const treeBySha = new Map<string, ReadonlySet<string>>([[sha2, new Set(['a.ts', 'README.md'])]])
            await populateSnapshotTreesAsync({
                cwd: tmpRepo,
                headSha: sha2,
                commits: [
                    { sha: sha2, subject: 'docs(readme): update notes', nonSemantic: true, files: [], isFilesTruncated: false },
                    { sha: sha1, subject: 'feat(core): bulk commit', nonSemantic: false, files: [], isFilesTruncated: true },
                ],
                coldShas: [sha1],
                treeBySha,
                queryPaths: ['a.ts'],
                readGitTreeFilesAtShaAsync: async () => new Set(['a.ts', 'README.md']),
                populateTreeBatchesAsync: fallbackSpy,
            })
            expect(fallbackSpy).not.toHaveBeenCalled()
            expect(treeBySha.get(sha1)?.has('a.ts')).toBe(true)
        } finally {
            fs.rmSync(tmpRepo, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
        }
    })

    it('filters narrow-scope runs when full_scope_only is true in queryAuditRunsFromPayload', async () => {
        const tmpDir = path.join(os.tmpdir(), `mj-query-fullscope-${crypto.randomUUID()}`)
        fs.mkdirSync(tmpDir, { recursive: true })
        const dbFile = path.join(tmpDir, 'q.db')
        const cfgFile = path.join(tmpDir, 'cfg.json')
        try {
            const adapter = new DatabaseAdapter(dbFile)
            try {
                await adapter.initialize()
                adapter.recordAuditRun({
                    workspaceId: 'std-repo',
                    projectNumber: 1,
                    auditKind: 'test-audit',
                    tier: 'domain',
                    scopePaths: ['*'],
                    headSha: '1111111111111111111111111111111111111111',
                    passCount: 1,
                    outcome: 'passed',
                    openCounts: { critical: 0, high: 0, moderate: 0, low: 0 },
                })
                adapter.recordAuditRun({
                    workspaceId: 'std-repo',
                    projectNumber: 1,
                    auditKind: 'test-audit',
                    tier: 'domain',
                    scopePaths: ['tests/narrow.test.ts'],
                    headSha: '2222222222222222222222222222222222222222',
                    passCount: 1,
                    outcome: 'passed',
                    openCounts: { critical: 0, high: 0, moderate: 0, low: 0 },
                })
                adapter.recordAuditRun({
                    workspaceId: 'hooks-repo',
                    projectNumber: 2,
                    auditKind: 'test-audit',
                    tier: 'domain',
                    scopePaths: ['config/hooks'],
                    headSha: '3333333333333333333333333333333333333333',
                    passCount: 1,
                    outcome: 'passed',
                    openCounts: { critical: 0, high: 0, moderate: 0, low: 0 },
                })
                adapter.recordAuditRun({
                    workspaceId: 'hooks-repo',
                    projectNumber: 2,
                    auditKind: 'test-audit',
                    tier: 'domain',
                    scopePaths: ['config/hooks/lib/narrow.mjs'],
                    headSha: '4444444444444444444444444444444444444444',
                    passCount: 1,
                    outcome: 'passed',
                    openCounts: { critical: 0, high: 0, moderate: 0, low: 0 },
                })
            } finally {
                adapter.close()
            }
            fs.writeFileSync(
                cfgFile,
                JSON.stringify({
                    db: dbFile,
                    projectRegistry: {
                        'std-repo': { project_number: 1, path: tmpDir, audit_profile: ['test-audit'] },
                        'hooks-repo': {
                            project_number: 2,
                            path: tmpDir,
                            audit_profile: ['test-audit'],
                            audit_matchers: { 'test-audit': ['config/hooks'] },
                        },
                    },
                }),
                'utf8'
            )

            const unfiltered = (await queryAuditRunsFromPayload({
                cwd: tmpDir,
                config_path: cfgFile,
                workspaces: ['std-repo', 'hooks-repo'],
                audit_kind: 'test-audit',
            })) as {
                success: boolean
                workspaces: Record<string, { latest_run: { head_sha: string } | null }>
            }
            expect(unfiltered.success).toBe(true)
            expect(unfiltered.workspaces['std-repo']?.latest_run?.head_sha).toBe(
                '2222222222222222222222222222222222222222'
            )
            expect(unfiltered.workspaces['hooks-repo']?.latest_run?.head_sha).toBe(
                '4444444444444444444444444444444444444444'
            )

            const filtered = (await queryAuditRunsFromPayload({
                cwd: tmpDir,
                config_path: cfgFile,
                workspaces: ['std-repo', 'hooks-repo'],
                audit_kind: 'test-audit',
                full_scope_only: true,
            })) as {
                success: boolean
                workspaces: Record<string, { latest_run: { head_sha: string } | null }>
            }
            expect(filtered.success).toBe(true)
            expect(filtered.workspaces['std-repo']?.latest_run?.head_sha).toBe(
                '1111111111111111111111111111111111111111'
            )
            expect(filtered.workspaces['hooks-repo']?.latest_run?.head_sha).toBe(
                '3333333333333333333333333333333333333333'
            )

            const conflict = (await queryAuditRunsFromPayload({
                cwd: tmpDir,
                config_path: cfgFile,
                workspaces: ['std-repo'],
                full_scope_only: true,
                fullScopeOnly: false,
            })) as { success: boolean; code?: string; error?: string }
            expect(conflict.success).toBe(false)
            expect(conflict.code).toBe('VALIDATION_ERROR')
            expect(conflict.error).toMatch(/Conflicting full_scope_only/i)

            const badType = (await queryAuditRunsFromPayload({
                cwd: tmpDir,
                config_path: cfgFile,
                workspaces: ['std-repo'],
                full_scope_only: 'true',
            })) as { success: boolean; code?: string }
            expect(badType.success).toBe(false)
            expect(badType.code).toBe('VALIDATION_ERROR')

            const camelFiltered = (await queryAuditRunsFromPayload({
                cwd: tmpDir,
                config_path: cfgFile,
                workspaces: ['std-repo'],
                audit_kind: 'test-audit',
                fullScopeOnly: true,
            })) as {
                success: boolean
                workspaces: Record<string, { latest_run: { head_sha: string } | null }>
            }
            expect(camelFiltered.success).toBe(true)
            expect(camelFiltered.workspaces['std-repo']?.latest_run?.head_sha).toBe(
                '1111111111111111111111111111111111111111'
            )

            // Verify malformed scope_paths_json does not crash full_scope_only queries and parent prefix covers descendants
            const adapter2 = new DatabaseAdapter(dbFile)
            try {
                await adapter2.initialize()
                const native = adapter2.getNativeDb?.()
                native?.prepare(
                    `INSERT INTO audit_runs (workspace_id, project_number, audit_kind, tier, scope_paths_json, head_sha, pass_count, outcome, open_critical, open_high, open_moderate, open_low, audited_at)
                     VALUES ('std-repo', 1, 'test-audit', 'domain', '{malformed', '5555555555555555555555555555555555555555', 1, 'passed', 0, 0, 0, 0, '2099-01-01T00:00:00.000Z')`
                ).run()
                const res = adapter2.getLatestAuditRunsByWorkspaces('test-audit', ['std-repo', 'hooks-repo'], {
                    fullScopeOnly: true,
                    workspaceFullScopes: new Map([['hooks-repo', ['config\\hooks\\lib\\']]]),
                })
                expect(res.get('std-repo')?.headSha).toBe('1111111111111111111111111111111111111111')
                expect(res.get('hooks-repo')?.headSha).toBe('3333333333333333333333333333333333333333')
            } finally {
                adapter2.close()
            }
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
        }
    })

    it('gates audit-trust alias promotion on agentHealing and rejects short aliases on direct MCP', () => {
        const registry = { 'test-ws': { path: '/tmp/test-ws', project_number: 1 } }
        const baseRecord = {
            workspace_id: 'test-ws',
            project_number: 1,
            audit_kind: 'security',
            scope_paths: ['src/index.ts'],
            head_sha: 'a'.repeat(40),
            pass_count: 1,
            outcome: 'passed',
        }

        // Short aliases (kind, sha, commit, passes) must always be rejected on direct MCP .strict()
        expect(() => parseRecordAuditRunInput({ ...baseRecord, kind: 'security' }, registry)).toThrow()
        expect(() => parseRecordAuditRunInput({ ...baseRecord, sha: 'a'.repeat(40) }, registry)).toThrow()
        expect(() => parseRecordAuditRunInput({ ...baseRecord, commit: 'a'.repeat(40) }, registry)).toThrow()
        expect(() => parseRecordAuditRunInput({ ...baseRecord, passes: 1 }, registry)).toThrow()
        expect(normalizeAuditReadAliases({ workspace_id: 'test-ws', kind: 'security' }, registry)).toHaveProperty('kind')

        // Default healing accepts documented camelCase/healer aliases
        const healedRecord = parseRecordAuditRunInput(
            {
                workspaceId: 'test-ws',
                projectNumber: 1,
                auditKind: 'security',
                scopePaths: ['src/index.ts'],
                headSha: 'a'.repeat(40),
                passCount: 1,
                outcome: 'passed',
                open_counts: { critical: 0, high: 0, medium: 0, low: 0 },
                modelId: 'Test Model',
            },
            registry
        )
        expect(healedRecord.workspaceId).toBe('test-ws')
        expect(healedRecord.model).toBe('Test Model')
        const healedRead = normalizeAuditReadAliases(
            { repo: 'test-ws', auditKind: 'security', modelId: 'Test Model' },
            registry
        )
        expect(healedRead).toMatchObject({ workspace_id: 'test-ws', audit_kind: 'security', model: 'Test Model' })

        // --no-agent-healing (agentHealing: false) disables alias promotion so strict schemas reject aliases
        requestContextStorage.run({ agentHealing: false }, () => {
            expect(() => parseRecordAuditRunInput({ ...baseRecord, workspaceId: 'test-ws' }, registry)).toThrow()
            expect(() => parseRecordAuditRunInput({ ...baseRecord, auditKind: 'security' }, registry)).toThrow()
            expect(() => parseRecordAuditRunInput({ ...baseRecord, headSha: 'a'.repeat(40) }, registry)).toThrow()
            expect(() => parseRecordAuditRunInput({ ...baseRecord, passCount: 1 }, registry)).toThrow()
            expect(() =>
                parseRecordAuditRunInput({ ...baseRecord, scopePaths: ['src/index.ts'] }, registry)
            ).toThrow()
            expect(() =>
                parseRecordAuditRunInput({ ...baseRecord, open_counts: { medium: 0 } }, registry)
            ).toThrow()
            expect(() => parseRecordAuditRunInput({ ...baseRecord, modelId: 'Test Model' }, registry)).toThrow()

            const unhealedRead = normalizeAuditReadAliases(
                { repo: 'test-ws', auditKind: 'security', modelId: 'Test Model' },
                registry
            )
            expect(unhealedRead).toHaveProperty('repo')
            expect(unhealedRead).toHaveProperty('auditKind')
            expect(unhealedRead).toHaveProperty('modelId')
            expect(unhealedRead).not.toHaveProperty('workspace_id')
        })
    })

    it('rejects prototype keys in parseAuditProfileArray and invalid passCount in assertMonotonicOutcomeCounts', () => {
        expect(parseAuditProfileArray(['constructor'])).toBeUndefined()
        expect(parseAuditProfileArray(['prototype'])).toBeUndefined()
        expect(parseAuditProfileArray(['doc-audit', 'prototype'])).toBeUndefined()
        expect(parseAuditProfileArray(['doc-audit'])).toEqual(['doc-audit'])

        const zeroOpen = { critical: 0, high: 0, moderate: 0, low: 0 }
        const oneOpen = { critical: 0, high: 0, moderate: 0, low: 1 }
        for (const badPass of [0, -1, 1.5, Number.NaN]) {
            expect(() => assertMonotonicOutcomeCounts('passed', badPass, zeroOpen)).toThrow(
                /positive safe integer/i
            )
            expect(() => assertMonotonicOutcomeCounts('findings_open', badPass, oneOpen)).toThrow(
                /positive safe integer/i
            )
        }
        expect(() =>
            assertMonotonicOutcomeCounts('passed', 1, { critical: 1, high: -1, moderate: 0, low: 0 })
        ).toThrow(/non-negative safe integer/i)
    })

    it('supports head_sha exact/prefix filter and agentHealing-gated headSha alias on list_audit_runs', async () => {
        const shaA = 'a1b2c3d4' + '0'.repeat(32)
        const shaB = 'f9e8d7c6' + '1'.repeat(32)
        const captured: Array<Record<string, unknown>> = []
        const mockDb = {
            listAuditRuns: (opts: Record<string, unknown>) => {
                captured.push(opts)
                const all = [
                    {
                        id: 1,
                        workspaceId: 'test-ws',
                        projectNumber: 999,
                        auditKind: 'code-quality',
                        tier: 'core' as const,
                        scopePaths: ['src/a.ts'],
                        headSha: shaA,
                        passCount: 1,
                        outcome: 'passed' as const,
                        openCounts: { critical: 0, high: 0, moderate: 0, low: 0 },
                        fixedCounts: null,
                        entryId: null,
                        model: null,
                        auditedAt: '2026-12-25T00:00:00.000Z',
                    },
                    {
                        id: 2,
                        workspaceId: 'test-ws',
                        projectNumber: 999,
                        auditKind: 'security',
                        tier: 'core' as const,
                        scopePaths: ['src/b.ts'],
                        headSha: shaB,
                        passCount: 1,
                        outcome: 'passed' as const,
                        openCounts: { critical: 0, high: 0, moderate: 0, low: 0 },
                        fixedCounts: null,
                        entryId: null,
                        model: null,
                        auditedAt: '2026-12-25T00:00:00.000Z',
                    },
                ]
                const sha = typeof opts['headSha'] === 'string' ? opts['headSha'] : undefined
                const runs = sha ? all.filter((r) => r.headSha.startsWith(sha)) : all
                return { runs, total: runs.length }
            },
        }
        const tools = getGitTools({
            db: mockDb as unknown as Parameters<typeof getGitTools>[0]['db'],
            config: { projectRegistry: { 'test-ws': { project_number: 999 } } },
        })
        const listTool = tools.find((t) => t.name === 'list_audit_runs')!

        const exactRes = (await listTool.handler({
            workspace_id: 'test-ws',
            project_number: 999,
            head_sha: shaA.toUpperCase(),
        })) as { success: boolean; total: number }
        expect(exactRes.success).toBe(true)
        expect(exactRes.total).toBe(1)
        expect(captured.at(-1)?.['headSha']).toBe(shaA)

        const prefixRes = (await listTool.handler({
            workspace_id: 'test-ws',
            project_number: 999,
            head_sha: 'a1b2c3d',
        })) as { success: boolean; total: number }
        expect(prefixRes.success).toBe(true)
        expect(prefixRes.total).toBe(1)

        const aliasRes = (await listTool.handler({
            workspace_id: 'test-ws',
            project_number: 999,
            headSha: 'f9e8d7c',
        })) as { success: boolean; total: number }
        expect(aliasRes.success).toBe(true)
        expect(aliasRes.total).toBe(1)

        const conflictRes = (await listTool.handler({
            workspace_id: 'test-ws',
            project_number: 999,
            head_sha: shaA,
            headSha: shaB,
        })) as { success: boolean; code?: string }
        expect(conflictRes.success).toBe(false)
        expect(conflictRes.code).toBe('VALIDATION_ERROR')

        const badShaRes = (await listTool.handler({
            workspace_id: 'test-ws',
            project_number: 999,
            head_sha: 'not-a-sha',
        })) as { success: boolean; code?: string }
        expect(badShaRes.success).toBe(false)
        expect(badShaRes.code).toBe('VALIDATION_ERROR')

        const shortShaRes = (await listTool.handler({
            workspace_id: 'test-ws',
            project_number: 999,
            head_sha: 'abc',
        })) as { success: boolean; code?: string }
        expect(shortShaRes.success).toBe(false)
        expect(shortShaRes.code).toBe('VALIDATION_ERROR')

        await requestContextStorage.run({ agentHealing: false }, async () => {
            const unhealed = (await listTool.handler({
                workspace_id: 'test-ws',
                project_number: 999,
                headSha: 'a1b2c3d',
            })) as { success: boolean; code?: string }
            expect(unhealed.success).toBe(false)
            expect(unhealed.code).toBe('VALIDATION_ERROR')
        })
    })

    it('rejects trailing-slash wildcard */ in normalizeAuditRepoPath and falls back on non-ENOENT HEAD probe errors', async () => {
        expect(() => normalizeAuditRepoPath('*/', false)).toThrow(/Invalid audit path/)
        expect(() => normalizeAuditRepoPath('*/', true)).toThrow(/Invalid audit path/)
        expect(normalizeAuditRepoPath('*', true)).toBe('*')

        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mj-head-err-'))
        try {
            fs.mkdirSync(path.join(dir, '.git', 'HEAD'), { recursive: true })
            expect(await readLooseGitHeadOidAsync(dir)).toBe('')
        } finally {
            fs.rmSync(dir, { recursive: true, force: true })
        }
    })

    it('uses narrow batch check without full-tree fallback when queryPaths are absent from HEAD', async () => {
        const readGitTreeFilesAtShaAsync = vi.fn().mockResolvedValue(new Set(['src/existing.ts']))
        const populateTreeBatchesAsync = vi.fn().mockResolvedValue(undefined)
        const treeBySha = new Map<string, ReadonlySet<string>>()
        await populateSnapshotTreesAsync({
            cwd: process.cwd(),
            headSha: 'a'.repeat(40),
            commits: [],
            coldShas: ['a'.repeat(40), 'b'.repeat(40)],
            treeBySha,
            queryPaths: ['src/new-untracked-file.ts'],
            readGitTreeFilesAtShaAsync,
            populateTreeBatchesAsync,
        })
        expect(readGitTreeFilesAtShaAsync).toHaveBeenCalledTimes(1)
        expect(populateTreeBatchesAsync).not.toHaveBeenCalled()
        expect(treeBySha.get('b'.repeat(40))).toEqual(new Set())
    })

    it('hasSymlinkAncestorSync fails closed when an ancestor is a regular file (ENOTDIR)', () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mj-lstat-enotdir-'))
        try {
            const regularFile = path.join(dir, 'not-a-dir')
            fs.writeFileSync(regularFile, 'x', 'utf-8')
            const impossibleChild = path.join(regularFile, 'nested', 'config.json')
            const cache = new Map<string, boolean>()
            expect(hasSymlinkAncestorSync(impossibleChild, cache)).toBe(true)
        } finally {
            fs.rmSync(dir, { recursive: true, force: true })
        }
    })

    it('fails closed when canonical audit_kind or head_sha is paired with a control-char-tainted alias', () => {
        const validSha = 'a'.repeat(40)
        expect(() =>
            parseRecordAuditRunInput({
                workspace_id: 'memory-journal-mcp',
                project_number: 5,
                audit_kind: 'security',
                auditKind: 'security\n',
                scope_paths: ['src/a.ts'],
                head_sha: validSha,
                pass_count: 1,
                outcome: 'passed',
            })
        ).toThrow()

        expect(() =>
            parseRecordAuditRunInput({
                workspace_id: 'memory-journal-mcp',
                project_number: 5,
                audit_kind: 'security',
                scope_paths: ['src/a.ts'],
                head_sha: validSha,
                headSha: `${validSha}\t`,
                pass_count: 1,
                outcome: 'passed',
            })
        ).toThrow()

        expect(() =>
            normalizeAuditReadAliases({
                audit_kind: 'security',
                auditKind: 'security\n',
            })
        ).toThrow(/Conflicting values/)

        expect(() =>
            normalizeAuditReadAliases({
                head_sha: validSha,
                headSha: `${validSha}\t`,
            })
        ).toThrow(/Conflicting values/)
    })

    it('reuses warm IMMUTABLE_TREE_CACHE entries on narrow queryPaths calls both with and without ceilingDir', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mj-tree-cache-'))
        try {
            const repoDir = path.join(dir, 'repo')
            fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true })
            gitExec(repoDir, ['init'])
            gitExec(repoDir, ['config', 'user.email', 'test@example.com'])
            gitExec(repoDir, ['config', 'user.name', 'Test User'])
            fs.writeFileSync(path.join(repoDir, 'src', 'a.ts'), 'export const a = 1\n', 'utf-8')
            gitExec(repoDir, ['add', 'src/a.ts'])
            gitExec(repoDir, ['commit', '-m', 'feat: initial'])
            const headSha = gitExec(repoDir, ['rev-parse', 'HEAD'])
            const dummyRuns = [{ headSha }]

            // Without ceilingDir: warm full-tree load then narrow queryPaths hit
            const fullNoCeiling = await buildGitAncestrySnapshotAsync(repoDir, dummyRuns, 10)
            const warmNoCeiling = await buildGitAncestrySnapshotAsync(
                repoDir,
                dummyRuns,
                10,
                ['src/a.ts']
            )
            expect(fullNoCeiling.headSha).toBe(headSha)
            expect(warmNoCeiling.treeBySha.get(headSha)).toBe(fullNoCeiling.treeBySha.get(headSha))

            // With ceilingDir: warm full-tree load then narrow queryPaths hit
            const fullWithCeiling = await buildGitAncestrySnapshotAsync(
                repoDir,
                dummyRuns,
                10,
                undefined,
                dir
            )
            const warmWithCeiling = await buildGitAncestrySnapshotAsync(
                repoDir,
                dummyRuns,
                10,
                ['src/a.ts'],
                dir
            )
            expect(warmWithCeiling.treeBySha.get(headSha)).toBe(
                fullWithCeiling.treeBySha.get(headSha)
            )
        } finally {
            fs.rmSync(dir, { recursive: true, force: true })
        }
    })
})
