import { defineStore } from 'pinia';
import { computed, ref } from 'vue';
import { formatCredits, errorFrom } from './market';

export interface CreditPack {
  id: string;
  credits: number;
}

export interface CreditEntry {
  id: string;
  kind: string;
  amount: number;
  sessionId: string | null;
  createdAt: number;
}

const PAYMENT_POLL_MS = 3000;
const PAYMENT_TIMEOUT_MS = 120_000;
const CHECKOUT_AT_KEY = 'ocs_checkout_at';
// Server and browser clocks differ; accept top-ups recorded slightly before the checkout click.
const CLOCK_SLACK_MS = 60_000;
// Returning without a recorded checkout (another tab or device): look this far back for the top-up.
const UNKNOWN_CHECKOUT_LOOKBACK_MS = 15 * 60_000;

function storage(): Storage | null {
  try {
    return typeof sessionStorage === 'undefined' ? null : sessionStorage;
  } catch {
    return null;
  }
}

export function formatCreditDelta(amount: number): string {
  const sign = amount > 0 ? '+' : amount < 0 ? '-' : '';
  return `${sign}${formatCredits(Math.abs(amount))}`;
}

export const useCreditsStore = defineStore('credits', () => {
  const balance = ref<number | null>(null);
  const packs = ref<CreditPack[]>([]);
  const entries = ref<CreditEntry[]>([]);
  const nextBefore = ref<number | null>(null);
  const loading = ref(false);
  const error = ref<string | null>(null);
  const historyLoading = ref(false);
  const historyError = ref<string | null>(null);
  const checkoutBusy = ref<string | null>(null);
  const checkoutError = ref<string | null>(null);
  const processing = ref(false);
  const paymentStalled = ref(false);

  const needsTopUp = computed(() => balance.value !== null && balance.value <= 0);

  let payTimer: ReturnType<typeof setInterval> | null = null;
  let payBaseline = 0;
  let paySince = 0;
  let payStartedAt = 0;
  let payBusy = false;

  async function requestCredits(before?: number): Promise<{ ok: true; data: any } | { ok: false; message: string }> {
    const params = new URLSearchParams();
    if (before !== undefined) params.set('before', String(before));
    params.set('limit', '20');
    try {
      const res = await fetch(`/api/credits?${params}`, { credentials: 'same-origin' });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) return { ok: false, message: errorFrom(data, 'Could not load credits.') };
      return { ok: true, data };
    } catch {
      return { ok: false, message: 'Network error. Try again.' };
    }
  }

  async function load() {
    if (loading.value) return;
    loading.value = true;
    error.value = null;
    try {
      const result = await requestCredits();
      if (!result.ok) {
        error.value = result.message;
        return;
      }
      const data = result.data;
      if (typeof data?.balance === 'number' && Number.isFinite(data.balance)) balance.value = data.balance;
      packs.value = Array.isArray(data?.packs) ? data.packs : [];
      entries.value = Array.isArray(data?.entries) ? data.entries : [];
      nextBefore.value = typeof data?.nextBefore === 'number' ? data.nextBefore : null;
    } finally {
      loading.value = false;
    }
  }

  async function loadOlder() {
    const before = nextBefore.value;
    if (typeof before !== 'number' || historyLoading.value) return;
    historyLoading.value = true;
    historyError.value = null;
    try {
      const result = await requestCredits(before);
      if (!result.ok) {
        historyError.value = result.message;
        return;
      }
      const page: CreditEntry[] = Array.isArray(result.data?.entries) ? result.data.entries : [];
      entries.value = [...entries.value, ...page];
      nextBefore.value = typeof result.data?.nextBefore === 'number' ? result.data.nextBefore : null;
    } finally {
      historyLoading.value = false;
    }
  }

  async function checkout(packId: string): Promise<boolean> {
    if (checkoutBusy.value !== null) return false;
    checkoutBusy.value = packId;
    checkoutError.value = null;
    try {
      const res = await fetch('/api/credits/checkout', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pack: packId }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        checkoutError.value = errorFrom(data, 'Could not start checkout.');
        return false;
      }
      const url = typeof data?.checkoutUrl === 'string' ? data.checkoutUrl : '';
      if (!url) {
        checkoutError.value = 'Could not start checkout.';
        return false;
      }
      storage()?.setItem(CHECKOUT_AT_KEY, String(Date.now()));
      if (typeof window !== 'undefined') window.location.assign(url);
      return true;
    } catch {
      checkoutError.value = 'Network error. Try again.';
      return false;
    } finally {
      checkoutBusy.value = null;
    }
  }

  function stopPaymentPolling() {
    if (payTimer !== null) {
      clearInterval(payTimer);
      payTimer = null;
    }
    processing.value = false;
  }

  async function pollPayment() {
    if (payBusy || !processing.value) return;
    if (Date.now() - payStartedAt >= PAYMENT_TIMEOUT_MS) {
      stopPaymentPolling();
      paymentStalled.value = true;
      return;
    }
    payBusy = true;
    try {
      const result = await requestCredits();
      if (!result.ok || !processing.value) return;
      const next = Number(result.data?.balance);
      if (!Number.isFinite(next)) return;
      balance.value = next;
      if (Array.isArray(result.data?.packs)) packs.value = result.data.packs;
      if (Array.isArray(result.data?.entries)) entries.value = result.data.entries;
      nextBefore.value = typeof result.data?.nextBefore === 'number' ? result.data.nextBefore : null;
      if (next > payBaseline || toppedUpSince()) finishPayment();
    } finally {
      payBusy = false;
    }
  }

  function toppedUpSince(): boolean {
    return entries.value.some((entry) => entry.kind === 'topup' && entry.amount > 0 && entry.createdAt >= paySince);
  }

  function finishPayment() {
    stopPaymentPolling();
    paymentStalled.value = false;
    storage()?.removeItem(CHECKOUT_AT_KEY);
  }

  function startPaymentPolling() {
    if (typeof window === 'undefined' || payTimer !== null) return;
    const recorded = Number(storage()?.getItem(CHECKOUT_AT_KEY));
    paySince = (Number.isFinite(recorded) && recorded > 0 ? recorded : Date.now() - UNKNOWN_CHECKOUT_LOOKBACK_MS) - CLOCK_SLACK_MS;
    paymentStalled.value = false;
    // The webhook often lands before the browser returns: done already, no waiting.
    if (toppedUpSince()) {
      finishPayment();
      return;
    }
    processing.value = true;
    payBaseline = balance.value ?? 0;
    payStartedAt = Date.now();
    payTimer = setInterval(() => {
      void pollPayment();
    }, PAYMENT_POLL_MS);
  }

  return {
    balance,
    packs,
    entries,
    nextBefore,
    loading,
    error,
    historyLoading,
    historyError,
    checkoutBusy,
    checkoutError,
    processing,
    paymentStalled,
    needsTopUp,
    load,
    loadOlder,
    checkout,
    startPaymentPolling,
    stopPaymentPolling,
  };
});
