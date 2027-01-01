import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

function checkOutOfScopeDomainChecks(standardEntries, toolMap) {
    if (!toolMap) return true
    const knownTools = new Set(Object.keys(toolMap))
    const fileToTools = Object.create(null)
    for (const [tool, files] of Object.entries(toolMap)) {
        for (const file of files) {
            if (fileToTools[file] === undefined) fileToTools[file] = new Set()
            fileToTools[file].add(tool)
        }
    }
    const outOfScope = []
    for (const { file, content } of standardEntries) {
        if (!file.startsWith('test-tool-group-')) continue
        const assigned = fileToTools[file]
        if (!assigned || assigned.size === 0) continue
        const m = content.match(
            /### Specific Domain Checks\r?\n([\s\S]*?)(?=\r?\n#{1,3}\s|$)/
        )
        if (!m) continue
        for (const line of m[1].split(/\r?\n/)) {
            const heading = line.match(/^-\s+\*\*([^*]+)\*\*:/)
            if (!heading) continue
            for (const bt of heading[1].matchAll(/`([a-z0-9_]+)`/g)) {
                const toolName = bt[1]
                if (knownTools.has(toolName) && !assigned.has(toolName)) {
                    outOfScope.push(`standard/${file}: ${toolName}`)
                }
            }
        }
    }
    if (outOfScope.length > 0) {
        console.error('Out-of-scope tools in ### Specific Domain Checks:', outOfScope)
        return false
    }
    return true
}

const ALIAS_ONLY_TOOL_MAP_ALLOWLIST = new Set([
    'team_list_author_aliases:test-cm-hallucination-smoothing-part-1.md',
    'team_update_member_role:test-cm-hallucination-smoothing-part-1.md',
])

const REGEX_META_RE = /[.*+?^${}()|[\]\\]/g

function escapeRegExp(value) {
    return value.replace(REGEX_META_RE, '\\$&')
}

const PREREQUISITES_BLOCK_RE = /\*\*Prerequisites:\*\*[\s\S]*?(?=\r?\n---)/

// [INVARIANT] Prevents substring-matched phantom tool-map.json entries in codemode/standard suites (excludes **Prerequisites:** boilerplate).
function checkToolMapWordBoundaryParity(loadedByTrack, toolMap) {
    if (!toolMap) return true
    const contentByFile = Object.create(null)
    for (const track of ['codemode', 'standard']) {
        for (const { file, content } of loadedByTrack[track] ?? []) {
            contentByFile[file] = content.replace(PREREQUISITES_BLOCK_RE, '')
        }
    }
    const phantomMappings = []
    for (const [tool, files] of Object.entries(toolMap)) {
        const camel = tool.replace(/_([a-z0-9])/g, (_, c) => c.toUpperCase())
        const escapedTool = escapeRegExp(tool)
        const escapedCamel = escapeRegExp(camel)
        const re = new RegExp(`(?<![a-zA-Z0-9_])(?:${escapedTool}|${escapedCamel})(?![a-zA-Z0-9_])`)
        for (const file of files) {
            if (file.startsWith('test-usability-')) continue
            if (ALIAS_ONLY_TOOL_MAP_ALLOWLIST.has(`${tool}:${file}`)) continue
            const content = contentByFile[file]
            if (content !== undefined && !re.test(content)) {
                phantomMappings.push(`${tool} -> ${file}`)
            }
        }
    }
    if (phantomMappings.length > 0) {
        console.error(
            'Phantom tool-map.json mappings (tool not referenced on word boundary):',
            phantomMappings
        )
        return false
    }
    return true
}

