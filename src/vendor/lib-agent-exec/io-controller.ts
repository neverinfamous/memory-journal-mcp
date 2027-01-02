// @ts-nocheck
import type * as fs from 'node:fs';
import { type Writable } from 'node:stream';
import { type ChildProcess } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { StreamManager } from './stream-manager.js';
import { checkPrompt } from './prompt-detector.js';
import { type ExecPayload } from './schema.js';
import { DEFAULT_MAX_BUFFER, INFINITE_MAX_BUFFER, appendOutputTail, closeStreamsWithTimeout, createConfiguredOutputStream, hasAnsiTuiSequence, hasWebhookStream, pauseStreamUntilDrained } from './io-utils.js';
import { EnvelopeStreamState } from './io-envelope-stream.js';
import { logWarn } from './ansi.js';
import { recordAgentIssue } from './utils.js';

const STDIN_CHUNK_SIZE = 64 * 1024;
const PROMPT_DEBOUNCE_MS = 250;
const PROMPT_STALL_TIMEOUT_MS = 2000;
const FLUSH_TIMEOUT_MS = 200;

export class IOController {
  private stdoutDecoder = new StringDecoder('utf8');
  private stderrDecoder = new StringDecoder('utf8');
  private _stdoutTail = '';
  private _stderrTail = '';
  private _stdoutAnsiTail = '';
  private _stderrAnsiTail = '';
  private _tuiCheckedStdoutTail = '';
  private _tuiCheckedStderrTail = '';
  private readonly envelopeStream = new EnvelopeStreamState();
  private _lastDataTime = Date.now();
  private _lastStallRefreshMs = 0;
  private _lastPromptRefreshMs = 0;
  
  public get stdoutTail(): string { return this._stdoutTail; }
  public get stderrTail(): string { return this._stderrTail; }
  public get lastDataTime(): number { return this._lastDataTime; }

  // [BOUNDARY]: Compatibility accessor for direct test harness assignments (`io.pendingStdout = ...`).
  private get pendingStdout(): string { return this.envelopeStream.pendingStdout; }
  private set pendingStdout(val: string) { this.envelopeStream.pendingStdout = val; }
  public getParsedEnvelope(): Record<string, unknown> | null {
    return this.envelopeStream.getParsedEnvelope(Boolean(this.payload.expectJsonEnvelope), this._stdoutTail, this.pendingStdout);
  }
  
  private finalizeStdout(decoded: string): string {
    return this.envelopeStream.finalizeStdout(decoded, Boolean(this.payload.expectJsonEnvelope));
  }

  // [BOUNDARY]: Compatibility delegator for direct test harness calls (`ioCtrl.processEnvelopeStreaming(...)`).
  private processEnvelopeStreaming(decoded: string): string {
    return this.envelopeStream.processStreaming(decoded);
  }
  
  private outStream?: fs.WriteStream | Writable | undefined;
  private errStream?: fs.WriteStream | Writable | undefined;
  
  private stallTimer: NodeJS.Timeout | null = null;
  private promptStallTimer: NodeJS.Timeout | null = null;
  private promptDebounceStage: 'idle' | 'debounce' | 'confirm' = 'idle';
  private stdoutFlushTimer: NodeJS.Timeout | null = null;
  private stderrFlushTimer: NodeJS.Timeout | null = null;
  
  private isStdinBroken = false;
  private isStdinClosed = false;
  private stdoutEnded = false;
  private stderrEnded = false;
  private aborted = false;

  private streamManager: StreamManager;

  constructor(
    private child: ChildProcess,
    private payload: ExecPayload,
    private cwd: string,
    private onStall: (reason: string) => void,
    private onMaxBuffer: (reason: string) => void,
    private isJson: boolean = false
  ) {
    this.streamManager = new StreamManager(payload.truncateOutputLength, undefined, undefined, isJson);
  }

  public setupStreams(): void {
    this.setupFileStreams();
    this.setupStdin();
    this.bindStdout();
    this.bindStderr();
    this.resetStallTimer();
  }

  private setupFileStreams(): void {
    if (this.payload.stdoutFile) this.outStream = createConfiguredOutputStream('STDOUT', this.payload.stdoutFile, this.payload, this.cwd, this.isJson);
    if (this.payload.stderrFile) this.errStream = createConfiguredOutputStream('STDERR', this.payload.stderrFile, this.payload, this.cwd, this.isJson);
    if (this.outStream !== undefined || this.errStream !== undefined) {
      this.streamManager = new StreamManager(this.payload.truncateOutputLength, this.outStream, this.errStream, this.isJson);
    }
  }

