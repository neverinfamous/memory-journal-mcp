// @ts-nocheck
// [INTENT]: Prints CLI help or usage errors (JSON to stdout, formatted text to stderr).
// [SIDE-EFFECT]: Exits the process directly via process.exit().
import pc from 'picocolors';
import { sanitizeBannerToken } from './ansi.js';

const manualData = {
  description: "Agent Execution Bridge - deterministic execution substrate for AI agents.",
  rules: {
    pipeline: "PowerShell 5.1 does NOT support && or ||. You MUST leverage WSL2 execution by using 'target': 'wsl2' in your JSON payload to use POSIX shell features.",
    scratchWorkspace: "STRICT SCRATCH FILE POLICY: ALWAYS write temporary files exclusively to <appDataDir>\\brain\\<conversation-id>\\scratch\\. NEVER leave payload JSONs in the workspace.",
    interactiveBypasses: [
      "Per-Command Flag (human-only; AI agents must never invoke): Append --agent-bypass to any command",
      "Native Passthrough Alias (human-only; AI agents must never invoke): Prepend 'native' to any command",
      "Session-Wide Toggle (human-only; AI agents must never invoke): Disable-AgentExec / Enable-AgentExec"
    ],
    powershellHallucinations: [
      "curl & wget: PowerShell aliases these to Invoke-WebRequest. Use native search_web or WSL2 curl.",
      "cat, ls, grep: Do NOT rely on interactive PowerShell aliases. Use read_file, Get-ChildItem, or rg.",
      "node -e / tsx -e: Write multi-line snippets to <scratch_dir>\\script.ts or use an 'eval' payload with 'interpreter': 'node'.",
      "gh run view --log: Exits 1 if still running. Use 'schedule' tool, do not poll in a loop."
    ]
  },
  cliOptions: [
    { flag: "-p, --payload <json|file>", key: "payload", description: "Payload JSON string or path to JSON file" },
    { flag: "--base64 <b64>", key: "base64", description: "Base64-encoded UTF-8 JSON payload string" },
    { flag: "--stdin-json", key: "stdin-json", description: "Read UTF-8 JSON payload from piped standard input (rejects interactive TTY)" },
    { flag: "-t, --target <wsl2|windows>", key: "target", description: "Target runtime environment (windows, wsl2)" },
    { flag: "--cwd <dir>", key: "cwd", description: "Working directory override for execution" },
    { flag: "--timeout <ms>", key: "timeout", description: "Execution timeout override in milliseconds" },
    { flag: "--timeoutMs <ms>", key: "timeoutMs", description: "Execution timeout override in milliseconds (alias for --timeout)" },
    { flag: "--plugin <path>", key: "plugin", description: "Path to a workspace interceptor plugin module" },
    { flag: "--interceptors <path>", key: "interceptors", description: "Path to a custom interceptor module (repeatable, up to 100 workspace-contained modules)" },
    { flag: "--payloadPath <path>", key: "payloadPath", description: "Explicit path to the payload JSON file" },
    { flag: "-v, -V, --version", key: "version", description: "Show CLI version" },
    { flag: "-h, --help", key: "help", description: "Show this manual" },
    { flag: "--json", key: "json", description: "Format manual, version, execution, and error output as structured JSON" }
  ],
  baseOptions: {
    "I/O & Environment": {
      args: "Optional array of command or script arguments.",
      cwd: "Optional working directory.",
      env: "Optional environment variables object.",
      stdin: "Optional string to write to standard input.",
      stdoutFile: "Optional path to redirect stdout.",
      stderrFile: "Optional path to redirect stderr.",
      keepPayload: "Optional boolean to retain temporary payload file after execution.",
      bypassInterceptors: "INTERNAL ONLY (requires AGENT_EXEC_ALLOW_BYPASS=1); external true is stripped."
    },
    "Execution Limits": {
      timeoutMs: "Maximum execution time in milliseconds.",
      stallTimeoutMs: "Maximum stall time (no output) in milliseconds.",
      maxBuffer: "Maximum stdout/stderr buffer size in bytes.",
      truncateOutputLength: "Max chars to stream to stdout/stderr before truncating (non-JSON streaming mode; use stdoutFile/stderrFile for full capture)."
    },
    "Integrations": {
      integrationContext: "Optional context object for template substitution.",
      templateOverride: "Optional template string wrapping the command/script/eval code (supports {{code}} placeholder; otherwise prepended).",
      expectJsonEnvelope: "If true, actively parses the last line of stdout as a JSON envelope.",
      target: "Execution target platform: 'windows' or 'wsl2'."
    },
    "Webhooks": {
      webhookPayloadTemplate: "Template string or JSON-serializable object/value for the webhook body (max 256 KB).",
      webhookMethod: "HTTP method for webhook (default: POST).",
      webhookHeaders: "Optional headers for webhook request.",
      webhookTimeoutMs: "Timeout in milliseconds for webhook delivery.",
      onSuccess: "Webhook URL string or array of up to 20 URLs to call on successful exit.",
      onFailure: "Webhook URL string or array of up to 20 URLs to call on failure or timeout."
    }
  },
  payloadSchemas: {
    command: { type: "command", command: "bun", args: ["run", "typecheck"] },
    script: { type: "script", scriptPath: "C:\\path\\to\\script.ts", args: ["--flag", "value"] },
    eval: { type: "eval", code: "console.log('Hello');", interpreter: "bun" }
  }
};

