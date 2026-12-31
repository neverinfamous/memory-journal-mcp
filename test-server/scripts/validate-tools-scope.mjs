import { readFileSync } from 'fs'
import { join } from 'path'
import { splitMarkdownTableRow } from './standardize/helpers.mjs'

const TEST_WS_SCOPE_SKIP_FILES = new Set([
    'test-cm-readonly.md',
    'test-cm-team-vector-errors-part-2.md',
])

const TEST_WS_WRITE_CALL_RE =
    /\bmj\.(?:core\.createEntry|search\.(?:recordSearchFeedback|crossTeamSearch)|relationships\.(?:linkEntries|unlinkEntries)|admin\.(?:batchCreateEntries|bulkCreate)|team\.(?:teamCreateEntry|teamBatchCreateEntries|teamBatchUpdateEntries|teamBatchDeleteEntries|batchCreate|batchUpdate|batchDelete|teamGetEntryById|teamLinkEntries|teamUnlinkEntries|linkEntries|unlinkEntries|teamSearch|teamSearchByDateRange|teamGetRecent|teamListTags|teamMergeTags|teamListDeletedEntries|teamSemanticSearch|teamVisualizeRelationships|teamGetStatistics|teamGetCrossProjectInsights|teamGetCollaborationMatrix|teamExportEntries|teamExportMarkdown|teamImportMarkdown|teamImportExternal))\s*\(/g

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

export function checkCodemodeTestWsProjectNumber(trackFiles, extractParenBody) {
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
            const body = extractParenBody(content, openIdx)
            const lineStart = content.lastIndexOf('\n', match.index) + 1
            const nlIdx = content.indexOf('\n', match.index)
            const lineText = content.slice(lineStart, nlIdx === -1 ? undefined : nlIdx)
            if (lineText.startsWith('| Invalid ')) continue
            if (
                body !== null &&
                /workspace_id\s*:\s*["']test-ws["']/.test(body) &&
                !/\bproject_number\s*:/.test(body)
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

export function checkStandardTestWsProjectNumber(trackFiles, extractParenBody) {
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
            if (
                line.startsWith('| Invalid ') ||
                line.includes('missing project_number') ||
                line.includes('omit project_no') ||
                line.includes('project_number` omitted') ||
                line.includes('falls back to existing') ||
                line.includes('VALIDATION_ERROR')
            ) {
                continue
            }
            const colText = cells !== null ? (cells[cmdColIdx] ?? '') : line
            for (const match of colText.matchAll(STANDARD_TEST_WS_WRITE_CALL_RE)) {
                const openIdx = match.index + match[0].length - 1
                const body = extractParenBody(colText, openIdx)
                if (
                    body !== null &&
                    /workspace_id\s*:\s*["']test-ws["']/.test(body) &&
                    !/\bproject_number\s*:/.test(body)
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
