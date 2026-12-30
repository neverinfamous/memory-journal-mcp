import { existsSync, readdirSync, readFileSync } from 'fs'
import { dirname, join } from 'path'
import { fileURLToPath } from 'url'
// [AGENT-HINT] Add new SSoT / prompt-parity validators in validate-domain-checks.mjs.
import { checkEmptyDomainChecksAndReqParity } from './validate-domain-checks.mjs'
import {
    checkCodemodeTestWsProjectNumber,
    checkStandardTestWsProjectNumber,
    checkUsabilityTestScopeAndHygiene,
} from './validate-tools-scope.mjs'
import { CODEMODE_NON_PREFIX_FILES } from './standardize/helpers.mjs'

const scriptDir = dirname(fileURLToPath(import.meta.url))
const projectDir = join(scriptDir, '..', '..')
const referencePath = join(projectDir, 'test-server', 'tool-reference.md')
const toolConstantsPath = join(projectDir, 'src', 'filtering', 'tool-constants.ts')
const toolMapPath = join(scriptDir, 'tool-map.json')

const reference = readFileSync(referencePath, 'utf8')
const toolConstantsSrc = readFileSync(toolConstantsPath, 'utf8')
const toolMapData = JSON.parse(readFileSync(toolMapPath, 'utf8'))

const groupBlockMatch = toolConstantsSrc.match(/export const TOOL_GROUPS = \{([\s\S]*?)\} satisfies/)
if (!groupBlockMatch?.[1]) {
    console.error('Failed to parse TOOL_GROUPS from src/filtering/tool-constants.ts')
    process.exit(1)
}
const groupBlockClean = groupBlockMatch[1]
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/[^\r\n]*/g, '')
const liveTools = []
const toolToGroup = new Map()
for (const groupMatch of groupBlockClean.matchAll(/(\w+):\s*\[([\s\S]*?)\]/g)) {
    const groupName = groupMatch[1]
    for (const toolMatch of groupMatch[2].matchAll(/'([a-z0-9_-]+)'/g)) {
        liveTools.push(toolMatch[1])
        toolToGroup.set(toolMatch[1], groupName)
    }
}

const ssotTools = []
let inToolTable = false
for (const line of reference.split('\n')) {
    if (line.startsWith('| Tool')) {
        inToolTable = true
        continue
    }
    if (!inToolTable) {
        continue
    }
    if (line.startsWith('| ---')) {
        continue
    }
    const match = line.match(/^\| `([a-z0-9_-]+)`\s*\|/)
    if (match?.[1] !== undefined) {
        ssotTools.push(match[1])
        continue
    }
    inToolTable = false
}

function findDuplicates(items) {
    const seen = new Set()
    const dupes = []
    for (const item of items) {
        if (seen.has(item)) dupes.push(item)
        seen.add(item)
    }
    return dupes
}

