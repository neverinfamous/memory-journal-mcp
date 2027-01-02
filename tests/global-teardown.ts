import fs from 'node:fs'
import path from 'node:path'

export function teardown(): void {
    try {
        const backupsDir = path.resolve(process.cwd(), 'backups')
        const backupsStat = fs.lstatSync(backupsDir, { throwIfNoEntry: false })
        if (backupsStat !== undefined && !backupsStat.isSymbolicLink() && backupsStat.isDirectory()) {
            fs.rmSync(backupsDir, { recursive: true, force: true })
        }

        const edgeCasesDir = path.resolve(process.cwd(), 'test-backup-edge-cases')
        const edgeStat = fs.lstatSync(edgeCasesDir, { throwIfNoEntry: false })
        if (edgeStat !== undefined && !edgeStat.isSymbolicLink() && edgeStat.isDirectory()) {
            fs.rmSync(edgeCasesDir, { recursive: true, force: true })
        }

        // Clean up root test databases that tests failed to clean up (e.g., due to missing db.close())
        const files = fs.readdirSync(process.cwd())
        for (const file of files) {
            const isTestDb = file.includes('test') || file.includes('uninit') || file.startsWith('memory_journal.db')
            if (isTestDb && (file.endsWith('.db') || file.endsWith('.db-wal') || file.endsWith('.db-shm'))) {
                try {
                    fs.unlinkSync(path.resolve(process.cwd(), file))
                } catch {
                    // Ignore locked files
                }
            }
        }
    } catch (err: unknown) {
        console.warn(
            'Global teardown cleanup warning:',
            err instanceof Error ? err.message : String(err)
        )
    }
}