  private setupStdin(): void {
    const input = this.payload.stdin;
    const stdin = this.child.stdin;
    if (!stdin) return;
    stdin.on('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'EPIPE' || err.code === 'EOF' || err.code === 'ECONNRESET') {
        this.isStdinBroken = true;
        try { stdin.destroy(); } catch (dErr: unknown) {
          if (dErr instanceof Error && !this.isJson) console.error(`⚠️ STDIN destroy warning: ${dErr.message}`);
        }
      } else {
        this.isStdinBroken = true;
        const msg = err instanceof Error ? err.message : String(err);
        if (this.isJson) recordAgentIssue('IO_STREAM_ERROR', `STDIN Stream Error: ${msg}`, this.payload);
        else console.error(`❌ STDIN Stream Error:`, err);
      }
    });
    if (!input) {
      stdin.end();
      this.isStdinClosed = true;
      return;
    }

    const inputBuffer = Buffer.from(input, 'utf8');
    let offset = 0;
    const writeNextChunk = (): void => {
      if (this.isStdinBroken) return;
      let canWrite = true;
      try {
        while (offset < inputBuffer.length && canWrite && !this.isStdinBroken) {
          const chunk = inputBuffer.subarray(offset, offset + STDIN_CHUNK_SIZE);
          offset += STDIN_CHUNK_SIZE;
          canWrite = stdin.write(chunk);
        }
        if (offset >= inputBuffer.length && !this.isStdinBroken) {
          stdin.end();
          this.isStdinClosed = true;
        }
      } catch (err: unknown) {
        this.isStdinBroken = true;
        const code = err !== null && typeof err === 'object' && 'code' in err ? err.code : undefined;
        if (code !== 'EPIPE' && code !== 'EOF' && code !== 'ECONNRESET') {
          const msg = err instanceof Error ? err.message : String(err);
          if (this.isJson) recordAgentIssue('IO_STREAM_ERROR', `STDIN Stream Error: ${msg}`, this.payload);
          else console.error('❌ STDIN Stream Error:', err);
        }
      }
    };

    stdin.on('drain', writeNextChunk);
    writeNextChunk();
  }

  private resetStallTimer(): void {
    const currentStallTimeoutMs = this.payload.stallTimeoutMs ?? 0;
    if (currentStallTimeoutMs > 0) {
      if (this.stallTimer !== null) {
        if (this._lastDataTime > this._lastStallRefreshMs) {
          this._lastStallRefreshMs = this._lastDataTime;
          this.stallTimer.refresh();
        }
      } else {
        this._lastStallRefreshMs = this._lastDataTime;
        this.stallTimer = setTimeout(() => {
          this.aborted = true;
          this.onStall(`Execution stalled: No output received for ${currentStallTimeoutMs}ms.`);
        }, currentStallTimeoutMs);
      }
    }
  }

  private evaluatePromptStall(): void {
    if (this.payload.bypassInterceptors) return;
    // [INTENT]: O(1) reference-gated TUI check for direct evaluatePromptStall() callers (e.g. bypass-interceptors-runtime.test.ts);
    // processData() updates _tuiChecked*Tail immediately before calling here so live streaming pays zero extra TUI scan work.
    const checkStdoutTui = this._stdoutTail !== this._tuiCheckedStdoutTail;
    const checkStderrTui = this._stderrTail !== this._tuiCheckedStderrTail;
    if (
      (checkStdoutTui && (this._stdoutTail.includes('\u001b[?') || this._stdoutTail.includes('\u009b?')) && hasAnsiTuiSequence(this._stdoutTail)) ||
      (checkStderrTui && (this._stderrTail.includes('\u001b[?') || this._stderrTail.includes('\u009b?')) && hasAnsiTuiSequence(this._stderrTail))
    ) {
      this.aborted = true;
      this.onStall('Execution stalled: Process attempted to enter an interactive alternate screen buffer or TUI.');
      return;
    }
    this._tuiCheckedStdoutTail = this._stdoutTail;
    this._tuiCheckedStderrTail = this._stderrTail;
    if (this.payload.stdin && !this.isStdinClosed && !this.isStdinBroken) return;
    if (this.promptDebounceStage === 'debounce' && this.promptStallTimer !== null) {
      if (this._lastDataTime > this._lastPromptRefreshMs) {
        this._lastPromptRefreshMs = this._lastDataTime;
        this.promptStallTimer.refresh();
      }
      return;
    }
    if (this.promptStallTimer) { clearTimeout(this.promptStallTimer); this.promptStallTimer = null; this.promptDebounceStage = 'idle'; }
    this.promptDebounceStage = 'debounce';
    this._lastPromptRefreshMs = this._lastDataTime;
    this.promptStallTimer = setTimeout(() => {
      this.promptStallTimer = null; this.promptDebounceStage = 'idle';
      if (this.aborted || (this.stdoutEnded && this.stderrEnded)) return;
      const isStdoutPrompt = checkPrompt(this._stdoutTail);
      const isStderrPrompt = !isStdoutPrompt && checkPrompt(this._stderrTail);
      if (isStdoutPrompt || isStderrPrompt) {
        this.promptDebounceStage = 'confirm';
        this.promptStallTimer = setTimeout(() => {
          this.promptStallTimer = null; this.promptDebounceStage = 'idle';
          if (this.aborted || (this.stdoutEnded && this.stderrEnded)) return;
          this.aborted = true;
          this.onStall(`Execution stalled: Process appears to be waiting for interactive input on ${isStdoutPrompt ? 'stdout' : 'stderr'}.`);
        }, PROMPT_STALL_TIMEOUT_MS - PROMPT_DEBOUNCE_MS);
      }
    }, PROMPT_DEBOUNCE_MS);
  }

  private scheduleStreamFlush(isErr: boolean): void {
    const timer = isErr ? this.stderrFlushTimer : this.stdoutFlushTimer;
    if (timer) return;
    const newTimer = setTimeout(() => {
      if (isErr) this.stderrFlushTimer = null;
      else this.stdoutFlushTimer = null;
      if (this.aborted) return;
      const str = this.streamManager.flushPendingLine(isErr);
      if (str) {
        this.streamManager.addLength(isErr, str.length);
        if (!this.enforceBufferLimits()) return;
        const streamsToDrain = this.streamManager.writeData(isErr, str, this.payload.stdoutFile, this.payload.stderrFile);
        pauseStreamUntilDrained(isErr ? this.child.stderr : this.child.stdout, streamsToDrain);
      }
    }, FLUSH_TIMEOUT_MS);
    if (isErr) this.stderrFlushTimer = newTimer;
    else this.stdoutFlushTimer = newTimer;
  }

  // [INVARIANT]: Limit precedence is `maxBuffer`, then `min(truncateOutputLength * 2, 100 MiB)` floored at `DEFAULT_MAX_BUFFER`, else file-stream/default cap.
  private enforceBufferLimits(): boolean {
    if (this.payload.maxBuffer !== undefined) {
      const totalLen = this.streamManager.getBufferedLength(false) + this.envelopeStream.pendingLength + this.streamManager.getBufferedLength(true);
      if (totalLen > this.payload.maxBuffer) { this.aborted = true; this.onMaxBuffer(`Output exceeded maxBuffer of ${this.payload.maxBuffer} bytes.`); return false; }
      return true;
    }
    const maxTruncatedCombined = 100 * 1024 * 1024;
    if (this.payload.truncateOutputLength !== undefined && this.payload.truncateOutputLength > 0) {
      const limit = Math.max(DEFAULT_MAX_BUFFER, Math.min(this.payload.truncateOutputLength * 2, maxTruncatedCombined));
      const totalLen = this.streamManager.getBufferedLength(false) + this.envelopeStream.pendingLength + this.streamManager.getBufferedLength(true);
      if (totalLen > limit) { this.aborted = true; this.onMaxBuffer(`Output exceeded maxBuffer of ${limit} bytes.`); return false; }
      return true;
    }
    const outMax = this.outStream !== undefined ? INFINITE_MAX_BUFFER : DEFAULT_MAX_BUFFER;
    const errMax = this.errStream !== undefined ? INFINITE_MAX_BUFFER : DEFAULT_MAX_BUFFER;
    const combinedMax = (this.outStream !== undefined || this.errStream !== undefined) ? (outMax + errMax) : DEFAULT_MAX_BUFFER;
    const outLen = this.streamManager.getBufferedLength(false) + this.envelopeStream.pendingLength;
    const errLen = this.streamManager.getBufferedLength(true);
    const exceededLimit = outLen > outMax ? outMax : (errLen > errMax ? errMax : ((outLen + errLen) > combinedMax ? combinedMax : undefined));
    if (exceededLimit !== undefined) { this.aborted = true; this.onMaxBuffer(`Output exceeded maxBuffer of ${exceededLimit} bytes.`); return false; }
    return true;
  }

  private updateEnvelopeTail(decoded: string): void {
    this._stdoutTail = appendOutputTail(this._stdoutTail, decoded);
    this.envelopeStream.updateTail(decoded, Boolean(this.payload.expectJsonEnvelope));
  }

  private processData(isErr: boolean, data: Buffer): void {
    if (this.aborted) return;
    this._lastDataTime = Date.now();
    const rawDecoded = isErr ? this.stderrDecoder.write(data) : this.stdoutDecoder.write(data);
    const prevRawTail = isErr ? this._stderrAnsiTail : this._stdoutAnsiTail;
    if (!this.payload.bypassInterceptors) {
      const escIdx = Math.max(prevRawTail.lastIndexOf('\u001b'), prevRawTail.lastIndexOf('\u009b'));
      const seam = escIdx !== -1 ? prevRawTail.slice(escIdx) + rawDecoded.slice(0, 256) : '';
      const hasDecodedTui = (rawDecoded.includes('\u001b[?') || rawDecoded.includes('\u009b?')) && hasAnsiTuiSequence(rawDecoded);
      const hasSeamTui = seam.length > 0 && (seam.includes('\u001b[?') || seam.includes('\u009b?')) && hasAnsiTuiSequence(seam);
      if (hasDecodedTui || hasSeamTui) {
        this.aborted = true;
        this.onStall('Execution stalled: Process attempted to enter an interactive alternate screen buffer or TUI.');
        return;
      }
      const nextRawTail = rawDecoded.length >= 256 ? rawDecoded.slice(-256) : (prevRawTail + rawDecoded).slice(-256);
      if (isErr) this._stderrAnsiTail = nextRawTail;
      else this._stdoutAnsiTail = nextRawTail;
    }
    let decoded = rawDecoded;
    if (!isErr && this.payload.expectJsonEnvelope) decoded = this.processEnvelopeStreaming(rawDecoded);
    if (decoded.length === 0) {
      this.evaluatePromptStall();
      if (this.aborted) return;
      this.resetStallTimer();
      if (rawDecoded.length > 0) this.enforceBufferLimits();
      return;
    }
    if (isErr) {
      this._stderrTail = appendOutputTail(this._stderrTail, decoded);
      this._tuiCheckedStderrTail = this._stderrTail;
    } else {
      this.updateEnvelopeTail(decoded);
      this._tuiCheckedStdoutTail = this._stdoutTail;
    }
    this.evaluatePromptStall();
    if (this.aborted) return;
    this.resetStallTimer();
    const str = this.streamManager.processChunk(isErr, decoded);
    if (this.streamManager.hasPendingLine(isErr)) this.scheduleStreamFlush(isErr);
    if (str.length > 0) {
      this.streamManager.addLength(isErr, str.length);
      if (!this.enforceBufferLimits()) return;
      pauseStreamUntilDrained(isErr ? this.child.stderr : this.child.stdout, this.streamManager.writeData(isErr, str, this.payload.stdoutFile, this.payload.stderrFile));
    } else if (rawDecoded.length > 0) {
      this.enforceBufferLimits();
    }
  }

  private processEnd(isErr: boolean): void {
    if (isErr) this.stderrEnded = true;
    else this.stdoutEnded = true;
    if (isErr && this.stderrFlushTimer) { clearTimeout(this.stderrFlushTimer); this.stderrFlushTimer = null; }
    if (!isErr && this.stdoutFlushTimer) { clearTimeout(this.stdoutFlushTimer); this.stdoutFlushTimer = null; }
    if (this.stdoutEnded && this.stderrEnded && this.promptStallTimer) { clearTimeout(this.promptStallTimer); this.promptStallTimer = null; this.promptDebounceStage = 'idle'; }
    if (this.stdoutEnded && this.stderrEnded && this.stallTimer) { clearTimeout(this.stallTimer); this.stallTimer = null; }
    if (this.aborted) return;
    let decoded = isErr ? this.stderrDecoder.end() : this.stdoutDecoder.end();
    if (!isErr) {
      decoded = this.finalizeStdout(decoded);
      this._stdoutTail = appendOutputTail(this._stdoutTail, decoded);
    } else if (decoded) {
      this._stderrTail = appendOutputTail(this._stderrTail, decoded);
    }
    let str = this.streamManager.processChunk(isErr, decoded);
    str += this.streamManager.flushChunk(isErr);
    if (str) {
      this.streamManager.addLength(isErr, str.length);
      if (!this.enforceBufferLimits()) return;
      this.streamManager.writeData(isErr, str, this.payload.stdoutFile, this.payload.stderrFile);
    }
  }

  private bindStdout(): void {
    if (this.child.stdout) {
      this.child.stdout.on('data', (data: Buffer) => this.processData(false, data));
      this.child.stdout.on('end', () => this.processEnd(false));
      this.child.stdout.on('error', (err: NodeJS.ErrnoException) => {
        if (err.code !== 'EPIPE' && err.code !== 'EOF' && err.code !== 'ECONNRESET') {
          if (this.isJson) recordAgentIssue('IO_STREAM_ERROR', `stdout stream error: ${err.message}`, this.payload);
          else logWarn(`stdout stream error: ${err.message}`);
        }
      });
    }
  }

  private bindStderr(): void {
    if (this.child.stderr) {
      this.child.stderr.on('data', (data: Buffer) => this.processData(true, data));
      this.child.stderr.on('end', () => this.processEnd(true));
      this.child.stderr.on('error', (err: NodeJS.ErrnoException) => {
        if (err.code !== 'EPIPE' && err.code !== 'EOF' && err.code !== 'ECONNRESET') {
          if (this.isJson) recordAgentIssue('IO_STREAM_ERROR', `stderr stream error: ${err.message}`, this.payload);
          else logWarn(`stderr stream error: ${err.message}`);
        }
      });
    }
  }

  private clearAllTimers(): void {
    if (this.stallTimer) { clearTimeout(this.stallTimer); this.stallTimer = null; }
    if (this.promptStallTimer) { clearTimeout(this.promptStallTimer); this.promptStallTimer = null; this.promptDebounceStage = 'idle'; }
    if (this.stdoutFlushTimer) { clearTimeout(this.stdoutFlushTimer); this.stdoutFlushTimer = null; }
    if (this.stderrFlushTimer) { clearTimeout(this.stderrFlushTimer); this.stderrFlushTimer = null; }
  }

  public flushAll(): void {
    this.clearAllTimers();

    if (this.child.stdout) {
      const trailingOut = this.stdoutDecoder.end();
      if (trailingOut) {
        const finalStr = this.finalizeStdout(trailingOut);
        if (finalStr) {
          this._stdoutTail = appendOutputTail(this._stdoutTail, finalStr);
          const str = this.streamManager.processChunk(false, finalStr);
          this.streamManager.addLength(false, str.length);
          this.streamManager.writeData(false, str, this.payload.stdoutFile, this.payload.stderrFile);
        }
      } else if (this.envelopeStream.pendingLength > 0) {
        const finalStr = this.finalizeStdout('');
        if (finalStr) {
          this._stdoutTail = appendOutputTail(this._stdoutTail, finalStr);
          const str = this.streamManager.processChunk(false, finalStr);
          this.streamManager.addLength(false, str.length);
          this.streamManager.writeData(false, str, this.payload.stdoutFile, this.payload.stderrFile);
        }
      }
      const str = this.streamManager.flushChunk(false);
      if (str) { this.streamManager.addLength(false, str.length); this.streamManager.writeData(false, str, this.payload.stdoutFile, this.payload.stderrFile); }
    }
    if (this.child.stderr) {
      const trailingErr = this.stderrDecoder.end();
      if (trailingErr) {
        this._stderrTail = appendOutputTail(this._stderrTail, trailingErr);
        const str = this.streamManager.processChunk(true, trailingErr);
        this.streamManager.addLength(true, str.length);
        this.streamManager.writeData(true, str, this.payload.stdoutFile, this.payload.stderrFile);
      }
      const str = this.streamManager.flushChunk(true);
      if (str) { this.streamManager.addLength(true, str.length); this.streamManager.writeData(true, str, this.payload.stdoutFile, this.payload.stderrFile); }
    }
  }

  public async closeFileStreams(): Promise<void> {
    const timeoutMs = hasWebhookStream(this.payload)
      ? Math.min(Math.max(2000, (this.payload.webhookTimeoutMs ?? 5000) + 500), 15000)
      : 2000;
    await closeStreamsWithTimeout([this.outStream, this.errStream], timeoutMs);
  }
  public destroyStreams(): void {
    this.aborted = true;
    this.clearAllTimers();
    if (this.child.stdout) this.child.stdout.destroy();
    if (this.child.stderr) this.child.stderr.destroy();
    if (this.child.stdin) this.child.stdin.destroy();
  }
}
