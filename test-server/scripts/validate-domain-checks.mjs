import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * Verify that `### Specific Domain Checks` sections are non-empty and that
 * `test-server/standard/tool-group-requirements.md` matches on-disk standard test files.
 */
export function checkEmptyDomainChecksAndReqParity(projectDir) {
    const emptyChecks = []
    for (const track of ['standard', 'codemode']) {
        const dir = join(projectDir, 'test-server', track)
        for (const file of readdirSync(dir).filter((f) => f.startsWith('test-') && f.endsWith('.md'))) {
            const m = readFileSync(join(dir, file), 'utf8').match(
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
            for (let i = Number(range[2]); i <= Number(range[3]); i++) listed.add(`${range[1]}${i}.md`)
            continue
        }
        const single = line.match(/^\|\s*`(test-[a-z0-9-]+\.md)`/)
        if (single) listed.add(single[1])
    }
    const disk = new Set(
        readdirSync(join(projectDir, 'test-server/standard')).filter((f) => f.startsWith('test-') && f.endsWith('.md'))
    )
    const missingInReq = [...disk].filter((f) => !listed.has(f)).sort()
    const extraInReq = [...listed].filter((f) => !disk.has(f)).sort()
    if (missingInReq.length > 0 || extraInReq.length > 0) {
        console.error('tool-group-requirements.md drift:', { missingInReq, extraInReq })
    }
    return emptyChecks.length === 0 && missingInReq.length === 0 && extraInReq.length === 0
}
