// Outbound relay client for a macOS simulator node.
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { SimulatorManager } from '../server/utils/simulator-manager';
import { BuildManager } from './builds';

export type RelayStatus = 'connecting' | 'online' | 'offline';
export type RelayEvent =
  | { event: 'log'; line: string }
  | { event: 'status'; status: RelayStatus }
  | { event: 'renter'; connected: boolean };

export type RelayEmit = (event: RelayEvent) => void;
export type RelayManager = Pick<SimulatorManager, 'start' | 'snapshot' | 'subscribe' | 'input' | 'setVideoFps'>;

export interface RelaySocket {
  send(data: string | Uint8Array): void;
  close(code?: number, reason?: string): void;
  onopen?: ((event: unknown) => void) | null;
  onmessage?: ((event: { data: unknown }) => void) | null;
  onclose?: ((event: { code?: number; reason?: string }) => void) | null;
  onerror?: ((event: unknown) => void) | null;
}

export type RelayWebSocketCtor = new (
  url: string,
  options?: { headers?: Record<string, string> },
) => RelaySocket;

export interface RelayTimers {
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
  setInterval(callback: () => void, ms: number): unknown;
  clearInterval(handle: unknown): void;
}

export interface RelayBuilds {
  handleMessage(message: Record<string, unknown>): boolean | void;
  handleBinary?(data: Uint8Array): void;
  handleRenterDisconnected?(): void | Promise<void>;
  dispose?(): void | Promise<void>;
}

export interface RelayClientOptions {
  url: string;
  token: string;
  nodeId: string;
  manager: RelayManager;
  WebSocket?: RelayWebSocketCtor;
  emit?: RelayEmit;
  timers?: RelayTimers;
  heartbeatMs?: number;
  reconnectBaseMs?: number;
  reconnectMaxMs?: number;
  onAuthRejected?: () => void;
  builds?: RelayBuilds | null;
  binPath?: string;
}

