import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { DatabaseAdapter } from '../../src/database/sqlite-adapter/index.js'
import { getPrompt } from '../../src/handlers/prompts/index.js'
import { AUDIT_PROMPT_REVISION } from '../../src/handlers/prompts/adversarial-audit-factory.js'
import { PLAN_REVIEW_PROMPT_REVISION } from '../../src/handlers/prompts/adversarial-plan-review.js'
import {
    AUDIT_LANGUAGES,
    buildAuditLanguageSection,
    inferLanguageFromTarget,
} from '../../src/handlers/prompts/language-profiles/index.js'
import { buildPlanReviewPriorContextSection } from '../../src/handlers/prompts/adversarial-helpers.js'
import { DEFAULT_BRIEFING_CONFIG } from '../../src/handlers/resources/shared.js'

describe('adversarial-plan-review prompt', () => {
    let db: DatabaseAdapter
    let tempDir: string

    beforeAll(async () => {
        tempDir = path.join(os.tmpdir(), `mj-plan-review-${crypto.randomUUID()}`)
        fs.mkdirSync(tempDir, { recursive: true })
        db = new DatabaseAdapter(path.join(tempDir, 'test.db'))
        await db.initialize()
    })

    afterAll(() => {
        db.close()
        fs.rmSync(tempDir, { recursive: true, force: true })
    })

    it('matches AUDIT_PROMPT_REVISION and derives review workflow noun in shared preamble', async () => {
        expect(PLAN_REVIEW_PROMPT_REVISION).toBe(AUDIT_PROMPT_REVISION)
        const res = await getPrompt('adversarial-plan-review', { topic: 'auth' }, db)
        const text = res.messages[0]?.content.text ?? ''
        expect(text).toContain('continue the review')
        expect(text).not.toContain('continue the audit')
    })

    it('renders light depth with Correctness and Security shift-left gates only', async () => {
        const res = await getPrompt(
            'adversarial-plan-review',
            { topic: 'auth-middleware', depth: 'light' },
            db
        )
        const text = res.messages[0]?.content.text ?? ''

        expect(text).toContain('**Depth**: light')
        expect(text).toContain('Structural parsing over fragile regexes')
        expect(text).toContain('Ingress defense ordering')
        expect(text).toContain('outer XML/nonce security fences applied *after* generic tag/HTML sanitizers')
        expect(text).toContain('tenant-filtered (or disabled) resource-update subscription broadcasts')
        expect(text).toContain('Max weighted score: 30 (6 total weight × 5 max)')
        expect(text).not.toContain('Query plans & indexes')
        expect(text).not.toContain('File-size & complexity budget')
        expect(text).not.toContain('Comment, JSDoc & AOC hygiene')
        expect(text).not.toContain('Public/vendored path-neutrality & upstream SSoT')
        expect(text).not.toContain('Deep review extensions')
        expect(text).not.toContain('Conditional MCP Server Gate')
        expect(text).not.toContain('generalPurpose')
    })

    it('renders standard depth with full shift-left gates, rubric, re-score, and HITL gate', async () => {
        const res = await getPrompt(
            'adversarial-plan-review',
            { topic: 'query-planner', depth: 'standard' },
            db
        )
        const text = res.messages[0]?.content.text ?? ''

        expect(text).toContain('**Depth**: standard')
        expect(text).toContain('Max weighted score: 55 (11 total weight × 5 max)')
        expect(text).toContain('Codebase Grounding')
        expect(text).toContain('Trust/Data Boundaries & Invariants')
        expect(text).toContain('Verification Strategy')
        expect(text).toContain('Structural parsing over fragile regexes')
        expect(text).toContain('Schema-to-handler & multi-surface parity')
        expect(text).toContain('pre-index collision deduplication')
        expect(text).toContain('Ingress defense ordering')
        expect(text).toContain('readonly/filter blocklists, auth/scope override maps')
        expect(text).toContain('EXPLAIN QUERY PLAN')
        expect(text).toContain('N+1 & async I/O')
        expect(text).toContain('>= 470')
        expect(text).toContain('500')
        expect(text).toContain('Comment, JSDoc & AOC hygiene')
        expect(text).toContain('[INTENT]')
        expect(text).toContain('Public/vendored path-neutrality & upstream SSoT')
        expect(text).toContain('Conditional MCP Server Gate (MCP Targets Only)')
        expect(text).toContain('skip with zero findings otherwise')
        expect(text).toContain('Severity & Blocking Criteria')
        expect(text).toContain('any scored dimension `< 4`')
        expect(text).toContain('Agent B must re-score each dimension')
        expect(text).toContain('Do not edit project files, write plan files inside the repository, or commit until the user explicitly approves the plan.')
        expect(text).toContain('AP1')
        expect(text).toContain('None needed')
        expect(text).not.toContain('Deep review extensions:')
    })

    it('renders deep depth (and omitted depth by default) with deep review extensions and read-only subagent verification guidance', async () => {
        for (const args of [
            { topic: 'multi-tenant-sync' },
            { topic: 'multi-tenant-sync', depth: 'deep' },
        ]) {
            const res = await getPrompt('adversarial-plan-review', args, db)
            const text = res.messages[0]?.content.text ?? ''

            expect(text).toContain('**Depth**: deep')
            expect(text).toContain('Max weighted score: 55 (11 total weight × 5 max)')
            expect(text).toContain('Comment, JSDoc & AOC hygiene')
            expect(text).toContain('Public/vendored path-neutrality & upstream SSoT')
            expect(text).toContain('Conditional MCP Server Gate (MCP Targets Only)')
            expect(text).toContain('Deep review extensions:')
            expect(text).toContain("host's read-only subagent tool")
            expect(text).toContain('Subagent & Verification Protocol')
        }
    })

    it('emits fallback-workspace warning when prior plans come from fallback scope and omits it for explicit registered scope', () => {
        db.createEntry({
            content: 'Fallback workspace prior plan',
            entryType: 'planning',
            tags: ['adversarial-planner'],
            workspaceId: 'fallback-ws',
            projectNumber: 99,
        })
        db.createEntry({
            content: 'Target project explicit plan',
            entryType: 'planning',
            tags: ['adversarial-planner'],
            workspaceId: 'memory-journal-mcp',
            projectNumber: 5,
        })

        const cfg = {
            ...DEFAULT_BRIEFING_CONFIG,
            defaultWorkspaceId: 'fallback-ws',
            defaultProjectNumber: 99,
            projectRegistry: {
                'fallback-ws': { project_number: 99 },
                'memory-journal-mcp': { project_number: 5 },
            },
        }

        const fallbackSection = buildPlanReviewPriorContextSection(
            db,
            '{topic}',
            undefined,
            cfg
        )
        expect(fallbackSection).toContain('Fallback workspace prior plan')
        expect(fallbackSection).toContain('came from fallback/session workspace `fallback-ws`')
        expect(fallbackSection).toContain("tags: ['adversarial-planner']")

        const emptyFallbackSection = buildPlanReviewPriorContextSection(
            db,
            'unmatched-topic',
            'unmatched-topic',
            cfg
        )
        expect(emptyFallbackSection).toContain('No entries were found in fallback/session workspace `fallback-ws`')
        expect(emptyFallbackSection).toContain("tags: ['adversarial-planner']")

        const explicitSection = buildPlanReviewPriorContextSection(
            db,
            'Target',
            'Target',
            cfg,
            'memory-journal-mcp',
            undefined,
            5
        )
        expect(explicitSection).toContain('Target project explicit plan')
        expect(explicitSection).not.toContain('fallback/session workspace')
    })

    it('stays portable and free of repository-local paths or filenames', async () => {
        const res = await getPrompt(
            'adversarial-plan-review',
            { topic: 'portable-check', depth: 'deep' },
            db
        )
        const text = res.messages[0]?.content.text ?? ''

        expect(text).not.toContain('C:\\Users\\')
        expect(text).not.toContain('param-normalizer.ts')
        expect(text).not.toContain('invoke_subagent')
        expect(text).not.toContain('src/handlers/prompts')
        expect(text).toContain('`stdio` stdout JSON-RPC purity')
        expect(text).toContain('CLI/worker/sandbox bundle isolation')
        expect(text).toContain('optional native/DB extension probes & degradation')
        expect(text).toContain('`O_NOFOLLOW`/`0o600` JSONL rotation & snapshot pruning')
    })

    it('stays within <= 15,000 chars on empty DB across all AUDIT_LANGUAGES and <= 17,500 chars with 5 prior plans + fallback warning + 300-char topic', async () => {
        const emptyDir = path.join(os.tmpdir(), `mj-plan-review-budget-empty-${crypto.randomUUID()}`)
        const populatedDir = path.join(os.tmpdir(), `mj-plan-review-budget-pop-${crypto.randomUUID()}`)
        fs.mkdirSync(emptyDir, { recursive: true })
        fs.mkdirSync(populatedDir, { recursive: true })
        const emptyDb = new DatabaseAdapter(path.join(emptyDir, 'empty.db'))
        const populatedDb = new DatabaseAdapter(path.join(populatedDir, 'populated.db'))
        await emptyDb.initialize()
        await populatedDb.initialize()

        try {
            for (const language of AUDIT_LANGUAGES) {
                const res = await getPrompt(
                    'adversarial-plan-review',
                    { topic: 'budget-check', depth: 'deep', language },
                    emptyDb
                )
                const text = res.messages[0]?.content.text ?? ''
                expect(text.length, `empty-DB deep length exceeded for ${language}`).toBeLessThanOrEqual(
                    15_000
                )
            }

            for (let i = 0; i < 5; i++) {
                populatedDb.createEntry({
                    content: `Prior plan #${String(i + 1)} `.padEnd(180, 'x'),
                    entryType: 'planning',
                    tags: ['adversarial-planner'],
                    workspaceId: 'default',
                })
            }
            const maxTopic = 't'.repeat(300)
            const worstRes = await getPrompt(
                'adversarial-plan-review',
                { topic: maxTopic, depth: 'deep', language: 'auto' },
                populatedDb
            )
            const worstText = worstRes.messages[0]?.content.text ?? ''
            expect(worstText.length).toBeLessThanOrEqual(17_500)
        } finally {
            emptyDb.close()
            populatedDb.close()
            fs.rmSync(emptyDir, { recursive: true, force: true })
            fs.rmSync(populatedDir, { recursive: true, force: true })
        }
    })

    it('supports explicit and target-inferred language profiles in Phase 1 grounding', async () => {
        const goRes = await getPrompt(
            'adversarial-plan-review',
            { topic: 'internal/server/router.go' },
            db
        )
        expect(goRes.messages[0]?.content.text ?? '').toContain('Language Profile — Go')

        const rustRes = await getPrompt(
            'adversarial-plan-review',
            { topic: 'token-bucket', language: 'rs' },
            db
        )
        expect(rustRes.messages[0]?.content.text ?? '').toContain('Language Profile — Rust')
    })

    it('standardizes closed-loop AP*/SP* self-improvement across all 4 adversarial prompts', async () => {
        const promptNames = [
            'adversarial-plan-review',
            'adversarial-audit-code-quality',
            'adversarial-audit-performance',
            'adversarial-audit-security',
        ] as const

        for (const name of promptNames) {
            const args =
                name === 'adversarial-plan-review'
                    ? { topic: 'closed-loop-check' }
                    : { target: 'closed-loop-check' }
            const res = await getPrompt(name, args, db)
            const text = res.messages[0]?.content.text ?? ''

            expect(text).toContain('Closed-Loop Self-Improvement')
            expect(text).toContain('Prompt Self-Improvement Proposals')
            expect(text).toContain('AP1')
            expect(text).toContain('Starter Prompt Proposals')
            expect(text).toContain('SP1')
            expect(text).toContain('None needed')
            expect(text).toContain('apply any user-approved `AP*`/`SP*` self-improvements')
            expect(text).toContain('companion skill')
            expect(text).toContain(`\`${name}\``)
        }
    })

    it('formats auto/polyglot plan-review overlays without leading indent or audit-partition phrasing and infers requirements.txt/Cargo.lock', () => {
        const autoSection = buildAuditLanguageSection('plan-review', 'auto', undefined)
        expect(autoSection.startsWith('- **Language & Stack Profile')).toBe(true)
        expect(autoSection).not.toContain('spawned subagents')

        const polySection = buildAuditLanguageSection('plan-review', 'polyglot', undefined)
        expect(polySection.startsWith('- **Language & Stack Profile')).toBe(true)
        expect(polySection).not.toContain('partitioning subagents')

        expect(inferLanguageFromTarget('requirements.txt')).toBe('python')
        expect(inferLanguageFromTarget('Cargo.lock')).toBe('rust')
    })
})
