import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'

const ROOT_DIR = path.dirname(fileURLToPath(import.meta.url))
const TESTS_DIR = path.join(ROOT_DIR, 'tests')
const CHDIR_PATTERN = /\bprocess\.chdir\b/
const ISOLATION_PATTERN = /\bvi\.(?:mock|doMock|resetModules|stubGlobal|stubEnv)\b/

const rawMaxWorkers = process.env['VITEST_MAX_WORKERS']?.trim() ?? ''
const parsedMaxWorkers = /^[1-9]\d*$/.test(rawMaxWorkers) ? Number(rawMaxWorkers) : Number.NaN
const defaultMaxWorkers =
    Number.isSafeInteger(parsedMaxWorkers) && parsedMaxWorkers > 0
        ? parsedMaxWorkers
        : Math.min(4, Math.max(2, Math.floor(os.cpus().length / 2)))

/**
 * Files free of module mocks/env-writes that still mutate shared module singletons
 * across tests and therefore require worker isolation.
 */
const EXTRA_ISOLATED_TESTS: readonly string[] = []

function collectIsolatedTestFiles(dir: string): { threadIsolated: string[]; chdirIsolated: string[] } {
    const threadIsolated: string[] = []
    const chdirIsolated: string[] = []
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.isSymbolicLink()) continue
        const fullPath = path.join(dir, entry.name)
        if (entry.isDirectory()) {
            const nested = collectIsolatedTestFiles(fullPath)
            threadIsolated.push(...nested.threadIsolated)
            chdirIsolated.push(...nested.chdirIsolated)
        } else if (entry.isFile() && entry.name.endsWith('.test.ts')) {
            const content = fs.readFileSync(fullPath, 'utf8')
            const relPath = path.relative(ROOT_DIR, fullPath).replaceAll('\\', '/')
            if (CHDIR_PATTERN.test(content)) {
                chdirIsolated.push(relPath)
            } else if (ISOLATION_PATTERN.test(content)) {
                threadIsolated.push(relPath)
            }
        }
    }
    return { threadIsolated, chdirIsolated }
}

const collectedIsolation = collectIsolatedTestFiles(TESTS_DIR)
const chdirTestFiles = Array.from(new Set(collectedIsolation.chdirIsolated)).sort()
const chdirSet = new Set(chdirTestFiles)
const isolatedThreadTestFiles = Array.from(
    new Set([...collectedIsolation.threadIsolated, ...EXTRA_ISOLATED_TESTS])
)
    .filter((f) => !chdirSet.has(f))
    .sort()

export default defineConfig({
    test: {
        globals: true,
        environment: 'node',
        env: {
            TEAM_AUTHOR: 'test-author',
            DB_PATH: ':memory:',
            TEAM_DB_PATH: ':memory:',
            DISABLE_ISSUE_LOGGING: 'true',
            LOG_LEVEL: 'error',
            DB_ENCRYPTION_KEY: '',
            MJ_DB_ENCRYPTION_KEY: '',
        },
        globalSetup: ['./tests/global-teardown.ts'],
        coverage: {
            provider: 'v8',
            reporter: ['text-summary', 'json-summary'],
            reportsDirectory: '.test-output/coverage',
            include: ['src/**/*.ts'],
            exclude: [
                'src/index.ts',
                'src/**/index.ts',
                'src/handlers/tools/error-fields-mixin.ts',
                'src/types/**',
                'src/**/types.ts',
                'src/database/core/interfaces.ts',
                'src/vendor/**',
            ],
        },
        hookTimeout: 30000,
        testTimeout: 30000,
        teardownTimeout: 10000,
        pool: 'threads',
        fileParallelism: true,
        maxWorkers: defaultMaxWorkers,
        projects: [
            ...(chdirTestFiles.length > 0
                ? [
                      {
                          extends: true,
                          test: {
                              name: 'isolated-forks',
                              // [INVARIANT] process.chdir() throws ERR_WORKER_UNSUPPORTED_OPERATION in worker_threads; keep chdir tests in forks.
                              pool: 'forks' as const,
                              isolate: true,
                              include: chdirTestFiles,
                              benchmark: { include: [] },
                          },
                      },
                  ]
                : []),
            {
                extends: true,
                test: {
                    name: 'isolated',
                    pool: 'threads',
                    isolate: true,
                    include: isolatedThreadTestFiles,
                    benchmark: { include: [] },
                },
            },
            {
                extends: true,
                test: {
                    name: 'unit',
                    isolate: false,
                    setupFiles: ['./tests/vitest-env-reset.ts'],
                    include: ['tests/**/*.test.ts'],
                    exclude: ['**/node_modules/**', '**/dist/**', ...isolatedThreadTestFiles, ...chdirTestFiles],
                    benchmark: { include: [] },
                },
            },
            {
                extends: true,
                test: {
                    name: 'benchmarks',
                    // [BOUNDARY] isolate: true + forks + maxWorkers: 1 prevent worker_threads/vm/SQLite contention across bench files;
                    // suppressExportGetterWarnings silences Vite SSR module-runner getter notices.
                    isolate: true,
                    pool: 'forks' as const,
                    fileParallelism: false,
                    maxWorkers: 1,
                    testTimeout: 60_000,
                    include: [],
                    benchmark: {
                        include: ['tests/**/*.bench.ts'],
                        exclude: ['**/dist/**'],
                        reporters: ['default'],
                        suppressExportGetterWarnings: true,
                    },
                },
            },
        ],
    },
})
