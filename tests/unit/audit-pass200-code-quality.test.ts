import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { applyStalenessRepoInterception } from '../../src/codemode/normalizers/staleness-repo-interceptions.js'
import { setActiveProjectRegistry } from '../../src/codemode/worker/registry-state.js'
import { executeInitOnboarding } from '../../src/cli/commands/init.js'
import { getLoadBriefingPromptDefinitions } from '../../src/handlers/prompts/load-briefing.js'
import { generateSummaryPrompt } from '../../src/handlers/prompts/workflow-helpers.js'
import { isCanonicalDirectAgentRecord } from '../../src/handlers/tools/schemas/hallucination-healer-fast-path.js'
import { getAuditTrustTools } from '../../src/handlers/tools/audit-trust.js'
import { DatabaseAdapter } from '../../src/database/sqlite-adapter/index.js'
import { ValidationError } from '../../src/types/errors.js'
import { ServerRuntime } from '../../src/utils/maintenance-lock.js'
import {
    clearActiveSessionProject,
    getActiveSessionProject,
} from '../../src/utils/workspace-resolver.js'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
    tempDirs.push(dir)
    return dir
}

afterEach(() => {
    setActiveProjectRegistry(undefined)
    for (const dir of tempDirs.splice(0, tempDirs.length)) {
        fs.rmSync(dir, { recursive: true, force: true })
    }
})

