import { Command, type Help, type Option } from 'commander'
import type { ZodType } from 'zod'
import { VERSION } from '../version.js'
import { colorizeStderrError, formatCliError } from './commands/cli-output.js'
import {
    extractCommitForwardArgs,
    normalizeCliArgv,
    resolveJsonHelpFlag,
} from './program-argv-helpers.js'

export { extractCommitForwardArgs, normalizeCliArgv }
const optionGroups = new WeakMap<Option, string>()
const commandAiInstructions = new WeakMap<Command, string>()
const commandActiveArgv = new WeakMap<Command, readonly string[]>()
// [INVARIANT] Suppresses --json help envelopes during ZodError help output so validation failures never emit status: "success".
const errorHelpInProgress = new WeakSet<Command>()

interface CommandHelpJson {
    name: string
    description: string
    usage: string
    commands: CommandHelpJson[]
    options: { term: string; description: string; group: string }[]
    arguments: { term: string; description: string }[]
    aiInstructions: string[] | null
}

function resolveOptionGroupName(opt: Option): string {
    const explicit = optionGroups.get(opt)
    if (explicit !== undefined) return explicit
    const name = opt.name()
    return name === 'help' || name === 'version' ? 'Standard Options' : 'Command Options'
}

const DECORATIVE_EMOJI_RE = /\p{Extended_Pictographic}[\uFE0F\u200D]*/gu

function buildCommandTree(c: Command, helper: Help): CommandHelpJson {
    const rawAiInstructions = commandAiInstructions.get(c)
    const cleanedAiInstructions = rawAiInstructions
        ? rawAiInstructions
              .replace(/^\n*🤖 AI AGENT INSTRUCTIONS:\n*/, '')
              .split('\n')
              .map((s) =>
                  s
                      .trim()
                      .replace(/^- /, '')
                      .replace(DECORATIVE_EMOJI_RE, '')
                      .replace(/\s{2,}/g, ' ')
                      .trim()
              )
              .filter(Boolean)
        : null

    return {
        name: c.name(),
        description: helper.commandDescription(c),
        usage: helper.commandUsage(c),
        commands: helper.visibleCommands(c).map((subCmd) => buildCommandTree(subCmd, helper)),
        options: helper.visibleOptions(c).map((opt) => ({
            term: helper.optionTerm(opt),
            description: helper.optionDescription(opt),
            group: resolveOptionGroupName(opt),
        })),
        arguments: helper.visibleArguments(c).map((arg) => ({
            term: helper.argumentTerm(arg),
            description: helper.argumentDescription(arg),
        })),
        aiInstructions: cleanedAiInstructions,
    }
}

function formatTextHelp(cmd: Command, helper: Help): string {
    let output = `Usage: ${helper.commandUsage(cmd)}\n`

    const desc = helper.commandDescription(cmd)
    if (desc) output += `\n${desc}\n`

    const args = helper.visibleArguments(cmd)
    const options = helper.visibleOptions(cmd)
    const commands = helper.visibleCommands(cmd)
    const padWidth =
        args.length > 0 || options.length > 0 || commands.length > 0
            ? helper.padWidth(cmd, helper)
            : 0

    if (args.length > 0) {
        output += '\nArguments:\n'
        args.forEach((arg) => {
            const term = helper.argumentTerm(arg)
            const argumentDesc = helper.argumentDescription(arg)
            output += `  ${term.padEnd(padWidth)}  ${argumentDesc}\n`
        })
    }

    if (options.length > 0) {
        const groups = new Map<string, typeof options>()
        options.forEach((opt) => {
            const groupName = resolveOptionGroupName(opt)
            if (!groups.has(groupName)) groups.set(groupName, [])
            const group = groups.get(groupName)
            if (group) group.push(opt)
        })

        const standardOptions = groups.get('Standard Options')
        groups.delete('Standard Options')

        for (const [groupName, groupOpts] of groups.entries()) {
            output += `\n${groupName}:\n`
            groupOpts.forEach((opt) => {
                output += `  ${helper.optionTerm(opt).padEnd(padWidth)}  ${helper.optionDescription(opt)}\n`
            })
        }

        if (standardOptions) {
            output += `\nStandard Options:\n`
            standardOptions.forEach((opt) => {
                output += `  ${helper.optionTerm(opt).padEnd(padWidth)}  ${helper.optionDescription(opt)}\n`
            })
        }
    }

    if (commands.length > 0) {
        output += '\nCommands:\n'
        commands.forEach((c) => {
            const term = helper.subcommandTerm(c)
            const subcommandDesc = helper.subcommandDescription(c)
            output += `  ${term.padEnd(padWidth)}  ${subcommandDesc}\n`
        })
    }

    const aiInstructions = commandAiInstructions.get(cmd)
    if (aiInstructions) {
        output += `\n${aiInstructions}\n`
    }

    return output
}