function checkCodemodeCoordinatorRanges(projectDir, codemodeEntries) {
    const coordPath = join(projectDir, 'test-server/codemode/coordinator-workflow.md')
    const coordText = readFileSync(coordPath, 'utf8')
    const partRe = /^-\s+\[Part\s+\d+:[^(]*\((\d+)-(\d+)\)\]\((coordinator-workflow-part-\d+\.md)\)/gm
    const ranges = []
    let match
    while ((match = partRe.exec(coordText)) !== null) {
        ranges.push({
            start: Number(match[1]),
            end: Number(match[2]),
            partFile: match[3],
        })
    }
    if (ranges.length === 0) {
        console.error('No part range links found in codemode/coordinator-workflow.md')
        return false
    }
    const seen = new Set()
    const duplicates = []
    let expectedStart = 1
    let hasInvalidRange = false
    let ok = true
    for (const { start, end, partFile } of ranges) {
        if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end) {
            console.error(`Invalid range in codemode/coordinator-workflow.md: ${partFile} (${start}-${end})`)
            hasInvalidRange = true
            ok = false
            continue
        }
        if (!hasInvalidRange && start !== expectedStart) {
            console.error(
                `Non-contiguous range in codemode/coordinator-workflow.md: ${partFile} starts at ${start}, expected ${expectedStart}`
            )
            ok = false
        }
        const partText = readFileSync(join(projectDir, 'test-server/codemode', partFile), 'utf8')
        const partFiles = new Set()
        const queueItemRe = /^\d+\.\s+`(test-[a-z0-9-]+\.md)`/gm
        let itemMatch
        while ((itemMatch = queueItemRe.exec(partText)) !== null) {
            if (partFiles.has(itemMatch[1])) duplicates.push(`${partFile}: ${itemMatch[1]}`)
            else partFiles.add(itemMatch[1])
        }
        for (const f of partFiles) {
            if (seen.has(f)) duplicates.push(`${partFile}: ${f}`)
            else seen.add(f)
        }
        const declaredCount = end - start + 1
        if (partFiles.size !== declaredCount) {
            console.error(
                `codemode/coordinator-workflow.md range drift for ${partFile}: declared ${declaredCount} (${start}-${end}), found ${partFiles.size} unique test-*.md entries`
            )
            ok = false
        }
        expectedStart = end + 1
    }
    if (duplicates.length > 0) {
        console.error('Duplicate test-*.md entries across codemode coordinator parts:', duplicates)
        ok = false
    }
    const linkedPartFiles = new Set(ranges.map((r) => r.partFile))
    const unlinkedParts = readdirSync(join(projectDir, 'test-server/codemode'))
        .filter((f) => /^coordinator-workflow-part-\d+\.md$/.test(f) && !linkedPartFiles.has(f))
        .sort()
    if (unlinkedParts.length > 0) {
        console.error('Unlinked codemode coordinator-workflow-part-*.md files:', unlinkedParts)
        ok = false
    }
    const disk = new Set(codemodeEntries.map((e) => e.file))
    const missingInCoord = [...disk].filter((f) => !seen.has(f)).sort()
    const extraInCoord = [...seen].filter((f) => !disk.has(f)).sort()
    if (missingInCoord.length > 0 || extraInCoord.length > 0) {
        console.error('codemode coordinator-workflow-part-*.md drift:', { missingInCoord, extraInCoord })
        ok = false
    }
    const finalEnd = expectedStart - 1
    if (!hasInvalidRange && finalEnd !== codemodeEntries.length) {
        console.error(
            `codemode/coordinator-workflow.md total range (${finalEnd}) does not match on-disk codemode test count (${codemodeEntries.length})`
        )
        ok = false
    }
    return ok
}

/**
 * [INTENT] Flag bare `!!<ident>` checks on variables assigned from `await mj.<group>.<method>(...)`.
 * [INVARIANT] Code Mode responses are always objects (including `{ success: false, ... }` errors),
 * so bare `!!resp` is unconditionally truthy; property access (`!!resp.field`, `!!resp?.entry`,
 * `!!resp[k]`) is allowed, and `assignedVars` is scoped per fenced/inline code snippet.
 */
