/**
 * Upload portable Datadog dashboards for memory-journal-mcp via the `pup` CLI.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const configDir = join(__dirname, '..', 'config');

// Prefer explicit environment variables; fall back to in-memory title-based discovery via
// `pup --read-only dashboards list` so personal IDs are never committed to the repository.
const DASHBOARDS = [
    { envVar: 'DD_DASHBOARD_ID_OVERVIEW', id: process.env.DD_DASHBOARD_ID_OVERVIEW?.trim() ?? '', file: 'datadog-dashboard.json' },
    { envVar: 'DD_DASHBOARD_ID_AI', id: process.env.DD_DASHBOARD_ID_AI?.trim() ?? '', file: 'datadog-ai-dashboard.json' },
];

const DASHBOARD_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

function resolveDashboardIds(dashboards, dir) {
    const needsDiscovery = dashboards.some((d) => !d.id);
    let liveDashboards = null;
    if (needsDiscovery) {
        try {
            const rawList = execFileSync(
                'pup',
                ['--read-only', 'dashboards', 'list', '-o', 'json'],
                { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'inherit'], timeout: 30_000, maxBuffer: 20 * 1024 * 1024 }
            );
            const parsed = JSON.parse(rawList);
            liveDashboards = Array.isArray(parsed?.dashboards) ? parsed.dashboards : [];
        } catch (error) {
            const msg = error instanceof Error ? error.message : String(error);
            console.error(`Error: Failed to discover Datadog dashboard IDs via pup: ${msg}`);
            process.exit(1);
        }
    }

    for (const dashboard of dashboards) {
        const sourceFile = join(dir, dashboard.file);
        if (!existsSync(sourceFile)) {
            console.error(`Error: Dashboard file not found: ${sourceFile}`);
            process.exit(1);
        }
        if (!dashboard.id) {
            const localJson = JSON.parse(readFileSync(sourceFile, 'utf-8'));
            const localTitle = typeof localJson?.title === 'string' ? localJson.title.trim() : '';
            if (!localTitle) {
                console.error(`Error: Missing title in ${dashboard.file}; set ${dashboard.envVar} explicitly.`);
                process.exit(1);
            }
            const matches = liveDashboards.filter((entry) => entry?.title === localTitle);
            if (matches.length !== 1) {
                const reason = matches.length === 0 ? 'No matching live dashboard' : `Ambiguous (${matches.length}) live dashboards`;
                console.error(`Error: ${reason} for ${dashboard.file} ("${localTitle}"); set ${dashboard.envVar} explicitly.`);
                process.exit(1);
            }
            dashboard.id = typeof matches[0]?.id === 'string' ? matches[0].id.trim() : '';
        }
        if (!DASHBOARD_ID_RE.test(dashboard.id)) {
            console.error(`Error: Invalid dashboard ID format for ${dashboard.envVar}`);
            process.exit(1);
        }
    }
}

resolveDashboardIds(DASHBOARDS, configDir);

for (const dashboard of DASHBOARDS) {
    const sourceFile = join(configDir, dashboard.file);

    console.log(`Uploading dashboard ${dashboard.file} (${dashboard.envVar})...`);
    try {
        execFileSync(
            'pup',
            ['dashboards', 'update', dashboard.id, '--file', sourceFile, '-y'],
            { stdio: ['ignore', 'pipe', 'inherit'], timeout: 30_000 }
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
