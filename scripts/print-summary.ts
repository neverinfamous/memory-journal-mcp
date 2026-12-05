import { DatabaseAdapter } from '../src/database/sqlite-adapter/index.js'
import { getPrompt } from '../src/handlers/prompts/index.js'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

async function main(): Promise<void> {
    const dbPath = path.join(os.tmpdir(), `mj-print-summary-${String(process.pid)}-${String(Date.now())}.db`)
    // Open a temporary disposable database
    const db = new DatabaseAdapter(dbPath)

    try {
        await db.initialize()
        const result = await getPrompt('session-summary', {}, db)
        console.log(result.messages[0]?.content.text ?? '')
    } finally {
        db.close()
        if (fs.existsSync(dbPath)) fs.unlinkSync(dbPath)
        if (fs.existsSync(`${dbPath}-shm`)) fs.unlinkSync(`${dbPath}-shm`)
        if (fs.existsSync(`${dbPath}-wal`)) fs.unlinkSync(`${dbPath}-wal`)
    }
}

main().catch((error: unknown) => {
    console.error(error)
    process.exit(1)
})
