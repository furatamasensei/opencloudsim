// @ts-nocheck -- run by bun test; the Nuxt app tsconfig does not load Bun test types.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createPinia, setActivePinia } from 'pinia';
import { useSimulatorStore } from '../stores/simulator';

const realFetch = globalThis.fetch;
const realWebSocket = globalThis.WebSocket;
const realWindow = (globalThis as any).window;
const realSetTimeout = globalThis.setTimeout;
const realSetInterval = globalThis.setInterval;
const realClearInterval = globalThis.clearInterval;
const realPerformance = globalThis.performance;
const realDateNow = Date.now;

class FakeSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  readyState = 0;
  binaryType = '';
  sent: string[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: any }) => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;
  onerror: (() => void) | null = null;

  constructor(public url: string) {
    sockets.push(this);
  }

  send(data: string) {
    if (this.readyState !== FakeSocket.OPEN) throw new Error('socket not open');
    this.sent.push(data);
  }

  closeArgs: unknown[] = [];

  close(...args: unknown[]) {
    this.closeArgs = args;
    this.readyState = FakeSocket.CLOSED;
  }

  open() {
    this.readyState = FakeSocket.OPEN;
    this.onopen?.();
  }

  message(data: unknown) {
    this.onmessage?.({ data });
  }

  serverClose(code: number) {
    this.readyState = FakeSocket.CLOSED;
    this.onclose?.({ code });
  }

  parsed() {
    return this.sent.map((line) => JSON.parse(line));
  }
}

let sockets: FakeSocket[] = [];
let fetchCalls: Array<{ url: string; init: any }> = [];
let fetchHandler: (url: string, init?: any) => any = () => {
  throw new Error('unexpected fetch');
};
let timers: Array<() => void> = [];
let intervals: Array<() => void> = [];
let intervalMs: number[] = [];
let clearedIntervals: number[] = [];
let now = 1000;

