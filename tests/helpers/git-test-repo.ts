/**
 * [INTENT] Shared fast Git fixture helpers for Vitest suites.
 * Eliminates repeated `git config` / `git add` / `git commit` Windows subprocess overhead
 * using `GIT_CONFIG_NOSYSTEM=1`, `commit.gpgsign=false`, `gc.auto=0`, and `git fast-import`.
 */

import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as path from 'node:path'

export const FAST_TEST_GIT_ENV: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: 'Test User',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'Test User',
    GIT_COMMITTER_EMAIL: 'test@example.com',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
    GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_COUNT: '2',
    GIT_CONFIG_KEY_0: 'commit.gpgsign',
    GIT_CONFIG_VALUE_0: 'false',
    GIT_CONFIG_KEY_1: 'gc.auto',
    GIT_CONFIG_VALUE_1: '0',
}

export interface FastGitCommitSpec {
    message: string
    files?: Record<string, string>
    deletes?: string[]
    branch?: string
    tag?: string
    timestampSec?: number
}

/**
 * Runs a single `git` command with isolated, GPG-disabled, no-window test defaults.
 */
export function runFastGit(
    cwd: string,
    args: readonly string[],
    extraEnv?: NodeJS.ProcessEnv
): string {
    return execFileSync('git', [...args], {
        cwd,
        encoding: 'utf-8',
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        env: extraEnv ? { ...FAST_TEST_GIT_ENV, ...extraEnv } : FAST_TEST_GIT_ENV,
    }).trim()
}

/**
 * Initializes a repository and imports all commits/tags via a single `git fast-import` stream.
 * Returns commit SHAs in oldest-to-newest order (matching `commits` indices).
 */
export function createFastGitRepo(
    repoDir: string,
    commits: readonly FastGitCommitSpec[],
    options?: {
        branch?: string
        checkout?: boolean
    }
): string[] {
    const branch = options?.branch ?? 'main'
    fs.mkdirSync(repoDir, { recursive: true })
    execFileSync('git', ['init', '--quiet', '-b', branch], {
        cwd: repoDir,
        stdio: 'ignore',
        windowsHide: true,
        env: FAST_TEST_GIT_ENV,
    })

    if (commits.length === 0) {
        return []
    }

    const baseTs = 1_700_000_000
    const chunks: string[] = []
    for (let i = 0; i < commits.length; i++) {
        const spec = commits[i]
        if (!spec) continue
        const mark = i + 1
        const ref = `refs/heads/${spec.branch ?? branch}`
        const ts = spec.timestampSec ?? baseTs + i * 60
        const msgBuf = Buffer.from(spec.message, 'utf-8')

        chunks.push(
            `commit ${ref}\n`,
            `mark :${String(mark)}\n`,
            `author Test User <test@example.com> ${String(ts)} +0000\n`,
            `committer Test User <test@example.com> ${String(ts)} +0000\n`,
            `data ${String(msgBuf.byteLength)}\n`,
            `${spec.message}\n`
        )
        if (i > 0) {
            chunks.push(`from :${String(mark - 1)}\n`)
        }
        if (spec.deletes) {
            for (const delPath of spec.deletes) {
                chunks.push(`D ${delPath.replaceAll('\\', '/')}\n`)
            }
        }
        if (spec.files) {
            for (const [filePath, content] of Object.entries(spec.files)) {
                const buf = Buffer.from(content, 'utf-8')
                chunks.push(
                    `M 100644 inline ${filePath.replaceAll('\\', '/')}\n`,
                    `data ${String(buf.byteLength)}\n`,
                    `${content}\n`
                )
            }
        }
        chunks.push('\n')
        if (spec.tag) {
            chunks.push(`reset refs/tags/${spec.tag}\n`, `from :${String(mark)}\n\n`)
        }
    }
    chunks.push('done\n')

    execFileSync('git', ['fast-import', '--quiet'], {
        cwd: repoDir,
        input: chunks.join(''),
        stdio: ['pipe', 'ignore', 'pipe'],
        windowsHide: true,
        env: FAST_TEST_GIT_ENV,
    })

    if (options?.checkout !== false) {
        execFileSync('git', ['checkout', '--quiet', '-f', branch], {
            cwd: repoDir,
            stdio: 'ignore',
            windowsHide: true,
            env: FAST_TEST_GIT_ENV,
        })
    }

    const revList = runFastGit(repoDir, ['rev-list', '--reverse', 'HEAD'])
    return revList ? revList.split(/\r?\n/).filter(Boolean) : []
}

/**
 * Ensures parent directories exist before copying a template git repository into `targetDir`.
 */
export function cloneTemplateGitRepo(templateDir: string, targetDir: string): string {
    fs.mkdirSync(path.dirname(targetDir), { recursive: true })
    fs.cpSync(templateDir, targetDir, { recursive: true })
    return targetDir
}
