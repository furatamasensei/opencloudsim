// Owns the single native iOS Simulator session: boot, frame polling, subscribers, input, stop.
// Nitro routes and the WebSocket handler talk to this class; it has no HTTP or UI knowledge.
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
  type SimInput,
} from './ios-simulator';

export type SimulatorState = 'stopped' | 'booting' | 'running' | 'error' | 'unavailable';
export type SimulatorSubscriber = (message: unknown) => void;

export interface ManagerOptions {
  platform?: Platform;
  hasXcrun?: boolean;
  run?: ExecFn;
  idbPath?: string | null;
  frameIntervalMs?: number;
  bootTimeoutMs?: number;
  log?: (message: string) => void;
}

export interface SimulatorSnapshot {
  type: 'state';
  state: SimulatorState;
  error: string | null;
  nativeIos: boolean;
  platform: string;
  device: { name: string; udid: string; runtime: string } | null;
  width: number;
  height: number;
}

/** Validates untrusted input at the backend boundary. Coordinates are normalized 0..1. */
export function parseSimInput(raw: unknown): SimInput | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const unit = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1;
  if (r.type === 'touch') {
    if (r.action === 'tap' && unit(r.x) && unit(r.y)) {
      return { type: 'touch', action: 'tap', x: r.x, y: r.y };
    }
    if (r.action === 'swipe' && unit(r.x) && unit(r.y) && unit(r.x2) && unit(r.y2)) {
      const durationMs =
        typeof r.durationMs === 'number' && Number.isFinite(r.durationMs)
          ? Math.min(3000, Math.max(50, Math.round(r.durationMs)))
          : 300;
      return { type: 'touch', action: 'swipe', x: r.x, y: r.y, x2: r.x2, y2: r.y2, durationMs };
    }
    return null;
  }
  if (r.type === 'text' && typeof r.text === 'string') {
    const text = r.text.replace(/[\r\n\t]+/g, ' ').slice(0, 200).trim();
    return text ? { type: 'text', text } : null;
  }
  return null;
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
  private lastFrame: Frame | null = null;
  private lastFrameHash = '';
  private starting: Promise<void> | null = null;
  private frameTimer: ReturnType<typeof setInterval> | null = null;
  private capturing = false;
  private readonly subscribers = new Set<SimulatorSubscriber>();
  private readonly opts: ManagerOptions;
  private readonly frameIntervalMs: number;
  private readonly log: (message: string) => void;

  constructor(opts: ManagerOptions = {}) {
    this.opts = opts;
    this.platform = opts.platform ?? process.platform;
    const hasXcrun = opts.hasXcrun ?? findExecutable('xcrun') !== null;
    this.supported = nativeIosSupported(this.platform, hasXcrun);
    this.frameIntervalMs = opts.frameIntervalMs ?? 400;
    this.log = opts.log ?? ((message) => console.log(`[opencloudsim] ${message}`));
    this.state = this.supported ? 'stopped' : 'unavailable';
    this.error = this.supported ? null : this.unavailableMessage();
  }

  private unavailableMessage(): string {
    return `This server is running on ${this.platform}, but the native iOS Simulator only runs on macOS with Xcode (xcrun simctl). Run the Nuxt server on a Mac or a cloud Mac; the browser can stay on any machine.`;
  }

  snapshot(): SimulatorSnapshot {
    return {
      type: 'state',
      state: this.state,
      error: this.error,
      nativeIos: this.supported,
      platform: this.platform,
      device: this.sim
        ? { name: this.sim.device.name, udid: this.sim.device.udid, runtime: this.sim.device.runtime }
        : null,
      width: this.lastFrame?.width ?? 0,
      height: this.lastFrame?.height ?? 0,
    };
  }

  /** Adds a live client (WebSocket peer), sends the current state/frame, and boots if needed. */
  subscribe(subscriber: SimulatorSubscriber): () => void {
    this.subscribers.add(subscriber);
    this.deliver(subscriber, this.snapshot());
    if (this.lastFrame) this.deliver(subscriber, this.frameMessage(this.lastFrame));
    if (this.state === 'stopped' || this.state === 'error') void this.start();
    return () => {
      this.subscribers.delete(subscriber);
    };
  }

  start(): Promise<void> {
    if (!this.supported) {
      this.state = 'unavailable';
      this.error = this.unavailableMessage();
      this.broadcastState();
      return Promise.resolve();
    }
    if (this.state === 'running' || this.starting) return this.starting ?? Promise.resolve();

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
        this.lastFrame = first;
        this.lastFrameHash = hashFrame(first.data);
        this.state = 'running';
        this.log(`simulator running: ${this.sim.device.name} (${this.sim.device.runtime})`);
        this.startFrameLoop();
        this.broadcastState();
        this.broadcast(this.frameMessage(first));
      } catch (error) {
        this.error = errorMessage(error);
        this.state = 'error';
        this.log(`simulator failed: ${this.error}`);
        this.broadcastState();
        const failed = this.sim;
        this.sim = null;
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

  /** Handles raw input from a browser message. Invalid input is ignored; device errors become notices. */
  input(raw: unknown): void {
    if (this.state !== 'running' || !this.sim) return;
    const event = parseSimInput(raw);
    if (!event) return;
    const sim = this.sim;
    void sim.input(event).catch((error) => {
      this.broadcast({ type: 'notice', level: 'error', message: errorMessage(error) });
    });
  }

  async install(zipPath: string, filename: string): Promise<string> {
    if (this.state !== 'running' || !this.sim) throw new Error('The simulator is not running yet');
    return this.sim.install(zipPath, filename);
  }

  async stop(): Promise<void> {
    // Let an in-flight boot settle first so no simulator is left booted and untracked.
    if (this.starting) await this.starting.catch(() => {});
    this.stopFrameLoop();
    const current = this.sim;
    this.sim = null;
    this.lastFrame = null;
    this.lastFrameHash = '';
    this.state = this.supported ? 'stopped' : 'unavailable';
    this.error = this.supported ? null : this.unavailableMessage();
    if (current) await current.stop().catch(() => {});
    this.broadcastState();
  }

  /** Stops timers, subscribers and the simulator (used by tests). */
  async dispose(): Promise<void> {
    this.stopFrameLoop();
    if (this.starting) await this.starting.catch(() => {});
    const current = this.sim;
    this.sim = null;
    this.subscribers.clear();
    if (current) await current.stop().catch(() => {});
  }

  private frameMessage(frame: Frame) {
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
    if (this.state !== 'running' || !this.sim || this.capturing) return;
    this.capturing = true;
    try {
      const frame = await this.sim.capture();
      if (!frame || this.state !== 'running') return;
      const hash = hashFrame(frame.data);
      if (hash === this.lastFrameHash) return;
      this.lastFrame = frame;
      this.lastFrameHash = hash;
      this.broadcast(this.frameMessage(frame));
    } catch (error) {
      this.log(`capture error: ${errorMessage(error)}`);
    } finally {
      this.capturing = false;
    }
  }
}

/** Process-wide singleton used by Nitro API routes and the /ws handler. */
export function getSimulatorManager(): SimulatorManager {
  const holder = globalThis as typeof globalThis & { __opencloudsimManager?: SimulatorManager };
  if (!holder.__opencloudsimManager) holder.__opencloudsimManager = new SimulatorManager();
  return holder.__opencloudsimManager;
}
