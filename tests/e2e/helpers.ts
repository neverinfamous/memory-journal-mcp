/**
 * Shared E2E test helpers for payload contract tests.
 *
 * Provides:
 * - createClient() — Streamable HTTP client factory
 * - callToolAndParse() — call tool + parse JSON response
 * - callToolRaw() — call tool + return raw MCP response (no JSON parsing)
 * - expectSuccess() — assert payload is not a structured error
 * - expectHandlerError() — assert payload IS a structured handler error
 * - getBaseURL() — resolve base URL from Playwright testInfo
 * - startServer() / stopServer() — managed child-process server lifecycle
 */

import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import type { TestInfo } from '@playwright/test'
import { expect } from '@playwright/test'
import { ChildProcess, execFile, execFileSync, spawn } from 'node:child_process'
import { createWriteStream, mkdirSync, type WriteStream } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

export const DEFAULT_PORT = 3105

export function parseTestParallelIndex(): number {
    const raw = process.env.TEST_PARALLEL_INDEX?.trim()
    if (!raw || !/^(?:0|[1-9]\d*)$/.test(raw)) return 0
    const parsed = Number(raw)
    return Number.isSafeInteger(parsed) ? parsed : 0
}

/**
 * Resolve the base URL from Playwright test info.
 * Falls back to http://localhost:${DEFAULT_PORT + workerIndex} when baseURL is unset or equals the default http://localhost:3105.
 */
export function getBaseURL(testInfo: TestInfo): string {
    const workerIndex = testInfo.parallelIndex ?? parseTestParallelIndex()
    const customBaseURL = (testInfo.project.use as { baseURL?: string }).baseURL
    if (customBaseURL && customBaseURL !== `http://localhost:${String(DEFAULT_PORT)}`) {
        return customBaseURL
    }

    return `http://localhost:${String(DEFAULT_PORT + workerIndex)}`
}

/**
 * Get the server URL based on the current worker's port assignment.
 * Useful for tests that need to construct their own URLs outside of Playwright's native baseURL.
 */
export function getServerUrl(path = ''): URL {
    const workerIndex = parseTestParallelIndex()
    return new URL(`http://localhost:${DEFAULT_PORT + workerIndex}${path}`)
}

/**
 * Create and connect a Streamable HTTP MCP client.
 * Caller is responsible for calling client.close() in afterAll.
 */
export async function createClient(port?: number, authToken?: string): Promise<Client> {
    const workerIndex = parseTestParallelIndex()
    const resolvedPort = port ?? (DEFAULT_PORT + workerIndex)

    const transport = new StreamableHTTPClientTransport(
        new URL(`http://localhost:${resolvedPort}/mcp`),
        {
            requestInit: {
                headers: {
                    ...(authToken ? { Authorization: `Bearer ${authToken}` } : {})
                }
            }
        }
    )
    const client = new Client(
        { name: 'payload-contract-test', version: '1.0.0' },
        { capabilities: { experimental: { progress: {} }, progress: {} } }
    )
    await client.connect(transport)

    const originalClose = client.close.bind(client)
    client.close = async () => {
        try {
            await transport.terminateSession()
        } catch {
            // Ignore termination errors if server is already closed or in stateless mode
        }
        await originalClose()
    }

    return client
}

const E2E_ENTRY_TOOLS = new Set([
    'create_entry',
    'update_entry',
    'get_recent_entries',
    'search_entries',
    'search_by_date_range',
    'semantic_search',
    'link_entries',
    'export_entries',
    'team_create_entry',
    'team_update_entry',
    'batch_create_entries',
    'team_get_recent',
    'team_search',
    'team_search_by_date_range',
    'team_semantic_search',
    'team_link_entries',
    'team_export_entries',
])

// [SIDE-EFFECT] callToolAndParse/callToolRaw silently inject workspace_id: 'default' for E2E_ENTRY_TOOLS when omitted (even on {}).
function withDefaultE2EWorkspace(
    toolName: string,
    args: Record<string, unknown>
): Record<string, unknown> {
    if (E2E_ENTRY_TOOLS.has(toolName) && !('workspace_id' in args)) {
        return { ...args, workspace_id: 'default' }
    }
    return args
}

const DEFAULT_E2E_TOOL_TIMEOUT_MS = 110_000

/**
 * Call a tool and parse the JSON text response into a typed object.
 * Asserts the response has text content and returns the parsed payload.
 */
