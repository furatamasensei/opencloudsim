// Owns the single simulator session shown to browsers: either the local native iOS
// Simulator (macOS + simctl) or a remote macOS device node that connects over WebSocket.
import { createHash } from 'node:crypto';
import {
  findExecutable,
  IosSimulator,
  listIphones,
  nativeIosSupported,
  pickDevice,
  type ExecFn,
  type Frame,
  type Platform,
} from './ios-simulator';
import { parseSimInput, type SimInput } from './sim-input';
import { IdbVideoStreamer } from './video-stream';


export type SimulatorState = 'stopped' | 'booting' | 'running' | 'error' | 'unavailable';
export type SimulatorSubscriber = (message: unknown) => void;
export type NodeSender = (message: unknown) => void;

export interface ManagerOptions {
  platform?: Platform;
  hasXcrun?: boolean;
  run?: ExecFn;
  idbPath?: string | null;
  frameIntervalMs?: number;
  bootTimeoutMs?: number;
  healthIntervalMs?: number;
  rebootBaseMs?: number;
  rebootMaxMs?: number;
  log?: (message: string) => void;
}

export interface DeviceIdentity {
  name: string;
  udid: string;
  runtime: string;
}

interface FrameMessage {
  type: 'frame';
  mime: string;
  data: string;
  width: number;
  height: number;
}

