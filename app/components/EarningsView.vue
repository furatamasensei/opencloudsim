<script setup lang="ts">
import { storeToRefs } from 'pinia';
import { onMounted, ref, watch } from 'vue';
import { formatPayoutMethod, useEarningsStore } from '~/stores/earnings';
import { formatCredits } from '~/stores/market';
import { useSimulatorStore } from '~/stores/simulator';

const simulator = useSimulatorStore();
const earningsStore = useEarningsStore();
const { authRequired, account, admin } = storeToRefs(simulator);
const {
  pending,
  available,
  requested,
  paid,
  total,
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
} = storeToRefs(earningsStore);

const checking = ref(true);

onMounted(async () => {
  if (!simulator.account) await simulator.checkAuth();
  checking.value = false;
  if (simulator.account) void earningsStore.load();
});

watch(account, (value) => {
  if (value && !checking.value) void earningsStore.load();
});

function formatTime(ms: number) {
  return new Date(ms).toLocaleString();
}

function formatDate(ms: number) {
  return new Date(ms).toLocaleDateString();
}
</script>

<template>
  <main v-if="checking" class="auth">
    <p class="empty">Checking sign-in…</p>
  </main>
  <RelaySignIn v-else-if="authRequired || !account" hint="Sign in to see your earnings." />
  <main v-else class="earnings">
    <header class="page-head">
      <h1>Earnings</h1>
      <nav class="page-links" aria-label="Account">
        <a href="/">Marketplace</a>
        <a href="/?mine=1">My nodes</a>
        <a href="/?usage=1">Usage</a>
        <a href="/?credits=1">Balance</a>
        <a v-if="admin" href="/?admin=1">Admin</a>
      </nav>
    </header>

    <p v-if="error" class="error-text" role="alert">{{ error }}</p>
    <p v-if="loading && !loaded" class="empty">Loading earnings…</p>
    <template v-else-if="loaded">
      <section class="usage-section" aria-labelledby="earnings-summary-heading">
        <h2 id="earnings-summary-heading">Summary</h2>
        <div class="usage-grid">
          <article class="node-card usage-card">
            <dl class="usage-totals">
              <div class="usage-total-row">
                <dt>Pending</dt>
                <dd>{{ formatCredits(pending) }}</dd>
              </div>
              <div class="usage-total-row">
                <dt>Available</dt>
                <dd>{{ formatCredits(available) }}</dd>
              </div>
              <div class="usage-total-row">
                <dt>Requested</dt>
                <dd>{{ formatCredits(requested) }}</dd>
              </div>
              <div class="usage-total-row">
                <dt>Paid</dt>
                <dd>{{ formatCredits(paid) }}</dd>
              </div>
              <div class="usage-total-row">
                <dt>Total</dt>
                <dd>{{ formatCredits(total) }}</dd>
              </div>
            </dl>
          </article>
        </div>
        <p v-if="nextAvailableAt !== null" class="empty">
          Next available on {{ formatDate(nextAvailableAt) }}
        </p>
      </section>

      <section class="usage-section" aria-labelledby="method-heading">
        <h2 id="method-heading">Payout method</h2>
        <form class="method-form" @submit.prevent="earningsStore.saveMethod()">
          <fieldset class="method-choice">
            <legend>Method</legend>
            <label>
              <input v-model="methodKind" type="radio" name="method-kind" value="bank" />
              Bank account
            </label>
            <label>
              <input v-model="methodKind" type="radio" name="method-kind" value="paypal" />
              PayPal
            </label>
          </fieldset>
          <template v-if="methodKind === 'bank'">
            <label>
              Bank name
              <input v-model.trim="bankName" type="text" required />
            </label>
            <p v-if="fieldErrors.bankName" class="error-text" role="alert">{{ fieldErrors.bankName }}</p>
            <label>
              Account number
              <input v-model.trim="accountNumber" type="text" required />
            </label>
            <p v-if="fieldErrors.accountNumber" class="error-text" role="alert">
              {{ fieldErrors.accountNumber }}
            </p>
            <label>
              Account holder
              <input v-model.trim="accountHolder" type="text" required />
            </label>
            <p v-if="fieldErrors.accountHolder" class="error-text" role="alert">
              {{ fieldErrors.accountHolder }}
            </p>
          </template>
          <template v-else>
            <label>
              PayPal email
              <input v-model.trim="paypalEmail" type="email" required />
            </label>
            <p v-if="fieldErrors.paypalEmail" class="error-text" role="alert">
              {{ fieldErrors.paypalEmail }}
            </p>
          </template>
          <p v-if="methodError" class="error-text" role="alert">{{ methodError }}</p>
          <button type="submit" class="btn" :disabled="methodSaving">
            {{ methodSaving ? 'Saving…' : 'Save method' }}
          </button>
          <p v-if="method" class="empty">Saved: {{ formatPayoutMethod(method) }}</p>
        </form>
      </section>

      <section class="usage-section" aria-labelledby="request-payout-heading">
        <h2 id="request-payout-heading">Request payout</h2>
        <article v-if="openPayout" class="node-card usage-session" aria-label="Open payout">
          <span class="node-name">Open payout</span>
          <span><strong>Amount</strong> {{ formatCredits(openPayout.amount) }}</span>
          <span><strong>Status</strong> {{ openPayout.status }}</span>
          <span><strong>Requested</strong> {{ formatTime(openPayout.requestedAt) }}</span>
          <span><strong>Method</strong> {{ formatPayoutMethod(openPayout.method) }}</span>
        </article>
        <p v-if="requestError" class="error-text" role="alert">{{ requestError }}</p>
        <button
          type="button"
          class="btn pack-btn"
          :disabled="!canRequestPayout || requestBusy"
          @click="earningsStore.requestPayout()"
        >
          {{ requestBusy ? 'Requesting…' : `Request payout of ${formatCredits(available)}` }}
        </button>
        <p v-if="requestDisabledReason" class="empty">{{ requestDisabledReason }}</p>
      </section>

      <section class="usage-section" aria-labelledby="payouts-heading">
        <h2 id="payouts-heading">Payout history</h2>
        <p v-if="historyError" class="error-text" role="alert">{{ historyError }}</p>
        <p v-if="loading && payouts.length === 0" class="empty">Loading payouts…</p>
        <p v-else-if="payouts.length === 0 && !error" class="empty">No payouts yet.</p>
        <ul v-if="payouts.length > 0" class="session-list">
          <li v-for="payout in payouts" :key="payout.id" class="node-card usage-session">
            <span><strong>Status</strong> {{ payout.status }}</span>
            <span><strong>Amount</strong> {{ formatCredits(payout.amount) }}</span>
            <span><strong>Requested</strong> {{ formatTime(payout.requestedAt) }}</span>
            <span v-if="payout.decidedAt !== null">
              <strong>Decided</strong> {{ formatTime(payout.decidedAt) }}
            </span>
            <span v-if="payout.reference"><strong>Reference</strong> {{ payout.reference }}</span>
            <span v-if="payout.reason"><strong>Reason</strong> {{ payout.reason }}</span>
            <span><strong>Method</strong> {{ formatPayoutMethod(payout.method) }}</span>
          </li>
        </ul>
        <button
          v-if="nextBefore !== null"
          type="button"
          class="btn"
          :disabled="historyLoading"
          @click="earningsStore.loadOlder()"
        >
          {{ historyLoading ? 'Loading…' : 'Load older' }}
        </button>
      </section>
    </template>
  </main>
</template>
