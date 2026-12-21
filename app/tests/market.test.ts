// @ts-nocheck -- run by bun test; the Nuxt app tsconfig does not load Bun test types.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createPinia, setActivePinia } from 'pinia';
import { formatClock, formatCredits, formatDuration, formatPrice, useMarketStore } from '../stores/market';

const realFetch = globalThis.fetch;
const realSetInterval = globalThis.setInterval;
const realClearInterval = globalThis.clearInterval;

let fetchCalls: Array<{ url: string; init: any }> = [];
let fetchHandler: (url: string, init?: any) => any = () => {
  throw new Error('unexpected fetch');
};
let intervals: Array<{ id: number; fn: () => void; ms: number }> = [];
let cleared: number[] = [];
let nextTimerId = 1;

function jsonResponse(status: number, body: unknown) {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

async function settle() {
  for (let i = 0; i < 10; i++) await Promise.resolve();
}

function ownedNode(overrides: Record<string, unknown> = {}) {
  return {
    id: 'n1',
    name: 'My iPhone',
    deviceModel: 'iPhone 16 Pro',
    iosVersion: '18.2',
    status: 'free',
    listed: true,
    pricePerHour: 0.5,
    lastSeenAt: 12345,
    ...overrides,
  };
}

beforeEach(() => {
  fetchCalls = [];
  intervals = [];
  cleared = [];
  nextTimerId = 1;
  fetchHandler = () => {
    throw new Error('unexpected fetch');
  };
  setActivePinia(createPinia());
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
});

afterEach(() => {
  globalThis.fetch = realFetch;
  globalThis.setInterval = realSetInterval;
  globalThis.clearInterval = realClearInterval;
});

describe('marketplace list', () => {
  test('loads nodes and filters from the public endpoint with credentials', async () => {
    fetchHandler = (url) => {
      if (url === '/api/market/nodes') {
        return jsonResponse(200, {
          nodes: [
            { id: 'n1', name: 'iPhone 16 Pro', deviceModel: 'iPhone 16 Pro', iosVersion: '18.2', status: 'free', pricePerHour: 0.5 },
            { id: 'n2', name: 'QA Phone', deviceModel: 'iPhone 15', iosVersion: '18.2', status: 'busy', pricePerHour: 0.5 },
          ],
          filters: { models: ['iPhone 16 Pro', 'iPhone 15'], iosVersions: ['18.2'] },
        });
      }
      throw new Error('unexpected fetch ' + url);
    };
    const store = useMarketStore();
    await store.loadNodes();
    expect(fetchCalls).toHaveLength(1);
    expect(fetchCalls[0]!.url).toBe('/api/market/nodes');
    expect(fetchCalls[0]!.init).toEqual({ credentials: 'same-origin' });
    expect(store.nodes.map((n) => n.id)).toEqual(['n1', 'n2']);
    expect(store.nodes[0]!.status).toBe('free');
    expect(store.nodes[0]!.pricePerHour).toBe(0.5);
    expect(store.filters).toEqual({ models: ['iPhone 16 Pro', 'iPhone 15'], iosVersions: ['18.2'] });
    expect(store.nodesError).toBeNull();
    expect(store.nodesLoading).toBe(false);
  });

  test('sends model and ios filters as query parameters', async () => {
    fetchHandler = () => jsonResponse(200, { nodes: [], filters: { models: [], iosVersions: [] } });
    const store = useMarketStore();
    store.filterModel = 'iPhone 16 Pro';
    store.filterIos = '18.2';
    await store.loadNodes();
    const url = new URL(fetchCalls[0]!.url, 'https://app.example');
    expect(url.pathname).toBe('/api/market/nodes');
    expect(url.searchParams.get('model')).toBe('iPhone 16 Pro');
    expect(url.searchParams.get('ios')).toBe('18.2');
  });

  test('polls every 5 seconds with the current filters and stops', async () => {
    fetchHandler = () => jsonResponse(200, { nodes: [], filters: { models: [], iosVersions: [] } });
    const store = useMarketStore();
    await store.startPolling();
    expect(fetchCalls).toHaveLength(1);
    expect(intervals).toHaveLength(1);
    expect(intervals[0]!.ms).toBe(5000);

    await store.startPolling();
    expect(intervals).toHaveLength(1);
    expect(fetchCalls).toHaveLength(1);

    store.filterModel = 'iPhone 15';
    intervals[0]!.fn();
    await settle();
    expect(fetchCalls).toHaveLength(2);
    const url = new URL(fetchCalls[1]!.url, 'https://app.example');
    expect(url.searchParams.get('model')).toBe('iPhone 15');

    store.stopPolling();
    expect(cleared).toEqual([intervals[0]!.id]);
    store.stopPolling();
    expect(cleared).toEqual([intervals[0]!.id]);
  });

  test('shows the server error when the list fails', async () => {
    fetchHandler = () => jsonResponse(503, { error: 'Marketplace unavailable' });
    const store = useMarketStore();
    await store.loadNodes();
    expect(store.nodesError).toBe('Marketplace unavailable');
    expect(store.nodes).toEqual([]);
    expect(store.nodesLoading).toBe(false);
  });

  test('formats prices as dollars per hour', () => {
    expect(formatPrice(0.5)).toBe('$0.50/hr');
    expect(formatPrice(1.25)).toBe('$1.25/hr');
  });

  test('formats credits and billable clock times', () => {
    expect(formatCredits(0.1047)).toBe('$0.10');
    expect(formatCredits(10)).toBe('$10.00');
    expect(formatCredits(0.000912)).toBe('$0.000912');
    expect(formatCredits(0)).toBe('$0.00');
    expect(formatCredits(-0.5)).toBe('-$0.50');
    expect(formatClock(0)).toBe('00:00:00');
    expect(formatClock(754_000)).toBe('00:12:34');
    expect(formatClock(3_661_000)).toBe('01:01:01');
  });
});

describe('my nodes', () => {
  test('loads owned nodes with the session cookie', async () => {
    const owned = [
      ownedNode(),
      ownedNode({ id: 'n2', name: 'Old Phone', deviceModel: 'iPhone SE', iosVersion: '17.5', status: 'offline', listed: false, pricePerHour: null, lastSeenAt: null }),
    ];
    fetchHandler = (url) => {
      if (url === '/api/my/nodes') return jsonResponse(200, owned);
      throw new Error('unexpected fetch ' + url);
    };
    const store = useMarketStore();
    await store.loadMyNodes();
    expect(fetchCalls[0]!.url).toBe('/api/my/nodes');
    expect(fetchCalls[0]!.init).toEqual({ credentials: 'same-origin' });
    expect(store.myNodes).toEqual(owned);
    expect(store.myError).toBeNull();
    expect(store.myLoading).toBe(false);
  });

  test('renames a node with a trimmed PATCH and updates it in place', async () => {
    const store = useMarketStore();
    store.myNodes = [ownedNode({ name: 'Old' })];
    fetchHandler = (url, init) => {
      if (url === '/api/my/nodes/n1' && init.method === 'PATCH') {
        const body = JSON.parse(init.body);
        return jsonResponse(200, ownedNode({ name: body.name }));
      }
      throw new Error('unexpected fetch ' + url);
    };
    const ok = await store.renameNode('n1', '  Studio Phone  ');
    expect(ok).toBe(true);
    expect(fetchCalls[0]!.url).toBe('/api/my/nodes/n1');
    expect(fetchCalls[0]!.init.method).toBe('PATCH');
    expect(fetchCalls[0]!.init.credentials).toBe('same-origin');
    expect(fetchCalls[0]!.init.headers).toEqual({ 'Content-Type': 'application/json' });
    expect(JSON.parse(fetchCalls[0]!.init.body)).toEqual({ name: 'Studio Phone' });
    expect(store.myNodes[0]!.name).toBe('Studio Phone');
    expect(store.myError).toBeNull();
  });

  test('rejects names longer than 60 characters without calling the API', async () => {
    const store = useMarketStore();
    store.myNodes = [ownedNode({ name: 'Old' })];
    const ok = await store.renameNode('n1', 'x'.repeat(61));
    expect(ok).toBe(false);
    expect(fetchCalls).toHaveLength(0);
    expect(store.myError).toMatch(/60/);
    expect(store.myNodes[0]!.name).toBe('Old');
  });

  test('keeps the old node and shows the server error when a rename fails', async () => {
    const store = useMarketStore();
    store.myNodes = [ownedNode({ name: 'Old' })];
    fetchHandler = () => jsonResponse(400, { error: 'Invalid name' });
    const ok = await store.renameNode('n1', 'New');
    expect(ok).toBe(false);
    expect(store.myError).toBe('Invalid name');
    expect(store.myNodes[0]!.name).toBe('Old');
  });

  test('toggles listed by PATCHing the opposite flag', async () => {
    const store = useMarketStore();
    store.myNodes = [ownedNode()];
    fetchHandler = (url, init) => {
      if (url === '/api/my/nodes/n1') {
        const body = JSON.parse(init.body);
        return jsonResponse(200, ownedNode({ listed: body.listed }));
      }
      throw new Error('unexpected fetch ' + url);
    };
    const ok = await store.toggleListed('n1');
    expect(ok).toBe(true);
    expect(fetchCalls[0]!.init.method).toBe('PATCH');
    expect(fetchCalls[0]!.init.credentials).toBe('same-origin');
    expect(fetchCalls[0]!.init.headers).toEqual({ 'Content-Type': 'application/json' });
    expect(JSON.parse(fetchCalls[0]!.init.body)).toEqual({ listed: false });
    expect(store.myNodes[0]!.listed).toBe(false);
  });
});

describe('session history', () => {
  test('loads the first page and appends older sessions with before paging', async () => {
    const store = useMarketStore();
    const pages: Record<string, any> = {
      '': {
        sessions: [
          { id: 's3', startedAt: 4000, endedAt: 5000, durationMs: 1000, endReason: 'developer_left' },
          { id: 's2', startedAt: 3000, endedAt: null, durationMs: null, endReason: null },
        ],
        nextBefore: 3000,
      },
      '3000': {
        sessions: [{ id: 's1', startedAt: 2000, endedAt: 2500, durationMs: 500, endReason: 'host_stopped' }],
        nextBefore: null,
      },
    };
    fetchHandler = (url) => {
      const parsed = new URL(url, 'https://app.example');
      if (parsed.pathname === '/api/my/nodes/n1/sessions') {
        expect(parsed.searchParams.get('limit')).toBe('20');
        const before = parsed.searchParams.get('before') ?? '';
        return jsonResponse(200, pages[before]);
      }
      throw new Error('unexpected fetch ' + url);
    };
    await store.loadHistory('n1');
    expect(fetchCalls[0]!.init).toEqual({ credentials: 'same-origin' });
    expect(store.history.n1.map((session) => session.id)).toEqual(['s3', 's2']);
    expect(store.nextBefore.n1).toBe(3000);
    expect(store.historyLoading.n1).toBe(false);
    expect(store.historyError.n1).toBeNull();

    await store.loadOlderHistory('n1');
    expect(fetchCalls).toHaveLength(2);
    expect(store.history.n1.map((session) => session.id)).toEqual(['s3', 's2', 's1']);
    expect(store.nextBefore.n1).toBeNull();

    await store.loadOlderHistory('n1');
    expect(fetchCalls).toHaveLength(2);
  });

  test('records the history error per node', async () => {
    fetchHandler = () => jsonResponse(404, { error: 'Node not found' });
    const store = useMarketStore();
    await store.loadHistory('n9');
    expect(store.historyError.n9).toBe('Node not found');
    expect(store.history.n9).toBeUndefined();
    expect(store.historyLoading.n9).toBe(false);
  });

  test('formats session durations', () => {
    expect(formatDuration(500)).toBe('500 ms');
    expect(formatDuration(1500)).toBe('1.5s');
    expect(formatDuration(90000)).toBe('1m 30s');
    expect(formatDuration(3661000)).toBe('1h 1m 1s');
  });
});