function checkBareTruthyCodemodeResponses(codemodeEntries) {
    const snippetRe = /```[^\n]*\r?\n([\s\S]*?)```|`([^`\r\n]+)`/g
    const assignRe = /(?:(?:const|let|var)\s+|(?<![.\w$]))([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*await\s+mj\.[A-Za-z_][A-Za-z0-9_]*\.[A-Za-z_][A-Za-z0-9_]*\s*\(/g
    const bareTruthyRe = /!!([A-Za-z_$][A-Za-z0-9_$]*)(?![.\w$[]|\?\.)/g
    const violations = []
    for (const { file, content } of codemodeEntries) {
        for (const snippetMatch of content.matchAll(snippetRe)) {
            const snippet = snippetMatch[1] ?? snippetMatch[2] ?? ''
            const assignedVars = new Set()
            for (const match of snippet.matchAll(assignRe)) {
                assignedVars.add(match[1])
            }
            if (assignedVars.size === 0) continue
            for (const match of snippet.matchAll(bareTruthyRe)) {
                const ident = match[1]
                if (assignedVars.has(ident)) {
                    violations.push(`${file}: !!${ident}`)
                }
            }
        }
    }
    if (violations.length > 0) {
        console.error(
            'Bare truthy !!<response> assertions in codemode suites (always true on error objects):',
            violations
        )
    }
    return violations.length === 0
}

/**
 * Verify that `### Specific Domain Checks` sections are non-empty, that tool-group
 * domain check headings only reference tools assigned to that file in `toolMap`, that
 * `test-server/standard/tool-group-requirements.md` contains no duplicate entries and matches on-disk standard test files,
 * that when `toolToGroup` and `toolMap` are provided each file's declared Required Tool Groups
 * cover all groups for its assigned tools (unless `full`), that
 * `test-server/codemode/coordinator-workflow.md` part ranges are contiguous and
 * match on-disk codemode test files (via `checkCodemodeCoordinatorRanges`), that
 * every non-allowlisted `toolMap` codemode/standard mapping (`ALIAS_ONLY_TOOL_MAP_ALLOWLIST`)
 * references the tool on a word boundary outside its `**Prerequisites:**` boilerplate (via `checkToolMapWordBoundaryParity`),
 * and that codemode suites avoid bare truthy `!!<response>` assertions (via `checkBareTruthyCodemodeResponses`).
 * Accepts an optional preloaded `trackFiles` map (`track -> [{ file, content }]`) to avoid redundant disk reads.
 */
export function checkEmptyDomainChecksAndReqParity(projectDir, trackFiles, toolMap, toolToGroup) {
    const emptyChecks = []
    const loadedByTrack = Object.create(null)
    for (const track of ['standard', 'codemode']) {
        const entries =
            trackFiles?.get(track) ??
            readdirSync(join(projectDir, 'test-server', track))
                .filter((f) => f.startsWith('test-') && f.endsWith('.md'))
                .map((file) => ({
                    file,
                    content: readFileSync(join(projectDir, 'test-server', track, file), 'utf8'),
                }))
        loadedByTrack[track] = entries
        for (const { file, content } of entries) {
            const m = content.match(
                /### Specific Domain Checks\r?\n([\s\S]*?)(?=\r?\n#{1,3}\s|$)/
            )
            if (m && !/^-\s+\S/m.test(m[1])) emptyChecks.push(`${track}/${file}`)
        }
    }
    if (emptyChecks.length > 0) console.error('Empty ### Specific Domain Checks:', emptyChecks)
    const scopeOk = checkOutOfScopeDomainChecks(loadedByTrack['standard'], toolMap)
    const reqText = readFileSync(join(projectDir, 'test-server/standard/tool-group-requirements.md'), 'utf8')
    const listed = new Set()
    const duplicateReqEntries = []
    const declaredGroupsByFile = Object.create(null)
    for (const line of reqText.split(/\r?\n/)) {
        const range = line.match(/^\|\s*`(test-[a-z0-9-]+-part)(\d+)\.md`\s*\.\.\s*`part(\d+)\.md`/)
        if (range) {
            const start = Number(range[2])
            const end = Number(range[3])
            if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end) {
                console.error(`Invalid range in tool-group-requirements.md: ${line.trim()}`)
                return false
            }
            const cols = line.split('|')
            const reqGroups = new Set()
            for (const gm of (cols[2] ?? '').matchAll(/`([a-z0-9_-]+)`/g)) reqGroups.add(gm[1])
            for (let i = start; i <= end; i++) {
                const name = `${range[1]}${i}.md`
                if (listed.has(name)) duplicateReqEntries.push(name)
                listed.add(name)
                declaredGroupsByFile[name] = reqGroups
            }
            continue
        }
        const single = line.match(/^\|\s*`(test-[a-z0-9-]+\.md)`/)
        if (single) {
            const name = single[1]
            if (listed.has(name)) duplicateReqEntries.push(name)
            listed.add(name)
            const cols = line.split('|')
            const reqGroups = new Set()
            for (const gm of (cols[2] ?? '').matchAll(/`([a-z0-9_-]+)`/g)) reqGroups.add(gm[1])
            declaredGroupsByFile[name] = reqGroups
        }
    }
    if (duplicateReqEntries.length > 0) {
        console.error('Duplicate entries in tool-group-requirements.md:', duplicateReqEntries)
    }
    const disk = new Set(loadedByTrack['standard'].map((e) => e.file))
    const missingInReq = [...disk].filter((f) => !listed.has(f)).sort()
    const extraInReq = [...listed].filter((f) => !disk.has(f)).sort()
    if (missingInReq.length > 0 || extraInReq.length > 0) {
        console.error('tool-group-requirements.md drift:', { missingInReq, extraInReq })
    }
    const groupCoverageMismatches = []
    if (toolToGroup && toolMap) {
        const fileToRequiredGroups = Object.create(null)
        for (const [tool, files] of Object.entries(toolMap)) {
            const group = toolToGroup.get(tool)
            if (!group) continue
            for (const file of files) {
                if (!disk.has(file)) continue
                if (fileToRequiredGroups[file] === undefined) fileToRequiredGroups[file] = new Set()
                fileToRequiredGroups[file].add(group)
            }
        }
        for (const [file, required] of Object.entries(fileToRequiredGroups)) {
            const declared = declaredGroupsByFile[file]
            if (!declared || declared.has('full')) continue
            const missing = [...required].filter((g) => !declared.has(g)).sort()
            if (missing.length > 0) {
                groupCoverageMismatches.push(`${file}: missing [${missing.join(', ')}]`)
            }
        }
        if (groupCoverageMismatches.length > 0) {
            console.error(
                'tool-group-requirements.md missing Required Tool Groups:',
                groupCoverageMismatches
            )
        }
    }
    const coordOk = checkCodemodeCoordinatorRanges(projectDir, loadedByTrack['codemode'])
    const wordBoundaryOk = checkToolMapWordBoundaryParity(loadedByTrack, toolMap)
    const bareTruthyOk = checkBareTruthyCodemodeResponses(loadedByTrack['codemode'])
    return (
        emptyChecks.length === 0 &&
        scopeOk &&
        duplicateReqEntries.length === 0 &&
        missingInReq.length === 0 &&
        extraInReq.length === 0 &&
        groupCoverageMismatches.length === 0 &&
        coordOk &&
        wordBoundaryOk &&
        bareTruthyOk
    )
}

