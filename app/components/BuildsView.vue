<script setup lang="ts">
import { storeToRefs } from 'pinia';
import { onMounted, ref, watch } from 'vue';
import {
  buildDurationMs,
  formatBuildError,
  formatBuildSource,
  normalizeBuildStatus,
  useBuildsStore,
} from '~/stores/builds';
import { formatDuration } from '~/stores/market';
import { useSimulatorStore } from '~/stores/simulator';

const simulator = useSimulatorStore();
const buildsStore = useBuildsStore();
const { authRequired, account, admin } = storeToRefs(simulator);
const {
  history,
  nextBefore,
  historyLoading,
  historyError,
  selectedBuildId,
  historyDetail,
  selectedHistoryBuild,
  historyDetailLoading,
  historyDetailError,
  historyLog,
} = storeToRefs(buildsStore);

const checking = ref(true);

onMounted(async () => {
  if (!simulator.account) await simulator.checkAuth();
  checking.value = false;
});

watch(
  account,
  (value) => {
    if (value) void buildsStore.loadHistory();
  },
  { immediate: true },
);

function formatTime(value: unknown) {
  let ms = NaN;
  if (typeof value === 'number') ms = value;
  else if (typeof value === 'string' && value.trim() !== '') {
    const numeric = Number(value);
    ms = Number.isFinite(numeric) ? numeric : Date.parse(value);
  }
  return Number.isFinite(ms) ? new Date(ms).toLocaleString() : '—';
}

function durationText(build: { startedAt?: unknown; endedAt?: unknown }) {
  const ms = buildDurationMs(build);
  return ms === null ? '—' : formatDuration(ms);
}

function openBuild(id: string) {
  void buildsStore.openHistoryBuild(id);
}
</script>

<template>
  <main v-if="checking" class="auth">
    <p class="empty">Checking sign-in…</p>
  </main>
  <RelaySignIn v-else-if="authRequired || !account" hint="Sign in to see your builds." />
  <main v-else class="builds">
    <header class="page-head">
      <h1>Builds</h1>
      <nav class="page-links" aria-label="Account">
        <a href="/">Marketplace</a>
        <a href="/?credits=1">Balance</a>
        <a href="/?mine=1">My nodes</a>
        <a href="/?usage=1">Usage</a>
        <a href="/?account=1">Account</a>
        <a v-if="admin" href="/?admin=1">Admin</a>
      </nav>
    </header>

    <section class="builds-section" aria-labelledby="builds-history-heading">
      <h2 id="builds-history-heading">Build history</h2>
      <p class="empty">Builds from the last 7 days.</p>
      <p v-if="historyError" class="error-text" role="alert">{{ historyError }}</p>
      <p v-if="historyLoading && history.length === 0 && !historyError" class="empty">
        Loading builds…
      </p>
      <p v-else-if="history.length === 0 && !historyError && !historyLoading" class="empty">
        No builds yet.
      </p>
      <ul v-if="history.length > 0" class="node-list build-history-list">
        <li v-for="build in history" :key="build.id">
          <button
            type="button"
            class="node-card build-history-item"
            :class="{ 'build-history-active': selectedBuildId === build.id }"
            :aria-pressed="selectedBuildId === build.id"
            @click="openBuild(build.id)"
          >
            <span class="build-history-head">
              <span class="node-name">{{ build.scheme || 'App' }}</span>
              <span class="status" :class="'build-status-' + normalizeBuildStatus(build.status)">
                {{ normalizeBuildStatus(build.status) || 'unknown' }}
              </span>
            </span>
            <span class="node-meta">{{ formatBuildSource(build) }}</span>
            <span class="node-meta">
              {{ formatTime(build.startedAt) }} · {{ durationText(build) }}
            </span>
          </button>
        </li>
      </ul>
      <button
        v-if="nextBefore !== null"
        type="button"
        class="btn"
        :disabled="historyLoading"
        @click="buildsStore.loadOlderHistory()"
      >
        {{ historyLoading ? 'Loading…' : 'Load older' }}
      </button>
    </section>

    <section v-if="selectedBuildId" class="builds-section" aria-labelledby="build-detail-heading">
      <h2 id="build-detail-heading">Build log</h2>
      <p v-if="historyDetailError" class="error-text" role="alert">{{ historyDetailError }}</p>
      <p v-if="historyDetailLoading && !historyDetail" class="empty">Loading build…</p>
      <template v-if="selectedHistoryBuild">
        <p class="node-meta">
          {{ selectedHistoryBuild.scheme || 'App' }} ·
          {{ formatBuildSource(selectedHistoryBuild) }} ·
          {{ normalizeBuildStatus(selectedHistoryBuild.status) }} ·
          {{ durationText(selectedHistoryBuild) }}
        </p>
        <ul
          v-if="historyDetail?.errors?.length"
          class="build-errors"
          aria-label="Build errors"
        >
          <li v-for="(error, index) in historyDetail.errors" :key="index">
            {{ formatBuildError(error) }}
          </li>
        </ul>
      </template>
      <pre v-if="historyLog.length > 0" class="build-log history-log">{{ historyLog.join('\n') }}</pre>
      <p v-else-if="!historyDetailLoading && !historyDetailError" class="empty">No log output.</p>
    </section>
  </main>
</template>