export interface SimulatorSnapshot {
  type: 'state';
  state: SimulatorState;
  error: string | null;
  nativeIos: boolean;
  platform: string;
  remote: boolean;
  device: DeviceIdentity | null;
  width: number;
  height: number;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function hashFrame(data: Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

export class SimulatorManager {
  readonly supported: boolean;
  readonly platform: Platform;
  state: SimulatorState;
  error: string | null;

  private sim: IosSimulator | null = null;
  private node: NodeSender | null = null;
  private device: DeviceIdentity | null = null;
  private lastFrame: FrameMessage | null = null;
  private lastFrameHash = '';
  private starting: Promise<void> | null = null;
  private frameTimer: ReturnType<typeof setInterval> | null = null;
  private healthTimer: ReturnType<typeof setInterval> | null = null;
  private rebootTimer: ReturnType<typeof setTimeout> | null = null;
  private rebooting = false;
  private stopping = false;
  private rebootDelayMs: number;
  private readonly healthIntervalMs: number;
  private readonly rebootBaseMs: number;
  private readonly rebootMaxMs: number;
  private capturing = false;
  private video: IdbVideoStreamer | null = null;
  private videoActive = false;
  private videoStatsTimer: ReturnType<typeof setInterval> | null = null;
  private videoBucketTimer: ReturnType<typeof setInterval> | null = null;
  /** Live diagnostics: how often the video pipeline restarts and what it produces. */
  private videoRestarts = 0;
  private videoFps: number | null = null;
  private videoStopReason = '';
  private videoBuckets: number[] = [];
  /** Drag coalescing: one move in flight, only the newest waiting; stats are per gesture. */
  private moves = { inFlight: false, next: null as SimInput | null, sent: 0, dropped: 0, maxMs: 0 };
  private readonly subscribers = new Set<SimulatorSubscriber>();
  private readonly opts: ManagerOptions;
  private readonly frameIntervalMs: number;
  private readonly log: (message: string) => void;

  constructor(opts: ManagerOptions = {}) {
    this.opts = opts;
    this.platform = opts.platform ?? process.platform;
    const hasXcrun = opts.hasXcrun ?? findExecutable('xcrun') !== null;
    this.supported = nativeIosSupported(this.platform, hasXcrun);
    this.frameIntervalMs = opts.frameIntervalMs ?? 150;
    this.healthIntervalMs = opts.healthIntervalMs ?? 10_000;
    this.rebootBaseMs = opts.rebootBaseMs ?? 2_000;
    this.rebootMaxMs = opts.rebootMaxMs ?? 30_000;
    this.rebootDelayMs = this.rebootBaseMs;
    this.log = opts.log ?? ((message) => console.log(`[opencloudsim] ${message}`));
    this.state = this.supported ? 'stopped' : 'unavailable';
    this.error = this.supported ? null : this.waitingMessage();
  }

  private waitingMessage(): string {
    return `No local native iOS Simulator here: this server runs on ${this.platform}, while Apple's Simulator needs macOS with Xcode (xcrun simctl). Waiting for a macOS device node (GitHub Actions workflow "iOS device node (CI)") to connect…`;
  }

  get hasNode(): boolean {
    return this.node !== null;
  }

  snapshot(): SimulatorSnapshot {
    return {
      type: 'state',
      state: this.state,
      error: this.error,
      nativeIos: this.supported,
      platform: this.platform,
      remote: this.node !== null,
      device: this.device,
      width: this.lastFrame?.width ?? 0,
      height: this.lastFrame?.height ?? 0,
    };
  }

  /** Adds a live browser client, sends the current state/frame, and boots locally if needed. */
  subscribe(subscriber: SimulatorSubscriber): () => void {
    this.subscribers.add(subscriber);
    this.deliver(subscriber, this.snapshot());
    if (this.lastFrame) this.deliver(subscriber, this.lastFrame);
    if (!this.node && (this.state === 'stopped' || this.state === 'error')) void this.start();
    else if (!this.node && this.state === 'running' && this.sim) this.restartVideo();
    return () => {
      this.subscribers.delete(subscriber);
      if (this.subscribers.size === 0) this.stopVideo(false);
    };
  }

  /**
   * Registers a remote macOS device node as the active simulator backend.
   * Only one node is used at a time; the newest connection wins.
   */
  attachNode(send: NodeSender): () => void {
    this.node = send;
    this.device = null;
    this.lastFrame = null;
    this.lastFrameHash = '';
    this.state = 'booting';
    this.error = null;
    this.broadcastState();
    return () => {
      if (this.node !== send) return;
      this.node = null;
      this.device = null;
      this.lastFrame = null;
      this.lastFrameHash = '';
      this.state = this.supported ? 'stopped' : 'unavailable';
      this.error = this.supported ? null : this.waitingMessage();
      this.broadcastState();
    };
  }

  /** Handles messages sent by a remote device node (relayed verbatim to browser clients). */
  handleNodeMessage(raw: unknown): void {
    if (!raw || typeof raw !== 'object') return;
    const msg = raw as Record<string, unknown>;
    if (msg.type === 'state') {
      if (msg.state === 'booting') {
        this.state = 'booting';
        this.error = null;
        this.broadcastState();
      } else if (msg.state === 'running') {
        this.state = 'running';
        this.error = null;
        const device = msg.device as Record<string, unknown> | undefined;
        if (device && typeof device.name === 'string' && typeof device.udid === 'string' && typeof device.runtime === 'string') {
          this.device = { name: device.name, udid: device.udid, runtime: device.runtime };
        }
        this.broadcastState();
      } else if (msg.state === 'error') {
        this.state = 'error';
        this.error = typeof msg.error === 'string' && msg.error ? msg.error.slice(0, 500) : 'Remote simulator failed';
        this.broadcastState();
      } else if (msg.state === 'stopped') {
        this.state = 'stopped';
        this.error = null;
        this.broadcastState();
      }
      return;
    }
    if (msg.type === 'frame') {
      if (typeof msg.data !== 'string') return;
      if (!['image/png', 'image/jpeg', 'image/svg+xml'].includes(String(msg.mime))) return;
      const width = Number(msg.width);
      const height = Number(msg.height);
      this.lastFrame = {
        type: 'frame',
        mime: String(msg.mime),
        data: msg.data,
        width: Number.isFinite(width) ? width : 0,
        height: Number.isFinite(height) ? height : 0,
      };
      this.broadcast(this.lastFrame);
      return;
    }
    if (msg.type === 'notice') {
      this.broadcast({
        type: 'notice',
        level: msg.level === 'error' ? 'error' : 'info',
        message: String(msg.message ?? '').slice(0, 500),
      });
    }
  }

  start(): Promise<void> {
    if (this.node) return Promise.resolve();
    if (!this.supported) {
      this.state = 'unavailable';
      this.error = this.waitingMessage();
      this.broadcastState();
      return Promise.resolve();
    }
    if (this.state === 'running' || this.starting || this.rebooting || this.rebootTimer !== null) {
      return this.starting ?? Promise.resolve();
    }

    this.state = 'booting';
    this.error = null;
    this.broadcastState();

    const boot = (async () => {
      try {
        if (!this.sim) {
          const devices = await listIphones(this.opts.run);
          const wanted = process.env.IOS_SIM_DEVICE;
          const device = pickDevice(devices, wanted);
          if (!device) {
            throw new Error(
              wanted
                ? `No available iPhone simulator matches IOS_SIM_DEVICE="${wanted}". Install an iOS Simulator runtime in Xcode.`
                : 'No iPhone simulator is installed. Open Xcode › Settings › Components and install an iOS Simulator runtime.',
            );
          }
          this.sim = new IosSimulator(device, {
            run: this.opts.run,
            idbPath: this.opts.idbPath,
            bootTimeoutMs: this.opts.bootTimeoutMs,
          });
        }
        const first = await this.sim.start();
        const firstMessage = this.frameMessage(first);
        this.device = { name: this.sim.device.name, udid: this.sim.device.udid, runtime: this.sim.device.runtime };
        this.lastFrame = firstMessage;
        this.lastFrameHash = hashFrame(first.data);
        this.state = 'running';
        this.error = null;
        this.rebootDelayMs = this.rebootBaseMs;
        this.log(`simulator running: ${this.sim.device.name} (${this.sim.device.runtime})`);
        this.startFrameLoop();
        this.startHealthLoop();
        this.broadcastState();
        this.broadcast(firstMessage);
        if (this.subscribers.size > 0) this.restartVideo();
      } catch (error) {
        this.stopHealthLoop();
        this.error = errorMessage(error);
        this.state = 'error';
        this.log(`simulator failed: ${this.error}`);
        this.broadcastState();
        const failed = this.sim;
        this.sim = null;
        this.device = null;
        this.lastFrame = null;
        this.lastFrameHash = '';
        if (failed) await failed.stop().catch(() => {});
      } finally {
        this.starting = null;
      }
    })();
    this.starting = boot;
    return boot;
  }

  /** Live pipeline diagnostics for the operator probe; no secrets, no device data. */
  stats(): Record<string, unknown> {
    return {
      state: this.state,
      subscribers: this.subscribers.size,
      videoActive: this.videoActive,
      videoRestarts: this.videoRestarts,
      videoFps: this.videoFps ?? 15,
      videoStopReason: this.videoStopReason,
      ausPerSecond: this.videoBuckets,
      lastCaptureMs: this.sim?.lastCaptureMs ?? 0,
      videoSource: this.video?.diagnostics.source ?? '',
      videoCaptureFailure: this.video?.diagnostics.captureFailure ?? '',
      input: this.sim?.inputDiagnostics() ?? null,
    };
  }

  /** Handles raw input from a browser. Invalid input is ignored; device errors become notices. */
  input(raw: unknown, cid?: unknown): void {
    if (this.state !== 'running') return;
    const event = parseSimInput(raw);
    if (!event) {
      this.log(`input ignored (invalid): ${JSON.stringify(raw).slice(0, 120)}`);
      return;
    }
    const kind = event.type === 'touch' ? `touch:${event.action}` : event.type;
    // Drag samples stream at up to 50 Hz: log and acknowledge only the press and release.
    const quiet = event.type === 'touch' && event.action === 'move';
    const receivedAt = Date.now();
    if (!quiet) this.log(`input received ${kind} ${JSON.stringify(event).slice(0, 160)}`);
    if (this.node) {
      try {
        this.node({ type: 'input', event });
      } catch {}
      return;
    }
    if (!this.sim) return;
    const sim = this.sim;
    const moves = this.moves;
    if (quiet) {
      this.sendMove(sim, event);
      return;
    }
    // Press/release carry their own point: a move still waiting would land after them, stale.
    if (moves.next) {
      moves.next = null;
      moves.dropped++;
    }
    void sim
      .input(event)
      .then(() => {
        const ms = Date.now() - receivedAt;
        let gesture: { count: number; dropped: number; maxMs: number } | undefined;
        if (kind === 'touch:up' && moves.sent + moves.dropped > 0) {
          gesture = { count: moves.sent, dropped: moves.dropped, maxMs: moves.maxMs };
          this.log(`gesture moves ${gesture.count}, dropped ${gesture.dropped}, slowest ${gesture.maxMs}ms`);
          moves.sent = 0;
          moves.dropped = 0;
          moves.maxMs = 0;
        }
        this.log(`input done ${kind} in ${ms}ms`);
        this.broadcast({ type: 'input-ack', ok: true, kind, ms, cid, moves: gesture });
      })
      .catch((error) => {
        const ms = Date.now() - receivedAt;
        const message = errorMessage(error);
        this.log(`input failed ${kind} in ${ms}ms: ${message}`);
        this.broadcast({ type: 'notice', level: 'error', message });
        this.broadcast({ type: 'input-ack', ok: false, kind, ms, error: message, cid });
      });
  }

  /**
   * The idb worker runs commands one at a time, so 50 Hz drag samples used to pile up for seconds.
   * Keep one move in flight and only the newest waiting: the finger position is all that matters.
   */
  private sendMove(sim: IosSimulator, event: SimInput): void {
    const moves = this.moves;
    if (moves.inFlight) {
      if (moves.next) moves.dropped++;
      moves.next = event;
      return;
    }
    moves.inFlight = true;
    const startedAt = Date.now();
    void sim
      .input(event)
      .catch((error) => {
        const message = errorMessage(error);
        this.log(`input failed touch:move: ${message}`);
        this.broadcast({ type: 'notice', level: 'error', message });
      })
      .finally(() => {
        moves.maxMs = Math.max(moves.maxMs, Date.now() - startedAt);
        moves.sent++;
        moves.inFlight = false;
        const next = moves.next;
        moves.next = null;
        if (next && this.sim === sim) this.sendMove(sim, next);
      });
  }

  async install(zipPath: string, filename: string): Promise<string> {
    if (this.node) throw new Error('Installing apps is only supported when the simulator runs on the same macOS server');
    if (this.state !== 'running' || !this.sim) throw new Error('The simulator is not running yet');
    return this.sim.install(zipPath, filename);
  }

  async stop(): Promise<void> {
    this.stopping = true;
    this.stopVideo(false);
    this.stopHealthLoop();
    if (this.node) {
      const send = this.node;
      this.node = null;
      this.device = null;
      this.lastFrame = null;
      this.lastFrameHash = '';
      this.state = this.supported ? 'stopped' : 'unavailable';
      this.error = this.supported ? null : this.waitingMessage();
      try {
        send({ type: 'stop' });
      } catch {}
      this.broadcastState();
      this.stopping = false;
      return;
    }
    // Let an in-flight boot settle first so no simulator is left booted and untracked.
    if (this.starting) await this.starting.catch(() => {});
    this.stopFrameLoop();
    const current = this.sim;
    this.sim = null;
    this.device = null;
    this.lastFrame = null;
    this.lastFrameHash = '';
    this.state = this.supported ? 'stopped' : 'unavailable';
    this.error = this.supported ? null : this.waitingMessage();
    if (current) await current.stop().catch(() => {});
    this.broadcastState();
    this.stopping = false;
  }

  /** Stops timers, subscribers and the simulator (used by tests). */
  async dispose(): Promise<void> {
    this.stopping = true;
    this.stopVideo(false);
    this.stopHealthLoop();
    if (this.starting) await this.starting.catch(() => {});
    this.stopFrameLoop();
    const current = this.sim;
    this.sim = null;
    this.node = null;
    this.subscribers.clear();
    if (current) await current.stop().catch(() => {});
    this.stopping = false;
  }

  /** Starts (or restarts) the H.264 video stream for the current simulator. */
  private restartVideo(): void {
    this.videoRestarts++;
    this.stopVideo(false);
    const sim = this.sim;
    const idb = sim?.idbExecutable;
    if (!sim || !idb || process.env.IOS_VIDEO === '0') return;
    // Per-second buckets tell a busy encoder apart from a buffering transport.
    const stats = { current: 0, bytes: 0, buckets: [] as number[] };
    this.videoBucketTimer = setInterval(() => {
      stats.buckets.push(stats.current);
      stats.current = 0;
      if (stats.buckets.length > 10) stats.buckets.shift();
      this.videoBuckets = stats.buckets.slice(-5);
    }, 1000);
    this.videoStatsTimer = setInterval(() => {
      const recent = stats.buckets.slice(-5);
      const aus = recent.reduce((a, b) => a + b, 0);
      if (!aus) return;
      const peak = Math.max(...recent);
      const zeros = recent.filter((n) => n === 0).length;
      const kbps = Math.round(stats.bytes / recent.length / 1024);
      this.log(`video ${(aus / recent.length).toFixed(1)} fps, ${kbps} KB/s, peak ${peak}/s, idle ${zeros}s`);
      this.broadcast({ type: 'video-produced', fps: Math.round(aus / recent.length), kbps, peak, zeros });
      stats.bytes = 0;
    }, 5000);
    // Static screens repeat identical JPEG frames: skip them so idle video costs no bandwidth.
    let lastJpegHash = '';
    let streamer: IdbVideoStreamer;
    streamer = new IdbVideoStreamer(
      idb,
      sim.device.udid,
      {
        onConfig: (codec) => {
          if (this.video !== streamer) return;
          this.videoActive = true;
          this.broadcast({ type: 'video-config', codec });
        },
        onJpeg: (jpeg) => {
          if (this.video !== streamer) return;
          this.videoActive = true;
          const hash = createHash('sha1').update(jpeg).digest('hex');
          if (hash === lastJpegHash) return;
          lastJpegHash = hash;
          const out = new Uint8Array(jpeg.length + 1);
          out[0] = 2;
          out.set(jpeg, 1);
          stats.current++;
          stats.bytes += out.length;
          this.broadcast(out);
        },
        onMeta: (meta) => {
          if (this.video !== streamer) return;
          this.broadcast({ type: 'video-meta', screen: meta.screen, aspect: meta.aspect });
        },
        onAccessUnit: (unit) => {
          if (this.video !== streamer) return;
          this.videoActive = true;
          const out = new Uint8Array(unit.data.length + 2);
          out[0] = 1;
          out[1] = unit.key ? 1 : 0;
          out.set(unit.data, 2);
          stats.current++;
          stats.bytes += out.length;
          this.broadcast(out);
        },
        onStop: (reason) => {
          if (this.video !== streamer) return;
          this.video = null;
          const wasActive = this.videoActive;
          this.videoActive = false;
          this.videoStopReason = reason || 'stopped';
          if (reason) this.log(`video stream stopped: ${reason}`);
          if (reason) {
            this.broadcast({
              type: 'notice',
              level: 'error',
              message: `H.264 streaming unavailable (${reason}); showing JPEG frames.`,
            });
          }
          if (wasActive) this.broadcast({ type: 'video-stop' });
          void this.checkHealth();
        },
      },
      this.log,
      this.videoFps ? { fps: this.videoFps } : {},
    );
    this.video = streamer;
    streamer.start();
  }

  private startHealthLoop(): void {
    if (this.healthTimer || !this.supported) return;
    this.healthTimer = setInterval(() => void this.checkHealth(), this.healthIntervalMs);
  }

  private stopHealthLoop(): void {
    if (this.healthTimer) {
      clearInterval(this.healthTimer);
      this.healthTimer = null;
    }
    if (this.rebootTimer) {
      clearTimeout(this.rebootTimer);
      this.rebootTimer = null;
    }
    this.rebootDelayMs = this.rebootBaseMs;
  }

  private async checkHealth(): Promise<void> {
    if (this.stopping || this.rebooting || this.rebootTimer !== null) return;
    if (this.state !== 'running' || !this.sim) return;
    const sim = this.sim;
    let alive = true;
    try {
      alive = await sim.isBooted();
    } catch {
      alive = false;
    }
    if (this.stopping || this.sim !== sim || this.state !== 'running' || this.rebooting) return;
    if (!alive) this.recoverSimulator(`simulator lost: ${sim.device.name} (${sim.device.udid}); rebooting`);
  }

  /** Reboots the exact device that died; never starts a second simulator. */
  private recoverSimulator(reason: string): void {
    if (this.stopping || this.rebooting || !this.sim) return;
    const sim = this.sim;
    this.rebooting = true;
    this.log(reason);
    this.stopVideo(false);
    this.stopFrameLoop();
    this.state = 'booting';
    this.error = null;
    this.broadcastState();
    let task: Promise<void> | undefined = undefined;
    task = (async () => {
      try {
        await sim.stop().catch(() => {});
        if (this.stopping || this.sim !== sim) return;
        const first = await sim.start();
        if (this.stopping || this.sim !== sim) return;
        const firstMessage = this.frameMessage(first);
        this.device = { name: sim.device.name, udid: sim.device.udid, runtime: sim.device.runtime };
        this.lastFrame = firstMessage;
        this.lastFrameHash = hashFrame(first.data);
        this.state = 'running';
        this.error = null;
        this.rebootDelayMs = this.rebootBaseMs;
        this.log(`simulator running: ${sim.device.name} (${sim.device.runtime})`);
        this.startFrameLoop();
        this.broadcastState();
        this.broadcast(firstMessage);
        if (this.subscribers.size > 0) this.restartVideo();
      } catch (error) {
        if (this.stopping || this.sim !== sim) return;
        this.error = errorMessage(error);
        this.log(`simulator reboot failed: ${this.error}`);
        this.broadcastState();
        this.scheduleReboot();
      } finally {
        if (this.starting === task) this.starting = null;
        this.rebooting = false;
      }
    })();
    this.starting = task;
  }

  private scheduleReboot(): void {
    if (this.stopping || this.rebootTimer !== null) return;
    const delay = this.rebootDelayMs;
    this.rebootDelayMs = Math.min(this.rebootDelayMs * 2, this.rebootMaxMs);
    this.log(`simulator reboot retry in ${delay}ms`);
    this.rebootTimer = setTimeout(() => {
      this.rebootTimer = null;
      const sim = this.sim;
      if (this.stopping || !sim || this.state !== 'booting') return;
      this.recoverSimulator(`simulator lost: ${sim.device.name} (${sim.device.udid}); rebooting`);
    }, delay);
  }

  /** Client-driven video rate: drop frame rate when input round-trips climb on slow links. */
  setVideoFps(fps: number): void {
    const clamped = Math.min(60, Math.max(10, Math.round(fps)));
    if (this.videoFps === clamped) return;
    this.videoFps = clamped;
    this.log(`video fps set to ${clamped}`);
    if (this.video && this.subscribers.size > 0) this.restartVideo();
  }

  private stopVideo(notify: boolean): void {
    if (this.videoStatsTimer) {
      clearInterval(this.videoStatsTimer);
      this.videoStatsTimer = null;
    }
    if (this.videoBucketTimer) {
      clearInterval(this.videoBucketTimer);
      this.videoBucketTimer = null;
    }
    const current = this.video;
    this.video = null;
    const wasActive = this.videoActive;
    this.videoActive = false;
    if (current) current.stop();
    if (notify && wasActive) this.broadcast({ type: 'video-stop' });
  }

  private frameMessage(frame: Frame): FrameMessage {
    return {
      type: 'frame',
      mime: frame.mime,
      data: Buffer.from(frame.data).toString('base64'),
      width: frame.width,
      height: frame.height,
    };
  }

  private deliver(subscriber: SimulatorSubscriber, message: unknown): void {
    try {
      subscriber(message);
    } catch {}
  }

  private broadcast(message: unknown): void {
    for (const subscriber of this.subscribers) this.deliver(subscriber, message);
  }

  private broadcastState(): void {
    this.broadcast(this.snapshot());
  }

  private startFrameLoop(): void {
    if (this.frameTimer) return;
    this.frameTimer = setInterval(() => void this.tick(), this.frameIntervalMs);
  }

  private stopFrameLoop(): void {
    if (!this.frameTimer) return;
    clearInterval(this.frameTimer);
    this.frameTimer = null;
  }

  private async tick(): Promise<void> {
    if (this.state !== 'running' || !this.sim || this.node || this.capturing || this.videoActive) return;
    // Nobody is watching: don't burn runner CPU on screenshots.
    if (this.subscribers.size === 0) return;
    this.capturing = true;
    try {
      const frame = await this.sim.capture();
      if (!frame || this.state !== 'running') return;
      const hash = hashFrame(frame.data);
      if (hash === this.lastFrameHash) return;
      const message = this.frameMessage(frame);
      this.lastFrame = message;
      this.lastFrameHash = hash;
      this.broadcast(message);
    } catch (error) {
      this.log(`capture error: ${errorMessage(error)}`);
    } finally {
      this.capturing = false;
    }
  }
}

/** Process-wide singleton used by Nitro API routes and WebSocket handlers. */
export function getSimulatorManager(): SimulatorManager {
  const holder = globalThis as typeof globalThis & { __opencloudsimManager?: SimulatorManager };
  if (!holder.__opencloudsimManager) holder.__opencloudsimManager = new SimulatorManager();
  return holder.__opencloudsimManager;
}
