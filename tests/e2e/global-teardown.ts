/**
 * Playwright global teardown for memory-journal-mcp E2E tests.
 *
 * Sweeps any orphaned E2E `dist/cli.js` server processes spawned during the test
 * run (webServers or dedicated-port child servers) without touching live stdio
 * MCP servers or unrelated processes on the host.
 */

import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

interface ProcessRow {
    pid: number
    commandLine: string
}

/**
 * Identify whether a process command line belongs to a memory-journal-mcp E2E
 * HTTP server rather than a live stdio MCP server or unrelated Node process.
 */
function isOrphanedE2eServer(commandLine: string): boolean {
    const normalized = commandLine.replace(/\\/g, '/').toLowerCase()
    const isCliServer = normalized.includes('dist/cli.js') && normalized.includes('--transport') && normalized.includes('http')
    if (!isCliServer) return false
    return (
        normalized.includes('.test-output/e2e/') ||
        normalized.includes('test-e2e-') ||
        normalized.includes('test-oauth-scopes.db') ||
        normalized.includes('test-briefing-')
    )
}

async function listWindowsNodeProcesses(): Promise<ProcessRow[]> {
    const script =
        "$p = Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" -Property ProcessId,CommandLine; " +
        'if ($p) { $p | Select-Object ProcessId,CommandLine | ConvertTo-Json -Compress }'
    const { stdout } = await execFileAsync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', script],
        { encoding: 'utf8', windowsHide: true, timeout: 10_000, maxBuffer: 5 * 1024 * 1024 }
    )
    const trimmed = stdout.trim()
    if (trimmed === '') return []

    const parsed: unknown = JSON.parse(trimmed)
    const items = Array.isArray(parsed) ? parsed : [parsed]
    const rows: ProcessRow[] = []
    for (const item of items) {
        if (typeof item !== 'object' || item === null) continue
        if (
            'ProcessId' in item &&
            'CommandLine' in item &&
            typeof item.ProcessId === 'number' &&
            Number.isSafeInteger(item.ProcessId) &&
            typeof item.CommandLine === 'string'
        ) {
            rows.push({ pid: item.ProcessId, commandLine: item.CommandLine })
        }
    }
    return rows
}

async function listPosixNodeProcesses(): Promise<ProcessRow[]> {
    const { stdout } = await execFileAsync('ps', ['-eo', 'pid=,args='], {
        encoding: 'utf8',
        timeout: 10_000,
        maxBuffer: 5 * 1024 * 1024,
    })
    const rows: ProcessRow[] = []
    for (const line of stdout.split('\n')) {
        const match = /^\s*([1-9]\d*)\s+(.+)$/.exec(line)
        if (match === null) continue
        const pid = Number(match[1])
        const commandLine = match[2] ?? ''
        if (Number.isSafeInteger(pid) && /\bnode\b/i.test(commandLine)) {
            rows.push({ pid, commandLine })
        }
    }
    return rows
}

async function terminatePid(pid: number): Promise<void> {
    if (process.platform === 'win32') {
        try {
            await execFileAsync('taskkill', ['/PID', String(pid), '/T', '/F'], {
                windowsHide: true,
                timeout: 5000,
            })
        } catch {
            // Process may have already exited
        }
        return
    }
    try {
        process.kill(pid, 'SIGKILL')
    } catch {
        // Process may have already exited
    }
}

export default async function globalTeardown(): Promise<void> {
    let rows: ProcessRow[]
    try {
        rows =
            process.platform === 'win32'
                ? await listWindowsNodeProcesses()
                : await listPosixNodeProcesses()
    } catch (err: unknown) {
        console.warn(
            `[e2e global-teardown] failed to list node processes: ${err instanceof Error ? err.message : String(err)}`
        )
        return
    }

    const excluded = new Set<number>([process.pid, process.ppid])
    const targets = rows.filter((row) => !excluded.has(row.pid) && isOrphanedE2eServer(row.commandLine))
    if (targets.length === 0) return

    await Promise.allSettled(targets.map((target) => terminatePid(target.pid)))
}
