// @ts-nocheck -- run by bun test; the Nuxt app tsconfig does not load Bun test types.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createPinia, setActivePinia } from 'pinia';
import { formatCreditDelta, useCreditsStore } from '../stores/credits';

const realFetch = globalThis.fetch;
const realWindow = (globalThis as any).window;
const realSetInterval = globalThis.setInterval;
const realClearInterval = globalThis.clearInterval;
const realDateNow = Date.now;

let fetchCalls: Array<{ url: string; init: any }> = [];
let fetchHandler: (url: string, init?: any) => any = () => {
  throw new Error('unexpected fetch');
};
let intervals: Array<{ id: number; fn: () => void; ms: number }> = [];
let cleared: number[] = [];
let nextTimerId = 1;
let now = 1_000_000;
let assigned: string[] = [];

function jsonResponse(status: number, body: unknown) {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

async function settle() {
  for (let i = 0; i < 10; i++) await Promise.resolve();
}

function creditsPayload(overrides: Record<string, unknown> = {}) {
  return {
    balance: 10,
    packs: [
      { id: 'pack_10', credits: 10 },
      { id: 'pack_25', credits: 25 },
    ],
    entries: [
      { id: 'e2', kind: 'topup', amount: 10, sessionId: null, createdAt: 5000 },
      { id: 'e1', kind: 'session', amount: -0.0013, sessionId: 's1', createdAt: 4000 },
    ],
    nextBefore: 4000,
    ...overrides,
  };
}

beforeEach(() => {
  fetchCalls = [];
  intervals = [];
  cleared = [];
  nextTimerId = 1;
  now = 1_000_000;
  assigned = [];
  fetchHandler = () => {
    throw new Error('unexpected fetch');
  };
  setActivePinia(createPinia());
  (globalThis as any).window = { location: { assign: (url: string) => assigned.push(url) } };
  globalThis.fetch = (async (input: any, init?: any) => {
    const url = typeof input === 'string' ? input : String(input?.url ?? input);
    fetchCalls.push({ url, init });
    return fetchHandler(url, init);
  }) as any;
  globalThis.setInterval = ((fn: () => void, ms: number) => {
    const id = nextTimerId++;
    intervals.push({ id, fn, ms });
    return id;
  }) as any;
  globalThis.clearInterval = ((id: number) => {
    cleared.push(id);
  }) as any;
  Date.now = () => now;
});

afterEach(() => {
  globalThis.fetch = realFetch;
  (globalThis as any).window = realWindow;
  globalThis.setInterval = realSetInterval;
  globalThis.clearInterval = realClearInterval;
  Date.now = realDateNow;
});

describe('credits store', () => {
  test('loads balance, packs and the first history page with credentials', async () => {
    fetchHandler = (url) => {
      if (url === '/api/credits?limit=20') return jsonResponse(200, creditsPayload());
      throw new Error('unexpected fetch ' + url);
    };
    const store = useCreditsStore();
    await store.load();
    expect(fetchCalls).toHaveLength(1);
    expect(fetchCalls[0]!.url).toBe('/api/credits?limit=20');
    expect(fetchCalls[0]!.init).toEqual({ credentials: 'same-origin' });
    expect(store.balance).toBe(10);
    expect(store.packs.map((pack) => pack.id)).toEqual(['pack_10', 'pack_25']);
    expect(store.entries.map((entry) => entry.id)).toEqual(['e2', 'e1']);
    expect(store.nextBefore).toBe(4000);
    expect(store.error).toBeNull();
    expect(store.loading).toBe(false);
  });

  test('appends older entries with before paging until nextBefore is null', async () => {
    const store = useCreditsStore();
    fetchHandler = (url) => {
      const parsed = new URL(url, 'https://app.example');
      if (parsed.pathname !== '/api/credits') throw new Error('unexpected fetch ' + url);
      expect(parsed.searchParams.get('limit')).toBe('20');
      const before = parsed.searchParams.get('before') ?? '';
      if (before === '') return jsonResponse(200, creditsPayload());
      if (before === '4000') {
        return jsonResponse(200, {
          balance: 9.9987,
          packs: creditsPayload().packs,
          entries: [{ id: 'e0', kind: 'topup', amount: 10, sessionId: null, createdAt: 3000 }],
          nextBefore: null,
        });
      }
      throw new Error('unexpected before ' + before);
    };
    await store.load();
    await store.loadOlder();
    expect(fetchCalls).toHaveLength(2);
    expect(fetchCalls[1]!.url).toBe('/api/credits?before=4000&limit=20');
    expect(store.entries.map((entry) => entry.id)).toEqual(['e2', 'e1', 'e0']);
    expect(store.nextBefore).toBeNull();
    expect(store.historyLoading).toBe(false);
    expect(store.historyError).toBeNull();
    await store.loadOlder();
    expect(fetchCalls).toHaveLength(2);
  });

  test('records the history error when an older page fails', async () => {
    const store = useCreditsStore();
    fetchHandler = (url) => {
      if (url === '/api/credits?limit=20') return jsonResponse(200, creditsPayload());
      return jsonResponse(503, { error: 'Credits unavailable' });
    };
    await store.load();
    await store.loadOlder();
    expect(store.historyError).toBe('Credits unavailable');
    expect(store.entries.map((entry) => entry.id)).toEqual(['e2', 'e1']);
    expect(store.historyLoading).toBe(false);
  });

  test('shows the server error when credits fail to load', async () => {
    fetchHandler = () => jsonResponse(401, { error: 'unauthorized' });
    const store = useCreditsStore();
    await store.load();
    expect(store.error).toBe('unauthorized');
    expect(store.balance).toBeNull();
    expect(store.entries).toEqual([]);
    expect(store.loading).toBe(false);
  });

  test('starts checkout with the chosen pack and redirects to checkoutUrl', async () => {
    fetchHandler = (url, init) => {
      if (url === '/api/credits/checkout' && init.method === 'POST') {
        expect(JSON.parse(init.body)).toEqual({ pack: 'pack_10' });
        return jsonResponse(200, { checkoutUrl: 'https://checkout.dodopayments.com/abc' });
      }
      throw new Error('unexpected fetch ' + url);
    };
    const store = useCreditsStore();
    const ok = await store.checkout('pack_10');
    expect(ok).toBe(true);
    expect(fetchCalls).toHaveLength(1);
    expect(fetchCalls[0]!.init.method).toBe('POST');
    expect(fetchCalls[0]!.init.credentials).toBe('same-origin');
    expect(fetchCalls[0]!.init.headers).toEqual({ 'Content-Type': 'application/json' });
    expect(assigned).toEqual(['https://checkout.dodopayments.com/abc']);
    expect(store.checkoutBusy).toBeNull();
    expect(store.checkoutError).toBeNull();
  });

  test('shows the server error when checkout fails and does not redirect', async () => {
    fetchHandler = () => jsonResponse(400, { error: 'Unknown pack' });
    const store = useCreditsStore();
    const ok = await store.checkout('pack_5');
    expect(ok).toBe(false);
    expect(store.checkoutError).toBe('Unknown pack');
    expect(store.checkoutBusy).toBeNull();
    expect(assigned).toEqual([]);
  });

  test('polls every 3 s while payment is processing and stops once the balance rises', async () => {
    let balance = 10;
    fetchHandler = (url) => {
      if (url === '/api/credits?limit=20') return jsonResponse(200, creditsPayload({ balance }));
      throw new Error('unexpected fetch ' + url);
    };
    const store = useCreditsStore();
    await store.load();
    expect(store.balance).toBe(10);

    store.startPaymentPolling();
    expect(store.processing).toBe(true);
    expect(intervals).toHaveLength(1);
    expect(intervals[0]!.ms).toBe(3000);

    balance = 10;
    now += 3000;
    intervals[0]!.fn();
    await settle();
    expect(fetchCalls).toHaveLength(2);
    expect(store.processing).toBe(true);
    expect(store.balance).toBe(10);

    balance = 20;
    now += 3000;
    intervals[0]!.fn();
    await settle();
    expect(fetchCalls).toHaveLength(3);
    expect(store.balance).toBe(20);
    expect(store.processing).toBe(false);
    expect(cleared).toEqual([intervals[0]!.id]);

    now += 3000;
    intervals[0]!.fn();
    await settle();
    expect(fetchCalls).toHaveLength(3);
  });

  test('finishes at once when the top-up landed before the browser came back', async () => {
    const stored = new Map<string, string>([['ocs_checkout_at', '4500']]);
    (globalThis as any).sessionStorage = {
      getItem: (k: string) => stored.get(k) ?? null,
      setItem: (k: string, v: string) => void stored.set(k, v),
      removeItem: (k: string) => void stored.delete(k),
    };
    try {
      // creditsPayload has a +10 top-up at createdAt 5000, after the checkout at 4500.
      fetchHandler = () => jsonResponse(200, creditsPayload({ balance: 10 }));
      const store = useCreditsStore();
      await store.load();
      store.startPaymentPolling();
      expect(store.processing).toBe(false);
      expect(store.paymentStalled).toBe(false);
      expect(intervals).toHaveLength(0);
      expect(stored.has('ocs_checkout_at')).toBe(false);
    } finally {
      delete (globalThis as any).sessionStorage;
    }
  });

  test('finishes when a new top-up entry appears even if another charge kept the balance flat', async () => {
    let payload = creditsPayload({ balance: 10, entries: [] });
    fetchHandler = () => jsonResponse(200, payload);
    const store = useCreditsStore();
    await store.load();
    store.startPaymentPolling();
    expect(store.processing).toBe(true);
    payload = creditsPayload({ balance: 10, entries: [{ id: 'e9', kind: 'topup', amount: 10, sessionId: null, createdAt: now }] });
    now += 3000;
    intervals[0]!.fn();
    await settle();
    expect(store.processing).toBe(false);
  });

  test('stops polling after two minutes without a balance rise', async () => {
    fetchHandler = () => jsonResponse(200, creditsPayload({ balance: 10 }));
    const store = useCreditsStore();
    await store.load();
    store.startPaymentPolling();
    expect(store.processing).toBe(true);
    expect(intervals).toHaveLength(1);
    const poll = intervals[0]!;

    now += 119_000;
    poll.fn();
    await settle();
    expect(fetchCalls).toHaveLength(2);
    expect(store.processing).toBe(true);

    now += 1000;
    poll.fn();
    await settle();
    expect(fetchCalls).toHaveLength(2);
    expect(store.processing).toBe(false);
    expect(cleared).toEqual([poll.id]);
    expect(store.paymentStalled).toBe(true);
  });

  test('needs a top up only when a known balance is zero or below', async () => {
    const store = useCreditsStore();
    expect(store.needsTopUp).toBe(false);
    fetchHandler = () => jsonResponse(200, creditsPayload({ balance: 0 }));
    await store.load();
    expect(store.needsTopUp).toBe(true);
    fetchHandler = () => jsonResponse(200, creditsPayload({ balance: -0.5 }));
    await store.load();
    expect(store.needsTopUp).toBe(true);
    fetchHandler = () => jsonResponse(200, creditsPayload({ balance: 0.5 }));
    await store.load();
    expect(store.needsTopUp).toBe(false);
  });

  test('formats signed credit amounts', () => {
    expect(formatCreditDelta(10)).toBe('+$10.00');
    expect(formatCreditDelta(-0.0013)).toBe('-$0.0013');
    expect(formatCreditDelta(0)).toBe('$0.00');
  });
});