function formatProgramHelp(cmd: Command, helper: Help): string {
    let root: Command = cmd
    while (root.parent !== null) root = root.parent
    if (errorHelpInProgress.has(root)) {
        return formatTextHelp(cmd, helper)
    }
    const activeArgv = commandActiveArgv.get(root) ?? []
    const isJsonHelp = resolveJsonHelpFlag(activeArgv, root)
    if (isJsonHelp) {
        return (
            JSON.stringify({
                status: 'success',
                data: buildCommandTree(cmd, helper),
                timestamp: new Date().toISOString(),
            }) + '\n'
        )
    }
    return formatTextHelp(cmd, helper)
}

export function withGroup(command: Command, groupName: string, configurer: (cmd: Command) => void): Command {
    const beforeCount = command.options.length;
    configurer(command);
    for (let i = beforeCount; i < command.options.length; i++) {
        const opt = command.options[i]
        if (opt) optionGroups.set(opt, groupName);
    }
    return command;
}

export function addAgentInstructions(command: Command, text: string): void {
    commandAiInstructions.set(command, text);
}

function mergeGlobalJsonOption(command: Command, rawOptions: unknown): unknown {
    if (
        command.name() === 'serve' ||
        rawOptions === null ||
        typeof rawOptions !== 'object' ||
        Array.isArray(rawOptions)
    ) {
        return rawOptions;
    }
    const acceptsJson = command.options.some((opt) => opt.attributeName() === 'json');
    if (!acceptsJson || typeof command.optsWithGlobals !== 'function') {
        return rawOptions;
    }
    const globals = command.optsWithGlobals<{ json?: unknown }>();
    if (globals.json !== true || ('json' in rawOptions && rawOptions.json !== undefined)) {
        return rawOptions;
    }
    return { ...rawOptions, json: true };
}

type CliValidationAction = {
    run(...args: unknown[]): void | Promise<void>
}['run']

