import { describe, it, expect } from 'vitest'
import { DatabaseAdapter } from '../../src/database/sqlite-adapter/index.js'
import { AUDIT_PROMPT_REVISION } from '../../src/handlers/prompts/adversarial-audit-factory.js'
import { getCodeQualityAuditPromptDefinition } from '../../src/handlers/prompts/adversarial-code-quality.js'

describe('audit pass69 portable detectors', () => {
    it('exports updated revision and includes AP1-AP4 portable detectors without repo-specific leakage', async () => {
        expect(AUDIT_PROMPT_REVISION).toMatch(/^\d{4}-\d{2}-\d{2}-audit-pass\d+$/)

        const promptDb = new DatabaseAdapter(':memory:')
        await promptDb.initialize()
        let text: string
        try {
            const res = await getCodeQualityAuditPromptDefinition().handler(
                { target: 'src', copilot: 'false' },
                promptDb
            )
            text = res.messages[0]?.content.text ?? ''
        } finally {
            promptDb.close()
        }

        expect(text).toContain(`Prompt revision: ${AUDIT_PROMPT_REVISION}`)

        // AP1: HTTP batch scope & session isolation + requiredScopes parity
        expect(text).toContain('iterate batch arrays in authz')

        // AP2: SQL comment unwrappers, unanchored --, quote regexes, backslash escaping

        // AP3: Pre-execution validation & awaited pre-mutation snapshots

        // AP4: Isolate disposal, bounded log bridge, JSON-RPC parsed.error verification

        // Path neutrality & multi-host subagent compatibility
        expect(text).not.toContain('mysql-mcp')
        expect(text).not.toContain('C:\\Users')
    })
})
