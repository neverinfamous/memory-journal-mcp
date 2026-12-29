import { randomBytes } from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import type { Command } from 'commander'
import type { z } from 'zod'
import { scrubAuditArgs } from '../../audit/audit-arg-scrubber.js'
import { ValidationError } from '../../types/errors.js'
import {
    assertSafeConfigWriteTargetSync,
    readSafeRegularConfigTextSync,
    type ConfigFileStatSummary,
} from '../../utils/config-file-safety.js'
import type { initOptionsSchema } from '../schemas.js'
import {
    colorizeStderrError,
    formatCliError,
    stripAnsiAndControlChars,
    writeCliResult,
} from './cli-output.js'
import {
    assertNonBlankCleanOption,
    assertSafeInitTargetPathSync,
    assertSafeUserProvidedPathFlag,
    buildMcpServerEntry,
    CANONICAL_MCP_SERVER_KEY,
    INIT_AGENT_CLIENTS,
    INIT_CLIENT_CATALOG,
    isInitAgentClient,
    LEGACY_MCP_SERVER_KEY,
    mergeJsonMcpConfig,
    resolveClientConfigTarget,
    type InitAgentClient,
    type InitRunner,
    type InitScope,
} from './init-clients.js'
export { assertSafeInitTargetPathSync }
import { mergeCodexTomlConfig } from './init-toml.js'
import {
    applyProjectRegistration,
    handleLightweightDumpConfig,
    planProjectRegistration,
    resolveProjectConfigPath,
    type PlannedProjectRegistration,
} from './project-config-helper.js'

export type InitCommandOptions = z.infer<typeof initOptionsSchema>

export interface ExecuteInitContext {
    readonly cwd?: string | undefined
    readonly homeDir?: string | undefined
    readonly platform?: NodeJS.Platform | undefined
    readonly env?: NodeJS.ProcessEnv | undefined
}

function removeTempFileBestEffort(tmpPath: string): void {
    try {
        fs.rmSync(tmpPath, { force: true })
    } catch {
        // [INTENT] Best-effort temp cleanup; preserve original write/rename error.
    }
}

// [SIDE-EFFECT] Re-validates target safety before creating the O_EXCL temp file and before renameSync; preserves POSIX mode and cleans up temp on error.
function writeAtomicRegularFileSync(
    targetPath: string,
    content: string,
    mode: number,
    assertTargetSafe?: () => void
): void {
    assertSafeConfigWriteTargetSync(targetPath)
    assertTargetSafe?.()
    const tmpPath = `${targetPath}.${String(process.pid)}.${randomBytes(8).toString('hex')}.tmp`
    let wroteTemp = false
    try {
        const fd = fs.openSync(
            tmpPath,
            fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL,
            mode
        )
        wroteTemp = true
        try {
            fs.writeFileSync(fd, content, 'utf-8')
            if (process.platform !== 'win32') {
                fs.fchmodSync(fd, mode)
            }
        } finally {
            fs.closeSync(fd)
        }
        assertSafeConfigWriteTargetSync(targetPath)
        assertTargetSafe?.()
        fs.renameSync(tmpPath, targetPath)
    } catch (err) {
        if (wroteTemp) {
            removeTempFileBestEffort(tmpPath)
        }
        throw err
    }
}

export interface InitExecutionResult {
    readonly success: true
    readonly agent: InitAgentClient
    readonly scope: InitScope
    readonly runner: InitRunner
    readonly serverKey: string
    readonly configPath: string
    readonly format: 'json' | 'toml'
    readonly status: 'created' | 'updated' | 'already_configured'
    readonly dryRun: boolean
    readonly backupPath?: string | undefined
    readonly snippet: Record<string, unknown> | string
    readonly warnings?: readonly string[] | undefined
    readonly projectRegistration?: {
        readonly status: 'registered' | 'already_registered'
        readonly name: string
        readonly path: string
        readonly projectNumber?: number | undefined
        readonly configPath: string
    } | undefined
}

