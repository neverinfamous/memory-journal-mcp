import { defineConfig } from '@playwright/test'
import path from 'node:path'

process.env['DISABLE_ISSUE_LOGGING'] ??= 'true'

const rawPlaywrightWorkers = process.env.PLAYWRIGHT_WORKERS
// [INTENT] Default to 3 workers on Windows (4 on Linux/macOS). VECTOR_EAGER_INIT='false' defers
// ONNX model loading (lazy-on-first-use preserved), whereas DISABLE_BUNDLED_SKILLS='true' disables
// shipped bundled skills completely unless overridden per spec, keeping startup contention-free
// while PLAYWRIGHT_WORKERS=1 still overrides.
let WORKERS = process.platform === 'win32' ? 3 : 4
if (rawPlaywrightWorkers !== undefined && rawPlaywrightWorkers.trim() !== '') {
    const trimmedWorkers = rawPlaywrightWorkers.trim()
    const parsedWorkers = Number(trimmedWorkers)
    if (!/^[1-9]\d*$/.test(trimmedWorkers) || !Number.isSafeInteger(parsedWorkers) || parsedWorkers < 1) {
        throw new Error(
            `Invalid PLAYWRIGHT_WORKERS '${rawPlaywrightWorkers}': expected a positive integer.`
        )
    }
    WORKERS = parsedWorkers
}

const createWebServerConfig = (workerIndex: number) => {
    const port = 3105 + workerIndex
    return {
        command: `node dist/cli.js --transport http --port ${port} --db ./.test-output/e2e/test-e2e-worker-${workerIndex}.db`,
        env: {
            ...process.env,
            DISABLE_ISSUE_LOGGING: 'true',
            VECTOR_EAGER_INIT: 'false',
            DISABLE_BUNDLED_SKILLS: 'true',
            MCP_RATE_LIMIT_MAX: '1000',
            TEAM_DB_PATH: `./.test-output/e2e/test-e2e-team-worker-${workerIndex}.db`,
            TEAM_AUTHOR: 'Alice',
            DEFAULT_PROJECT_NUMBER: '1',
            ALLOWED_IO_ROOTS: process.cwd(),
            METRICS_EXPORT: 'prometheus',
            MEMORY_JOURNAL_CONFIG: path.join(process.cwd(), 'tests', 'e2e', 'empty-config.json'),
            // [INTENT] Staleness checks refuse a workspace that has no registered repository path.
            PROJECT_REGISTRY: JSON.stringify({
                default: { path: process.cwd(), project_number: 1 },
            }),
        },
        url: `http://localhost:${port}/health`,
        reuseExistingServer: process.env.PW_REUSE_SERVER === 'true',
        timeout: 120000,
        stdout: 'pipe' as const,
        stderr: 'pipe' as const,
    }
}

export default defineConfig({
    testDir: './tests/e2e',
    globalTeardown: './tests/e2e/global-teardown.ts',
    timeout: 90000,
    outputDir: '.test-output/playwright',
    // [INTENT] Run spec files in parallel across workers while keeping tests within a file
    // on the same worker by default so `beforeAll` server spawns execute once per describe
    // instead of duplicating across workers. Specs with independent per-test servers opt into
    // `test.describe.configure({ mode: 'parallel' })` explicitly.
    fullyParallel: false,
    forbidOnly: !!process.env.CI,
    retries: process.env.CI ? 2 : 0,
    workers: WORKERS,
    reporter: [['list'], ['json', { outputFile: '.test-output/playwright-results.json' }]],
    use: {
        trace: 'on-first-retry',
        actionTimeout: 0,
    },
    projects: [
        {
            name: 'api',
            use: {
                baseURL: 'http://localhost:3105',
            },
        },
    ],
    webServer: Array.from({ length: WORKERS }, (_, i) => createWebServerConfig(i)),
})
