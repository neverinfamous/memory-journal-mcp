import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { extractDeterministicFileLabelAsync } from '../../../src/handlers/resources/repo-map/labels.js'

describe('repo-map labels: Markdown title extraction strips HTML comments completely', () => {
    let root: string

    beforeAll(() => {
        root = fs.realpathSync(
            fs.mkdtempSync(path.join(os.tmpdir(), `mj-repo-map-labels-${crypto.randomUUID()}-`))
        )
    })

    afterAll(() => {
        fs.rmSync(root, { recursive: true, force: true })
    })

    async function labelFor(name: string, content: string): Promise<string | null> {
        fs.writeFileSync(path.join(root, name), content, 'utf8')
        return extractDeterministicFileLabelAsync(root, name)
    }

    it('removes a terminated comment before the H1', async () => {
        expect(await labelFor('plain.md', '<!-- note -->\n# Plain Title\n')).toBe('Plain Title')
    })

    it('fails closed on reassembling nested comments (<!<!---->-->)', async () => {
        // Pass 1 leaves `<!-->`, whose opener has no later `-->`, so the remainder is dropped.
        expect(await labelFor('nested.md', '<!<!---->-->\n# Nested Title\n')).toBeNull()
        expect(await labelFor('nested-after.md', '# Kept\n<!<!---->-->\n# Dropped\n')).toBe('Kept')
    })

    it('does not surface a heading hidden inside a comment', async () => {
        expect(await labelFor('hidden.md', '<!--\n# Hidden\n-->\n# Visible\n')).toBe('Visible')
    })

    it('drops everything after an unterminated opener', async () => {
        expect(await labelFor('open.md', '# Before\n<!-- unclosed\n# After\n')).toBe('Before')
        expect(await labelFor('open-first.md', '<!-- unclosed\n# After\n')).toBeNull()
    })

    it('keeps handling BOM and frontmatter ahead of comments', async () => {
        expect(
            await labelFor('fm.md', '\uFEFF---\ntitle: x\n---\n<!-- c -->\n# Front Title\n')
        ).toBe('Front Title')
    })
})
