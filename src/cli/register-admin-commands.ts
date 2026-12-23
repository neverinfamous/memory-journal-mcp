/**
 * [BOUNDARY] Registration for the `project` and `admin` command groups.
 */

import type { Command } from 'commander'
import { addAgentInstructions, withGroup, withValidation } from './program.js'
import {
    addCoreOptions,
    addDatabaseOptions,
    addAuditOptions,
    addPruningOptions,
    addWorkspaceScopeOptions,
    addOutputOptions,
    addPlainTextOutputOptions,
} from './option-groups.js'
import { lazyAction } from './lazy-action.js'

export function registerProjectCommands(program: Command): void {
    const projectCmd = program
        .command('project')
        .description('Manage projects in the memory-journal-mcp global registry')

    const projectListCmd = projectCmd
        .command('list')
        .description('List all registered projects')
    addCoreOptions(projectListCmd)
    addPlainTextOutputOptions(projectListCmd)
    projectListCmd.action(
        withValidation(
            () => import('./schemas.js').then((m) => m.projectListOptionsSchema),
            lazyAction(async () => (await import('./commands/project.js')).projectListAction)
        )
    )

    const projectCreateCmd = projectCmd
        .command('create <name>')
        .description('Register a new project in the global registry')
    withGroup(projectCreateCmd, 'Command Options', (cmd: Command) => {
        cmd
            .option('--path <path>', 'Absolute path to the local repository (required)')
            .option('--number <number>', 'GitHub Project number (optional)')
            .option('--skip-init', 'Skip automated database initialization entry')
    })
    addCoreOptions(projectCreateCmd)
    addDatabaseOptions(projectCreateCmd)
    addPlainTextOutputOptions(projectCreateCmd)
    addAgentInstructions(projectCreateCmd,
        `
🤖 AI AGENT INSTRUCTIONS:
- Run this command first when initializing a new codebase.
- The command will AUTOMATICALLY initialize the project in the database when --number <n> is provided (and --skip-init is omitted). You no longer need to run a secondary 'entry create' command in that case.`
    )
    projectCreateCmd.action(
        withValidation(
            () => import('./schemas.js').then((m) => m.projectCreateOptionsSchema),
            lazyAction(async () => (await import('./commands/project.js')).projectCreateAction)
        )
    )

    const projectUpdateCmd = projectCmd
        .command('update <name>')
        .description('Update an existing project in the registry')
    withGroup(projectUpdateCmd, 'Command Options', (cmd: Command) => {
        cmd
            .option('--path <path>', 'New absolute path to the local repository')
            .option('--number <number>', 'New GitHub Project number')
            .option('--rename <name>', 'Rename the project key (fails if the new key already exists)')
    })
    addPlainTextOutputOptions(projectUpdateCmd)
    addCoreOptions(projectUpdateCmd)
    projectUpdateCmd.action(
        withValidation(
            () => import('./schemas.js').then((m) => m.projectUpdateOptionsSchema),
            lazyAction(async () => (await import('./commands/project.js')).projectUpdateAction)
        )
    )

    const projectDeleteCmd = projectCmd
        .command('delete <name>')
        .alias('remove')
        .description('Remove a project from the global registry')
    addPlainTextOutputOptions(projectDeleteCmd)
    addCoreOptions(projectDeleteCmd)
    projectDeleteCmd.action(
        withValidation(
            () => import('./schemas.js').then((m) => m.projectDeleteOptionsSchema),
            lazyAction(async () => (await import('./commands/project.js')).projectDeleteAction)
        )
    )
}

function registerAdminStorageCommands(adminCmd: Command): void {
    const backupCmd = adminCmd
        .command('backup')
        .description('Export the database to a timestamped backup file')
    withGroup(backupCmd, 'Command Options', (cmd: Command) => {
        cmd.option('--dest <path>', 'Destination path or filename for the backup')
    })
    addOutputOptions(backupCmd)
    addCoreOptions(backupCmd)
    addDatabaseOptions(backupCmd)
    addAgentInstructions(backupCmd,
        `
🤖 AI AGENT INSTRUCTIONS:
- If \`--dest\` is omitted, a timestamped backup will be created in the backups directory.`
    )
    backupCmd.action(
        withValidation(
            () => import('./schemas.js').then((m) => m.adminBackupOptionsSchema),
            lazyAction(async () => (await import('./commands/admin.js')).backupAction)
        )
    )

    const restoreCmd = adminCmd
        .command('restore <file>')
        .description('Restore the database from a backup file')
    addOutputOptions(restoreCmd)
    addCoreOptions(restoreCmd)
    addDatabaseOptions(restoreCmd)
    addAgentInstructions(restoreCmd,
        `
🤖 AI AGENT INSTRUCTIONS:
- This will overwrite the CURRENT database. ALWAYS take a backup before running restore.`
    )
    restoreCmd.action(
        withValidation(
            () => import('./schemas.js').then((m) => m.adminRestoreOptionsSchema),
            lazyAction(async () => (await import('./commands/admin.js')).restoreAction)
        )
    )

    const vacuumCmd = adminCmd
        .command('vacuum')
        .description('Optimize database query planner and flush WAL')
    addOutputOptions(vacuumCmd)
    addCoreOptions(vacuumCmd)
    addDatabaseOptions(vacuumCmd)
    vacuumCmd.action(
        withValidation(
            () => import('./schemas.js').then((m) => m.adminVacuumOptionsSchema),
            lazyAction(async () => (await import('./commands/admin.js')).vacuumAction)
        )
    )
}

