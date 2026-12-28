const BACKUP_CREATE_METHODS: ReadonlySet<string> = new Set([
    'backup_journal',
    'backupJournal',
    'team_backup',
    'teamBackup',
])
const BACKUP_LIST_METHODS: ReadonlySet<string> = new Set([
    'list_backups',
    'listBackups',
    'team_list_backups',
    'teamListBackups',
])
const BACKUP_RESTORE_METHODS: ReadonlySet<string> = new Set([
    'restore_backup',
    'restoreBackup',
    'team_restore_backup',
    'teamRestoreBackup',
])
const BACKUP_CLEANUP_METHODS: ReadonlySet<string> = new Set([
    'cleanup_backups',
    'cleanupBackups',
    'team_cleanup_backups',
    'teamCleanupBackups',
])

const BACKUP_NAME_ALIASES = ['description', 'message', 'text', 'path', 'q', 'keep', 'mode'] as const
const BACKUP_RESTORE_ALIASES = ['path', 'file', 'text', 'message', 'description', 'q', 'keep', 'mode'] as const
const BACKUP_CLEANUP_ALIASES = ['keep', 'limit', 'q', 'mode', 'text', 'message', 'description', 'path'] as const

// [INVARIANT] Leaves subsequent defined aliases intact after the first promotion (deleting only undefined aliases) so strict handler validation fails closed on conflicts.
function promoteFirstBackupAlias(
    obj: Record<string, unknown>,
    aliases: readonly string[],
    canonicalKey: string
): void {
    if (obj[canonicalKey] !== undefined) return
    for (const k of aliases) {
        const val = obj[k]
        if (val !== undefined && obj[canonicalKey] === undefined) {
            obj[canonicalKey] = val
            Reflect.deleteProperty(obj, k)
        } else if (val === undefined) {
            Reflect.deleteProperty(obj, k)
        }
    }
}

export function applyBackupInterceptions(
    methodName: string,
    rawObj: Record<string, unknown>,
    alreadyCloned: boolean
): { obj: Record<string, unknown> } | { error: Record<string, unknown> } {
    const obj = alreadyCloned ? rawObj : { ...rawObj }

    if (BACKUP_CREATE_METHODS.has(methodName)) {
        promoteFirstBackupAlias(obj, BACKUP_NAME_ALIASES, 'name')
    }

    if (BACKUP_LIST_METHODS.has(methodName)) {
        if (
            obj['q'] !== undefined ||
            obj['query'] !== undefined ||
            obj['search'] !== undefined ||
            obj['text'] !== undefined ||
            obj['message'] !== undefined ||
            obj['description'] !== undefined ||
            obj['path'] !== undefined ||
            obj['keep'] !== undefined ||
            obj['mode'] !== undefined
        ) {
            return {
                error: {
                    success: false,
                    error: `${methodName} does not support search queries or other parameters. It lists all available backups.`,
                    code: 'VALIDATION_ERROR',
                    category: 'validation',
                    suggestion: 'Remove these parameters.',
                    recoverable: true,
                },
            }
        }
        if (obj['limit'] !== undefined) {
            return {
                error: {
                    success: false,
                    error: `${methodName} does not support a limit parameter.`,
                    code: 'VALIDATION_ERROR',
                    category: 'validation',
                    suggestion: 'Remove the limit parameter.',
                    recoverable: true,
                },
            }
        }
    }

    if (BACKUP_RESTORE_METHODS.has(methodName)) {
        promoteFirstBackupAlias(obj, BACKUP_RESTORE_ALIASES, 'filename')
    }

    if (BACKUP_CLEANUP_METHODS.has(methodName)) {
        promoteFirstBackupAlias(obj, BACKUP_CLEANUP_ALIASES, 'keep_count')
    }

    return { obj }
}
