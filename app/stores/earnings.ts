import { defineStore } from 'pinia';
import { computed, ref } from 'vue';
import { errorFrom, formatCredits } from './market';

export type PayoutStatus = 'requested' | 'paid' | 'rejected';

export type PayoutMethod =
  | { kind: 'bank'; bankName: string; accountNumber: string; accountHolder: string }
  | { kind: 'paypal'; paypalEmail: string };

export interface Payout {
  id: string;
  amount: number;
  status: PayoutStatus;
  method: PayoutMethod;
  requestedAt: number;
  decidedAt: number | null;
  reference: string | null;
  reason: string | null;
}

export function formatPayoutMethod(method: PayoutMethod): string {
  if (method.kind === 'bank') {
    return `Bank: ${method.bankName} · ${method.accountNumber} · ${method.accountHolder}`;
  }
  return `PayPal: ${method.paypalEmail}`;
}

function finiteNumber(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

export const useEarningsStore = defineStore('earnings', () => {
  const pending = ref(0);
  const available = ref(0);
  const requested = ref(0);
  const paid = ref(0);
  const total = ref(0);
  const minimumPayout = ref(10);
  const holdDays = ref(14);
  const nextAvailableAt = ref<number | null>(null);
  const method = ref<PayoutMethod | null>(null);
  const openPayout = ref<Payout | null>(null);
  const payouts = ref<Payout[]>([]);
  const nextBefore = ref<number | null>(null);
  const loaded = ref(false);
  const loading = ref(false);
  const error = ref<string | null>(null);
  const historyLoading = ref(false);
  const historyError = ref<string | null>(null);

  const methodKind = ref<'bank' | 'paypal'>('bank');
  const bankName = ref('');
  const accountNumber = ref('');
  const accountHolder = ref('');
  const paypalEmail = ref('');
  const fieldErrors = ref<Record<string, string>>({});
  const methodError = ref<string | null>(null);
  const methodSaving = ref(false);

  const requestBusy = ref(false);
  const requestError = ref<string | null>(null);

  const requestDisabledReason = computed<string | null>(() => {
    if (openPayout.value) return 'A payout request is already open.';
    if (!method.value) return 'Add a payout method first.';
    if (available.value < minimumPayout.value) {
      return `Below ${formatCredits(minimumPayout.value)} minimum by ${formatCredits(minimumPayout.value - available.value)}.`;
    }
    return null;
  });
  const canRequestPayout = computed(() => requestDisabledReason.value === null);

  function syncMethodForm(saved: PayoutMethod | null) {
    if (!saved) return;
    if (saved.kind === 'bank') {
      methodKind.value = 'bank';
      bankName.value = saved.bankName;
      accountNumber.value = saved.accountNumber;
      accountHolder.value = saved.accountHolder;
    } else if (saved.kind === 'paypal') {
      methodKind.value = 'paypal';
      paypalEmail.value = saved.paypalEmail;
    }
  }

  async function load() {
    if (loading.value) return;
    loading.value = true;
    error.value = null;
    try {
      const res = await fetch('/api/earnings?limit=20', { credentials: 'same-origin' });
      const data: any = await res.json().catch(() => ({}));
      if (!res.ok) {
        error.value = errorFrom(data, 'Could not load earnings.');
        return;
      }
      pending.value = finiteNumber(data?.pending);
      available.value = finiteNumber(data?.available);
      requested.value = finiteNumber(data?.requested);
      paid.value = finiteNumber(data?.paid);
      total.value = finiteNumber(data?.total);
      minimumPayout.value = finiteNumber(data?.minimumPayout, 10);
      holdDays.value = finiteNumber(data?.holdDays, 14);
      nextAvailableAt.value = typeof data?.nextAvailableAt === 'number' ? data.nextAvailableAt : null;
      method.value = data?.method ?? null;
      openPayout.value = data?.openPayout ?? null;
      payouts.value = Array.isArray(data?.payouts) ? data.payouts : [];
      nextBefore.value = typeof data?.nextBefore === 'number' ? data.nextBefore : null;
      syncMethodForm(method.value);
      loaded.value = true;
    } catch {
      error.value = 'Network error. Try again.';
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
      const params = new URLSearchParams();
      params.set('before', String(before));
      params.set('limit', '20');
      const res = await fetch(`/api/earnings?${params}`, { credentials: 'same-origin' });
      const data: any = await res.json().catch(() => ({}));
      if (!res.ok) {
        historyError.value = errorFrom(data, 'Could not load payout history.');
        return;
      }
      const page: Payout[] = Array.isArray(data?.payouts) ? data.payouts : [];
      payouts.value = [...payouts.value, ...page];
      nextBefore.value = typeof data?.nextBefore === 'number' ? data.nextBefore : null;
    } catch {
      historyError.value = 'Network error. Try again.';
    } finally {
      historyLoading.value = false;
    }
  }

  async function saveMethod(): Promise<boolean> {
    if (methodSaving.value) return false;
    methodSaving.value = true;
    methodError.value = null;
    fieldErrors.value = {};
    const body: PayoutMethod =
      methodKind.value === 'bank'
        ? {
            kind: 'bank',
            bankName: bankName.value.trim(),
            accountNumber: accountNumber.value.trim(),
            accountHolder: accountHolder.value.trim(),
          }
        : { kind: 'paypal', paypalEmail: paypalEmail.value.trim() };
    try {
      const res = await fetch('/api/earnings/method', {
        method: 'PUT',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const data: any = await res.json().catch(() => ({}));
      if (!res.ok) {
        const message = errorFrom(data, 'Could not save the payout method.');
        const fields =
          body.kind === 'bank' ? ['bankName', 'accountNumber', 'accountHolder'] : ['paypalEmail'];
        const field = fields.find((name) => message.toLowerCase().includes(name.toLowerCase()));
        if (field) fieldErrors.value = { [field]: message };
        else methodError.value = message;
        return false;
      }
      const saved = data as PayoutMethod;
      method.value = saved;
      syncMethodForm(saved);
      return true;
    } catch {
      methodError.value = 'Network error. Try again.';
      return false;
    } finally {
      methodSaving.value = false;
    }
  }

  async function requestPayout(): Promise<boolean> {
    if (requestDisabledReason.value !== null || requestBusy.value) return false;
    requestBusy.value = true;
    requestError.value = null;
    try {
      const res = await fetch('/api/earnings/payouts', {
        method: 'POST',
        credentials: 'same-origin',
      });
      const data: any = await res.json().catch(() => ({}));
      if (!res.ok) {
        requestError.value = errorFrom(data, 'Could not request a payout.');
        return false;
      }
      const payout = data as Payout;
      openPayout.value = payout;
      payouts.value = [payout, ...payouts.value.filter((item) => item.id !== payout.id)];
      available.value = Math.max(0, available.value - payout.amount);
      requested.value += payout.amount;
      return true;
    } catch {
      requestError.value = 'Network error. Try again.';
      return false;
    } finally {
      requestBusy.value = false;
    }
  }

  return {
    pending,
    available,
    requested,
    paid,
    total,
    minimumPayout,
    holdDays,
    nextAvailableAt,
    method,
    openPayout,
    payouts,
    nextBefore,
    loaded,
    loading,
    error,
    historyLoading,
    historyError,
    methodKind,
    bankName,
    accountNumber,
    accountHolder,
    paypalEmail,
    fieldErrors,
    methodError,
    methodSaving,
    requestBusy,
    requestError,
    requestDisabledReason,
    canRequestPayout,
    load,
    loadOlder,
    saveMethod,
    requestPayout,
  };
});
