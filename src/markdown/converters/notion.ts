/**
 * memory-journal-mcp — Notion Converter
 *
 * Normalizes Notion markdown exports.
 * Features:
 * - No frontmatter parsing (Notion exports are plain MD)
 * - Derives tags from the directory hierarchy
 * - Converts markdown image links to `> _Image: ..._` blockquotes
 * - Strips Notion internal file links to plain text
 * - Keeps an existing line-1 H1 title or synthesizes `# <filename>` if missing
 */

import type { ConvertedFile } from './index.js'
import type { FrontmatterData } from '../frontmatter.js'
import { posix } from 'node:path'
import { addBoundedTag, toBoundedTags, transformOutsideCodeFences } from './utils.js'

const NOTION_DRIVE_PREFIX_RE = /^[a-zA-Z]:/
const NOTION_HASH_SUFFIX_RE = /[ \t]{1,64}[a-f0-9]{32}$/i
const NOTION_NON_ALNUM_RE = /[^a-z0-9]+/g
const NOTION_TRIM_DASH_RE = /^-+|-+$/g
const NOTION_MD_LINK_RE = /\[([^\][\r\n]{1,500})\]\([^()\r\n]{1,500}\.md\)/gi
const NOTION_IMAGE_LINK_RE = /!\[([^\][\r\n]{0,500})\]\([^()\r\n]{1,500}\)/gi
const NOTION_MD_EXT_RE = /\.md$/i

function extractNotionDirectoryTags(posixFile: string, mergedTags: Set<string>): void {
    // Notion nested exports look like: "Engineering a8f9.../Architecture f7e.../My Doc.md"
    const dir = posix.dirname(posixFile)
    if (!dir || dir === '.' || dir === posix.parse(dir).root) return
    for (const part of dir.split('/')) {
        // Remove the Notion 32-char hex hash suffix and Windows drive prefix if present
        const cleanName = part
            .trim()
            .replace(NOTION_DRIVE_PREFIX_RE, '')
            .replace(NOTION_HASH_SUFFIX_RE, '')
            .trim()
        if (!cleanName) continue
        const tag = cleanName
            .toLowerCase()
            .replace(NOTION_NON_ALNUM_RE, '-')
            .replace(NOTION_TRIM_DASH_RE, '')
        if (tag) addBoundedTag(mergedTags, tag)
    }
}

export function convertNotion(
    content: string,
    filename: string,
    defaultEntryType?: string
): ConvertedFile {
    const posixFile = filename.replace(/\\/g, '/')
    const mjMeta: FrontmatterData = {
        source: 'notion',
        entry_type: defaultEntryType ?? 'other',
    }

    const mergedTags = new Set<string>()
    extractNotionDirectoryTags(posixFile, mergedTags)

    let processedBody = transformOutsideCodeFences(content, (segment) => {
        let next = segment
        if (next.includes('![') && next.includes('](')) {
            next = next.replace(NOTION_IMAGE_LINK_RE, '> _Image: $1_')
        }
        if (next.includes('](')) {
            next = next.replace(NOTION_MD_LINK_RE, '$1')
        }
        return next
    })

    // Check for a title in the first line
    const firstNewline = processedBody.indexOf('\n')
    const firstLine = (firstNewline === -1 ? processedBody : processedBody.slice(0, firstNewline)).trim()
    
    if (!firstLine.startsWith('# ')) {
        // Fallback title from filename (removing the hash)
        const base = posix.basename(posixFile).replace(NOTION_MD_EXT_RE, '')
        const cleanTitle = base.trim().replace(NOTION_HASH_SUFFIX_RE, '').trim()
        if (cleanTitle && !processedBody.startsWith('# ')) {
            processedBody = `# ${cleanTitle}\n\n${processedBody}`
        }
    }

    if (mergedTags.size > 0) {
        mjMeta.tags = toBoundedTags(mergedTags)
    }

    // Heuristic entry type inference
    if (!defaultEntryType) {
        if (mergedTags.has('meeting-notes') || /meeting notes/i.test(processedBody)) {
            mjMeta.entry_type = 'meeting_notes'
        } else if (mergedTags.has('decision') || /decision log/i.test(processedBody)) {
            mjMeta.entry_type = 'project_decision'
        }
    }

    return {
        filename,
        metadata: mjMeta,
        body: processedBody.trim(),
    }
}
