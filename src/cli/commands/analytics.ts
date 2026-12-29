import type { Command } from 'commander'
import { type z } from 'zod'
import { analyticsOptionsSchema } from '../schemas.js'
import { formatCliError, writeCliResult } from './cli-output.js'
import {
    assertValidRawCliWorkspaceFlag,
    getCliCommandDb as getDb,
    resolveCliReadScope,
    resolveCliServerOptions,
} from './db-helper.js'
import { resolveCliQueryScope } from '../../utils/workspace-resolver.js'

export const analyticsSchema = analyticsOptionsSchema

export async function analyticsStatsAction(options: z.infer<typeof analyticsSchema>, command: Command): Promise<void> {
    if (options.dumpConfig !== true) {
        try {
            assertValidRawCliWorkspaceFlag(options.workspace)
        } catch (e) {
            process.stderr.write(`Analytics stats failed: ${formatCliError(e)}\n`)
            process.exitCode = 1
            return
        }
    }
    let preResolved: ReturnType<typeof resolveCliServerOptions> | undefined
    if (options.dumpConfig !== true) {
        try {
            preResolved = resolveCliServerOptions(options, command)
            const trimmedWs = options.workspace?.trim()
            resolveCliQueryScope(
                trimmedWs !== undefined && trimmedWs !== '' ? trimmedWs : undefined,
                options.defaultProject,
                preResolved.serverOptions
            )
        } catch (e) {
            process.stderr.write(`Analytics stats failed: ${formatCliError(e)}\n`)
            process.exitCode = 1
            return
        }
    }
    const { db, serverOptions } = await getDb(options, command, { preResolved })
    let failed = false
    try {
        const { workspaceId, projectNumber } = resolveCliReadScope(db, serverOptions, options)
        const result = db.getStatistics(
            undefined,
            undefined,
            undefined,
            undefined,
            workspaceId,
            projectNumber
        )
        const rawTotal = result['totalEntries']
        const totalEntries = typeof rawTotal === 'number' ? String(rawTotal) : '0'
        writeCliResult(result, options.json, `Statistics: ${totalEntries} entries.`)
    } catch (e) {
        failed = true
        process.stderr.write(`Analytics stats failed: ${formatCliError(e)}\n`)
    } finally {
        db.close()
    }
    if (failed) {
        process.exitCode = 1
    }
}

export async function analyticsInsightsAction(options: z.infer<typeof analyticsSchema>, command: Command): Promise<void> {
    if (options.dumpConfig !== true) {
        try {
            assertValidRawCliWorkspaceFlag(options.workspace)
        } catch (e) {
            process.stderr.write(`Analytics insights failed: ${formatCliError(e)}\n`)
            process.exitCode = 1
            return
        }
    }
    let preResolved: ReturnType<typeof resolveCliServerOptions> | undefined
    if (options.dumpConfig !== true) {
        try {
            preResolved = resolveCliServerOptions(options, command)
            const trimmedWs = options.workspace?.trim()
            resolveCliQueryScope(
                trimmedWs !== undefined && trimmedWs !== '' ? trimmedWs : undefined,
                options.defaultProject,
                preResolved.serverOptions
            )
        } catch (e) {
            process.stderr.write(`Analytics insights failed: ${formatCliError(e)}\n`)
            process.exitCode = 1
            return
        }
    }
    const { db, serverOptions } = await getDb(options, command, { preResolved })
    let failed = false
    try {
        const { workspaceId, projectNumber } = resolveCliReadScope(db, serverOptions, options)
        // [INVARIANT] Cross-workspace signals are enabled only for personal unscoped wildcard (`'*'`, no project) queries.
        const includeCrossWorkspaceSignals =
            options.team !== true && workspaceId === '*' && projectNumber === undefined
        const result = db.getCrossProjectInsights({
            minEntries: 1,
            inactiveThresholdDays: 30,
            ...(workspaceId !== undefined ? { workspaceId } : {}),
            ...(projectNumber !== undefined ? { projectNumber } : {}),
            ...(includeCrossWorkspaceSignals ? { includeCrossWorkspaceSignals: true } : {}),
        })
        const projectCount = String(result.projects.length)
        writeCliResult(result, options.json, `Cross-project insights: ${projectCount} projects.`)
    } catch (e) {
        failed = true
        process.stderr.write(`Analytics insights failed: ${formatCliError(e)}\n`)
    } finally {
        db.close()
    }
    if (failed) {
        process.exitCode = 1
    }
}
