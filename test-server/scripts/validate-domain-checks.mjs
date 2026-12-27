import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * Verify that `### Specific Domain Checks` sections are non-empty and that
 * `test-server/standard/tool-group-requirements.md` matches on-disk standard test files.
 * Accepts an optional preloaded `trackFiles` map (`track -> [{ file, content }]`) to avoid redundant disk reads.
 */
export function checkEmptyDomainChecksAndReqParity(projectDir, trackFiles) {
    const emptyChecks = []
    for (const track of ['standard', 'codemode']) {
        const entries =
            trackFiles?.get(track) ??
            readdirSync(join(projectDir, 'test-server', track))
                .filter((f) => f.startsWith('test-') && f.endsWith('.md'))
                .map((file) => ({
                    file,
                    content: readFileSync(join(projectDir, 'test-server', track, file), 'utf8'),
                }))
        for (const { file, content } of entries) {
            const m = content.match(
                /### Specific Domain Checks\r?\n([\s\S]*?)(?=\r?\n#{1,3}\s|$)/
            )
            if (m && !/^-\s+\S/m.test(m[1])) emptyChecks.push(`${track}/${file}`)
        }
    }
    if (emptyChecks.length > 0) console.error('Empty ### Specific Domain Checks:', emptyChecks)
    const reqText = readFileSync(join(projectDir, 'test-server/standard/tool-group-requirements.md'), 'utf8')
    const listed = new Set()
    for (const line of reqText.split(/\r?\n/)) {
        const range = line.match(/^\|\s*`(test-[a-z0-9-]+-part)(\d+)\.md`\s*\.\.\s*`part(\d+)\.md`/)
        if (range) {
            const start = Number(range[2])
            const end = Number(range[3])
            if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end) {
                console.error(`Invalid range in tool-group-requirements.md: ${line.trim()}`)
                return false
            }
            for (let i = start; i <= end; i++) listed.add(`${range[1]}${i}.md`)
            continue
        }
        const single = line.match(/^\|\s*`(test-[a-z0-9-]+\.md)`/)
        if (single) listed.add(single[1])
    }
    const standardEntries = trackFiles?.get('standard')
    const disk = new Set(
        standardEntries
            ? standardEntries.map((e) => e.file)
            : readdirSync(join(projectDir, 'test-server/standard')).filter(
                  (f) => f.startsWith('test-') && f.endsWith('.md')
              )
    )
    const missingInReq = [...disk].filter((f) => !listed.has(f)).sort()
    const extraInReq = [...listed].filter((f) => !disk.has(f)).sort()
    if (missingInReq.length > 0 || extraInReq.length > 0) {
        console.error('tool-group-requirements.md drift:', { missingInReq, extraInReq })
    }
    return emptyChecks.length === 0 && missingInReq.length === 0 && extraInReq.length === 0
}