export async function callToolAndParse(
    client: Client,
    toolName: string,
    args: Record<string, unknown>,
    timeoutMs = DEFAULT_E2E_TOOL_TIMEOUT_MS
): Promise<Record<string, unknown>> {
    const response = await client.callTool(
        {
            name: toolName,
            arguments: withDefaultE2EWorkspace(toolName, args),
        },
        { timeout: timeoutMs }
    )

    expect(Array.isArray(response.content)).toBe(true)

    const content = response.content as Array<{ type: string; text?: string }>
    expect(content.length).toBeGreaterThan(0)

    // Prefer structuredContent when populated by the server; otherwise parse JSON from the first text block.
    let payload: Record<string, unknown>
    if ('structuredContent' in response && response.structuredContent) {
        payload = response.structuredContent as Record<string, unknown>
    } else {
        const first = content[0]
        if (first === undefined || first.type !== 'text') {
            throw new Error(`Expected first content block to have type 'text', got: ${JSON.stringify(first)}`)
        }

        // Guard against SDK strict-schema stripping leaving only "[Structured output attached]" instead of JSON.
        if (first.text === '[Structured output attached]') {
            throw new Error('SDK stripped structuredContent and only optimization text remains.')
        }
        if (typeof first.text !== 'string') {
            throw new Error(`Expected text field on content block, got: ${JSON.stringify(first)}`)
        }

        const parsed: unknown = JSON.parse(first.text)
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
            throw new Error(`Expected JSON object tool payload, got: ${typeof parsed}`)
        }
        payload = parsed as Record<string, unknown>
    }

    // Structured handler failures set isError and still return { success: false }.
    // Any other isError is a transport or protocol failure.
    if (response.isError === true && payload.success !== false) {
        expect(response.isError, JSON.stringify(payload)).toBeUndefined()
    }

    return payload
}

/**
 * Assert that a parsed payload is NOT a structured error.
 * Throws a descriptive error if the tool returned { success: false, error: "..." }.
 */
export function expectSuccess(payload: Record<string, unknown>): void {
    if (payload.success === false) {
        throw new Error(`Tool returned error: ${JSON.stringify(payload.error)}`)
    }
}

/**
 * Call a tool and return the raw MCP response (without JSON parsing).
 * Useful for inspecting isError, checking raw text, or handling non-JSON.
 */
export async function callToolRaw(
    client: Client,
    toolName: string,
    args: Record<string, unknown>,
    timeoutMs = DEFAULT_E2E_TOOL_TIMEOUT_MS
): Promise<{
    content: Array<{ type: string; text: string }>
    isError?: boolean
}> {
    const response = await client.callTool(
        {
            name: toolName,
            arguments: withDefaultE2EWorkspace(toolName, args),
        },
        { timeout: timeoutMs }
    )
    return response as {
        content: Array<{ type: string; text: string }>
        isError?: boolean
    }
}

/**
 * Assert that a payload IS a structured handler error.
 * Checks for `{ success: false, error: "..." }` shape.
 */
export function expectHandlerError(
    payload: Record<string, unknown>,
    expectedMessage?: string | RegExp
): void {
    expect(payload.success, `Expected handler error, got: ${JSON.stringify(payload)}`).toBe(false)
    expect(typeof payload.error, `Missing error string in: ${JSON.stringify(payload)}`).toBe(
        'string'
    )

    if (expectedMessage instanceof RegExp) {
        expect(payload.error as string).toMatch(expectedMessage)
    } else if (typeof expectedMessage === 'string') {
        expect((payload.error as string).toLowerCase()).toContain(expectedMessage.toLowerCase())
    }
}

// =============================================================================
// Server Process Management
// =============================================================================

interface ManagedServer {
    process: ChildProcess
    port: number
    logStream?: WriteStream
}

const managedServers = new Map<number, ManagedServer>()

function hasProcessExited(proc: ChildProcess): boolean {
    return proc.exitCode !== null || proc.signalCode !== null
}

function killProcessTreeSync(proc: ChildProcess): void {
    if (hasProcessExited(proc)) return
    try {
        proc.kill('SIGKILL')
    } catch {
        // Process already exited
    }
    if (process.platform === 'win32' && proc.pid !== undefined) {
        try {
            execFileSync('taskkill', ['/PID', String(proc.pid), '/T', '/F'], {
                stdio: 'ignore',
                windowsHide: true,
                timeout: 5000,
            })
        } catch {
            // Process already exited
        }
    }
}

async function terminateChildProcess(proc: ChildProcess, gracefulMs = 3000): Promise<void> {
    if (hasProcessExited(proc)) return

    const exitPromise = new Promise<boolean>((resolve) => {
        proc.once('exit', () => resolve(true))
    })

    try {
        proc.kill('SIGTERM')
    } catch {
        return
    }

    let timer: ReturnType<typeof setTimeout> | undefined
    const exited = await Promise.race([
        exitPromise,
        new Promise<boolean>((resolve) => {
            timer = setTimeout(() => resolve(false), gracefulMs)
            timer.unref()
        }),
    ])
    if (timer !== undefined) clearTimeout(timer)

    if (!exited && !hasProcessExited(proc)) {
        try {
            proc.kill('SIGKILL')
        } catch {
            // Already exited
        }
        if (process.platform === 'win32' && proc.pid !== undefined) {
            try {
                await execFileAsync('taskkill', ['/PID', String(proc.pid), '/T', '/F'], {
                    windowsHide: true,
                    timeout: 5000,
                })
            } catch {
                // Already exited
            }
        }
        let killTimer: ReturnType<typeof setTimeout> | undefined
        await Promise.race([
            exitPromise,
            new Promise<void>((resolve) => {
                killTimer = setTimeout(resolve, 2000)
                killTimer.unref()
            }),
        ])
        if (killTimer !== undefined) clearTimeout(killTimer)
    }
}

