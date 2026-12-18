/**
 * Repo Map — Polyglot File-Header & Manifest Label Extractors
 *
 * [INTENT] Deterministically extracts 1-line file descriptions across TypeScript/JavaScript,
 * Python, Go, Rust, PowerShell/Shell, Markdown, `package.json`, `pyproject.toml`, and `Cargo.toml`
 * using zero-split `O(N)` cursor scans over the first `MAX_HEADER_BYTES` (`1 KB`) of each file.
 * [BOUNDARY] Never executes regexes with unbounded backtracking over multi-line input; every
 * non-null label returned by `classifyPolyglotHeaderLabel` passes through `SanitizeLabelFn`
 * before entering the per-response nonce-fenced tree.
 */

import {
    extractIntentTag,
    extractPackageJsonDescription,
    extractTomlSectionDescription,
    firstBlockSummaryLine,
    isMeaningfulProseLine,
    readNextLine,
    scanSlashHeaderComments,
    stripBomAndShebang,
    type MarkdownTitleExtractorFn,
    type SanitizeLabelFn,
} from './labels-polyglot-helpers.js'

export type { MarkdownTitleExtractorFn, SanitizeLabelFn }

type PolyglotKind =
    | 'package-json'
    | 'pyproject-toml'
    | 'cargo-toml'
    | 'markdown'
    | 'js-ts'
    | 'python'
    | 'go'
    | 'rust'
    | 'shell-ps'

const MANIFEST_KIND_MAP: ReadonlyMap<string, PolyglotKind> = new Map<string, PolyglotKind>([
    ['package.json', 'package-json'],
    ['pyproject.toml', 'pyproject-toml'],
    ['cargo.toml', 'cargo-toml'],
])

const EXT_KIND_MAP: ReadonlyMap<string, PolyglotKind> = new Map<string, PolyglotKind>([
    ['.md', 'markdown'],
    ['.ts', 'js-ts'],
    ['.tsx', 'js-ts'],
    ['.mts', 'js-ts'],
    ['.cts', 'js-ts'],
    ['.js', 'js-ts'],
    ['.jsx', 'js-ts'],
    ['.mjs', 'js-ts'],
    ['.cjs', 'js-ts'],
    ['.py', 'python'],
    ['.pyi', 'python'],
    ['.go', 'go'],
    ['.rs', 'rust'],
    ['.ps1', 'shell-ps'],
    ['.psm1', 'shell-ps'],
    ['.sh', 'shell-ps'],
    ['.bash', 'shell-ps'],
])

const HAS_NON_WS_RE = /\S/
const HASH_PREFIX_RE = /^#+[ \t]*/
const PY_PRAGMA_RE =
    /^(?:-\*-|coding[:=]|vim:|ruff:|flake8:|pylint:|mypy:|pyright:|type:|noqa\b|fmt:|pragma:)/i
const SHELL_PRAGMA_RE = /^(?:requires\b|region\b|endregion\b|shellcheck\b|-\*-|vim:)/i
const GO_DIRECTIVE_RE = /^(?:go:[a-z]+|\+build\b|code generated\b|nolint\b|lint:)/i
const PS_SYNOPSIS_RE = /^\.SYNOPSIS\b/i
const PS_SYNOPSIS_PREFIX_RE = /^\.SYNOPSIS\b[ \t]*/i
const PS_HELP_DIRECTIVE_RE =
    /^\.(?:SYNOPSIS|DESCRIPTION|PARAMETER|EXAMPLE|INPUTS|OUTPUTS|NOTES|LINK|COMPONENT|ROLE|FUNCTIONALITY|FORWARDHELPTARGETNAME|FORWARDHELPCATEGORY|REMOTEHELPRUNSPACE|EXTERNALHELP)\b/i

const PYPROJECT_SECTIONS: ReadonlySet<string> = new Set(['project', 'tool.poetry'])
const CARGO_SECTIONS: ReadonlySet<string> = new Set(['package'])

export function resolvePolyglotHeaderKind(relPosix: string): PolyglotKind | null {
    const lower = relPosix.toLowerCase()
    const slashIdx = lower.lastIndexOf('/')
    const base = slashIdx === -1 ? lower : lower.slice(slashIdx + 1)
    const manifestKind = MANIFEST_KIND_MAP.get(base)
    if (manifestKind !== undefined) return manifestKind
    const dotIdx = base.lastIndexOf('.')
    if (dotIdx <= 0) return null
    return EXT_KIND_MAP.get(base.slice(dotIdx)) ?? null
}

export function isHeaderExtractablePath(relPosix: string): boolean {
    return resolvePolyglotHeaderKind(relPosix) !== null
}

