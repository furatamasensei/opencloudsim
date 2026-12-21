// @ts-nocheck -- run by bun test; the Nuxt app tsconfig does not load Bun test types.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createPinia, setActivePinia } from 'pinia';
import { useUsageStore } from '../stores/usage';

const realFetch = globalThis.fetch;

let fetchCalls: Array<{ url: string; init: any }> = [];
let fetchHandler: (url: string, init?: any) => any = () => {
  throw new Error('unexpected fetch');
};

function jsonResponse(status: number, body: unknown) {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

beforeEach(() => {
  fetchCalls = [];
  fetchHandler = () => {
    throw new Error('unexpected fetch');
  };
  setActivePinia(createPinia());
  globalThis.fetch = (async (input: any, init?: any) => {
    const url = typeof input === 'string' ? input : String(input?.url ?? input);
    fetchCalls.push({ url, init });
    return fetchHandler(url, init);
  }) as any;
});

afterEach(() => {
  globalThis.fetch = realFetch;
});

describe('usage store', () => {
  test('loads developer sessions and appends older pages with before paging', async () => {
    const store = useUsageStore();
    const pages: Record<string, any> = {
      '': {
        sessions: [
          {
            id: 's3',
            nodeId: 'n1',
            nodeName: 'Studio iPhone',
            startedAt: 4000,
            endedAt: 5000,
            billableMs: 900,
            pricePerHour: 0.5,
            costCredits: 0.000125,
            endReason: 'developer_left',
          },
          {
            id: 's2',
            nodeId: 'n2',
            nodeName: 'QA Phone',
            startedAt: 3000,
            endedAt: null,
            billableMs: null,
            pricePerHour: 0.5,
            costCredits: null,
            endReason: null,
          },
        ],
        nextBefore: 3000,
      },
      '3000': {
        sessions: [
          {
            id: 's1',
            nodeId: 'n1',
            nodeName: 'Studio iPhone',
            startedAt: 2000,
            endedAt: 2500,
            billableMs: 500,
            pricePerHour: 0.5,
            costCredits: 0.000069,
            endReason: 'host_stopped',
          },
        ],
        nextBefore: null,
      },
    };
    fetchHandler = (url) => {
      const parsed = new URL(url, 'https://app.example');
      if (parsed.pathname === '/api/my/sessions') {
        expect(parsed.searchParams.get('limit')).toBe('20');
        const before = parsed.searchParams.get('before') ?? '';
        return jsonResponse(200, pages[before]);
      }
      throw new Error('unexpected fetch ' + url);
    };

    await store.loadSessions();
    expect(fetchCalls[0]!.url).toBe('/api/my/sessions?limit=20');
    expect(fetchCalls[0]!.init).toEqual({ credentials: 'same-origin' });
    expect(store.sessions.map((session) => session.id)).toEqual(['s3', 's2']);
    expect(store.nextBefore).toBe(3000);
    expect(store.sessionsLoading).toBe(false);
    expect(store.sessionsError).toBeNull();

    await store.loadOlderSessions();
    expect(fetchCalls).toHaveLength(2);
    expect(fetchCalls[1]!.url).toBe('/api/my/sessions?before=3000&limit=20');
    expect(store.sessions.map((session) => session.id)).toEqual(['s3', 's2', 's1']);
    expect(store.nextBefore).toBeNull();

    await store.loadOlderSessions();
    expect(fetchCalls).toHaveLength(2);
  });

  test('records the sessions error and keeps the list empty on failure', async () => {
    fetchHandler = () => jsonResponse(401, { error: 'unauthorized' });
    const store = useUsageStore();
    await store.loadSessions();
    expect(store.sessionsError).toBe('unauthorized');
    expect(store.sessions).toEqual([]);
    expect(store.sessionsLoading).toBe(false);
    expect(store.nextBefore).toBeNull();
  });

  test('loads developer and host usage totals', async () => {
    const totals = {
      developer: {
        month: { sessions: 2, billableMs: 72000, costCredits: 0.01 },
        allTime: { sessions: 5, billableMs: 360000, costCredits: 0.05 },
      },
      host: {
        month: { sessions: 1, billableMs: 60000, earningsCredits: 0.0033 },
        allTime: { sessions: 3, billableMs: 180000, earningsCredits: 0.01 },
      },
    };
    fetchHandler = (url) => {
      if (url === '/api/my/usage') return jsonResponse(200, totals);
      throw new Error('unexpected fetch ' + url);
    };
    const store = useUsageStore();
    await store.loadUsage();
    expect(fetchCalls).toHaveLength(1);
    expect(fetchCalls[0]!.url).toBe('/api/my/usage');
    expect(fetchCalls[0]!.init).toEqual({ credentials: 'same-origin' });
    expect(store.usage).toEqual(totals);
    expect(store.usageError).toBeNull();
    expect(store.usageLoading).toBe(false);
  });

  test('shows the server error when usage totals fail', async () => {
    fetchHandler = () => jsonResponse(503, { error: 'Usage unavailable' });
    const store = useUsageStore();
    await store.loadUsage();
    expect(store.usageError).toBe('Usage unavailable');
    expect(store.usage).toBeNull();
    expect(store.usageLoading).toBe(false);
  });
});