export function showUsageError(message: string, asJson?: boolean): never {
  if (asJson) {
    console.log(JSON.stringify({ status: "error", message }));
    process.exit(1);
  }
  console.error(pc.red(`❌ Error: ${sanitizeBannerToken(message)}`));
  console.error(`Usage: ${pc.bold('bun agent-exec.ts [options] <payload.json>')}`);
  console.error(`Run ${pc.bold('bun agent-exec.ts --help')} for the comprehensive CLI manual.`);
  process.exit(1);
}

export function showHelp(asJson: boolean): never {
  if (asJson) {
    console.log(JSON.stringify({
      status: "success",
      data: manualData
    }, null, 2));
    process.exit(0);
  }

  console.error(pc.bold(pc.bgBlue(pc.white(' 🚀 Agent Execution Bridge (lib-agent-exec) '))));
  console.error(pc.dim(`${manualData.description}\n`));

  console.error(pc.bold('Usage:'));
  console.error(`  bun agent-exec.ts [options] <payload.json>\n`);

  console.error(pc.bold('Options:'));
  const flagColWidth = Math.max(26, ...manualData.cliOptions.map((opt) => opt.flag.length + 2));
  for (const opt of manualData.cliOptions) {
    console.error(`  ${opt.flag.padEnd(flagColWidth)}${opt.description}`);
  }
  console.error('');

  console.error(pc.bold(pc.yellow('⚠️ The `&&` Pipeline Chaining Rule')));
  console.error(manualData.rules.pipeline + '\n');

  console.error(pc.bold(pc.red('🧹 Scratch Workspace Protocol')));
  console.error(manualData.rules.scratchWorkspace + '\n');

  console.error(pc.bold(pc.cyan('🚪 Interactive Mode Bypasses')));
  manualData.rules.interactiveBypasses.forEach(b => console.error(`  - ${b}`));
  console.error('');

  console.error(pc.bold(pc.bgMagenta(pc.white(' 🤖 AI AGENT INSTRUCTIONS: Anti-Hallucination Guardrails '))));
  manualData.rules.powershellHallucinations.forEach(h => console.error(`  - ${h}`));
  console.error('');

  console.error(pc.bold(pc.green('Base Options (Available in ALL payloads)')));
  for (const [category, options] of Object.entries(manualData.baseOptions)) {
    console.error(`  ${pc.underline(category)}:`);
    for (const [key, desc] of Object.entries(options)) {
      console.error(`    ${pc.cyan(key)}: ${pc.dim(desc)}`);
    }
  }
  console.error('');

  console.error(pc.bold(pc.green('Payload Schemas (Examples)')));
  for (const [key, val] of Object.entries(manualData.payloadSchemas)) {
    console.error(`  ${pc.underline(key)} Payload:`);
    console.error(pc.dim(JSON.stringify(val, null, 2).replace(/^/gm, '    ')));
    console.error('');
  }

  process.exit(0);
}
