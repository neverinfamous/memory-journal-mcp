import { ConfigurationError } from '../../types/errors.js'

export interface CodexTomlServerEntry {
    readonly command: string
    readonly args?: readonly string[] | undefined
    readonly env?: Readonly<Record<string, string>> | undefined
}

export interface CodexTomlMergeResult {
    readonly status: 'created' | 'updated' | 'already_configured'
    readonly content: string
    readonly snippet: string
    readonly hasLegacySibling: boolean
}

const BARE_TOML_KEY_RE = /^[A-Za-z0-9_-]+$/

const TOML_BASIC_ESCAPES: ReadonlyMap<number, string> = new Map([
    [0x22, '\\"'],
    [0x5c, '\\\\'],
    [0x08, '\\b'],
    [0x09, '\\t'],
    [0x0a, '\\n'],
    [0x0c, '\\f'],
    [0x0d, '\\r'],
])

const TOML_KEY_ESCAPES: ReadonlyMap<string, string> = new Map([
    ['"', '"'],
    ['\\', '\\'],
    ['b', '\b'],
    ['f', '\f'],
    ['t', '\t'],
    ['n', '\n'],
    ['r', '\r'],
])

/**
 * [INVARIANT] TOML basic-string encoder escaping backslashes (`C:\\path\\to\\...`),
 * quotes, and control characters while rejecting embedded NUL bytes.
 */
export function escapeTomlBasicString(value: string): string {
    if (value.includes('\0')) {
        throw new ConfigurationError('TOML string value cannot contain NUL bytes.')
    }
    let out = '"'
    for (let i = 0; i < value.length; i++) {
        const code = value.charCodeAt(i)
        const mapped = TOML_BASIC_ESCAPES.get(code)
        if (mapped !== undefined) {
            out += mapped
            continue
        }
        if (code < 0x20 || code === 0x7f || (code >= 0x80 && code <= 0x9f)) {
            out += `\\u${code.toString(16).padStart(4, '0')}`
            continue
        }
        out += value[i] ?? ''
    }
    out += '"'
    return out
}

function formatTomlKeySegment(segment: string): string {
    return BARE_TOML_KEY_RE.test(segment) ? segment : escapeTomlBasicString(segment)
}

export function renderCodexMcpTomlSection(
    serverKey: string,
    entry: CodexTomlServerEntry,
    eol: '\n' | '\r\n' = '\n'
): string {
    const fmtKey = formatTomlKeySegment(serverKey)
    const lines: string[] = [
        `[mcp_servers.${fmtKey}]`,
        `command = ${escapeTomlBasicString(entry.command)}`,
    ]
    if (entry.args !== undefined && entry.args.length > 0) {
        const renderedArgs = entry.args.map((a) => escapeTomlBasicString(a)).join(', ')
        lines.push(`args = [${renderedArgs}]`)
    }
    const envEntries =
        entry.env !== undefined
            ? Object.entries(entry.env).filter(([k]) => k !== '__proto__' && k !== 'constructor' && k !== 'prototype')
            : []
    if (envEntries.length > 0) {
        lines.push('', `[mcp_servers.${fmtKey}.env]`)
        for (const [envKey, envVal] of envEntries) {
            lines.push(`${formatTomlKeySegment(envKey)} = ${escapeTomlBasicString(envVal)}`)
        }
    }
    return lines.join(eol)
}

interface ParsedTomlKeyPath {
    readonly segments: string[]
    readonly nextIndex: number
}

function skipInlineWs(source: string, idx: number): number {
    let cur = idx
    while (cur < source.length && (source[cur] === ' ' || source[cur] === '\t')) cur++
    return cur
}

function decodeTomlKeyEscape(
    source: string,
    escapeIdx: number
): { char: string; nextIndex: number } {
    const next = source[escapeIdx + 1]
    if (next === undefined) {
        throw new ConfigurationError('Malformed TOML key: trailing escape.')
    }
    const mapped = TOML_KEY_ESCAPES.get(next)
    if (mapped !== undefined) {
        return { char: mapped, nextIndex: escapeIdx + 2 }
    }
    if (next === 'u' || next === 'U') {
        const hexLen = next === 'u' ? 4 : 8
        const hex = source.slice(escapeIdx + 2, escapeIdx + 2 + hexLen)
        if (hex.length !== hexLen || !/^[0-9A-Fa-f]+$/.test(hex)) {
            throw new ConfigurationError(`Malformed TOML key: invalid \\${next} Unicode escape.`)
        }
        const cp = Number.parseInt(hex, 16)
        if ((cp >= 0xd800 && cp <= 0xdfff) || cp > 0x10ffff) {
            throw new ConfigurationError('Malformed TOML key: invalid Unicode scalar value.')
        }
        return { char: String.fromCodePoint(cp), nextIndex: escapeIdx + 2 + hexLen }
    }
    throw new ConfigurationError(`Malformed TOML key: unsupported escape sequence \\${next}.`)
}

