import { execFileSync } from 'node:child_process'
import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import Database from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { resolveStagedAuditTrustInProcess } from '../../src/cli/commands/audit-trust.js'
import { recordAuditRunFromPayload } from '../../src/cli/commands/audit-trust-record.js'
import { extractStoredProjectRegistry } from '../../src/cli/commands/project-config-helper.js'
import { validateProjectRegistryObject } from '../../src/cli/server-options-parsers.js'
import { Migration038AddAuditRunsModel } from '../../src/database/migrations/038-add-audit-runs-model.js'
import { assertSafeBackupSchemaPreIntegrity } from '../../src/database/sqlite-adapter/backup-schema-guard.js'
import { DatabaseAdapter } from '../../src/database/sqlite-adapter/database-adapter.js'
import {
    clearBriefingAssuranceCache,
    loadBriefingAuditAssuranceAsync,
} from '../../src/handlers/resources/core/briefing/audit-section.js'
import { getProjectTools } from '../../src/handlers/tools/admin/project-tools.js'
import { getAuditTrustTools } from '../../src/handlers/tools/audit-trust.js'
import {
    isCriticalRunSuperseded,
    isDomainRelevantTouch,
} from '../../src/handlers/tools/audit-trust-domain-matchers.js'
import { inferAndValidateTier } from '../../src/handlers/tools/audit-trust-paths.js'
import { checkGitTreeEntriesBatchAsync } from '../../src/handlers/tools/audit-trust-git-helpers.js'
import { parseStructuralDiskRegistry } from '../../src/utils/config-manager-layers.js'
import { areProjectRegistriesEqual } from '../../src/utils/config-manager-types.js'
import { parseAuditMatchersRecord } from '../../src/utils/project-registry-guards.js'

function initTempGitRepo(repoDir: string): {
    git: (args: string[]) => string
    commitFile: (relPath: string, content: string, msg: string) => string
} {
    fs.mkdirSync(repoDir, { recursive: true })
    const git = (args: string[]): string =>
        execFileSync('git', args, { cwd: repoDir, encoding: 'utf-8', windowsHide: true }).trim()
    git(['init'])
    git(['config', 'user.name', 'Test'])
    git(['config', 'user.email', 'test@example.com'])
    const commitFile = (relPath: string, content: string, msg: string): string => {
        const full = path.join(repoDir, relPath)
        fs.mkdirSync(path.dirname(full), { recursive: true })
        fs.writeFileSync(full, content, 'utf-8')
        git(['add', relPath])
        git(['commit', '-m', msg])
        return git(['rev-parse', 'HEAD'])
    }
    return { git, commitFile }
}

