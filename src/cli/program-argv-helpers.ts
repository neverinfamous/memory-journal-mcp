import type { Command } from 'commander'

const FALLBACK_VALUE_FLAGS = new Set([
    '--query',
    '-q',
    '--content',
    '-c',
    '--type',
    '-t',
    '--tags',
    '--workspace',
    '--workspace-id',
    '--target-workspace',
    '--project-number',
    '--project',
    '--session-id',
    '--msg',
    '--name',
    '--config',
    '--db',
    '--team-db',
    '--transport',
    '--host',
    '--port',
])

const COMMIT_VALUE_FLAGS = [
    '--msg',
    '-m',
    '--message',
    '--history',
    '--history-file',
    '--impact',
    '--trust',
    '--confidence',
    '--validation',
    '--significance',
    '--category',
    '--cwd',
    '--add',
    '--add-file',
    '--journal-project',
    '--session-id',
    '--tags',
    '--tag',
    '--relate',
] as const

export function getDefaultSubcommand(cmd: Command): Command | undefined {
    const desc = Object.getOwnPropertyDescriptor(cmd, '_defaultCommandName')
    const defaultName = typeof desc?.value === 'string' ? desc.value : undefined
    if (defaultName === undefined) return undefined
    return cmd.commands.find((c) => c.name() === defaultName)
}

export function addCommandValueFlags(cmd: Command, targetSet: Set<string>): void {
    for (const opt of cmd.options) {
        if (opt.required || opt.optional) {
            if (opt.short !== undefined) targetSet.add(opt.short)
            if (opt.long !== undefined) targetSet.add(opt.long)
        }
    }
}

/**
 * Determine whether a short flag or combined short-flag cluster (`-abc`) consumes the next argv token.
 * If a value-taking flag appears before the last character, the remainder of the token is its attached value.
 */
export function shortClusterExpectsValue(arg: string, valueFlags: ReadonlySet<string>): boolean {
    if (!/^-[^-]+$/.test(arg)) return false
    for (let i = 1; i < arg.length; i++) {
        const ch = arg[i]
        if (ch !== undefined && valueFlags.has(`-${ch}`)) {
            return i === arg.length - 1
        }
    }
    return false
}

export function collectValueTakingFlags(argv: readonly string[], rootProgram?: Command): Set<string> {
    if (rootProgram === undefined) return FALLBACK_VALUE_FLAGS
    const flags = new Set<string>()
    const defaultFlags = new Set<string>()
    let currentCmd: Command = rootProgram
    addCommandValueFlags(currentCmd, flags)
    const refreshDefaultFlags = (cmd: Command): void => {
        defaultFlags.clear()
        const def = getDefaultSubcommand(cmd)
        if (def !== undefined) addCommandValueFlags(def, defaultFlags)
    }
    refreshDefaultFlags(currentCmd)

    const combinedHasValueFlag = (tok: string): boolean => {
        if (!/^-[^-]+$/.test(tok)) return false
        for (let i = 1; i < tok.length; i++) {
            const ch = tok[i]
            if (ch === undefined) continue
            const shortFlag = `-${ch}`
            if (flags.has(shortFlag) || defaultFlags.has(shortFlag)) {
                return i === tok.length - 1
            }
        }
        return false
    }

    let expectValue = false
    for (let i = 2; i < argv.length; i++) {
        const tok = argv[i]
        if (tok === undefined) break
        if (expectValue) {
            expectValue = false
            continue
        }
        if (tok === '--') break
        if (tok.startsWith('-')) {
            if (tok.startsWith('--')) {
                const eqIdx = tok.indexOf('=')
                const rawFlag = eqIdx === -1 ? tok : tok.slice(0, eqIdx)
                const normFlag = rawFlag.replace(/_/g, '-')
                if (eqIdx === -1 && (flags.has(normFlag) || defaultFlags.has(normFlag))) {
                    expectValue = true
                }
            } else if (combinedHasValueFlag(tok)) {
                expectValue = true
            }
            continue
        }
        const sub = currentCmd.commands.find(
            (c) => c.name() === tok || c.aliases().includes(tok)
        )
        if (sub !== undefined) {
            currentCmd = sub
            addCommandValueFlags(currentCmd, flags)
            if (sub.name() === 'commit') {
                for (const f of COMMIT_VALUE_FLAGS) flags.add(f)
            }
            refreshDefaultFlags(currentCmd)
        }
    }
    for (const f of defaultFlags) flags.add(f)
    return flags
}

