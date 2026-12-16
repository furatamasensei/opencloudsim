// Long-lived video source for the simulator's display. Prefers MJPEG frames from `idb video-stream`
// (no inter-frame reordering, so latency stays low), falls back to H.264, and can also use the
// optional native Swift capture helper when present.
import { spawn, type ChildProcessByStdio } from 'node:child_process';
import { statSync } from 'node:fs';
import { join } from 'node:path';
import type { Readable } from 'node:stream';
import { H264AnnexBParser, type VideoAccessUnit } from './h264';

type VideoProcess = ChildProcessByStdio<null, Readable, Readable>;
type VideoFormat = 'h264' | 'mjpeg';

export interface VideoStreamHandlers {
  onConfig: (codec: string) => void;
  onAccessUnit: (unit: VideoAccessUnit) => void;
  /** Complete JPEG frame when streaming MJPEG. */
  onJpeg?: (jpeg: Uint8Array) => void;
  onStop: (reason: string) => void;
  /** Normalized device-screen rect inside the captured window plus the window's aspect ratio. */
  onMeta?: (meta: { screen: [number, number, number, number]; aspect: number }) => void;
}

const CAPTURE_BIN_NAME = 'opencloudsim-capture';
const JPEG_SOI = Buffer.from([0xff, 0xd8]);
const JPEG_EOI = Buffer.from([0xff, 0xd9]);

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
  private requested: { fps: number; scale: number; quality: number; format: VideoFormat } = {
    fps: 15,
    scale: 0.25,
    quality: 0.25,
    format: 'mjpeg',
  };
  private sawOutput = false;
  private unitsEmitted = 0;
  private captureWatchdog: ReturnType<typeof setTimeout> | null = null;
  private idbFormat: VideoFormat = 'h264';
  private triedH264 = false;
  private jpegConfigSent = false;
  private mjpegBuffer: Buffer = Buffer.alloc(0);
  private captureBuffer: Buffer = Buffer.alloc(0);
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
    private readonly opts: {
      fps?: number;
      scaleFactor?: number;
      quality?: number;
      captureBin?: string | null;
      format?: VideoFormat;
    } = {},
  ) {
    this.log = log;
    this.parser = new H264AnnexBParser((unit) => this.handleUnit(unit));
  }

  private handleUnit(unit: VideoAccessUnit): void {
    if (this.stopped) return;
    this.unitsEmitted++;
    if (unit.codec && unit.codec !== this.lastCodec) {
      this.lastCodec = unit.codec;
      this.handlers.onConfig(unit.codec);
    }
    this.handlers.onAccessUnit(unit);
  }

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

  /** Splits the MJPEG stdout stream on JPEG SOI/EOI markers. */
  private pushMjpegBytes(chunk: Buffer): void {
    this.mjpegBuffer = this.mjpegBuffer.length ? Buffer.concat([this.mjpegBuffer, chunk]) : Buffer.from(chunk);
    for (;;) {
      const soi = this.mjpegBuffer.indexOf(JPEG_SOI);
      if (soi === -1) {
        if (this.mjpegBuffer.length > 1) this.mjpegBuffer = this.mjpegBuffer.subarray(this.mjpegBuffer.length - 1);
        return;
      }
      if (soi > 0) this.mjpegBuffer = this.mjpegBuffer.subarray(soi);
      const eoi = this.mjpegBuffer.indexOf(JPEG_EOI, 2);
      if (eoi === -1) return;
      const frame = new Uint8Array(this.mjpegBuffer.subarray(0, eoi + 2));
      this.mjpegBuffer = this.mjpegBuffer.subarray(eoi + 2);
      this.unitsEmitted++;
      this.sawOutput = true;
      if (!this.jpegConfigSent) {
        this.jpegConfigSent = true;
        this.handlers.onConfig('mjpeg');
      }
      this.handlers.onJpeg?.(frame);
    }
  }

  start(): void {
    const fps = this.opts.fps ?? Number(process.env.IOS_VIDEO_FPS ?? 15);
    const scale = this.opts.scaleFactor ?? Number(process.env.IOS_VIDEO_SCALE ?? 0.25);
    const quality = this.opts.quality ?? Number(process.env.IOS_VIDEO_QUALITY ?? 0.25);
    const format: VideoFormat = this.opts.format ?? (process.env.IOS_VIDEO_FORMAT === 'h264' ? 'h264' : 'mjpeg');
    this.requested = { fps, scale, quality, format };
    const capture = this.opts.captureBin !== undefined ? this.opts.captureBin : findCaptureBin();
    if (capture) {
      this.spawnCapture(capture);
      return;
    }
    this.spawnIdb(format);
  }

  private spawnCapture(bin: string): void {
    const { fps, scale } = this.requested;
    let proc: VideoProcess;
    try {
      proc = spawn(bin, ['--fps', String(fps), '--scale', String(scale)], { stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
      this.log(`native capture could not start (${error instanceof Error ? error.message : String(error)}); using idb video-stream`);
      this.spawnIdb(this.requested.format);
      return;
    }
    this.proc = proc;
    this.source = 'capture';
    this.sawOutput = false;
    this.unitsEmitted = 0;
    // ScreenCaptureKit delivers nothing useful on a headless runner: fall back quickly.
    this.captureWatchdog = setTimeout(() => {
      if (this.stopped || this.source !== 'capture' || this.unitsEmitted >= 3) return;
      this.log('native capture produced no frames; using idb video-stream');
      this.captureFailure = 'watchdog: no frames';
      try {
        proc.kill('SIGTERM');
      } catch {}
      this.proc = null;
      this.fallbackToIdb();
    }, 5000);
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
      if (this.source !== 'capture') return;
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
    if (this.captureWatchdog) {
      clearTimeout(this.captureWatchdog);
      this.captureWatchdog = null;
    }
    this.sawOutput = false;
    this.spawnIdb(this.requested.format);
  }

  private spawnIdb(format: VideoFormat): void {
    const { fps, scale, quality } = this.requested;
    const args = [
      'video-stream',
      '--format',
      format,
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
    this.idbFormat = format;
    this.sawOutput = false;
    this.unitsEmitted = 0;
    this.mjpegBuffer = Buffer.alloc(0);
    this.jpegConfigSent = false;
    this.lastCodec = '';
    let stderr = '';
    proc.stdout.on('data', (chunk: Buffer) => {
      if (this.idbFormat === 'mjpeg') this.pushMjpegBytes(chunk);
      else this.parser.push(chunk);
    });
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
      const detail = stderr.trim().split('\n').slice(-2).join(' ').slice(-240);
      // MJPEG needs a hardware encoder the runner may lack: fall back to H.264 once.
      if (this.idbFormat === 'mjpeg' && this.unitsEmitted === 0 && !this.triedH264) {
        this.triedH264 = true;
        this.proc = null;
        this.log(`idb mjpeg produced no frames (code=${code} signal=${signal ?? 'none'}): ${detail}; retrying with h264`);
        this.spawnIdb('h264');
        return;
      }
      this.stopped = true;
      this.proc = null;
      this.log(`idb video-stream exited (code=${code} signal=${signal ?? 'none'}): ${detail}`);
      this.handlers.onStop(detail || `video-stream exited (code ${code})`);
    });
  }

  stop(): void {
    this.stopped = true;
    if (this.captureWatchdog) {
      clearTimeout(this.captureWatchdog);
      this.captureWatchdog = null;
    }
    const proc = this.proc;
    this.proc = null;
    if (!proc) return;
    try {
      proc.kill('SIGTERM');
    } catch {}
  }
}
