/**
 * Repo Map — Static Tree Label Parser & Deterministic File Header Extractor
 *
 * [INTENT] Hydrates human-curated `# purpose` labels from `AGENT_README.md` / `REPO_MAP.md`
 * first, then fills unlabeled visible files from bounded `# H1`, `[INTENT]`, JSDoc, or
 * `package.json` headers so newly added files are self-describing immediately.
 */

import * as path from 'node:path'

import { readSmallRegularFileAsync } from './async-scanner.js'
import { trimTrailingSlashes } from './scanner.js'
import {
    MAX_HEADER_BYTES,
    MAX_HEADER_READS,
    MAX_LABEL_LEN,
    type RepoMapNode,
} from './types.js'

const STATIC_LABEL_FILES = ['AGENT_README.md', 'REPO_MAP.md'] as const
const MAX_STATIC_DOC_BYTES = 65_536
const REPO_TREE_OPEN_RE = /<!--\s*(?:BEGIN:\s*REPO_TREE|REPO_TREE:START)\s*-->/i
const REPO_TREE_CLOSE_RE = /<!--\s*(?:END:\s*REPO_TREE|REPO_TREE:END)\s*-->/i
const COUNT_INNER_RE = /^\d+\s+files?$/i
const TODO_LABEL_RE = /^TODO(?:\s*:|\b)/i
const MD_H1_RE = /^#[ \t]+([^ \t\r\n][^\r\n]*)$/m
const INTENT_TAG_RE = /\[INTENT\]:?[ \t]*([^ \t\r\n][^\r\n]*)/i
const JSDOC_BLOCK_RE = /^\/\*\*([\s\S]*?)\*\//
const PKG_DESC_RE = /"description"\s*:\s*"((?:[^"\\\r\n]|\\.)+)"/
const CODE_EXT_RE = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/
const CONTROL_CHARS_RE = /[\r\n\u2028\u2029\p{Cc}]+/gu
const FENCE_OR_COMMENT_RE = /`{3,}|<!--|--!?>/g

function sliceSurrogateSafe(text: string, maxUnits: number): string {
    if (maxUnits <= 0) return ''
    if (text.length <= maxUnits) return text
    let end = maxUnits
    const prev = text.charCodeAt(end - 1)
    if (prev >= 0xd800 && prev <= 0xdbff) {
        end -= 1
    }
    return text.slice(0, end)
}

function sanitizeLabel(raw: string): string | null {
    const cleaned = raw
        .replace(CONTROL_CHARS_RE, ' ')
        .replace(FENCE_OR_COMMENT_RE, ' ')
        .replace(/\s+/g, ' ')
        .trim()
    if (cleaned === '') return null
    if (cleaned.length <= MAX_LABEL_LEN) return cleaned
    return `${sliceSurrogateSafe(cleaned, MAX_LABEL_LEN - 1).trimEnd()}…`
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

function extractMarkedRepoTreeSection(markdown: string): string {
    const openMatch = REPO_TREE_OPEN_RE.exec(markdown)
    if (openMatch === null) return markdown
    const afterOpen = markdown.slice(openMatch.index + openMatch[0].length)
    const closeMatch = REPO_TREE_CLOSE_RE.exec(afterOpen)
    return closeMatch !== null ? afterOpen.slice(0, closeMatch.index) : markdown
}

function extractTreeBlockText(markdown: string): string | null {
    const searchTarget = extractMarkedRepoTreeSection(markdown)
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

function splitTreeBodyComment(body: string): { leftPart: string; label: string | null } {
    let idx = body.indexOf('#')
    while (idx !== -1) {
        const prev = idx > 0 ? body[idx - 1] : ''
        if (prev === ' ' || prev === '\t') {
            const trimmedLabel = body.slice(idx + 1).trim()
            return {
                leftPart: body.slice(0, idx).trim(),
                label: trimmedLabel === '' ? null : trimmedLabel,
            }
        }
        idx = body.indexOf('#', idx + 1)
    }
    return { leftPart: body.trim(), label: null }
}

function stripTrailingFileCountSuffix(rawEntry: string): string {
    if (!rawEntry.endsWith(')')) return rawEntry
    const openIdx = rawEntry.lastIndexOf('(')
    if (openIdx <= 0) return rawEntry
    const prev = rawEntry[openIdx - 1]
    if (prev !== ' ' && prev !== '\t') return rawEntry
    const inner = rawEntry.slice(openIdx + 1, -1).trim()
    if (!COUNT_INNER_RE.test(inner)) return rawEntry
    return rawEntry.slice(0, openIdx).trimEnd()
}

function parseTreeRowPrefix(rawLine: string): { indentLen: number; rest: string } | null {
    let i = 0
    while (i < rawLine.length) {
        const ch = rawLine[i]
        if (ch !== '│' && ch !== ' ' && ch !== '\t') break
        i += 1
    }
    if (!rawLine.startsWith('├──', i) && !rawLine.startsWith('└──', i)) {
        return null
    }
    const afterBranch = i + 3
    let bodyStart = afterBranch
    while (bodyStart < rawLine.length) {
        const ch = rawLine[bodyStart]
        if (ch !== ' ' && ch !== '\t') break
        bodyStart += 1
    }
    if (bodyStart === afterBranch) return null
    const rest = rawLine.slice(bodyStart).trim()
    return rest === '' ? null : { indentLen: i, rest }
}

function parseTreeCommentLabels(treeText: string): Map<string, string> {
    const labels = new Map<string, string>()
    const stack: string[] = []
    let baseDepth: number | null = null
    let invalidParentDepth: number | null = null
    for (const rawLine of treeText.split(/\r?\n/)) {
        const parsedPrefix = parseTreeRowPrefix(rawLine)
        if (parsedPrefix === null) continue
        const rawDepth = Math.floor(parsedPrefix.indentLen / 4)
        if (baseDepth === null || rawDepth < baseDepth) {
            baseDepth = rawDepth
        }
        const depth = rawDepth - baseDepth
        if (invalidParentDepth !== null) {
            if (depth > invalidParentDepth) continue
            invalidParentDepth = null
        }
        if (depth > stack.length) continue
        const { leftPart, label: rawComment } = splitTreeBodyComment(parsedPrefix.rest)
        const cleanEntry = stripTrailingFileCountSuffix(leftPart)
        const entryName = trimTrailingSlashes(cleanEntry).trim()
        if (entryName === '' || entryName.includes(' ')) {
            stack.length = depth
            invalidParentDepth = depth
            continue
        }
        stack.length = depth
        stack[depth] = entryName
        const relPosix = stack.join('/')
        if (rawComment !== null) {
            const label = sanitizeLabel(rawComment)
            if (label !== null && !TODO_LABEL_RE.test(label)) {
                labels.set(relPosix, label)
            }
        }
    }
    return labels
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

function findHtmlCommentEnd(
    text: string,
    fromIndex: number
): { index: number; length: number } | null {
    const stdClose = text.indexOf('-->', fromIndex)
    const bangClose = text.indexOf('--!>', fromIndex)
    if (stdClose === -1 && bangClose === -1) return null
    if (stdClose !== -1 && (bangClose === -1 || stdClose < bangClose)) {
        return { index: stdClose, length: 3 }
    }
    return { index: bangClose, length: 4 }
}

/**
 * [INVARIANT] The result never contains `<!--`. A single pass can reassemble an opener from
 * the text around a removed comment (`<!<!---->-->` -> `<!-->`), so passes repeat until none
 * remain; each pass strictly shrinks the input, which bounds the loop. Recognizes both standard
 * `-->` and HTML5 `--!>` comment closers (matching `FENCE_OR_COMMENT_RE`).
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
            const close = findHtmlCommentEnd(current, open + 4)
            if (close === null) break
            cursor = close.index + close.length
        }
        current = result
    }
    return current
}

function trimTrailingHorizontalSpace(value: string): string {
    let end = value.length
    while (end > 0) {
        const ch = value.charCodeAt(end - 1)
        if (ch !== 0x20 && ch !== 0x09) break
        end -= 1
    }
    return end === value.length ? value : value.slice(0, end)
}

function stripLeadingYamlFrontmatter(text: string): string {
    const clean = text.replace(/^\uFEFF/, '')
    const lines = clean.split(/\r?\n/)
    if (lines.length < 2 || trimTrailingHorizontalSpace(lines[0] ?? '') !== '---') return clean
    for (let i = 1; i < lines.length; i += 1) {
        const marker = trimTrailingHorizontalSpace(lines[i] ?? '')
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

function stripTrailingBlockCommentCloser(text: string): string {
    const trimmed = text.trimEnd()
    if (!trimmed.endsWith('/')) return trimmed
    let starIdx = trimmed.length - 1
    while (starIdx > 0 && trimmed[starIdx - 1] === '*') {
        starIdx -= 1
    }
    if (starIdx === trimmed.length - 1) return trimmed
    return trimmed.slice(0, starIdx).trimEnd()
}

function extractCodeHeader(head: string): string | null {
    const trimmed = head.replace(/^\uFEFF/, '').replace(/^#![^\r\n]*\r?\n/, '').trimStart()
    const intentMatch = INTENT_TAG_RE.exec(trimmed)
    if (intentMatch?.[1] !== undefined) {
        const intentBody = stripTrailingBlockCommentCloser(intentMatch[1])
        const label = sanitizeLabel(intentBody)
        if (label !== null) return label
    }
    const jsdocMatch = JSDOC_BLOCK_RE.exec(trimmed)
    if (jsdocMatch?.[1] !== undefined) {
        for (const rawLine of jsdocMatch[1].split(/\r?\n/)) {
            const line = rawLine.replace(/^[ \t]*\*?[ \t]?/, '').trim()
            if (
                line === '' ||
                line.startsWith('@') ||
                /^[=\-*#]+$/.test(line) ||
                /^\[INTENT\]:?$/i.test(line)
            ) {
                continue
            }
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

export async function extractDeterministicFileLabelAsync(
    canonicalRoot: string,
    relPosix: string,
    verifiedDirs?: Map<string, Promise<boolean>>
): Promise<string | null> {
    const fullPath = path.join(canonicalRoot, ...relPosix.split('/'))
    const head = await readSmallRegularFileAsync(canonicalRoot, fullPath, MAX_HEADER_BYTES, verifiedDirs)
    return head !== null ? classifyHeaderLabel(relPosix, head) : null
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
