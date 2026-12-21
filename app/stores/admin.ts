import { defineStore } from 'pinia';
import { ref } from 'vue';
import { errorFrom } from './market';
import type { Payout, PayoutStatus } from './earnings';

export interface AdminPayout extends Payout {
  accountId: string;
  email: string;
}

export const useAdminStore = defineStore('admin', () => {
  const status = ref<PayoutStatus>('requested');
  const payouts = ref<AdminPayout[]>([]);
  const loading = ref(false);
  const error = ref<string | null>(null);
  const forbidden = ref(false);
  const actionBusy = ref<string | null>(null);
  const actionError = ref<string | null>(null);

  let loadSeq = 0;

  async function load() {
    const seq = ++loadSeq;
    loading.value = true;
    error.value = null;
    actionError.value = null;
    forbidden.value = false;
    try {
      const res = await fetch(`/api/admin/payouts?status=${status.value}`, {
        credentials: 'same-origin',
      });
      const data: any = await res.json().catch(() => ({}));
      if (seq !== loadSeq) return;
      if (res.status === 403) {
        forbidden.value = true;
        payouts.value = [];
        return;
      }
      if (!res.ok) {
        error.value = errorFrom(data, 'Could not load payouts.');
        return;
      }
      payouts.value = Array.isArray(data) ? data : [];
    } catch {
      if (seq === loadSeq) error.value = 'Network error. Try again.';
    } finally {
      if (seq === loadSeq) loading.value = false;
    }
  }

  function selectStatus(next: PayoutStatus) {
    if (next !== status.value) {
      status.value = next;
      payouts.value = [];
    }
    return load();
  }

  async function decide(
    id: string,
    action: 'paid' | 'reject',
    body: Record<string, string>,
    fallback: string,
  ): Promise<boolean> {
    if (actionBusy.value !== null) return false;
    actionBusy.value = id;
    actionError.value = null;
    try {
      const res = await fetch(`/api/admin/payouts/${encodeURIComponent(id)}/${action}`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const data: any = await res.json().catch(() => ({}));
      if (res.status === 403) {
        forbidden.value = true;
        payouts.value = [];
        return false;
      }
      if (!res.ok) {
        actionError.value = errorFrom(data, fallback);
        return false;
      }
      payouts.value = payouts.value.filter((payout) => payout.id !== id);
      return true;
    } catch {
      actionError.value = 'Network error. Try again.';
      return false;
    } finally {
      actionBusy.value = null;
    }
  }

  function markPaid(id: string, reference: string): Promise<boolean> {
    const trimmed = reference.trim();
    if (!trimmed) {
      actionError.value = 'A reference is required.';
      return Promise.resolve(false);
    }
    return decide(id, 'paid', { reference: trimmed }, 'Could not mark the payout paid.');
  }

  function reject(id: string, reason: string): Promise<boolean> {
    const trimmed = reason.trim();
    if (!trimmed) {
      actionError.value = 'A reason is required.';
      return Promise.resolve(false);
    }
    return decide(id, 'reject', { reason: trimmed }, 'Could not reject the payout.');
  }

  return {
    status,
    payouts,
    loading,
    error,
    forbidden,
    actionBusy,
    actionError,
    load,
    selectStatus,
    markPaid,
    reject,
  };
});
