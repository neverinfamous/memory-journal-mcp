import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

const ROOT = process.cwd()

function collectTsFiles(dir: string): string[] {
    const out: string[] = []
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name)
        if (entry.isDirectory()) {
            out.push(...collectTsFiles(full))
        } else if (entry.name.endsWith('.ts')) {
            out.push(full)
        }
    }
    return out
}

describe('dynamic-audit invariants (DP2)', () => {
    it('documents { critical, high, moderate, low } keys in codemode/git instructions and audit factory', () => {
        const targets = [
            'src/constants/instructions/markdown/codemode.md',
            'src/constants/instructions/markdown/git.md',
            'src/handlers/prompts/adversarial-audit-factory.ts',
        ]
        for (const rel of targets) {
            const content = fs.readFileSync(path.join(ROOT, rel), 'utf8')
            expect(content, `${rel} must document { critical, high, moderate, low }`).toContain(
                '{ critical, high, moderate, low }'
            )
        }
    })

    it('forbids legacy heuristic trust_score description in tool schemas', () => {
        const files = collectTsFiles(path.join(ROOT, 'src/handlers/tools'))
        for (const file of files) {
            const content = fs.readFileSync(file, 'utf8')
            expect(
                content,
                `${path.relative(ROOT, file)} still contains legacy trust_score heuristic`
            ).not.toContain('0.3-0.5 for unverified, 0.9+ for verified')
        }
    })
})
