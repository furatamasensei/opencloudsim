<script setup lang="ts">
import { storeToRefs } from 'pinia';
import { onBeforeUnmount, onMounted } from 'vue';
import { useCreditsStore } from '~/stores/credits';
import { formatCredits, formatPrice, useMarketStore } from '~/stores/market';

const store = useMarketStore();
const creditsStore = useCreditsStore();
const { nodes, filters, filterModel, filterIos, nodesLoading, nodesError } = storeToRefs(store);
const { balance, needsTopUp } = storeToRefs(creditsStore);

function reload() {
  void store.loadNodes();
}

function nodeHref(id: string) {
  return `/?node=${encodeURIComponent(id)}`;
}

onMounted(() => {
  void store.startPolling();
  void creditsStore.load();
});

onBeforeUnmount(() => {
  store.stopPolling();
});
</script>

<template>
  <main class="market">
    <header class="page-head">
      <div class="page-title">
        <h1>Nodes</h1>
        <a v-if="balance !== null" class="balance-chip" href="/?credits=1" aria-label="Credit balance">
          {{ formatCredits(balance) }}
        </a>
      </div>
      <nav class="page-links" aria-label="Account">
        <a href="/?credits=1">Balance</a>
        <a href="/?mine=1">My nodes</a>
        <a href="/?usage=1">Usage</a>
        <a href="/?builds=1">Builds</a>
        <a href="/?account=1">Account</a>
      </nav>
    </header>
    <div class="filters">
      <label>
        Device model
        <select v-model="filterModel" @change="reload">
          <option value="">All models</option>
          <option v-for="model in filters.models" :key="model" :value="model">{{ model }}</option>
        </select>
      </label>
      <label>
        iOS version
        <select v-model="filterIos" @change="reload">
          <option value="">All versions</option>
          <option v-for="version in filters.iosVersions" :key="version" :value="version">{{ version }}</option>
        </select>
      </label>
    </div>
    <p v-if="nodesError" class="error-text" role="alert">{{ nodesError }}</p>
    <p v-if="nodesLoading && nodes.length === 0" class="empty">Loading nodes…</p>
    <p v-else-if="nodes.length === 0 && !nodesError" class="empty">
      {{ filterModel || filterIos ? 'No nodes match these filters.' : 'No nodes available right now.' }}
    </p>
    <ul v-if="nodes.length > 0" class="node-list">
      <li v-for="node in nodes" :key="node.id">
        <a v-if="node.status === 'free' && !needsTopUp" class="node-card node-link" :href="nodeHref(node.id)">
          <span class="node-name">{{ node.name }}</span>
          <span class="node-meta">{{ node.deviceModel }} · iOS {{ node.iosVersion }}</span>
          <span class="node-meta">
            <span class="status status-free">free</span>
            · <span class="price">{{ formatPrice(node.pricePerHour) }}</span>
          </span>
        </a>
        <div v-else-if="node.status === 'free'" class="node-card node-disabled" aria-disabled="true">
          <span class="node-name">{{ node.name }}</span>
          <span class="node-meta">{{ node.deviceModel }} · iOS {{ node.iosVersion }}</span>
          <span class="node-meta">
            <span class="status status-free">free</span>
            · <span class="price">{{ formatPrice(node.pricePerHour) }}</span>
          </span>
          <a class="top-up-link" href="/?credits=1">Top up to rent</a>
        </div>
        <div v-else class="node-card node-busy" aria-disabled="true">
          <span class="node-name">{{ node.name }}</span>
          <span class="node-meta">{{ node.deviceModel }} · iOS {{ node.iosVersion }}</span>
          <span class="node-meta">
            <span class="status status-busy">busy</span>
            · <span class="price">{{ formatPrice(node.pricePerHour) }}</span>
          </span>
        </div>
      </li>
    </ul>
  </main>
</template>
