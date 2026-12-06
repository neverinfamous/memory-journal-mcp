/**
 * Repo Map — Static Tree Label Parser & Deterministic File Header Extractor
 *
 * [INTENT] Hydrates human-curated `# purpose` labels from `AGENT_README.md` / `REPO_MAP.md`
 * first, then fills unlabeled visible files from bounded `# H1`, `[INTENT]`, JSDoc, or
 * `package.json` headers so newly added files are self-describing immediately.
 */

import * as path from 'node:path'

import { readSmallRegularFileSync } from './scanner.js'
import { readSmallRegularFileAsync } from './async-scanner.js'
import {
    MAX_HEADER_BYTES,
    MAX_HEADER_READS,
    MAX_LABEL_LEN,
    type RepoMapNode,
} from './types.js'

const STATIC_LABEL_FILES = ['AGENT_README.md', 'REPO_MAP.md'] as const
const MAX_STATIC_DOC_BYTES = 65_536
const REPO_TREE_BLOCK_RE =
    /<!--\s*(?:BEGIN:\s*REPO_TREE|REPO_TREE:START)\s*-->([\s\S]*?)<!--\s*(?:END:\s*REPO_TREE|REPO_TREE:END)\s*-->/i
const TREE_LINE_RE = /^([│\s]*)(?:├──|└──)\s+(.+)$/
const COMMENT_SPLIT_RE = /\s+#\s+(.+)$/
const COUNT_SUFFIX_RE = /\s+\(\d+\s+files?\)$/i
const TODO_LABEL_RE = /^TODO(?:\s*:|\b)/i
const MD_H1_RE = /^#\s+(.+)$/m
const INTENT_TAG_RE = /\[INTENT\]:?\s*([^\r\n*]+)/i
const JSDOC_BLOCK_RE = /^\/\*\*([\s\S]*?)\*\//
const PKG_DESC_RE = /"description"\s*:\s*"((?:[^"\\\r\n]|\\.)+)"/
const CODE_EXT_RE = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/
const CONTROL_CHARS_RE = /[\r\n\u2028\u2029\p{Cc}]+/gu

function sanitizeLabel(raw: string): string | null {
    const cleaned = raw.replace(CONTROL_CHARS_RE, ' ').replace(/\s+/g, ' ').trim()
    if (cleaned === '') return null
    if (cleaned.length <= MAX_LABEL_LEN) return cleaned
    return `${cleaned.slice(0, MAX_LABEL_LEN - 1).trimEnd()}…`
}

function parseFenceOpen(line: string): { char: '`' | '~'; len: number } | null {
    if (/^(?: {4}|\t)/.test(line)) return null
    const trimmedStart = line.replace(/^ {0,3}/, '')
    const first = trimmedStart[0]
    if (first !== '`' && first !== '~') return null
    let len = 0
    while (len < trimmedStart.length && trimmedStart[len] === first) len += 1
    if (len < 3) return null
    const info = trimmedStart.slice(len)
    if (first === '`' && info.includes('`')) return null
    return { char: first, len }
}

function isFenceClose(line: string, char: '`' | '~', minLen: number): boolean {
    if (/^(?: {4}|\t)/.test(line)) return false
    const trimmedStart = line.replace(/^ {0,3}/, '')
    let len = 0
    while (len < trimmedStart.length && trimmedStart[len] === char) len += 1
    if (len < minLen) return false
    return /^[ \t]*$/.test(trimmedStart.slice(len))
}

function extractTreeBlockText(markdown: string): string | null {
    const markerMatch = REPO_TREE_BLOCK_RE.exec(markdown)
    const searchTarget = markerMatch?.[1] ?? markdown
    let activeFence: { char: '`' | '~'; len: number; lines: string[] } | null = null
    for (const line of searchTarget.split(/\r?\n/)) {
        if (activeFence === null) {
            const opened = parseFenceOpen(line)
            if (opened !== null) activeFence = { ...opened, lines: [] }
            continue
        }
        if (isFenceClose(line, activeFence.char, activeFence.len)) {
            const body = activeFence.lines.join('\n')
            activeFence = null
            if (body.includes('├──') || body.includes('└──')) return body
            continue
        }
        activeFence.lines.push(line)
    }
    return null
}