function parseQuotedKeySegment(
    source: string,
    startIdx: number,
    quoteChar: '"' | "'"
): { value: string; nextIndex: number } {
    let idx = startIdx + 1
    let val = ''
    while (idx < source.length) {
        const ch = source[idx]
        if (ch === '\n' || ch === '\r') {
            throw new ConfigurationError('Malformed TOML key: unclosed quoted key segment.')
        }
        const code = ch?.charCodeAt(0) ?? 0
        if ((code < 0x20 && code !== 0x09) || code === 0x7f) {
            throw new ConfigurationError('Malformed TOML key: control character in quoted key.')
        }
        if (quoteChar === '"' && ch === '\\') {
            const decoded = decodeTomlKeyEscape(source, idx)
            val += decoded.char
            idx = decoded.nextIndex
            continue
        }
        if (ch === quoteChar) {
            return { value: val, nextIndex: idx + 1 }
        }
        val += ch ?? ''
        idx++
    }
    throw new ConfigurationError('Malformed TOML key: unclosed quoted key segment.')
}

function parseDottedKeyPath(
    source: string,
    startIdx: number,
    terminatorChar: ']' | '='
): ParsedTomlKeyPath {
    const segments: string[] = []
    let idx = skipInlineWs(source, startIdx)
    while (idx < source.length) {
        const ch = source[idx]
        if (ch === '"' || ch === "'") {
            if (source[idx + 1] === ch && source[idx + 2] === ch) {
                throw new ConfigurationError('Malformed TOML key: multiline strings are not valid keys.')
            }
            const parsed = parseQuotedKeySegment(source, idx, ch)
            segments.push(parsed.value)
            idx = skipInlineWs(source, parsed.nextIndex)
        } else {
            let end = idx
            while (end < source.length && BARE_TOML_KEY_RE.test(source[end] ?? '')) end++
            if (end === idx) {
                throw new ConfigurationError(`Malformed TOML key near offset ${String(idx)}.`)
            }
            segments.push(source.slice(idx, end))
            idx = skipInlineWs(source, end)
        }
        if (source[idx] === '.') {
            idx = skipInlineWs(source, idx + 1)
            continue
        }
        if (source[idx] === terminatorChar) {
            return { segments, nextIndex: idx }
        }
        throw new ConfigurationError(
            `Malformed TOML header or key assignment: expected '${terminatorChar}' near offset ${String(idx)}.`
        )
    }
    throw new ConfigurationError(`Malformed TOML: unclosed '${terminatorChar}' construct.`)
}

interface TomlTableSection {
    readonly segments: string[]
    readonly isArrayTable: boolean
    readonly startOffset: number
    endOffset: number
}

function advancePastLineEnd(source: string, idx: number): number {
    let cur = idx
    while (cur < source.length && source[cur] !== '\n') cur++
    return cur < source.length ? cur + 1 : cur
}

function scanStringLiteral(source: string, startIdx: number, quote: '"' | "'"): number {
    const isMultiline =
        source[startIdx] === quote &&
        source[startIdx + 1] === quote &&
        source[startIdx + 2] === quote
    let idx = startIdx + (isMultiline ? 3 : 1)
    while (idx < source.length) {
        const ch = source[idx]
        if (!isMultiline && (ch === '\n' || ch === '\r')) {
            throw new ConfigurationError('Malformed TOML: unclosed single-line string literal.')
        }
        if (quote === '"' && ch === '\\') {
            if (isMultiline && (source[idx + 1] === '\n' || source[idx + 1] === '\r')) {
                idx += source[idx + 1] === '\r' && source[idx + 2] === '\n' ? 3 : 2
                continue
            }
            if (!isMultiline && (idx + 1 >= source.length || source[idx + 1] === '\n' || source[idx + 1] === '\r')) {
                throw new ConfigurationError('Malformed TOML: unclosed single-line string literal.')
            }
            idx += 2
            continue
        }
        if (isMultiline) {
            if (ch === quote && source[idx + 1] === quote && source[idx + 2] === quote) {
                let closeEnd = idx + 3
                while (closeEnd - idx < 5 && source[closeEnd] === quote) closeEnd++
                if (source[closeEnd] === quote) {
                    throw new ConfigurationError('Malformed TOML: too many consecutive quotes in multiline string.')
                }
                return closeEnd
            }
        } else if (ch === quote) {
            return idx + 1
        }
        idx++
    }
    throw new ConfigurationError(
        `Malformed TOML: unclosed ${isMultiline ? 'multiline ' : ''}string literal.`
    )
}

