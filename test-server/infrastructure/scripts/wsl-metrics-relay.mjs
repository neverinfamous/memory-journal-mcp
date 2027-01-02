/**
 * WSL2 -> Windows Loopback Metrics Relay (`:9465`)
 *
 * Bridges WSL2 Docker containers (`host.docker.internal:9465` -> `172.17.0.1:9465`)
 * to a `memory-journal-mcp` stdio process bound strictly to `127.0.0.1:9465` on the
 * Windows host via WSL2 binary interop (`curl.exe`), preserving loopback-only bind
 * security without opening Windows Firewall or LAN interfaces.
 */

import http from 'node:http';
import { execFile } from 'node:child_process';

const LISTEN_HOST = process.env.MJ_RELAY_HOST || '172.17.0.1';

function parsePort(rawValue, envName, fallback) {
    const raw = rawValue ?? fallback;
    if (!/^[1-9]\d*$/.test(raw)) {
        throw new Error(`Invalid ${envName}: expected integer 1..65535, got ${JSON.stringify(rawValue)}`);
    }
    const port = Number(raw);
    if (!Number.isSafeInteger(port) || port < 1 || port > 65535) {
        throw new Error(`Invalid ${envName}: port out of range 1..65535 (${raw})`);
    }
    return port;
}

const LISTEN_PORT = parsePort(process.env.MJ_RELAY_PORT, 'MJ_RELAY_PORT', '9465');
const UPSTREAM_PORT = parsePort(process.env.MJ_METRICS_PORT, 'MJ_METRICS_PORT', '9465');
const WIN_CURL = process.env.WIN_CURL_BIN || '/mnt/c/Windows/System32/curl.exe';

const inFlightFetches = new Map();

// [INVARIANT] Coalesce concurrent scrapes per path to avoid curl.exe spawn storms and pin Host to 127.0.0.1.
function fetchFromWindowsLoopback(pathname) {
    const existing = inFlightFetches.get(pathname);
    if (existing) return existing;
    const promise = new Promise((resolve, reject) => {
        const url = `http://127.0.0.1:${UPSTREAM_PORT}${pathname}`;
        execFile(
            WIN_CURL,
            ['-fsS', '--max-time', '3', '-H', `Host: 127.0.0.1:${UPSTREAM_PORT}`, url],
            { encoding: 'utf8', maxBuffer: 4 * 1024 * 1024, timeout: 5000 },
            (err, stdout) => {
                if (err) {
                    reject(err);
                    return;
                }
                resolve(stdout);
            }
        );
    }).finally(() => {
        inFlightFetches.delete(pathname);
    });
    inFlightFetches.set(pathname, promise);
    return promise;
}

const server = http.createServer(async (req, res) => {
    const method = req.method || 'GET';
    let pathname;
    try {
        const urlObj = new URL(req.url || '/', 'http://localhost');
        pathname = urlObj.pathname;
    } catch {
        res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end(method === 'HEAD' ? undefined : 'Bad Request');
        return;
    }

    if (method !== 'GET' && method !== 'HEAD') {
        res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Method Not Allowed');
        return;
    }

    if (pathname !== '/metrics' && pathname !== '/health') {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end(method === 'HEAD' ? undefined : 'Not Found');
        return;
    }

    try {
        const body = await fetchFromWindowsLoopback(pathname);
        if (res.writableEnded || res.destroyed) return;
        const contentType =
            pathname === '/health'
                ? 'application/json; charset=utf-8'
                : 'text/plain; version=0.0.4; charset=utf-8';
        res.writeHead(200, {
            'Content-Type': contentType,
            'Cache-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff',
        });
        res.end(method === 'HEAD' ? undefined : body);
    } catch (err) {
        console.error(
            `[mj-metrics-relay] Upstream ${pathname} error: ${err instanceof Error ? err.message : String(err)}`
        );
        if (res.writableEnded || res.destroyed) return;
        res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end(
            method === 'HEAD'
                ? undefined
                : `Upstream Windows loopback 127.0.0.1:${UPSTREAM_PORT}${pathname} unreachable`
        );
    }
});

server.requestTimeout = 10_000;
server.keepAliveTimeout = 65_000;
server.headersTimeout = 66_000;

server.on('error', (err) => {
    console.error(
        `[mj-metrics-relay] Server error: ${err instanceof Error ? err.message : String(err)}`
    );
    process.exit(1);
});

function shutdown(signal) {
    console.log(`[mj-metrics-relay] Received ${signal}, shutting down...`);
    const forceTimer = setTimeout(() => process.exit(0), 2000);
    forceTimer.unref();
    server.closeAllConnections?.();
    server.close(() => {
        clearTimeout(forceTimer);
        process.exit(0);
    });
}

process.once('SIGINT', () => shutdown('SIGINT'));
process.once('SIGTERM', () => shutdown('SIGTERM'));

server.listen(LISTEN_PORT, LISTEN_HOST, () => {
    console.log(
        `[mj-metrics-relay] Listening on ${LISTEN_HOST}:${LISTEN_PORT} -> Windows 127.0.0.1:${UPSTREAM_PORT}`
    );
});
