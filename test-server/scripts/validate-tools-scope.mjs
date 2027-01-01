import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { splitMarkdownTableRow } from './standardize/helpers.mjs'

const JS_FENCE_OPEN_RE = /^[ \t]*(`{3,})\s*(?:javascript|js|ts|typescript)(?:\s|$)/i
const ANY_FENCE_OPEN_RE = /^[ \t]*(`{3,})/
const MD_HEADING_RE = /^#{1,6}\s/
const CODEMODE_TAG_SCOPE_CALL_RE =
    /\bmj\.(?:admin\.(?:mergeTags|updateEntry|deleteEntry|restoreEntry|addToVectorIndex|rebuildVectorIndex|batchUpdateEntries|batchDeleteEntries|batchDelete|bulkUpdate|bulkDelete)|core\.(?:listTags|getEntryById|getEntryHistory|history)|relationships\.(?:linkEntries|unlinkEntries|visualizeRelationships)|search\.semanticSearch)\s*\(/g
const OUTER_HINT_WS_RE = /workspace_id\s*[:=]\s*["']test-ws["']/
const WORKSPACE_ID_KEY_RE = /\bworkspace_id\s*:/

function hasOuterTestWsHint(line) {
    const marker = 'mj_execute_code'
    let from = 0
    while (from < line.length) {
        const idx = line.indexOf(marker, from)
        if (idx === -1) return false
        const tailStart = idx + marker.length
        if (OUTER_HINT_WS_RE.test(line.slice(tailStart, tailStart + 120))) return true
        from = tailStart
    }
    return false
}

function hasHeaderOuterTestWsHint(blockBody) {
    const lines = blockBody.split(/\r?\n/, 4)
    const commentLines = []
    for (const line of lines) {
        const trimmed = line.trim()
        if (trimmed === '') continue
        if (!trimmed.startsWith('//')) break
        commentLines.push(trimmed)
    }
    if (commentLines.length === 0) return false
    const header = commentLines.join(' ')
    const marker = 'mj_execute_code'
    let from = 0
    while (from < header.length) {
        const idx = header.indexOf(marker, from)
        if (idx === -1) return false
        const winStart = Math.max(0, idx - 160)
        const winEnd = idx + marker.length + 120
        if (OUTER_HINT_WS_RE.test(header.slice(winStart, winEnd))) return true
        from = idx + marker.length
    }
    return false
}

function stripJsCommentsAndStrings(source) {
    let out = ''
    let quote = null
    let inLineComment = false
    let inBlockComment = false
    for (let i = 0; i < source.length; i++) {
        const ch = source[i]
        const next = source[i + 1] ?? ''
        if (inLineComment) {
            if (ch === '\n' || ch === '\r') {
                inLineComment = false
                out += ch
            }
            continue
        }
        if (inBlockComment) {
            if (ch === '*' && next === '/') {
                inBlockComment = false
                i++
                out += ' '
            }
            continue
        }
        if (quote !== null) {
            if (ch === '\\') {
                i++
                continue
            }
            if (ch === quote) {
                quote = null
                out += ' '
            }
            continue
        }
        if (ch === '/' && next === '/') {
            inLineComment = true
            i++
            continue
        }
        if (ch === '/' && next === '*') {
            inBlockComment = true
            i++
            continue
        }
        if (ch === '"' || ch === "'" || ch === '`') {
            quote = ch
            out += ' '
            continue
        }
        out += ch
    }
    return out
}

function countLineAt(content, offset, startLine = 1, startOffset = 0) {
    let line = startLine
    for (let i = startOffset; i < offset; i++) {
        if (content.charCodeAt(i) === 10) line++
    }
    return line
}

function iterateJsCodeBlocks(content, onBlock) {
    let pos = 0
    let lineNum = 1
    let fenceLen = 0
    let isJsFence = false
    let blockStartOffset = 0
    let blockStartLine = 1
    let prevNonEmptyOuterHint = false

    while (pos <= content.length) {
        const nlIdx = content.indexOf('\n', pos)
        const lineEnd = nlIdx === -1 ? content.length : nlIdx
        const rawLine = content.slice(pos, lineEnd)
        const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
        const nextPos = nlIdx === -1 ? content.length + 1 : nlIdx + 1

        if (fenceLen === 0) {
            const fenceMatch = ANY_FENCE_OPEN_RE.exec(line)
            if (fenceMatch !== null) {
                fenceLen = fenceMatch[1].length
                isJsFence = JS_FENCE_OPEN_RE.test(line)
                blockStartOffset = nextPos
                blockStartLine = lineNum + 1
            } else if (MD_HEADING_RE.test(line)) {
                prevNonEmptyOuterHint = false
            } else if (line.trim() !== '') {
                prevNonEmptyOuterHint = hasOuterTestWsHint(line)
            }
        } else {
            const trimmed = line.trimStart()
            let ticks = 0
            while (ticks < trimmed.length && trimmed.charCodeAt(ticks) === 96) ticks++
            if (ticks >= fenceLen && trimmed.slice(ticks).trim() === '') {
                if (isJsFence) {
                    const blockBody = content.slice(blockStartOffset, pos)
                    onBlock(blockBody, blockStartLine, prevNonEmptyOuterHint)
                }
                fenceLen = 0
                isJsFence = false
                prevNonEmptyOuterHint = false
            }
        }

        lineNum++
        pos = nextPos
    }
}

export function extractParenBody(source, openParenIdx) {
    let depth = 0
    let quote = null
    let inLineComment = false
    let inBlockComment = false
    for (let i = openParenIdx; i < source.length; i++) {
        const ch = source[i]
        const next = source[i + 1] ?? ''
        if (inLineComment) {
            if (ch === '\n' || ch === '\r') inLineComment = false
            continue
        }
        if (inBlockComment) {
            if (ch === '*' && next === '/') {
                inBlockComment = false
                i++
            }
            continue
        }
        if (quote !== null) {
            if (ch === '\\') {
                i++
                continue
            }
            if (ch === quote) quote = null
            continue
        }
        // [BOUNDARY] Abort at closing Markdown code fences so unclosed calls do not scan into prose.
        if (ch === '`' && next === '`' && source[i + 2] === '`') {
            return null
        }
        if (ch === '/' && next === '/') {
            inLineComment = true
            i++
            continue
        }
        if (ch === '/' && next === '*') {
            inBlockComment = true
            i++
            continue
        }
        if (ch === '"' || ch === "'" || ch === '`') {
            quote = ch
            continue
        }
        if (ch === '(') depth++
        else if (ch === ')') {
            depth--
            if (depth === 0) return source.slice(openParenIdx + 1, i)
        }
    }
    return null
}

const TEST_WS_SCOPE_SKIP_FILES = new Set([
    'test-cm-readonly.md',
    'test-cm-team-vector-errors-part-2.md',
])

const TEST_WS_WRITE_CALL_RE =
    /\bmj\.(?:core\.createEntry|search\.(?:recordSearchFeedback|crossTeamSearch)|relationships\.(?:linkEntries|unlinkEntries)|admin\.(?:batchCreateEntries|bulkCreate)|team\.(?:teamCreateEntry|teamBatchCreateEntries|teamUpdateEntry|teamDeleteEntry|teamRestoreEntry|teamAddToVectorIndex|teamBatchUpdateEntries|teamBatchDeleteEntries|batchCreate|batchUpdate|batchDelete|teamGetEntryById|teamLinkEntries|teamUnlinkEntries|linkEntries|unlinkEntries|teamSearch|teamSearchByDateRange|teamGetRecent|teamListTags|teamMergeTags|teamListDeletedEntries|teamSemanticSearch|teamVisualizeRelationships|teamGetStatistics|teamGetCrossProjectInsights|teamGetCollaborationMatrix|teamExportEntries|teamExportMarkdown|teamImportMarkdown|teamImportExternal))\s*\(/g

const STANDARD_TEST_WS_WRITE_CALL_RE =
    /\b(?:create_entry|batch_create_entries|team_create_entry|team_batch_create_entries|team_get_entry_by_id|team_update_entry|team_delete_entry|team_restore_entry|team_list_deleted_entries|team_get_recent|team_list_tags|team_merge_tags|team_batch_update_entries|team_batch_delete_entries|team_search|team_search_by_date_range|cross_team_search|team_semantic_search|team_visualize_relationships|team_get_statistics|team_get_cross_project_insights|team_get_collaboration_matrix|team_export_entries|team_export_markdown|team_import_markdown|team_import_external|team_link_entries|team_unlink_entries|link_entries|unlink_entries|record_search_feedback)\s*\(/g

const LEGACY_ZOD_SKILL_NOTE_RE =
    /> \*\*Note\*\*: When updating schemas or validation logic, please refer to the `?\/zod`? skill/

function findCommandColumnIndex(cells) {
    for (let i = 0; i < cells.length; i++) {
        const header = (cells[i] ?? '').trim().toLowerCase()
        if (header === 'command' || header === 'command/action' || header === 'test case') {
            return i
        }
    }
    return 2
}

export function checkCodemodeTestWsProjectNumber(trackFiles, extractParenBodyFn = extractParenBody) {
    const violations = []
    for (const { file, content } of trackFiles.get('codemode')) {
        if (
            file.includes('error-matrix') ||
            TEST_WS_SCOPE_SKIP_FILES.has(file)
        ) {
            continue
        }
        for (const match of content.matchAll(TEST_WS_WRITE_CALL_RE)) {
            const openIdx = match.index + match[0].length - 1
            const body = extractParenBodyFn(content, openIdx)
            const lineStart = content.lastIndexOf('\n', match.index) + 1
            const nlIdx = content.indexOf('\n', match.index)
            const lineText = content.slice(lineStart, nlIdx === -1 ? undefined : nlIdx)
            if (lineText.startsWith('| Invalid ')) continue
            if (
                body === null ||
                (/workspace_id\s*:\s*["']test-ws["']/.test(body) &&
                    !/\bproject_number\s*:/.test(body))
            ) {
                const line = content.slice(0, match.index).split('\n').length
                violations.push(`codemode/${file}:${line}`)
            }
        }
    }
    if (violations.length > 0) {
        console.error(
            'Code Mode "test-ws" happy-path call missing project_number: 999:',
            violations
        )
        return false
    }
    return true
}

export function checkUsabilityTestScopeAndHygiene(projectDir, trackFiles) {
    const violations = []
    const coordinatorPath = join(projectDir, 'test-server', 'usability', 'coordinator-workflow.md')
    const coordinator = readFileSync(coordinatorPath, 'utf8')
    const requiredTokens = ['use_test_db: true', 'workspace_id: "test-ws"', 'project_number: 999']
    for (const token of requiredTokens) {
        if (!coordinator.includes(token)) {
            violations.push(`usability/coordinator-workflow.md (missing ${token})`)
        }
    }
    if (LEGACY_ZOD_SKILL_NOTE_RE.test(coordinator)) {
        violations.push('usability/coordinator-workflow.md (unstripped legacy /zod note)')
    }
    for (const { file, content } of trackFiles.get('usability')) {
        for (const token of requiredTokens) {
            if (!content.includes(token)) {
                violations.push(`usability/${file} (missing ${token})`)
            }
        }
        if (LEGACY_ZOD_SKILL_NOTE_RE.test(content)) {
            violations.push(`usability/${file} (unstripped legacy /zod note)`)
        }
    }
    if (violations.length > 0) {
        console.error('Usability scope/hygiene violations detected:', violations)
        return false
    }
    return true
}

export function checkStandardTestWsProjectNumber(trackFiles, extractParenBodyFn = extractParenBody) {
    const violations = []
    for (const { file, content } of trackFiles.get('standard')) {
        if (file.includes('error-matrix') || file.includes('-errors-')) continue
        const lines = content.split(/\r?\n/)
        let cmdColIdx = 2
        for (let i = 0; i < lines.length; i++) {
            const line = lines[i]
            const cells = line.startsWith('|') ? splitMarkdownTableRow(line) : null
            if (cells !== null) {
                const firstCell = (cells[1] ?? '').trim().toLowerCase()
                if (firstCell === '#' || firstCell === 'test' || firstCell === 'tool') {
                    cmdColIdx = findCommandColumnIndex(cells)
                    continue
                }
            } else {
                cmdColIdx = 2
            }
            const rowLabel = cells !== null ? (cells[1] ?? '').trim().toLowerCase() : ''
            const colText = cells !== null ? (cells[cmdColIdx] ?? '') : line
            if (
                line.startsWith('| Invalid ') ||
                rowLabel === 'batch create no project' ||
                rowLabel === 'create no project' ||
                line.includes('missing project_number') ||
                line.includes('omit project_no') ||
                line.includes('project_number` omitted') ||
                line.includes('falls back to existing') ||
                colText.includes('VALIDATION_ERROR')
            ) {
                continue
            }
            for (const match of colText.matchAll(STANDARD_TEST_WS_WRITE_CALL_RE)) {
                const openIdx = match.index + match[0].length - 1
                const body = extractParenBodyFn(colText, openIdx)
                if (
                    body === null ||
                    (/workspace_id\s*:\s*["']test-ws["']/.test(body) &&
                        !/\bproject_number\s*:/.test(body))
                ) {
                    violations.push(`standard/${file}:${i + 1}`)
                }
            }
        }
    }
    if (violations.length > 0) {
        console.error(
            'Standard "test-ws" happy-path call missing project_number: 999:',
            violations
        )
        return false
    }
    return true
}

export function checkCodemodeTagScopeParity(trackFiles, extractParenBodyFn = extractParenBody) {
    const violations = []
    for (const { file, content } of trackFiles.get('codemode')) {
        if (file.includes('error-matrix')) continue
        iterateJsCodeBlocks(content, (blockBody, blockStartLine, prevNonEmptyOuterHint) => {
            if (!/workspace_id\s*:\s*["']test-ws["']/.test(blockBody)) return
            if (prevNonEmptyOuterHint || hasHeaderOuterTestWsHint(blockBody)) return
            for (const callMatch of blockBody.matchAll(CODEMODE_TAG_SCOPE_CALL_RE)) {
                const openIdx = callMatch.index + callMatch[0].length - 1
                const body = extractParenBodyFn(blockBody, openIdx)
                if (body === null) {
                    const line = countLineAt(blockBody, callMatch.index, blockStartLine, 0)
                    violations.push(`codemode/${file}:${line}`)
                } else {
                    const stripped = stripJsCommentsAndStrings(body)
                    // [INTENT] Exempt the synthetic not-found sentinel `entry_id: 999999` from inner workspace_id checks.
                    if (!WORKSPACE_ID_KEY_RE.test(stripped) && !/\bentry_id\s*:\s*999999\b/.test(stripped)) {
                        const line = countLineAt(blockBody, callMatch.index, blockStartLine, 0)
                        violations.push(`codemode/${file}:${line}`)
                    }
                }
            }
        })
    }
    if (violations.length > 0) {
        console.error(
            'Code Mode scoped call missing workspace_id: "test-ws" inside test-ws snippet:',
            violations
        )
        return false
    }
    return true
}

function loadTrackFiles(projectDir) {
    const cache = new Map()
    for (const track of ['standard', 'codemode', 'usability']) {
        const dir = join(projectDir, 'test-server', track)
        const files = readdirSync(dir)
            .filter((f) => f.startsWith('test-') && f.endsWith('.md'))
            .map((file) => ({ file, content: readFileSync(join(dir, file), 'utf8') }))
        cache.set(track, files)
    }
    return cache
}

const isMain =
    process.argv[1] !== undefined &&
    (process.platform === 'win32'
        ? resolve(process.argv[1]).toLowerCase() === fileURLToPath(import.meta.url).toLowerCase()
        : resolve(process.argv[1]) === fileURLToPath(import.meta.url))
if (isMain) {
    const scriptDir = dirname(fileURLToPath(import.meta.url))
    const projectDir = join(scriptDir, '..', '..')
    const trackFiles = loadTrackFiles(projectDir)
    const codemodeOk = checkCodemodeTestWsProjectNumber(trackFiles, extractParenBody)
    const standardOk = checkStandardTestWsProjectNumber(trackFiles, extractParenBody)
    const usabilityOk = checkUsabilityTestScopeAndHygiene(projectDir, trackFiles)
    const tagParityOk = checkCodemodeTagScopeParity(trackFiles, extractParenBody)
    if (!codemodeOk || !standardOk || !usabilityOk || !tagParityOk) process.exit(1)
    console.log('Tool scope and hygiene checks OK.')
}