function extractJsTsHeader(head: string, sanitize: SanitizeLabelFn): string | null {
    const body = stripBomAndShebang(head)
    const { intent, firstBlockBody } = scanSlashHeaderComments(body, sanitize, '/**')
    if (intent !== null) return intent
    return firstBlockBody !== null ? firstBlockSummaryLine(firstBlockBody, sanitize) : null
}

function matchPyDocstringPrefix(text: string): { prefixLen: number; quote: '"""' | "'''" } | null {
    let offset = 0
    const first = text[0]?.toLowerCase()
    if (first === 'r' || first === 'u') offset = 1
    if (text.startsWith('"""', offset)) return { prefixLen: offset + 3, quote: '"""' }
    if (text.startsWith("'''", offset)) return { prefixLen: offset + 3, quote: "'''" }
    return null
}

function extractPythonHeader(head: string, sanitize: SanitizeLabelFn): string | null {
    const body = stripBomAndShebang(head)
    let fallbackHashComment: string | null = null
    let cursor = 0
    for (;;) {
        const step = readNextLine(body, cursor)
        if (step === null) break
        const trimmed = step.line.trim()
        if (trimmed === '') {
            cursor = step.nextCursor
            continue
        }
        if (trimmed.startsWith('#')) {
            const intent = extractIntentTag(trimmed, sanitize)
            if (intent !== null) return intent
            const comment = trimmed.replace(HASH_PREFIX_RE, '').trim()
            if (
                fallbackHashComment === null &&
                isMeaningfulProseLine(comment) &&
                !PY_PRAGMA_RE.test(comment)
            ) {
                fallbackHashComment = sanitize(comment)
            }
            cursor = step.nextCursor
            continue
        }
        const rest = body.slice(step.start).trimStart()
        const docOpen = matchPyDocstringPrefix(rest)
        if (docOpen !== null) {
            const afterOpen = rest.slice(docOpen.prefixLen)
            const closeIdx = afterOpen.indexOf(docOpen.quote)
            const docBody = closeIdx === -1 ? afterOpen : afterOpen.slice(0, closeIdx)
            const docIntent = extractIntentTag(docBody, sanitize)
            if (docIntent !== null) return docIntent
            let docCursor = 0
            for (;;) {
                const docStep = readNextLine(docBody, docCursor)
                if (docStep === null) break
                docCursor = docStep.nextCursor
                const candidate = docStep.line.trim()
                if (isMeaningfulProseLine(candidate)) return sanitize(candidate)
            }
        }
        break
    }
    return fallbackHashComment
}

function extractGoHeader(head: string, sanitize: SanitizeLabelFn): string | null {
    const body = stripBomAndShebang(head)
    let docCandidate: string | null = null
    let cursor = 0
    while (cursor < body.length) {
        const step = readNextLine(body, cursor)
        if (step === null) break
        const trimmed = step.line.trim()
        if (trimmed === '') {
            docCandidate = null
            cursor = step.nextCursor
            continue
        }
        if (trimmed.startsWith('package ')) return docCandidate
        if (trimmed.startsWith('//')) {
            const intent = extractIntentTag(trimmed, sanitize)
            if (intent !== null) return intent
            const comment = trimmed.slice(2).trim()
            if (GO_DIRECTIVE_RE.test(comment)) {
                docCandidate = null
            } else if (docCandidate === null && isMeaningfulProseLine(comment)) {
                docCandidate = sanitize(comment)
            }
            cursor = step.nextCursor
            continue
        }
        if (trimmed.startsWith('/*')) {
            const blockStart = body.indexOf('/*', step.start)
            const closeIdx = body.indexOf('*/', blockStart + 2)
            const blockSlice =
                closeIdx === -1 ? body.slice(blockStart + 2) : body.slice(blockStart + 2, closeIdx)
            const intent = extractIntentTag(blockSlice, sanitize)
            if (intent !== null) return intent
            const summary = firstBlockSummaryLine(blockSlice, sanitize)
            docCandidate = summary !== null && !GO_DIRECTIVE_RE.test(summary) ? summary : null
            if (closeIdx === -1) break
            const nlAfterClose = body.indexOf('\n', closeIdx + 2)
            const trailing = (
                nlAfterClose === -1
                    ? body.slice(closeIdx + 2)
                    : body.slice(closeIdx + 2, nlAfterClose)
            ).trim()
            if (trailing.startsWith('package ')) return docCandidate
            if (trailing !== '') break
            cursor = nlAfterClose === -1 ? body.length : nlAfterClose + 1
            continue
        }
        break
    }
    return null
}

