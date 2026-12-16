// Long-lived video source for the simulator's display. Prefers the native Swift capture helper
// (ScreenCaptureKit + VideoToolbox), and falls back to `idb video-stream --format h264` when it is
// absent or fails, so a runner without the helper still streams real frames.
import { spawn, type ChildProcessByStdio } from 'node:child_process';
import { statSync } from 'node:fs';
import { join } from 'node:path';
import type { Readable } from 'node:stream';
import { H264AnnexBParser, type VideoAccessUnit } from './h264';

type VideoProcess = ChildProcessByStdio<null, Readable, Readable>;

export interface VideoStreamHandlers {
  onConfig: (codec: string) => void;
  onAccessUnit: (unit: VideoAccessUnit) => void;
  onStop: (reason: string) => void;
  /** Normalized device-screen rect inside the captured window plus the window's aspect ratio. */
  onMeta?: (meta: { screen: [number, number, number, number]; aspect: number }) => void;
}

const CAPTURE_BIN_NAME = 'opencloudsim-capture';

function findCaptureBin(): string | null {
  if (process.env.IOS_CAPTURE === '0') return null;
  if (process.env.IOS_CAPTURE_BIN) return process.env.IOS_CAPTURE_BIN;
  const delimiter = process.platform === 'win32' ? ';' : ':';
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, CAPTURE_BIN_NAME);
    try {
      if (statSync(candidate).isFile()) return candidate;
    } catch {}
  }
  return null;
}

export class IdbVideoStreamer {
  private proc: VideoProcess | null = null;
  private stopped = false;
  private lastCodec = '';
  private readonly parser: H264AnnexBParser;
  private readonly log: (message: string) => void;
  private requested = { fps: 30, scale: 0.5, quality: 0.4 };
  private sawOutput = false;
  /** Which source is currently feeding frames, for diagnostics. */
  source: 'capture' | 'idb' | '' = '';
  captureFailure = '';

  get diagnostics(): { source: string; captureFailure: string } {
    return { source: this.source, captureFailure: this.captureFailure };
  }

  constructor(
    private readonly idb: string,
    private readonly udid: string,
    private readonly handlers: VideoStreamHandlers,
    log: (message: string) => void = () => {},
    private readonly opts: { fps?: number; scaleFactor?: number; quality?: number; captureBin?: string | null } = {},
  ) {
    this.log = log;
    this.parser = new H264AnnexBParser((unit) => this.handleUnit(unit));
  }

  private handleUnit(unit: VideoAccessUnit): void {
    if (this.stopped) return;
    if (unit.codec && unit.codec !== this.lastCodec) {
      this.lastCodec = unit.codec;
      this.handlers.onConfig(unit.codec);
    }
    this.handlers.onAccessUnit(unit);
  }

  private captureBuffer: Buffer = Buffer.alloc(0);

  /** Native helper frames each access unit as [u32 length][Annex B bytes]. */
  private pushCaptureBytes(chunk: Buffer): void {
    this.captureBuffer = this.captureBuffer.length ? Buffer.concat([this.captureBuffer, chunk]) : Buffer.from(chunk);
    for (;;) {
      if (this.captureBuffer.length < 4) return;
      const length = this.captureBuffer.readUInt32BE(0);
      if (length === 0) {
        this.captureBuffer = this.captureBuffer.subarray(4);
        continue;
      }
      if (this.captureBuffer.length < 4 + length) return;
      const frame = this.captureBuffer.subarray(4, 4 + length);
      this.captureBuffer = this.captureBuffer.subarray(4 + length);
      // One complete access unit per frame: parse it now instead of holding it for the next NAL.
      const parser = new H264AnnexBParser((unit) => this.handleUnit(unit));
      parser.push(frame);
      parser.flush();
    }
  }

  start(): void {
    // 60fps halves the wait for the next frame after input; 0.5 scale keeps text legible and
    // throughput stays well under the tunnel's capacity.
    const fps = this.opts.fps ?? Number(process.env.IOS_VIDEO_FPS ?? 60);
    const scale = this.opts.scaleFactor ?? Number(process.env.IOS_VIDEO_SCALE ?? 0.5);
    const quality = this.opts.quality ?? Number(process.env.IOS_VIDEO_QUALITY ?? 0.4);
    this.requested = { fps, scale, quality };
    const capture = this.opts.captureBin !== undefined ? this.opts.captureBin : findCaptureBin();
    if (capture) {
      this.spawnCapture(capture);
      return;
    }
    this.spawnIdb();
  }

