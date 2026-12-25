import { DatabaseAdapter } from '../src/database/sqlite-adapter/index.js'
import { getPrompt } from '../src/handlers/prompts/index.js'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

async function main(): Promise<void> {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mj-print-summary-'))
    const dbPath = path.join(tmpDir, 'summary.db')
    const db = new DatabaseAdapter(dbPath)

    try {
        await db.initialize()
        const result = await getPrompt('session-summary', {}, db)
        console.log(result.messages[0]?.content.text ?? '')
    } finally {
        db.close()
        fs.rmSync(tmpDir, { recursive: true, force: true })
    }
}

main().catch((error: unknown) => {
    console.error(error)
    process.exit(1)
})
