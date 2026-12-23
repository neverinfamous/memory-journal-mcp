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

function isVisualizeJsonOutput(options: z.infer<typeof visualizeSchema>, command: Command): boolean {
    if (options.json === true) return true
    if (options.json === false) return false
    const globals = command.optsWithGlobals<Record<string, unknown>>()
    return globals['json'] === true
}

function writeVisualizeOutput(
    outPath: string | undefined,
    jsonOutput: boolean,
    mermaid: string,
    graph: { nodes: unknown[]; edges: unknown[] }
): void {
    if (outPath !== undefined) {
        if (jsonOutput) {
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
        return
    }
    if (jsonOutput) {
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
        return
    }
    process.stdout.write(mermaid + '\n')
}

export async function visualizeAction(
    options: z.infer<typeof visualizeSchema>,
    command: Command
): Promise<void> {
    if (options.dumpConfig !== true) {
        try {
            assertCrossWorkspaceOnlyCliFlags(options)
            if (options.crossWorkspaceOnly !== true && options.workspace?.trim() === '') {
                throw new Error("Invalid --workspace '': expected a non-empty workspace identifier.")
            }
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

        const outPath =
            options.out !== undefined
                ? await writeSafeCliOutputFile(options.out, '--out', mermaid)
                : undefined
        writeVisualizeOutput(outPath, isVisualizeJsonOutput(options, command), mermaid, graph)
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
