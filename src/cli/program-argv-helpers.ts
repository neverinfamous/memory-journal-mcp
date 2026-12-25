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
    '--agent',
    '--scope',
    '--runner',
    '--tool-filter',
    '--db-path',
    '--config-path',
    '--project-name',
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
    '--rescore',
] as const

export function getDefaultSubcommand(cmd: Command): Command | undefined {
    // [BOUNDARY] Commander exposes no public getter for default subcommand; re-verify on Commander major upgrades.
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

function addCommandOptionalValueFlags(cmd: Command, targetSet: Set<string>): void {
    for (const opt of cmd.options) {
        if (opt.optional && !opt.required) {
            if (opt.short !== undefined) targetSet.add(opt.short)
            if (opt.long !== undefined) targetSet.add(opt.long)
        }
    }
}

// [INVARIANT] Required-value options consume leading-dash values (e.g., `--tool-filter -github`),
// whereas optional-value options leave a following `--flag` unconsumed for normalization.
function nextTokenConsumedAsFlagValue(
    nextTok: string | undefined,
    isOptionalValueFlag: boolean
): boolean {
    if (nextTok === undefined) return false
    if (isOptionalValueFlag && nextTok.startsWith('-')) return false
    return true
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
    const optionalFlags = new Set<string>()
    const defaultFlags = new Set<string>()
    const defaultOptionalFlags = new Set<string>()
    let currentCmd: Command = rootProgram
    addCommandValueFlags(currentCmd, flags)
    addCommandOptionalValueFlags(currentCmd, optionalFlags)
    const refreshDefaultFlags = (cmd: Command): void => {
        defaultFlags.clear()
        defaultOptionalFlags.clear()
        const def = getDefaultSubcommand(cmd)
        if (def !== undefined) {
            addCommandValueFlags(def, defaultFlags)
            addCommandOptionalValueFlags(def, defaultOptionalFlags)
        }
    }
    refreshDefaultFlags(currentCmd)

    const combinedHasValueFlag = (tok: string): { hasValue: boolean; optional: boolean } => {
        if (!/^-[^-]+$/.test(tok)) return { hasValue: false, optional: false }
        for (let i = 1; i < tok.length; i++) {
            const ch = tok[i]
            if (ch === undefined) continue
            const shortFlag = `-${ch}`
            if (flags.has(shortFlag) || defaultFlags.has(shortFlag)) {
                return {
                    hasValue: i === tok.length - 1,
                    optional: optionalFlags.has(shortFlag) || defaultOptionalFlags.has(shortFlag),
                }
            }
        }
        return { hasValue: false, optional: false }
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
            const nextTok = argv[i + 1]
            if (tok.startsWith('--')) {
                const eqIdx = tok.indexOf('=')
                const rawFlag = eqIdx === -1 ? tok : tok.slice(0, eqIdx)
                const normFlag = rawFlag.replace(/_/g, '-')
                if (eqIdx === -1 && (flags.has(normFlag) || defaultFlags.has(normFlag))) {
                    const isOpt = optionalFlags.has(normFlag) || defaultOptionalFlags.has(normFlag)
                    expectValue = nextTokenConsumedAsFlagValue(nextTok, isOpt)
                }
            } else {
                const shortMatch = combinedHasValueFlag(tok)
                if (shortMatch.hasValue) {
                    expectValue = nextTokenConsumedAsFlagValue(nextTok, shortMatch.optional)
                }
            }
            continue
        }
        const sub = currentCmd.commands.find(
            (c) => c.name() === tok || c.aliases().includes(tok)
        )
        if (sub !== undefined) {
            currentCmd = sub
            addCommandValueFlags(currentCmd, flags)
            addCommandOptionalValueFlags(currentCmd, optionalFlags)
            if (sub.name() === 'commit') {
                for (const f of COMMIT_VALUE_FLAGS) flags.add(f)
            }
            refreshDefaultFlags(currentCmd)
        }
    }
    for (const f of defaultFlags) flags.add(f)
    return flags
}

