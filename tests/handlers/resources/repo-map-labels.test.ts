import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import {
    extractDeterministicFileLabelAsync,
    parseStaticTreeLabelsAsync,
} from '../../../src/handlers/resources/repo-map/labels.js'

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

    it('handles HTML5 --!> comment closers, CommonMark tilde/4-backtick fences, and 72-char ellipsis truncation (M4/L4)', async () => {
        expect(await labelFor('bang.md', '<!-- banner --!>\n# HTML5 Closer Title\n')).toBe(
            'HTML5 Closer Title'
        )
        expect(
            await labelFor(
                'bang-pair.md',
                '<!-- first --!>\n# First Visible\n<!-- second -->\n# Second Fallback\n'
            )
        ).toBe('First Visible')
        expect(await labelFor('bang-nested.md', '<!<!----!>-->\n# Hidden Nested\n')).toBeNull()

        const longTitle = `# ${'A'.repeat(90)}`
        const truncated = await labelFor('long.md', `${longTitle}\n`)
        expect(truncated).toBe(`${'A'.repeat(71)}…`)
        expect(truncated?.length).toBe(72)

        const emojiStraddle = await labelFor('emoji.md', `# ${'A'.repeat(70)}🚀B\n`)
        expect(emojiStraddle).toBe(`${'A'.repeat(70)}…`)
        expect(emojiStraddle?.isWellFormed()).toBe(true)

        const fenceRoot = fs.realpathSync(
            fs.mkdtempSync(path.join(os.tmpdir(), `mj-repo-map-fences-${crypto.randomUUID()}-`))
        )
        try {
            fs.writeFileSync(
                path.join(fenceRoot, 'AGENT_README.md'),
                [
                    '<!-- BEGIN: REPO_TREE -->',
                    '```not`a`fence',
                    'ignored',
                    '~~~~text',
                    'demo/',
                    '├── a.ts  # Label with ``` inline backticks preserved via tilde fence',
                    '└── b.ts  # Normal label',
                    '~~~~',
                    '<!-- END: REPO_TREE -->',
                ].join('\n'),
                'utf8'
            )
            const parsed = await parseStaticTreeLabelsAsync(fenceRoot)
            expect(parsed.labels.get('a.ts')).toBe(
                'Label with inline backticks preserved via tilde fence'
            )
            expect(parsed.labels.get('b.ts')).toBe('Normal label')
        } finally {
            fs.rmSync(fenceRoot, { recursive: true, force: true })
        }
    })

    it('preserves subtree labels on #NoSpace comments and parses space-padded tree lines in linear time', async () => {
        const parityRoot = fs.realpathSync(
            fs.mkdtempSync(path.join(os.tmpdir(), `mj-repo-map-parity-${crypto.randomUUID()}-`))
        )
        try {
            const paddedUnlabeled = `├── padded.ts${' '.repeat(18_000)}(1 fileX)`
            const slashPadded = `├── a${'/'.repeat(18_000)}b  #Dropped multi-slash`
            fs.writeFileSync(
                path.join(parityRoot, 'AGENT_README.md'),
                [
                    '<!-- BEGIN: REPO_TREE -->',
                    '```text',
                    'demo/',
                    '├── src/  #Source modules without space after hash',
                    '│   ├── c#-notes.md  #C# language notes',
                    '│   └── scripts/ (12 files)  #Collapsed scripts dir',
                    paddedUnlabeled,
                    slashPadded,
                    `├──${' '.repeat(18_000)}\u2028`,
                    '```',
                    '<!-- END: REPO_TREE -->',
                ].join('\n'),
                'utf8'
            )
            const parsed = await parseStaticTreeLabelsAsync(parityRoot)
            expect(parsed.labels.get('src')).toBe('Source modules without space after hash')
            expect(parsed.labels.get('src/c#-notes.md')).toBe('C# language notes')
            expect(parsed.labels.get('src/scripts')).toBe('Collapsed scripts dir')

            expect(await labelFor('empty-h1.md', '#   \nParagraph text\n# Real Heading\n')).toBe(
                'Real Heading'
            )
            expect(
                await labelFor('sanitized-null-h1.md', '# \u0007\u0007\n# Valid Heading After Control H1\n')
            ).toBe('Valid Heading After Control H1')
            expect(await labelFor('intent-stars.ts', `// [INTENT] ${'*'.repeat(900)}\n`)).toBe(
                `${'*'.repeat(71)}…`
            )
            expect(
                await labelFor('intent-block.ts', '/** [INTENT] Preserves **bold** text */\n')
            ).toBe('Preserves **bold** text')
        } finally {
            fs.rmSync(parityRoot, { recursive: true, force: true })
        }
    })
})
