import { defineStore } from 'pinia';
import { ref } from 'vue';
import { errorFrom } from './market';

export type AuthProvider = 'google' | 'github';

export interface Identity {
  provider: AuthProvider;
  email: string;
  login: string | null;
  createdAt: number;
}

const AUTH_ERROR_MESSAGES: Record<string, string> = {
  cancelled: 'Sign-in was cancelled.',
  invalid_state: 'Sign-in expired or was invalid. Try again.',
  no_verified_email: 'No verified email was shared. Verify an email with the provider and try again.',
  already_linked: 'That provider is already linked to another account.',
  provider_error: 'The provider could not complete sign-in. Try again or use email and password.',
};

export function authErrorMessage(code: string | null | undefined): string | null {
  if (!code) return null;
  return AUTH_ERROR_MESSAGES[code] ?? 'Something went wrong signing in. Try again.';
}

export function startUrl(provider: AuthProvider, mode: 'login' | 'link', returnPath: string): string {
  const params = new URLSearchParams({ mode, return: returnPath });
  return `/api/auth/${provider}/start?${params}`;
}

export const useAccountStore = defineStore('account', () => {
  const providers = ref<Record<AuthProvider, boolean>>({ google: false, github: false });
  const identities = ref<Identity[]>([]);
  const hasPassword = ref(false);
  const identitiesLoading = ref(false);
  const identitiesError = ref<string | null>(null);
  const unlinkBusy = ref<AuthProvider | null>(null);
  const unlinkError = ref<string | null>(null);
  const password = ref('');
  const currentPassword = ref('');
  const fieldErrors = ref<Record<string, string>>({});
  const passwordError = ref<string | null>(null);
  const passwordSaving = ref(false);
  const passwordSaved = ref(false);
  const authError = ref<string | null>(null);

  async function loadProviders() {
    try {
      const res = await fetch('/api/auth/providers', { credentials: 'same-origin' });
      const data: any = await res.json().catch(() => ({}));
      if (!res.ok) return;
      providers.value = { google: data?.google === true, github: data?.github === true };
    } catch {
      // Keep both provider buttons hidden; email + password still works.
    }
  }

  async function loadIdentities() {
    if (identitiesLoading.value) return;
    identitiesLoading.value = true;
    identitiesError.value = null;
    try {
      const res = await fetch('/api/auth/identities', { credentials: 'same-origin' });
      const data: any = await res.json().catch(() => ({}));
      if (!res.ok) {
        identitiesError.value = errorFrom(data, 'Could not load sign-in methods.');
        return;
      }
      identities.value = Array.isArray(data?.identities) ? data.identities : [];
      hasPassword.value = data?.hasPassword === true;
    } catch {
      identitiesError.value = 'Network error. Try again.';
    } finally {
      identitiesLoading.value = false;
    }
  }

  async function unlink(provider: AuthProvider): Promise<boolean> {
    if (unlinkBusy.value !== null) return false;
    unlinkBusy.value = provider;
    unlinkError.value = null;
    try {
      const res = await fetch(`/api/auth/identities/${provider}`, {
        method: 'DELETE',
        credentials: 'same-origin',
      });
      const data: any = await res.json().catch(() => ({}));
      if (!res.ok) {
        unlinkError.value =
          res.status === 409
            ? 'Keep at least one sign-in method.'
            : errorFrom(data, 'Could not disconnect that provider.');
        return false;
      }
      identities.value = identities.value.filter((identity) => identity.provider !== provider);
      return true;
    } catch {
      unlinkError.value = 'Network error. Try again.';
      return false;
    } finally {
      unlinkBusy.value = null;
    }
  }

  async function savePassword(): Promise<boolean> {
    if (passwordSaving.value) return false;
    const errors: Record<string, string> = {};
    const next = password.value;
    if (next.length < 8 || next.length > 200) {
      errors.password = 'Password must be 8 to 200 characters.';
    }
    if (hasPassword.value && currentPassword.value.length === 0) {
      errors.currentPassword = 'Enter your current password.';
    }
    fieldErrors.value = errors;
    passwordError.value = null;
    passwordSaved.value = false;
    if (Object.keys(errors).length > 0) return false;
    passwordSaving.value = true;
    const body: Record<string, string> = { password: next };
    if (hasPassword.value) body.currentPassword = currentPassword.value;
    try {
      const res = await fetch('/api/auth/password', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const data: any = await res.json().catch(() => ({}));
      if (!res.ok) {
        if (res.status === 401 && hasPassword.value) {
          fieldErrors.value = {
            currentPassword: errorFrom(data, 'Current password is incorrect.'),
          };
        } else if (res.status === 400) {
          fieldErrors.value = {
            password: errorFrom(data, 'Password must be 8 to 200 characters.'),
          };
        } else {
          passwordError.value = errorFrom(data, 'Could not save your password.');
        }
        return false;
      }
      hasPassword.value = true;
      password.value = '';
      currentPassword.value = '';
      passwordSaved.value = true;
      return true;
    } catch {
      passwordError.value = 'Network error. Try again.';
      return false;
    } finally {
      passwordSaving.value = false;
    }
  }

  function readAuthError(): string | null {
    if (typeof window === 'undefined') return null;
    const params = new URLSearchParams(window.location.search);
    const code = params.get('auth_error');
    if (!code) return null;
    authError.value = authErrorMessage(code);
    params.delete('auth_error');
    const query = params.toString();
    const cleaned = `${window.location.pathname}${query ? `?${query}` : ''}${window.location.hash}`;
    window.history.replaceState(window.history.state, '', cleaned);
    return authError.value;
  }

  return {
    providers,
    identities,
    hasPassword,
    identitiesLoading,
    identitiesError,
    unlinkBusy,
    unlinkError,
    password,
    currentPassword,
    fieldErrors,
    passwordError,
    passwordSaving,
    passwordSaved,
    authError,
    loadProviders,
    loadIdentities,
    unlink,
    savePassword,
    readAuthError,
  };
});
