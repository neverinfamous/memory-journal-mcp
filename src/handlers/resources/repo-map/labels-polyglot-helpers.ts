/**
 * Repo Map — Shared Line-Cursor & Manifest Helpers for Polyglot Label Extraction
 *
 * [INTENT] Provides zero-split `O(N)` line iteration, comment-closer trimming, `[INTENT]` tag
 * scanning, slash-comment block windows, and `package.json` / TOML `description` extractors
 * consumed by `labels-polyglot.ts`.
 * [BOUNDARY] Every non-null label passes through `SanitizeLabelFn` before returning.
 */

export type SanitizeLabelFn = (raw: string) => string | null
export type MarkdownTitleExtractorFn = (head: string) => string | null

export interface LineSlice {
    line: string
    start: number
    nextCursor: number
}

const INTENT_LINE_RE = /\[INTENT\]:?[ \t]*([^ \t\r\n][^\r\n]*)/i
const BARE_INTENT_RE = /^\[INTENT\]:?$/i
const BLOCK_LINE_PREFIX_RE = /^[ \t]*\*?[ \t]?/
const BASIC_STRING_ESCAPE_RE = /\\(["\\/bfnrt])/g
const DIVIDER_LINE_RE = /^[=\-*#_~`]+$/

export function readNextLine(text: string, cursor: number): LineSlice | null {
    if (cursor >= text.length) return null
    const nl = text.indexOf('\n', cursor)
    if (nl === -1) {
        const end = text.endsWith('\r') ? text.length - 1 : text.length
        return { line: text.slice(cursor, end), start: cursor, nextCursor: text.length }
    }
    const end = nl > cursor && text.charCodeAt(nl - 1) === 0x0d ? nl - 1 : nl
    return { line: text.slice(cursor, end), start: cursor, nextCursor: nl + 1 }
}

export function stripBomAndShebang(head: string): string {
    const noBom = head.startsWith('\uFEFF') ? head.slice(1) : head
    if (!noBom.startsWith('#!')) return noBom
    const nl = noBom.indexOf('\n')
    return nl === -1 ? '' : noBom.slice(nl + 1)
}

export function stripTrailingCommentClosers(text: string): string {
    let cur = text.trimEnd()
    if (cur.endsWith('#>')) {
        cur = cur.slice(0, -2).trimEnd()
    }
    if (cur.endsWith('/')) {
        let starIdx = cur.length - 1
        while (starIdx > 0 && cur.charCodeAt(starIdx - 1) === 0x2a) {
            starIdx -= 1
        }
        if (starIdx < cur.length - 1) {
            cur = cur.slice(0, starIdx).trimEnd()
        }
    }
    return cur
}

export function extractIntentTag(text: string, sanitize: SanitizeLabelFn): string | null {
    const match = INTENT_LINE_RE.exec(text)
    if (match?.[1] === undefined) return null
    return sanitize(stripTrailingCommentClosers(match[1]))
}

export function isMeaningfulProseLine(line: string): boolean {
    return (
        line !== '' &&
        !line.startsWith('@') &&
        !DIVIDER_LINE_RE.test(line) &&
        !BARE_INTENT_RE.test(line)
    )
}

export function firstBlockSummaryLine(blockBody: string, sanitize: SanitizeLabelFn): string | null {
    let cursor = 0
    for (;;) {
        const step = readNextLine(blockBody, cursor)
        if (step === null) break
        cursor = step.nextCursor
        const line = step.line.replace(BLOCK_LINE_PREFIX_RE, '').trim()
        if (!isMeaningfulProseLine(line)) continue
        const intent = extractIntentTag(line, sanitize)
        const candidate = intent ?? sanitize(stripTrailingCommentClosers(line))
        if (candidate !== null) return candidate
    }
    return null
}

export function unescapeBasicString(raw: string): string {
    return raw.replace(BASIC_STRING_ESCAPE_RE, (_m, ch: string) => {
        if (ch === 'n' || ch === 'r' || ch === 't' || ch === 'b' || ch === 'f') return ' '
        return ch
    })
}

export function scanSlashHeaderComments(
    body: string,
    sanitize: SanitizeLabelFn,
    blockOpener: '/**' | '/*!'
): { intent: string | null; firstBlockBody: string | null; firstInnerLineDoc: string | null } {
    let cursor = 0
    let firstBlockBody: string | null = null
    let firstInnerLineDoc: string | null = null
    while (cursor < body.length) {
        const step = readNextLine(body, cursor)
        if (step === null) break
        const trimmed = step.line.trim()
        if (trimmed === '' || trimmed.startsWith('#![')) {
            cursor = step.nextCursor
            continue
        }
        if (trimmed.startsWith('//')) {
            const intent = extractIntentTag(trimmed, sanitize)
            if (intent !== null) return { intent, firstBlockBody, firstInnerLineDoc }
            if (blockOpener === '/*!' && firstInnerLineDoc === null && trimmed.startsWith('//!')) {
                const comment = trimmed.slice(3).trim()
                if (isMeaningfulProseLine(comment)) {
                    firstInnerLineDoc = sanitize(comment)
                }
            }
            cursor = step.nextCursor
            continue
        }
        if (trimmed.startsWith('/*')) {
            const blockStartInBody = body.indexOf('/*', step.start)
            const closeInBody = body.indexOf('*/', blockStartInBody + 2)
            const isDocBlock =
                body.startsWith(blockOpener, blockStartInBody) &&
                (closeInBody === -1 || closeInBody >= blockStartInBody + blockOpener.length)
            const innerStart = blockStartInBody + (isDocBlock ? blockOpener.length : 2)
            const commentSlice =
                closeInBody === -1 ? body.slice(innerStart) : body.slice(innerStart, closeInBody)
            const intent = extractIntentTag(commentSlice, sanitize)
            if (intent !== null) return { intent, firstBlockBody, firstInnerLineDoc }
            if (firstBlockBody === null && isDocBlock) {
                firstBlockBody = commentSlice
            }
            if (closeInBody === -1) break
            const afterClose = closeInBody + 2
            const nlAfterClose = body.indexOf('\n', afterClose)
            const trailingOnLine = (
                nlAfterClose === -1
                    ? body.slice(afterClose)
                    : body.slice(afterClose, nlAfterClose)
            ).trim()
            if (trailingOnLine !== '' && !trailingOnLine.startsWith('//')) {
                break
            }
            cursor = nlAfterClose === -1 ? body.length : nlAfterClose + 1
            continue
        }
        break
    }
    return { intent: null, firstBlockBody, firstInnerLineDoc }
}

function readJsonStringToken(
    input: string,
    start: number
): { value: string; end: number } | null {
    if (input[start] !== '"') return null
    let i = start + 1
    while (i < input.length) {
        const ch = input[i]
        if (ch === '\\') {
            i += 2
            continue
        }
        if (ch === '"') {
            return { value: input.slice(start + 1, i), end: i + 1 }
        }
        if (ch === '\r' || ch === '\n') return null
        i += 1
    }
    return null
}

function skipJsonWhitespace(input: string, start: number): number {
    let j = start
    while (
        j < input.length &&
        (input[j] === ' ' || input[j] === '\t' || input[j] === '\r' || input[j] === '\n')
    ) {
        j += 1
    }
    return j
}

function readTopLevelDescriptionValue(head: string, afterKey: number): string | null {
    const colonIdx = skipJsonWhitespace(head, afterKey)
    if (head[colonIdx] !== ':') return null
    const valStart = skipJsonWhitespace(head, colonIdx + 1)
    const valTok = readJsonStringToken(head, valStart)
    return valTok !== null ? unescapeBasicString(valTok.value) : null
}

export function extractPackageJsonDescription(
    head: string,
    sanitize: SanitizeLabelFn
): string | null {
    let depth = 0
    let i = 0
    while (i < head.length) {
        const ch = head[i]
        if (ch === '"') {
            const keyTok = readJsonStringToken(head, i)
            if (keyTok === null) return null
            i = keyTok.end
            if (depth === 1 && keyTok.value === 'description') {
                const desc = readTopLevelDescriptionValue(head, i)
                if (desc !== null) return sanitize(desc)
            }
            continue
        }
        if (ch === '{') depth += 1
        else if (ch === '}') depth = Math.max(0, depth - 1)
        i += 1
    }
    return null
}

function extractQuotedTomlValue(rhs: string): string | null {
    const quote = rhs[0]
    if ((quote !== '"' && quote !== "'") || rhs.startsWith('"""') || rhs.startsWith("'''")) {
        return null
    }
    let endIdx = 1
    while (endIdx < rhs.length) {
        const ch = rhs[endIdx]
        if (quote === '"' && ch === '\\') {
            endIdx += 2
            continue
        }
        if (ch === quote) {
            const rawVal = rhs.slice(1, endIdx)
            return quote === '"' ? unescapeBasicString(rawVal) : rawVal
        }
        endIdx += 1
    }
    return null
}

export function extractTomlSectionDescription(
    head: string,
    allowedSections: ReadonlySet<string>,
    sanitize: SanitizeLabelFn
): string | null {
    const body = stripBomAndShebang(head)
    let inAllowedSection = false
    let cursor = 0
    for (;;) {
        const step = readNextLine(body, cursor)
        if (step === null) break
        cursor = step.nextCursor
        const trimmed = step.line.trim()
        if (trimmed === '' || trimmed.startsWith('#')) continue
        if (trimmed.startsWith('[')) {
            const closeBracket = trimmed.indexOf(']')
            if (closeBracket > 1 && !trimmed.startsWith('[[')) {
                const section = trimmed.slice(1, closeBracket).trim().toLowerCase()
                inAllowedSection = allowedSections.has(section)
            } else {
                inAllowedSection = false
            }
            continue
        }
        if (!inAllowedSection) continue
        const eqIdx = trimmed.indexOf('=')
        if (eqIdx <= 0 || trimmed.slice(0, eqIdx).trim() !== 'description') continue
        const rawVal = extractQuotedTomlValue(trimmed.slice(eqIdx + 1).trim())
        if (rawVal !== null) {
            const cleaned = sanitize(rawVal)
            if (cleaned !== null) return cleaned
        }
    }
    return null
}
