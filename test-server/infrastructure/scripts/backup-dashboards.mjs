/**
 * Backup Datadog dashboards for memory-journal-mcp via the `pup` CLI.
 * Strips Datadog API metadata so exported definitions remain portable.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const configDir = join(__dirname, '..', 'config');

// Require target Datadog dashboard IDs via environment variables so personal IDs are never
// committed to the public repository.
const DASHBOARDS = [
    { envVar: 'DD_DASHBOARD_ID_OVERVIEW', id: process.env.DD_DASHBOARD_ID_OVERVIEW?.trim() ?? '', file: 'datadog-dashboard.json' },
    { envVar: 'DD_DASHBOARD_ID_AI', id: process.env.DD_DASHBOARD_ID_AI?.trim() ?? '', file: 'datadog-ai-dashboard.json' },
];

const DASHBOARD_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

const missingEnvVars = DASHBOARDS.filter((d) => !d.id).map((d) => d.envVar);
if (missingEnvVars.length > 0) {
    console.error(`Error: Missing required dashboard ID environment variable(s): ${missingEnvVars.join(', ')}`);
    process.exit(1);
}
const invalidEnvVars = DASHBOARDS.filter((d) => !DASHBOARD_ID_RE.test(d.id)).map((d) => d.envVar);
if (invalidEnvVars.length > 0) {
    console.error(`Error: Invalid dashboard ID format in: ${invalidEnvVars.join(', ')}`);
    process.exit(1);
}

const METADATA_KEYS = new Set([
    'id',
    'url',
    'author_handle',
    'author_name',
    'created_at',
    'modified_at',
    'deleted_at',
]);

function stripWidgetIds(widgets) {
    if (!Array.isArray(widgets)) return widgets;
    return widgets.map((widget) => {
        if (!widget || typeof widget !== 'object' || Array.isArray(widget)) {
            return widget;
        }
        const cleanWidget = {};
        for (const [key, value] of Object.entries(widget)) {
            if (key === 'id') continue;
            if (key === 'definition' && value && typeof value === 'object' && !Array.isArray(value) && Array.isArray(value.widgets)) {
                cleanWidget[key] = { ...value, widgets: stripWidgetIds(value.widgets) };
            } else {
                cleanWidget[key] = value;
            }
        }
        return cleanWidget;
    });
}

function stripMetadata(rawJson) {
    const parsed = JSON.parse(rawJson);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('Unexpected dashboard payload from pup dashboards get');
    }
    const clean = {};
    for (const [key, value] of Object.entries(parsed)) {
        if (METADATA_KEYS.has(key)) continue;
        if (key === 'pause_auto_refresh' && value === null) continue;
        clean[key] = key === 'widgets' ? stripWidgetIds(value) : value;
    }
    return JSON.stringify(clean, null, 2) + '\n';
}

let updatedCount = 0;

for (const dashboard of DASHBOARDS) {
    console.log(`Downloading dashboard ${dashboard.file} (${dashboard.envVar})...`);
    try {
        const raw = execFileSync(
            'pup',
            ['dashboards', 'get', dashboard.id, '--read-only', '-o', 'json'],
            { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'inherit'], timeout: 30_000 }
        );
        const formatted = stripMetadata(raw);
        const dest = join(configDir, dashboard.file);
        const previous = existsSync(dest) ? readFileSync(dest, 'utf-8') : null;
        if (previous === formatted) {
            console.log(`  -> Unchanged (${dashboard.file}).`);
        } else {
            writeFileSync(dest, formatted, 'utf-8');
            updatedCount++;
            console.log(`  -> Saved portable definition to ${dest}`);
        }
    } catch (error) {
        const rawMsg = error instanceof Error ? error.message : String(error);
        const msg = rawMsg.replaceAll(dashboard.id, '[REDACTED_DASHBOARD_ID]');
        console.error(`  -> Failed to download ${dashboard.file}: ${msg}`);
        process.exit(1);
    }
}

console.log(`Dashboard backup complete (${updatedCount} updated).`);
