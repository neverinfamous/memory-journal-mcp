import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'

const LINE_SPLIT_RE = /\r?\n/

export interface CommitInvocation {
    command: string
    args: string[]
}

export type ExecRunner = (cmd: string, args: readonly string[], cwd: string) => void

function hasNewerTsInDir(dirPath: string, targetMtimeMs: number): boolean {
    const dirStat = fs.lstatSync(dirPath, { throwIfNoEntry: false })
    if (!dirStat) return false
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return true
    for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
        if (entry.isSymbolicLink()) return true
        if (entry.isDirectory()) {
            if (hasNewerTsInDir(path.join(dirPath, entry.name), targetMtimeMs)) return true
        } else if (entry.isFile() && entry.name.endsWith('.ts')) {
            const st = fs.lstatSync(path.join(dirPath, entry.name), { throwIfNoEntry: false })
            if (st && st.mtimeMs > targetMtimeMs) return true
        }
    }
    return false
}

function isContainedInRealRoot(targetPath: string, realRoot: string): boolean {
    try {
        const realTarget = fs.realpathSync.native(targetPath)
        const normRoot = process.platform === 'win32' ? realRoot.toLowerCase() : realRoot
        const normTarget = process.platform === 'win32' ? realTarget.toLowerCase() : realTarget
        const rel = path.relative(normRoot, normTarget)
        return (
            rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel))
        )
    } catch {
        return false
    }
}

function isNonSymlinkDir(dirPath: string): boolean {
    const st = fs.lstatSync(dirPath, { throwIfNoEntry: false })
    return st !== undefined && !st.isSymbolicLink() && st.isDirectory()
}

function isAbsentOrNonSymlinkDir(dirPath: string): boolean {
    const st = fs.lstatSync(dirPath, { throwIfNoEntry: false })
    return st === undefined || (!st.isSymbolicLink() && st.isDirectory())
}

function isCompiledCommitFresh(rootDir: string): boolean {
    try {
        const compiledCommit = path.join(rootDir, 'dist', 'vendor', 'commit', 'commit.js')
        const compiledStat = fs.lstatSync(compiledCommit, { throwIfNoEntry: false })
        if (!compiledStat || compiledStat.isSymbolicLink() || !compiledStat.isFile()) return false

        const realRoot = fs.realpathSync.native(rootDir)
        if (
            !isNonSymlinkDir(path.join(rootDir, 'dist')) ||
            !isNonSymlinkDir(path.join(rootDir, 'dist', 'vendor')) ||
            !isNonSymlinkDir(path.join(rootDir, 'dist', 'vendor', 'commit')) ||
            !isAbsentOrNonSymlinkDir(path.join(rootDir, 'scripts')) ||
            !isAbsentOrNonSymlinkDir(path.join(rootDir, 'src')) ||
            !isAbsentOrNonSymlinkDir(path.join(rootDir, 'src', 'vendor'))
        ) {
            return false
        }
        if (!isContainedInRealRoot(compiledCommit, realRoot)) return false

        const commitScript = path.join(rootDir, 'scripts', 'commit.ts')
        const sourceStat = fs.lstatSync(commitScript, { throwIfNoEntry: false })
        if (sourceStat && (sourceStat.isSymbolicLink() || sourceStat.mtimeMs > compiledStat.mtimeMs)) {
            return false
        }

        if (hasNewerTsInDir(path.join(rootDir, 'src', 'vendor', 'commit'), compiledStat.mtimeMs)) {
            return false
        }
        return true
    } catch {
        return false
    }
}

export function buildCommitInvocation(
    rootDir: string,
    dirtyFiles: readonly string[]
): CommitInvocation {
    const compiledCommit = path.join(rootDir, 'dist', 'vendor', 'commit', 'commit.js')
    const tsxCli = path.join(rootDir, 'node_modules', 'tsx', 'dist', 'cli.mjs')
    const commitScript = path.join(rootDir, 'scripts', 'commit.ts')
    const scriptEntryArgs = isCompiledCommitFresh(rootDir)
        ? [compiledCommit]
        : [tsxCli, commitScript]
    return {
        command: process.execPath,
        args: [
            ...scriptEntryArgs,
            '--msg',
            'chore(docs): update test badges',
            '--impact',
            '0.1',
            '--confidence',
            '1.0',
            '--validation',
            'none',
            '--no-history',
            ...dirtyFiles.flatMap((f) => ['--add', f]),
        ],
    }
}

function defaultExecRunner(cmd: string, args: readonly string[], cwd: string): void {
    execFileSync(cmd, [...args], { stdio: ['ignore', 'inherit', 'inherit'], cwd, windowsHide: true })
}

export function autoCommitDirtyBadgeFiles(
    filesToUpdate: readonly string[],
    updatedFiles: readonly string[],
    rootDir: string,
    env: NodeJS.ProcessEnv,
    execFn: ExecRunner = defaultExecRunner
): boolean {
    const ghActions = env['GITHUB_ACTIONS']
    if (ghActions !== undefined && ghActions.length > 0) return true

    const commitScript = path.join(rootDir, 'scripts', 'commit.ts')
    const commitScriptStat = fs.lstatSync(commitScript, { throwIfNoEntry: false })
    if (
        commitScriptStat === undefined ||
        commitScriptStat.isSymbolicLink() ||
        !commitScriptStat.isFile()
    ) {
        return true
    }

    const updatedSet = new Set(updatedFiles)
    const remaining = filesToUpdate.filter((file) => !updatedSet.has(file))
    const gitModified = new Set<string>()
    if (remaining.length > 0) {
        try {
            const diff = execFileSync('git', ['ls-files', '-m', '--', ...remaining], {
                cwd: rootDir,
                encoding: 'utf-8',
                stdio: ['ignore', 'pipe', 'pipe'],
                windowsHide: true,
            }).trim()
            for (const line of diff.split(LINE_SPLIT_RE)) {
                const trimmed = line.trim()
                if (trimmed.length > 0) gitModified.add(trimmed.replaceAll('\\', '/'))
            }
        } catch (error: unknown) {
            console.error(
                'git ls-files failed for badge files:',
                error instanceof Error ? error.message : String(error)
            )
        }
    }

    const dirtyFiles = filesToUpdate.filter(
        (file) => updatedSet.has(file) || gitModified.has(file.replaceAll('\\', '/'))
    )
    if (dirtyFiles.length === 0) return true

    console.log(`\nAuto-committing badge updates for: ${dirtyFiles.join(', ')}`)
    const inv = buildCommitInvocation(rootDir, dirtyFiles)
    const entryScript = inv.args[0] ?? ''
    const entryStat = fs.lstatSync(entryScript, { throwIfNoEntry: false })
    if (entryStat === undefined || entryStat.isSymbolicLink() || !entryStat.isFile()) {
        console.error(
            `Failed to auto-commit badge updates: commit entrypoint not found at ${entryScript}`
        )
        return false
    }

    try {
        execFn(inv.command, inv.args, rootDir)
        console.log('Successfully auto-committed badge updates.')
        return true
    } catch (err: unknown) {
        console.error(
            'Failed to auto-commit badge updates:',
            err instanceof Error ? err.message : String(err)
        )
        return false
    }
}