function registerAdminMaintenanceCommands(adminCmd: Command): void {
    const pruneCmd = adminCmd.command('prune').description('Run autonomous database pruning')
    withGroup(pruneCmd, 'Command Options', (cmd: Command) => {
        cmd
            .option('--dry-run', 'Log candidates without modifying the database')
            .option('--exclude-tags <tags>', 'Comma-separated tags to exclude')
            .option('--importance-threshold <n>', 'Importance score below which entries are prunable')
            .option('--all-workspaces', 'Explicitly confirm pruning across all workspaces when using --workspace "*"')
    })
    addOutputOptions(pruneCmd)
    addCoreOptions(pruneCmd)
    addDatabaseOptions(pruneCmd)
    addWorkspaceScopeOptions(pruneCmd)
    addPruningOptions(pruneCmd)
    addAgentInstructions(pruneCmd,
        `
🤖 AI AGENT INSTRUCTIONS:
- ALWAYS run with \`--dry-run\` first to verify what will be pruned.`
    )
    pruneCmd.action(
        withValidation(
            () => import('./schemas.js').then((m) => m.adminPruneOptionsSchema),
            lazyAction(async () => (await import('./commands/admin.js')).pruneAction)
        )
    )

    const auditCmd = adminCmd
        .command('audit')
        .description('Search operational telemetry audit logs')
    withGroup(auditCmd, 'Command Options', (cmd: Command) => {
        cmd
            .option('--limit <number>', 'Maximum number of results to return')
            .option('--tool <string>', 'Filter by tool name')
            .option('--user <string>', 'Filter by user')
            .option('--category <string>', 'Filter by category (read|write|admin|team|audit)')
            .option('--status <string>', 'Filter by status (success|error)')
    })
    addOutputOptions(auditCmd)
    addCoreOptions(auditCmd)
    addAuditOptions(auditCmd)
    auditCmd.action(
        withValidation(
            () => import('./schemas.js').then((m) => m.adminAuditSearchOptionsSchema),
            lazyAction(async () => (await import('./commands/admin.js')).auditAction)
        )
    )

    const rebuildIndexCmd = adminCmd
        .command('rebuild-index')
        .description('Rebuild semantic search vector index')
    withGroup(rebuildIndexCmd, 'Command Options', (cmd: Command) => {
        cmd
            .option('--team', 'Rebuild index for team database')
            .option(
                '--all-workspaces',
                'Rebuild across all workspaces (required for unscoped v1->v2 vector format upgrades)'
            )
    })
    addOutputOptions(rebuildIndexCmd)
    addCoreOptions(rebuildIndexCmd)
    addDatabaseOptions(rebuildIndexCmd)
    addWorkspaceScopeOptions(rebuildIndexCmd)
    rebuildIndexCmd.action(
        withValidation(
            () => import('./schemas.js').then((m) => m.adminRebuildIndexOptionsSchema),
            lazyAction(async () => (await import('./commands/admin.js')).rebuildIndexAction)
        )
    )
}

function registerAdminRepoMapCommand(adminCmd: Command): void {
    const repoMapCmd = adminCmd
        .command('repo-map')
        .description('Render a live repository map (mirrors memory://repo-map/{+repo})')
    withGroup(repoMapCmd, 'Command Options', (cmd: Command) => {
        cmd
            .option('--repo <name>', 'Registered repository/workspace name')
            .option('--path <subpath>', 'Relative subdirectory inside the repository')
            .option('--depth <n>', 'Directory traversal depth (1-4, default 2)')
            .option('--max-entries <n>', 'Maximum rendered tree rows (1-250, default 120)')
            .option('--git', 'Include single-pass git recency overlay (default)')
            .option('--no-git', 'Skip git recency overlay')
            .option('--anchors', 'Include SQLite entry_anchors overlay (default)')
            .option('--no-anchors', 'Skip SQLite entry_anchors overlay')
    })
    addPlainTextOutputOptions(repoMapCmd)
    addCoreOptions(repoMapCmd)
    addDatabaseOptions(repoMapCmd)
    addWorkspaceScopeOptions(repoMapCmd)
    repoMapCmd.action(
        withValidation(
            () => import('./schemas.js').then((m) => m.adminRepoMapOptionsSchema),
            lazyAction(async () => (await import('./commands/admin-repo-map.js')).repoMapAction)
        )
    )
}

export function registerAdminCommands(program: Command): void {
    const adminCmd = program.command('admin').description('Database administration utilities')
    addAgentInstructions(adminCmd,
        `
🤖 AI AGENT INSTRUCTIONS:
- These are dangerous administrative utilities. ALWAYS verify the target database before executing.`
    )
    registerAdminStorageCommands(adminCmd)
    registerAdminMaintenanceCommands(adminCmd)
    registerAdminRepoMapCommand(adminCmd)
}