function jsonResponse(status: number, body: unknown) {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

function setWindow(search: string, protocol = 'https:', host = 'app.example') {
  (globalThis as any).window = { location: { search, protocol, host } };
}

function runningState() {
  return JSON.stringify({
    type: 'state',
    state: 'running',
    error: null,
    nativeIos: false,
    platform: 'ios',
    device: null,
    width: 390,
    height: 844,
  });
}

async function loadRelay(meResponder?: (url: string) => any) {
  setWindow('?node=node-1');
  fetchHandler = (url) => {
    if (url === '/api/me') return meResponder ? meResponder(url) : jsonResponse(200, { account: { id: 'dev1', email: 'dev@example.com' } });
    throw new Error('unexpected fetch ' + url);
  };
  const store = useSimulatorStore();
  await store.connect();
  return { store, ws: sockets[0]! };
}

beforeEach(() => {
  sockets = [];
  fetchCalls = [];
  timers = [];
  intervals = [];
  intervalMs = [];
  clearedIntervals = [];
  now = 1000;
  setActivePinia(createPinia());
  (globalThis as any).WebSocket = FakeSocket;
  globalThis.fetch = (async (input: any, init?: any) => {
    const url = typeof input === 'string' ? input : String(input?.url ?? input);
    fetchCalls.push({ url, init });
    return fetchHandler(url, init);
  }) as any;
  globalThis.setTimeout = ((fn: () => void) => {
    timers.push(fn);
    return timers.length;
  }) as any;
  globalThis.setInterval = ((fn: () => void, ms: number) => {
    intervals.push(fn);
    intervalMs.push(ms);
    return intervals.length;
  }) as any;
  globalThis.clearInterval = ((id: number) => {
    clearedIntervals.push(id);
  }) as any;
  Date.now = () => now;
  Object.defineProperty(globalThis, 'performance', {
    value: { now: () => now },
    configurable: true,
    writable: true,
  });
});

afterEach(() => {
  globalThis.fetch = realFetch;
  (globalThis as any).WebSocket = realWebSocket;
  (globalThis as any).window = realWindow;
  globalThis.setTimeout = realSetTimeout;
  globalThis.setInterval = realSetInterval;
  globalThis.clearInterval = realClearInterval;
  Date.now = realDateNow;
  Object.defineProperty(globalThis, 'performance', {
    value: realPerformance,
    configurable: true,
    writable: true,
  });
});

describe('relay mode auth', () => {
  test('asks for sign in when /api/me is unauthorized and opens no socket', async () => {
    setWindow('?node=node-1');
    fetchHandler = () => jsonResponse(401, { error: 'unauthorized' });
    const store = useSimulatorStore();
    await store.connect();
    expect(fetchCalls.map((c) => c.url)).toEqual(['/api/me']);
    expect(fetchCalls[0]!.init.credentials).toBe('same-origin');
    expect(store.authRequired).toBe(true);
    expect(sockets).toHaveLength(0);
  });

  test('signs in and opens one relay socket on the same origin', async () => {
    setWindow('?node=node-1');
    fetchHandler = (url) => {
      if (url === '/api/me') return jsonResponse(401, { error: 'unauthorized' });
      if (url === '/api/auth/login') return jsonResponse(200, { token: 't', account: { id: 'dev1', email: 'dev@example.com' } });
      throw new Error('unexpected fetch ' + url);
    };
    const store = useSimulatorStore();
    await store.connect();
    const ok = await store.signIn('dev@example.com', 'secret123');
    expect(ok).toBe(true);
    const login = fetchCalls.find((c) => c.url === '/api/auth/login')!;
    expect(login.init.method).toBe('POST');
    expect(login.init.credentials).toBe('same-origin');
    expect(login.init.headers['Content-Type']).toBe('application/json');
    expect(JSON.parse(login.init.body)).toEqual({ email: 'dev@example.com', password: 'secret123' });
    expect(store.authRequired).toBe(false);
    expect(store.account).toEqual({ id: 'dev1', email: 'dev@example.com' });
    expect(sockets.map((s) => s.url)).toEqual(['wss://app.example/relay/dev/node-1']);
  });

  test('signs up through /api/auth/signup', async () => {
    setWindow('?node=node-1');
    fetchHandler = (url) => {
      if (url === '/api/me') return jsonResponse(401, { error: 'unauthorized' });
      if (url === '/api/auth/signup') return jsonResponse(200, { token: 't', account: { id: 'dev2', email: 'new@example.com' } });
      throw new Error('unexpected fetch ' + url);
    };
    const store = useSimulatorStore();
    await store.connect();
    const ok = await store.signUp('new@example.com', 'secret123');
    expect(ok).toBe(true);
    expect(fetchCalls.some((c) => c.url === '/api/auth/signup' && c.init.method === 'POST')).toBe(true);
    expect(sockets.map((s) => s.url)).toEqual(['wss://app.example/relay/dev/node-1']);
  });

  test('shows the server error when sign in fails', async () => {
    setWindow('?node=node-1');
    fetchHandler = (url) => {
      if (url === '/api/me') return jsonResponse(401, { error: 'unauthorized' });
      if (url === '/api/auth/login') return jsonResponse(401, { error: 'Wrong email or password' });
      throw new Error('unexpected fetch ' + url);
    };
    const store = useSimulatorStore();
    await store.connect();
    const ok = await store.signIn('dev@example.com', 'wrongpass');
    expect(ok).toBe(false);
    expect(store.authError).toBe('Wrong email or password');
    expect(store.authRequired).toBe(true);
    expect(sockets).toHaveLength(0);
  });

  test('opens the relay socket directly when /api/me succeeds', async () => {
    const { store, ws } = await loadRelay();
    expect(fetchCalls.map((c) => c.url)).toEqual(['/api/me']);
    expect(ws.url).toBe('wss://app.example/relay/dev/node-1');
    expect(store.authRequired).toBe(false);
    expect(sockets).toHaveLength(1);
  });

  test('reads the admin flag from /api/me and clears it on unauthorized close', async () => {
    const { store, ws } = await loadRelay(() =>
      jsonResponse(200, {
        account: { id: 'owner', email: 'owner@example.com' },
        admin: true,
      }),
    );
    expect(store.admin).toBe(true);
    ws.serverClose(4401);
    expect(store.admin).toBe(false);
  });
});

describe('relay socket states', () => {
  test('closes with busy (4409), shows the overlay and does not reconnect', async () => {
    const { store, ws } = await loadRelay();
    ws.serverClose(4409);
    expect(store.overlayVisible).toBe(true);
    expect(store.spinning).toBe(false);
    expect(store.overlayText).toMatch(/busy/i);
    expect(timers).toHaveLength(0);
  });

  test('closes with offline (4404), shows the overlay and does not reconnect', async () => {
    const { store, ws } = await loadRelay();
    ws.serverClose(4404);
    expect(store.overlayVisible).toBe(true);
    expect(store.spinning).toBe(false);
    expect(store.overlayText).toMatch(/offline/i);
    expect(timers).toHaveLength(0);
  });

  test('closes with unlisted (4410), shows node not available and does not reconnect', async () => {
    const { store, ws } = await loadRelay();
    ws.serverClose(4410);
    expect(store.overlayVisible).toBe(true);
    expect(store.spinning).toBe(false);
    expect(store.overlayText).toMatch(/not available/i);
    expect(timers).toHaveLength(0);
  });

  test('closes with unauthorized (4401), shows sign-in and does not reconnect', async () => {
    const { store, ws } = await loadRelay();
    ws.serverClose(4401);
    expect(store.authRequired).toBe(true);
    expect(store.overlayText).toMatch(/sign in/i);
    expect(timers).toHaveLength(0);
  });

  test('closes with no credits (4402), shows out of credits with a top up link and does not reconnect', async () => {
    const { store, ws } = await loadRelay();
    ws.open();
    ws.serverClose(4402);
    expect(store.overlayVisible).toBe(true);
    expect(store.spinning).toBe(false);
    expect(store.overlayText).toBe('Balance is empty');
    expect(store.outOfCredits).toBe(true);
    expect(timers).toHaveLength(0);
  });

  test('shows node-offline and stays off when the node disappears', async () => {
    const { store, ws } = await loadRelay();
    ws.message(JSON.stringify({ type: 'node-offline' }));
    expect(store.overlayVisible).toBe(true);
    expect(store.spinning).toBe(false);
    expect(store.overlayText).toMatch(/went offline/i);
    expect(timers).toHaveLength(0);
    ws.serverClose(1000);
    expect(timers).toHaveLength(0);
    expect(store.overlayText).toMatch(/went offline/i);
  });

  test('reconnects after an unexpected close', async () => {
    const { store, ws } = await loadRelay();
    ws.serverClose(1006);
    expect(store.overlayText).toMatch(/reconnect/i);
    expect(timers).toHaveLength(1);
    timers[0]!();
    expect(sockets).toHaveLength(2);
    expect(sockets[1]!.url).toBe('wss://app.example/relay/dev/node-1');
  });
});

describe('relay single socket', () => {
  test('sends input, ping, pong and video-fps on the relay socket', async () => {
    const { store, ws } = await loadRelay();
    ws.open();
    ws.message(runningState());

    store.touchDown(0.5, 0.25);
    expect(ws.parsed().at(-1)).toEqual({
      type: 'input',
      event: { type: 'touch', action: 'down', x: 0.5, y: 0.25 },
      cid: 1,
    });

    now += 10;
    ws.message(JSON.stringify({ type: 'input-ack', cid: 1, kind: 'touch', ok: true, ms: 1 }));
    store.touchDown(0.6, 0.3);
    now += 1000;
    ws.message(JSON.stringify({ type: 'input-ack', cid: 2, kind: 'touch', ok: true, ms: 1 }));
    expect(ws.parsed().at(-1)).toEqual({ type: 'video-fps', fps: 8 });

    const logs: unknown[][] = [];
    const realInfo = console.info;
    console.info = (...args: unknown[]) => logs.push(args);
    try {
      ws.message(JSON.stringify({ type: 'pong', t: now - 25 }));
    } finally {
      console.info = realInfo;
    }
    expect(logs.some((args) => args[0] === '[ocs:net] rtt' && args[1] === '25ms')).toBe(true);

    expect(intervals).toHaveLength(1);
    intervals[0]!();
    const last = ws.parsed().at(-1);
    expect(last.type).toBe('ping');
    expect(typeof last.t).toBe('number');
    expect(sockets).toHaveLength(1);
  });
});

describe('stop session', () => {
  test('stop closes the relay socket with the stop reason and does not reconnect', async () => {
    const { store, ws } = await loadRelay();
    ws.open();
    ws.message(runningState());
    store.stopSession();
    expect(ws.closeArgs).toEqual([1000, 'stop']);
    ws.onclose?.({ code: 1000 });
    expect(sockets).toHaveLength(1);
  });

  test('leaving the page closes without the stop reason', async () => {
    const { store, ws } = await loadRelay();
    ws.open();
    store.disconnect();
    expect(ws.closeArgs).toEqual([]);
  });
});

describe('session meter', () => {
  function sessionMessage(overrides: Record<string, unknown> = {}) {
    return JSON.stringify({
      type: 'session',
      sessionId: 's1',
      startedAt: now,
      pricePerHour: 0.5,
      pausedMs: 0,
      paused: false,
      ...overrides,
    });
  }

  test('starts a 1 s tick on session and computes running billable time and cost', async () => {
    const { store, ws } = await loadRelay();
    expect(intervals).toHaveLength(1);
    expect(intervalMs[0]).toBe(5000);

    ws.open();
    ws.message(sessionMessage());
    expect(store.meter).toEqual({
      sessionId: 's1',
      startedAt: 1000,
      pricePerHour: 0.5,
      pausedMs: 0,
      paused: false,
      pausedSince: null,
    });
    expect(store.meterPaused).toBe(false);
    expect(store.meterBillableMs).toBe(0);
    expect(store.meterCostCredits).toBe(0);
    expect(intervals).toHaveLength(2);
    expect(intervalMs[1]).toBe(1000);

    now += 72_000;
    intervals[1]!();
    expect(store.meterBillableMs).toBe(72_000);
    expect(store.meterCostCredits).toBeCloseTo(0.01, 10);
  });

  test('corrects a skewed device clock with the relay server time', async () => {
    const { store, ws } = await loadRelay();
    ws.open();
    // Device clock runs 5 s ahead of the server: server start and server now are both `now - 5000`.
    ws.message(sessionMessage({ startedAt: now - 5000, now: now - 5000 }));
    expect(store.meterBillableMs).toBe(0);
    now += 72_000;
    intervals[1]!();
    expect(store.meterBillableMs).toBe(72_000);
    expect(store.meterCostCredits).toBeCloseTo(0.01, 10);
  });

  test('pauses the counter during a node outage and resumes without billing the gap', async () => {
    const { store, ws } = await loadRelay();
    ws.open();
    ws.message(sessionMessage());
    now += 10_000;
    intervals[1]!();
    expect(store.meterBillableMs).toBe(10_000);

    const pausedAt = now;
    ws.message(JSON.stringify({ type: 'meter', pausedMs: 0, paused: true, pausedSince: pausedAt }));
    expect(store.meterPaused).toBe(true);
    expect(store.meter.pausedSince).toBe(pausedAt);

    now += 6_000;
    intervals[1]!();
    expect(store.meterPaused).toBe(true);
    expect(store.meterBillableMs).toBe(10_000);
    expect(store.meterCostCredits).toBeCloseTo(10_000 * 0.5 / 3_600_000, 10);

    const resumedAt = now;
    ws.message(
      JSON.stringify({
        type: 'meter',
        pausedMs: resumedAt - pausedAt,
        paused: false,
        pausedSince: null,
      }),
    );
    expect(store.meterPaused).toBe(false);
    expect(store.meterBillableMs).toBe(10_000);

    now += 4_000;
    intervals[1]!();
    expect(store.meterBillableMs).toBe(14_000);
    expect(store.meterCostCredits).toBeCloseTo(14_000 * 0.5 / 3_600_000, 10);
  });

  test('freezes final billable time and cost when the relay connection closes', async () => {
    const { store, ws } = await loadRelay();
    ws.open();
    ws.message(sessionMessage());
    now += 5_000;
    ws.serverClose(4404);

    expect(store.meterBillableMs).toBe(5_000);
    expect(store.meterCostCredits).toBeCloseTo(5_000 * 0.5 / 3_600_000, 10);
    expect(clearedIntervals).toContain(2);

    now += 60_000;
    expect(store.meterBillableMs).toBe(5_000);
    expect(store.meterCostCredits).toBeCloseTo(5_000 * 0.5 / 3_600_000, 10);
  });

  test('freezes at the pause moment when the node goes offline while paused', async () => {
    const { store, ws } = await loadRelay();
    ws.open();
    ws.message(sessionMessage());
    now += 4_000;
    intervals[1]!();
    const pausedAt = now;
    ws.message(JSON.stringify({ type: 'meter', pausedMs: 0, paused: true, pausedSince: pausedAt }));
    now += 7_000;
    ws.message(JSON.stringify({ type: 'node-offline' }));

    expect(store.meterPaused).toBe(true);
    expect(store.meterBillableMs).toBe(4_000);
    expect(store.meterCostCredits).toBeCloseTo(4_000 * 0.5 / 3_600_000, 10);
    expect(clearedIntervals).toContain(2);
  });

  test('shows time left from session.allowedMs', async () => {
    const { store, ws } = await loadRelay();
    ws.open();
    ws.message(sessionMessage({ allowedMs: 3_600_000 }));
    expect(store.meter.allowedMs).toBe(3_600_000);
    expect(store.meterTimeLeftMs).toBe(3_600_000);
    now += 10_000;
    intervals[1]!();
    expect(store.meterTimeLeftMs).toBe(3_590_000);
  });

  test('closes the session on credits-exhausted, freezes the meter and shows out of credits', async () => {
    const { store, ws } = await loadRelay();
    ws.open();
    ws.message(sessionMessage({ allowedMs: 7_200_000 }));
    now += 5_000;
    intervals[1]!();
    expect(store.meterBillableMs).toBe(5_000);
    expect(store.meterTimeLeftMs).toBe(7_195_000);

    ws.message(JSON.stringify({ type: 'credits-exhausted' }));
    expect(store.overlayVisible).toBe(true);
    expect(store.spinning).toBe(false);
    expect(store.overlayText).toBe('Balance is empty');
    expect(store.outOfCredits).toBe(true);
    expect(clearedIntervals).toContain(2);
    expect(timers).toHaveLength(0);

    now += 60_000;
    ws.serverClose(4402);
    expect(store.overlayText).toBe('Balance is empty');
    expect(store.meterBillableMs).toBe(5_000);
    expect(store.meterTimeLeftMs).toBe(7_195_000);
    expect(timers).toHaveLength(0);
  });
});

describe('local mode', () => {
  test('keeps /ws and /ws-input without touching auth or the relay', async () => {
    setWindow('');
    const store = useSimulatorStore();
    await store.connect();
    expect(fetchCalls).toHaveLength(0);
    expect(sockets.map((s) => s.url)).toEqual(['wss://app.example/ws-input', 'wss://app.example/ws']);

    const inputWs = sockets[0]!;
    const mainWs = sockets[1]!;
    inputWs.open();
    mainWs.open();
    mainWs.message(runningState());
    store.touchDown(0.5, 0.5);
    expect(inputWs.parsed().at(-1)).toEqual({
      type: 'input',
      event: { type: 'touch', action: 'down', x: 0.5, y: 0.5 },
      cid: 1,
    });
    expect(mainWs.sent).toHaveLength(0);
  });
});
