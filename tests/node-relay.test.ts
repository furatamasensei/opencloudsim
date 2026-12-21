import { beforeEach, describe, expect, test } from 'bun:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SimulatorSnapshot } from '../server/utils/simulator-manager';
import {
  loadOrCreateNodeId,
  nodeDataDir,
  RelayClient,
  writeRelayEvent,
  type RelayEvent,
  type RelayManager,
  type RelaySocket,
  type RelayTimers,
  type RelayWebSocketCtor,
} from '../node/relay';

class FakeTimers implements RelayTimers {
  private nextId = 1;
  readonly timeouts = new Map<number, { fn: () => void; ms: number }>();
  readonly intervals = new Map<number, { fn: () => void; ms: number }>();

  setTimeout = (fn: () => void, ms: number): unknown => {
    const id = this.nextId++;
    this.timeouts.set(id, { fn, ms });
    return id;
  };

  clearTimeout = (handle: unknown): void => {
    this.timeouts.delete(handle as number);
  };

  setInterval = (fn: () => void, ms: number): unknown => {
    const id = this.nextId++;
    this.intervals.set(id, { fn, ms });
    return id;
  };

  clearInterval = (handle: unknown): void => {
    this.intervals.delete(handle as number);
  };

  lastTimeout(): { id: number; fn: () => void; ms: number } | null {
    const entry = [...this.timeouts.entries()].at(-1);
    return entry ? { id: entry[0], ...entry[1] } : null;
  }

  lastInterval(): { id: number; fn: () => void; ms: number } | null {
    const entry = [...this.intervals.entries()].at(-1);
    return entry ? { id: entry[0], ...entry[1] } : null;
  }

  runTimeout(id: number): void {
    const timer = this.timeouts.get(id);
    if (!timer) throw new Error('No timeout with id ' + id);
    this.timeouts.delete(id);
    timer.fn();
  }
}

class FakeManager implements RelayManager {
  device: { name: string; runtime: string } | null = { name: 'iPhone 16', runtime: 'iOS 18 0' };
  startCalls = 0;
  startResult: Promise<void> = Promise.resolve();
  subscribeCalls = 0;
  unsubscribeCalls = 0;
  subscribers = new Set<(message: unknown) => void>();
  inputs: Array<{ event: unknown; cid: unknown }> = [];
  fps: number[] = [];

  start(): Promise<void> {
    this.startCalls++;
    return this.startResult;
  }

  snapshot(): SimulatorSnapshot {
    return {
      type: 'state',
      state: this.device ? 'running' : 'booting',
      error: null,
      nativeIos: true,
      platform: 'darwin',
      remote: false,
      device: this.device ? { ...this.device, udid: 'SIM-1' } : null,
      width: 0,
      height: 0,
    };
  }

  subscribe(subscriber: (message: unknown) => void): () => void {
    this.subscribeCalls++;
    this.subscribers.add(subscriber);
    subscriber(this.snapshot());
    return () => {
      this.unsubscribeCalls++;
      this.subscribers.delete(subscriber);
    };
  }

  input(event: unknown, cid?: unknown): void {
    this.inputs.push({ event, cid });
  }

  setVideoFps(fps: number): void {
    this.fps.push(fps);
  }

  broadcast(message: unknown): void {
    for (const subscriber of [...this.subscribers]) subscriber(message);
  }
}

class FakeSocket implements RelaySocket {
  static instances: FakeSocket[] = [];
  sent: Array<string | Uint8Array> = [];
  closed: { code?: number; reason?: string } | null = null;
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event: { code?: number; reason?: string }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;

  constructor(
    readonly url: string,
    readonly options?: { headers?: Record<string, string> },
  ) {
    FakeSocket.instances.push(this);
  }

  send(data: string | Uint8Array): void {
    this.sent.push(data);
  }

  close(code?: number, reason?: string): void {
    this.closed = { code, reason };
    queueMicrotask(() => this.onclose?.({ code: code ?? 1000, reason: reason ?? '' }));
  }

  open(): void {
    this.onopen?.({});
  }

  message(data: string): void {
    this.onmessage?.({ data });
  }

  serverClose(code = 1006, reason = ''): void {
    this.onclose?.({ code, reason });
  }

  json(): any[] {
    return this.sent.filter((value): value is string => typeof value === 'string').map((value) => JSON.parse(value));
  }
}

function makeClient(manager = new FakeManager(), timers = new FakeTimers(), events: RelayEvent[] = []) {
  const client = new RelayClient({
    url: 'wss://relay.example/',
    token: 'secret-token',
    nodeId: 'node-1',
    manager,
    WebSocket: FakeSocket as unknown as RelayWebSocketCtor,
    emit: (event) => events.push(event),
    timers,
  });
  return { client, manager, timers, events };
}

beforeEach(() => {
  FakeSocket.instances = [];
});