function persistMergedInitConfig(params: {
    targetPath: string
    scope: InitScope
    customConfigPath: boolean
    cwd: string
    homeDir: string
    platform: NodeJS.Platform
    existing: { content: string; stat: ConfigFileStatSummary } | undefined
    status: 'created' | 'updated' | 'already_configured'
    mergedContent: string
    projectPlan: PlannedProjectRegistration | undefined
}): string | undefined {
    let backupPath: string | undefined
    if (params.status === 'created' || params.status === 'updated') {
        const parentDir = path.dirname(params.targetPath)
        fs.mkdirSync(parentDir, { recursive: true, mode: 0o700 })
        const assertTargetSafe = (): void => {
            assertSafeInitTargetPathSync({
                targetPath: params.targetPath,
                scope: params.scope,
                customConfigPath: params.customConfigPath,
                cwd: params.cwd,
                homeDir: params.homeDir,
            })
        }
        assertTargetSafe()

        if (params.existing !== undefined) {
            // [INVARIANT] Fail closed if `.bak` creation fails: never overwrite an existing user config without a verified backup.
            const candidateBak = `${params.targetPath}.bak`
            writeAtomicRegularFileSync(candidateBak, params.existing.content, 0o600, assertTargetSafe)
            backupPath = candidateBak
        }

        const targetMode =
            params.existing !== undefined ? params.existing.stat.mode & 0o777 || 0o600 : 0o600
        writeAtomicRegularFileSync(params.targetPath, params.mergedContent, targetMode, assertTargetSafe)
    }

    if (params.projectPlan !== undefined) {
        const defaultRegPath = path.resolve(params.homeDir, '.gemini', 'config', 'memory-journal.config.json')
        const resolvedReg = path.resolve(params.projectPlan.configPath)
        const isDefaultReg = params.platform === 'win32'
            ? resolvedReg.toLowerCase() === defaultRegPath.toLowerCase()
            : resolvedReg === defaultRegPath
        assertSafeInitTargetPathSync({
            targetPath: resolvedReg, scope: 'user', customConfigPath: !isDefaultReg, cwd: params.cwd, homeDir: params.homeDir,
        })
        applyProjectRegistration(params.projectPlan)
    }
    return backupPath
}

function validateInitFlagsAndPlanProject(
    options: InitCommandOptions,
    cwd: string,
    homeDir: string,
    env: NodeJS.ProcessEnv
): {
    runner: InitRunner
    toolFilter: string | undefined
    dbPath: string | undefined
    configPathOpt: string | undefined
    projectPlan: PlannedProjectRegistration | undefined
} {
    const runner: InitRunner = options.runner ?? 'npx'
    const toolFilter = assertNonBlankCleanOption('--tool-filter', options.toolFilter)
    const dbPath = assertNonBlankCleanOption('--db-path', options.dbPath)
    const configPathOpt = assertNonBlankCleanOption('--config-path', options.configPath)
    const projectNameOpt = assertNonBlankCleanOption('--project-name', options.projectName)
    const coreConfigOpt = assertNonBlankCleanOption('--config', options.config)

    if (dbPath !== undefined && options.dbPath !== undefined) {
        assertSafeUserProvidedPathFlag('--db-path', options.dbPath)
    }
    if (configPathOpt !== undefined && options.configPath !== undefined) {
        assertSafeUserProvidedPathFlag('--config-path', options.configPath)
    }
    if (coreConfigOpt !== undefined && options.config !== undefined) {
        assertSafeUserProvidedPathFlag('--config', options.config)
    }
    if (coreConfigOpt !== undefined && options.registerProject !== true) {
        throw new ValidationError(
            'Pass --register-project (or --dump-config) when supplying --config, or use --config-path to override the MCP client config file.'
        )
    }
    if (
        (projectNameOpt !== undefined || options.projectNumber !== undefined) &&
        options.registerProject !== true
    ) {
        throw new ValidationError(
            'Pass --register-project when supplying --project-name or --project-number.'
        )
    }

    // [INVARIANT] Pre-validate optional project registration (including ancestor symlink checks) before opening or mutating any client config file.
    let projectPlan: PlannedProjectRegistration | undefined
    if (options.registerProject === true) {
        const candidateRegPath = resolveProjectConfigPath(
            coreConfigOpt !== undefined ? { config: coreConfigOpt } : undefined,
            env,
            cwd,
            homeDir
        )
        const hasCustomRegPath =
            coreConfigOpt !== undefined || Boolean(env['MEMORY_JOURNAL_CONFIG']?.trim())
        assertSafeInitTargetPathSync({
            targetPath: candidateRegPath,
            scope: 'user',
            customConfigPath: hasCustomRegPath,
            cwd,
            homeDir,
        })
        projectPlan = planProjectRegistration({
            projectName: projectNameOpt,
            projectPath: cwd,
            projectNumber: options.projectNumber,
            configOption: coreConfigOpt,
            homeDir,
            env,
        })
    }
    return { runner, toolFilter, dbPath, configPathOpt, projectPlan }
}

