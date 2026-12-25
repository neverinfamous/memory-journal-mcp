/**
 * [INTENT] Factory and runtime pooling for `GitHubIntegration` instances.
 * [INVARIANT] On network transport with omitted or relative `workingDir`, never resolve
 * `process.cwd()` and disable local git probes on the pooled instance.
 */

import { createHash } from 'node:crypto'
import * as path from 'node:path'
import type { ServerRuntime } from '../../utils/maintenance-lock.js'
import { isEffectiveNetworkTransport } from '../../utils/workspace-resolver.js'
import { isCrossPlatformAbsolutePath } from '../../handlers/tools/git-schemas.js'
import { GitHubIntegration } from './index.js'

const NETWORK_NO_CWD_KEY = '<network-no-cwd>'

/**
 * Factory method for creating a GitHubIntegration instance.
 * Pools instances by normalized working directory (or `<network-no-cwd>` sentinel on
 * network transport without an absolute path) and a 12-char SHA-256 prefix of
 * `effectiveToken` on ServerRuntime to prevent state bleed and cross-project coupling.
 */
export function getGitHubIntegration(
    workingDir = '.',
    runtime?: ServerRuntime,
    token?: string
): GitHubIntegration {
    const isNetwork = isEffectiveNetworkTransport(runtime)
    const disableLocalGit =
        isNetwork && (workingDir === '' || workingDir === '.' || !isCrossPlatformAbsolutePath(workingDir))
    const resolvedDir = disableLocalGit
        ? NETWORK_NO_CWD_KEY
        : path.resolve(workingDir === '.' ? process.cwd() : workingDir)
    const normalizedDir =
        disableLocalGit
            ? NETWORK_NO_CWD_KEY
            : process.platform === 'win32'
              ? resolvedDir.toLowerCase()
              : resolvedDir

    const effectiveToken = token !== undefined && token !== '' ? token : process.env['GITHUB_TOKEN']

    // Support instance-scoped runtime pools for multi-tenant isolation
    if (runtime) {
        runtime.githubClientPool ??= new Map<string, GitHubIntegration>()
        const cacheKey =
            effectiveToken !== undefined && effectiveToken !== ''
                ? `${normalizedDir}:${createHash('sha256').update(effectiveToken).digest('hex').substring(0, 12)}`
                : normalizedDir
        let instance = runtime.githubClientPool.get(cacheKey)
        if (!instance) {
            instance = new GitHubIntegration(resolvedDir, effectiveToken, disableLocalGit)
            runtime.githubClientPool.set(cacheKey, instance)
        }
        return instance
    }

    // Fallback to non-pooled transient instances if no runtime is provided
    return new GitHubIntegration(resolvedDir, effectiveToken, disableLocalGit)
}
