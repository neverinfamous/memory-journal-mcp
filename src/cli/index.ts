#!/usr/bin/env node

import type { Command } from 'commander'
import {
    createProgram,
    addAgentInstructions,
    withGroup,
    withValidation,
    normalizeCliArgv,
    extractCommitForwardArgs,
} from './program.js'
import {
    addServerOptions, addCoreOptions, addDatabaseOptions,
    addCodeModeOptions, addAuditOptions,
    addWorkspaceScopeOptions, addVectorOptions,
    addOutputOptions,
    addPlainTextOutputOptions
} from './option-groups.js'
import { lazyAction } from './lazy-action.js'
import { colorizeStderrError, formatCliError } from './commands/cli-output.js'
import type * as cliSchemas from './schemas.js'
import { registerAdminCommands, registerProjectCommands } from './register-admin-commands.js'
import { registerEntryCommands } from './register-entry-commands.js'
const program = createProgram()

program
    .option('--json', 'Output help as structured JSON (agent-native)')

const serveCmd = program
    .command('serve [args...]', { isDefault: true })
    .description('Start the Memory Journal MCP Server')

addServerOptions(serveCmd)
serveCmd.action(withValidation(() => import('./schemas.js').then((m) => m.serverOptionsSchema), async (argsArray: string[], options: ReturnType<typeof cliSchemas.serverOptionsSchema.parse>, cmd: Command) => {
    if (Array.isArray(argsArray) && argsArray.length > 0 && typeof argsArray[0] === 'string') {
        process.stderr.write(`🛠️ AUTONOMOUS HEALING: The 'serve' command does not take arguments. You passed: ${formatCliError(argsArray.join(' '))}. If you are trying to search or run prompts, use the MCP client or the 'search' CLI command.\n`);
        process.exitCode = 1;
        return;
    }
    if (program.opts<{ json?: unknown }>().json === true) {
        const hasServeFlags = Object.keys(options).some((k) => k !== 'json' && cmd.getOptionValueSource(k) === 'cli');
        if (!hasServeFlags && (!Array.isArray(argsArray) || argsArray.length === 0)) {
            program.outputHelp();
            return;
        }
        process.stderr.write(`${colorizeStderrError('Error:')} --json is only supported with --help on 'serve', not when starting the server.\n`);
        process.exitCode = 1;
        return;
    }
    const { serveAction } = await import('./commands/serve.js');
    await serveAction(options, cmd);
}))

addAgentInstructions(program,
    `
🤖 AI AGENT INSTRUCTIONS:
- This is an agent-native CLI. 
- ALWAYS use valid JSON strings for JSON arguments (e.g. \`--rel '[{"target_id":1,"relation_type":"references"}]'\`).
- If you forget project details, DO NOT hallucinate. Query \`memory://agent-context/{+repo}\`.
- 🛠️ AUTONOMOUS HEALING: DO NOT attempt to run \`node .../build/index.js\`. ALWAYS use the global \`memory-journal-mcp\` wrapper or \`pnpm exec tsx src/cli/index.ts\`.`
)

registerProjectCommands(program)

const initCmd = program
    .command('init')
    .description('Configure Memory Journal MCP for an AI coding client (idempotent, backup-first)')
withGroup(initCmd, 'Onboarding Options', (cmd: Command) => {
    cmd
        .option(
            '--agent <client>',
            'Target MCP client: antigravity, claude-code, cursor, codex, vscode, copilot, gemini, generic'
        )
        .option('--scope <scope>', 'Configuration scope: project or user (client-specific default)')
        .option('--runner <runner>', 'Command runner: npx (default) or global')
        .option('--tool-filter <filter>', 'Optional --tool-filter value (e.g. codemode, starter)')
        .option('--db-path <path>', 'Optional explicit database path forwarded as --db <path> to the server entry')
        .option('--config-path <path>', 'Explicit MCP configuration file path override')
        .option('--register-project', 'Also register the current repository in memory-journal.config.json')
        .option('--project-name <name>', 'Optional workspace name for --register-project (defaults to current folder name)')
        .option('--project-number <number>', 'Optional numeric GitHub Project ID for --register-project')
        .option('--dry-run', 'Preview target path and config snippet without writing files')
        .option('--force', 'Update an existing memory-journal-mcp server entry (creates .bak backup first)')
})
addOutputOptions(initCmd)
addCoreOptions(initCmd)
addAgentInstructions(
    initCmd,
    `
🤖 AI AGENT INSTRUCTIONS:
- ALWAYS pass \`--agent <client>\` explicitly in non-interactive shells or when \`--json\` is set.
- Preview changes safely first with \`--dry-run\`; existing entries are preserved unless \`--force\` is passed.`
)
initCmd.action(
    withValidation(
        () => import('./schemas.js').then((m) => m.initOptionsSchema),
        lazyAction(async () => (await import('./commands/init.js')).initAction)
    )
)

const execCmd = program
    .command('exec <file>')
    .description('Execute a Code Mode script locally without starting a server')

addOutputOptions(execCmd)