function collectOptionalFlagsForArgv(
    argv: readonly string[],
    rootProgram?: Command
): Set<string> {
    const optionalFlags = new Set<string>()
    if (rootProgram === undefined) return optionalFlags
    addCommandOptionalValueFlags(rootProgram, optionalFlags)
    const def = getDefaultSubcommand(rootProgram)
    if (def !== undefined) addCommandOptionalValueFlags(def, optionalFlags)
    let currentCmd: Command = rootProgram
    for (let i = 2; i < argv.length; i++) {
        const tok = argv[i]
        if (tok === undefined || tok === '--') break
        if (tok.startsWith('-')) continue
        const sub = currentCmd.commands.find(
            (c) => c.name() === tok || c.aliases().includes(tok)
        )
        if (sub !== undefined) {
            currentCmd = sub
            addCommandOptionalValueFlags(currentCmd, optionalFlags)
            const subDef = getDefaultSubcommand(currentCmd)
            if (subDef !== undefined) addCommandOptionalValueFlags(subDef, optionalFlags)
        }
    }
    return optionalFlags
}

function applyJsonHelpLongFlag(
    tok: string,
    nextTok: string | undefined,
    valueFlags: ReadonlySet<string>,
    optionalFlags: ReadonlySet<string>,
    current: boolean
): { next: boolean; expectValue: boolean } {
    const eqIdx = tok.indexOf('=')
    const rawFlag = eqIdx === -1 ? tok : tok.slice(0, eqIdx)
    const normFlag = rawFlag.replace(/_/g, '-')
    if (eqIdx === -1 && valueFlags.has(normFlag)) {
        return {
            next: current,
            expectValue: nextTokenConsumedAsFlagValue(nextTok, optionalFlags.has(normFlag)),
        }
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
    const optionalFlags = collectOptionalFlagsForArgv(argv, rootProgram)
    let isJsonHelp = false
    let expectValue = false
    for (let i = 2; i < argv.length; i++) {
        const tok = argv[i]
        if (tok === undefined) break
        if (expectValue) { expectValue = false; continue }
        if (tok === '--') break
        const nextTok = argv[i + 1]
        if (!tok.startsWith('--')) {
            if (shortClusterExpectsValue(tok, valueFlags)) {
                const lastShort = `-${tok.slice(-1)}`
                expectValue = nextTokenConsumedAsFlagValue(nextTok, optionalFlags.has(lastShort))
            }
            continue
        }
        const updated = applyJsonHelpLongFlag(tok, nextTok, valueFlags, optionalFlags, isJsonHelp)
        isJsonHelp = updated.next
        expectValue = updated.expectValue
    }
    return isJsonHelp
}

/** Auto-heal snake_case flag names to kebab-case while preserving flag values and post-'--' arguments. */
export function normalizeCliArgv(argv: readonly string[], rootProgram?: Command): string[] {
    const valueFlags = collectValueTakingFlags(argv, rootProgram)
    const optionalFlags = collectOptionalFlagsForArgv(argv, rootProgram)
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
        const nextTok = argv[idx + 1]
        if (arg.startsWith('--')) {
            const eqIdx = arg.indexOf('=')
            const normalizedFlag =
                eqIdx === -1 ? arg.replace(/_/g, '-') : arg.slice(0, eqIdx).replace(/_/g, '-')
            if (eqIdx === -1 && valueFlags.has(normalizedFlag)) {
                expectValue = nextTokenConsumedAsFlagValue(
                    nextTok,
                    optionalFlags.has(normalizedFlag)
                )
            }
            return eqIdx === -1 ? normalizedFlag : normalizedFlag + arg.slice(eqIdx)
        }
        if (shortClusterExpectsValue(arg, valueFlags)) {
            const lastShort = `-${arg.slice(-1)}`
            expectValue = nextTokenConsumedAsFlagValue(nextTok, optionalFlags.has(lastShort))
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
    const optionalFlags = new Set<string>()
    addCommandValueFlags(program, valueFlags)
    addCommandOptionalValueFlags(program, optionalFlags)
    const defaultSub = getDefaultSubcommand(program)
    if (defaultSub !== undefined) {
        addCommandValueFlags(defaultSub, valueFlags)
        addCommandOptionalValueFlags(defaultSub, optionalFlags)
    }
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
        const nextTok = rawTail[i + 1]
        if (token.startsWith('--') && !token.includes('=')) {
            const norm = token.replace(/_/g, '-')
            if (valueFlags.has(norm)) {
                expectValue = nextTokenConsumedAsFlagValue(nextTok, optionalFlags.has(norm))
            }
        } else if (shortClusterExpectsValue(token, valueFlags)) {
            const lastShort = `-${token.slice(-1)}`
            expectValue = nextTokenConsumedAsFlagValue(nextTok, optionalFlags.has(lastShort))
        }
    }
    return [...fallbackArgs]
}
