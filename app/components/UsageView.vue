<script setup lang="ts">
import { storeToRefs } from 'pinia';
import { onMounted, ref, watch } from 'vue';
import { formatCredits, formatDuration } from '~/stores/market';
import { useSimulatorStore } from '~/stores/simulator';
import { useUsageStore } from '~/stores/usage';

const simulator = useSimulatorStore();
const usageStore = useUsageStore();
const { authRequired, account, admin } = storeToRefs(simulator);
const {
  sessions,
  nextBefore,
  sessionsLoading,
  sessionsError,
  usage,
  usageLoading,
  usageError,
} = storeToRefs(usageStore);

const checking = ref(true);

onMounted(async () => {
  if (!simulator.account) await simulator.checkAuth();
  checking.value = false;
});

watch(
  account,
  (value) => {
    if (value) {
      void usageStore.loadUsage();
      void usageStore.loadSessions();
    }
  },
  { immediate: true },
);

function formatTime(ms: number) {
  return new Date(ms).toLocaleString();
}
</script>

<template>
  <main v-if="checking" class="auth">
    <p class="empty">Checking sign-in…</p>
  </main>
  <RelaySignIn v-else-if="authRequired || !account" hint="Sign in to see your usage." />
  <main v-else class="usage">
    <header class="page-head">
      <h1>Usage</h1>
      <nav class="page-links" aria-label="Account">
        <a href="/">Marketplace</a>
        <a href="/?credits=1">Balance</a>
        <a href="/?mine=1">My nodes</a>
        <a href="/?earnings=1">Earnings</a>
        <a v-if="admin" href="/?admin=1">Admin</a>
      </nav>
    </header>

    <section class="usage-section" aria-labelledby="usage-totals-heading">
      <h2 id="usage-totals-heading">Totals</h2>
      <p v-if="usageError" class="error-text" role="alert">{{ usageError }}</p>
      <p v-if="usageLoading && !usage" class="empty">Loading totals…</p>
      <div v-else-if="usage" class="usage-grid">
        <article class="node-card usage-card" aria-labelledby="developer-totals-heading">
          <h3 id="developer-totals-heading">Developer cost</h3>
          <dl class="usage-totals">
            <div class="usage-total-row">
              <dt>This month</dt>
              <dd>
                {{ usage.developer.month.sessions }} sessions ·
                {{ formatDuration(usage.developer.month.billableMs) }} ·
                {{ formatCredits(usage.developer.month.costCredits) }}
              </dd>
            </div>
            <div class="usage-total-row">
              <dt>All time</dt>
              <dd>
                {{ usage.developer.allTime.sessions }} sessions ·
                {{ formatDuration(usage.developer.allTime.billableMs) }} ·
                {{ formatCredits(usage.developer.allTime.costCredits) }}
              </dd>
            </div>
          </dl>
        </article>
        <article class="node-card usage-card" aria-labelledby="host-totals-heading">
          <h3 id="host-totals-heading">Host earnings</h3>
          <dl class="usage-totals">
            <div class="usage-total-row">
              <dt>This month</dt>
              <dd>
                {{ usage.host.month.sessions }} sessions ·
                {{ formatDuration(usage.host.month.billableMs) }} ·
                {{ formatCredits(usage.host.month.earningsCredits) }}
              </dd>
            </div>
            <div class="usage-total-row">
              <dt>All time</dt>
              <dd>
                {{ usage.host.allTime.sessions }} sessions ·
                {{ formatDuration(usage.host.allTime.billableMs) }} ·
                {{ formatCredits(usage.host.allTime.earningsCredits) }}
              </dd>
            </div>
          </dl>
        </article>
      </div>
    </section>

    <section class="usage-section" aria-labelledby="usage-sessions-heading">
      <h2 id="usage-sessions-heading">Developer sessions</h2>
      <p v-if="sessionsError" class="error-text" role="alert">{{ sessionsError }}</p>
      <p v-if="sessionsLoading && sessions.length === 0" class="empty">Loading sessions…</p>
      <p v-else-if="sessions.length === 0 && !sessionsError" class="empty">No sessions yet.</p>
      <ul v-if="sessions.length > 0" class="session-list">
        <li v-for="session in sessions" :key="session.id" class="node-card usage-session">
          <span class="node-name">{{ session.nodeName }}</span>
          <span><strong>Start</strong> {{ formatTime(session.startedAt) }}</span>
          <span>
            <strong>End</strong>
            {{ session.endedAt === null ? 'ongoing' : formatTime(session.endedAt) }}
          </span>
          <span>
            <strong>Billable</strong>
            {{ session.billableMs == null ? '—' : formatDuration(session.billableMs) }}
          </span>
          <span>
            <strong>Cost</strong>
            {{ session.costCredits == null ? '—' : formatCredits(session.costCredits) }}
          </span>
        </li>
      </ul>
      <button
        v-if="nextBefore !== null"
        type="button"
        class="btn"
        :disabled="sessionsLoading"
        @click="usageStore.loadOlderSessions()"
      >
        {{ sessionsLoading ? 'Loading…' : 'Load older' }}
      </button>
    </section>
  </main>
</template>
