// Long-lived `idb video-stream --format h264` process that yields real video frames from
// the simulator's display (no screenshot polling). Falls back silently when idb is absent.
import { spawn, type ChildProcessByStdio } from 'node:child_process';
import type { Readable } from 'node:stream';
import { H264AnnexBParser, type VideoAccessUnit } from './h264';

type VideoProcess = ChildProcessByStdio<null, Readable, Readable>;

export interface VideoStreamHandlers {
  onConfig: (codec: string) => void;
  onAccessUnit: (unit: VideoAccessUnit) => void;
  onStop: (reason: string) => void;
}

export class IdbVideoStreamer {
  private proc: VideoProcess | null = null;
  private stopped = false;
  private lastCodec = '';
  private readonly parser: H264AnnexBParser;
  private readonly log: (message: string) => void;

  constructor(
    private readonly idb: string,
    private readonly udid: string,
    private readonly handlers: VideoStreamHandlers,
    log: (message: string) => void = () => {},
    private readonly opts: { fps?: number; scaleFactor?: number; quality?: number } = {},
  ) {
    this.log = log;
    this.parser = new H264AnnexBParser((unit) => {
      if (this.stopped) return;
      if (unit.codec && unit.codec !== this.lastCodec) {
        this.lastCodec = unit.codec;
        this.handlers.onConfig(unit.codec);
      }
      this.handlers.onAccessUnit(unit);
    });
  }

  start(): void {
    // Every byte here crosses a free tunnel and costs CPU the input path also needs: 24fps at
    // 0.4 scale keeps frames under the proxy's sweet spot instead of arriving in multi-second bursts.
    const fps = this.opts.fps ?? Number(process.env.IOS_VIDEO_FPS ?? 24);
    const scale = this.opts.scaleFactor ?? Number(process.env.IOS_VIDEO_SCALE ?? 0.4);
    const quality = this.opts.quality ?? Number(process.env.IOS_VIDEO_QUALITY ?? 0.35);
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