const selfPath = fileURLToPath(import.meta.url)
const isMain =
    process.argv[1] !== undefined &&
    (process.platform === 'win32'
        ? resolve(process.argv[1]).toLowerCase() === selfPath.toLowerCase()
        : resolve(process.argv[1]) === selfPath)
if (isMain) {
    const scriptDir = dirname(selfPath)
    const projectDir = join(scriptDir, '..', '..')
    const toolMapData = JSON.parse(readFileSync(join(scriptDir, 'tool-map.json'), 'utf8'))
    if (
        typeof toolMapData !== 'object' ||
        toolMapData === null ||
        typeof toolMapData.toolMap !== 'object' ||
        toolMapData.toolMap === null ||
        Array.isArray(toolMapData.toolMap) ||
        Object.keys(toolMapData.toolMap).length === 0
    ) {
        console.error('Invalid or empty toolMap in test-server/scripts/tool-map.json')
        process.exit(1)
    }
    const toolConstantsSrc = readFileSync(join(projectDir, 'src/filtering/tool-constants.ts'), 'utf8')
    const groupBlockMatch = toolConstantsSrc.match(/export const TOOL_GROUPS = \{([\s\S]*?)\} satisfies/)
    if (!groupBlockMatch?.[1]) {
        console.error('Failed to parse TOOL_GROUPS from src/filtering/tool-constants.ts')
        process.exit(1)
    }
    const groupBlockClean = groupBlockMatch[1]
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/\/\/[^\r\n]*/g, '')
    const toolToGroup = new Map()
    for (const groupMatch of groupBlockClean.matchAll(/(\w+):\s*\[([\s\S]*?)\]/g)) {
        const groupName = groupMatch[1]
        for (const toolMatch of groupMatch[2].matchAll(/'([a-z0-9_-]+)'/g)) {
            toolToGroup.set(toolMatch[1], groupName)
        }
    }
    const ok = checkEmptyDomainChecksAndReqParity(projectDir, undefined, toolMapData.toolMap, toolToGroup)
    if (!ok) process.exit(1)
    console.log('Domain checks and requirements parity OK.')
}
