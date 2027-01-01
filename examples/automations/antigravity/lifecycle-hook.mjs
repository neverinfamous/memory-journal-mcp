#!/usr/bin/env node
/**
 * Portable, zero-dependency Antigravity lifecycle hook starter for Memory Journal MCP.
 *
 * Handles SessionStart, PreToolUse, and PostToolUse events wired in
 * `examples/automations/antigravity/hooks.json` (`Stop` is wired as a no-op
 * extension point returning `{}` by default).
 *
 * [INVARIANT] 100% path-neutral; bounds stdin reads to 256 KiB and never echoes secrets.
 */
import fs from 'node:fs';
import path from 'node:path';

const MAX_STDIN_BYTES = 256 * 1024;
const BARE_RESOURCES = new Set([
  'memory://agent-id',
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
    let truncated = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      resolve({ raw: Buffer.concat(chunks, total).toString('utf8'), truncated });
    };
    process.stdin.on('data', (chunk) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
      if (total + buf.byteLength > MAX_STDIN_BYTES) {
        truncated = true;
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

function trimTrailingSeparators(value) {
  let end = value.length;
  while (end > 0) {
    const ch = value[end - 1];
    if (ch !== '/' && ch !== '\\') break;
    end -= 1;
  }
  return value.slice(0, end);
}

function getWorkspaceName(event) {
  const lists = [event.workspace_paths, event.workspacePaths];
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const candidate of list) {
      const name = extractWorkspaceBasename(candidate);
      if (name !== null) return name;
    }
  }
  return extractWorkspaceBasename(event.cwd);
}

function extractWorkspaceBasename(candidate) {
  if (typeof candidate !== 'string') return null;
  const trimmed = trimTrailingSeparators(candidate.trim());
  if (trimmed === '' || /^[a-zA-Z]:$/.test(trimmed)) return null;
  const lastSlash = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'));
  const base = lastSlash >= 0 ? trimmed.slice(lastSlash + 1) : trimmed;
  if (base === '' || /^[a-zA-Z]:$/.test(base)) return null;
  return base;
}

function isSecretBasename(targetPath) {
  const trimmed = targetPath.trim();
  if (trimmed === '') return { blocked: false, label: '' };
  const lastSlash = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'));
  let base = (lastSlash >= 0 ? trimmed.slice(lastSlash + 1) : trimmed).toLowerCase();
  if (/^[a-z]:/.test(base)) base = base.slice(2);
  const adsIdx = base.indexOf(':');
  if (adsIdx !== -1) base = base.slice(0, adsIdx);
  let end = base.length;
  while (end > 0 && (base[end - 1] === '.' || base[end - 1] === ' ')) end -= 1;
  base = base.slice(0, end);
  if (base === '') return { blocked: false, label: '' };
  if (SECRET_BASENAMES.has(base)) return { blocked: true, label: base };
  if (base.startsWith('mcp_config.') && base.endsWith('.json')) return { blocked: true, label: base };
  if (
    base.startsWith('.env.') &&
    base !== '.env.example' &&
    base !== '.env.sample' &&
    base !== '.env.template'
  ) {
    return { blocked: true, label: base };
  }
  return { blocked: false, label: '' };
}

function redactSecrets(text) {
  return text
    .replace(/\b(?:Bearer|Basic|Token|ApiKey)\s+[^\s"',}]+/gi, '[REDACTED]')
    .replace(/(authorization["']?\s*[:=]\s*["']?)[^\r\n"',}]+/gi, '$1[REDACTED]')
    .replace(/(?<![a-z0-9+.-])([a-z][a-z0-9+.-]{0,31}:\/\/)[^@\s/]+@/gi, '$1[REDACTED]@')
    .replace(/\b(?:sk|ghp|gho|ghu|ghs|ghr|xox[baprs])[-_][A-Za-z0-9_-]{8,}\b/g, '[REDACTED]');
}

function sanitizeContextValue(value) {
  let out = '';
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f || code === 0x22 || code === 0x5c) continue;
    out += value[i];
  }
  return out.trim();
}

const SHARE_WITH_TEAM_CODE_RE =
  /(?:['"])?(?:share_with_team|shareWithTeam|share_team|shareTeam)(?:['"])?\s*(?:\]\s*)?[:=]\s*true\b/;
const TEAM_DB_WRITE_CODE_RE =
  /\bmj\.team\.(?:team)?(?:create|batchCreate|update|batchUpdate|delete|link|unlink)[A-Za-z]*\s*\(/i;
const CODE_ARG_KEYS = ['code', 'script', 'js', 'javascript', 'executionCode'];

function handleSessionStart(event, isCamelCase) {
  const rawSessionId =
    typeof event.conversationId === 'string'
      ? event.conversationId
      : typeof event.conversation_id === 'string'
        ? event.conversation_id
        : 'unknown';
  const sessionId = sanitizeContextValue(rawSessionId) || 'unknown';
  const rawWorkspace = getWorkspaceName(event);
  if (rawWorkspace === null) return {};
  const workspace = sanitizeContextValue(rawWorkspace);
  if (workspace === '') return {};
  const anchor = `[Session Context Anchor] session_id: "${sessionId}" | workspace_id: "${workspace}" | briefing_uri: "memory://briefing/${workspace}" | repo_map_uri: "memory://repo-map/${workspace}"`;
  return isCamelCase
    ? { injectSteps: [{ systemMessage: { systemMessage: anchor } }] }
    : { additionalContext: anchor };
}

function handlePreToolUse(event, isCamelCase) {
  const toolCall = event.toolCall && typeof event.toolCall === 'object' ? event.toolCall : null;
  const toolName =
    typeof toolCall?.name === 'string'
      ? toolCall.name
      : typeof event.tool_name === 'string'
        ? event.tool_name
        : '';
  const input =
    toolCall?.args && typeof toolCall.args === 'object'
      ? toolCall.args
      : event.tool_input && typeof event.tool_input === 'object'
        ? event.tool_input
        : {};

  if (toolName === 'write_file' || toolName === 'edit_file') {
    const targetPath = typeof input.Path === 'string' ? input.Path : typeof input.path === 'string' ? input.path : '';
    const check = isSecretBasename(targetPath);
    if (check.blocked) {
      return {
        decision: 'deny',
        reason: `Direct edits to secret/config file '${check.label}' are blocked by lifecycle-hook.mjs.`,
      };
    }
    return {};
  }

  if (toolName === 'read_resource') {
    const uri = (typeof input.Uri === 'string' ? input.Uri : typeof input.uri === 'string' ? input.uri : '').trim();
    const qIdx = uri.indexOf('?');
    const hIdx = uri.indexOf('#');
    let splitIdx = -1;
    if (qIdx !== -1 && hIdx !== -1) splitIdx = Math.min(qIdx, hIdx);
    else if (qIdx !== -1) splitIdx = qIdx;
    else if (hIdx !== -1) splitIdx = hIdx;
    const rawBaseUri = splitIdx === -1 ? uri : uri.slice(0, splitIdx);
    let baseEnd = rawBaseUri.length;
    while (baseEnd > 0 && rawBaseUri.charCodeAt(baseEnd - 1) === 47) baseEnd -= 1;
    const baseUri = baseEnd === rawBaseUri.length ? rawBaseUri : rawBaseUri.slice(0, baseEnd);
    const normalizedBaseUri = baseUri.toLowerCase();
    const suffix = splitIdx === -1 ? '' : uri.slice(splitIdx);
    const workspace = getWorkspaceName(event);
    if (BARE_RESOURCES.has(normalizedBaseUri) && workspace !== null) {
      const canonicalBase = normalizedBaseUri === 'memory://agent-id' ? 'memory://agent-context' : normalizedBaseUri;
      const target = `${canonicalBase}/${workspace}${suffix}`;
      return {
        decision: 'deny',
        reason: `Bare resource '${normalizedBaseUri}' is ambiguous in multi-repo setups. Use '${target}' instead.`,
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
    const hasTeamTopLevel = args.share_with_team === true || args.shareWithTeam === true;
    const hasTeamCodeWrite =
      args.readonly !== true &&
      CODE_ARG_KEYS.some(
        (key) =>
          typeof args[key] === 'string' &&
          (SHARE_WITH_TEAM_CODE_RE.test(args[key]) || TEAM_DB_WRITE_CODE_RE.test(args[key])),
      );
    if ((hasTeamTopLevel || hasTeamCodeWrite) && args.use_test_db !== true) {
      return {
        decision: isCamelCase ? 'force_ask' : 'ask',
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
  const camelError = event.error;
  const hasCamelError =
    (typeof camelError === 'string' && camelError.trim() !== '') ||
    (camelError !== null && typeof camelError === 'object');
  const isFailure =
    hasCamelError ||
    (result && typeof result === 'object' && (result.isError === true || result.success === false));
  if (!isFailure) return {};

  let fd = null;
  try {
    const resolved = path.resolve(logPath.trim());
    fs.mkdirSync(path.dirname(resolved), { recursive: true });
    const baseFlags =
      fs.constants.O_WRONLY |
      fs.constants.O_APPEND |
      (fs.constants.O_NOFOLLOW ?? 0) |
      (fs.constants.O_NONBLOCK ?? 0);
    let created = false;
    try {
      fd = fs.openSync(resolved, baseFlags | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
      created = true;
    } catch (openErr) {
      if (openErr?.code !== 'EEXIST') throw openErr;
      fd = fs.openSync(resolved, baseFlags, 0o600);
    }
    const postStat = fs.fstatSync(fd, { bigint: true });
    if (!postStat.isFile()) {
      return {};
    }
    if (!created) {
      const postLstat = fs.lstatSync(resolved, { bigint: true });
      if (
        postLstat.isSymbolicLink() ||
        !postLstat.isFile() ||
        postStat.dev !== postLstat.dev ||
        postStat.ino !== postLstat.ino
      ) {
        return {};
      }
    }
    if (process.platform !== 'win32') {
      fs.fchmodSync(fd, 0o600);
    }
    const rawErrorText =
      typeof camelError === 'string'
        ? camelError
        : camelError !== null && typeof camelError === 'object' && typeof camelError.message === 'string'
          ? camelError.message
          : typeof result?.error === 'string'
            ? result.error
            : 'tool_failure';
    const toolName =
      typeof event.toolCall?.name === 'string'
        ? event.toolCall.name
        : typeof event.tool_name === 'string'
          ? event.tool_name
          : 'unknown';
    const record = JSON.stringify({
      timestamp: new Date().toISOString(),
      tool: toolName,
      error: redactSecrets(rawErrorText.slice(0, 4096)).slice(0, 300),
    });
    fs.writeSync(fd, `${record}\n`, undefined, 'utf8');
  } catch {
    // Non-fatal telemetry logging; never block the host tool response
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close errors during non-fatal telemetry teardown
      }
    }
  }
  return {};
}

async function main() {
  const { raw, truncated } = await readStdinBounded();
  if (truncated) {
    process.stdout.write(
      `${JSON.stringify({ decision: 'deny', reason: 'Hook payload exceeded 256 KiB limit.' })}\n`,
    );
    return;
  }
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
  if (!event || typeof event !== 'object' || Array.isArray(event)) {
    process.stdout.write('{}\n');
    return;
  }
  const isCamelCase = typeof event.hookEventName === 'string';
  const hookEvent = isCamelCase
    ? event.hookEventName
    : typeof event.hook_event_name === 'string'
      ? event.hook_event_name
      : '';
  let out = {};
  if (hookEvent === 'SessionStart') out = handleSessionStart(event, isCamelCase);
  else if (hookEvent === 'PreToolUse') out = handlePreToolUse(event, isCamelCase);
  else if (hookEvent === 'PostToolUse') out = handlePostToolUse(event);
  else if (hookEvent === 'Stop') {
    // No-op extension point; add scratch-hygiene or summary checks here if needed.
  }
  process.stdout.write(`${JSON.stringify(out)}\n`);
}

main().catch((err) => {
  const name = err instanceof Error ? err.name : 'unknown';
  process.stderr.write(`[lifecycle-hook] Unexpected error: ${name}\n`);
  process.stdout.write('{}\n');
});
