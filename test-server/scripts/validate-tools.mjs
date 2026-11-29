import { existsSync, readFileSync } from 'fs'
import { dirname, join } from 'path'
import { fileURLToPath } from 'url'

const scriptDir = dirname(fileURLToPath(import.meta.url))
const projectDir = join(scriptDir, '..', '..')
const referencePath = join(projectDir, 'test-server', 'tool-reference.md')
const toolConstantsPath = join(projectDir, 'src', 'filtering', 'tool-constants.ts')
const toolMapPath = join(scriptDir, 'tool-map.json')

const reference = readFileSync(referencePath, 'utf8')
const toolConstantsSrc = readFileSync(toolConstantsPath, 'utf8')
const toolMapData = JSON.parse(readFileSync(toolMapPath, 'utf8'))

// Parse TOOL_GROUPS from src/filtering/tool-constants.ts
const groupBlockMatch = toolConstantsSrc.match(/export const TOOL_GROUPS = \{([\s\S]*?)\} satisfies/)
if (!groupBlockMatch?.[1]) {
    console.error('Failed to parse TOOL_GROUPS from src/filtering/tool-constants.ts')
    process.exit(1)
}
const liveTools = []
for (const groupMatch of groupBlockMatch[1].matchAll(/\w+:\s*\[([\s\S]*?)\]/g)) {
    for (const toolMatch of groupMatch[1].matchAll(/'([a-z0-9_-]+)'/g)) {
        liveTools.push(toolMatch[1])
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

const mapTools = Object.keys(toolMapData.toolMap)
const missingInRefFromLive = liveTools.filter((tool) => !ssotTools.includes(tool))
const extraInRefFromLive = ssotTools.filter((tool) => !liveTools.includes(tool))
const missingInMap = ssotTools.filter((tool) => !mapTools.includes(tool))
const missingInSSoT = mapTools.filter((tool) => !ssotTools.includes(tool))
const missingFromLiveInMap = liveTools.filter((tool) => !mapTools.includes(tool))
const extraInMapFromLive = mapTools.filter((tool) => !liveTools.includes(tool))

// Verify every prompt file listed in toolMap exists on disk under its track directory
const missingPromptFiles = []
const checkedFiles = new Set()
for (const files of Object.values(toolMapData.toolMap)) {
    for (const file of files) {
        if (checkedFiles.has(file)) continue
        checkedFiles.add(file)
        if (file.startsWith('test-cm-')) {
            if (!existsSync(join(projectDir, 'test-server', 'codemode', file))) {
                missingPromptFiles.push(`codemode/${file}`)
            }
        } else if (file.startsWith('test-usability-')) {
            if (!existsSync(join(projectDir, 'test-server', 'usability', file))) {
                missingPromptFiles.push(`usability/${file}`)
            }
        } else if (
            !existsSync(join(projectDir, 'test-server', 'standard', file)) &&
            !existsSync(join(projectDir, 'test-server', 'codemode', file))
        ) {
            missingPromptFiles.push(`standard|codemode/${file}`)
        }
    }
}

const totalToolsMismatch = toolMapData.coverage?.totalTools !== mapTools.length

console.log(`Live TOOL_GROUPS tools: ${liveTools.length}`)
console.log(`Reference tools: ${ssotTools.length}`)
console.log(`Map tools: ${mapTools.length}`)
console.log('Missing in map:', missingInMap)
console.log('Missing in SSoT:', missingInSSoT)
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
if (totalToolsMismatch) {
    console.error(
        `coverage.totalTools (${String(toolMapData.coverage?.totalTools)}) !== mapTools.length (${String(mapTools.length)})`
    )
}

if (
    missingInRefFromLive.length > 0 ||
    extraInRefFromLive.length > 0 ||
    missingInMap.length > 0 ||
    missingInSSoT.length > 0 ||
    missingFromLiveInMap.length > 0 ||
    extraInMapFromLive.length > 0 ||
    missingPromptFiles.length > 0 ||
    totalToolsMismatch
) {
    process.exit(1)
}

console.log('Tool map matches tool-constants.ts and tool-reference.md.')