function parseTomlTableHeaderLine(
    source: string,
    lineStartOffset: number,
    nonWs: number
): { section: TomlTableSection; nextIdx: number } {
    const isArray = source[nonWs + 1] === '['
    const keyStart = isArray ? nonWs + 2 : nonWs + 1
    const parsedHeader = parseDottedKeyPath(source, keyStart, ']')
    let afterClose = parsedHeader.nextIndex + 1
    if (isArray) {
        if (source[afterClose] !== ']') {
            throw new ConfigurationError('Malformed TOML array-of-tables header.')
        }
        afterClose++
    }
    const trail = skipInlineWs(source, afterClose)
    const trailCh = source[trail]
    if (trailCh !== undefined && trailCh !== '#' && trailCh !== '\r' && trailCh !== '\n') {
        throw new ConfigurationError(
            `Malformed TOML table header: unexpected trailing token near offset ${String(trail)}.`
        )
    }
    return {
        section: {
            segments: parsedHeader.segments,
            isArrayTable: isArray,
            startOffset: lineStartOffset,
            endOffset: source.length,
        },
        nextIdx: advancePastLineEnd(source, trail),
    }
}

function assertSafeTomlKeyAssignment(
    currentTableSegments: readonly string[],
    keySegments: readonly string[],
    serverKey: string,
    legacyKey: string
): boolean {
    const fullKeyPath = [...currentTableSegments, ...keySegments]
    if (fullKeyPath[0] !== 'mcp_servers') return false
    if (fullKeyPath.length === 1) {
        throw new ConfigurationError(
            "Cannot merge Codex TOML config: 'mcp_servers' is defined as a top-level inline value instead of a [mcp_servers.<name>] table."
        )
    }
    if (fullKeyPath[1] === serverKey && currentTableSegments.length < 2) {
        throw new ConfigurationError(
            `Cannot merge Codex TOML config: 'mcp_servers.${serverKey}' is defined as an inline/dotted key inside [mcp_servers]. Convert it to a [mcp_servers.${serverKey}] table first.`
        )
    }
    return fullKeyPath[1] === legacyKey
}

function trimTrailingEol(input: string): string {
    let end = input.length
    while (end > 0 && (input.charCodeAt(end - 1) === 0x0a || input.charCodeAt(end - 1) === 0x0d)) end--
    return end === input.length ? input : input.slice(0, end)
}

function trimLeadingEol(input: string): string {
    let start = 0
    while (start < input.length && (input.charCodeAt(start) === 0x0a || input.charCodeAt(start) === 0x0d)) start++
    return start === 0 ? input : input.slice(start)
}

function updateTomlValueNesting(
    ch: string,
    bracketDepth: number,
    braceDepth: number
): { bracketDepth: number; braceDepth: number } {
    if (ch === '[') return { bracketDepth: bracketDepth + 1, braceDepth }
    if (ch === ']') {
        if (bracketDepth === 0) throw new ConfigurationError('Malformed TOML: unmatched closing bracket "]".')
        return { bracketDepth: bracketDepth - 1, braceDepth }
    }
    if (ch === '{') return { bracketDepth, braceDepth: braceDepth + 1 }
    if (ch === '}') {
        if (braceDepth === 0) throw new ConfigurationError('Malformed TOML: unmatched closing brace "}".')
        return { bracketDepth, braceDepth: braceDepth - 1 }
    }
    return { bracketDepth, braceDepth }
}

function scanTomlDocument(
    source: string,
    serverKey: string,
    legacyKey: string
): { sections: TomlTableSection[]; hasLegacySibling: boolean } {
    const sections: TomlTableSection[] = []
    let currentTableSegments: string[] = []
    let hasLegacySibling = false
    let idx = 0
    let atLineStart = true
    let bracketDepth = 0
    let braceDepth = 0

    while (idx < source.length) {
        if (atLineStart) {
            const lineStartOffset = idx
            const nonWs = skipInlineWs(source, idx)
            const first = source[nonWs]
            if (first === undefined) break
            if (first === '\r' || first === '\n') {
                idx = first === '\r' && source[nonWs + 1] === '\n' ? nonWs + 2 : nonWs + 1
                continue
            }
            if (first === '#') {
                idx = advancePastLineEnd(source, nonWs + 1)
                continue
            }
            if (first === '[') {
                const { section, nextIdx } = parseTomlTableHeaderLine(source, lineStartOffset, nonWs)
                const prevSection = sections[sections.length - 1]
                if (prevSection !== undefined) prevSection.endOffset = lineStartOffset
                sections.push(section)
                currentTableSegments = section.segments
                idx = nextIdx
                continue
            }
            const parsedKey = parseDottedKeyPath(source, nonWs, '=')
            if (
                assertSafeTomlKeyAssignment(
                    currentTableSegments,
                    parsedKey.segments,
                    serverKey,
                    legacyKey
                )
            ) {
                hasLegacySibling = true
            }
            idx = parsedKey.nextIndex + 1
            atLineStart = false
            continue
        }

        const ch = source[idx]
        if (ch === '#') {
            idx = advancePastLineEnd(source, idx + 1)
            atLineStart = bracketDepth === 0 && braceDepth === 0
            continue
        }
        if (ch === '"' || ch === "'") {
            idx = scanStringLiteral(source, idx, ch)
            continue
        }
        if (ch === '\n') {
            idx++
            atLineStart = bracketDepth === 0 && braceDepth === 0
            continue
        }
        if (ch !== undefined) {
            const nextDepth = updateTomlValueNesting(ch, bracketDepth, braceDepth)
            bracketDepth = nextDepth.bracketDepth
            braceDepth = nextDepth.braceDepth
        }
        idx++
    }
    if (bracketDepth !== 0 || braceDepth !== 0) {
        throw new ConfigurationError('Malformed TOML: unclosed multiline array or inline table.')
    }
    return { sections, hasLegacySibling }
}

