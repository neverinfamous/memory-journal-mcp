import type { Command } from 'commander'
import { type z } from 'zod'
import { ValidationError } from '../../types/errors.js'
import { buildRelationshipMermaid } from '../../handlers/tools/relationship-mermaid.js'
import { visualizeOptionsSchema } from '../schemas.js'
import {
    assertSafeCliOutputFile,
    getCliCommandDb as getDb,
    resolveCliReadScope,
    writeSafeCliOutputFile,
} from './db-helper.js'
import { formatCliError, stripAnsiAndControlChars } from './cli-output.js'

export const visualizeSchema = visualizeOptionsSchema

function assertCrossWorkspaceOnlyCliFlags(options: z.infer<typeof visualizeSchema>): void {
    if (options.crossWorkspaceOnly !== true) return
    if (options.team === true) {
        throw new ValidationError(
            '--cross-workspace-only is only supported on the Personal database (not --team).'
        )
    }
    if (options.defaultProject !== undefined) {
        throw new ValidationError(
            "--cross-workspace-only cannot be combined with --default-project (requires --workspace '*')."
        )
    }
    if (options.workspace !== undefined && options.workspace.trim() !== '*') {
        throw new ValidationError(
            "--cross-workspace-only requires --workspace '*' (or omit --workspace)."
        )
    }
    if (
        options.workspace === undefined &&
        options.defaultWorkspaceId !== undefined &&
        options.defaultWorkspaceId.trim() !== '*'
    ) {
        throw new ValidationError(
            "--cross-workspace-only cannot be combined with a concrete --default-workspace-id (requires --workspace '*')."
        )
    }
}

function resolveVisualizeCliScope(
    db: Awaited<ReturnType<typeof getDb>>['db'],
    serverOptions: Awaited<ReturnType<typeof getDb>>['serverOptions'],
    options: z.infer<typeof visualizeSchema>
): { workspaceId?: string | undefined; projectNumber?: number | undefined } {
    if (options.crossWorkspaceOnly === true) {
        assertCrossWorkspaceOnlyCliFlags(options)
        return { workspaceId: '*', projectNumber: undefined }
    }
    return resolveCliReadScope(db, serverOptions, options)
}

export async function visualizeAction(
    options: z.infer<typeof visualizeSchema>,
    command: Command
): Promise<void> {
    if (options.dumpConfig !== true) {
        try {
            assertCrossWorkspaceOnlyCliFlags(options)
            if (options.out !== undefined) {
                await assertSafeCliOutputFile(options.out, '--out')
            }
        } catch (e) {
            process.stderr.write(`Visualize failed: ${formatCliError(e)}\n`)
            process.exit(1)
        }
    }
    const { db, serverOptions } = await getDb(options, command)
    let failed = false
    try {
        const { workspaceId, projectNumber } = resolveVisualizeCliScope(db, serverOptions, options)
        const graph = db.visualizeRelationships({
            depth: 3,
            limit: 200,
            ...(workspaceId !== undefined ? { workspaceId } : {}),
            ...(projectNumber !== undefined ? { projectNumber } : {}),
            ...(options.crossWorkspaceOnly === true ? { crossWorkspaceOnly: true } : {}),
        })

        const mermaid = buildRelationshipMermaid(graph, {
            previewMode: 'raw-slice',
            includeEmptyPlaceholder: true,
            stripText: (raw) => stripAnsiAndControlChars(raw, { preserveNewlines: false }),
        })

        if (options.out !== undefined) {
            const outPath = await writeSafeCliOutputFile(options.out, '--out', mermaid)
            if (options.json === true) {
                process.stdout.write(
                    JSON.stringify(
                        {
                            status: 'success',
                            path: outPath,
                            nodeCount: graph.nodes.length,
                            edgeCount: graph.edges.length,
                            mermaid,
                        },
                        null,
                        2
                    ) + '\n'
                )
            } else {
                process.stdout.write(`Visualization written to ${formatCliError(outPath)}\n`)
            }
        } else if (options.json === true) {
            process.stdout.write(
                JSON.stringify(
                    {
                        status: 'success',
                        nodeCount: graph.nodes.length,
                        edgeCount: graph.edges.length,
                        nodes: graph.nodes,
                        edges: graph.edges,
                        mermaid,
                    },
                    null,
                    2
                ) + '\n'
            )
        } else {
            process.stdout.write(mermaid + '\n')
        }
    } catch (e) {
        failed = true
        process.stderr.write(`Visualize failed: ${formatCliError(e)}\n`)
    } finally {
        db.close()
    }
    if (failed) {
        process.exit(1)
    }
}
