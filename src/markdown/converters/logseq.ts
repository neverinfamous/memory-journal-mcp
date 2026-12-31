/**
 * memory-journal-mcp — Logseq Converter
 *
 * Normalizes Logseq markdown exports.
 * Features:
 * - Parses YAML frontmatter
 * - Preserves block hierarchy (`- ` bullets) while stripping property lines
 * - Strips `[[page refs]]` to plain text
 * - Extracts `#tags` plus `tags::` and `date::` inline properties (other `key:: value` lines are stripped)
 * - Normalizes task markers (`TODO`, `LATER`, `NOW`, `DONE`)
 */

import type { ConvertedFile } from './index.js'
import type { FrontmatterData } from '../frontmatter.js'
import { posix } from 'node:path'
import { parseYamlFrontmatter } from './yaml-parser.js'
import {
    addBoundedTag,
    extractTags,
    formatToISODate,
    isClosingCodeFence,
    toBoundedTags,
} from './utils.js'

const LOGSEQ_PROP_RE = /^([ \t]*)([a-zA-Z0-9_-]+)::[ \t]+([^\s\r\n][^\r\n]*)$/
const LOGSEQ_TAG_SPLIT_RE = /[, ]+/
const LOGSEQ_LEADING_HASH_RE = /^#/
const LOGSEQ_TODO_RE = /^\s*-\s+(?:TODO|LATER|NOW)\b/
const LOGSEQ_TODO_REPLACE_RE = /^(\s*-\s+)(?:TODO|LATER|NOW)\s+/
const LOGSEQ_DONE_RE = /^\s*-\s+DONE\b/
const LOGSEQ_DONE_REPLACE_RE = /^(\s*-\s+)DONE\s+/
const LOGSEQ_INLINE_TAG_RE = /(^|\s)#([a-zA-Z0-9_-]{1,128})\b/g
const LOGSEQ_WIKILINK_RE = /\[\[([^\][\r\n]{1,500})\]\]/g
const LOGSEQ_JOURNAL_DATE_RE = /\b(\d{4}_\d{2}_\d{2})\b/
const LOGSEQ_JOURNALS_PATH_RE = /(?:^|\/)journals\//i
const LOGSEQ_FENCE_RE = /^(?:(`{3,})[^`]*$|(~{3,}))/
const LOGSEQ_CR_RE = /\r\n?/g

function applyLogseqPropertyLine(
    line: string,
    mjMeta: FrontmatterData,
    mergedTags: Set<string>
): boolean {
    const propMatch = LOGSEQ_PROP_RE.exec(line)
    if (propMatch === null) return false
    const [, , key, val] = propMatch
    const k = key?.toLowerCase()
    const v = val?.trim()
    if (k === 'tags' && v !== undefined && v !== '') {
        for (const rawTag of v.split(LOGSEQ_TAG_SPLIT_RE)) {
            const trimmed = rawTag.trim()
            if (trimmed !== '') addBoundedTag(mergedTags, trimmed.replace(LOGSEQ_LEADING_HASH_RE, ''))
        }
    } else if (k === 'date' && v !== undefined && v !== '') {
        const formatted = formatToISODate(v)
        if (formatted !== undefined) {
            mjMeta.timestamp = formatted
        }
    }
    return true
}

function transformLogseqLine(
    rawLine: string,
    mjMeta: FrontmatterData,
    mergedTags: Set<string>
): { line: string | null; hasTask: boolean; hasDoneTask: boolean } {
    let line = rawLine
    if (line.includes('::') && applyLogseqPropertyLine(line, mjMeta, mergedTags)) {
        return { line: null, hasTask: false, hasDoneTask: false }
    }

    let hasTask = false
    let hasDoneTask = false
    if (line.includes('-')) {
        if (LOGSEQ_TODO_RE.test(line)) {
            line = line.replace(LOGSEQ_TODO_REPLACE_RE, '$1[ ] ')
            hasTask = true
        } else if (LOGSEQ_DONE_RE.test(line)) {
            line = line.replace(LOGSEQ_DONE_REPLACE_RE, '$1[x] ')
            hasDoneTask = true
        }
    }

    if (line.includes('#')) {
        for (const match of line.matchAll(LOGSEQ_INLINE_TAG_RE)) {
            if (match[2]) addBoundedTag(mergedTags, match[2].toLowerCase())
        }
    }

    if (line.includes('[[')) {
        line = line.replace(LOGSEQ_WIKILINK_RE, (_match: string, inner: string) => {
            const parts = inner.split('|')
            return (parts.length > 1 ? parts[1] : parts[0]) ?? ''
        })
    }

    return { line: line.trim() === '-' ? null : line, hasTask, hasDoneTask }
}

