import { describe, expect, it } from 'vitest';
import { buildCommand } from '../../src/vendor/lib-agent-exec/command-builder.js';
import { rewriteGitStatus } from '../../src/vendor/lib-agent-exec/interceptors/git-status-rewrite.js';
import { PayloadSchema } from '../../src/vendor/lib-agent-exec/schema.js';
import { sanitizeInnerWslEnvArgs } from '../../src/vendor/lib-agent-exec/wsl-env-sanitizer.js';

describe('vendored lib-agent-exec runtime smoke', () => {
  it('loads schema validation, WSL env sanitization, command builder, and git status rewrite modules cleanly', () => {
    const parsed = PayloadSchema.safeParse({ type: 'command', command: 'node', args: ['--version'] });
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;

    const uuidPair = 'AGENT_EXEC_WSL_UUID=44444444-4444-4444-4444-444444444444';
    expect(sanitizeInnerWslEnvArgs(['env', '--', '-', 'sleep', '60'], uuidPair)).toEqual([
      'env',
      '--',
      '-',
      uuidPair,
      'sleep',
      '60',
    ]);

    const built = buildCommand(
      { type: 'command', command: 'echo', args: ['hello'], target: 'windows', cwd: process.cwd() },
      process.cwd()
    );
    expect(typeof built.cmd).toBe('string');
    expect(Array.isArray(built.args)).toBe(true);
    expect(typeof rewriteGitStatus).toBe('function');
  });
});
