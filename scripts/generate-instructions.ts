/**
 * Generates src/constants/instructions/*.ts from per-group markdown files.
 *
 * Reads src/constants/instructions/markdown/*.md, escapes for template literals,
 * and exports them as constants in their respective .ts files.
 *
 * Usage: pnpm run generate:instructions (or pnpm exec tsx scripts/generate-instructions.ts [--check | --prune])
 */

import {
    lstatSync,
    mkdirSync,
    readFileSync,
    readdirSync,
    unlinkSync,
    writeFileSync,
} from 'node:fs'
import { basename, dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const projectRoot = resolve(__dirname, '..')
const defaultInstructionsDir = resolve(projectRoot, 'src/constants/instructions')
const defaultMdDir = resolve(projectRoot, 'src/constants/instructions/markdown')
const BT = '`'
const TEMPLATE_ESCAPE_RE = /[\\`]|\$\{/g

export interface GenerateInstructionsOptions {
    check: boolean
    prune: boolean
}

export interface GeneratedInstructionOutput {
    name: string
    content: string
}

export interface OrphanScanResult {
    checkOrphans: string[]
    prunableFiles: string[]
}

export interface RunGenerateInstructionsOptions extends GenerateInstructionsOptions {
    mdDir?: string
    instructionsDir?: string
    log?: (msg: string) => void
    warn?: (msg: string) => void
    error?: (msg: string) => void
}

function isEnoent(err: unknown): boolean {
    return typeof err === 'object' && err !== null && 'code' in err && err.code === 'ENOENT'
}

function sanitizeCliToken(raw: string): string {
    // eslint-disable-next-line no-control-regex -- strip ANSI/C0/C1/line-separator control chars from CLI diagnostics
    return raw.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '').replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]/g, '').slice(0, 128)
}

/**
 * Parse CLI arguments for generate-instructions.ts.
 * Supports `--check` or `--prune` (mutually exclusive).
 */
export function parseGenerateInstructionsArgs(rawArgs: readonly string[]): GenerateInstructionsOptions {
    let check = false
    let prune = false
    for (const arg of rawArgs) {
        if (arg === '--check') {
            check = true
        } else if (arg === '--prune') {
            prune = true
        } else {
            throw new Error(
                `Unknown argument: '${sanitizeCliToken(arg)}'. Usage: generate-instructions.ts [--check | --prune]`
            )
        }
    }
    if (check && prune) {
        throw new Error('Cannot combine --check and --prune. Usage: generate-instructions.ts [--check | --prune]')
    }
    return { check, prune }
}

/**
 * Escape content for use inside a JS/TS template literal in a single pass.
 * Handles: backslashes, backticks, and template expressions (${).
 */
function escapeForTemplateLiteral(content: string): string {
    return content.replace(TEMPLATE_ESCAPE_RE, (ch) => (ch === '${' ? '\\${' : `\\${ch}`))
}

/**
 * Build deterministic TypeScript instruction outputs from regular markdown source files.
 * Rejects collisions with the synthetic `base.ts` output or duplicate target names.
 */
export function buildInstructionOutputs(mdDir: string): GeneratedInstructionOutput[] {
    const outputs: GeneratedInstructionOutput[] = []
    const mdFiles = readdirSync(mdDir, { withFileTypes: true })
        .filter((entry) => entry.isFile() && entry.name.endsWith('.md'))
        .map((entry) => entry.name)
        .sort()

    const overviewContent = mdFiles.includes('overview.md')
        ? readFileSync(resolve(mdDir, 'overview.md'), 'utf-8')
        : ''
    const codemodeSnippetContent = mdFiles.includes('codemode-snippet.md')
        ? readFileSync(resolve(mdDir, 'codemode-snippet.md'), 'utf-8')
        : ''

    const seenNames = new Set<string>()
    if (overviewContent || codemodeSnippetContent) {
        let baseTs = ''
        if (overviewContent) {
            baseTs += `export const CORE_INSTRUCTIONS = ${BT}${escapeForTemplateLiteral(overviewContent)}${BT};\n\n`
        }
        if (codemodeSnippetContent) {
            baseTs += `export const CODE_MODE_INSTRUCTIONS = ${BT}${escapeForTemplateLiteral(codemodeSnippetContent)}${BT};\n`
        }
        outputs.push({ name: 'base.ts', content: baseTs })
        seenNames.add('base.ts')
    }

    for (const file of mdFiles) {
        if (file === 'overview.md' || file === 'codemode-snippet.md' || file.toLowerCase() === 'readme.md') {
            continue
        }

        const key = basename(file, '.md')
        const outName = `${key}.ts`
        if (outName === 'base.ts' || seenNames.has(outName)) {
            throw new Error(`Instruction output collision for '${sanitizeCliToken(outName)}' (from '${sanitizeCliToken(file)}').`)
        }
        const content = readFileSync(resolve(mdDir, file), 'utf-8')
        const escaped = escapeForTemplateLiteral(content)

        const varName = `${key.replace(/-/g, '_').toUpperCase()}_HELP`
        const tsContent = `export const ${varName} = ${BT}${escaped}${BT};\n`

        outputs.push({ name: outName, content: tsContent })
        seenNames.add(outName)
    }

    return outputs
}

/**
 * [INVARIANT] Inspect `instructionsDir` with `withFileTypes: true` so `--prune`
 * never follows symlinks or unlinks directories; `checkOrphans` includes symlinks
 * for drift reporting while `prunableFiles` contains regular `.ts` files only.
 */
export function findOrphanedTsFiles(
    instructionsDir: string,
    expectedNames: ReadonlySet<string>
): OrphanScanResult {
    const checkOrphans: string[] = []
    const prunableFiles: string[] = []
    let entries: import('node:fs').Dirent[]
    try {
        entries = readdirSync(instructionsDir, { withFileTypes: true })
    } catch (err: unknown) {
        if (!isEnoent(err)) throw err
        return { checkOrphans, prunableFiles }
    }

    const orphaned = entries
        .filter((entry) => entry.name.endsWith('.ts') && !expectedNames.has(entry.name))
        .filter((entry) => entry.isFile() || entry.isSymbolicLink())
        .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))

    for (const entry of orphaned) {
        checkOrphans.push(entry.name)
        if (entry.isFile()) {
            prunableFiles.push(entry.name)
        }
    }
    return { checkOrphans, prunableFiles }
}

/**
 * [INVARIANT] Never follow symlinks or write outside `instructionsDir`.
 */
function assertSafeWriteTarget(instructionsDir: string, fileName: string): string {
    const targetPath = resolve(instructionsDir, fileName)
    if (basename(fileName) !== fileName || dirname(targetPath) !== instructionsDir) {
        throw new Error(`Refusing to write unexpected path: ${sanitizeCliToken(fileName)}`)
    }
    try {
        const stat = lstatSync(targetPath)
        if (stat.isSymbolicLink() || !stat.isFile()) {
            throw new Error(`Refusing to overwrite non-regular file: ${sanitizeCliToken(fileName)}`)
        }
    } catch (err: unknown) {
        if (!isEnoent(err)) throw err
    }
    return targetPath
}

/**
 * Run instruction codegen in check, write, or write+prune mode.
 * Returns process exit code (`0` on success, `1` on drift or refused prune).
 */
export function runGenerateInstructions(opts: RunGenerateInstructionsOptions): number {
    if (opts.check && opts.prune) {
        throw new Error('Cannot combine --check and --prune. Usage: generate-instructions.ts [--check | --prune]')
    }

    const mdDir = opts.mdDir ?? defaultMdDir
    const instructionsDir = resolve(opts.instructionsDir ?? defaultInstructionsDir)
    const log = opts.log ?? console.log
    const warn = opts.warn ?? console.warn
    const error = opts.error ?? console.error

    const outputs = buildInstructionOutputs(mdDir)
    const expectedNames = new Set(outputs.map((out) => out.name))

    if (opts.check) {
        const drifted: string[] = []
        for (const out of outputs) {
            const targetPath = resolve(instructionsDir, out.name)
            let current: string | undefined
            try {
                current = readFileSync(targetPath, 'utf-8')
            } catch (err: unknown) {
                if (!isEnoent(err)) throw err
            }
            if (current !== out.content) {
                drifted.push(`src/constants/instructions/${sanitizeCliToken(out.name)}`)
            }
        }
        const { checkOrphans } = findOrphanedTsFiles(instructionsDir, expectedNames)
        for (const file of checkOrphans) {
            drifted.push(
                `src/constants/instructions/${sanitizeCliToken(file)} (orphaned — no matching markdown source)`
            )
        }
        if (drifted.length > 0) {
            error(`Instruction codegen drift detected (${String(drifted.length)} file(s)):`)
            for (const p of drifted) error(`  - ${p}`)
            error('Run `pnpm run generate:instructions` to regenerate.')
            return 1
        }
        log(`✅ All ${String(outputs.length)} generated instruction files match markdown sources.`)
        return 0
    }

    if (opts.prune && outputs.length === 0) {
        error('Refusing to prune orphaned instruction files when zero markdown sources were generated.')
        return 1
    }

    mkdirSync(instructionsDir, { recursive: true })
    for (const out of outputs) {
        const targetPath = assertSafeWriteTarget(instructionsDir, out.name)
        writeFileSync(targetPath, out.content, 'utf-8')
        log(`✅ Generated ${sanitizeCliToken(out.name)}`)
    }

    const { checkOrphans, prunableFiles } = findOrphanedTsFiles(instructionsDir, expectedNames)
    if (opts.prune) {
        const prunableSet = new Set(prunableFiles)
        for (const file of prunableFiles) {
            const targetPath = resolve(instructionsDir, file)
            if (basename(file) !== file || dirname(targetPath) !== instructionsDir) {
                error(`Refusing to prune unexpected path: ${sanitizeCliToken(file)}`)
                return 1
            }
            try {
                unlinkSync(targetPath)
                log(`🧹 Pruned orphaned ${sanitizeCliToken(file)}`)
            } catch (err: unknown) {
                if (!isEnoent(err)) throw err
            }
        }
        const remainingOrphans = checkOrphans.filter((name) => !prunableSet.has(name)).map(sanitizeCliToken)
        if (remainingOrphans.length > 0) {
            warn(
                `⚠️  Skipped non-regular orphaned file(s) in src/constants/instructions/ (remove manually): ${remainingOrphans.join(', ')}.`
            )
        }
    } else if (checkOrphans.length > 0) {
        warn(
            `⚠️  Orphaned generated file(s) in src/constants/instructions/ (no matching markdown source): ${checkOrphans.map(sanitizeCliToken).join(', ')}. Run with --prune to remove, or delete manually.`
        )
    }

    log('🎉 All instructions generated successfully.')
    return 0
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    try {
        const options = parseGenerateInstructionsArgs(process.argv.slice(2))
        const exitCode = runGenerateInstructions(options)
        process.exit(exitCode)
    } catch (err: unknown) {
        console.error(err instanceof Error ? err.message : String(err))
        process.exit(1)
    }
}