function extractRustHeader(head: string, sanitize: SanitizeLabelFn): string | null {
    const body = stripBomAndShebang(head)
    const { intent, firstBlockBody } = scanSlashHeaderComments(body, sanitize, '/*!')
    if (intent !== null) return intent
    if (firstBlockBody !== null) {
        const blockSummary = firstBlockSummaryLine(firstBlockBody, sanitize)
        if (blockSummary !== null) return blockSummary
    }
    let cursor = 0
    for (;;) {
        const step = readNextLine(body, cursor)
        if (step === null) break
        cursor = step.nextCursor
        const line = step.line.trim()
        if (line === '' || line.startsWith('#![')) continue
        if (line.startsWith('//!')) {
            const comment = line.slice(3).trim()
            if (isMeaningfulProseLine(comment)) return sanitize(comment)
            continue
        }
        if (line.startsWith('//')) continue
        break
    }
    return null
}

function extractPowerShellBlockSummary(blockBody: string, sanitize: SanitizeLabelFn): string | null {
    const intent = extractIntentTag(blockBody, sanitize)
    if (intent !== null) return intent
    let fallbackLine: string | null = null
    let inSynopsis = false
    let cursor = 0
    for (;;) {
        const step = readNextLine(blockBody, cursor)
        if (step === null) break
        cursor = step.nextCursor
        const line = step.line.trim()
        if (line === '') continue
        if (PS_SYNOPSIS_RE.test(line)) {
            const inlineRest = line.replace(PS_SYNOPSIS_PREFIX_RE, '').trim()
            if (isMeaningfulProseLine(inlineRest)) return sanitize(inlineRest)
            inSynopsis = true
            continue
        }
        if (PS_HELP_DIRECTIVE_RE.test(line)) {
            if (inSynopsis) break
            continue
        }
        if (inSynopsis && isMeaningfulProseLine(line)) return sanitize(line)
        if (fallbackLine === null && isMeaningfulProseLine(line)) {
            fallbackLine = sanitize(line)
        }
    }
    return fallbackLine
}

function extractShellOrPowerShellHeader(head: string, sanitize: SanitizeLabelFn): string | null {
    const body = stripBomAndShebang(head)
    let fallbackHash: string | null = null
    let cursor = 0
    while (cursor < body.length) {
        const step = readNextLine(body, cursor)
        if (step === null) break
        const line = step.line.trim()
        if (line === '') {
            cursor = step.nextCursor
            continue
        }
        if (line.startsWith('<#')) {
            const blockStart = body.indexOf('<#', step.start)
            const closeIdx = body.indexOf('#>', blockStart + 2)
            const blockBody =
                closeIdx === -1 ? body.slice(blockStart + 2) : body.slice(blockStart + 2, closeIdx)
            return extractPowerShellBlockSummary(blockBody, sanitize) ?? fallbackHash
        }
        if (line.startsWith('#')) {
            const intent = extractIntentTag(line, sanitize)
            if (intent !== null) return intent
            const comment = line.replace(HASH_PREFIX_RE, '').trim()
            if (fallbackHash === null && isMeaningfulProseLine(comment) && !SHELL_PRAGMA_RE.test(comment)) {
                fallbackHash = sanitize(comment)
            }
            cursor = step.nextCursor
            continue
        }
        break
    }
    return fallbackHash
}

export function classifyPolyglotHeaderLabel(
    relPosix: string,
    head: string,
    sanitize: SanitizeLabelFn,
    extractMarkdownTitle: MarkdownTitleExtractorFn
): string | null {
    if (!HAS_NON_WS_RE.test(head)) return null
    const kind = resolvePolyglotHeaderKind(relPosix)
    if (kind === null) return null

    switch (kind) {
        case 'package-json':
            return extractPackageJsonDescription(head, sanitize)
        case 'pyproject-toml':
            return extractTomlSectionDescription(head, PYPROJECT_SECTIONS, sanitize)
        case 'cargo-toml':
            return extractTomlSectionDescription(head, CARGO_SECTIONS, sanitize)
        case 'markdown': {
            const mdTitle = extractMarkdownTitle(head)
            return mdTitle !== null ? sanitize(mdTitle) : null
        }
        case 'js-ts':
            return extractJsTsHeader(head, sanitize)
        case 'python':
            return extractPythonHeader(head, sanitize)
        case 'go':
            return extractGoHeader(head, sanitize)
        case 'rust':
            return extractRustHeader(head, sanitize)
        case 'shell-ps':
            return extractShellOrPowerShellHeader(head, sanitize)
    }
}