  private spawnCapture(bin: string): void {
    const { fps, scale } = this.requested;
    let proc: VideoProcess;
    try {
      proc = spawn(bin, ['--fps', String(fps), '--scale', String(scale)], { stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
      this.log(`native capture could not start (${error instanceof Error ? error.message : String(error)}); using idb video-stream`);
      this.spawnIdb();
      return;
    }
    this.proc = proc;
    this.source = 'capture';
    this.sawOutput = false;
    proc.stdout.on('data', (chunk: Buffer) => {
      this.sawOutput = true;
      this.pushCaptureBytes(chunk);
    });
    let pending = '';
    let stderrTail = '';
    proc.stderr.setEncoding('utf8');
    proc.stderr.on('data', (chunk: string) => {
      pending += chunk;
      for (;;) {
        const nl = pending.indexOf('\n');
        if (nl === -1) break;
        const line = pending.slice(0, nl).trim();
        pending = pending.slice(nl + 1);
        if (line.startsWith('META ')) {
          try {
            const meta = JSON.parse(line.slice(5)) as { screen?: unknown; aspect?: unknown };
            const screen = meta.screen;
            const aspect = typeof meta.aspect === 'number' && meta.aspect > 0 ? meta.aspect : 0;
            if (Array.isArray(screen) && screen.length === 4 && screen.every((n) => typeof n === 'number') && aspect) {
              this.handlers.onMeta?.({ screen: screen as [number, number, number, number], aspect });
            }
          } catch {}
        } else if (line) {
          this.log(`capture: ${line}`);
        }
      }
      stderrTail = (stderrTail + chunk).slice(-400);
    });
    proc.on('error', (error) => {
      if (this.stopped) return;
      this.proc = null;
      this.captureFailure = error.message;
      this.log(`native capture failed (${error.message}); using idb video-stream`);
      this.fallbackToIdb();
    });
    proc.on('exit', (code, signal) => {
      if (this.stopped) return;
      this.proc = null;
      const detail = stderrTail.trim().split('\n').slice(-2).join(' ').slice(-200);
      this.captureFailure = `exit ${code}/${signal ?? 'none'}: ${detail}`;
      this.log(`native capture exited (code=${code} signal=${signal ?? 'none'}): ${detail}; using idb video-stream`);
      this.captureBuffer = Buffer.alloc(0);
      this.fallbackToIdb();
    });
  }

  private fallbackToIdb(): void {
    if (this.stopped) return;
    this.sawOutput = false;
    this.spawnIdb();
  }

  private spawnIdb(): void {
    const { fps, scale, quality } = this.requested;
    const args = [
      'video-stream',
      '--format',
      'h264',
      '--fps',
      String(fps),
      '--scale-factor',
      String(scale),
      '--compression-quality',
      String(quality),
      '--udid',
      this.udid,
    ];
    let proc: VideoProcess;
    try {
      // idb is a Python CLI: piped stdout is block-buffered without this and arrives as multi-second bursts.
      proc = spawn(this.idb, args, { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, PYTHONUNBUFFERED: '1' } });
    } catch (error) {
      this.stopped = true;
      this.handlers.onStop(error instanceof Error ? error.message : String(error));
      return;
    }
    this.proc = proc;
    this.source = 'idb';
    let stderr = '';
    proc.stdout.on('data', (chunk: Buffer) => this.parser.push(chunk));
    proc.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
      if (stderr.length > 2000) stderr = stderr.slice(-2000);
    });
    proc.on('error', (error) => {
      if (this.stopped) return;
      this.stopped = true;
      this.proc = null;
      this.handlers.onStop(`idb video-stream failed to start: ${error.message}`);
    });
    proc.on('exit', (code, signal) => {
      this.parser.flush();
      if (this.stopped) return;
      this.stopped = true;
      this.proc = null;
      const detail = stderr.trim().split('\n').slice(-2).join(' ').slice(-240);
      this.log(`idb video-stream exited (code=${code} signal=${signal ?? 'none'}): ${detail}`);
      this.handlers.onStop(detail || `video-stream exited (code ${code})`);
    });
  }

  stop(): void {
    this.stopped = true;
    const proc = this.proc;
    this.proc = null;
    if (!proc) return;
    try {
      proc.kill('SIGTERM');
    } catch {}
  }
}