function inferLogseqEntryMetadata(
    filename: string,
    defaultEntryType: string | undefined,
    hasTasks: boolean,
    hasDoneTasks: boolean,
    mjMeta: FrontmatterData
): void {
    const posixFile = filename.replace(/\\/g, '/')
    const baseFilename = posix.basename(posixFile)
    const journalMatch = LOGSEQ_JOURNAL_DATE_RE.exec(baseFilename)
    if (journalMatch?.[1] && !mjMeta.timestamp) {
        const formatted = formatToISODate(`${journalMatch[1].replace(/_/g, '-')}T12:00:00Z`)
        if (formatted !== undefined) {
            mjMeta.timestamp = formatted
        }
    }
    if (defaultEntryType) return
    if (journalMatch || LOGSEQ_JOURNALS_PATH_RE.test(posixFile)) {
        mjMeta.entry_type = 'standup'
    } else if (hasDoneTasks && !hasTasks) {
        mjMeta.entry_type = 'feature_implementation'
    } else if (hasTasks) {
        mjMeta.entry_type = 'planning'
    }
}

export function convertLogseq(
    content: string,
    filename: string,
    defaultEntryType?: string
): ConvertedFile {
    const { metadata: yamlMeta, body } = parseYamlFrontmatter(content)
    const mjMeta: FrontmatterData = {
        source: 'logseq',
        entry_type: defaultEntryType ?? 'other',
    }
    const mergedTags = new Set<string>()
    extractTags(yamlMeta, mergedTags, 'alias')

    const processedLines: string[] = []
    let hasTasks = false
    let hasDoneTasks = false

    const cleanBody = body.charCodeAt(0) === 0xfeff ? body.slice(1) : body
    const normalizedBody = cleanBody.includes('\r') ? cleanBody.replace(LOGSEQ_CR_RE, '\n') : cleanBody
    const mayHaveFence = normalizedBody.includes('```') || normalizedBody.includes('~~~')
    let openFence: { marker: string; minLen: number } | undefined
    for (const rawLine of normalizedBody.split('\n')) {
        const line = rawLine ?? ''
        // [INVARIANT] Use line.trimStart() instead of transformOutsideCodeFences because Logseq outliner code fences are frequently indented >= 4 spaces or tabs under nested bullets (which CommonMark's 0-3 space rule would skip).
        const trimmedLine = line.trimStart()
        if (openFence !== undefined) {
            if (isClosingCodeFence(trimmedLine, openFence.marker, openFence.minLen)) {
                openFence = undefined
            }
            processedLines.push(line)
            continue
        }
        const firstCh = trimmedLine.charCodeAt(0)
        if (mayHaveFence && (firstCh === 0x60 || firstCh === 0x7e)) {
            const fenceMatch = LOGSEQ_FENCE_RE.exec(trimmedLine)
            const marker = fenceMatch?.[1] ?? fenceMatch?.[2]
            if (marker !== undefined) {
                openFence = { marker: marker[0] ?? '`', minLen: marker.length }
                processedLines.push(line)
                continue
            }
        }
        const outcome = transformLogseqLine(line, mjMeta, mergedTags)
        if (outcome.hasTask) hasTasks = true
        if (outcome.hasDoneTask) hasDoneTasks = true
        if (outcome.line !== null) processedLines.push(outcome.line)
    }

    if (mergedTags.size > 0) {
        mjMeta.tags = toBoundedTags(mergedTags)
    }
    inferLogseqEntryMetadata(filename, defaultEntryType, hasTasks, hasDoneTasks, mjMeta)

    return {
        filename,
        metadata: mjMeta,
        body: processedLines.join('\n').trim(),
    }
}