function spliceOwnedTomlSections(
    existingContent: string,
    sections: readonly TomlTableSection[],
    ownedSections: readonly TomlTableSection[],
    snippet: string,
    eol: '\n' | '\r\n'
): string {
    const firstOwned = ownedSections[0]
    const ownedSet = new Set(ownedSections)
    let cursor = 0
    const chunks: string[] = []
    for (const sec of sections) {
        if (!ownedSet.has(sec)) continue
        if (sec.startOffset > cursor) {
            const rawSlice = existingContent.slice(cursor, sec.startOffset)
            const cleaned = chunks.length === 0 ? trimTrailingEol(rawSlice) : trimTrailingEol(trimLeadingEol(rawSlice))
            if (cleaned.length > 0) chunks.push(cleaned)
        }
        if (sec === firstOwned) {
            chunks.push(snippet)
        }
        cursor = sec.endOffset
    }
    if (cursor < existingContent.length) {
        const rawTail = existingContent.slice(cursor)
        const cleanedTail = chunks.length === 0 ? trimTrailingEol(rawTail) : trimTrailingEol(trimLeadingEol(rawTail))
        if (cleanedTail.length > 0) chunks.push(cleanedTail)
    }
    return `${chunks.join(`${eol}${eol}`)}${eol}`
}

/**
 * [INTENT] Single-pass O(N) lexical TOML scanner & merger for Codex `.codex/config.toml`
 * without fragile multi-token regexes (`pattern-matching` invariant).
 * Preserves comments, multiline strings containing `[fake.headers]`, unrelated tables, and CRLF when present, otherwise LF.
 */
export function mergeCodexTomlConfig(
    existingContent: string | undefined,
    options: {
        serverKey?: string | undefined
        legacyServerKey?: string | undefined
        entry: CodexTomlServerEntry
        force?: boolean | undefined
    }
): CodexTomlMergeResult {
    const serverKey = options.serverKey ?? 'memory-journal-mcp'
    const legacyKey = options.legacyServerKey ?? 'memory-journal'
    const eol: '\n' | '\r\n' = existingContent?.includes('\r\n') === true ? '\r\n' : '\n'
    const snippet = renderCodexMcpTomlSection(serverKey, options.entry, eol)

    if (existingContent === undefined || existingContent.trim() === '') {
        return { status: 'created', content: `${snippet}${eol}`, snippet, hasLegacySibling: false }
    }

    const scanned = scanTomlDocument(existingContent, serverKey, legacyKey)
    let hasLegacySibling = scanned.hasLegacySibling
    const ownedSections: TomlTableSection[] = []
    for (const sec of scanned.sections) {
        if (sec.segments[0] === 'mcp_servers' && sec.segments[1] === legacyKey) hasLegacySibling = true
        if (sec.segments[0] === 'mcp_servers' && sec.segments[1] === serverKey) {
            if (sec.isArrayTable) {
                throw new ConfigurationError(
                    `Cannot merge Codex TOML config: '[[mcp_servers.${serverKey}]]' is an array-of-tables.`
                )
            }
            ownedSections.push(sec)
        }
    }

    if (ownedSections.length > 0 && options.force !== true) {
        return { status: 'already_configured', content: existingContent, snippet, hasLegacySibling }
    }
    if (ownedSections.length === 0) {
        const trimmedEnd = trimTrailingEol(existingContent)
        const separator = trimmedEnd.length > 0 ? `${eol}${eol}` : ''
        return { status: 'updated', content: `${trimmedEnd}${separator}${snippet}${eol}`, snippet, hasLegacySibling }
    }
    const mergedContent = spliceOwnedTomlSections(existingContent, scanned.sections, ownedSections, snippet, eol)
    return { status: 'updated', content: mergedContent, snippet, hasLegacySibling }
}
