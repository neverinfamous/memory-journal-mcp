import { execFileSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

function resolveDockerCommand() {
    if (process.platform !== 'win32') {
        return { cmd: 'docker', prefixArgs: [] };
    }
    try {
        execFileSync('docker', ['info'], { stdio: 'pipe', timeout: 5000 });
        return { cmd: 'docker', prefixArgs: [] };
    } catch {
        return { cmd: 'wsl', prefixArgs: ['--exec', 'docker'] };
    }
}

const { cmd: dockerCmd, prefixArgs } = resolveDockerCommand();

const execDocker = (args, ignoreError = false) => {
    try {
        return execFileSync(dockerCmd, [...prefixArgs, ...args], {
            encoding: 'utf-8',
            stdio: 'pipe',
            cwd: REPO_ROOT,
            timeout: 15000,
        });
    } catch (e) {
        if (!ignoreError) {
            console.error(`Error: ${e.message}`);
        }
        return null;
    }
};

function parseExpectedContainers() {
    const jsonRaw = execDocker(['compose', '--profile', '*', 'config', '--format', 'json'], true);
    if (jsonRaw) {
        try {
            const parsed = JSON.parse(jsonRaw);
            if (parsed && typeof parsed === 'object' && parsed.services) {
                return Object.entries(parsed.services)
                    .map(([service, def]) => ({
                        service,
                        containerName: def?.container_name || `mj-${service}`,
                    }))
                    .sort((a, b) => a.service.localeCompare(b.service));
            }
        } catch {
            // Fallback to YAML parse below
        }
    }

    try {
        const yamlContent = fs.readFileSync(path.join(REPO_ROOT, 'docker-compose.yml'), 'utf-8');
        const targets = [];
        let inServices = false;
        let currentService = null;
        let currentContainer = null;

        for (const line of yamlContent.split('\n')) {
            if (line.startsWith('services:')) {
                inServices = true;
                continue;
            }
            if (!inServices) continue;
            if (/^[a-zA-Z]/.test(line)) break;

            const svcMatch = line.match(/^  ([a-zA-Z0-9_-]+):\s*$/);
            if (svcMatch) {
                if (currentService) {
                    targets.push({
                        service: currentService,
                        containerName: currentContainer || `mj-${currentService}`,
                    });
                }
                currentService = svcMatch[1];
                currentContainer = null;
                continue;
            }
            const nameMatch = line.match(/^\s+container_name:\s*([^\s#]+)/);
            if (nameMatch && currentService) {
                currentContainer = nameMatch[1].replace(/^['"]|['"]$/g, '');
            }
        }
        if (currentService) {
            targets.push({
                service: currentService,
                containerName: currentContainer || `mj-${currentService}`,
            });
        }
        if (targets.length === 0) {
            console.error('Failed to parse any services from docker-compose.yml.');
            process.exit(1);
        }
        return targets.sort((a, b) => a.service.localeCompare(b.service));
    } catch {
        console.error('Failed to read docker-compose.yml services.');
        process.exit(1);
    }
}

async function checkHttpEndpoint(label, url, fallbackContainer = null, fallbackArgs = []) {
    // [INVARIANT]: Progressive 503 backoff (1s, 2s, 3s = 6s window) covers transient Loki /ready checks without delaying healthy 200 probes.
    const maxAttempts = 4;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        try {
            const res = await fetch(url, { signal: AbortSignal.timeout(4000) });
            await res.body?.cancel().catch(() => {});
            if (res.ok) {
                console.log(`✅ ${label.padEnd(24)} : HTTP ${res.status} (${url})`);
                return { ok: true, usedFallback: false };
            }
            if (res.status === 503 && attempt < maxAttempts) {
                await new Promise((r) => setTimeout(r, attempt * 1000));
                continue;
            }
            console.log(`❌ ${label.padEnd(24)} : HTTP ${res.status} (${url})`);
            return { ok: false, usedFallback: false };
        } catch (err) {
            if (fallbackContainer && fallbackArgs.length > 0) {
                const out = execDocker(['exec', fallbackContainer, ...fallbackArgs], true);
                if (out !== null) {
                    console.log(`✅ ${label.padEnd(24)} : OK via docker exec (${fallbackContainer})`);
                    return { ok: true, usedFallback: true };
                }
            }
            console.log(`❌ ${label.padEnd(24)} : Unreachable (${err instanceof Error ? err.message : String(err)})`);
            return { ok: false, usedFallback: false };
        }
    }
}

const targets = parseExpectedContainers();

console.log('=== Memory Journal Observability Status Check ===\n');
console.log(`Container Status (${targets.length} services):`);
console.log('----------------------------------------');

let allUp = true;

const psOutput = execDocker(['ps', '-a', '--format', '{{.Names}}|{{.State}}|{{.Status}}|{{.Image}}'], false);
if (psOutput === null) {
    console.error('Error: Failed to execute docker ps. Docker daemon might not be running.');
    process.exit(1);
}

const runningContainers = {};
for (const line of psOutput.trim().split('\n')) {
    if (!line.trim()) continue;
    const [name, state, status, image] = line.split('|');
    if (name) {
        runningContainers[name.trim()] = {
            state: (state || '').trim(),
            status: (status || '').trim(),
            image: (image || '').trim(),
        };
    }
}

for (const { service, containerName } of targets) {
    const info = runningContainers[containerName];
    const renameOrphan = Object.keys(runningContainers).find((n) => n.endsWith(`_${containerName}`));

    if (renameOrphan) {
        console.log(
            `⚠️ ${containerName.padEnd(24)} : Stuck rename-prefix container detected (${renameOrphan}) — run recreate-ecosystem.mjs`
        );
        allUp = false;
        continue;
    }

    if (info) {
        let displayStatus = `${info.status} [${info.image}]`;
        let icon = '✅';
        if (info.state !== 'running') {
            if (service === 'datadog-unified') {
                icon = '⚠️';
                displayStatus = `Down (${info.state}) - Expected without DD_API_KEY`;
            } else {
                icon = '❌';
                displayStatus = `Down (${info.state})`;
                allUp = false;
            }
        } else if (info.status.includes('unhealthy')) {
            icon = '❌';
            allUp = false;
        } else if (info.status.includes('health: starting')) {
            icon = '⏳';
            allUp = false;
        }
        console.log(`${icon} ${containerName.padEnd(24)} : ${displayStatus}`);
    } else if (service === 'datadog-unified') {
        console.log(`⚠️ ${containerName.padEnd(24)} : Not Found (Expected without DD_API_KEY)`);
    } else {
        console.log(`❌ ${containerName.padEnd(24)} : Not Found / Offline`);
        allUp = false;
    }
}

console.log('\nHTTP Endpoint & Scrape Target Health:');
console.log('----------------------------------------');
const promStatus = await checkHttpEndpoint(
    'Prometheus (:9091)',
    'http://localhost:9091/-/healthy',
    'mj-prometheus',
    ['wget', '-T', '4', '-qO-', 'http://localhost:9090/-/healthy']
);
const grafStatus = await checkHttpEndpoint(
    'Grafana (:3002)',
    'http://localhost:3002/api/health',
    'mj-grafana',
    ['curl', '-sf', '--max-time', '4', 'http://localhost:3000/api/health']
);
const lokiStatus = await checkHttpEndpoint(
    'Loki (:3102)',
    'http://localhost:3102/ready',
    'mj-prometheus',
    ['wget', '-T', '4', '-qO-', 'http://loki:3100/ready']
);
const lokiQueryStatus = await checkHttpEndpoint(
    'Loki Query (:3102)',
    'http://localhost:3102/loki/api/v1/labels',
    'mj-prometheus',
    ['wget', '-T', '4', '-qO-', 'http://loki:3100/loki/api/v1/labels']
);
if (!promStatus.ok || !grafStatus.ok || !lokiStatus.ok || !lokiQueryStatus.ok) {
    allUp = false;
}

const alloyInfo = runningContainers['mj-alloy'];
if (alloyInfo && alloyInfo.state === 'running') {
    const alloyMetrics = execDocker(
        ['exec', 'mj-prometheus', 'wget', '-T', '4', '-qO-', 'http://alloy:12345/metrics'],
        true
    );
    if (alloyMetrics) {
        const readBytesByPath = new Map();
        const fileBytesByPath = new Map();
        const metricRe = /^(loki_source_file_(?:read|file)_bytes_total)\{([^}]*)\}\s+([^\s]+)$/gm;
        let match;
        while ((match = metricRe.exec(alloyMetrics)) !== null) {
            const [, metricName, labels, rawValue] = match;
            const pathMatch = labels.match(/(?:^|,)path="([^"]+)"/);
            const val = Number(rawValue);
            if (!pathMatch || !Number.isFinite(val)) continue;
            if (metricName === 'loki_source_file_read_bytes_total') {
                readBytesByPath.set(pathMatch[1], val);
            } else {
                fileBytesByPath.set(pathMatch[1], val);
            }
        }
        const loopedPaths = [];
        for (const [filePath, readBytes] of readBytesByPath) {
            const fileBytes = fileBytesByPath.get(filePath);
            // [INVARIANT] On WSL2 9p mounts, read_bytes_total exceeding file_bytes_total indicates Alloy is looping on a rotated inode.
            if (fileBytes !== undefined && readBytes > fileBytes) {
                loopedPaths.push(`${filePath}: read ${readBytes} > size ${fileBytes}`);
            }
        }
        if (loopedPaths.length > 0) {
            console.log(
                `❌ ${'Alloy Tailer'.padEnd(24)} : Rotated-inode 9p loop detected (${loopedPaths.join('; ')}) — run: docker compose up -d --force-recreate alloy loki`
            );
            allUp = false;
        } else if (fileBytesByPath.size > 0) {
            console.log(
                `✅ ${'Alloy Tailer'.padEnd(24)} : ${fileBytesByPath.size} file(s) synced (no 9p re-read loop)`
            );
        }
    } else {
        console.log(
            `⚠️ ${'Alloy Tailer'.padEnd(24)} : Failed to query http://alloy:12345/metrics via mj-prometheus`
        );
        allUp = false;
    }
}

if (promStatus.ok) {
    try {
        let payload = null;
        if (!promStatus.usedFallback) {
            const targetsRes = await fetch('http://localhost:9091/api/v1/targets?state=active', {
                signal: AbortSignal.timeout(4000),
            });
            if (targetsRes.ok) {
                payload = await targetsRes.json();
            } else {
                await targetsRes.body?.cancel().catch(() => {});
                console.log(
                    `⚠️ ${'Prometheus Targets'.padEnd(24)} : HTTP ${targetsRes.status} querying /api/v1/targets`
                );
                allUp = false;
            }
        } else {
            const raw = execDocker(
                ['exec', 'mj-prometheus', 'wget', '-T', '4', '-qO-', 'http://localhost:9090/api/v1/targets?state=active'],
                true
            );
            if (raw) {
                payload = JSON.parse(raw);
            } else {
                console.log(
                    `⚠️ ${'Prometheus Targets'.padEnd(24)} : Failed to query /api/v1/targets via container fallback`
                );
                allUp = false;
            }
        }
        if (payload) {
            const activeTargets = payload?.data?.activeTargets || [];
            const downTargets = activeTargets.filter((t) => t.health !== 'up');
            if (activeTargets.length === 0) {
                console.log(
                    `⚠️ ${'Prometheus Targets'.padEnd(24)} : No active scrape targets configured`
                );
                allUp = false;
            } else if (downTargets.length === 0) {
                console.log(`✅ ${'Prometheus Targets'.padEnd(24)} : ${activeTargets.length} target(s) all UP`);
            } else {
                console.log(
                    `⚠️ ${'Prometheus Targets'.padEnd(24)} : ${downTargets.length}/${activeTargets.length} DOWN (${downTargets.map((t) => t.lastError || t.labels?.job).join('; ')})`
                );
                allUp = false;
            }
        }
    } catch (err) {
        console.log(
            `⚠️ ${'Prometheus Targets'.padEnd(24)} : Failed to query targets (${err instanceof Error ? err.message : String(err)})`
        );
        allUp = false;
    }
}

const ddInfo = runningContainers['mj-datadog-unified'];
if (ddInfo && ddInfo.state === 'running') {
    const ddStatusOut = execDocker(['exec', 'mj-datadog-unified', 'agent', 'status'], true);
    if (ddStatusOut) {
        const lines = ddStatusOut.split(/\r?\n/);
        const errorChecks = lines.filter((l) => l.includes('Instance ID:') && l.includes('[ERROR]'));
        const okChecks = lines.filter((l) => l.includes('Instance ID:') && l.includes('[OK]'));
        if (errorChecks.length > 0) {
            console.log(`❌ ${'Datadog Integrations'.padEnd(24)} : ${errorChecks.length} integration ERROR(s)`);
            for (const errLine of errorChecks) {
                console.log(`   ❌ ${errLine.trim()}`);
            }
            allUp = false;
        } else if (okChecks.length > 0) {
            console.log(`✅ ${'Datadog Integrations'.padEnd(24)} : ${okChecks.length} integration checks all OK`);
        }
    } else {
        console.log(
            `⚠️ ${'Datadog Integrations'.padEnd(24)} : Failed to query mj-datadog-unified agent status`
        );
        allUp = false;
    }
}

console.log('\n========================================');
if (allUp) {
    console.log('🎉 Memory Journal observability stack is fully healthy!');
} else {
    console.log('⚠️ Ecosystem has issues. Run recreate-ecosystem.mjs or inspect container logs.');
    process.exit(1);
}
