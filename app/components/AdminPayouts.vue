<script setup lang="ts">
import { storeToRefs } from 'pinia';
import { onMounted, ref, watch } from 'vue';
import type { AdminPayout } from '~/stores/admin';
import { useAdminStore } from '~/stores/admin';
import type { PayoutStatus } from '~/stores/earnings';
import { formatPayoutMethod } from '~/stores/earnings';
import { formatCredits } from '~/stores/market';
import { useSimulatorStore } from '~/stores/simulator';

const tabs: Array<{ value: PayoutStatus; label: string }> = [
  { value: 'requested', label: 'Requested' },
  { value: 'paid', label: 'Paid' },
  { value: 'rejected', label: 'Rejected' },
];

const simulator = useSimulatorStore();
const adminStore = useAdminStore();
const { authRequired, account, admin } = storeToRefs(simulator);
const { status, payouts, loading, error, forbidden, actionBusy, actionError } = storeToRefs(adminStore);

const checking = ref(true);
const references = ref<Record<string, string>>({});
const reasons = ref<Record<string, string>>({});

onMounted(async () => {
  if (!simulator.account) await simulator.checkAuth();
  checking.value = false;
  if (simulator.account) void adminStore.load();
});

watch(account, (value) => {
  if (value && !checking.value) void adminStore.load();
});

function formatTime(ms: number) {
  return new Date(ms).toLocaleString();
}

function referenceFor(id: string) {
  return references.value[id] ?? '';
}

function onReferenceInput(id: string, event: Event) {
  references.value = { ...references.value, [id]: (event.target as HTMLInputElement).value };
}

function reasonFor(id: string) {
  return reasons.value[id] ?? '';
}

function onReasonInput(id: string, event: Event) {
  reasons.value = { ...reasons.value, [id]: (event.target as HTMLInputElement).value };
}

function markPaid(payout: AdminPayout) {
  void adminStore.markPaid(payout.id, references.value[payout.id] ?? '');
}

function rejectPayout(payout: AdminPayout) {
  void adminStore.reject(payout.id, reasons.value[payout.id] ?? '');
}
</script>

<template>
  <main v-if="checking" class="auth">
    <p class="empty">Checking sign-in…</p>
  </main>
  <RelaySignIn v-else-if="authRequired || !account" hint="Sign in to manage payouts." />
  <main v-else class="admin">
    <header class="page-head">
      <h1>Payouts</h1>
      <nav class="page-links" aria-label="Account">
        <a href="/">Marketplace</a>
        <a href="/?earnings=1">Earnings</a>
        <a href="/?mine=1">My nodes</a>
        <a href="/?usage=1">Usage</a>
        <a href="/?credits=1">Balance</a>
        <a v-if="admin" href="/?admin=1" aria-current="page">Admin</a>
      </nav>
    </header>

    <p v-if="forbidden" class="empty" role="status">Admins only</p>
    <template v-else>
      <div class="tabs" role="tablist" aria-label="Payout status">
        <button
          v-for="tab in tabs"
          :key="tab.value"
          type="button"
          role="tab"
          class="btn tab"
          :class="{ 'tab-active': status === tab.value }"
          :aria-selected="status === tab.value"
          @click="adminStore.selectStatus(tab.value)"
        >
          {{ tab.label }}
        </button>
      </div>
      <p v-if="error" class="error-text" role="alert">{{ error }}</p>
      <p v-if="actionError" class="error-text" role="alert">{{ actionError }}</p>
      <p v-if="loading && payouts.length === 0" class="empty">Loading payouts…</p>
      <p v-else-if="payouts.length === 0 && !error" class="empty">No payouts in this tab.</p>
      <ul v-if="payouts.length > 0" class="session-list">
        <li v-for="payout in payouts" :key="payout.id" class="node-card usage-session">
          <span class="node-name">{{ payout.email }}</span>
          <span><strong>Amount</strong> {{ formatCredits(payout.amount) }}</span>
          <span><strong>Method</strong> {{ formatPayoutMethod(payout.method) }}</span>
          <span><strong>Requested</strong> {{ formatTime(payout.requestedAt) }}</span>
          <span><strong>Status</strong> {{ payout.status }}</span>
          <span v-if="payout.decidedAt !== null">
            <strong>Decided</strong> {{ formatTime(payout.decidedAt) }}
          </span>
          <span v-if="payout.reference"><strong>Reference</strong> {{ payout.reference }}</span>
          <span v-if="payout.reason"><strong>Reason</strong> {{ payout.reason }}</span>
          <div v-if="payout.status === 'requested'" class="my-node-controls">
            <form class="node-form" @submit.prevent="markPaid(payout)">
              <label>
                Reference
                <input
                  :value="referenceFor(payout.id)"
                  type="text"
                  required
                  :aria-label="`Transfer reference for ${payout.email}`"
                  @input="onReferenceInput(payout.id, $event)"
                />
              </label>
              <button type="submit" class="btn" :disabled="actionBusy !== null">Mark paid</button>
            </form>
            <form class="node-form" @submit.prevent="rejectPayout(payout)">
              <label>
                Reason
                <input
                  :value="reasonFor(payout.id)"
                  type="text"
                  required
                  :aria-label="`Rejection reason for ${payout.email}`"
                  @input="onReasonInput(payout.id, $event)"
                />
              </label>
              <button type="submit" class="btn" :disabled="actionBusy !== null">Reject</button>
            </form>
          </div>
        </li>
      </ul>
    </template>
  </main>
</template>