addCoreOptions(execCmd)
addDatabaseOptions(execCmd)
addWorkspaceScopeOptions(execCmd)
addVectorOptions(execCmd)
addCodeModeOptions(execCmd)
addAuditOptions(execCmd)
addAgentInstructions(execCmd,
    `
🤖 AI AGENT INSTRUCTIONS:
- ALWAYS provide the path to a valid script file. Scripts execute within the same execution environment as Code Mode tools.
- Do NOT use this command to start the server. Use \`serve\` instead.`
)
execCmd.action(withValidation(() => import('./schemas.js').then((m) => m.execOptionsSchema), lazyAction(async () => (await import('./commands/exec.js')).execAction)))

registerAdminCommands(program)
registerEntryCommands(program)

const searchCmd = program
    .command('search [query]')
    .description('Search journal entries')
withGroup(searchCmd, 'Command Options', (cmd: Command) => {
    cmd
        .option('-q, --query <string>', 'Search query (alias for positional argument)')
        .option('--term <string>', 'Search query (alias)')
        .option('--keyword <string>', 'Search query (alias)')
        .option('--mode <mode>', 'Search mode: auto, fts, semantic, hybrid', 'auto')
        .option('--limit <number>', 'Maximum number of results to return', '50')
        .option('--team', 'Search team database')
})
addOutputOptions(searchCmd)
addCoreOptions(searchCmd)
addDatabaseOptions(searchCmd)
addWorkspaceScopeOptions(searchCmd)
addAgentInstructions(searchCmd,
    `
🤖 AI AGENT INSTRUCTIONS:
- Search output defaults to a JSON representation since it is optimized for agents. No need to parse a table.`
)
searchCmd.action(withValidation(() => import('./schemas.js').then((m) => m.searchOptionsSchema), lazyAction(async () => (await import('./commands/search.js')).searchAction)))

const ioCmd = program
    .command('io')
    .description('Import and export tools')

const exportJsonCmd = ioCmd.command('export-json').description('Export database entries to a JSON file')
withGroup(exportJsonCmd, 'Command Options', (cmd: Command) => {
    cmd.option('--dest <path>', 'Destination file path (optional)')
})
addCoreOptions(exportJsonCmd)
addDatabaseOptions(exportJsonCmd)
addWorkspaceScopeOptions(exportJsonCmd)
addOutputOptions(exportJsonCmd)
exportJsonCmd.action(withValidation(() => import('./schemas.js').then((m) => m.ioExportJsonOptionsSchema), lazyAction(async () => (await import('./commands/io.js')).exportJsonAction)))

const exportMarkdownCmd = ioCmd.command('export-markdown').description('Export entries to a directory of markdown files')
withGroup(exportMarkdownCmd, 'Command Options', (cmd: Command) => {
    cmd.option('--dir <path>', 'Destination directory for markdown files (required)')
})
addCoreOptions(exportMarkdownCmd)
addDatabaseOptions(exportMarkdownCmd)
addWorkspaceScopeOptions(exportMarkdownCmd)
addOutputOptions(exportMarkdownCmd)
exportMarkdownCmd.action(withValidation(() => import('./schemas.js').then((m) => m.ioExportMarkdownOptionsSchema), lazyAction(async () => (await import('./commands/io.js')).exportMarkdownAction)))

const importMarkdownCmd = ioCmd.command('import-markdown').description('Import entries from a directory of markdown files')
withGroup(importMarkdownCmd, 'Command Options', (cmd: Command) => {
    cmd.option('--dir <path>', 'Source directory of markdown files (required)')
})
addCoreOptions(importMarkdownCmd)
addDatabaseOptions(importMarkdownCmd)
addWorkspaceScopeOptions(importMarkdownCmd)
addOutputOptions(importMarkdownCmd)
importMarkdownCmd.action(withValidation(() => import('./schemas.js').then((m) => m.ioImportMarkdownOptionsSchema), lazyAction(async () => (await import('./commands/io.js')).importMarkdownAction)))

const importExternalCmd = ioCmd.command('import-external').description('Import entries from external knowledge bases')
withGroup(importExternalCmd, 'Command Options', (cmd: Command) => {
    cmd
        .option('--dir <path>', 'Source directory (required)')
        .option('--format <format>', 'External format: notion, obsidian, or logseq (required)')
        .option('-l, --limit <number>', 'Maximum markdown files to import (default: 500)')
})
addCoreOptions(importExternalCmd)
addDatabaseOptions(importExternalCmd)
addWorkspaceScopeOptions(importExternalCmd)
addOutputOptions(importExternalCmd)
importExternalCmd.action(withValidation(() => import('./schemas.js').then((m) => m.ioImportExternalOptionsSchema), lazyAction(async () => (await import('./commands/io.js')).importExternalAction)))

const visualizeCmd = program
    .command('visualize')
    .description('Generate Mermaid relationship graph')