// [INVARIANT] Safety net: if a Playwright worker exits abruptly, terminate any still-tracked child servers.
process.once('exit', () => {
    for (const server of managedServers.values()) {
        killProcessTreeSync(server.process)
        server.logStream?.end()
    }
    managedServers.clear()
})

/**
 * Start an MCP server as a child process with custom CLI args.
 * Waits for /health to become reachable before returning.
 *
 * @param port - Port to start the server on
 * @param args - Additional CLI args (e.g., ['--stateless', '--auth-token', 'secret'])
 * @param dbSuffix - Database file suffix to avoid collisions (default: port number)
 * @param options - Optional child-process `cwd` and `env` overrides
 */
export async function startServer(
    port: number,
    args: string[] = [],
    dbSuffix?: string,
    options?: { cwd?: string; env?: Record<string, string | undefined> }
): Promise<void> {
    if (managedServers.has(port)) {
        await stopServer(port)
    }

    const e2eOutputDir = join(process.cwd(), '.test-output', 'e2e')
    mkdirSync(e2eOutputDir, { recursive: true })
    const suffix = dbSuffix ? `${dbSuffix}-${port}` : String(port)
    const serverProcess = spawn(
        process.execPath,
        [
            join(process.cwd(), 'dist/cli.js'),
            '--allowed-io-roots',
            process.cwd(),
            '--transport',
            'http',
            '--port',
            String(port),
            '--db',
            options?.cwd
                ? join(options.cwd, `test-e2e-${suffix}.db`)
                : join(process.cwd(), '.test-output', 'e2e', `test-e2e-${suffix}.db`),
            ...args,
        ],
        {
            cwd: options?.cwd ?? process.cwd(),
            stdio: 'pipe',
            env: Object.fromEntries(
                Object.entries({
                    ...process.env,
                    DISABLE_ISSUE_LOGGING: 'true',
                    VECTOR_EAGER_INIT: 'false',
                    DISABLE_BUNDLED_SKILLS: 'true',
                    GITHUB_TOKEN: '',
                    GITHUB_PERSONAL_ACCESS_TOKEN: '',
                    ALLOWED_IO_ROOTS: process.cwd(),
                    MEMORY_JOURNAL_CONFIG: join(process.cwd(), 'tests', 'e2e', 'empty-config.json'),
                    MCP_RATE_LIMIT_MAX: args.some((a) => a === '--rate-limit-max')
                        ? undefined
                        : '10000',
                    ...options?.env,
                }).filter(([, v]) => v !== undefined)
            ) as Record<string, string>,
            windowsHide: true,
        }
    )

    const logStream = createWriteStream(
        join(process.cwd(), '.test-output', 'e2e', `server-${port}.log`)
    )
    logStream.on('error', (err) => {
        console.warn(`[e2e] logStream error for port ${String(port)}: ${err.message}`)
    })
    let startupFailure: string | undefined
    serverProcess.once('error', (err) => {
        startupFailure = `spawn error: ${err.message}`
    })
    serverProcess.once('exit', (code, signal) => {
        startupFailure = `exited prematurely (code=${String(code)}, signal=${String(signal)})`
    })
    serverProcess.stdout?.pipe(logStream)
    serverProcess.stderr?.pipe(logStream)

    managedServers.set(port, { process: serverProcess, port, logStream })

    const deadline = Date.now() + 90_000
    while (Date.now() < deadline) {
        if (startupFailure !== undefined || hasProcessExited(serverProcess)) {
            await stopServer(port)
            throw new Error(
                `Server on port ${String(port)} failed during startup: ${startupFailure ?? `exit code ${String(serverProcess.exitCode)} signal ${String(serverProcess.signalCode)}`}`
            )
        }
        try {
            const res = await fetch(`http://localhost:${port}/health`, {
                signal: AbortSignal.timeout(1000),
            })
            try {
                if (res.ok) return
            } finally {
                await res.body?.cancel().catch(() => undefined)
            }
        } catch {
            // Server not ready yet
        }
        await delay(50)
    }

    await stopServer(port)
    throw new Error(`Server on port ${port} did not start within timeout`)
}

/**
 * Stop a managed server by port number and wait for its process tree to exit.
 */
export async function stopServer(port: number): Promise<void> {
    const server = managedServers.get(port)
    if (!server) return
    managedServers.delete(port)
    try {
        await terminateChildProcess(server.process)
    } finally {
        server.logStream?.end()
    }
}