function applyJsonHelpLongFlag(
    tok: string,
    valueFlags: ReadonlySet<string>,
    current: boolean
): { next: boolean; expectValue: boolean } {
    const eqIdx = tok.indexOf('=')
    const rawFlag = eqIdx === -1 ? tok : tok.slice(0, eqIdx)
    const normFlag = rawFlag.replace(/_/g, '-')
    if (eqIdx === -1 && valueFlags.has(normFlag)) {
        return { next: current, expectValue: true }
    }
    if (normFlag === '--no-json') {
        return { next: false, expectValue: false }
    }
    if (normFlag === '--json') {
        const rhs = eqIdx === -1 ? 'true' : tok.slice(eqIdx + 1).toLowerCase()
        if (rhs === 'true') return { next: true, expectValue: false }
        if (rhs === 'false') return { next: false, expectValue: false }
    }
    return { next: current, expectValue: false }
}

export function resolveJsonHelpFlag(argv: readonly string[], rootProgram: Command): boolean {
    const valueFlags = collectValueTakingFlags(argv, rootProgram)
    let isJsonHelp = false
    let expectValue = false
    for (let i = 2; i < argv.length; i++) {
        const tok = argv[i]
        if (tok === undefined) break
        if (expectValue) { expectValue = false; continue }
        if (tok === '--') break
        if (!tok.startsWith('--')) {
            if (shortClusterExpectsValue(tok, valueFlags)) expectValue = true
            continue
        }
        const updated = applyJsonHelpLongFlag(tok, valueFlags, isJsonHelp)
        isJsonHelp = updated.next
        expectValue = updated.expectValue
    }
    return isJsonHelp
}

/** Auto-heal snake_case flag names to kebab-case while preserving flag values and post-'--' arguments. */
export function normalizeCliArgv(argv: readonly string[], rootProgram?: Command): string[] {
    const valueFlags = collectValueTakingFlags(argv, rootProgram)
    let pastDoubleDash = false
    let expectValue = false
    return argv.map((arg, idx) => {
        if (idx < 2) return arg
        if (pastDoubleDash) return arg
        if (expectValue) {
            expectValue = false
            return arg
        }
        if (arg === '--') {
            pastDoubleDash = true
            return arg
        }
        if (arg.startsWith('--')) {
            const eqIdx = arg.indexOf('=')
            const normalizedFlag =
                eqIdx === -1 ? arg.replace(/_/g, '-') : arg.slice(0, eqIdx).replace(/_/g, '-')
            if (eqIdx === -1 && valueFlags.has(normalizedFlag)) {
                expectValue = true
            }
            return eqIdx === -1 ? normalizedFlag : normalizedFlag + arg.slice(eqIdx)
        }
        if (shortClusterExpectsValue(arg, valueFlags)) {
            expectValue = true
        }
        return arg
    })
}

export function extractCommitForwardArgs(
    rawTail: readonly string[],
    program: Command,
    fallbackArgs: readonly string[]
): string[] {
    const valueFlags = new Set<string>()
    addCommandValueFlags(program, valueFlags)
    const defaultSub = getDefaultSubcommand(program)
    if (defaultSub !== undefined) addCommandValueFlags(defaultSub, valueFlags)
    let expectValue = false
    for (let i = 0; i < rawTail.length; i++) {
        const token = rawTail[i]
        if (token === undefined) break
        if (expectValue) {
            expectValue = false
            continue
        }
        if (token === '--') break
        if (token === 'commit') return rawTail.slice(i + 1)
        if (token.startsWith('--') && !token.includes('=')) {
            expectValue = valueFlags.has(token.replace(/_/g, '-'))
        } else if (shortClusterExpectsValue(token, valueFlags)) {
            expectValue = true
        }
    }
    return [...fallbackArgs]
}
