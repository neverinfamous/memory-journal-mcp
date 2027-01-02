/**
 * Builds a clean child-process environment for CLI subprocess unit tests.
 *
 * Strips Vitest's injected `DB_PATH` (typically `:memory:`) and clears SQLCipher
 * encryption keys by default so subprocesses do not inherit host/harness DB settings.
 */
export function createCleanSubprocessEnv(
    overrides?: Readonly<Record<string, string | undefined>>
): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = {
        ...process.env,
        DB_ENCRYPTION_KEY: '',
        MJ_DB_ENCRYPTION_KEY: '',
    }
    delete env['DB_PATH']
    if (overrides !== undefined) {
        for (const [key, value] of Object.entries(overrides)) {
            if (value === undefined) {
                Reflect.deleteProperty(env, key)
            } else {
                env[key] = value
            }
        }
    }
    return env
}
