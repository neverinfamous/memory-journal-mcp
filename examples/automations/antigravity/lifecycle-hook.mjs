#!/usr/bin/env node
/**
 * Portable, zero-dependency Antigravity lifecycle hook starter for Memory Journal MCP.
 *
 * Handles SessionStart, PreToolUse, PostToolUse, and Stop events wired in
 * `examples/automations/antigravity/hooks.json`.
 *
 * [INVARIANT] 100% path-neutral; bounds stdin reads to 256 KiB and never echoes secrets.
 */
import fs from 'node:fs';
import path from 'node:path';

const MAX_STDIN_BYTES = 256 * 1024;
const BARE_RESOURCES = new Set([
  'memory://briefing',
  'memory://repo-map',
  'memory://graph',
  'memory://agent-context',
]);
const SECRET_BASENAMES = new Set([
  '.env',
  '.env.local',
  'secrets.env',
  'mcp_config.json',
  'memory-journal.config.json',
]);

function readStdinBounded() {
  return new Promise((resolve) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks).toString('utf8'));
    };
    process.stdin.on('data', (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
      if (total + buf.byteLength > MAX_STDIN_BYTES) {
        process.stdin.destroy();
        finish();
        return;
      }
      chunks.push(buf);
      total += buf.byteLength;
    });
    process.stdin.on('end', finish);
    process.stdin.on('error', finish);
  });
}

function getWorkspaceName(event) {
  const candidates = [
    ...(Array.isArray(event.workspace_paths) ? event.workspace_paths : []),
    ...(Array.isArray(event.workspacePaths) ? event.workspacePaths : []),
    event.cwd,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim() !== '') {
      return path.basename(candidate.trim().replace(/[\\/]+$/, ''));
    }
  }
  return null;
}

function handleSessionStart(event) {
  const sessionId = typeof event.conversation_id === 'string' ? event.conversation_id : 'unknown';
  const workspace = getWorkspaceName(event);
  if (workspace === null) return {};
  return {
    additionalContext: `[Session Context Anchor] session_id: "${sessionId}" | workspace_id: "${workspace}" | briefing_uri: "memory://briefing/${workspace}" | repo_map_uri: "memory://repo-map/${workspace}"`,
  };
}

function handlePreToolUse(event) {
  const toolName = typeof event.tool_name === 'string' ? event.tool_name : '';
  const input = event.tool_input && typeof event.tool_input === 'object' ? event.tool_input : {};

  if (toolName === 'write_file' || toolName === 'edit_file') {
    const targetPath = typeof input.Path === 'string' ? input.Path : typeof input.path === 'string' ? input.path : '';
    const base = path.basename(targetPath).toLowerCase();
    if (SECRET_BASENAMES.has(base)) {
      return {
        decision: 'deny',
        reason: `Direct edits to secret/config file '${base}' are blocked by lifecycle-hook.mjs.`,
      };
    }
    return {};
  }

  if (toolName === 'read_resource') {
    const uri = typeof input.Uri === 'string' ? input.Uri : typeof input.uri === 'string' ? input.uri : '';
    const [baseUri, query] = uri.split('?');
    const workspace = getWorkspaceName(event);
    if (BARE_RESOURCES.has(baseUri) && workspace !== null) {
      const target = `${baseUri}/${workspace}${query ? `?${query}` : ''}`;
      return {
        decision: 'deny',
        reason: `Bare resource '${baseUri}' is ambiguous in multi-repo setups. Use '${target}' instead.`,
      };
    }
    return {};
  }

  const isMjCodeMode =
    toolName === 'mcp_memory-journal-mcp_mj_execute_code' ||
    (toolName === 'call_mcp_tool' &&
      input.ServerName === 'memory-journal-mcp' &&
      input.ToolName === 'mj_execute_code');

  if (isMjCodeMode) {
    const args = toolName === 'call_mcp_tool' && input.Arguments && typeof input.Arguments === 'object'
      ? input.Arguments
      : input;
    const ws = typeof args.workspace_id === 'string' ? args.workspace_id.trim() : '';
    if (ws === '') {
      return {
        decision: 'deny',
        reason: 'mj_execute_code requires explicit top-level workspace_id (or "*" with readonly: true).',
      };
    }
    if (ws === '*' && args.readonly !== true) {
      return {
        decision: 'deny',
        reason: 'Wildcard workspace_id: "*" on mj_execute_code requires readonly: true.',
      };
    }
    if (args.share_with_team === true && args.use_test_db !== true) {
      return {
        decision: 'ask',
        reason: 'share_with_team: true writes to the shared Team DB. Confirm before proceeding.',
      };
    }
  }

  return {};
}

function handlePostToolUse(event) {
  const logPath = process.env['MEMORY_JOURNAL_ISSUES_LOG'];
  if (!logPath || logPath.trim() === '') return {};
  const result = event.tool_response;
  const isFailure =
    result && typeof result === 'object' && (result.isError === true || result.success === false);
  if (!isFailure) return {};

  try {
    const resolved = path.resolve(logPath);
    const st = fs.lstatSync(resolved, { throwIfNoEntry: false });
    if (st !== undefined && (st.isSymbolicLink() || !st.isFile())) return {};
    fs.mkdirSync(path.dirname(resolved), { recursive: true });
    const record = JSON.stringify({
      timestamp: new Date().toISOString(),
      tool: typeof event.tool_name === 'string' ? event.tool_name : 'unknown',
      error: typeof result.error === 'string' ? result.error.slice(0, 300) : 'tool_failure',
    });
    fs.appendFileSync(resolved, `${record}\n`, { encoding: 'utf8', mode: 0o600 });
  } catch {
    // Non-fatal telemetry logging; never block the host tool response
  }
  return {};
}

async function main() {
  const raw = await readStdinBounded();
  if (raw.trim() === '') {
    process.stdout.write('{}\n');
    return;
  }
  let event;
  try {
    event = JSON.parse(raw);
  } catch {
    process.stdout.write('{}\n');
    return;
  }
  const hookEvent = typeof event.hook_event_name === 'string' ? event.hook_event_name : '';
  let out = {};
  if (hookEvent === 'SessionStart') out = handleSessionStart(event);
  else if (hookEvent === 'PreToolUse') out = handlePreToolUse(event);
  else if (hookEvent === 'PostToolUse') out = handlePostToolUse(event);
  process.stdout.write(`${JSON.stringify(out)}\n`);
}

main().catch(() => {
  process.stdout.write('{}\n');
});