describe('Pass 200 code-quality audit regressions (M1-M6)', () => {
    it('M1: preserves explicit workspace_id: null alongside repo alias for fail-closed Zod rejection', () => {
        setActiveProjectRegistry({
            'alpha-repo': { path: '/tmp/alpha-repo', project_number: 7 },
        })
        const args: unknown[] = [{ workspace_id: null, repo: 'alpha-repo' }]
        const res = applyStalenessRepoInterception('getAuditTrust', args, false)
        expect(res).toBeUndefined()
        expect(args[0]).toEqual({ workspace_id: null, repo: 'alpha-repo' })

        const argsCamel: unknown[] = [{ workspaceId: null, repo: 'alpha-repo' }]
        const resCamel = applyStalenessRepoInterception('getAuditTrust', argsCamel, false)
        expect(resCamel).toBeUndefined()
        expect(argsCamel[0]).toEqual({ workspaceId: null, repo: 'alpha-repo' })
    })

    it('M2: sanitizes out-of-sandbox defaultProjectNumber in workflow-helpers under networkTransport', async () => {
        const inside = makeTempDir('mj-p200-in-')
        const outside = makeTempDir('mj-p200-out-')
        const db = new DatabaseAdapter(':memory:')
        await db.initialize()
        const runtime = new ServerRuntime()
        runtime.networkTransport = true
        try {
            db.createEntry({
                content: 'Entry scoped to stripped out-of-sandbox project 99',
                workspaceId: 'insideRepo',
                projectNumber: 99,
            })
            const prompt = generateSummaryPrompt(
                db,
                undefined,
                'personal',
                'insideRepo',
                {
                    defaultProjectNumber: 99,
                    allowedIoRoots: [inside],
                    projectRegistry: {
                        insideRepo: { path: inside },
                        secret: { path: outside, project_number: 99 },
                    },
                },
                undefined,
                false,
                runtime
            )
            const text = JSON.stringify(prompt)
            expect(text).not.toContain('secret (99)')
            expect(text).not.toContain('project_number: 99')
        } finally {
            db.close()
        }
    })

    it('M3: load-briefing does not pin stripped out-of-sandbox defaultProjectNumber under networkTransport', async () => {
        const inside = makeTempDir('mj-p200-lb-in-')
        const outside = makeTempDir('mj-p200-lb-out-')
        const db = new DatabaseAdapter(':memory:')
        await db.initialize()
        const runtime = new ServerRuntime()
        runtime.networkTransport = true
        try {
            clearActiveSessionProject(runtime)
            const [loadBriefing] = getLoadBriefingPromptDefinitions()
            expect(loadBriefing).toBeDefined()
            loadBriefing?.handler(
                { projects: 'insideRepo' },
                db,
                undefined,
                undefined,
                {
                    defaultProjectNumber: 99,
                    allowedIoRoots: [inside],
                    projectRegistry: {
                        insideRepo: { path: inside },
                        secret: { path: outside, project_number: 99 },
                    },
                },
                runtime
            )
            const active = getActiveSessionProject(runtime)
            expect(active?.workspaceId).toBe('insideRepo')
            expect(active?.projectNumber).toBeUndefined()
        } finally {
            clearActiveSessionProject(runtime)
            db.close()
        }
    })

    it('M4: audit-trust ignores escaping .git file targets under allowedIoRoots', async () => {
        const repoDir = makeTempDir('mj-p200-repo-')
        const escapeDir = makeTempDir('mj-p200-escape-')
        fs.writeFileSync(path.join(repoDir, '.git'), `gitdir: ${escapeDir}\n`, 'utf-8')
        const db = new DatabaseAdapter(':memory:')
        await db.initialize()
        try {
            const tools = getAuditTrustTools({
                db,
                config: {
                    allowedIoRoots: [repoDir],
                    projectRegistry: {
                        'safe-repo': { path: repoDir, project_number: 11 },
                    },
                },
            })
            const getTrust = tools.find((t) => t.name === 'get_audit_trust')
            expect(getTrust).toBeDefined()
            const res = (await getTrust?.handler({
                workspace_id: 'safe-repo',
                project_number: 11,
            })) as { success: boolean; mode: string }
            expect(res.success).toBe(true)
            expect(res.mode).toBe('db_only')
        } finally {
            db.close()
        }
    })

    it('M5: fast-path rejects commit_narrative tags and unquoted relaxed auto_context keys', () => {
        const base = {
            content: 'Valid non-empty entry content',
            workspace_id: 'alpha',
            project_number: 1,
        }
        expect(isCanonicalDirectAgentRecord({ ...base, tags: ['commit_narrative'] }, true)).toBe(false)
        expect(isCanonicalDirectAgentRecord({ ...base, tags: ['commit narrative'] }, true)).toBe(false)
        expect(isCanonicalDirectAgentRecord({ ...base, auto_context: '{ shas: ["abc1234"] }' }, true)).toBe(false)
        expect(isCanonicalDirectAgentRecord({ ...base, auto_context: '{"shas":["abc1234"]}' }, true)).toBe(false)
        expect(isCanonicalDirectAgentRecord({ ...base, auto_context: '{ commits: "abc1234" }' }, true)).toBe(false)
        expect(isCanonicalDirectAgentRecord({ ...base, auto_context: '{"commits":"abc1234"}' }, true)).toBe(false)
        expect(isCanonicalDirectAgentRecord({ ...base, auto_context: '{ commits: [] }' }, true)).toBe(false)
        expect(isCanonicalDirectAgentRecord({ ...base, auto_context: '{"commits":[]}' }, true)).toBe(false)
        expect(
            isCanonicalDirectAgentRecord({ ...base, auto_context: '{"commits":["abc1234"]}' }, true)
        ).toBe(true)
    })

    it('M6: init fails closed when --config is supplied without --register-project', () => {
        const cwd = makeTempDir('mj-p200-init-cwd-')
        const home = makeTempDir('mj-p200-init-home-')
        expect(() =>
            executeInitOnboarding(
                'generic',
                {
                    config: path.join(cwd, 'custom.json'),
                    dryRun: true,
                },
                { cwd, homeDir: home }
            )
        ).toThrow(ValidationError)
    })

    it('recordAuditRun Code Mode guard rejects scope_paths exceeding MAX_SCOPE_PATHS (200)', () => {
        const tooMany = Array.from({ length: 201 }, (_, i) => `src/f${String(i)}.ts`)
        const blocked = applyStalenessRepoInterception(
            'recordAuditRun',
            [{ workspace_id: 'sample-repo', scope_paths: tooMany }],
            false
        )
        expect(blocked).toBeDefined()
        const msg = JSON.stringify(blocked)
        expect(msg).toContain('AUTONOMOUS HEALING')
        expect(msg).toContain('200')

        const exactLimit = Array.from({ length: 200 }, (_, i) => `src/f${String(i)}.ts`)
        expect(
            applyStalenessRepoInterception(
                'recordAuditRun',
                [{ workspace_id: 'sample-repo', scope_paths: exactLimit }],
                false
            )
        ).toBeUndefined()
    })
})