describe('node identity', () => {
  test('stores a stable UUID in node.json and reuses it', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ocs-node-'));
    try {
      const first = await loadOrCreateNodeId(dir);
      expect(first).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
      expect(JSON.parse(await readFile(join(dir, 'node.json'), 'utf8'))).toEqual({ nodeId: first });
      expect(await loadOrCreateNodeId(dir)).toBe(first);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test('reuses a valid existing id and replaces a corrupt file', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ocs-node-'));
    try {
      const existing = '11111111-1111-4111-8111-111111111111';
      await writeFile(join(dir, 'node.json'), JSON.stringify({ nodeId: existing }), 'utf8');
      expect(await loadOrCreateNodeId(dir)).toBe(existing);

      await writeFile(join(dir, 'node.json'), '{not json', 'utf8');
      const repaired = await loadOrCreateNodeId(dir);
      expect(repaired).not.toBe(existing);
      expect(JSON.parse(await readFile(join(dir, 'node.json'), 'utf8'))).toEqual({ nodeId: repaired });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test('uses OCS_DATA_DIR when set and otherwise the macOS app support path', () => {
    expect(nodeDataDir({ OCS_DATA_DIR: '/tmp/ocs-data' } as NodeJS.ProcessEnv)).toBe('/tmp/ocs-data');
    expect(nodeDataDir({} as NodeJS.ProcessEnv)).toBe(join(homedir(), 'Library', 'Application Support', 'OpenCloudSim'));
  });
});

describe('RelayClient', () => {
  test('connects with the bearer token, sends hello once, and heartbeats every 5 seconds', async () => {
    const { client, manager, timers, events } = makeClient();
    client.start();

    expect(manager.startCalls).toBe(1);
    expect(events).toEqual([{ event: 'status', status: 'connecting' }]);
    expect(FakeSocket.instances).toHaveLength(1);
    const ws = FakeSocket.instances[0]!;
    expect(ws.url).toBe('wss://relay.example/relay/node?nodeId=node-1');
    expect(ws.options).toEqual({ headers: { Authorization: 'Bearer secret-token' } });

    ws.open();
    expect(events.at(-1)).toEqual({ event: 'status', status: 'online' });
    expect(ws.json()).toEqual([{ type: 'hello', deviceModel: 'iPhone 16', iosVersion: 'iOS 18 0' }]);

    const interval = timers.lastInterval();
    expect(interval?.ms).toBe(5000);
    interval!.fn();
    expect(ws.json()).toEqual([
      { type: 'hello', deviceModel: 'iPhone 16', iosVersion: 'iOS 18 0' },
      { type: 'heartbeat' },
    ]);

    await client.stop();
  });

  test('waits for the device snapshot before sending hello', async () => {
    const manager = new FakeManager();
    manager.device = null;
    let finishStart!: () => void;
    manager.startResult = new Promise<void>((resolve) => {
      finishStart = resolve;
    });
    const { client } = makeClient(manager);
    client.start();
    const ws = FakeSocket.instances[0]!;
    ws.open();
    expect(ws.json()).toEqual([]);

    manager.device = { name: 'iPhone 16 Pro', runtime: 'iOS 18 1' };
    finishStart();
    await Promise.resolve();
    await Promise.resolve();
    expect(ws.json()).toEqual([{ type: 'hello', deviceModel: 'iPhone 16 Pro', iosVersion: 'iOS 18 1' }]);

    finishStart();
    await Promise.resolve();
    expect(ws.json()).toHaveLength(1);
    await client.stop();
  });

  test('subscribes only while a renter is connected and forwards broadcasts', async () => {
    const { client, manager, events } = makeClient();
    client.start();
    const ws = FakeSocket.instances[0]!;
    ws.open();

    ws.message(JSON.stringify({ type: 'renter', connected: true }));
    expect(events).toContainEqual({ event: 'renter', connected: true });
    expect(manager.subscribeCalls).toBe(1);
    expect(ws.json().at(-1)).toEqual(manager.snapshot());

    const notice = { type: 'notice', level: 'info', message: 'hello' };
    manager.broadcast(notice);
    expect(ws.sent.at(-1)).toBe(JSON.stringify(notice));

    const video = new Uint8Array([1, 2, 3, 4]);
    manager.broadcast(video);
    expect(ws.sent.at(-1)).toBe(video);

    const input = { type: 'touch', action: 'tap', x: 0.5, y: 0.5 };
    ws.message(JSON.stringify({ type: 'input', event: input, cid: 'cid-1' }));
    ws.message(JSON.stringify({ type: 'video-fps', fps: 24 }));
    expect(manager.inputs).toEqual([{ event: input, cid: 'cid-1' }]);
    expect(manager.fps).toEqual([24]);

    ws.message(JSON.stringify({ type: 'renter', connected: false }));
    expect(events).toContainEqual({ event: 'renter', connected: false });
    expect(manager.unsubscribeCalls).toBe(1);
    const sentBefore = ws.sent.length;
    manager.broadcast({ type: 'notice', level: 'info', message: 'after' });
    expect(ws.sent).toHaveLength(sentBefore);

    ws.message(JSON.stringify({ type: 'renter', connected: true }));
    expect(manager.subscribeCalls).toBe(2);
    await client.stop();
  });

  test('ignores malformed relay messages', async () => {
    const { client, manager, events } = makeClient();
    client.start();
    const ws = FakeSocket.instances[0]!;
    ws.open();

    ws.message('not json');
    ws.message(JSON.stringify({ type: 'video-fps', fps: 'fast' }));
    ws.message(JSON.stringify({ type: 'renter', connected: 'yes' }));
    expect(manager.inputs).toEqual([]);
    expect(manager.fps).toEqual([]);
    expect(events.some((event) => event.event === 'renter')).toBe(false);
    await client.stop();
  });

  test('reconnects with exponential backoff capped at 30 seconds and resets after a stable connection', async () => {
    const { client, timers, events } = makeClient();
    client.start();

    const delays: number[] = [];
    for (let attempt = 0; attempt < 7; attempt++) {
      const ws = FakeSocket.instances.at(-1)!;
      ws.serverClose(1006, 'down');
      expect(events.at(-1)).toEqual({ event: 'status', status: 'offline' });
      const timeout = timers.lastTimeout();
      expect(timeout).not.toBeNull();
      delays.push(timeout!.ms);
      timers.runTimeout(timeout!.id);
      expect(FakeSocket.instances).toHaveLength(attempt + 2);
      expect(events.at(-1)).toEqual({ event: 'status', status: 'connecting' });
    }
    expect(delays).toEqual([1000, 2000, 4000, 8000, 16000, 30000, 30000]);

    const stable = FakeSocket.instances.at(-1)!;
    stable.open();
    stable.serverClose(1000, 'gone');
    expect(timers.lastTimeout()?.ms).toBe(1000);
    await client.stop();
  });

  test('unsubscribes and reports the renter gone when the connection drops', () => {
    const { client, manager, events, timers } = makeClient();
    client.start();
    const ws = FakeSocket.instances[0]!;
    ws.open();
    ws.message(JSON.stringify({ type: 'renter', connected: true }));
    expect(manager.subscribeCalls).toBe(1);

    ws.serverClose(1006, 'down');
    expect(manager.unsubscribeCalls).toBe(1);
    expect(events.filter((event) => event.event === 'renter')).toEqual([
      { event: 'renter', connected: true },
      { event: 'renter', connected: false },
    ]);
    expect(timers.lastTimeout()?.ms).toBe(1000);
  });

  test('stop sends bye, unsubscribes, cancels reconnect, and exits cleanly', async () => {
    const { client, manager, timers, events } = makeClient();
    client.start();
    const ws = FakeSocket.instances[0]!;
    ws.open();
    ws.message(JSON.stringify({ type: 'renter', connected: true }));

    await client.stop();
    expect(ws.json().at(-1)).toEqual({ type: 'bye' });
    expect(ws.closed).toEqual({ code: 1000, reason: 'bye' });
    expect(manager.unsubscribeCalls).toBe(1);
    expect(timers.timeouts.size).toBe(0);
    expect(timers.intervals.size).toBe(0);
    expect(events.filter((event) => event.event === 'renter')).toEqual([
      { event: 'renter', connected: true },
      { event: 'renter', connected: false },
    ]);
    expect(events.filter((event) => event.event === 'status').at(-1)).toEqual({
      event: 'status',
      status: 'offline',
    });
    expect(FakeSocket.instances).toHaveLength(1);
  });

  test('stop while offline cancels the pending reconnect timer', async () => {
    const { client, timers } = makeClient();
    client.start();
    FakeSocket.instances[0]!.serverClose(1006, 'down');
    expect(timers.timeouts.size).toBe(1);

    await client.stop();
    expect(timers.timeouts.size).toBe(0);
    expect(FakeSocket.instances).toHaveLength(1);
  });
});

describe('JSON-line events', () => {
  test('writes one JSON object per line', () => {
    const chunks: string[] = [];
    const write = (chunk: string) => chunks.push(chunk);
    writeRelayEvent({ event: 'log', line: 'hello' }, write);
    writeRelayEvent({ event: 'status', status: 'online' }, write);
    writeRelayEvent({ event: 'renter', connected: false }, write);
    expect(chunks).toEqual([
      '{"event":"log","line":"hello"}\n',
      '{"event":"status","status":"online"}\n',
      '{"event":"renter","connected":false}\n',
    ]);
  });

  test('--relay without OCS_TOKEN emits a log line and exits 1', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ocs-node-'));
    try {
      const env: Record<string, string> = {};
      for (const [key, value] of Object.entries(process.env)) {
        if (value !== undefined) env[key] = value;
      }
      delete env.OCS_TOKEN;
      env.OCS_DATA_DIR = dir;
      const root = join(import.meta.dir, '..');
      const proc = Bun.spawn([process.execPath, join(root, 'node', 'main.ts'), '--relay', 'wss://relay.example'], {
        cwd: root,
        env,
        stdout: 'pipe',
        stderr: 'pipe',
      });
      const [stdout, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
      expect(code).toBe(1);
      expect(stdout.trim().split('\n').map((line) => JSON.parse(line))).toEqual([
        { event: 'log', line: 'OCS_TOKEN is required for --relay mode' },
      ]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
