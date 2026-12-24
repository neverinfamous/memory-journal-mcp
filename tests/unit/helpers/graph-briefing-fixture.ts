import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { DatabaseAdapter } from '../../../src/database/sqlite-adapter/index.js'
import { callTool } from '../../../src/handlers/tools/index.js'
import { DEFAULT_BRIEFING_CONFIG, type BriefingConfig } from '../../../src/handlers/resources/shared.js'
import type { ToolHandlerConfig } from '../../../src/types/index.js'
import { ServerRuntime } from '../../../src/utils/maintenance-lock.js'

export function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function unwrapCreatedId(result: unknown): number {
    if (!isRecord(result) || result['success'] !== true) {
        throw new Error(`Expected create_entry success, got: ${JSON.stringify(result)}`)
    }
    const id = result['id']
    if (typeof id !== 'number') {
        throw new Error(`Expected numeric id on create_entry result, got: ${JSON.stringify(result)}`)
    }
    return id
}

export function unwrapLinkSuccess(result: unknown): void {
    if (!isRecord(result) || result['success'] !== true) {
        throw new Error(`Expected link_entries success, got: ${JSON.stringify(result)}`)
    }
}

export interface GraphBriefingFixture {
    tmpDir: string
    db: DatabaseAdapter
    teamDb: DatabaseAdapter
    runtime: ServerRuntime
    config: ToolHandlerConfig
    briefingConfig: BriefingConfig
    seedEntry: (content: string, extra?: Record<string, unknown>) => Promise<number>
    cleanup: () => void
}

export async function createGraphBriefingFixture(): Promise<GraphBriefingFixture> {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mj-graph-pivots-'))
    const db = new DatabaseAdapter(':memory:')
    const teamDb = new DatabaseAdapter(':memory:')
    const cleanup = (): void => {
        try {
            try {
                db.close()
            } finally {
                teamDb.close()
            }
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true })
        }
    }
    try {
        await db.initialize()
        await teamDb.initialize()
        teamDb.applyTeamSchema()
    } catch (err) {
        cleanup()
        throw err
    }
    const runtime = new ServerRuntime()
    const projectRegistry = {
        'test-ws': { path: tmpDir, project_number: 5 },
    }
    const config: ToolHandlerConfig = {
        defaultWorkspaceId: 'test-ws',
        defaultProjectNumber: 5,
        projectRegistry,
        teamAdmin: 'alice',
        teamDefaultRole: 'admin',
        runtime,
    }
    const briefingConfig: BriefingConfig = {
        ...DEFAULT_BRIEFING_CONFIG,
        defaultWorkspaceId: 'test-ws',
        defaultProjectNumber: 5,
        entryCount: 5,
        projectRegistry,
    }

    const seedEntry = async (
        content: string,
        extra: Record<string, unknown> = {}
    ): Promise<number> => {
        const res = await callTool(
            'create_entry',
            {
                content,
                entry_type: 'technical_note',
                workspace_id: 'test-ws',
                project_number: 5,
                impact_score: 0.7,
                trust_score: 0.9,
                validation_status: 'passed',
                ...extra,
            },
            db,
            undefined,
            undefined,
            config,
            undefined,
            teamDb
        )
        return unwrapCreatedId(res)
    }

    const cleanup = (): void => {
        db.close()
        teamDb.close()
        fs.rmSync(tmpDir, { recursive: true, force: true })
    }

    return { tmpDir, db, teamDb, runtime, config, briefingConfig, seedEntry, cleanup }
}