withGroup(visualizeCmd, 'Command Options', (cmd: Command) => {
    cmd
        .option('--out <path>', 'Output file path (optional, will print to stdout if omitted)')
        .option('--team', 'Visualize team database')
        .option(
            '--cross-workspace-only',
            'Include only cross-workspace bridge edges (Personal DB only; defaults omitted --workspace to "*")'
        )
})
addPlainTextOutputOptions(visualizeCmd)
addCoreOptions(visualizeCmd)
addDatabaseOptions(visualizeCmd)
addWorkspaceScopeOptions(visualizeCmd)
addAgentInstructions(visualizeCmd,
    `
🤖 AI AGENT INSTRUCTIONS:
- ALWAYS use \`--out\` to write massive Mermaid diagrams to a file instead of raw stdout.`
)
visualizeCmd.action(withValidation(() => import('./schemas.js').then((m) => m.visualizeOptionsSchema), lazyAction(async () => (await import('./commands/visualize.js')).visualizeAction)))

const analyticsCmd = program
    .command('analytics')
    .description('Database analytics and insights')
addAgentInstructions(analyticsCmd,
    `
🤖 AI AGENT INSTRUCTIONS:
- Analytics commands return massive JSON objects optimized for automated consumption.`
)

const analyticsStatsCmd = analyticsCmd.command('stats').description('Get basic database statistics')
withGroup(analyticsStatsCmd, 'Command Options', (cmd: Command) => {
    cmd.option('--team', 'Get stats for team database')
})
addOutputOptions(analyticsStatsCmd)
addCoreOptions(analyticsStatsCmd)
addDatabaseOptions(analyticsStatsCmd)
addWorkspaceScopeOptions(analyticsStatsCmd)
analyticsStatsCmd.action(withValidation(() => import('./schemas.js').then((m) => m.analyticsOptionsSchema), lazyAction(async () => (await import('./commands/analytics.js')).analyticsStatsAction)))

const analyticsInsightsCmd = analyticsCmd.command('insights').description('Get cross-project insights')
withGroup(analyticsInsightsCmd, 'Command Options', (cmd: Command) => {
    cmd.option('--team', 'Get insights for team database')
})
addOutputOptions(analyticsInsightsCmd)
addCoreOptions(analyticsInsightsCmd)
addDatabaseOptions(analyticsInsightsCmd)
addWorkspaceScopeOptions(analyticsInsightsCmd)
analyticsInsightsCmd.action(withValidation(() => import('./schemas.js').then((m) => m.analyticsOptionsSchema), lazyAction(async () => (await import('./commands/analytics.js')).analyticsInsightsAction)))

const sessionCmd = program
    .command('session [args...]')
    .description('Search for session summaries (Alias for search "session summary")')
withGroup(sessionCmd, 'Command Options', (cmd: Command) => {
    cmd
        .option('-q, --query <string>', 'Additional session search terms')
        .option('--term <string>', 'Additional session search terms (alias)')
        .option('--keyword <string>', 'Additional session search terms (alias)')
        .option('--mode <mode>', 'Search mode: auto, fts, semantic, hybrid', 'auto')
        .option('--limit <number>', 'Maximum number of results to return', '50')
        .option('--team', 'Search team database')
})
addOutputOptions(sessionCmd)
addCoreOptions(sessionCmd)
addDatabaseOptions(sessionCmd)
addWorkspaceScopeOptions(sessionCmd)
addAgentInstructions(sessionCmd,
    `
🤖 AI AGENT INSTRUCTIONS:
- This is a convenience alias. It behaves exactly like the 'search' command, but prepends 'session ' to your query if arguments are provided, or defaults to 'session summary'.`
)
sessionCmd.action(withValidation(() => import('./schemas.js').then((m) => m.searchOptionsSchema), async (args: string[], options: ReturnType<typeof cliSchemas.searchOptionsSchema.parse>, command: Command) => {
    const { query: optQuery, term, keyword, ...rest } = options;
    const extra = [optQuery, term, keyword].find((v) => v !== undefined && v.trim() !== '')?.trim();
    const cleanedArgs = args.map((a) => a.trim()).filter((a) => a !== '');
    const terms = [...cleanedArgs, ...(extra !== undefined ? [extra] : [])];
    const query = terms.length > 0 ? "session " + terms.join(" ") : "session summary";
    const { searchAction } = await import('./commands/search.js');
    await searchAction(query, rest, command);
}))

// [INVARIANT] normalizeCliArgv must run after subcommand registration; the commit action closure reads the reassigned normalizedArgv to forward raw flags verbatim.
let normalizedArgv: string[] = process.argv
program
    .command('commit [args...]')
    .description('Stage files, enforce commit safety/trailers, and optionally record a Memory Journal entry')
    .allowUnknownOption(true)
    .allowExcessArguments(true)
    .helpOption(false)
    .action(async (commitArgs: string[]) => {
        const { main } = await import('../vendor/commit/commit.js')
        await main(extractCommitForwardArgs(normalizedArgv.slice(2), program, commitArgs))
    })

normalizedArgv = normalizeCliArgv(process.argv, program)

void program.parseAsync(normalizedArgv).catch((err: unknown) => {
    process.stderr.write(`${colorizeStderrError('Error:')} ${formatCliError(err)}\n`)
    process.exitCode = 1
})