describe('Modular Audit System (Migration 038, model provenance, audit_matchers, CLI record)', () => {
    let tempDir: string
    let dbPath: string
    let db: DatabaseAdapter

    beforeEach(async () => {
        tempDir = path.join(os.tmpdir(), `mj-modular-audit-${crypto.randomUUID()}`)
        fs.mkdirSync(tempDir, { recursive: true })
        dbPath = path.join(tempDir, 'journal.db')
        db = new DatabaseAdapter(dbPath, undefined, { backupsDir: path.join(tempDir, 'backups') })
        await db.initialize()
        clearBriefingAssuranceCache()
    })

    afterEach(() => {
        db.close()
        fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    })

    it('Migration 038 is idempotent, passes backup-schema-guard, and preserves EXPLAIN QUERY PLAN with model filter', async () => {
        const rawDb = new Database(dbPath, { readonly: false, fileMustExist: true })
        try {
            // Re-running Migration 038 on an already-migrated DB must be a clean no-op
            expect(() => Migration038AddAuditRunsModel.up(rawDb)).not.toThrow()
        } finally {
            rawDb.close()
        }

        const run1 = db.recordAuditRun({
            workspaceId: 'my-repo',
            projectNumber: 5,
            auditKind: 'security',
            tier: 'core',
            scopePaths: ['*'],
            headSha: 'a'.repeat(40),
            passCount: 2,
            outcome: 'converged',
            model: 'gemini-4-carbon (medium)',
            auditedAt: '2026-12-15T01:00:00.000Z',
        })
        const run2 = db.recordAuditRun({
            workspaceId: 'my-repo',
            projectNumber: 5,
            auditKind: 'code-quality',
            tier: 'core',
            scopePaths: ['*'],
            headSha: 'b'.repeat(40),
            passCount: 2,
            outcome: 'converged',
            model: 'claude-opus-4-6 (high)',
            auditedAt: '2026-12-15T02:00:00.000Z',
        })
        expect(run1.model).toBe('gemini-4-carbon (medium)')
        expect(run2.model).toBe('claude-opus-4-6 (high)')

        const filtered = db.listAuditRuns({
            workspaceId: 'my-repo',
            model: 'gemini-4-carbon (medium)',
        })
        expect(filtered.total).toBe(1)
        expect(filtered.runs[0]?.id).toBe(run1.id)

        const exported = await db.exportToFile('m038-check')
        const inspectDb = new Database(exported.path, { readonly: true, fileMustExist: true })
        try {
            expect(() => assertSafeBackupSchemaPreIntegrity(inspectDb)).not.toThrow()
            const plan = inspectDb
                .prepare<[string, string], { detail: string }>(
                    `EXPLAIN QUERY PLAN
                     SELECT id FROM audit_runs
                     WHERE workspace_id = ? AND model = ?
                     ORDER BY audited_at DESC, id DESC
                     LIMIT 50 OFFSET 0`
                )
                .all('my-repo', 'gemini-4-carbon (medium)')
                .map((r) => r.detail)
                .join(' | ')
            expect(plan).toContain('idx_audit_runs_ws_at')
        } finally {
            inspectDb.close()
        }
    })

    it('validates audit_matchers across all registry surfaces and rejects Big Four core keys fail-closed', async () => {
        const repoDir = path.join(tempDir, 'cf-worker-repo')
        fs.mkdirSync(repoDir, { recursive: true })
        const cfgFile = path.join(tempDir, 'memory-journal.config.json')
        fs.writeFileSync(cfgFile, '{}', 'utf-8')

        // Big Four core keys, wildcards, traversal, and empty maps must fail closed
        expect(parseAuditMatchersRecord({ security: ['src/auth'] })).toBeUndefined()
        expect(parseAuditMatchersRecord({ 'code-quality': ['src'] })).toBeUndefined()
        expect(parseAuditMatchersRecord({ 'cf-security-audit': ['*'] })).toBeUndefined()
        expect(parseAuditMatchersRecord({ 'cf-security-audit': ['../escape'] })).toBeUndefined()
        expect(parseAuditMatchersRecord({})).toBeUndefined()
        expect(isDomainRelevantTouch('observability-audit', ['*'], 'src/audit/audit-logger.ts', false)).toBe(true)
        expect(
            isDomainRelevantTouch(
                'observability-audit',
                ['*'],
                'examples/observability/docker-compose.monitoring.yml',
                false
            )
        ).toBe(true)
        expect(
            isDomainRelevantTouch(
                'observability-audit',
                ['*'],
                'test-server/infrastructure/docker-compose.yml',
                false
            )
        ).toBe(true)
        expect(isDomainRelevantTouch('observability-audit', ['*'], 'src/handlers/tools/core/tools.ts', false)).toBe(
            false
        )

        const validated = validateProjectRegistryObject({
            'cf-worker-repo': {
                path: repoDir,
                project_number: 12,
                audit_profile: ['doc-audit', 'cf-security-audit'],
                audit_matchers: { 'cf-security-audit': ['src/workers/', 'src/workers', 'wrangler.toml'] },
            },
        })
        expect(validated?.['cf-worker-repo']?.audit_matchers).toEqual({
            'cf-security-audit': ['src/workers', 'wrangler.toml'],
        })

        // ConfigManager structural disk parser + structural equality
        const parsedDiskA = parseStructuralDiskRegistry(validated)
        const parsedDiskB = parseStructuralDiskRegistry({
            'cf-worker-repo': {
                path: repoDir,
                project_number: 12,
                audit_profile: ['doc-audit', 'cf-security-audit'],
                audit_matchers: { 'cf-security-audit': ['src/workers', 'wrangler.toml'] },
            },
        })
        const parsedDiskDiff = parseStructuralDiskRegistry({
            'cf-worker-repo': {
                path: repoDir,
                project_number: 12,
                audit_profile: ['doc-audit', 'cf-security-audit'],
                audit_matchers: { 'cf-security-audit': ['src/api'] },
            },
        })
        expect(areProjectRegistriesEqual(parsedDiskA, parsedDiskB)).toBe(true)
        expect(areProjectRegistriesEqual(parsedDiskA, parsedDiskDiff)).toBe(false)

        // CLI project-config-helper preserves audit_matchers
        const stored = extractStoredProjectRegistry(validated)
        expect(stored['cf-worker-repo']?.audit_matchers).toEqual({
            'cf-security-audit': ['src/workers', 'wrangler.toml'],
        })

        // Admin MCP tools: register_project, update_project preserve, update_project null clear
        const prevCfgEnv = process.env['MEMORY_JOURNAL_CONFIG']
        process.env['MEMORY_JOURNAL_CONFIG'] = cfgFile
        try {
            const tools = getProjectTools({ db, config: {} })
            const registerTool = tools.find((t) => t.name === 'register_project')
            const updateTool = tools.find((t) => t.name === 'update_project')
            const getTool = tools.find((t) => t.name === 'get_project')
            expect(registerTool).toBeDefined()
            expect(updateTool).toBeDefined()
            expect(getTool).toBeDefined()

            const regRes = (await registerTool?.handler({
                name: 'cf-worker-repo',
                absolute_path: repoDir,
                project_number: 12,
                audit_profile: ['doc-audit', 'cf-security-audit'],
                audit_matchers: { 'cf-security-audit': ['src/workers'] },
            })) as { success: boolean; project?: { audit_matchers?: Record<string, string[]> } }
            expect(regRes.success).toBe(true)
            expect(regRes.project?.audit_matchers).toEqual({ 'cf-security-audit': ['src/workers'] })

            // Omitting audit_matchers preserves existing matchers
            const updPreserve = (await updateTool?.handler({
                name: 'cf-worker-repo',
                project_number: 13,
            })) as { success: boolean; project?: { audit_matchers?: Record<string, string[]> } }
            expect(updPreserve.success).toBe(true)
            expect(updPreserve.project?.audit_matchers).toEqual({ 'cf-security-audit': ['src/workers'] })

            // Passing null clears audit_matchers
            const updClear = (await updateTool?.handler({
                name: 'cf-worker-repo',
                audit_matchers: null,
            })) as { success: boolean; project?: { audit_matchers?: Record<string, string[]> } }
            expect(updClear.success).toBe(true)
            expect(updClear.project?.audit_matchers).toBeUndefined()

            const getRes = (await getTool?.handler({ name: 'cf-worker-repo' })) as {
                success: boolean
                project?: { audit_matchers?: Record<string, string[]> }
            }
            expect(getRes.success).toBe(true)
            expect(getRes.project?.audit_matchers).toBeUndefined()
        } finally {
            if (prevCfgEnv === undefined) Reflect.deleteProperty(process.env, 'MEMORY_JOURNAL_CONFIG')
            else process.env['MEMORY_JOURNAL_CONFIG'] = prevCfgEnv
        }
    })

    it('applies custom audit_matchers consistently across MCP get_audit_trust, briefing Assurance cache, and CLI probe + fences model cleanly', async () => {
        const repoDir = path.join(tempDir, 'matcher-repo')
        const { commitFile } = initTempGitRepo(repoDir)
        commitFile('src/workers/auth.ts', 'export const auth = 1\n', 'feat(workers): init auth')
        const auditSha = commitFile('src/ui/button.ts', 'export const btn = 1\n', 'feat(ui): init button')

        // 4 unrelated commits in src/ui/ (outside custom matcher src/workers)
        for (let i = 1; i <= 4; i++) {
            commitFile('src/ui/button.ts', `export const btn = ${String(i + 1)}\n`, `feat(ui): tweak ${String(i)}`)
        }

        expect(
            isDomainRelevantTouch('cf-security-audit', ['*'], 'src/workers/auth.ts', false, {
                'cf-security-audit': ['src/workers'],
            })
        ).toBe(true)
        expect(
            isDomainRelevantTouch('cf-security-audit', ['*'], 'src/ui/button.ts', false, {
                'cf-security-audit': ['src/workers'],
            })
        ).toBe(false)

        const registryWithMatcher = {
            'matcher-repo': {
                path: repoDir,
                project_number: 21,
                audit_profile: ['cf-security-audit'],
                audit_matchers: { 'cf-security-audit': ['src/workers'] },
            },
        }
        const tools = getAuditTrustTools({ db, config: { projectRegistry: registryWithMatcher } })
        const recordTool = tools.find((t) => t.name === 'record_audit_run')
        const trustTool = tools.find((t) => t.name === 'get_audit_trust')
        const listTool = tools.find((t) => t.name === 'list_audit_runs')

        const recRes = (await recordTool?.handler({
            workspace_id: 'matcher-repo',
            project_number: 21,
            audit_kind: 'cf-security-audit',
            head_sha: auditSha,
            pass_count: 2,
            outcome: 'converged',
            model: 'gemini-4-carbon (medium)',
        })) as { success: boolean; run?: { model: string | null } }
        expect(recRes.success).toBe(true)
        // allowSpaces=true keeps "<model> (<effort>)" clean and unfenced
        expect(recRes.run?.model).toBe('gemini-4-carbon (medium)')

        // Markup in model string IS fenced on egress
        const recMarkup = (await recordTool?.handler({
            workspace_id: 'matcher-repo',
            project_number: 21,
            audit_kind: 'code-quality',
            head_sha: auditSha,
            pass_count: 1,
            outcome: 'passed',
            model: 'custom<tag>',
        })) as { success: boolean; run?: { model: string | null } }
        expect(recMarkup.success).toBe(true)
        expect(recMarkup.run?.model).toContain('<untrusted_remote_content>')

        // MCP get_audit_trust: cf-security-audit stays 100% fresh because src/workers was untouched
        const trustRes = (await trustTool?.handler({ workspace_id: 'matcher-repo' })) as {
            success: boolean
            trust_score: number
            by_audit_kind: Record<string, { freshness: number; latest_model: string | null }>
        }
        expect(trustRes.success).toBe(true)
        expect(trustRes.by_audit_kind['cf-security-audit']?.freshness).toBe(1)
        expect(trustRes.by_audit_kind['cf-security-audit']?.latest_model).toBe('gemini-4-carbon (medium)')
        expect(trustRes.by_audit_kind['code-quality']?.latest_model).toContain('<untrusted_remote_content>')

        // Briefing Assurance with matcher vs without matcher (verifies 60s cache key includes audit_matchers)
        const withMatcherAssurance = await loadBriefingAuditAssuranceAsync({
            db,
            workspaceId: 'matcher-repo',
            registry: registryWithMatcher,
            repoRoot: repoDir,
        })
        expect(withMatcherAssurance?.suppActive).toBe(1)

        const withoutMatcherAssurance = await loadBriefingAuditAssuranceAsync({
            db,
            workspaceId: 'matcher-repo',
            registry: {
                'matcher-repo': {
                    path: repoDir,
                    project_number: 21,
                    audit_profile: ['cf-security-audit'],
                },
            },
            repoRoot: repoDir,
        })
        // Without custom matcher, 4 commits in src/ui/ decay scope ['*'] to 0% freshness
        expect(withoutMatcherAssurance?.suppActive).toBe(0)

        // list_audit_runs exact model filter
        const listed = (await listTool?.handler({
            workspace_id: 'matcher-repo',
            model: 'gemini-4-carbon (medium)',
        })) as { success: boolean; total: number; runs: { model: string | null }[] }
        expect(listed.success).toBe(true)
        expect(listed.total).toBe(1)
        expect(listed.runs[0]?.model).toBe('gemini-4-carbon (medium)')

        // CLI probe + CLI --record-stdin-json backend parity
        const cfgFile = path.join(tempDir, 'probe-config.json')
        fs.writeFileSync(
            cfgFile,
            JSON.stringify({ dbPath, projectRegistry: registryWithMatcher }),
            'utf-8'
        )
        const probeRes = await resolveStagedAuditTrustInProcess({
            cwd: repoDir,
            configPath: cfgFile,
            stagedPaths: ['src/workers/auth.ts'],
        })
        expect(probeRes.mode).toBe('git')
        expect(probeRes.trustScore).toBeGreaterThan(0.25)

        const cliRecordRes = await recordAuditRunFromPayload({
            cwd: repoDir,
            config_path: cfgFile,
            workspace_id: 'matcher-repo',
            project_number: 21,
            audit_kind: 'cf-security-audit',
            head_sha: auditSha,
            pass_count: 1,
            outcome: 'passed',
            model: 'gpt-5.4 (xhigh)',
        })
        expect(cliRecordRes['success']).toBe(true)
        const recRun = cliRecordRes['run'] as { model?: string } | undefined
        expect(recRun?.model).toBe('gpt-5.4 (xhigh)')
    }, 60_000)

    it('classifies cli-audit as a built-in domain audit scoped to src/cli.ts and src/cli/ with audit_matchers override support', () => {
        expect(inferAndValidateTier('cli-audit')).toBe('domain')
        expect(isDomainRelevantTouch('cli-audit', ['*'], 'src/cli.ts', false)).toBe(true)
        expect(isDomainRelevantTouch('cli-audit', ['*'], 'src/cli/commands/serve.ts', false)).toBe(true)
        expect(isDomainRelevantTouch('cli-audit', ['*'], 'src/utils/logger.ts', false)).toBe(false)
        expect(isDomainRelevantTouch('cli-audit', ['*'], 'src/cli/commands/serve.ts', true)).toBe(false)
        expect(
            isDomainRelevantTouch('cli-audit', ['*'], 'bin/tool.ts', false, {
                'cli-audit': ['bin'],
            })
        ).toBe(true)
        expect(
            isDomainRelevantTouch('cli-audit', ['*'], 'src/cli.ts', false, {
                'cli-audit': ['bin'],
            })
        ).toBe(false)
    })

    it('classifies audit-trust-audit as a built-in domain audit disjoint from non-briefing audit-trust engine files', () => {
        expect(inferAndValidateTier('audit-trust-audit')).toBe('domain')
        expect(
            isDomainRelevantTouch('audit-trust-audit', ['*'], 'src/handlers/tools/audit-trust-scoring.ts', false)
        ).toBe(true)
        expect(
            isDomainRelevantTouch('audit-trust-audit', ['*'], 'src/database/sqlite-adapter/audit-runs.ts', false)
        ).toBe(true)
        expect(
            isDomainRelevantTouch(
                'audit-trust-audit',
                ['*'],
                'src/database/migrations/039-add-audit-runs-extra.ts',
                false
            )
        ).toBe(true)
        expect(
            isDomainRelevantTouch('audit-trust-audit', ['*'], 'src/cli/commands/audit-trust-env.ts', false)
        ).toBe(true)
        expect(
            isDomainRelevantTouch('audit-trust-audit', ['*'], 'src/utils/project-registry-guards.ts', false)
        ).toBe(true)
        expect(
            isDomainRelevantTouch('audit-trust-audit', ['*'], 'src/handlers/tools/admin/project-tools.ts', false)
        ).toBe(true)
        expect(
            isDomainRelevantTouch(
                'audit-trust-audit',
                ['*'],
                'src/handlers/tools/admin/schemas/project-schemas.ts',
                false
            )
        ).toBe(true)
        expect(
            isDomainRelevantTouch('audit-trust-audit', ['*'], 'src/codemode/api/project-registry-ops.ts', false)
        ).toBe(true)
        expect(
            isDomainRelevantTouch('audit-trust-audit', ['*'], 'src/handlers/prompts/onboard-audit.ts', false)
        ).toBe(true)
        expect(
            isDomainRelevantTouch('audit-trust-audit', ['*'], 'scripts/backfill-audit-runs.ts', false)
        ).toBe(true)
        expect(
            isDomainRelevantTouch('audit-trust-audit', ['*'], 'src/vendor/commit/commit-audit-trust.ts', false)
        ).toBe(true)
        expect(
            isDomainRelevantTouch(
                'audit-trust-audit',
                ['*'],
                'src/handlers/resources/core/briefing/audit-section.ts',
                false
            )
        ).toBe(true)
        expect(
            isDomainRelevantTouch(
                'briefing-audit',
                ['*'],
                'src/handlers/resources/core/briefing/audit-section.ts',
                false
            )
        ).toBe(true)
        expect(
            isDomainRelevantTouch('briefing-audit', ['*'], 'src/handlers/tools/audit-trust-git.ts', false)
        ).toBe(false)
        expect(
            isDomainRelevantTouch('audit-trust-audit', ['*'], 'src/handlers/tools/audit-trust.ts', true)
        ).toBe(false)
        expect(isCriticalRunSuperseded({ scopePaths: [] }, [{ scopePaths: ['README.md'] }])).toBe(false)
        expect(isCriticalRunSuperseded({ scopePaths: [] }, [{ scopePaths: ['*'] }])).toBe(true)
    })

    it('checkGitTreeEntriesBatchAsync returns null on whitespace paths to fall back to ls-tree -z', async () => {
        const sha = 'a'.repeat(40)
        await expect(
            checkGitTreeEntriesBatchAsync(tempDir, [sha], ['docs/my file.md'])
        ).resolves.toBeNull()
        await expect(
            checkGitTreeEntriesBatchAsync(tempDir, [sha], ['docs/my\tfile.md'])
        ).resolves.toBeNull()
        await expect(
            checkGitTreeEntriesBatchAsync(tempDir, [sha], ['docs/ok.md', 'docs/has space.md'])
        ).resolves.toBeNull()
    })
})