function parseTreeCommentLabels(treeText: string): Map<string, string> {
    const labels = new Map<string, string>()
    const stack: string[] = []
    for (const rawLine of treeText.split(/\r?\n/)) {
        const match = TREE_LINE_RE.exec(rawLine)
        if (!match) continue
        const indentPrefix = match[1] ?? ''
        const depth = Math.floor(indentPrefix.length / 4)
        const rest = (match[2] ?? '').trim()
        const commentMatch = COMMENT_SPLIT_RE.exec(rest)
        const rawEntry = (
            commentMatch !== null ? rest.slice(0, commentMatch.index) : rest
        ).trim()
        const cleanEntry = rawEntry.replace(COUNT_SUFFIX_RE, '').trim()
        const entryName = cleanEntry.replace(/\/+$/, '').trim()
        if (entryName === '' || entryName.includes(' ')) {
            stack.length = depth
            continue
        }
        stack.length = depth
        stack[depth] = entryName
        const relPosix = stack.slice(0, depth + 1).join('/')
        if (commentMatch?.[1] !== undefined) {
            const label = sanitizeLabel(commentMatch[1])
            if (label !== null && !TODO_LABEL_RE.test(label)) {
                labels.set(relPosix, label)
            }
        }
    }
    return labels
}

export function parseStaticTreeLabels(canonicalRoot: string): {
    labels: Map<string, string>
    source: string | null
} {
    for (const candidate of STATIC_LABEL_FILES) {
        const fullPath = path.join(canonicalRoot, candidate)
        const content = readSmallRegularFileSync(canonicalRoot, fullPath, MAX_STATIC_DOC_BYTES)
        if (content === null) continue
        const block = extractTreeBlockText(content)
        if (block === null) continue
        const labels = parseTreeCommentLabels(block)
        if (labels.size > 0) {
            return { labels, source: candidate }
        }
    }
    return { labels: new Map<string, string>(), source: null }
}

export async function parseStaticTreeLabelsAsync(canonicalRoot: string): Promise<{
    labels: Map<string, string>
    source: string | null
}> {
    const contents = await Promise.all(
        STATIC_LABEL_FILES.map((candidate) =>
            readSmallRegularFileAsync(
                canonicalRoot,
                path.join(canonicalRoot, candidate),
                MAX_STATIC_DOC_BYTES
            )
        )
    )
    for (let i = 0; i < STATIC_LABEL_FILES.length; i += 1) {
        const candidate = STATIC_LABEL_FILES[i]
        const content = contents[i] ?? null
        if (candidate === undefined || content === null) continue
        const block = extractTreeBlockText(content)
        if (block === null) continue
        const labels = parseTreeCommentLabels(block)
        if (labels.size > 0) {
            return { labels, source: candidate }
        }
    }
    return { labels: new Map<string, string>(), source: null }
}

/**
 * [INVARIANT] The result never contains `<!--`. A single pass can reassemble an opener from
 * the text around a removed comment (`<!<!---->-->` -> `<!-->`), so passes repeat until none
 * remain; each pass strictly shrinks the input, which bounds the loop.
 * [BOUNDARY] An unterminated `<!--` drops everything after it, matching Markdown renderers.
 */
function stripHtmlComments(text: string): string {
    let current = text
    while (current.includes('<!--')) {
        let result = ''
        let cursor = 0
        for (;;) {
            const open = current.indexOf('<!--', cursor)
            if (open === -1) {
                result += current.slice(cursor)
                break
            }
            result += current.slice(cursor, open)
            const close = current.indexOf('-->', open + 4)
            if (close === -1) break
            cursor = close + 3
        }
        current = result
    }
    return current
}

function stripLeadingYamlFrontmatter(text: string): string {
    const clean = text.replace(/^\uFEFF/, '')
    const lines = clean.split(/\r?\n/)
    if (lines.length < 2 || lines[0]?.replace(/[ \t]+$/, '') !== '---') return clean
    for (let i = 1; i < lines.length; i += 1) {
        const marker = lines[i]?.replace(/[ \t]+$/, '')
        if (marker === '---' || marker === '...') {
            return lines.slice(i + 1).join('\n')
        }
    }
    return clean
}

function extractMarkdownTitle(head: string): string | null {
    const withoutFrontmatter = stripLeadingYamlFrontmatter(head)
    const stripped = stripHtmlComments(withoutFrontmatter)
    const match = MD_H1_RE.exec(stripped)
    return match?.[1] !== undefined ? sanitizeLabel(match[1]) : null
}

