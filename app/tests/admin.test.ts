// @ts-nocheck -- run by bun test; the Nuxt app tsconfig does not load Bun test types.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createPinia, setActivePinia } from 'pinia';
import { useAdminStore } from '../stores/admin';

const realFetch = globalThis.fetch;

let fetchCalls: Array<{ url: string; init: any }> = [];
let fetchHandler: (url: string, init?: any) => any = () => {
  throw new Error('unexpected fetch');
};

function jsonResponse(status: number, body: unknown) {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

function adminPayout(overrides: Record<string, unknown> = {}) {
  return {
    id: 'p1',
    accountId: 'a1',
    email: 'host@example.com',
    amount: 12,
    status: 'requested',
    method: { kind: 'bank', bankName: 'BCA', accountNumber: '123', accountHolder: 'Host' },
    requestedAt: 4000,
    decidedAt: null,
    reference: null,
    reason: null,
    ...overrides,
  };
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

describe('admin payouts store', () => {
  test('loads the requested queue from the admin endpoint with credentials', async () => {
    const rows = [
      adminPayout({ id: 'p1', email: 'one@example.com', requestedAt: 3000 }),
      adminPayout({ id: 'p2', email: 'two@example.com', requestedAt: 4000 }),
    ];
    fetchHandler = (url) => {
      if (url === '/api/admin/payouts?status=requested') return jsonResponse(200, rows);
      throw new Error('unexpected fetch ' + url);
    };
    const store = useAdminStore();
    await store.load();
    expect(fetchCalls).toHaveLength(1);
    expect(fetchCalls[0]!.url).toBe('/api/admin/payouts?status=requested');
    expect(fetchCalls[0]!.init).toEqual({ credentials: 'same-origin' });
    expect(store.payouts).toEqual(rows);
    expect(store.status).toBe('requested');
    expect(store.loading).toBe(false);
    expect(store.error).toBeNull();
    expect(store.forbidden).toBe(false);
  });

  test('switches tabs and loads the matching status', async () => {
    const pages: Record<string, any> = {
      requested: [adminPayout()],
      paid: [adminPayout({ id: 'p3', status: 'paid', reference: 'TX-1', decidedAt: 5000 })],
      rejected: [adminPayout({ id: 'p4', status: 'rejected', reason: 'Wrong details', decidedAt: 6000 })],
    };
    fetchHandler = (url) => {
      const parsed = new URL(url, 'https://app.example');
      if (parsed.pathname === '/api/admin/payouts') {
        return jsonResponse(200, pages[parsed.searchParams.get('status') ?? '']);
      }
      throw new Error('unexpected fetch ' + url);
    };
    const store = useAdminStore();
    await store.load();
    expect(store.payouts.map((item) => item.id)).toEqual(['p1']);

    await store.selectStatus('paid');
    expect(store.status).toBe('paid');
    expect(fetchCalls[1]!.url).toBe('/api/admin/payouts?status=paid');
    expect(store.payouts.map((item) => item.id)).toEqual(['p3']);

    await store.selectStatus('rejected');
    expect(store.status).toBe('rejected');
    expect(fetchCalls[2]!.url).toBe('/api/admin/payouts?status=rejected');
    expect(store.payouts.map((item) => item.id)).toEqual(['p4']);
  });

  test('shows Admins only on 403 and clears the queue', async () => {
    const store = useAdminStore();
    store.payouts = [adminPayout()];
    fetchHandler = () => jsonResponse(403, { error: 'forbidden' });
    await store.load();
    expect(store.forbidden).toBe(true);
    expect(store.error).toBeNull();
    expect(store.payouts).toEqual([]);
    expect(store.loading).toBe(false);
  });

  test('shows the server error when the queue fails to load', async () => {
    fetchHandler = () => jsonResponse(401, { error: 'unauthorized' });
    const store = useAdminStore();
    await store.load();
    expect(store.error).toBe('unauthorized');
    expect(store.forbidden).toBe(false);
    expect(store.payouts).toEqual([]);
    expect(store.loading).toBe(false);
  });

  test('marks a payout paid with a trimmed reference and removes it from requested', async () => {
    const store = useAdminStore();
    store.payouts = [adminPayout()];
    fetchHandler = (url, init) => {
      if (url === '/api/admin/payouts/p1/paid' && init.method === 'POST') {
        expect(JSON.parse(init.body)).toEqual({ reference: 'TX-99' });
        return jsonResponse(200, adminPayout({ status: 'paid', reference: 'TX-99', decidedAt: 5000 }));
      }
      throw new Error('unexpected fetch ' + url);
    };
    const ok = await store.markPaid('p1', '  TX-99  ');
    expect(ok).toBe(true);
    expect(fetchCalls).toHaveLength(1);
    expect(fetchCalls[0]!.init.credentials).toBe('same-origin');
    expect(fetchCalls[0]!.init.headers).toEqual({ 'Content-Type': 'application/json' });
    expect(store.payouts).toEqual([]);
    expect(store.actionBusy).toBeNull();
    expect(store.actionError).toBeNull();
  });

  test('requires a reference before marking paid', async () => {
    const store = useAdminStore();
    store.payouts = [adminPayout()];
    const ok = await store.markPaid('p1', '   ');
    expect(ok).toBe(false);
    expect(fetchCalls).toHaveLength(0);
    expect(store.actionError).toMatch(/reference/i);
    expect(store.payouts.map((item) => item.id)).toEqual(['p1']);
  });

  test('rejects a payout with a trimmed reason and removes it from requested', async () => {
    const store = useAdminStore();
    store.payouts = [adminPayout()];
    fetchHandler = (url, init) => {
      if (url === '/api/admin/payouts/p1/reject' && init.method === 'POST') {
        expect(JSON.parse(init.body)).toEqual({ reason: 'Bad bank details' });
        return jsonResponse(200, adminPayout({ status: 'rejected', reason: 'Bad bank details', decidedAt: 5000 }));
      }
      throw new Error('unexpected fetch ' + url);
    };
    const ok = await store.reject('p1', '  Bad bank details  ');
    expect(ok).toBe(true);
    expect(fetchCalls).toHaveLength(1);
    expect(store.payouts).toEqual([]);
    expect(store.actionBusy).toBeNull();
    expect(store.actionError).toBeNull();
  });

  test('requires a reason before rejecting', async () => {
    const store = useAdminStore();
    store.payouts = [adminPayout()];
    const ok = await store.reject('p1', '');
    expect(ok).toBe(false);
    expect(fetchCalls).toHaveLength(0);
    expect(store.actionError).toMatch(/reason/i);
    expect(store.payouts.map((item) => item.id)).toEqual(['p1']);
  });

  test('shows the server error and keeps the payout when an action fails', async () => {
    const store = useAdminStore();
    store.payouts = [adminPayout()];
    fetchHandler = () => jsonResponse(409, { error: 'payout is not requested' });
    const ok = await store.markPaid('p1', 'TX-99');
    expect(ok).toBe(false);
    expect(store.actionError).toBe('payout is not requested');
    expect(store.payouts.map((item) => item.id)).toEqual(['p1']);
    expect(store.actionBusy).toBeNull();
  });

  test('shows Admins only when an admin action returns 403', async () => {
    const store = useAdminStore();
    store.payouts = [adminPayout()];
    fetchHandler = () => jsonResponse(403, { error: 'forbidden' });
    const ok = await store.reject('p1', 'Bad bank details');
    expect(ok).toBe(false);
    expect(store.forbidden).toBe(true);
    expect(store.payouts).toEqual([]);
    expect(store.actionBusy).toBeNull();
  });
});
