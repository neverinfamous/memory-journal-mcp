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
        if (!dashboard.id) {
            const sourceFile = join(dir, dashboard.file);
            if (!existsSync(sourceFile)) {
                console.error(`Error: Dashboard file not found: ${sourceFile}`);
                process.exit(1);
            }
            let rawLocal;
            let localJson;
            try {
                rawLocal = readFileSync(sourceFile, 'utf-8');
                localJson = JSON.parse(rawLocal);
            } catch (error) {
                const msg = error instanceof Error ? error.message : String(error);
                console.error(`Error: Failed to read/parse ${dashboard.file}: ${msg}`);
                process.exit(1);
            }
            dashboard.cachedContent = rawLocal;
            const localTitle = typeof localJson?.title === 'string' ? localJson.title.trim() : '';
            if (!localTitle) {
                console.error(`Error: Missing title in ${dashboard.file}; set ${dashboard.envVar} explicitly.`);
                process.exit(1);
            }
            const matches = liveDashboards.filter(
                (entry) => (typeof entry?.title === 'string' ? entry.title.trim() : '') === localTitle
            );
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

const METADATA_KEYS = new Set([
    'id',
    'url',
    'author_handle',
    'author_name',
    'created_at',
    'modified_at',
    'deleted_at',
    'experience_type',
]);

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function stripWidgetIds(widgets) {
    if (!Array.isArray(widgets)) return widgets;
    return widgets.map((widget) => {
        if (!widget || typeof widget !== 'object' || Array.isArray(widget)) {
            return widget;
        }
        const cleanWidget = Object.create(null);
        for (const [key, value] of Object.entries(widget)) {
            if (key === 'id' || FORBIDDEN_KEYS.has(key)) continue;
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
    const clean = Object.create(null);
    for (const [key, value] of Object.entries(parsed)) {
        if (METADATA_KEYS.has(key) || FORBIDDEN_KEYS.has(key)) continue;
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
            { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 30_000 }
        );
        const formatted = stripMetadata(raw);
        const dest = join(configDir, dashboard.file);
        const previous =
            dashboard.cachedContent !== undefined
                ? dashboard.cachedContent
                : existsSync(dest)
                  ? readFileSync(dest, 'utf-8')
                  : null;
        if (previous === formatted) {
            console.log(`  -> Unchanged (${dashboard.file}).`);
        } else {
            writeFileSync(dest, formatted, 'utf-8');
            updatedCount++;
            console.log(`  -> Saved portable definition to ${dest}`);
        }
    } catch (error) {
        const rawStderr =
            error && typeof error === 'object' && typeof error.stderr === 'string'
                ? error.stderr.trim()
                : '';
        if (rawStderr) {
            console.error(rawStderr.replaceAll(dashboard.id, '[REDACTED_DASHBOARD_ID]'));
        }
        const rawMsg = error instanceof Error ? error.message : String(error);
        const msg = rawMsg.replaceAll(dashboard.id, '[REDACTED_DASHBOARD_ID]');
        console.error(`  -> Failed to download ${dashboard.file}: ${msg}`);
        process.exit(1);
    }
}

console.log(`Dashboard backup complete (${updatedCount} updated).`);
