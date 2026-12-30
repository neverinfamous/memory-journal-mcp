import { describe, it, expect } from 'vitest'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { isSecretFileName } from '../../src/handlers/resources/repo-map/scanner.js'

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..')

function collectNonVendorSrcFiles(dir: string, out: string[] = []): string[] {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const fullPath = path.join(dir, entry.name)
        const rel = path.relative(path.join(REPO_ROOT, 'src'), fullPath).replace(/\\/g, '/')
        if (
            rel === 'vendor' ||
            rel.startsWith('vendor/') ||
            rel === 'database/migrations' ||
            rel.startsWith('database/migrations/')
        ) {
            continue
        }
        if (entry.isDirectory()) {
            collectNonVendorSrcFiles(fullPath, out)
        } else if (/\.(ts|js)$/.test(entry.name) && !entry.name.endsWith('.d.ts')) {
            out.push(rel)
        }
    }
    return out
}

function countFilesRecursive(dir: string): number {
    let total = 0
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name)
        if (entry.isDirectory()) {
            total += countFilesRecursive(full)
        } else if (!isSecretFileName(entry.name)) {
            total += 1
        }
    }
    return total
}

describe('Session Briefing Audit Round 9 — Doc & Code-Map Parity', () => {
    it('P2-3: test-server/code-map.md Directory Tree covers every non-vendor/non-migration src/ file', () => {
        const codeMap = fs.readFileSync(path.join(REPO_ROOT, 'test-server/code-map.md'), 'utf8')
        const treeHeading = '## Directory Tree'
        const treeStart = codeMap.indexOf(treeHeading)
        const afterTree = treeStart === -1 ? '' : codeMap.slice(treeStart + treeHeading.length)
        const nextH2 = afterTree.search(/\r?\n## /)
        const treeSection = nextH2 === -1 ? afterTree : afterTree.slice(0, nextH2)
        const files = collectNonVendorSrcFiles(path.join(REPO_ROOT, 'src'))
        const missing = files.filter((f) => !treeSection.includes(path.basename(f)))
        expect(missing).toEqual([])
    })

    it('P2-4: README.md and test-server/tool-reference.md document -write/+write and export legacy alias', () => {
        for (const relPath of ['README.md', 'test-server/tool-reference.md']) {
            const content = fs.readFileSync(path.join(REPO_ROOT, relPath), 'utf8')
            expect(content).toContain('-write')
            expect(content).toContain('+write')
            expect(content).toContain('legacy alias: `export`')
        }
    })

    it('P2-5: README.md documents TEST_DB_PATH and TEST_TEAM_DB_PATH', () => {
        const readme = fs.readFileSync(path.join(REPO_ROOT, 'README.md'), 'utf8')
        expect(readme).toContain('`TEST_DB_PATH`')
        expect(readme).toContain('`TEST_TEAM_DB_PATH`')
    })

    it('CP1: test-server/code-map.md tool-count prose matches canonical TOOL_GROUPS inventory', async () => {
        const { TOOL_GROUPS } = await import('../../src/filtering/tool-constants.js')
        const canonicalCount = Object.values(TOOL_GROUPS).flat().length
        const codeMap = fs.readFileSync(path.join(REPO_ROOT, 'test-server/code-map.md'), 'utf8')
        for (const match of codeMap.matchAll(/\b(\d+)\s+MCP\s+tools\b/g)) {
            expect(Number(match[1])).toBe(canonicalCount)
        }
        for (const match of codeMap.matchAll(/\b(\d+)-tool\s+inventory\b/g)) {
            expect(Number(match[1])).toBe(canonicalCount)
        }
    })

    it('AG1: AGENT_README.md src/<dir>/ file counts match actual filesystem counts', () => {
        const agentReadme = fs.readFileSync(path.join(REPO_ROOT, 'AGENT_README.md'), 'utf8')
        const srcBlockMatch = agentReadme.match(/├── src\/[^\n]*\n((?:│ {3}[├└]── [a-z0-9_-]+\/ \(\d+ files\)[^\n]*\n)+)/)
        expect(srcBlockMatch).not.toBeNull()
        const lines = (srcBlockMatch?.[1] ?? '').trim().split('\n')
        expect(lines.length).toBeGreaterThan(0)
        const mismatches: string[] = []
        for (const line of lines) {
            const m = line.match(/([a-z0-9_-]+)\/ \((\d+) files\)/)
            if (!m) continue
            const [, dirName, expectedStr] = m
            if (!dirName || !expectedStr) continue
            const expected = Number(expectedStr)
            const actual = countFilesRecursive(path.join(REPO_ROOT, 'src', dirName))
            if (actual !== expected) {
                mismatches.push(`src/${dirName}: AGENT_README=${expected}, actual=${actual}`)
            }
        }
        expect(mismatches).toEqual([])
    })

    it('AG1 (tests): AGENT_README.md tests/<dir>/ file counts match actual filesystem counts', () => {
        const agentReadme = fs.readFileSync(path.join(REPO_ROOT, 'AGENT_README.md'), 'utf8')
        const testsBlockMatch = agentReadme.match(/├── tests\/[^\n]*\n((?:│ {3}[├└]── [a-z0-9_-]+\/ \(\d+ files?\)[^\n]*\n)+)/)
        expect(testsBlockMatch).not.toBeNull()
        const lines = (testsBlockMatch?.[1] ?? '').trim().split('\n')
        expect(lines.length).toBeGreaterThan(0)
        const mismatches: string[] = []
        for (const line of lines) {
            const m = line.match(/([a-z0-9_-]+)\/ \((\d+) files?\)/)
            if (!m) continue
            const [, dirName, expectedStr] = m
            if (!dirName || !expectedStr) continue
            const expected = Number(expectedStr)
            const actual = countFilesRecursive(path.join(REPO_ROOT, 'tests', dirName))
            if (actual !== expected) {
                mismatches.push(`tests/${dirName}: AGENT_README=${expected}, actual=${actual}`)
            }
        }
        expect(mismatches).toEqual([])
    })

    it('AG1 (examples): AGENT_README.md examples/<dir>/ file counts match actual filesystem counts', () => {
        const agentReadme = fs.readFileSync(path.join(REPO_ROOT, 'AGENT_README.md'), 'utf8')
        const examplesBlockMatch = agentReadme.match(/├── examples\/[^\n]*\n((?:│ {3}[├└]── [a-z0-9_-]+\/ \(\d+ files?\)[^\n]*\n)+)/)
        expect(examplesBlockMatch).not.toBeNull()
        const lines = (examplesBlockMatch?.[1] ?? '').trim().split('\n')
        expect(lines.length).toBeGreaterThan(0)
        const mismatches: string[] = []
        for (const line of lines) {
            const m = line.match(/([a-z0-9_-]+)\/ \((\d+) files?\)/)
            if (!m) continue
            const [, dirName, expectedStr] = m
            if (!dirName || !expectedStr) continue
            const expected = Number(expectedStr)
            const actual = countFilesRecursive(path.join(REPO_ROOT, 'examples', dirName))
            if (actual !== expected) {
                mismatches.push(`examples/${dirName}: AGENT_README=${expected}, actual=${actual}`)
            }
        }
        expect(mismatches).toEqual([])
    })
})
