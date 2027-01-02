// @ts-nocheck
import type { Readable } from 'node:stream';

const DEFAULT_STDIN_READ_TIMEOUT_MS = 15_000;

export interface BoundedStdinStream extends Readable {
  isTTY?: boolean;
}

function isBufferBlank(buf: Buffer): boolean {
  if (buf.length === 0) return true;
  let i = buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf ? 3 : 0;
  for (; i < buf.length; i++) {
    const b = buf[i] ?? 0;
    if (b === 0x20 || b === 0x09 || b === 0x0a || b === 0x0d || b === 0x0c || b === 0x0b) continue;
    if (b >= 0x80) return buf.toString('utf8', i).trim().length === 0;
    return false;
  }
  return true;
}

/**
 * [INTENT]: Read an in-memory JSON payload from stdin for `--stdin-json` when Windows
 * `CreateProcess` argv limits prevent passing `base64:<payload>` on the command line.
 * [INVARIANT]: Fails closed on interactive TTYs, empty streams, byte-cap overflow (aborted
 * mid-stream before full buffering), and read timeouts (timer is always unref'd and cleared).
 */
export async function readBoundedStdinPayload(
  maxBytes: number,
  timeoutMs: number = DEFAULT_STDIN_READ_TIMEOUT_MS,
  stream: BoundedStdinStream = process.stdin,
): Promise<Buffer> {
  if (stream.isTTY === true) {
    throw new Error('--stdin-json requires piped stdin (cannot read from an interactive TTY).');
  }
  if (stream.destroyed || stream.readableEnded) {
    throw new Error('Stdin stream closed before payload completed.');
  }
  return new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;

    const cleanup = (): void => {
      clearTimeout(timer);
      stream.off('data', onData);
      stream.off('end', onEnd);
      stream.off('error', onError);
      stream.off('close', onClose);
    };

    const fail = (err: Error): void => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const onData = (chunk: Buffer | string): void => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
      totalBytes += buf.length;
      if (totalBytes > maxBytes) {
        // [INVARIANT]: Settle before `stream.destroy()` so synchronous `close`/`error` events cannot mask the overflow error.
        fail(new Error(`Stdin payload exceeds maximum allowed size (${String(maxBytes)} bytes).`));
        stream.destroy();
        return;
      }
      chunks.push(buf);
    };

    const onEnd = (): void => {
      if (settled) return;
      const full = Buffer.concat(chunks, totalBytes);
      if (isBufferBlank(full)) {
        fail(new Error('Invalid --stdin-json input: stdin payload is empty.'));
        return;
      }
      settled = true;
      cleanup();
      resolve(full);
    };

    const onError = (err: Error): void => {
      fail(new Error(`Failed to read --stdin-json payload: ${err.message}`));
    };

    const onClose = (): void => {
      fail(new Error('Stdin stream closed before payload completed.'));
    };

    const timer = setTimeout(() => {
      // [INVARIANT]: Settle before `stream.destroy()` so synchronous `close`/`error` events cannot mask the timeout error.
      fail(new Error(`Timed out reading --stdin-json payload after ${String(timeoutMs)}ms.`));
      stream.destroy();
    }, timeoutMs);
    timer.unref();

    stream.on('data', onData);
    stream.on('end', onEnd);
    stream.on('error', onError);
    stream.on('close', onClose);
  });
}
