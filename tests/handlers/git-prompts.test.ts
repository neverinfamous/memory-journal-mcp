import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { DatabaseAdapter } from '../../src/database/sqlite-adapter/index.js'
import { getGitPromptDefinitions } from '../../src/handlers/prompts/git.js'

describe('Git MCP Prompts (commit & quickcommit)', () => {
    let db: DatabaseAdapter

    beforeEach(async () => {
        db = new DatabaseAdapter(':memory:')
        await db.initialize()
    })

    afterEach(() => {
        db.close()
    })

    it('exposes commit and quickcommit with portable memory-journal-mcp commit CLI guidance', () => {
        const defs = getGitPromptDefinitions()
        const names = defs.map((d) => d.name)
        expect(names).toEqual(['commit', 'quickcommit'])

        const commitDef = defs.find((d) => d.name === 'commit')
        const quickDef = defs.find((d) => d.name === 'quickcommit')
        expect(commitDef).toBeDefined()
        expect(quickDef).toBeDefined()
        if (!commitDef || !quickDef) return

        const lintText = commitDef.handler({}, db).messages[0]?.content.text ?? ''
        expect(lintText).toContain('memory-journal-mcp commit')
        expect(lintText).toContain('Must be provided explicitly (no default)')
        expect(lintText).toContain('--no-history')
        expect(lintText).toContain('--session-id')
        expect(lintText).toContain('--relate')
        expect(lintText).toContain('Sensitive File Guards')
        expect(lintText).not.toContain('Defaults to 0.5 if omitted')
        expect(lintText).not.toContain('Defaults to 1.0 if omitted')
        expect(lintText).not.toContain('(validation=full)')
        expect(lintText).not.toContain('validation=none or lint')
        expect(lintText).not.toContain('<appDataDir>\\brain\\')

        const fullText = commitDef.handler({ validation: 'full' }, db).messages[0]?.content.text ?? ''
        expect(fullText).toContain('full validation suite')

        const noneText = commitDef.handler({ validation: 'none' }, db).messages[0]?.content.text ?? ''
        expect(noneText).toContain('Validation Bypassed')

        expect(() => commitDef.handler({ validation: 'invalid' }, db)).toThrow(
            /Expected one of: lint, none, full/
        )

        expect(lintText).toContain("Distinct from this prompt's `validation` parameter")
        const quickText = quickDef.handler({}, db).messages[0]?.content.text ?? ''
        expect(quickText).toContain('# Quick Commit Workflow')
        expect(quickText).toContain('--validation none')
        expect(quickText).toContain('--no-history')
        expect(quickText).toContain('memory-journal-mcp commit')
        expect(quickText).not.toContain('Defaults to 0.5 if omitted')
        expect(quickText).not.toContain("this prompt's `validation` parameter")
        expect(quickText).not.toContain('<appDataDir>\\brain\\')
    })
})
