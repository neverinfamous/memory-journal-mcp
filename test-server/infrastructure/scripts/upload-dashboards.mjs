/**
 * Upload portable Datadog dashboards for memory-journal-mcp via the `pup` CLI.
 */
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const configDir = join(__dirname, '..', 'config');

// Require target Datadog dashboard IDs via environment variables so personal IDs are never
// committed to the public repository (create dashboards first, then update by ID).
const DASHBOARDS = [
    { envVar: 'DD_DASHBOARD_ID_OVERVIEW', id: process.env.DD_DASHBOARD_ID_OVERVIEW?.trim() ?? '', file: 'datadog-dashboard.json' },
    { envVar: 'DD_DASHBOARD_ID_AI', id: process.env.DD_DASHBOARD_ID_AI?.trim() ?? '', file: 'datadog-ai-dashboard.json' },
];

const missingEnvVars = DASHBOARDS.filter((d) => !d.id).map((d) => d.envVar);
if (missingEnvVars.length > 0) {
    console.error(`Error: Missing required dashboard ID environment variable(s): ${missingEnvVars.join(', ')}`);
    process.exit(1);
}

const DASHBOARD_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
for (const dashboard of DASHBOARDS) {
    if (!DASHBOARD_ID_RE.test(dashboard.id)) {
        console.error(`Error: Invalid dashboard ID format for ${dashboard.envVar}`);
        process.exit(1);
    }
}

for (const dashboard of DASHBOARDS) {
    const sourceFile = join(configDir, dashboard.file);
    if (!existsSync(sourceFile)) {
        console.error(`Error: Dashboard file not found: ${sourceFile}`);
        process.exit(1);
    }

    console.log(`Uploading dashboard ${dashboard.file} (${dashboard.envVar})...`);
    try {
        execFileSync(
            'pup',
            ['dashboards', 'update', dashboard.id, '--file', sourceFile, '-y'],
            { stdio: 'inherit', timeout: 30_000 }
        );
        console.log('  -> Successfully uploaded.');
    } catch (error) {
        const rawMsg = error instanceof Error ? error.message : String(error);
        const msg = rawMsg.replaceAll(dashboard.id, '[REDACTED_DASHBOARD_ID]');
        console.error(`  -> Failed to upload ${dashboard.file}: ${msg}`);
        process.exit(1);
    }
}

console.log('Dashboard upload complete.');
