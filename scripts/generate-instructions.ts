/**
 * Generates src/constants/instructions/*.ts from per-group markdown files.
 *
 * Reads src/constants/instructions/markdown/*.md, escapes for template literals,
 * and exports them as constants in their respective .ts files.
 *
 * Usage: pnpm run generate:instructions (or pnpm exec tsx scripts/generate-instructions.ts [--check])
 */

import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { dirname, resolve, basename } from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const projectRoot = resolve(__dirname, '..')
const instructionsDir = resolve(projectRoot, 'src/constants/instructions')
const mdDir = resolve(projectRoot, 'src/constants/instructions/markdown')
function isEnoent(err: unknown): boolean {
    return typeof err === 'object' && err !== null && 'code' in err && err.code === 'ENOENT'
}

function sanitizeCliToken(raw: string): string {
    // eslint-disable-next-line no-control-regex -- strip ANSI/C0/C1/line-separator control chars from CLI diagnostics
    return raw.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '').replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]/g, '').slice(0, 128)
}

const rawArgs = process.argv.slice(2)
let isCheckMode = false
for (const arg of rawArgs) {
    if (arg === '--check') {
        isCheckMode = true
    } else {
        console.error(`Unknown argument: '${sanitizeCliToken(arg)}'. Usage: generate-instructions.ts [--check]`)
        process.exit(1)
    }
}

/**
 * Escape content for use inside a JS/TS template literal.
 * Handles: backslashes, backticks, and template expressions (${).
 */
function escapeForTemplateLiteral(content: string): string {
    return content.replace(/\\/g, '\\\\').replace(/`/g, '\\`').replace(/\$\{/g, '\\${')
}

const outputs: Array<{ name: string; content: string }> = []
const mdFiles = readdirSync(mdDir).filter((f) => f.endsWith('.md'))

const BT = '`'

const overviewContent = mdFiles.includes('overview.md') ? readFileSync(resolve(mdDir, 'overview.md'), 'utf-8') : ''
const codemodeSnippetContent = mdFiles.includes('codemode-snippet.md') ? readFileSync(resolve(mdDir, 'codemode-snippet.md'), 'utf-8') : ''

if (overviewContent || codemodeSnippetContent) {
    let baseTs = ''
    if (overviewContent) {
        baseTs += `export const CORE_INSTRUCTIONS = ${BT}${escapeForTemplateLiteral(overviewContent)}${BT};\n\n`
    }
    if (codemodeSnippetContent) {
        baseTs += `export const CODE_MODE_INSTRUCTIONS = ${BT}${escapeForTemplateLiteral(codemodeSnippetContent)}${BT};\n`
    }
    outputs.push({ name: 'base.ts', content: baseTs })
}

for (const file of mdFiles) {
    if (file === 'overview.md' || file === 'codemode-snippet.md' || file.toLowerCase() === 'readme.md') {
        continue
    }

    const key = basename(file, '.md')
    const content = readFileSync(resolve(mdDir, file), 'utf-8')
    const escaped = escapeForTemplateLiteral(content)

    const varName = `${key.replace(/-/g, '_').toUpperCase()}_HELP`
    const tsContent = `export const ${varName} = ${BT}${escaped}${BT};\n`

    outputs.push({ name: `${key}.ts`, content: tsContent })
}

if (isCheckMode) {
    const drifted: string[] = []
    const expectedNames = new Set(outputs.map((out) => out.name))
    for (const out of outputs) {
        const targetPath = resolve(instructionsDir, out.name)
        let current: string | undefined
        try {
            current = readFileSync(targetPath, 'utf-8')
        } catch (err: unknown) {
            if (!isEnoent(err)) throw err
        }
        if (current !== out.content) {
            drifted.push(`src/constants/instructions/${out.name}`)
        }
    }
    let dirEntries: string[] = []
    try {
        dirEntries = readdirSync(instructionsDir)
    } catch (err: unknown) {
        if (!isEnoent(err)) throw err
    }
    for (const file of dirEntries) {
        if (file.endsWith('.ts') && !expectedNames.has(file)) {
            drifted.push(`src/constants/instructions/${file} (orphaned — no matching markdown source)`)
        }
    }
    if (drifted.length > 0) {
        console.error(`Instruction codegen drift detected (${String(drifted.length)} file(s)):`)
        for (const p of drifted) console.error(`  - ${p}`)
        console.error('Run `pnpm run generate:instructions` to regenerate.')
        process.exit(1)
    }
    console.log(`✅ All ${String(outputs.length)} generated instruction files match markdown sources.`)
} else {
    mkdirSync(instructionsDir, { recursive: true })
    for (const out of outputs) {
        writeFileSync(resolve(instructionsDir, out.name), out.content, 'utf-8')
        console.log(`✅ Generated ${out.name}`)
    }
    console.log('🎉 All instructions generated successfully.')
}