export function withValidation<T>(
    schemaOrLoader: ZodType<T> | (() => Promise<ZodType<T>>),
    action: CliValidationAction
): (...args: unknown[]) => Promise<void> {
    return async (...args: unknown[]) => {
        const rawCommand = args[args.length - 1];
        if (!(rawCommand instanceof Command)) {
            throw new TypeError('withValidation expected a Commander Command as the final argument');
        }
        const command = rawCommand;
        const rawOptions = args.length > 1 ? args[args.length - 2] : {};
        const effectiveRawOptions = mergeGlobalJsonOption(command, rawOptions);
        let validOptions: T;
        try {
            const schema = typeof schemaOrLoader === 'function' ? await schemaOrLoader() : schemaOrLoader;
            validOptions = schema.parse(effectiveRawOptions);
        } catch (err: unknown) {
            if (err instanceof Error && err.name === 'ZodError' && 'issues' in err) {
                const [{ ZodError }, { flushAgentIssues, logAgentIssue }] = await Promise.all([
                    import('zod'),
                    import('../utils/issue-logger.js'),
                ]);
                if (!(err instanceof ZodError)) throw err;
                const errorMessages = err.issues.map((e: { path: PropertyKey[]; message: string }) => {
                    const path = e.path.length > 0 ? e.path.map(String).join('.') + ': ' : '';
                    return `${path}${e.message}`;
                }).join('; ');

                logAgentIssue({
                    source: 'CLI',
                    action: command.name(),
                    input: effectiveRawOptions,
                    error: `Validation Error: ${errorMessages}`
                });

                process.stderr.write(`${colorizeStderrError('Validation Error:')}\n`);
                err.issues.forEach((e: { path: PropertyKey[]; message: string }) => {
                    const path = e.path.length > 0 ? formatCliError(e.path.map(String).join('.')) + ': ' : '';
                    process.stderr.write(`  - ${path}${formatCliError(e.message)}\n`);
                });
                process.stderr.write('\n');
                await flushAgentIssues();
                let root: Command = command;
                while (root.parent !== null) root = root.parent;
                errorHelpInProgress.add(root);
                try {
                    command.help({ error: true });
                } finally {
                    errorHelpInProgress.delete(root);
                }
                return;
            } else {
                throw err;
            }
        }
        const newArgs = [...args];
        if (newArgs.length > 1) {
            newArgs[newArgs.length - 2] = validOptions;
        }
        await action(...newArgs);
    }
}

export function createProgram(): Command {
    const program = new Command()

    program
        .name('memory-journal-mcp')
        .description('Project context management for AI-assisted development')
        .version(VERSION)
        .configureOutput({
            writeErr: (str) => process.stderr.write(str),
            outputError: (str, write) => {
                const redacted = formatCliError(str)
                const activeArgv = commandActiveArgv.get(program) ?? []
                void import('../utils/issue-logger.js')
                    .then(({ logAgentIssue }) => {
                        logAgentIssue({
                            source: 'CLI',
                            action: 'commander-parsing',
                            input: activeArgv.slice(2),
                            error: redacted.trim()
                        });
                    })
                    .catch((logErr: unknown) => {
                        const msg = logErr instanceof Error ? logErr.message : String(logErr);
                        process.stderr.write(`[issue-logger] Failed to record CLI parsing issue: ${formatCliError(msg)}\n`);
                    });

                if (redacted.includes('unknown option')) {
                    write(`${colorizeStderrError('Error:')} 🛠️ AUTONOMOUS HEALING: CLI parsing failed. Read the error below and fix your flags immediately.\n${redacted}`)
                } else {
                    write(`${colorizeStderrError('Error:')} 🛠️ AUTONOMOUS HEALING: ${redacted}`)
                }
            }
        })

    program.configureHelp({
        formatHelp: formatProgramHelp,
    })

    // [INVARIANT] Track active argv per program in commandActiveArgv WeakMap (cleared in finally) so error/help formatting stays free of global mutable state.
    const origParseAsync = program.parseAsync.bind(program)
    program.parseAsync = async (argv?: readonly string[], parseOptions?: Parameters<Command['parseAsync']>[1]) => {
        commandActiveArgv.set(
            program,
            argv === undefined
                ? process.argv
                : parseOptions?.from === 'user'
                  ? ['node', program.name(), ...argv]
                  : argv
        )
        try {
            return await origParseAsync(argv, parseOptions)
        } finally {
            commandActiveArgv.delete(program)
        }
    }

    const origParse = program.parse.bind(program)
    program.parse = (argv?: readonly string[], parseOptions?: Parameters<Command['parse']>[1]) => {
        commandActiveArgv.set(
            program,
            argv === undefined
                ? process.argv
                : parseOptions?.from === 'user'
                  ? ['node', program.name(), ...argv]
                  : argv
        )
        try {
            return origParse(argv, parseOptions)
        } finally {
            commandActiveArgv.delete(program)
        }
    }

    return program
}