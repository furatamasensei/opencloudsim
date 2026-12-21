// @ts-nocheck -- run by bun test; the Nuxt app tsconfig does not load Bun test types.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createPinia, setActivePinia } from 'pinia';
import { authErrorMessage, startUrl, useAccountStore } from '../stores/account';

const realFetch = globalThis.fetch;
const realWindow = (globalThis as any).window;

let fetchCalls: Array<{ url: string; init: any }> = [];
let fetchHandler: (url: string, init?: any) => any = () => {
  throw new Error('unexpected fetch');
};
let replaced: Array<{ state: any; url: string }> = [];
let fakeWindow: any;

function jsonResponse(status: number, body: unknown) {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

function setLocation(pathname: string, search: string, hash = '') {
  fakeWindow = {
    location: { pathname, search, hash },
    history: {
      state: { preserved: true },
      replaceState(state: any, _title: string, url: string) {
        replaced.push({ state, url });
        const parsed = new URL(url, 'https://app.example');
        fakeWindow.location.pathname = parsed.pathname;
        fakeWindow.location.search = parsed.search;
        fakeWindow.location.hash = parsed.hash;
      },
    },
  };
  (globalThis as any).window = fakeWindow;
}

beforeEach(() => {
  fetchCalls = [];
  replaced = [];
  fetchHandler = () => {
    throw new Error('unexpected fetch');
  };
  setLocation('/', '', '');
  setActivePinia(createPinia());
  globalThis.fetch = (async (input: any, init?: any) => {
    const url = typeof input === 'string' ? input : String(input?.url ?? input);
    fetchCalls.push({ url, init });
    return fetchHandler(url, init);
  }) as any;
});

afterEach(() => {
  globalThis.fetch = realFetch;
  (globalThis as any).window = realWindow;
});

describe('account store', () => {
  test('builds provider start urls with mode and return path', () => {
    expect(startUrl('google', 'login', '/?account=1')).toBe(
      '/api/auth/google/start?mode=login&return=%2F%3Faccount%3D1',
    );
    expect(startUrl('github', 'link', '/?account=1')).toBe(
      '/api/auth/github/start?mode=link&return=%2F%3Faccount%3D1',
    );
  });

  test('loads which providers are configured with credentials', async () => {
    fetchHandler = (url) => {
      if (url === '/api/auth/providers') return jsonResponse(200, { google: true, github: false });
      throw new Error('unexpected fetch ' + url);
    };
    const store = useAccountStore();
    await store.loadProviders();
    expect(fetchCalls).toEqual([{ url: '/api/auth/providers', init: { credentials: 'same-origin' } }]);
    expect(store.providers).toEqual({ google: true, github: false });
  });

  test('keeps both provider buttons hidden when the providers request fails', async () => {
    fetchHandler = () => jsonResponse(503, { error: 'down' });
    const store = useAccountStore();
    await store.loadProviders();
    expect(store.providers).toEqual({ google: false, github: false });
  });

  test('loads identities and the hasPassword flag with credentials', async () => {
    const identities = [
      { provider: 'github', email: 'dev@example.com', login: 'octocat', createdAt: 123 },
    ];
    fetchHandler = (url) => {
      if (url === '/api/auth/identities') return jsonResponse(200, { identities, hasPassword: false });
      throw new Error('unexpected fetch ' + url);
    };
    const store = useAccountStore();
    await store.loadIdentities();
    expect(fetchCalls).toEqual([{ url: '/api/auth/identities', init: { credentials: 'same-origin' } }]);
    expect(store.identities).toEqual(identities);
    expect(store.hasPassword).toBe(false);
    expect(store.identitiesLoading).toBe(false);
    expect(store.identitiesError).toBeNull();
  });

  test('records the identities error without throwing', async () => {
    fetchHandler = () => jsonResponse(401, { error: 'unauthorized' });
    const store = useAccountStore();
    await store.loadIdentities();
    expect(store.identitiesError).toBe('unauthorized');
    expect(store.identities).toEqual([]);
    expect(store.identitiesLoading).toBe(false);
  });

  test('unlinks a provider with DELETE and removes the identity', async () => {
    const identities = [
      { provider: 'google', email: 'dev@example.com', login: null, createdAt: 100 },
      { provider: 'github', email: 'dev@example.com', login: 'octocat', createdAt: 200 },
    ];
    fetchHandler = (url, init) => {
      if (url === '/api/auth/identities') return jsonResponse(200, { identities, hasPassword: false });
      if (url === '/api/auth/identities/google' && init?.method === 'DELETE') return jsonResponse(200, { ok: true });
      throw new Error('unexpected fetch ' + url);
    };
    const store = useAccountStore();
    await store.loadIdentities();
    const ok = await store.unlink('google');
    expect(ok).toBe(true);
    const del = fetchCalls.find((call) => call.url === '/api/auth/identities/google')!;
    expect(del.init).toEqual({ method: 'DELETE', credentials: 'same-origin' });
    expect(store.identities.map((identity: any) => identity.provider)).toEqual(['github']);
    expect(store.unlinkError).toBeNull();
    expect(store.unlinkBusy).toBeNull();
  });

  test('shows the keep-one-method message when unlinking returns 409', async () => {
    const identities = [{ provider: 'github', email: 'dev@example.com', login: 'octocat', createdAt: 200 }];
    fetchHandler = (url, init) => {
      if (url === '/api/auth/identities') return jsonResponse(200, { identities, hasPassword: false });
      if (url === '/api/auth/identities/github' && init?.method === 'DELETE') {
        return jsonResponse(409, { error: 'last sign-in method' });
      }
      throw new Error('unexpected fetch ' + url);
    };
    const store = useAccountStore();
    await store.loadIdentities();
    const ok = await store.unlink('github');
    expect(ok).toBe(false);
    expect(store.unlinkError).toBe('Keep at least one sign-in method.');
    expect(store.identities).toHaveLength(1);
  });

  test('records server and network unlink failures and keeps the identity', async () => {
    const identities = [{ provider: 'google', email: 'dev@example.com', login: null, createdAt: 100 }];
    fetchHandler = (url, init) => {
      if (url === '/api/auth/identities') return jsonResponse(200, { identities, hasPassword: false });
      if (url === '/api/auth/identities/google' && init?.method === 'DELETE') {
        return jsonResponse(404, { error: 'not linked' });
      }
      throw new Error('unexpected fetch ' + url);
    };
    const store = useAccountStore();
    await store.loadIdentities();
    expect(await store.unlink('google')).toBe(false);
    expect(store.unlinkError).toBe('not linked');
    expect(store.identities).toHaveLength(1);
    fetchHandler = () => {
      throw new Error('offline');
    };
    expect(await store.unlink('google')).toBe(false);
    expect(store.unlinkError).toBe('Network error. Try again.');
    expect(store.unlinkBusy).toBeNull();
  });

  test('sets a password without currentPassword when none exists', async () => {
    fetchHandler = (url, init) => {
      if (url === '/api/auth/password' && init?.method === 'POST') return jsonResponse(200, { ok: true });
      throw new Error('unexpected fetch ' + url);
    };
    const store = useAccountStore();
    store.password = 'newpass123';
    const ok = await store.savePassword();
    expect(ok).toBe(true);
    expect(fetchCalls).toHaveLength(1);
    expect(fetchCalls[0]!.url).toBe('/api/auth/password');
    expect(fetchCalls[0]!.init.credentials).toBe('same-origin');
    expect(fetchCalls[0]!.init.headers).toEqual({ 'Content-Type': 'application/json' });
    expect(JSON.parse(fetchCalls[0]!.init.body)).toEqual({ password: 'newpass123' });
    expect(store.hasPassword).toBe(true);
    expect(store.password).toBe('');
    expect(store.passwordSaved).toBe(true);
    expect(store.passwordError).toBeNull();
    expect(store.fieldErrors).toEqual({});
  });

  test('changes a password with currentPassword when one exists', async () => {
    fetchHandler = (url, init) => {
      if (url === '/api/auth/identities') return jsonResponse(200, { identities: [], hasPassword: true });
      if (url === '/api/auth/password' && init?.method === 'POST') return jsonResponse(200, { ok: true });
      throw new Error('unexpected fetch ' + url);
    };
    const store = useAccountStore();
    await store.loadIdentities();
    store.currentPassword = 'oldpass123';
    store.password = 'newpass123';
    expect(await store.savePassword()).toBe(true);
    const post = fetchCalls.find((call) => call.url === '/api/auth/password')!;
    expect(JSON.parse(post.init.body)).toEqual({ password: 'newpass123', currentPassword: 'oldpass123' });
    expect(store.currentPassword).toBe('');
  });

  test('requires the current password before changing it', async () => {
    fetchHandler = () => jsonResponse(200, { identities: [], hasPassword: true });
    const store = useAccountStore();
    await store.loadIdentities();
    store.password = 'newpass123';
    const ok = await store.savePassword();
    expect(ok).toBe(false);
    expect(fetchCalls).toHaveLength(1);
    expect(store.fieldErrors.currentPassword).toBeTruthy();
    expect(store.fieldErrors.password).toBeUndefined();
  });

  test('rejects a password shorter than 8 characters without a request', async () => {
    const store = useAccountStore();
    store.password = 'short';
    const ok = await store.savePassword();
    expect(ok).toBe(false);
    expect(fetchCalls).toHaveLength(0);
    expect(store.fieldErrors.password).toBeTruthy();
    expect(store.passwordSaving).toBe(false);
  });

  test('maps password server errors to their fields', async () => {
    fetchHandler = (url, init) => {
      if (url === '/api/auth/identities') return jsonResponse(200, { identities: [], hasPassword: true });
      if (url === '/api/auth/password') return jsonResponse(401, { error: 'current password is incorrect' });
      throw new Error('unexpected fetch ' + url);
    };
    const store = useAccountStore();
    await store.loadIdentities();
    store.currentPassword = 'wrongpass';
    store.password = 'newpass123';
    expect(await store.savePassword()).toBe(false);
    expect(store.fieldErrors.currentPassword).toBe('current password is incorrect');
    expect(store.hasPassword).toBe(true);

    fetchHandler = (url, init) => {
      if (url === '/api/auth/password') return jsonResponse(400, { error: 'invalid password' });
      throw new Error('unexpected fetch ' + url);
    };
    store.password = 'newpass123';
    store.currentPassword = 'oldpass123';
    expect(await store.savePassword()).toBe(false);
    expect(store.fieldErrors.password).toBe('invalid password');
    expect(store.passwordSaving).toBe(false);
  });

  test('maps auth_error query codes to messages', () => {
    expect(authErrorMessage('cancelled')).toBe('Sign-in was cancelled.');
    expect(authErrorMessage('invalid_state')).toBe('Sign-in expired or was invalid. Try again.');
    expect(authErrorMessage('no_verified_email')).toBe(
      'No verified email was shared. Verify an email with the provider and try again.',
    );
    expect(authErrorMessage('already_linked')).toBe('That provider is already linked to another account.');
    expect(authErrorMessage('provider_error')).toBe(
      'The provider could not complete sign-in. Try again or use email and password.',
    );
    expect(authErrorMessage('unknown_code')).toBe('Something went wrong signing in. Try again.');
    expect(authErrorMessage(null)).toBeNull();
  });

  test('reads auth_error, stores the message and removes the query param', () => {
    setLocation('/', '?auth_error=cancelled&node=abc', '#frag');
    const store = useAccountStore();
    store.readAuthError();
    expect(store.authError).toBe('Sign-in was cancelled.');
    expect(replaced).toHaveLength(1);
    expect(replaced[0]!.state).toEqual({ preserved: true });
    expect(replaced[0]!.url).toBe('/?node=abc#frag');
    expect(fakeWindow.location.search).toBe('?node=abc');
  });

  test('leaves a clean url without auth_error untouched', () => {
    setLocation('/', '?node=1', '');
    const store = useAccountStore();
    store.readAuthError();
    expect(store.authError).toBeNull();
    expect(replaced).toHaveLength(0);
    setLocation('/', '?auth_error=no_verified_email', '');
    store.readAuthError();
    expect(store.authError).toBe(
      'No verified email was shared. Verify an email with the provider and try again.',
    );
    expect(replaced[0]!.url).toBe('/');
  });
});