function checkWorkflowParity(workflowRelPaths, trackRelDir, label) {
    const workflowFiles = []
    for (const rel of workflowRelPaths) {
        const content = readFileSync(join(projectDir, rel), 'utf8')
        for (const match of content.matchAll(/^\d+\.\s+`([^`]+\.md)`/gm)) {
            if (match[1] !== undefined) workflowFiles.push(match[1])
        }
    }
    const diskFiles = readdirSync(join(projectDir, trackRelDir)).filter(
        (f) => f.startsWith('test-') && f.endsWith('.md')
    )
    const workflowSet = new Set(workflowFiles)
    const diskSet = new Set(diskFiles)
    const duplicates = findDuplicates(workflowFiles)
    const missingOnDisk = workflowFiles.filter((f) => !diskSet.has(f))
    const missingInWorkflow = diskFiles.filter((f) => !workflowSet.has(f))
    const ok =
        duplicates.length === 0 && missingOnDisk.length === 0 && missingInWorkflow.length === 0
    if (!ok) {
        console.error(`${label} coordinator-workflow parity error:`, {
            duplicates,
            missingOnDisk,
            missingInWorkflow,
        })
    }
    return ok
}

const liveDupes = findDuplicates(liveTools)
const refDupes = findDuplicates(ssotTools)
const mapTools = Object.keys(toolMapData.toolMap)
const liveSet = new Set(liveTools)
const ssotSet = new Set(ssotTools)
const mapSet = new Set(mapTools)
const missingInRefFromLive = liveTools.filter((tool) => !ssotSet.has(tool))
const extraInRefFromLive = ssotTools.filter((tool) => !liveSet.has(tool))
const missingInMap = ssotTools.filter((tool) => !mapSet.has(tool))
const missingInSSoT = mapTools.filter((tool) => !ssotSet.has(tool))
const missingFromLiveInMap = liveTools.filter((tool) => !mapSet.has(tool))
const extraInMapFromLive = mapTools.filter((tool) => !liveSet.has(tool))

const NON_TOOL_STANDARD_FILES = new Set([
    'test-resources-static.md',
    'test-resources-template.md',
    'test-schemas.md',
])

// Verify every prompt file listed in toolMap exists on disk under its track directory
const missingPromptFiles = []
const checkedFiles = new Set()
for (const files of Object.values(toolMapData.toolMap)) {
    for (const file of files) {
        if (checkedFiles.has(file)) continue
        checkedFiles.add(file)
        const subdir =
            file.startsWith('test-cm-') || CODEMODE_NON_PREFIX_FILES.has(file)
                ? 'codemode'
                : file.startsWith('test-usability-')
                  ? 'usability'
                  : 'standard'
        if (!existsSync(join(projectDir, 'test-server', subdir, file))) {
            missingPromptFiles.push(`${subdir}/${file}`)
        }
    }
}

// Reverse check: every on-disk codemode/standard tool test file must appear in tool-map.json
const orphanPromptFiles = []
for (const [subdir, allowlist] of [
    ['codemode', new Set()],
    ['standard', NON_TOOL_STANDARD_FILES],
]) {
    const dirPath = join(projectDir, 'test-server', subdir)
    if (!existsSync(dirPath)) continue
    for (const file of readdirSync(dirPath)) {
        if (!file.startsWith('test-') || !file.endsWith('.md')) continue
        if (allowlist.has(file)) continue
        if (!checkedFiles.has(file)) {
            orphanPromptFiles.push(`${subdir}/${file}`)
        }
    }
}

const GITHUB_KANBAN_CALL_RE =
    /\b(?:mj\.github\.(?:getKanbanBoard|moveKanbanItem|addKanbanItem|deleteKanbanItem|createGithubProject|createGithubIssueWithEntry|closeGithubIssueWithEntry)|get_kanban_board|move_kanban_item|add_kanban_item|delete_kanban_item|create_github_project|create_github_issue_with_entry|close_github_issue_with_entry)\s*\(/g

function extractParenBody(source, openParenIdx) {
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

function loadTrackFiles() {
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

const trackFiles = loadTrackFiles()

function checkGithubKanbanWorkspaceParamDrift() {
    const violations = []
    for (const track of ['standard', 'codemode', 'usability']) {
        for (const { file, content } of trackFiles.get(track)) {
            for (const match of content.matchAll(GITHUB_KANBAN_CALL_RE)) {
                const openIdx = match.index + match[0].length - 1
                const body = extractParenBody(content, openIdx)
                if (
                    body !== null &&
                    /\bworkspace_id\s*:\s*(?:"test-ws"|'test-ws'|(?:\d+|PROJECT_NUM)\b)/.test(body)
                ) {
                    const line = content.slice(0, match.index).split('\n').length
                    violations.push(`${track}/${file}:${line}`)
                }
            }
        }
    }
    if (violations.length > 0) {
        console.error(
            'GitHub/Kanban workspace_id drift detected (use project_number instead):',
            violations
        )
        return false
    }
    return true
}

const totalToolsMismatch = toolMapData.coverage?.totalTools !== mapTools.length
const testedToolsMismatch = toolMapData.coverage?.testedTools !== mapTools.length
const missingToolsMismatch = toolMapData.coverage?.missingTools !== 0
const coveragePercentageMismatch = toolMapData.coverage?.percentage !== '100.00%'
const missingArrayMismatch =
    !Array.isArray(toolMapData.missing) || toolMapData.missing.length !== 0
const standardWorkflowOk = checkWorkflowParity(
    ['test-server/standard/coordinator-workflow.md'],
    'test-server/standard',
    'standard'
)
const codemodeWorkflowParts = [...readFileSync(join(projectDir, 'test-server/codemode/coordinator-workflow.md'), 'utf8').matchAll(/^-\s+\[Part\s+\d+:[^(]*\(\d+-\d+\)\]\((coordinator-workflow-part-\d+\.md)\)/gm)].map((m) => `test-server/codemode/${m[1]}`)
if (codemodeWorkflowParts.length === 0) console.error('No part links found in test-server/codemode/coordinator-workflow.md')
const codemodeWorkflowOk = codemodeWorkflowParts.length > 0 && checkWorkflowParity(codemodeWorkflowParts, 'test-server/codemode', 'codemode')
const usabilityWorkflowOk = checkWorkflowParity(
    ['test-server/usability/coordinator-workflow.md'],
    'test-server/usability',
    'usability'
)
function checkEmptySuccessCriteria() {
    const violations = []
    for (const track of ['standard', 'codemode']) {
        for (const { file, content } of trackFiles.get(track)) {
            const idx = content.indexOf('## Success Criteria')
            if (idx === -1) {
                violations.push(`${track}/${file} (missing section)`)
                continue
            }
            const afterHeading = content.slice(idx)
            const nextSectionIdx = afterHeading.search(/\r?\n## /)
            const section = nextSectionIdx === -1 ? afterHeading : afterHeading.slice(0, nextSectionIdx)
            const hasBullet = /^-\s+(?:\[[ x]\]\s+)?\S/m.test(section)
            if (!hasBullet) {
                violations.push(`${track}/${file}`)
            }
        }
    }
    if (violations.length > 0) {
        console.error('Empty ## Success Criteria section detected:', violations)
        return false
    }
    return true
}

function checkPlaceholderStubRows() {
    const violations = []
    for (const { file, content } of trackFiles.get('standard')) {
        if (!file.startsWith('test-tool-group-')) continue
        const lines = content.split(/\r?\n/)
        for (let i = 0; i < lines.length; i++) {
            if (lines[i].includes('| Happy path | Domain check |')) {
                violations.push(`standard/${file}:${i + 1}`)
            }
        }
    }
    if (violations.length > 0) {
        console.error('Placeholder stub rows detected in tool-group suites:', violations)
        return false
    }
    return true
}

function checkToolMapDuplicateFiles() {
    const dupesByTool = Object.create(null)
    for (const [tool, files] of Object.entries(toolMapData.toolMap)) {
        const dupes = findDuplicates(files)
        if (dupes.length > 0) dupesByTool[tool] = dupes
    }
    if (Object.keys(dupesByTool).length > 0) {
        console.error('Duplicate prompt files in tool-map.json:', dupesByTool)
        return false
    }
    return true
}

const githubKanbanParamsOk = checkGithubKanbanWorkspaceParamDrift()
const successCriteriaOk = checkEmptySuccessCriteria()
const codemodeTestWsProjectOk = checkCodemodeTestWsProjectNumber(trackFiles, extractParenBody)
const standardTestWsProjectOk = checkStandardTestWsProjectNumber(trackFiles, extractParenBody)
const usabilityScopeAndHygieneOk = checkUsabilityTestScopeAndHygiene(projectDir, trackFiles)
const placeholderStubRowsOk = checkPlaceholderStubRows()
const domainChecksAndReqOk = checkEmptyDomainChecksAndReqParity(
    projectDir,
    trackFiles,
    toolMapData.toolMap,
    toolToGroup
)
const toolMapNoDupesOk = checkToolMapDuplicateFiles()

console.log(`Live TOOL_GROUPS tools: ${liveTools.length}`)
console.log(`Reference tools: ${ssotTools.length}`)
console.log(`Map tools: ${mapTools.length}`)
console.log('Missing in map:', missingInMap)
console.log('Missing in SSoT:', missingInSSoT)
if (liveDupes.length > 0 || refDupes.length > 0) {
    console.error('Duplicate tools detected:', { liveDupes, refDupes })
}
if (missingInRefFromLive.length > 0 || extraInRefFromLive.length > 0) {
    console.error('tool-reference.md drift vs tool-constants.ts:', {
        missingInRefFromLive,
        extraInRefFromLive,
    })
}
if (missingFromLiveInMap.length > 0 || extraInMapFromLive.length > 0) {
    console.error('tool-map.json drift vs tool-constants.ts:', {
        missingFromLiveInMap,
        extraInMapFromLive,
    })
}
if (missingPromptFiles.length > 0) {
    console.error('Missing prompt files referenced in tool-map.json:', missingPromptFiles)
}
if (orphanPromptFiles.length > 0) {
    console.error('Orphan codemode/standard prompt files missing from tool-map.json:', orphanPromptFiles)
}
const coverageMismatch =
    totalToolsMismatch || testedToolsMismatch || missingToolsMismatch ||
    coveragePercentageMismatch || missingArrayMismatch
if (coverageMismatch) {
    console.error('tool-map.json coverage summary mismatch:', {
        coverage: toolMapData.coverage, missing: toolMapData.missing, mapToolCount: mapTools.length,
    })
}

const hasFailure =
    liveDupes.length > 0 || refDupes.length > 0 ||
    missingInRefFromLive.length > 0 || extraInRefFromLive.length > 0 ||
    missingInMap.length > 0 || missingInSSoT.length > 0 ||
    missingFromLiveInMap.length > 0 || extraInMapFromLive.length > 0 ||
    missingPromptFiles.length > 0 || orphanPromptFiles.length > 0 ||
    coverageMismatch ||
    !standardWorkflowOk || !codemodeWorkflowOk || !usabilityWorkflowOk ||
    !githubKanbanParamsOk || !successCriteriaOk || !codemodeTestWsProjectOk ||
    !standardTestWsProjectOk || !usabilityScopeAndHygieneOk || !placeholderStubRowsOk || !domainChecksAndReqOk ||
    !toolMapNoDupesOk
if (hasFailure) process.exit(1)

console.log('Tool map matches tool-constants.ts and tool-reference.md.')
