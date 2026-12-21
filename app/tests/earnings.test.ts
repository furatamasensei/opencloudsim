// @ts-nocheck -- run by bun test; the Nuxt app tsconfig does not load Bun test types.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createPinia, setActivePinia } from 'pinia';
import { formatPayoutMethod, useEarningsStore } from '../stores/earnings';

const realFetch = globalThis.fetch;

let fetchCalls: Array<{ url: string; init: any }> = [];
let fetchHandler: (url: string, init?: any) => any = () => {
  throw new Error('unexpected fetch');
};

function jsonResponse(status: number, body: unknown) {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

const bankMethod = {
  kind: 'bank',
  bankName: 'BCA',
  accountNumber: '1234567890',
  accountHolder: 'Host Name',
};

function payout(overrides: Record<string, unknown> = {}) {
  return {
    id: 'p1',
    amount: 12,
    status: 'requested',
    method: bankMethod,
    requestedAt: 4000,
    decidedAt: null,
    reference: null,
    reason: null,
    ...overrides,
  };
}

function earningsPayload(overrides: Record<string, unknown> = {}) {
  return {
    pending: 2,
    available: 12,
    requested: 0,
    paid: 5,
    total: 19,
    minimumPayout: 10,
    holdDays: 14,
    nextAvailableAt: 1_900_000_000_000,
    method: bankMethod,
    openPayout: null,
    payouts: [
      payout({ id: 'p2', status: 'paid', reference: 'TX-1', decidedAt: 6000 }),
      payout({ id: 'p1' }),
    ],
    nextBefore: 3000,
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

describe('earnings store', () => {
  test('loads the earnings buckets, saved method and first payout page with credentials', async () => {
    const open = payout({ id: 'p3' });
    fetchHandler = (url) => {
      if (url === '/api/earnings?limit=20') {
        return jsonResponse(200, earningsPayload({ openPayout: open }));
      }
      throw new Error('unexpected fetch ' + url);
    };
    const store = useEarningsStore();
    await store.load();
    expect(fetchCalls).toHaveLength(1);
    expect(fetchCalls[0]!.url).toBe('/api/earnings?limit=20');
    expect(fetchCalls[0]!.init).toEqual({ credentials: 'same-origin' });
    expect(store.pending).toBe(2);
    expect(store.available).toBe(12);
    expect(store.requested).toBe(0);
    expect(store.paid).toBe(5);
    expect(store.total).toBe(19);
    expect(store.minimumPayout).toBe(10);
    expect(store.holdDays).toBe(14);
    expect(store.nextAvailableAt).toBe(1_900_000_000_000);
    expect(store.method).toEqual(bankMethod);
    expect(store.openPayout).toEqual(open);
    expect(store.payouts.map((item: any) => item.id)).toEqual(['p2', 'p1']);
    expect(store.nextBefore).toBe(3000);
    expect(store.loaded).toBe(true);
    expect(store.loading).toBe(false);
    expect(store.error).toBeNull();
    expect(store.methodKind).toBe('bank');
    expect(store.bankName).toBe('BCA');
    expect(store.accountNumber).toBe('1234567890');
    expect(store.accountHolder).toBe('Host Name');
  });

  test('restores a saved PayPal method into the form', async () => {
    fetchHandler = () =>
      jsonResponse(200, earningsPayload({ method: { kind: 'paypal', paypalEmail: 'host@example.com' } }));
    const store = useEarningsStore();
    await store.load();
    expect(store.methodKind).toBe('paypal');
    expect(store.paypalEmail).toBe('host@example.com');
  });

  test('appends older payouts with before paging until nextBefore is null', async () => {
    const store = useEarningsStore();
    fetchHandler = (url) => {
      const parsed = new URL(url, 'https://app.example');
      if (parsed.pathname !== '/api/earnings') throw new Error('unexpected fetch ' + url);
      expect(parsed.searchParams.get('limit')).toBe('20');
      const before = parsed.searchParams.get('before') ?? '';
      if (before === '') return jsonResponse(200, earningsPayload());
      if (before === '3000') {
        return jsonResponse(
          200,
          earningsPayload({
            payouts: [payout({ id: 'p0', status: 'rejected', reason: 'Bad details', decidedAt: 5000 })],
            nextBefore: null,
          }),
        );
      }
      throw new Error('unexpected before ' + before);
    };
    await store.load();
    await store.loadOlder();
    expect(fetchCalls).toHaveLength(2);
    expect(fetchCalls[1]!.url).toBe('/api/earnings?before=3000&limit=20');
    expect(store.payouts.map((item: any) => item.id)).toEqual(['p2', 'p1', 'p0']);
    expect(store.nextBefore).toBeNull();
    expect(store.historyLoading).toBe(false);
    expect(store.historyError).toBeNull();
    await store.loadOlder();
    expect(fetchCalls).toHaveLength(2);
  });

  test('records the history error when an older page fails', async () => {
    const store = useEarningsStore();
    fetchHandler = (url) => {
      if (url === '/api/earnings?limit=20') return jsonResponse(200, earningsPayload());
      return jsonResponse(503, { error: 'Payouts unavailable' });
    };
    await store.load();
    await store.loadOlder();
    expect(store.historyError).toBe('Payouts unavailable');
    expect(store.payouts.map((item: any) => item.id)).toEqual(['p2', 'p1']);
    expect(store.historyLoading).toBe(false);
  });

  test('shows the server error when earnings fail to load', async () => {
    fetchHandler = () => jsonResponse(401, { error: 'unauthorized' });
    const store = useEarningsStore();
    await store.load();
    expect(store.error).toBe('unauthorized');
    expect(store.loaded).toBe(false);
    expect(store.payouts).toEqual([]);
    expect(store.loading).toBe(false);
  });

  test('saves bank details with a trimmed PUT and updates the saved method', async () => {
    const store = useEarningsStore();
    store.methodKind = 'bank';
    store.bankName = ' BCA ';
    store.accountNumber = ' 1234567890 ';
    store.accountHolder = ' Host Name ';
    fetchHandler = (url, init) => {
      if (url === '/api/earnings/method' && init.method === 'PUT') {
        expect(JSON.parse(init.body)).toEqual(bankMethod);
        return jsonResponse(200, bankMethod);
      }
      throw new Error('unexpected fetch ' + url);
    };
    const ok = await store.saveMethod();
    expect(ok).toBe(true);
    expect(fetchCalls).toHaveLength(1);
    expect(fetchCalls[0]!.init.credentials).toBe('same-origin');
    expect(fetchCalls[0]!.init.headers).toEqual({ 'Content-Type': 'application/json' });
    expect(store.method).toEqual(bankMethod);
    expect(store.methodSaving).toBe(false);
    expect(store.methodError).toBeNull();
    expect(store.fieldErrors).toEqual({});
  });

  test('saves PayPal details with only the paypalEmail field', async () => {
    const store = useEarningsStore();
    store.methodKind = 'paypal';
    store.paypalEmail = ' host@example.com ';
    fetchHandler = (url, init) => {
      if (url === '/api/earnings/method' && init.method === 'PUT') {
        expect(JSON.parse(init.body)).toEqual({ kind: 'paypal', paypalEmail: 'host@example.com' });
        return jsonResponse(200, { kind: 'paypal', paypalEmail: 'host@example.com' });
      }
      throw new Error('unexpected fetch ' + url);
    };
    const ok = await store.saveMethod();
    expect(ok).toBe(true);
    expect(store.method).toEqual({ kind: 'paypal', paypalEmail: 'host@example.com' });
  });

  test('maps a server error naming a method field to that field', async () => {
    const store = useEarningsStore();
    store.methodKind = 'paypal';
    store.paypalEmail = 'not-an-email';
    fetchHandler = () => jsonResponse(400, { error: 'invalid paypalEmail' });
    const ok = await store.saveMethod();
    expect(ok).toBe(false);
    expect(store.fieldErrors).toEqual({ paypalEmail: 'invalid paypalEmail' });
    expect(store.methodError).toBeNull();
    expect(store.method).toBeNull();
    expect(store.methodSaving).toBe(false);
  });

  test('shows a general method error when the server error names no field', async () => {
    const store = useEarningsStore();
    fetchHandler = () => jsonResponse(400, { error: 'invalid method' });
    const ok = await store.saveMethod();
    expect(ok).toBe(false);
    expect(store.fieldErrors).toEqual({});
    expect(store.methodError).toBe('invalid method');
    expect(store.methodSaving).toBe(false);
  });

  test('disables the request with the reason: no method, below minimum, or open payout', () => {
    const store = useEarningsStore();
    store.minimumPayout = 10;
    store.method = null;
    store.available = 12;
    expect(store.canRequestPayout).toBe(false);
    expect(store.requestDisabledReason).toMatch(/method/i);

    store.method = bankMethod;
    store.available = 7.5;
    expect(store.canRequestPayout).toBe(false);
    expect(store.requestDisabledReason).toContain('$10.00');
    expect(store.requestDisabledReason).toContain('$2.50');

    store.available = 12;
    expect(store.canRequestPayout).toBe(true);
    expect(store.requestDisabledReason).toBeNull();

    store.openPayout = payout();
    expect(store.canRequestPayout).toBe(false);
    expect(store.requestDisabledReason).toMatch(/open/i);
  });

  test('requests a payout of the whole available balance and moves it to requested', async () => {
    const store = useEarningsStore();
    store.method = bankMethod;
    store.available = 12;
    store.requested = 0;
    store.total = 19;
    const requested = payout({ amount: 12, status: 'requested' });
    fetchHandler = (url, init) => {
      if (url === '/api/earnings/payouts' && init.method === 'POST') {
        return jsonResponse(200, requested);
      }
      throw new Error('unexpected fetch ' + url);
    };
    const ok = await store.requestPayout();
    expect(ok).toBe(true);
    expect(fetchCalls).toHaveLength(1);
    expect(fetchCalls[0]!.init.credentials).toBe('same-origin');
    expect(fetchCalls[0]!.init.body).toBeUndefined();
    expect(store.available).toBe(0);
    expect(store.requested).toBe(12);
    expect(store.openPayout).toEqual(requested);
    expect(store.payouts[0]).toEqual(requested);
    expect(store.requestError).toBeNull();
    expect(store.requestBusy).toBe(false);
    expect(store.canRequestPayout).toBe(false);
  });

  test('refuses to request when a method is missing or the balance is below the minimum', async () => {
    const store = useEarningsStore();
    store.method = null;
    store.available = 12;
    expect(await store.requestPayout()).toBe(false);
    store.method = bankMethod;
    store.available = 9.99;
    expect(await store.requestPayout()).toBe(false);
    expect(fetchCalls).toHaveLength(0);
  });

  test('shows the server error when a payout request is refused', async () => {
    const store = useEarningsStore();
    store.method = bankMethod;
    store.available = 12;
    fetchHandler = () => jsonResponse(409, { error: 'open payout exists' });
    const ok = await store.requestPayout();
    expect(ok).toBe(false);
    expect(store.requestError).toBe('open payout exists');
    expect(store.available).toBe(12);
    expect(store.openPayout).toBeNull();
    expect(store.requestBusy).toBe(false);
  });

  test('formats bank and PayPal payout details', () => {
    expect(formatPayoutMethod(bankMethod)).toBe('Bank: BCA · 1234567890 · Host Name');
    expect(formatPayoutMethod({ kind: 'paypal', paypalEmail: 'host@example.com' })).toBe(
      'PayPal: host@example.com',
    );
  });
});
