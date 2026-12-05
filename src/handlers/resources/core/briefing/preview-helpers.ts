/**
 * Briefing — shared preview extraction.
 *
 * [INVARIANT] Every briefing/graph/agent-context preview goes through `extractPreview` so the
 * Journal row, Active threads, `memory://graph` nodes and session-entry lists agree on marker
 * stripping, CMS-04 heading skipping and home-path redaction. Callers fence the result.
 */

const PREVIEW_FENCE_OPEN_RE = /^<untrusted_remote_content>\r?\n?/i
const PREVIEW_FENCE_CLOSE_RE = /\r?\n?<\/untrusted_remote_content>$/i
const CLOSING_FENCE_TAG_RE = /<\/untrusted_remote_content>/i
const INLINE_FENCE_TAG_RE = /<\/?untrusted_remote_content>/gi

/** CMS-04 session-summary H2 headings and standalone `# Session Summary` carry no signal alone. */
const CMS_HEADING_RE =
    /^#{1,6}[^\w#]*(?:Session Summary(?:\s*:\s*(?:Accomplished|Unfinished\s*\/\s*Blocked|Context for Next Session|Commits))?|Accomplished|Unfinished\s*\/\s*Blocked|Context for Next Session|Commits)\s*(?::\s*)?$/i
/** Inline legacy form `## Accomplished - did X`. */
const CMS_INLINE_HEADING_RE =
    /^#{1,6}[^\w#]*(?:Accomplished|Unfinished\s*\/\s*Blocked|Context for Next Session|Commits)\s*[-:–—]\s*/i
/** Commit-narrative trailer lines (`Commit: <sha>`, `**Commit**: <sha>`) duplicate `→#id`. */
const COMMIT_TRAILER_RE = /^(?:\*\*)?Commit:?(?:\*\*)?:?\s*`?[0-9a-f]{7,40}`?\s*$/i
/** CommonMark code fence openers (` ``` ` with no backticks in info string, or `~~~`) and horizontal rules. */
const CODE_FENCE_OPEN_RE = /^[ ]{0,3}(?:(`{3,})[^`]*$|(~{3,}))/
const HORIZONTAL_RULE_RE = /^(?:[-*_][ \t]*){3,}$/
const SETEXT_UNDERLINE_RE = /^=+\s*$/
const TABLE_SEPARATOR_RE = /^\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)*\|?$/
const TABLE_ROW_RE = /^\|.+\|$/
const HTML_COMMENT_LINE_RE = /^<!--[\s\S]*-->$/
const ATX_HEADING_RE = /^#{1,6}(?:[ \t]|$)/

const LEADING_MARKER_RES: readonly RegExp[] = [
    /^#{1,6}\s+/,
    /^>\s*/,
    /^\[!(?:NOTE|TIP|IMPORTANT|WARNING|CAUTION)\](?:\s+|$)/i,
    /^[-*+•]\s+/,
    /^\d+[.)]\s+/,
    /^\[[ xX]\]\s+/,
]

