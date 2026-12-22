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
} from '../../utils/config-file-safety.js'
import {
    hasTrailingDotOrSpaceSegment,
    hasUncOrWinDevicePrefix,
    hasUnsafeAdsColon,
    hasWinReservedDeviceSegment,
    isWithinAllowedRoots,
    PathTraversalError,
    WIN_DRIVE_RELATIVE_RE,
} from '../../utils/path-safety.js'
import type { initOptionsSchema } from '../schemas.js'
import {
    colorizeStderrError,
    formatCliError,
    stripAnsiAndControlChars,
    writeCliResult,
} from './cli-output.js'
import {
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
import { mergeCodexTomlConfig } from './init-toml.js'
import {
    applyProjectRegistration,
    handleLightweightDumpConfig,
    planProjectRegistration,
    resolveProjectConfigPath,
    type PlannedProjectRegistration,
} from './project-config-helper.js'

const CONTROL_CHAR_RE = /[\p{Cc}\u2028\u2029]/u
const DARWIN_OS_SYMLINK_DIRS = new Set(['/var', '/tmp', '/etc'])

export type InitCommandOptions = z.infer<typeof initOptionsSchema>

export interface ExecuteInitContext {
    readonly cwd?: string | undefined
    readonly homeDir?: string | undefined
    readonly platform?: NodeJS.Platform | undefined
    readonly env?: NodeJS.ProcessEnv | undefined
}

function assertNonBlankCleanOption(flagLabel: string, rawValue: string | undefined): string | undefined {
    if (rawValue === undefined) return undefined
    if (rawValue.trim() === '' || CONTROL_CHAR_RE.test(rawValue)) {
        throw new ValidationError(
            `Invalid ${flagLabel}: value cannot be empty, whitespace-only, or contain control characters.`
        )
    }
    return rawValue.trim()
}

function assertSafeUserProvidedPathFlag(flagLabel: string, rawPath: string): void {
    if (
        rawPath.includes('\0') ||
        WIN_DRIVE_RELATIVE_RE.test(rawPath) ||
        hasUncOrWinDevicePrefix(rawPath, []) ||
        hasUnsafeAdsColon(rawPath) ||
        hasWinReservedDeviceSegment(rawPath) ||
        hasTrailingDotOrSpaceSegment(rawPath)
    ) {
        throw new PathTraversalError(`Unsafe ${flagLabel} path '${rawPath}'.`)
    }
}

/**
 * [BOUNDARY] Verify existing ancestor directories via `lstatSync` (rejecting symlinks and non-directories;
 * default paths walk below canonicalized `realRoot`, custom `--config-path` walks from root downward, and
 * `darwin` exempts OS root aliases `/var`, `/tmp`, `/etc`), verify `realpathSync.native` containment within
 * `cwd`/`homeDir` for default paths, and verify the target leaf is not a symlink or non-regular file.
 */
export function assertSafeInitTargetPathSync(params: {
    targetPath: string
    scope: InitScope
    customConfigPath: boolean
    cwd: string
    homeDir: string
}): void {
    assertSafeUserProvidedPathFlag('target config', params.targetPath)
    const resolvedTarget = path.resolve(params.targetPath)
    const resolvedRoot = !params.customConfigPath
        ? path.resolve(params.scope === 'user' ? params.homeDir : params.cwd)
        : undefined
    const realRoot =
        resolvedRoot !== undefined ? fs.realpathSync.native(resolvedRoot) : undefined
    const walkBase =
        resolvedRoot !== undefined && realRoot !== undefined
            ? path.resolve(realRoot, path.relative(resolvedRoot, resolvedTarget))
            : resolvedTarget
    const startDir = realRoot ?? path.parse(walkBase).root
    const relRemainder =
        realRoot !== undefined ? path.relative(realRoot, walkBase) : walkBase.slice(startDir.length)
    if (realRoot !== undefined && (relRemainder.startsWith('..') || path.isAbsolute(relRemainder))) {
        throw new PathTraversalError(
            `Target configuration path escapes expected ${params.scope} root: ${resolvedTarget}`
        )
    }

    // Walk ancestor segments below startDir (canonicalized root for default paths tolerates OS symlinks like /var -> /private/var).
    const parts = relRemainder.split(/[\\/]/).filter((s) => s.length > 0)
    let cur = startDir
    let deepestExistingDir = startDir
    for (let i = 0; i < parts.length - 1; i++) {
        cur = path.join(cur, parts[i] ?? '')
        const st = fs.lstatSync(cur, { throwIfNoEntry: false })
        if (st === undefined) continue
        const isDarwinRootAlias =
            process.platform === 'darwin' && DARWIN_OS_SYMLINK_DIRS.has(cur)
        if (!isDarwinRootAlias && (st.isSymbolicLink() || !st.isDirectory())) {
            throw new PathTraversalError(
                `Refusing to write MCP configuration under symlink or non-directory ancestor: ${cur}`
            )
        }
        deepestExistingDir = cur
    }

    assertSafeConfigWriteTargetSync(resolvedTarget)

    if (realRoot !== undefined) {
        const realDeepest = fs.realpathSync.native(deepestExistingDir)
        if (!isWithinAllowedRoots(realDeepest, [realRoot])) {
            throw new PathTraversalError(
                `Target configuration path escapes expected ${params.scope} root: ${resolvedTarget}`
            )
        }
    }
}

function writeAtomicRegularFileSync(targetPath: string, content: string, mode: number): void {
    assertSafeConfigWriteTargetSync(targetPath)
    const tmpPath = `${targetPath}.${String(process.pid)}.${randomBytes(8).toString('hex')}.tmp`
    let wroteTemp = false
    try {
        fs.writeFileSync(tmpPath, content, { encoding: 'utf-8', flag: 'wx', mode })
        wroteTemp = true
        if (process.platform !== 'win32') {
            fs.chmodSync(tmpPath, mode)
        }
        assertSafeConfigWriteTargetSync(targetPath)
        fs.renameSync(tmpPath, targetPath)
    } catch (err) {
        if (wroteTemp) {
            try {
                fs.rmSync(tmpPath, { force: true })
            } catch {
                // [SIDE-EFFECT] Best-effort temp cleanup before rethrowing original error.
            }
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
    existing: { content: string; stat: fs.Stats } | undefined
    status: 'created' | 'updated' | 'already_configured'
    mergedContent: string
    projectPlan: PlannedProjectRegistration | undefined
}): string | undefined {
    let backupPath: string | undefined
    if (params.status === 'created' || params.status === 'updated') {
        const parentDir = path.dirname(params.targetPath)
        fs.mkdirSync(parentDir, { recursive: true, mode: 0o700 })
        assertSafeInitTargetPathSync({
            targetPath: params.targetPath,
            scope: params.scope,
            customConfigPath: params.customConfigPath,
            cwd: params.cwd,
            homeDir: params.homeDir,
        })

        if (params.existing !== undefined) {
            // [INVARIANT] Fail closed if `.bak` creation fails: never overwrite an existing user config without a verified backup.
            const candidateBak = `${params.targetPath}.bak`
            writeAtomicRegularFileSync(candidateBak, params.existing.content, 0o600)
            backupPath = candidateBak
        }

        const targetMode =
            params.existing !== undefined ? params.existing.stat.mode & 0o777 || 0o600 : 0o600
        writeAtomicRegularFileSync(params.targetPath, params.mergedContent, targetMode)
    }

    if (params.projectPlan !== undefined) {
        const defaultRegPath = path.resolve(params.homeDir, '.gemini', 'config', 'memory-journal.config.json')
        const resolvedReg = path.resolve(params.projectPlan.configPath)
        const isDefaultReg = process.platform === 'win32'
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

    if (dbPath !== undefined) assertSafeUserProvidedPathFlag('--db-path', dbPath)
    if (configPathOpt !== undefined) assertSafeUserProvidedPathFlag('--config-path', configPathOpt)
    if (coreConfigOpt !== undefined) assertSafeUserProvidedPathFlag('--config', coreConfigOpt)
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
        !explicitJson &&
        !process.env['CI'] &&
        !process.env['NonInteractive']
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
        handleLightweightDumpConfig(options, command)
        const agent = await resolveAgentSelection(options, command)
        const result = executeInitOnboarding(agent, options)

        if (result.warnings !== undefined) {
            for (const warn of result.warnings) {
                process.stderr.write(
                    `Warning: ${stripAnsiAndControlChars(warn, { preserveNewlines: false })}\n`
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
