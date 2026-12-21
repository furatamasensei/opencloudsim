<script setup lang="ts">
import { storeToRefs } from 'pinia';
import { onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { formatCreditDelta, useCreditsStore } from '~/stores/credits';
import { formatCredits } from '~/stores/market';
import { useSimulatorStore } from '~/stores/simulator';

const simulator = useSimulatorStore();
const creditsStore = useCreditsStore();
const { authRequired, account, admin } = storeToRefs(simulator);
const {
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
} = storeToRefs(creditsStore);

const checking = ref(true);
const paid = ref(false);

async function loadCredits() {
  await creditsStore.load();
  if (paid.value && creditsStore.balance !== null) {
    creditsStore.startPaymentPolling();
    // Drop ?paid=1 so a reload does not wait for the same payment again.
    const url = new URL(window.location.href);
    url.searchParams.delete('paid');
    window.history.replaceState(null, '', url);
    paid.value = false;
  }
}

onMounted(async () => {
  paid.value = new URLSearchParams(window.location.search).get('paid') === '1';
  if (!simulator.account) await simulator.checkAuth();
  checking.value = false;
  if (simulator.account) void loadCredits();
});

watch(account, (value) => {
  if (value && !checking.value) void loadCredits();
});

onBeforeUnmount(() => {
  creditsStore.stopPaymentPolling();
});

function formatTime(ms: number) {
  return new Date(ms).toLocaleString();
}
</script>

<template>
  <main v-if="checking" class="auth">
    <p class="empty">Checking sign-in…</p>
  </main>
  <RelaySignIn v-else-if="authRequired || !account" hint="Sign in to see your credits." />
  <main v-else class="credits">
    <header class="page-head">
      <h1>Balance</h1>
      <nav class="page-links" aria-label="Account">
        <a href="/">Marketplace</a>
        <a href="/?mine=1">My nodes</a>
        <a href="/?usage=1">Usage</a>
        <a href="/?earnings=1">Earnings</a>
        <a v-if="admin" href="/?admin=1">Admin</a>
      </nav>
    </header>

    <section class="usage-section" aria-labelledby="balance-heading">
      <h2 id="balance-heading">Balance</h2>
      <p v-if="error" class="error-text" role="alert">{{ error }}</p>
      <p v-if="loading && balance === null" class="empty">Loading balance…</p>
      <p v-else-if="balance !== null" class="credit-balance">{{ formatCredits(balance) }}</p>
      <p v-if="processing" class="payment-status" role="status">Payment processing…</p>
      <p v-else-if="paymentStalled" class="payment-status" role="status">
        Payment not confirmed yet. It is added here as soon as Dodo confirms it; refresh in a minute.
      </p>
    </section>

    <section class="usage-section" aria-labelledby="packs-heading">
      <h2 id="packs-heading">Top up</h2>
      <p v-if="checkoutError" class="error-text" role="alert">{{ checkoutError }}</p>
      <p v-if="packs.length === 0 && !loading" class="empty">No top-up packs available.</p>
      <div v-if="packs.length > 0" class="pack-list">
        <button
          v-for="pack in packs"
          :key="pack.id"
          type="button"
          class="btn pack-btn"
          :disabled="checkoutBusy !== null"
          :aria-label="`Buy ${pack.credits} credits`"
          @click="creditsStore.checkout(pack.id)"
        >
          {{ checkoutBusy === pack.id ? 'Starting…' : `Add $${pack.credits}` }}
        </button>
      </div>
    </section>

    <section class="usage-section" aria-labelledby="history-heading">
      <h2 id="history-heading">History</h2>
      <p v-if="historyError" class="error-text" role="alert">{{ historyError }}</p>
      <p v-if="loading && entries.length === 0" class="empty">Loading history…</p>
      <p v-else-if="entries.length === 0 && !error" class="empty">No transactions yet.</p>
      <ul v-if="entries.length > 0" class="session-list">
        <li v-for="entry in entries" :key="entry.id" class="node-card usage-session">
          <span><strong>Kind</strong> {{ entry.kind }}</span>
          <span><strong>Amount</strong> {{ formatCreditDelta(entry.amount) }}</span>
          <span><strong>Date</strong> {{ formatTime(entry.createdAt) }}</span>
          <span v-if="entry.sessionId">
            <strong>Session</strong>
            <a class="session-link" href="/?usage=1">Session {{ entry.sessionId }}</a>
          </span>
        </li>
      </ul>
      <button
        v-if="nextBefore !== null"
        type="button"
        class="btn"
        :disabled="historyLoading"
        @click="creditsStore.loadOlder()"
      >
        {{ historyLoading ? 'Loading…' : 'Load older' }}
      </button>
    </section>
  </main>
</template>