/** Abbreviations and numbered-list prefixes that end in `.` without ending a sentence. */
const NON_SENTENCE_END_RE = /(?:^|[\s(])(?:e\.g|i\.e|vs|etc|cf|al|dr|mr|mrs|ms|jr|sr|no|fig|eq|ref|v\d+|\d+)\.$/i

const WIN_BRAIN_PATH_RE =
    /[A-Za-z]:(?:\\{1,2}|\/)Users(?:\\{1,2}|\/)[^\\/\r\n<>`"')\].,:;]+(?:\.[^\\/\r\n<>`"')\].,:;]+)*(?:\\{1,2}|\/)\.gemini(?:\\{1,2}|\/)antigravity(?:-ide)?(?:\\{1,2}|\/)brain/gi
const POSIX_BRAIN_PATH_RE =
    /(?<![\w.])(?:\/mnt\/[A-Za-z])?\/(?:home|Users)\/[^/\r\n<>`"')\].,:;]+(?:\.[^/\r\n<>`"')\].,:;]+)*\/\.gemini\/antigravity(?:-ide)?\/brain/gi
const WIN_DESKTOP_PATH_RE =
    /[A-Za-z]:(?:\\{1,2}|\/)Users(?:\\{1,2}|\/)[^\\/\r\n<>`"')\].,:;]+(?:\.[^\\/\r\n<>`"')\].,:;]+)*(?:\\{1,2}|\/)Desktop/gi
const POSIX_DESKTOP_PATH_RE =
    /(?<![\w.])(?:\/mnt\/[A-Za-z])?\/(?:home|Users)\/[^/\r\n<>`"')\].,:;]+(?:\.[^/\r\n<>`"')\].,:;]+)*\/Desktop/gi
const WIN_HOME_PATH_RE =
    /[A-Za-z]:(?:\\{1,2}|\/)Users(?:\\{1,2}|\/)[^\\/\s<>`"')\].,:;]+(?:\.[^\\/\s<>`"')\].,:;]+)*/gi
const WSL_HOME_PATH_RE =
    /(?<![\w.~])\/mnt\/[A-Za-z]\/Users\/[^/\s<>`"')\].,:;]+(?:\.[^/\s<>`"')\].,:;]+)*/gi
const POSIX_HOME_PATH_RE =
    /(?<![\w.~])\/(?:home|Users)\/[^/\s<>`"')\].,:;]+(?:\.[^/\s<>`"')\].,:;]+)*/g

/** Collapse machine-local home directories (Windows, JSON-escaped Windows, WSL2, POSIX). */
export function redactHomePaths(text: string): string {
    if (!text.includes('/') && !text.includes('\\')) return text
    return text
        .replace(WIN_BRAIN_PATH_RE, '<appDataDir>/brain')
        .replace(POSIX_BRAIN_PATH_RE, '<appDataDir>/brain')
        .replace(WIN_DESKTOP_PATH_RE, '<desktop>')
        .replace(POSIX_DESKTOP_PATH_RE, '<desktop>')
        .replace(WIN_HOME_PATH_RE, '~')
        .replace(WSL_HOME_PATH_RE, '~')
        .replace(POSIX_HOME_PATH_RE, '~')
}

function unwrapSinglePreviewFence(trimmed: string): string | null {
    const openMatch = PREVIEW_FENCE_OPEN_RE.exec(trimmed)
    const closeMatch = PREVIEW_FENCE_CLOSE_RE.exec(trimmed)
    if (openMatch === null || closeMatch === null) return null
    const closeStart = trimmed.length - closeMatch[0].length
    if (closeStart < openMatch[0].length) return null
    const inner = trimmed.slice(openMatch[0].length, closeStart)
    if (CLOSING_FENCE_TAG_RE.test(inner)) return null
    return inner.includes('&')
        ? inner.replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&')
        : inner
}

function unwrapFence(content: string): string {
    let current = content
    for (let pass = 0; pass < 8; pass++) {
        const trimmed = current.trim()
        const unwrapped = unwrapSinglePreviewFence(trimmed)
        const next =
            unwrapped ??
            (INLINE_FENCE_TAG_RE.test(trimmed)
                ? trimmed.replace(INLINE_FENCE_TAG_RE, '')
                : current)
        INLINE_FENCE_TAG_RE.lastIndex = 0
        if (next === current) break
        current = next
    }
    return current
}

function isClosingCodeFence(line: string, fenceChar: string, fenceLen: number): boolean {
    let idx = 0
    while (idx < 3 && line[idx] === ' ') idx++
    let count = 0
    while (line[idx] === fenceChar) {
        count++
        idx++
    }
    if (count < fenceLen) return false
    return line.slice(idx).trim() === ''
}

function stripLeadingMarkers(line: string): string {
    let out = line.trim().replace(CMS_INLINE_HEADING_RE, '')
    for (let pass = 0; pass < 4; pass++) {
        const before = out
        for (const re of LEADING_MARKER_RES) out = out.replace(re, '')
        out = out.trimStart()
        if (out === before) break
    }
    return out
}

const PAIRED_BOLD_RE =
    /(?<![A-Za-z0-9/\\)])\*\*(?!\s|[/\\])([^*\r\n]+?)(?<!\s|[/\\])\*\*(?![A-Za-z0-9/\\(])/g
const SESSION_SUMMARY_PREFIX_RE = /^Session Summary:\s*/i

function maskBacktickSpans(text: string): string {
    let masked = ''
    let i = 0
    let segStart = 0
    while (i < text.length) {
        if (text[i] !== '`') {
            i++
            continue
        }
        let run = 1
        while (i + run < text.length && text[i + run] === '`') run++
        const tickSeq = '`'.repeat(run)
        let searchFrom = i + run
        let closeEnd = -1
        while (searchFrom < text.length) {
            const closeIdx = text.indexOf(tickSeq, searchFrom)
            if (closeIdx === -1) break
            let end = closeIdx + run
            while (end < text.length && text[end] === '`') end++
            if (end - closeIdx === run) {
                closeEnd = end
                break
            }
            searchFrom = end
        }
        if (closeEnd === -1) {
            i += run
            continue
        }
        masked += text.slice(segStart, i) + '\0'.repeat(closeEnd - i)
        i = closeEnd
        segStart = i
    }
    return segStart === 0 ? text : masked + text.slice(segStart)
}

function stripBoldOutsideBackticks(text: string): string {
    if (!text.includes('**')) return text
    if (!text.includes('`')) return text.replace(PAIRED_BOLD_RE, '$1')
    const masked = maskBacktickSpans(text)
    let out = ''
    let cursor = 0
    PAIRED_BOLD_RE.lastIndex = 0
    let match: RegExpExecArray | null
    while ((match = PAIRED_BOLD_RE.exec(masked)) !== null) {
        const start = match.index
        const end = start + match[0].length
        out += text.slice(cursor, start) + text.slice(start + 2, end - 2)
        cursor = end
    }
    return cursor === 0 ? text : out + text.slice(cursor)
}

function stripBoldAndSummaryPrefix(stripped: string): string {
    // [INVARIANT] Strip paired `**bold**` outside backtick spans without mangling globs (`**/src`, `dist/**`) or `(a+b)**(c+d)`.
    return stripBoldOutsideBackticks(stripped)
        .replace(SESSION_SUMMARY_PREFIX_RE, '')
        .trim()
}

/** Meaningful content lines: markers stripped, CMS-04 headings, code fences, HRs and trailers dropped. */
export function previewLines(
    content: string | null | undefined,
    options: { skipHeadings?: boolean } = {}
): string[] {
    if (content === null || content === undefined || content === '') return []
    const lines: string[] = []
    let openFenceChar: string | null = null
    let openFenceLen = 0
    for (const raw of redactHomePaths(unwrapFence(content)).split(/\r\n|\r|\n/)) {
        const lineNoCr = raw.replace(/\r$/, '')
        if (openFenceChar === null) {
            const openMatch = CODE_FENCE_OPEN_RE.exec(lineNoCr)
            const fenceMarker = openMatch?.[1] ?? openMatch?.[2]
            if (fenceMarker !== undefined) {
                openFenceChar = fenceMarker[0] ?? '`'
                openFenceLen = fenceMarker.length
                continue
            }
        } else {
            if (isClosingCodeFence(lineNoCr, openFenceChar, openFenceLen)) {
                openFenceChar = null
                openFenceLen = 0
            }
            continue
        }
        const trimmed = raw.trim()
        if (
            trimmed === '' ||
            (options.skipHeadings === true && ATX_HEADING_RE.test(trimmed)) ||
            HORIZONTAL_RULE_RE.test(trimmed) ||
            SETEXT_UNDERLINE_RE.test(trimmed) ||
            TABLE_SEPARATOR_RE.test(trimmed) ||
            TABLE_ROW_RE.test(trimmed) ||
            HTML_COMMENT_LINE_RE.test(trimmed) ||
            CMS_HEADING_RE.test(trimmed) ||
            COMMIT_TRAILER_RE.test(trimmed)
        ) {
            continue
        }
        const strippedLeading = stripLeadingMarkers(trimmed)
        if (COMMIT_TRAILER_RE.test(strippedLeading)) continue
        const line = stripBoldAndSummaryPrefix(strippedLeading)
        if (line.length > 0) lines.push(line)
    }
    return lines
}

/** Avoid splitting a UTF-16 surrogate pair (e.g. emoji) at `index`. */
function safeSliceEnd(text: string, index: number): number {
    if (index <= 0 || index >= text.length) return index
    const code = text.charCodeAt(index - 1)
    return code >= 0xd800 && code <= 0xdbff ? index - 1 : index
}

function findSentenceBoundary(probe: string, minLen: number): string | null {
    for (let i = probe.length - 2; i >= minLen; i--) {
        const ch = probe[i]
        const next = probe[i + 1]
        if ((ch === '.' || ch === '?' || ch === '!') && next !== undefined && /\s/.test(next)) {
            const candidate = probe.slice(0, i + 1)
            if (ch === '.' && NON_SENTENCE_END_RE.test(candidate)) continue
            return candidate
        }
    }
    return null
}

/** Trailing punctuation that already separates clauses when joining multi-line previews. */
const CLAUSE_END_PUNCT_RE = /[.!?;:–—]$/

function joinPreviewLines(lines: readonly string[]): string {
    let out = lines[0] ?? ''
    for (let i = 1; i < lines.length; i++) {
        const next = lines[i] ?? ''
        out += CLAUSE_END_PUNCT_RE.test(out) ? ` ${next}` : `; ${next}`
    }
    return out
}

/** Find the last unclosed CommonMark backtick run in `text` (`runLen === 0` when balanced). */
function findOpenBacktickRun(text: string): { runLen: number; index: number } {
    let openRunLen = 0
    let openIndex = -1
    let i = 0
    while (i < text.length) {
        if (text.charCodeAt(i) !== 96) {
            i++
            continue
        }
        const start = i
        while (i < text.length && text.charCodeAt(i) === 96) i++
        const runLen = i - start
        if (openRunLen === 0) {
            openRunLen = runLen
            openIndex = start
        } else if (runLen === openRunLen) {
            openRunLen = 0
            openIndex = -1
        }
    }
    return { runLen: openRunLen, index: openIndex }
}

/** Drop an unclosed trailing inline backtick span so GFM table cells never bleed across ` ¦ `. */
function balanceTrailingBackticks(text: string): string {
    const { runLen, index } = findOpenBacktickRun(text)
    if (runLen === 0) return text
    const trimmed = index > 0 ? text.slice(0, index).trimEnd() : ''
    return trimmed.length > 0 ? trimmed : text.replace(/`/g, '')
}

/** Index of the last identifier separator (`/`, `-`, `.`, `_`) in `text`, or `-1`. */
function lastIdentifierSeparator(text: string): number {
    for (let i = text.length - 1; i >= 0; i--) {
        const ch = text[i]
        if (ch === '/' || ch === '-' || ch === '.' || ch === '_') return i
    }
    return -1
}

/** Clip to `length`, preferring a sentence boundary, then a word boundary. */
export function clipPreview(text: string, length: number): string {
    if (text.length <= length) return balanceTrailingBackticks(text)
    // [INVARIANT] Probe one char past the cut so `commit.ts` is not mistaken for a sentence end.
    const probe = text.slice(0, length + 1)
    const sentence = findSentenceBoundary(probe, Math.floor(length * 0.4) + 1)
    if (sentence !== null) return balanceTrailingBackticks(sentence)
    const cut = safeSliceEnd(text, length)
    const truncated = text.slice(0, cut)
    const lastSpace = truncated.lastIndexOf(' ')
    const boundary = lastSpace > length * 0.6 ? lastSpace : cut
    const slice = text.slice(0, safeSliceEnd(text, boundary)).trimEnd()
    const open = findOpenBacktickRun(slice)
    // [INVARIANT] If clipping landed inside an author-balanced code span and dropping it would
    // collapse the preview below 60% of the budget, close the span within `length` so `…` still
    // fits `length + 1` for `sliceUntrustedInline`. Stray unclosed author backticks still drop.
    if (open.runLen > 0) {
        const closingRun = '`'.repeat(open.runLen)
        const droppedLen = open.index > 0 ? slice.slice(0, open.index).trimEnd().length : 0
        if (
            droppedLen < Math.floor(length * 0.6) &&
            text.includes(closingRun, slice.length)
        ) {
            const maxContentLen = Math.max(open.index + open.runLen, length - open.runLen)
            const capped =
                slice.length > maxContentLen
                    ? slice.slice(0, safeSliceEnd(slice, maxContentLen))
                    : slice
            const inner = capped.slice(open.index + open.runLen).replace(/`+$/, '')
            if (inner.length > 0) {
                // [INVARIANT] Place `…` inside the closed span so a clipped token never reads as a
                // complete identifier; back up to the last `/`, `-`, `.` or `_` separator when that
                // keeps >= 50% of the clipped span text. Total length stays `<= length + 1`.
                const sepIdx = lastIdentifierSeparator(inner)
                const trimmedInner = sepIdx >= Math.ceil(inner.length * 0.5) ? inner.slice(0, sepIdx + 1) : inner
                return `${capped.slice(0, open.index + open.runLen)}${trimmedInner}…${closingRun}`
            }
        }
    }
    const balanced = balanceTrailingBackticks(slice)
    return `${balanced}…`
}

/** Threshold below which a terse first line joins the next line in `firstLineOnly` mode. */
const TERSE_FIRST_LINE_MAX = 20

/**
 * Unfenced preview text. `firstLineOnly` returns the first meaningful line (labels),
 * joining the second line with ` — ` when the first line is a terse heading (`< 20` chars, no sentence end);
 * otherwise meaningful lines are joined cleanly (` ` after punctuation, `; ` between clauses/bullets).
 */
export function extractPreview(
    content: string | null | undefined,
    length: number,
    options: { firstLineOnly?: boolean; skipHeadings?: boolean } = {}
): string {
    const lines = previewLines(content, options.skipHeadings === true ? { skipHeadings: true } : {})
    if (lines.length === 0) return ''
    let text: string
    if (options.firstLineOnly === true) {
        const first = lines[0] ?? ''
        const second = lines[1]
        text =
            first.length < TERSE_FIRST_LINE_MAX &&
            !/[.!?]$/.test(first) &&
            second !== undefined &&
            second.length >= 4
                ? `${first} — ${second}`
                : first
    } else {
        text = joinPreviewLines(lines)
    }
    return clipPreview(text, length)
}
