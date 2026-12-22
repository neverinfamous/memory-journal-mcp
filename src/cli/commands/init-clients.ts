import * as path from 'node:path'
import { parseToolFilter } from '../../filtering/tool-filter.js'
import { ConfigurationError, ValidationError } from '../../types/errors.js'
import { isRecord } from '../../utils/type-guards.js'

const SAFE_TOOL_FILTER_CHARS_RE = /^[A-Za-z0-9_+, -]+$/
const WIN_CMD_METACHAR_RE = /[&|<>^%!"\r\n\0();]/

export const INIT_AGENT_CLIENTS = [
    'antigravity',
    'claude-code',
    'cursor',
    'codex',
    'vscode',
    'copilot',
    'gemini',
    'generic',
] as const

export type InitAgentClient = (typeof INIT_AGENT_CLIENTS)[number]
export type InitScope = 'project' | 'user'
export type InitRunner = 'npx' | 'global'
export type InitConfigFormat = 'json' | 'toml'

export const CANONICAL_MCP_SERVER_KEY = 'memory-journal-mcp'
export const LEGACY_MCP_SERVER_KEY = 'memory-journal'

const FORBIDDEN_JSON_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

export interface InitClientDescriptor {
    readonly id: InitAgentClient
    readonly label: string
    readonly defaultScope: InitScope
    readonly format: InitConfigFormat
    readonly rootKey: 'mcpServers' | 'servers' | 'mcp_servers'
}

export const INIT_CLIENT_CATALOG: Readonly<Record<InitAgentClient, InitClientDescriptor>> =
    Object.freeze({
        antigravity: {
            id: 'antigravity',
            label: 'Google Antigravity (~/.gemini/config/mcp_config.json)',
            defaultScope: 'user',
            format: 'json',
            rootKey: 'mcpServers',
        },
        'claude-code': {
            id: 'claude-code',
            label: 'Claude Code (.mcp.json / ~/.claude.json)',
            defaultScope: 'project',
            format: 'json',
            rootKey: 'mcpServers',
        },
        cursor: {
            id: 'cursor',
            label: 'Cursor (.cursor/mcp.json / ~/.cursor/mcp.json)',
            defaultScope: 'project',
            format: 'json',
            rootKey: 'mcpServers',
        },
        codex: {
            id: 'codex',
            label: 'OpenAI Codex CLI (.codex/config.toml / ~/.codex/config.toml)',
            defaultScope: 'project',
            format: 'toml',
            rootKey: 'mcp_servers',
        },
        vscode: {
            id: 'vscode',
            label: 'VS Code (.vscode/mcp.json)',
            defaultScope: 'project',
            format: 'json',
            rootKey: 'servers',
        },
        copilot: {
            id: 'copilot',
            label: 'GitHub Copilot CLI (.mcp.json / ~/.copilot/mcp-config.json)',
            defaultScope: 'project',
            format: 'json',
            rootKey: 'mcpServers',
        },
        gemini: {
            id: 'gemini',
            label: 'Gemini CLI (.gemini/settings.json / ~/.gemini/settings.json)',
            defaultScope: 'project',
            format: 'json',
            rootKey: 'mcpServers',
        },
        generic: {
            id: 'generic',
            label: 'Generic MCP JSON (.mcp.json / --config-path)',
            defaultScope: 'project',
            format: 'json',
            rootKey: 'mcpServers',
        },
    })

export function isInitAgentClient(value: string): value is InitAgentClient {
    return Object.hasOwn(INIT_CLIENT_CATALOG, value)
}

export interface ResolvedClientTarget {
    readonly agent: InitAgentClient
    readonly scope: InitScope
    readonly targetPath: string
    readonly format: InitConfigFormat
    readonly rootKey: 'mcpServers' | 'servers' | 'mcp_servers'
    readonly customConfigPath: boolean
}

function resolveDefaultClientPath(
    agent: InitAgentClient,
    scope: InitScope,
    cwd: string,
    homeDir: string
): string {
    switch (agent) {
        case 'antigravity':
            if (scope === 'project') {
                throw new ConfigurationError(
                    'Google Antigravity uses user-level MCP configuration (~/.gemini/config/mcp_config.json). Omit --scope, pass --scope user, or supply an explicit --config-path.'
                )
            }
            return path.join(homeDir, '.gemini', 'config', 'mcp_config.json')
        case 'claude-code':
            return scope === 'user'
                ? path.join(homeDir, '.claude.json')
                : path.join(cwd, '.mcp.json')
        case 'cursor':
            return scope === 'user'
                ? path.join(homeDir, '.cursor', 'mcp.json')
                : path.join(cwd, '.cursor', 'mcp.json')
        case 'codex':
            return scope === 'user'
                ? path.join(homeDir, '.codex', 'config.toml')
                : path.join(cwd, '.codex', 'config.toml')
        case 'vscode':
            if (scope === 'user') {
                throw new ConfigurationError(
                    'VS Code user-level mcp.json varies by OS profile directory. Use --scope project (.vscode/mcp.json) or pass an explicit --config-path.'
                )
            }
            return path.join(cwd, '.vscode', 'mcp.json')
        case 'copilot':
            return scope === 'user'
                ? path.join(homeDir, '.copilot', 'mcp-config.json')
                : path.join(cwd, '.mcp.json')
        case 'gemini':
            return scope === 'user'
                ? path.join(homeDir, '.gemini', 'settings.json')
                : path.join(cwd, '.gemini', 'settings.json')
        case 'generic':
            return scope === 'user'
                ? path.join(homeDir, '.mcp.json')
                : path.join(cwd, '.mcp.json')
    }
}

export function resolveClientConfigTarget(params: {
    agent: InitAgentClient
    scope?: InitScope | undefined
    configPath?: string | undefined
    cwd: string
    homeDir: string
}): ResolvedClientTarget {
    const descriptor = INIT_CLIENT_CATALOG[params.agent]
    const scope = params.scope ?? descriptor.defaultScope

    if (params.configPath !== undefined) {
        const format: InitConfigFormat =
            params.agent === 'codex' || /\.toml$/i.test(params.configPath) ? 'toml' : 'json'
        const rootKey = format === 'toml' ? 'mcp_servers' : descriptor.rootKey
        return {
            agent: params.agent,
            scope,
            targetPath: path.resolve(params.cwd, params.configPath),
            format,
            rootKey,
            customConfigPath: true,
        }
    }

    return {
        agent: params.agent,
        scope,
        targetPath: resolveDefaultClientPath(params.agent, scope, params.cwd, params.homeDir),
        format: descriptor.format,
        rootKey: descriptor.rootKey,
        customConfigPath: false,
    }
}

export interface BuiltMcpServerEntry {
    readonly type?: 'stdio' | undefined
    readonly command: string
    readonly args?: readonly string[] | undefined
    readonly tools?: readonly string[] | undefined
    readonly env?: Readonly<Record<string, string>> | undefined
}

export function buildMcpServerEntry(params: {
    agent: InitAgentClient
    runner: InitRunner
    platform?: NodeJS.Platform | undefined
    toolFilter?: string | undefined
    dbPath?: string | undefined
}): BuiltMcpServerEntry {
    const platform = params.platform ?? process.platform
    const extraArgs: string[] = []
    if (params.toolFilter !== undefined && params.toolFilter !== '') {
        if (!SAFE_TOOL_FILTER_CHARS_RE.test(params.toolFilter)) {
            throw new ValidationError(
                'Invalid --tool-filter: only letters, digits, underscores, commas, spaces, +, and - are permitted.'
            )
        }
        parseToolFilter(params.toolFilter)
        extraArgs.push('--tool-filter', params.toolFilter)
    }
    if (params.dbPath !== undefined && params.dbPath !== '') {
        if (params.runner !== 'global' && platform === 'win32' && WIN_CMD_METACHAR_RE.test(params.dbPath)) {
            throw new ValidationError(
                'Refusing to emit Windows cmd /c npx entry with cmd.exe metacharacters (& | < > ^ % ! " ( ) ;) in --db-path. Move the database to a metacharacter-free path or pass --runner global.'
            )
        }
        extraArgs.push('--db', params.dbPath)
    }

    let command: string
    let args: string[] | undefined
    if (params.runner === 'global') {
        command = 'memory-journal-mcp'
        args = extraArgs.length > 0 ? extraArgs : undefined
    } else if (platform === 'win32') {
        // [BOUNDARY] Windows MCP clients call shellless `spawn()`, where bare `npx` fails with ENOENT (`npx.cmd`); wrap `npx` via `cmd /c`.
        command = 'cmd'
        args = ['/c', 'npx', '-y', 'memory-journal-mcp', ...extraArgs]
    } else {
        command = 'npx'
        args = ['-y', 'memory-journal-mcp', ...extraArgs]
    }

    // [BOUNDARY] `vscode` and `copilot` require `type: 'stdio'` and `copilot` requires `tools: ['*']` on all platforms.
    const needsStdioType = params.agent === 'vscode' || params.agent === 'copilot'
    const needsCopilotTools = params.agent === 'copilot'

    return {
        ...(needsStdioType ? { type: 'stdio' as const } : {}),
        command,
        ...(args !== undefined ? { args } : {}),
        ...(needsCopilotTools ? { tools: ['*'] } : {}),
    }
}

function assertNoForbiddenOwnJsonKeys(record: Record<string, unknown>, contextLabel: string): void {
    for (const key of Object.keys(record)) {
        if (FORBIDDEN_JSON_KEYS.has(key)) {
            throw new ValidationError(
                `Refusing to merge ${contextLabel} containing forbidden key '${key}'.`
            )
        }
    }
}

export interface JsonConfigMergeResult {
    readonly status: 'created' | 'updated' | 'already_configured'
    readonly content: string
    readonly snippet: Record<string, unknown>
    readonly hasLegacySibling: boolean
}

function parseExistingJsonMcpRoot(
    existingContent: string,
    rootKey: 'mcpServers' | 'servers'
): { parsed: Record<string, unknown>; existingServers: Record<string, unknown> } {
    if (existingContent.trim() === '') {
        throw new ConfigurationError(
            'Refusing to overwrite empty non-JSON configuration file. Add "{}" or remove the empty file first.'
        )
    }

    let parsed: unknown
    try {
        parsed = JSON.parse(existingContent)
    } catch (err) {
        throw new ConfigurationError(
            `Refusing to overwrite invalid JSON configuration file: ${err instanceof Error ? err.message : String(err)}`,
            { cause: err }
        )
    }

    if (!isRecord(parsed)) {
        throw new ConfigurationError(
            'Refusing to merge MCP configuration: existing JSON root must be an object.'
        )
    }
    assertNoForbiddenOwnJsonKeys(parsed, 'MCP JSON root')

    const rawContainer = parsed[rootKey]
    if (rawContainer !== undefined && !isRecord(rawContainer)) {
        throw new ConfigurationError(
            `Refusing to merge MCP configuration: '${rootKey}' must be a JSON object.`
        )
    }
    const existingServers: Record<string, unknown> = rawContainer ?? {}
    assertNoForbiddenOwnJsonKeys(existingServers, `'${rootKey}' object`)

    return { parsed, existingServers }
}

export function mergeJsonMcpConfig(
    existingContent: string | undefined,
    options: {
        rootKey: 'mcpServers' | 'servers'
        serverKey?: string | undefined
        legacyServerKey?: string | undefined
        entry: BuiltMcpServerEntry
        force?: boolean | undefined
    }
): JsonConfigMergeResult {
    const serverKey = options.serverKey ?? CANONICAL_MCP_SERVER_KEY
    const legacyKey = options.legacyServerKey ?? LEGACY_MCP_SERVER_KEY
    const eol = existingContent?.includes('\r\n') === true ? '\r\n' : '\n'
    const snippet: Record<string, unknown> = {
        [options.rootKey]: {
            [serverKey]: { ...options.entry },
        },
    }

    if (existingContent === undefined) {
        return {
            status: 'created',
            content: `${JSON.stringify(snippet, null, 2).replace(/\n/g, eol)}${eol}`,
            snippet,
            hasLegacySibling: false,
        }
    }

    const { parsed, existingServers } = parseExistingJsonMcpRoot(existingContent, options.rootKey)

    const hasLegacySibling = Object.hasOwn(existingServers, legacyKey)
    const alreadyExists = Object.hasOwn(existingServers, serverKey)
    if (alreadyExists && options.force !== true) {
        return {
            status: 'already_configured',
            content: existingContent,
            snippet,
            hasLegacySibling,
        }
    }

    const mergedRoot: Record<string, unknown> = {
        ...parsed,
        [options.rootKey]: {
            ...existingServers,
            [serverKey]: { ...options.entry },
        },
    }

    return {
        status: 'updated',
        content: `${JSON.stringify(mergedRoot, null, 2).replace(/\n/g, eol)}${eol}`,
        snippet,
        hasLegacySibling,
    }
}