const systemTimers: RelayTimers = {
  setTimeout: (callback, ms) => setTimeout(callback, ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
  setInterval: (callback, ms) => setInterval(callback, ms),
  clearInterval: (handle) => clearInterval(handle as ReturnType<typeof setInterval>),
};

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function toBytes(data: unknown): Uint8Array | null {
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  return null;
}

export function writeRelayEvent(
  event: RelayEvent,
  write: (chunk: string) => void = (chunk) => {
    process.stdout.write(chunk);
  },
): void {
  write(`${JSON.stringify(event)}\n`);
}

export function nodeDataDir(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.OCS_DATA_DIR?.trim();
  if (override) return override;
  return join(homedir(), 'Library', 'Application Support', 'OpenCloudSim');
}

export async function loadOrCreateNodeId(dir: string = nodeDataDir()): Promise<string> {
  const file = join(dir, 'node.json');
  try {
    const parsed = JSON.parse(await readFile(file, 'utf8')) as { nodeId?: unknown };
    if (typeof parsed.nodeId === 'string' && parsed.nodeId.trim()) return parsed.nodeId.trim();
  } catch {}
  const nodeId = randomUUID();
  await mkdir(dir, { recursive: true });
  await writeFile(file, `${JSON.stringify({ nodeId }, null, 2)}\n`, 'utf8');
  return nodeId;
}

export class RelayClient {
  private readonly opts: RelayClientOptions;
  private readonly manager: RelayManager;
  private readonly Socket: RelayWebSocketCtor;
  private readonly emit: RelayEmit;
  private readonly builds: RelayBuilds | null;
  private readonly timers: RelayTimers;
  private readonly heartbeatMs: number;
  private readonly baseBackoffMs: number;
  private readonly maxBackoffMs: number;

  private ws: RelaySocket | null = null;
  private open = false;
  private started = false;
  private stopped = false;
  private helloSent = false;
  private status: RelayStatus | null = null;
  private backoffMs: number;
  private heartbeatTimer: unknown = null;
  private reconnectTimer: unknown = null;
  private unsubscribe: (() => void) | null = null;
  private renterConnected = false;
  private stopPromise: Promise<void> | null = null;
  private closeWaiters: Array<() => void> = [];

  constructor(opts: RelayClientOptions) {
    this.opts = opts;
    this.manager = opts.manager;
    this.Socket = opts.WebSocket ?? (globalThis.WebSocket as unknown as RelayWebSocketCtor);
    this.emit = opts.emit ?? ((event) => writeRelayEvent(event));
    this.builds =
      opts.builds === undefined
        ? new BuildManager({
            send: (message) => this.sendBuildMessage(message),
            deviceUdid: () => this.manager.snapshot().device?.udid ?? null,
            ...(opts.binPath ? { binPath: opts.binPath } : {}),
          })
        : opts.builds;
    this.timers = opts.timers ?? systemTimers;
    this.heartbeatMs = opts.heartbeatMs ?? 5000;
    this.baseBackoffMs = opts.reconnectBaseMs ?? 1000;
    this.maxBackoffMs = opts.reconnectMaxMs ?? 30000;
    this.backoffMs = this.baseBackoffMs;
  }

  start(): void {
    if (this.started || this.stopped) return;
    this.started = true;
    void this.manager.start().then(
      () => this.sendHello(),
      (error) => this.log(`simulator start failed: ${errorMessage(error)}`),
    );
    this.connect();
  }

  async stop(): Promise<void> {
    if (this.stopPromise) return this.stopPromise;
    this.stopped = true;
    this.stopPromise = this.performStop();
    return this.stopPromise;
  }

  private async performStop(): Promise<void> {
    if (this.reconnectTimer !== null) {
      this.timers.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.clearHeartbeat();
    this.cleanupRenter();

    const ws = this.ws;
    if (!ws) {
      await this.disposeBuilds();
      this.setStatus('offline');
      return;
    }

    if (this.open) {
      try {
        ws.send(JSON.stringify({ type: 'bye' }));
      } catch {}
    }
    const closed = new Promise<void>((resolve) => this.closeWaiters.push(resolve));
    try {
      ws.close(1000, 'bye');
    } catch {
      this.handleDisconnect(ws);
    }
    const timeout = this.timers.setTimeout(() => this.resolveCloseWaiters(), 1000);
    await closed;
    this.timers.clearTimeout(timeout);
    if (this.ws === ws) this.handleDisconnect(ws);
    else this.resolveCloseWaiters();
    await this.disposeBuilds();
    this.setStatus('offline');
  }

  private connect(): void {
    if (this.stopped) return;
    this.setStatus('connecting');
    const base = this.opts.url.replace(/\/+$/, '');
    const url = `${base}/relay/node?nodeId=${encodeURIComponent(this.opts.nodeId)}`;
    let ws: RelaySocket;
    try {
      ws = new this.Socket(url, { headers: { Authorization: `Bearer ${this.opts.token}` } });
    } catch (error) {
      this.log(`relay connect failed: ${errorMessage(error)}`);
      this.handleDisconnect(null);
      return;
    }
    this.ws = ws;
    this.open = false;
    this.helloSent = false;

    ws.onopen = () => {
      if (this.stopped || this.ws !== ws) {
        try {
          ws.close();
        } catch {}
        return;
      }
      this.open = true;
      this.setStatus('online');
      this.sendHello();
      this.startHeartbeat(ws);
    };
    ws.onmessage = (event) => {
      if (this.stopped || this.ws !== ws || !this.open) return;
      if (typeof event.data === 'string') {
        this.handleMessage(event.data);
      } else {
        const bytes = toBytes(event.data);
        if (bytes) this.builds?.handleBinary?.(bytes);
      }
    };
    ws.onerror = () => {
      if (this.ws === ws) this.log('relay connection error');
    };
    ws.onclose = (event) => {
      if (this.ws !== ws) return;
      this.handleDisconnect(ws, event?.code, event?.reason);
    };
  }

  private handleDisconnect(ws: RelaySocket | null, code?: number, reason?: string): void {
    if (ws && this.ws !== ws) return;
    this.ws = null;
    this.open = false;
    this.helloSent = false;
    this.clearHeartbeat();
    this.cleanupRenter();
    this.resolveCloseWaiters();
    if (this.stopped) {
      this.setStatus('offline');
      return;
    }
    if (ws) {
      const suffix = code !== undefined ? ` (${code}${reason ? ` ${reason}` : ''})` : '';
      this.log(`relay disconnected${suffix}`);
    }
    this.setStatus('offline');
    if (this.opts.onAuthRejected && (code === 401 || code === 4401)) {
      this.stopped = true;
      this.opts.onAuthRejected();
      return;
    }
    this.scheduleReconnect();
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer !== null) return;
    const delay = this.backoffMs;
    this.backoffMs = Math.min(this.backoffMs * 2, this.maxBackoffMs);
    this.reconnectTimer = this.timers.setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.stopped) this.connect();
    }, delay);
  }

  private sendHello(): void {
    const ws = this.ws;
    if (!ws || !this.open || this.helloSent) return;
    const device = this.manager.snapshot().device;
    if (!device) return;
    if (this.sendJson(ws, { type: 'hello', deviceModel: device.name, iosVersion: device.runtime })) {
      this.helloSent = true;
      this.backoffMs = this.baseBackoffMs;
    }
  }

  private startHeartbeat(ws: RelaySocket): void {
    this.clearHeartbeat();
    this.heartbeatTimer = this.timers.setInterval(() => {
      this.sendJson(ws, { type: 'heartbeat' });
    }, this.heartbeatMs);
  }

  private clearHeartbeat(): void {
    if (this.heartbeatTimer === null) return;
    this.timers.clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = null;
  }

  private handleMessage(raw: string): void {
    let value: unknown;
    try {
      value = JSON.parse(raw);
    } catch {
      return;
    }
    if (!value || typeof value !== 'object') return;
    const message = value as Record<string, unknown>;
    if (message.type === 'renter' && typeof message.connected === 'boolean') {
      this.handleRenter(message.connected);
    } else if (message.type === 'input') {
      this.manager.input(message.event, message.cid);
    } else if (message.type === 'video-fps' && typeof message.fps === 'number' && Number.isFinite(message.fps)) {
      this.manager.setVideoFps(message.fps);
    } else if (
      message.type === 'build-schemes' ||
      message.type === 'build-start' ||
      message.type === 'build-cancel' ||
      message.type === 'build-cleanup' ||
      message.type === 'upload-begin' ||
      message.type === 'upload-end'
    ) {
      this.builds?.handleMessage(message);
    }
  }

  private handleRenter(connected: boolean): void {
    this.emit({ event: 'renter', connected });
    if (connected) {
      this.renterConnected = true;
      if (!this.unsubscribe) {
        this.unsubscribe = this.manager.subscribe((message) => this.forward(message));
      }
      return;
    }
    this.renterConnected = false;
    this.releaseSubscription();
    this.notifyBuildsDisconnected();
  }

  private forward(message: unknown): void {
    const ws = this.ws;
    if (!ws || !this.open || !this.renterConnected) return;
    if (message instanceof Uint8Array) {
      try {
        ws.send(message);
      } catch {}
      return;
    }
    this.sendJson(ws, message);
  }

  private releaseSubscription(): void {
    const unsubscribe = this.unsubscribe;
    if (!unsubscribe) return;
    this.unsubscribe = null;
    try {
      unsubscribe();
    } catch {}
  }

  private cleanupRenter(): void {
    this.releaseSubscription();
    if (!this.renterConnected) return;
    this.renterConnected = false;
    this.emit({ event: 'renter', connected: false });
    this.notifyBuildsDisconnected();
  }

  private notifyBuildsDisconnected(): void {
    if (!this.builds?.handleRenterDisconnected) return;
    void Promise.resolve(this.builds.handleRenterDisconnected()).catch(() => {});
  }

  private async disposeBuilds(): Promise<void> {
    try {
      await this.builds?.dispose?.();
    } catch {}
  }

  private sendBuildMessage(message: Record<string, unknown>): void {
    const ws = this.ws;
    if (!ws || !this.open) return;
    this.sendJson(ws, message);
  }

  private sendJson(ws: RelaySocket, value: unknown): boolean {
    if (this.ws !== ws || !this.open) return false;
    try {
      ws.send(JSON.stringify(value));
      return true;
    } catch {
      return false;
    }
  }

  private setStatus(status: RelayStatus): void {
    if (this.status === status) return;
    this.status = status;
    this.emit({ event: 'status', status });
  }

  private log(line: string): void {
    this.emit({ event: 'log', line });
  }

  private resolveCloseWaiters(): void {
    const waiters = this.closeWaiters;
    this.closeWaiters = [];
    for (const resolve of waiters) resolve();
  }
}
