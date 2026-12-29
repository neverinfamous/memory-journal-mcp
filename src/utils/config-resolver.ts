import * as path from 'node:path'
import * as os from 'node:os'
import { parse as parseYaml } from 'yaml'
import { logger } from './logger.js'
import { ConfigurationError } from '../types/errors.js'
import { isSafeCliPath, readSafeRegularConfigTextSync } from './config-file-safety.js'
import { isAllowedDotenvKey } from './dotenv-allowlist.js'
import { isRecord } from './type-guards.js'

/** Minimal Commander-compatible interface needed by ConfigResolver and CLI helpers. */
export interface CliCommandLike {
    name(): string
    getOptionValueSource(key: string): string | undefined
}

export class ConfigResolver {
    private configFileOptions: Record<string, unknown> = {}
    public loadedConfigPath?: string
    public readonly isExplicitConfig: boolean
    public readonly env: NodeJS.ProcessEnv

    constructor(
        private command: CliCommandLike,
        private cliOptions: Record<string, unknown>,
        configPathOverride?: string,
        options?: { skipConfigFile?: boolean; skipEnvFiles?: boolean; env?: NodeJS.ProcessEnv }
    ) {
        this.env = options?.env ?? process.env
        if (options?.skipEnvFiles !== true) {
            this.loadEnvFiles()
        }
        const envOverride = this.env['MEMORY_JOURNAL_CONFIG']
        this.isExplicitConfig =
            options?.skipConfigFile !== true &&
            ((configPathOverride !== undefined && configPathOverride.trim() !== '') ||
                (envOverride !== undefined && envOverride.trim() !== ''))
        if (options?.skipConfigFile !== true) {
            this.loadConfigFile(configPathOverride)
        }
    }

    public cloneWithoutConfigFile(): ConfigResolver {
        return new ConfigResolver(this.command, this.cliOptions, undefined, {
            skipConfigFile: true,
            skipEnvFiles: true,
            env: this.env,
        })
    }