function extractCodeHeader(head: string): string | null {
    const trimmed = head.replace(/^\uFEFF/, '').replace(/^#![^\r\n]*\r?\n/, '').trimStart()
    const intentMatch = INTENT_TAG_RE.exec(trimmed)
    if (intentMatch?.[1] !== undefined) {
        return sanitizeLabel(intentMatch[1])
    }
    const jsdocMatch = JSDOC_BLOCK_RE.exec(trimmed)
    if (jsdocMatch?.[1] !== undefined) {
        for (const rawLine of jsdocMatch[1].split(/\r?\n/)) {
            const line = rawLine.replace(/^\s*\*?\s?/, '').trim()
            if (line === '' || line.startsWith('@') || /^[=\-*#]+$/.test(line)) continue
            return sanitizeLabel(line)
        }
    }
    return null
}

function extractPackageJsonDescription(head: string): string | null {
    const descMatch = PKG_DESC_RE.exec(head)
    return descMatch?.[1] !== undefined
        ? sanitizeLabel(descMatch[1].replace(/\\(["\\/])/g, '$1'))
        : null
}

export function isHeaderExtractablePath(relPosix: string): boolean {
    const lower = relPosix.toLowerCase()
    return (
        lower === 'package.json' ||
        lower.endsWith('/package.json') ||
        lower.endsWith('.md') ||
        CODE_EXT_RE.test(lower)
    )
}

function classifyHeaderLabel(relPosix: string, head: string): string | null {
    if (head.trim() === '') return null
    const lower = relPosix.toLowerCase()
    if (lower === 'package.json' || lower.endsWith('/package.json')) {
        return extractPackageJsonDescription(head)
    }
    if (lower.endsWith('.md')) {
        return extractMarkdownTitle(head)
    }
    if (CODE_EXT_RE.test(lower)) {
        return extractCodeHeader(head)
    }
    return null
}

export function extractDeterministicFileLabel(
    canonicalRoot: string,
    relPosix: string
): string | null {
    const fullPath = path.join(canonicalRoot, ...relPosix.split('/'))
    const head = readSmallRegularFileSync(canonicalRoot, fullPath, MAX_HEADER_BYTES)
    return head !== null ? classifyHeaderLabel(relPosix, head) : null
}

export async function extractDeterministicFileLabelAsync(
    canonicalRoot: string,
    relPosix: string,
    verifiedDirs?: Map<string, Promise<boolean>>
): Promise<string | null> {
    const fullPath = path.join(canonicalRoot, ...relPosix.split('/'))
    const head = await readSmallRegularFileAsync(canonicalRoot, fullPath, MAX_HEADER_BYTES, verifiedDirs)
    return head !== null ? classifyHeaderLabel(relPosix, head) : null
}

export function hydrateNodeLabels(
    canonicalRoot: string,
    nodes: RepoMapNode[],
    staticLabels: Map<string, string>,
    maxHeaderReads = MAX_HEADER_READS
): number {
    let headerReads = 0
    let headerLabelsUsed = 0

    function visit(list: RepoMapNode[]): void {
        for (const node of list) {
            const curated = staticLabels.get(node.relPath)
            if (curated !== undefined) {
                node.label = curated
                node.labelSource = 'static'
            } else if (
                !node.isDirectory &&
                headerReads < maxHeaderReads &&
                isHeaderExtractablePath(node.relPath)
            ) {
                headerReads += 1
                const inferred = extractDeterministicFileLabel(canonicalRoot, node.relPath)
                if (inferred !== null) {
                    node.label = inferred
                    node.labelSource = 'header'
                    headerLabelsUsed += 1
                }
            }
            if (node.children.length > 0) {
                visit(node.children)
            }
        }
    }

    visit(nodes)
    return headerLabelsUsed
}

const HEADER_READ_CONCURRENCY = 8

export async function hydrateNodeLabelsAsync(
    canonicalRoot: string,
    nodes: RepoMapNode[],
    staticLabels: Map<string, string>,
    maxHeaderReads = MAX_HEADER_READS
): Promise<number> {
    const targets: RepoMapNode[] = []

    function collect(list: RepoMapNode[]): void {
        for (const node of list) {
            const curated = staticLabels.get(node.relPath)
            if (curated !== undefined) {
                node.label = curated
                node.labelSource = 'static'
            } else if (
                !node.isDirectory &&
                targets.length < maxHeaderReads &&
                isHeaderExtractablePath(node.relPath)
            ) {
                targets.push(node)
            }
            if (node.children.length > 0) {
                collect(node.children)
            }
        }
    }

    collect(nodes)
    if (targets.length === 0) return 0

    const batches: RepoMapNode[][] = []
    for (let i = 0; i < targets.length; i += HEADER_READ_CONCURRENCY) {
        batches.push(targets.slice(i, i + HEADER_READ_CONCURRENCY))
    }
    let headerLabelsUsed = 0
    const verifiedDirs = new Map<string, Promise<boolean>>()
    await batches.reduce<Promise<void>>(
        (chain, batch) =>
            chain.then(async () => {
                const results = await Promise.all(
                    batch.map(async (node) => ({
                        node,
                        inferred: await extractDeterministicFileLabelAsync(
                            canonicalRoot,
                            node.relPath,
                            verifiedDirs
                        ),
                    }))
                )
                for (const { node, inferred } of results) {
                    if (inferred !== null) {
                        node.label = inferred
                        node.labelSource = 'header'
                        headerLabelsUsed += 1
                    }
                }
            }),
        Promise.resolve()
    )
    return headerLabelsUsed
}