function buildInitExecutionResult(params: {
    readonly target: ReturnType<typeof resolveClientConfigTarget>
    readonly runner: InitRunner
    readonly status: InitExecutionResult['status']
    readonly snippet: Record<string, unknown> | string
    readonly hasLegacySibling: boolean
    readonly dryRun: boolean
    readonly backupPath: string | undefined
    readonly projectPlan: PlannedProjectRegistration | undefined
}): InitExecutionResult {
    const warnings = params.hasLegacySibling
        ? [
              `Detected legacy '${LEGACY_MCP_SERVER_KEY}' entry in ${params.target.targetPath}; preserved alongside canonical '${CANONICAL_MCP_SERVER_KEY}'. Remove the legacy duplicate manually if both point to the same server.`,
          ]
        : []
    const scrubbedSnippet =
        typeof params.snippet === 'string'
            ? formatCliError(params.snippet)
            : (scrubAuditArgs(params.snippet) ?? params.snippet)

    return {
        success: true,
        agent: params.target.agent,
        scope: params.target.scope,
        runner: params.runner,
        serverKey: CANONICAL_MCP_SERVER_KEY,
        configPath: params.target.targetPath,
        format: params.target.format,
        status: params.status,
        dryRun: params.dryRun,
        ...(params.backupPath !== undefined ? { backupPath: params.backupPath } : {}),
        snippet: scrubbedSnippet,
        ...(warnings.length > 0 ? { warnings } : {}),
        ...(params.projectPlan !== undefined
            ? {
                  projectRegistration: {
                      status: params.projectPlan.status,
                      name: params.projectPlan.name,
                      path: params.projectPlan.path,
                      ...(params.projectPlan.projectNumber !== undefined
                          ? { projectNumber: params.projectPlan.projectNumber }
                          : {}),
                      configPath: params.projectPlan.configPath,
                  },
              }
            : {}),
    }
}

/**
 * Commander-free, testable execution engine for `memory-journal-mcp init` after `--agent` resolution.
 */
