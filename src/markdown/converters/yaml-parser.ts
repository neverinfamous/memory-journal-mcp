/**
 * memory-journal-mcp — Minimal YAML Frontmatter Parser
 *
 * Provides a minimal, zero-dependency YAML frontmatter parser for the external
 * importers (Obsidian, Logseq). Only supports the simple subset of YAML needed
 * for metadata extraction (scalars and simple arrays).
 *
 * This avoids introducing heavy dependencies like js-yaml, adhering to the
 * established pattern of zero-dependency parsers for better supply chain security.
 */

import { createNullProtoRecord } from '../../utils/type-guards.js'

/** Structure of extracted YAML frontmatter */
export type FrontmatterData = Record<string, string | string[]>;

/** Result of parsing a file with YAML frontmatter */
export interface YamlParseResult {
    metadata: FrontmatterData
    body: string
}

const FORBIDDEN_FRONTMATTER_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const MAX_FRONTMATTER_LINES = 500
export const MAX_FRONTMATTER_CONTENT_LENGTH = 512 * 1024

function assignFrontmatterKey(
    metadata: FrontmatterData,
    key: string,
    value: string | string[]
): void {
    const cleanKey = key.trim()
    if (cleanKey === '' || FORBIDDEN_FRONTMATTER_KEYS.has(cleanKey)) return
    Object.defineProperty(metadata, cleanKey, {
        value,
        enumerable: true,
        writable: true,
        configurable: true,
    })
}

function findNextLineBreak(
    content: string,
    pos: number
): { breakIdx: number; nextLineStart: number } | null {
    const nl = content.indexOf('\n', pos)
    const cr = content.indexOf('\r', pos)
    const breakIdx = nl === -1 ? cr : cr === -1 ? nl : Math.min(nl, cr)
    if (breakIdx === -1) return null
    const nextLineStart =
        content.charCodeAt(breakIdx) === 0x0d && content.charCodeAt(breakIdx + 1) === 0x0a
            ? breakIdx + 2
            : breakIdx + 1
    return { breakIdx, nextLineStart }
}

function extractFrontmatterHeaderBounds(
    content: string
): { fmLines: string[]; body: string } | null {
    const firstBreak = findNextLineBreak(content, 0)
    if (firstBreak === null) return null
    if (content.slice(0, firstBreak.breakIdx).trim() !== '---') return null

    const fmLines: string[] = []
    let pos = firstBreak.nextLineStart
    const maxPos = Math.min(content.length, pos + MAX_FRONTMATTER_CONTENT_LENGTH)
    while (pos < maxPos && fmLines.length < MAX_FRONTMATTER_LINES) {
        const nextBreak = findNextLineBreak(content, pos)
        const line =
            nextBreak === null ? content.slice(pos) : content.slice(pos, nextBreak.breakIdx)
        if (line.trim() === '---') {
            let bodyStart = nextBreak === null ? content.length : nextBreak.nextLineStart
            if (bodyStart < content.length && content.charCodeAt(bodyStart) === 0x0d) {
                bodyStart++
                if (bodyStart < content.length && content.charCodeAt(bodyStart) === 0x0a) {
                    bodyStart++
                }
            } else if (bodyStart < content.length && content.charCodeAt(bodyStart) === 0x0a) {
                bodyStart++
            }
            const rawBody = content.slice(bodyStart)
            return {
                fmLines,
                body: rawBody.includes('\r') ? rawBody.replace(/\r\n?/g, '\n') : rawBody,
            }
        }
        fmLines.push(line)
        if (nextBreak === null) break
        pos = nextBreak.nextLineStart
    }
    return null
}

function splitFlowArrayItems(itemsStr: string): string[] {
    const parts: string[] = []
    let buf = ''
    let quote: '"' | "'" | null = null
    for (let i = 0; i < itemsStr.length; i++) {
        const ch = itemsStr[i]
        if (ch === undefined) break
        if (quote !== null) {
            if (ch === '\\' && quote === '"' && i + 1 < itemsStr.length) {
                buf += itemsStr[++i] ?? ''
            } else if (ch === quote) {
                quote = null
                buf += ch
            } else {
                buf += ch
            }
        } else if (ch === '"' || ch === "'") {
            quote = ch
            buf += ch
        } else if (ch === ',') {
            parts.push(buf)
            buf = ''
        } else {
            buf += ch
        }
    }
    if (buf.length > 0 || parts.length > 0) parts.push(buf)
    return parts.map((s) => stripQuotes(s.trim())).filter(Boolean)
}

function parseYamlFrontmatterLines(fmLines: string[]): FrontmatterData {
    const metadata = createNullProtoRecord<string | string[]>()
    let currentArrayKey: string | null = null
    let currentArray: string[] = []

    for (const rawLine of fmLines) {
        const line = rawLine ?? ''
        const trimmed = line.trim()
        if (!trimmed || trimmed.startsWith('#')) continue

        if (trimmed.startsWith('-') && currentArrayKey) {
            currentArray.push(stripQuotes(trimmed.substring(1).trim()))
            continue
        }

        const colonIdx = line.indexOf(':')
        if (colonIdx <= 0) continue

        if (currentArrayKey) {
            assignFrontmatterKey(metadata, currentArrayKey, currentArray)
            currentArrayKey = null
            currentArray = []
        }

        const key = line.substring(0, colonIdx).trim()
        const val = line.substring(colonIdx + 1).trim()
        if (FORBIDDEN_FRONTMATTER_KEYS.has(key)) continue

        if (!val) {
            currentArrayKey = key
            currentArray = []
        } else if (val.startsWith('[') && val.endsWith(']')) {
            const itemsStr = val.substring(1, val.length - 1)
            assignFrontmatterKey(metadata, key, splitFlowArrayItems(itemsStr))
        } else {
            assignFrontmatterKey(metadata, key, stripQuotes(val))
        }
    }

    if (currentArrayKey) {
        assignFrontmatterKey(metadata, currentArrayKey, currentArray)
    }
    return metadata
}

/**
 * Extract and minimally parse YAML frontmatter from a markdown string.
 *
 * Handles:
 * - key: value
 * - key: [item1, item2]
 * - key:
 *     - item1
 *     - item2
 *
 * @param content Full markdown content
 * @returns Parsed frontmatter and remaining body text
 * [BOUNDARY] Inputs >512K UTF-16 code units (`MAX_FRONTMATTER_CONTENT_LENGTH`), frontmatter >500 lines, or unclosed `---` fences fail soft to empty metadata; forbidden prototype keys are silently dropped.
 */
export function parseYamlFrontmatter(content: string): YamlParseResult {
    const clean = content.charCodeAt(0) === 0xfeff ? content.slice(1) : content
    if (clean.length > MAX_FRONTMATTER_CONTENT_LENGTH || !clean.startsWith('---')) {
        return { metadata: createNullProtoRecord<string | string[]>(), body: clean }
    }
    const extracted = extractFrontmatterHeaderBounds(clean)
    if (extracted === null) {
        return { metadata: createNullProtoRecord<string | string[]>(), body: clean }
    }
    return {
        metadata: parseYamlFrontmatterLines(extracted.fmLines),
        body: extracted.body,
    }
}

function stripQuotes(str: string): string {
    if (
        str.length >= 2 &&
        ((str.startsWith('"') && str.endsWith('"')) || (str.startsWith("'") && str.endsWith("'")))
    ) {
        return str.substring(1, str.length - 1)
    }
    return str
}
