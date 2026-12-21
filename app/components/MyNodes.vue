<script setup lang="ts">
import { storeToRefs } from 'pinia';
import { onMounted, ref, watch } from 'vue';
import { formatCredits, formatDuration, formatPrice, useMarketStore } from '~/stores/market';
import type { MyNode } from '~/stores/market';
import { useSimulatorStore } from '~/stores/simulator';

const simulator = useSimulatorStore();
const market = useMarketStore();
const { authRequired, account, admin } = storeToRefs(simulator);
const {
  myNodes,
  myLoading,
  myError,
  history,
  nextBefore,
  historyLoading,
  historyError,
} = storeToRefs(market);

const checking = ref(true);
const drafts = ref<Record<string, string>>({});
const openHistory = ref<Record<string, boolean>>({});

onMounted(async () => {
  if (!simulator.account) await simulator.checkAuth();
  checking.value = false;
});

watch(
  account,
  (value) => {
    if (value) void market.loadMyNodes();
  },
  { immediate: true },
);

function formatTime(ms: number) {
  return new Date(ms).toLocaleString();
}

function draftFor(node: MyNode) {
  return drafts.value[node.id] ?? node.name;
}

function onNameInput(nodeId: string, event: Event) {
  drafts.value = { ...drafts.value, [nodeId]: (event.target as HTMLInputElement).value };
}

async function saveName(node: MyNode) {
  const ok = await market.renameNode(node.id, draftFor(node));
  if (ok) {
    const next = { ...drafts.value };
    delete next[node.id];
    drafts.value = next;
  }
}

async function onToggle(node: MyNode, event: Event) {
  const input = event.target as HTMLInputElement;
  const ok = await market.toggleListed(node.id);
  if (!ok) input.checked = node.listed;
}

function historyOpen(id: string) {
  return Boolean(openHistory.value[id]);
}

function hasOlder(id: string) {
  return typeof nextBefore.value[id] === 'number';
}

function showHistory(nodeId: string) {
  const opening = !openHistory.value[nodeId];
  openHistory.value = { ...openHistory.value, [nodeId]: opening };
  if (opening && !history.value[nodeId]) void market.loadHistory(nodeId);
}
</script>

<template>
  <main v-if="checking" class="auth">
    <p class="empty">Checking sign-in…</p>
  </main>
  <RelaySignIn v-else-if="authRequired || !account" hint="Sign in to manage your nodes." />
  <main v-else class="mine">
    <header class="page-head">
      <h1>My nodes</h1>
      <nav class="page-links" aria-label="Account">
        <a href="/">Marketplace</a>
        <a href="/?credits=1">Balance</a>
        <a href="/?usage=1">Usage</a>
        <a href="/?earnings=1">Earnings</a>
        <a href="/?account=1">Account</a>
        <a v-if="admin" href="/?admin=1">Admin</a>
      </nav>
    </header>
    <p v-if="myError" class="error-text" role="alert">{{ myError }}</p>
    <p v-if="myLoading && myNodes.length === 0" class="empty">Loading your nodes…</p>
    <p v-else-if="myNodes.length === 0 && !myError" class="empty">You have no nodes yet.</p>
    <ul v-if="myNodes.length > 0" class="node-list">
      <li v-for="node in myNodes" :key="node.id" class="node-card my-node">
        <div class="my-node-head">
          <span class="node-name">{{ node.name }}</span>
          <span class="node-meta">
            {{ node.deviceModel }} · iOS {{ node.iosVersion }} ·
            <span class="status" :class="'status-' + node.status">{{ node.status }}</span> ·
            {{ node.pricePerHour === null ? 'No price yet' : formatPrice(node.pricePerHour) }}
          </span>
        </div>
        <div class="my-node-controls">
          <label class="listed-toggle">
            <input
              type="checkbox"
              :checked="node.listed"
              :aria-label="`Listed: ${node.name}`"
              @change="onToggle(node, $event)"
            />
            Listed
          </label>
          <form class="node-form" @submit.prevent="saveName(node)">
            <label>
              Name
              <input
                type="text"
                maxlength="60"
                :value="draftFor(node)"
                :aria-label="`Name for ${node.name}`"
                @input="onNameInput(node.id, $event)"
              />
            </label>
            <button type="submit" class="btn" :aria-label="`Save name for ${node.name}`">Save</button>
          </form>
          <button
            type="button"
            class="btn"
            :aria-expanded="historyOpen(node.id)"
            :aria-label="`${historyOpen(node.id) ? 'Hide' : 'Show'} session history for ${node.name}`"
            @click="showHistory(node.id)"
          >
            {{ historyOpen(node.id) ? 'Hide history' : 'History' }}
          </button>
        </div>
        <section v-if="historyOpen(node.id)" class="history">
          <p v-if="historyError[node.id]" class="error-text" role="alert">{{ historyError[node.id] }}</p>
          <p v-if="historyLoading[node.id] && !history[node.id]?.length" class="empty">Loading history…</p>
          <p v-else-if="history[node.id]?.length === 0" class="empty">No sessions yet.</p>
          <ul v-if="history[node.id]?.length" class="session-list">
            <li v-for="session in history[node.id]" :key="session.id" class="session">
              <span><strong>Start</strong> {{ formatTime(session.startedAt) }}</span>
              <span>
                <strong>End</strong>
                {{ session.endedAt === null ? 'ongoing' : formatTime(session.endedAt) }}
              </span>
              <span>
                <strong>Duration</strong>
                {{ session.durationMs === null ? '—' : formatDuration(session.durationMs) }}
              </span>
              <span v-if="session.billableMs != null">
                <strong>Billable</strong> {{ formatDuration(session.billableMs) }}
              </span>
              <span v-if="session.hostShareCredits != null">
                <strong>Host share</strong> {{ formatCredits(session.hostShareCredits) }}
              </span>
              <span><strong>End reason</strong> {{ session.endReason ?? '—' }}</span>
            </li>
          </ul>
          <button
            v-if="hasOlder(node.id)"
            type="button"
            class="btn"
            :disabled="historyLoading[node.id]"
            @click="market.loadOlderHistory(node.id)"
          >
            {{ historyLoading[node.id] ? 'Loading…' : 'Load older' }}
          </button>
        </section>
      </li>
    </ul>
  </main>
</template>