    // [SIDE-EFFECT] Mutates `this.env` in-place from allowlisted .env/secrets.env; cloneWithoutConfigFile passes skipEnvFiles: true.
    private loadEnvFiles(): void {
        const envPaths = [
            path.resolve(process.cwd(), '.env'),
            path.resolve(process.cwd(), 'secrets.env'),
            path.resolve(os.homedir(), '.gemini', 'config', 'secrets.env'),
            path.resolve(os.homedir(), '.gemini', 'config', '.env'),
        ]

        for (const filePath of envPaths) {
            let loaded: ReturnType<typeof readSafeRegularConfigTextSync>
            try {
                loaded = readSafeRegularConfigTextSync(filePath)
            } catch (err) {
                logger.warning('Skipping unsafe or unreadable env file', {
                    module: 'ConfigResolver',
                    path: filePath,
                    error: err instanceof Error ? err.message : String(err),
                })
                continue
            }
            if (loaded === undefined) continue

            const content = loaded.content.replace(/^\uFEFF/, '')
            for (const line of content.split('\n')) {
                const trimmed = line.trim()
                if (!trimmed || trimmed.startsWith('#')) continue
                const idx = trimmed.indexOf('=')
                if (idx <= 0) continue
                const key = trimmed.slice(0, idx).trim()
                const val = trimmed.slice(idx + 1).trim()
                if (!isAllowedDotenvKey(key)) {
                    logger.debug('Ignoring non-allowlisted dotenv key', {
                        module: 'ConfigResolver',
                        key,
                    })
                    continue
                }
                // Highest-priority source wins (OS env > repo .env > repo secrets.env > global user config dir).
                if (!Object.hasOwn(this.env, key)) {
                    this.env[key] = val.replace(/^(["'])(.*)\1$/, '$2')
                }
            }
        }
    }

    private resolveConfigFileOverride(configPathOverride?: string): string | undefined {
        if (configPathOverride?.trim() === '') {
            throw new ConfigurationError('Invalid blank configuration file path.')
        }
        if (configPathOverride !== undefined && !isSafeCliPath(configPathOverride)) {
            throw new ConfigurationError('Invalid unsafe configuration file path.')
        }
        const envOverride =
            configPathOverride === undefined ? this.env['MEMORY_JOURNAL_CONFIG'] : undefined
        if (envOverride !== undefined && envOverride !== '' && envOverride.trim() === '') {
            throw new ConfigurationError('Invalid blank configuration file path.')
        }
        if (envOverride !== undefined && envOverride !== '' && !isSafeCliPath(envOverride)) {
            throw new ConfigurationError('Invalid unsafe configuration file path.')
        }
        return (
            configPathOverride ??
            (envOverride !== undefined && envOverride.trim() !== '' ? envOverride : undefined)
        )
    }

    private loadConfigFile(configPathOverride?: string): void {
        const effectiveOverride = this.resolveConfigFileOverride(configPathOverride)
        const pathsToTry =
            effectiveOverride !== undefined
                ? [path.resolve(effectiveOverride.trim())]
                : [
                  path.resolve(process.cwd(), 'memory-journal.config.yaml'),
                  path.resolve(process.cwd(), 'memory-journal.config.yml'),
                  path.resolve(process.cwd(), 'memory-journal.config.json'),
                  path.resolve(os.homedir(), '.gemini', 'config', 'memory-journal.config.json'),
                  path.resolve(os.homedir(), '.gemini', 'config', 'memory-journal.config.yaml'),
                  path.resolve(os.homedir(), '.memory-journal', 'config.json'),
              ]

        for (const filePath of pathsToTry) {
            let loaded: ReturnType<typeof readSafeRegularConfigTextSync>
            try {
                loaded = readSafeRegularConfigTextSync(filePath)
            } catch (err) {
                const msg = err instanceof Error ? err.message : String(err)
                if (effectiveOverride) {
                    throw new ConfigurationError(`Failed to load config file ${filePath}: ${msg}`, {
                        cause: err instanceof Error ? err : undefined,
                    })
                }
                logger.warning('Failed to read configuration file; continuing to next candidate', {
                    module: 'ConfigResolver',
                    path: filePath,
                    error: msg,
                })
                continue
            }
            if (loaded === undefined) {
                if (effectiveOverride) {
                    throw new ConfigurationError(`Failed to load config file ${filePath}: File does not exist`)
                }
                continue
            }
            try {
                const content = loaded.content
                const parsed: unknown = /\.ya?ml$/i.test(filePath)
                    ? parseYaml(content, {
                          maxAliasCount: 0,
                          uniqueKeys: true,
                          schema: 'core',
                          prettyErrors: false,
                      })
                    : JSON.parse(content)
                if (parsed === null || parsed === undefined) {
                    this.configFileOptions = {}
                } else if (isRecord(parsed)) {
                    this.configFileOptions = parsed
                } else {
                    throw new ConfigurationError(
                        `Configuration file ${filePath} must contain a top-level YAML/JSON object`
                    )
                }
                this.loadedConfigPath = filePath
                logger.info('Loaded configuration from file', {
                    module: 'ConfigResolver',
                    path: filePath,
                })
                return
            } catch (error) {
                if (effectiveOverride) {
                    throw new ConfigurationError(`Failed to load config file ${filePath}: ${error instanceof Error ? error.message : String(error)}`, { cause: error instanceof Error ? error : undefined })
                }
                logger.warning('Failed to parse default configuration file; continuing to next candidate', {
                    module: 'ConfigResolver',
                    path: filePath,
                    error: error instanceof Error ? error.message : String(error),
                })
            }
        }
    }

    /**
     * Resolves a configuration option following precedence:
     * CLI flag > Env Var > Config File > Default
     */
    public resolve(cliKey: string, envKey?: string): unknown
    public resolve<T>(
        cliKey: string,
        envKey: string | undefined,
        parser: (val: unknown) => T
    ): T | undefined
    public resolve<T>(
        cliKey: string,
        envKey?: string,
        parser?: (val: unknown) => T
    ): unknown {
        let value: unknown
        let source: 'cli' | 'env' | 'config' | 'default' = 'default'

        // 1. CLI flag (Check if it was explicitly passed vs default)
        let isCliSource: boolean
        try {
            isCliSource = this.command.getOptionValueSource(cliKey) === 'cli'
        } catch {
            // Key not registered in Commander
            isCliSource = false
        }
        
        if (isCliSource) {
            value = Object.hasOwn(this.cliOptions, cliKey) ? this.cliOptions[cliKey] : undefined
            source = 'cli'
        } else {
            const rawEnvVal = envKey !== undefined && envKey !== '' ? this.env[envKey] : undefined
            // 2. Env Var (ignore whitespace-only values so blank env vars do not mask lower layers)
            if (rawEnvVal !== undefined && rawEnvVal.trim() !== '') {
                value = rawEnvVal
                source = 'env'
            }
            // 3. Config File
            else if (
                Object.hasOwn(this.configFileOptions, cliKey) &&
                this.configFileOptions[cliKey] !== undefined &&
                this.configFileOptions[cliKey] !== null
            ) {
                value = this.configFileOptions[cliKey]
                source = 'config'
            }
            // 4. Default from Commander
            else {
                value = Object.hasOwn(this.cliOptions, cliKey) ? this.cliOptions[cliKey] : undefined
            }
        }

        if (value === undefined) {
            return undefined
        }

        try {
            return parser !== undefined ? parser(value) : value
        } catch (err) {
            throw new ConfigurationError(`Failed to parse configuration for ${cliKey} (source: ${source}): ${err instanceof Error ? err.message : String(err)}`, { cause: err instanceof Error ? err : undefined })
        }
    }

    /** Resolve an optional string configuration value, rejecting non-string config values. */
    public resolveString(cliKey: string, envKey?: string): string | undefined {
        const val = this.resolve(cliKey, envKey)
        if (val === undefined || val === null) return undefined
        if (typeof val !== 'string') {
            throw new ConfigurationError(
                `Invalid string configuration for ${cliKey}: expected string, got ${typeof val}`
            )
        }
        return val
    }

    /** Resolve an optional string-or-number configuration value, rejecting other types. */
    public resolveStringOrNumber(cliKey: string, envKey?: string): string | number | undefined {
        const val = this.resolve(cliKey, envKey)
        if (val === undefined || val === null) return undefined
        if (typeof val !== 'string' && typeof val !== 'number') {
            throw new ConfigurationError(
                `Invalid configuration for ${cliKey}: expected string or number, got ${typeof val}`
            )
        }
        return val
    }

    private _parseNumeric(val: unknown, cliKey: string, min?: number, max?: number, isFloat = false): number {
        if (typeof val !== 'number' && typeof val !== 'string') {
            let rendered: string
            if (typeof val === 'bigint' || typeof val === 'symbol') {
                rendered = String(val)
            } else {
                try {
                    rendered = JSON.stringify(val) ?? typeof val
                } catch {
                    rendered = typeof val
                }
            }
            throw new ConfigurationError(`Invalid numeric configuration for ${cliKey}: ${rendered}`)
        }
        const rawStr = typeof val === 'number' ? String(val) : val.trim()
        const numericPattern = isFloat
            ? /^-?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i
            : /^(?:0|-?[1-9]\d*)$/
        if (rawStr === '' || !numericPattern.test(rawStr)) {
            throw new ConfigurationError(`Invalid numeric configuration for ${cliKey}: ${rawStr}`)
        }
        const rawParsed = typeof val === 'number' ? val : Number(rawStr)
        if (
            !Number.isFinite(rawParsed) ||
            (!isFloat && !Number.isSafeInteger(rawParsed)) ||
            (typeof val === 'string' && Object.is(rawParsed, -0))
        ) {
            throw new ConfigurationError(`Invalid numeric configuration for ${cliKey}: ${rawStr}`)
        }
        const parsed = Object.is(rawParsed, -0) ? 0 : rawParsed
        if (min !== undefined && parsed < min) {
            throw new ConfigurationError(`Configuration ${cliKey} must be at least ${String(min)}`)
        }
        if (max !== undefined && parsed > max) {
            throw new ConfigurationError(`Configuration ${cliKey} must be at most ${String(max)}`)
        }

        return parsed
    }

    /**
     * Resolve a required safe integer configuration value with optional inclusive min/max bounds.
     */
    public resolveIntRequired(
        cliKey: string,
        envKey?: string,
        min?: number,
        max?: number
    ): number {
        const val = this.resolve(cliKey, envKey)
        if (val === undefined || val === null) {
            throw new ConfigurationError(`Missing required numeric configuration for ${cliKey}`)
        }
        return this._parseNumeric(val, cliKey, min, max, false)
    }

    /**
     * Helper to resolve an optional numeric value.
     * [INVARIANT] Explicit blank CLI flags or config-file strings throw `ConfigurationError`
     * instead of silently falling back to defaults.
     */
    public resolveInt(
        cliKey: string,
        envKey?: string,
        min?: number,
        max?: number
    ): number | undefined {
        const val = this.resolve(cliKey, envKey)
        if (val === undefined || val === null) {
            return undefined
        }
        if (typeof val === 'string' && val.trim() === '') {
            if (this.isCliProvided(cliKey) || this.hasConfigFileKey(cliKey)) {
                throw new ConfigurationError(`Invalid blank numeric configuration for ${cliKey}`)
            }
            return undefined
        }
        return this._parseNumeric(val, cliKey, min, max, false)
    }

    /**
     * Helper to resolve an optional numeric value (supports floats).
     * [INVARIANT] Explicit blank CLI flags or config-file strings throw `ConfigurationError`
     * instead of silently falling back to defaults.
     */
    public resolveNumber(
        cliKey: string,
        envKey?: string,
        min?: number,
        max?: number
    ): number | undefined {
        const val = this.resolve(cliKey, envKey)
        if (val === undefined || val === null) {
            return undefined
        }
        if (typeof val === 'string' && val.trim() === '') {
            if (this.isCliProvided(cliKey) || this.hasConfigFileKey(cliKey)) {
                throw new ConfigurationError(`Invalid blank numeric configuration for ${cliKey}`)
            }
            return undefined
        }
        return this._parseNumeric(val, cliKey, min, max, true)
    }

    /**
     * Helper to resolve a boolean value
     */
    public resolveBool(
        cliKey: string,
        envKey?: string
    ): boolean | undefined {
        const val = this.resolve(cliKey, envKey)
        if (val === undefined || val === null) return undefined
        if (typeof val === 'string' && val.trim() === '') {
            if (this.isCliProvided(cliKey) || this.hasConfigFileKey(cliKey)) {
                throw new ConfigurationError(`Invalid blank boolean configuration for ${cliKey}`)
            }
            return undefined
        }

        if (typeof val === 'boolean') return val
        if (typeof val === 'string') {
            const normalized = val.trim().toLowerCase()
            if (normalized === 'true' || normalized === '1') return true
            if (normalized === 'false' || normalized === '0') return false
            throw new ConfigurationError(`Invalid boolean configuration value for ${cliKey}: '${val}'`)
        }
        throw new ConfigurationError(
            `Invalid boolean configuration value for ${cliKey}: expected boolean or boolean string, got ${typeof val}`
        )
    }

    /**
     * Helper to resolve a string array (e.g. from comma separated string or actual array)
     */
    public resolveStringArray(
        cliKey: string,
        envKey?: string
    ): string[] | undefined {
        const val = this.resolve(cliKey, envKey)
        if (val === undefined || val === null) return undefined

        if (Array.isArray(val)) {
            const items: string[] = []
            for (const item of val) {
                if (item === undefined || item === null) continue
                if (typeof item !== 'string' && typeof item !== 'number' && typeof item !== 'boolean') {
                    throw new ConfigurationError(
                        `Invalid string-array element for ${cliKey}: expected string, number, or boolean, got ${typeof item}`
                    )
                }
                const trimmed = String(item).trim()
                if (trimmed !== '') items.push(trimmed)
            }
            return items.length > 0 ? items : undefined
        }

        if (typeof val === 'string') {
            const parts = val.split(',').map((s) => s.trim()).filter(Boolean)
            return parts.length > 0 ? parts : undefined
        }

        throw new ConfigurationError(
            `Invalid string-array configuration for ${cliKey}: expected array or comma-separated string, got ${typeof val}`
        )
    }

    /**
     * True when the loaded config file defines `key` with a non-null value (ignores CLI/env/defaults).
     */
    public hasConfigFileKey(key: string): boolean {
        return (
            Object.hasOwn(this.configFileOptions, key) &&
            this.configFileOptions[key] !== undefined &&
            this.configFileOptions[key] !== null
        )
    }

    /**
     * Read the raw value of `key` directly from the loaded config file (ignoring CLI/env/defaults).
     */
    public getConfigFileValue(key: string): unknown {
        return Object.hasOwn(this.configFileOptions, key) ? this.configFileOptions[key] : undefined
    }

    /**
     * Checks whether the given CLI key was explicitly passed on the command line (not default/env/config).
     */
    public isCliProvided(cliKey: string): boolean {
        if (typeof this.command?.getOptionValueSource !== 'function') {
            return false
        }
        if (!Object.hasOwn(this.cliOptions, cliKey) || this.cliOptions[cliKey] === undefined) {
            return false
        }
        try {
            return this.command.getOptionValueSource(cliKey) === 'cli'
        } catch {
            return false
        }
    }
}
