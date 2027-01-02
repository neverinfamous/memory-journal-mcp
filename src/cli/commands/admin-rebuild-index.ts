/** CLI `admin rebuild-index` scope resolution and action handler. */

import type { Command } from 'commander'
import { type z } from 'zod'

import type { adminRebuildIndexOptionsSchema } from '../schemas.js'
import { resolveAutoPruneScope } from '../../utils/workspace-resolver.js'
import {
    assertValidRawCliWorkspaceFlag,
    enforceCliTeamRbac,
    getCliCommandDb as getDb,
    resolveCliServerOptions,
} from './db-helper.js'
import { formatCliError, writeCliResult } from './cli-output.js'

type CliAdminServerOptions = Awaited<ReturnType<typeof getDb>>['serverOptions']

// [INVARIANT] `--all-workspaces` forbids concrete `--workspace` and `--default-project`; scope validation runs before opening SQLite.
function resolveCliRebuildScope(
    options: z.infer<typeof adminRebuildIndexOptionsSchema>,
    serverOptions: CliAdminServerOptions
): { workspaceId: string; projectNumber?: number } {
    assertValidRawCliWorkspaceFlag(options.workspace)
    const explicitWs = options.workspace?.trim()
    const requestedProj = options.defaultProject
    if (options.allWorkspaces === true) {
        if (explicitWs !== undefined && explicitWs !== '' && explicitWs !== '*') {
            throw new Error(
                `Conflicting --all-workspaces and --workspace '${explicitWs}'. Omit --workspace or pass '--workspace *' with --all-workspaces.`
            )
        }
        if (requestedProj !== undefined) {
            throw new Error(
                'Conflicting --all-workspaces and --default-project. Omit --default-project when rebuilding all workspaces.'
            )
        }
        return { workspaceId: '*' }
    }
    if (explicitWs === '*') {
        throw new Error(
            "Refusing wildcard '--workspace *' in rebuild-index without explicit confirmation. Pass --all-workspaces to rebuild all workspaces."
        )
    }
    const hasExplicitWs = explicitWs !== undefined && explicitWs !== ''
    const targetWs = hasExplicitWs
        ? explicitWs
        : requestedProj === undefined
          ? serverOptions.defaultWorkspaceId
          : undefined
    const targetProj =
        requestedProj ?? (!hasExplicitWs ? serverOptions.defaultProjectNumber : undefined)
    return resolveAutoPruneScope(targetWs, targetProj, serverOptions.projectRegistry, {
        explicitWorkspace: hasExplicitWs,
    })
}

export async function rebuildIndexAction(
    options: z.infer<typeof adminRebuildIndexOptionsSchema>,
    command: Command
): Promise<void> {
    const preResolved = resolveCliServerOptions(options, command)
    let preValidatedScope: { workspaceId: string; projectNumber?: number } | undefined
    if (options.dumpConfig !== true) {
        try {
            preValidatedScope = resolveCliRebuildScope(options, preResolved.serverOptions)
        } catch (e) {
            process.stderr.write(`Rebuild index failed: ${formatCliError(e)}\n`)
            process.exitCode = 1
            return
        }
    }
    const { db, serverOptions } = await getDb(options, command, { preResolved })
    let exitCode = 0
    let vectorManager: { dispose(): Promise<void> } | undefined
    try {
        const rebuildScope = preValidatedScope ?? resolveCliRebuildScope(options, serverOptions)
        if (options.team === true) {
            enforceCliTeamRbac(db, serverOptions, 'admin', rebuildScope.workspaceId)
        }
        const { VectorSearchManager } = await import('../../vector/vector-search-manager/index.js')
        const createdVectorManager = new VectorSearchManager(db, {
            modelName: serverOptions.embeddingModel,
        })
        vectorManager = createdVectorManager

        if (options.json === false) {
            process.stderr.write('Rebuilding vector index...\n')
        }
        const result = await createdVectorManager.rebuildIndex(undefined, {
            workspaceId: rebuildScope.workspaceId,
            ...(rebuildScope.projectNumber !== undefined
                ? { projectNumber: rebuildScope.projectNumber }
                : {}),
        })
        const stats = createdVectorManager.getStats()

        if (!result.success) {
            const firstErr = result.firstError !== null ? ` (${formatCliError(result.firstError)})` : ''
            process.stderr.write(
                `Rebuild index failed: ${String(result.failed)} entries could not be indexed${firstErr}\n`
            )
            if (options.json !== false) {
                const sanitizedResult = {
                    ...result,
                    ...(result.firstError !== null ? { firstError: formatCliError(result.firstError) } : {}),
                    ...(typeof result.warning === 'string' ? { warning: formatCliError(result.warning) } : {}),
                }
                process.stdout.write(JSON.stringify({ status: 'failed', ...sanitizedResult, stats }, null, 2) + '\n')
            }
            exitCode = 1
        } else {
            writeCliResult(
                { status: 'success', stats },
                options.json,
                `Rebuilt vector index (${String(stats.itemCount)} vectors)`
            )
        }
    } catch (e) {
        process.stderr.write(`Rebuild index failed: ${formatCliError(e)}\n`)
        exitCode = 1
    } finally {
        await vectorManager?.dispose().catch(() => undefined)
        db.close()
    }
    if (exitCode !== 0) {
        process.exitCode = exitCode
    }
}