export function executeInitOnboarding(
    agent: InitAgentClient,
    options: InitCommandOptions,
    ctx?: ExecuteInitContext
): InitExecutionResult {
    const cwd = path.resolve(ctx?.cwd ?? process.cwd())
    const homeDir = path.resolve(ctx?.homeDir ?? os.homedir())
    const platform = ctx?.platform ?? process.platform
    const env = ctx?.env ?? process.env
    const { runner, toolFilter, dbPath, configPathOpt, projectPlan } =
        validateInitFlagsAndPlanProject(options, cwd, homeDir, env)

    const target = resolveClientConfigTarget({
        agent,
        scope: options.scope,
        configPath: configPathOpt,
        cwd,
        homeDir,
    })
    assertSafeInitTargetPathSync({
        targetPath: target.targetPath,
        scope: target.scope,
        customConfigPath: target.customConfigPath,
        cwd,
        homeDir,
    })

    const existing = readSafeRegularConfigTextSync(target.targetPath)
    const entry = buildMcpServerEntry({ agent: target.agent, runner, platform, toolFilter, dbPath })
    const mergeOutcome =
        target.format === 'toml'
            ? mergeCodexTomlConfig(existing?.content, {
                  serverKey: CANONICAL_MCP_SERVER_KEY,
                  legacyServerKey: LEGACY_MCP_SERVER_KEY,
                  entry,
                  force: options.force === true,
              })
            : mergeJsonMcpConfig(existing?.content, {
                  rootKey: target.rootKey === 'servers' ? 'servers' : 'mcpServers',
                  serverKey: CANONICAL_MCP_SERVER_KEY,
                  legacyServerKey: LEGACY_MCP_SERVER_KEY,
                  entry,
                  force: options.force === true,
              })

    const dryRun = options.dryRun === true
    const backupPath = dryRun
        ? undefined
        : persistMergedInitConfig({
              targetPath: target.targetPath,
              scope: target.scope,
              customConfigPath: target.customConfigPath,
              cwd,
              homeDir,
              platform,
              existing,
              status: mergeOutcome.status,
              mergedContent: mergeOutcome.content,
              projectPlan,
          })

    return buildInitExecutionResult({
        target,
        runner,
        status: mergeOutcome.status,
        snippet: mergeOutcome.snippet,
        hasLegacySibling: mergeOutcome.hasLegacySibling,
        dryRun,
        backupPath,
        projectPlan,
    })
}

async function resolveAgentSelection(
    options: InitCommandOptions,
    command: Command
): Promise<InitAgentClient> {
    if (options.agent !== undefined) {
        const normalized = options.agent.trim().toLowerCase()
        if (!isInitAgentClient(normalized)) {
            throw new ValidationError(
                `Invalid --agent '${options.agent}'. Expected one of: ${INIT_AGENT_CLIENTS.join(', ')}.`
            )
        }
        return normalized
    }

    const explicitJson =
        options.json === true || command.optsWithGlobals<Record<string, unknown>>()['json'] === true
    const canPrompt =
        process.stdin.isTTY &&
        process.stdout.isTTY &&
        process.stderr.isTTY &&
        !explicitJson &&
        !process.env['CI'] &&
        !process.env['NonInteractive'] &&
        process.env['TERM']?.trim().toLowerCase() !== 'dumb'
    if (!canPrompt) {
        throw new ValidationError(
            `Missing required --agent <client> flag in non-interactive or --json mode. Valid targets: ${INIT_AGENT_CLIENTS.join(', ')}.`
        )
    }

    const clack = await import('@clack/prompts')
    const choice = await clack.select({
        message: 'Select the AI coding agent / MCP client to configure:',
        options: INIT_AGENT_CLIENTS.map((id) => ({
            value: id,
            label: INIT_CLIENT_CATALOG[id].label,
        })),
        output: process.stderr,
    })
    if (clack.isCancel(choice) || typeof choice !== 'string' || !isInitAgentClient(choice)) {
        process.stderr.write('Onboarding cancelled.\n')
        process.exit(1)
    }
    return choice
}

export async function initAction(options: InitCommandOptions, command: Command): Promise<void> {
    try {
        if (handleLightweightDumpConfig(options, command)) return
        const agent = await resolveAgentSelection(options, command)
        const result = executeInitOnboarding(agent, options)

        if (result.warnings !== undefined) {
            for (const warn of result.warnings) {
                process.stderr.write(
                    `Warning: ${stripAnsiAndControlChars(formatCliError(warn), { preserveNewlines: false })}\n`
                )
            }
        }

        const safePath = stripAnsiAndControlChars(result.configPath, { preserveNewlines: false })
        const modePrefix = result.dryRun ? '[dry-run] ' : ''
        const plainSummary = `${modePrefix}${result.agent} (${result.scope}): ${result.status} '${result.serverKey}' in ${safePath}`
        writeCliResult(result, options.json, plainSummary)
    } catch (err: unknown) {
        process.stderr.write(`${colorizeStderrError('Init failed:')} ${formatCliError(err)}\n`)
        process.exit(1)
    }
}
