<script setup lang="ts">
import { storeToRefs } from 'pinia';
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { startUrl } from '~/stores/account';
import type { GithubRepo } from '~/stores/builds';
import {
  BUILD_STAGES,
  formatBuildError,
  isTerminalBuildStatus,
  normalizeBuildStatus,
  useBuildsStore,
} from '~/stores/builds';
import { formatClock } from '~/stores/market';
import { useSimulatorStore } from '~/stores/simulator';

const simulator = useSimulatorStore();
const builds = useBuildsStore();
const {
  github,
  githubLoading,
  githubError,
  repoQuery,
  repos,
  reposLoading,
  reposError,
  reposNextPage,
  selectedRepo,
  branches,
  selectedBranch,
  branchesLoading,
  branchesError,
  sourceKind,
  gitUrl,
  gitBranch,
  gitToken,
  zipName,
  uploading,
  uploadError,
  uploadProgress,
  sourceReady,
  schemes,
  selectedScheme,
  schemesLoading,
  schemesLoaded,
  schemesError,
  current,
  currentStage,
  starting,
  startError,
  cancelling,
  cancelError,
  unavailable,
  elapsedMs,
  buildActive,
  resumeError,
} = storeToRefs(builds);

const panelOpen = ref(true);
const logEl = ref<HTMLElement | null>(null);
const autoScroll = ref(true);
let searchTimer: ReturnType<typeof setTimeout> | null = null;

const tabs: Array<{ id: 'github' | 'git' | 'zip'; label: string }> = [
  { id: 'github', label: 'GitHub' },
  { id: 'git', label: 'Git URL' },
  { id: 'zip', label: 'Upload zip' },
];

const currentStatus = computed(() =>
  current.value ? normalizeBuildStatus(current.value.status) : '',
);

function returnPath() {
  return typeof window === 'undefined' ? '/' : `${window.location.pathname}${window.location.search}`;
}

function githubConnectUrl() {
  return startUrl('github', 'link', returnPath());
}

function selectTab(tab: 'github' | 'git' | 'zip') {
  sourceKind.value = tab;
}

function onRepoInput() {
  if (searchTimer) clearTimeout(searchTimer);
  searchTimer = setTimeout(() => {
    searchTimer = null;
    void builds.loadRepos(true);
  }, 300);
}

function submitRepoSearch() {
  if (searchTimer) {
    clearTimeout(searchTimer);
    searchTimer = null;
  }
  void builds.loadRepos(true);
}

function pickRepo(repo: GithubRepo) {
  void builds.selectRepo(repo);
}

function onZipChange(event: Event) {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = '';
  if (file) void builds.uploadZip(file);
}

function stepState(index: number): 'done' | 'active' | 'failed' | 'pending' {
  const build = current.value;
  if (!build) return 'pending';
  if (currentStatus.value === 'succeeded') return 'done';
  if (index < currentStage.value) return 'done';
  if (index === currentStage.value) {
    if (currentStatus.value === 'failed' || currentStatus.value === 'cancelled') return 'failed';
    return 'active';
  }
  return 'pending';
}

async function scrollLogToEnd() {
  await nextTick();
  const el = logEl.value;
  if (el) el.scrollTop = el.scrollHeight;
}

function onLogScroll() {
  const el = logEl.value;
  if (!el) return;
  autoScroll.value = el.scrollHeight - el.scrollTop - el.clientHeight <= 24;
}

watch(
  github,
  (value) => {
    if (value.connected && repos.value.length === 0 && !reposLoading.value) {
      void builds.loadRepos(true);
    }
  },
);

watch(
  () => simulator.meter?.sessionId,
  (sessionId) => {
    if (sessionId) void builds.resume(sessionId);
  },
  { immediate: true },
);

watch(
  () => current.value?.id,
  () => {
    autoScroll.value = true;
    void scrollLogToEnd();
  },
);

watch(
  () => current.value?.log,
  () => {
    if (autoScroll.value) void scrollLogToEnd();
  },
);

onMounted(() => {
  void builds.loadGithubStatus();
});

onBeforeUnmount(() => {
  if (searchTimer) clearTimeout(searchTimer);
});
</script>

<template>
  <aside class="build-panel" aria-label="Builds">
    <header class="build-panel-head">
      <h2>Build app</h2>
      <div class="build-panel-links">
        <a href="/?builds=1">History</a>
        <button
          type="button"
          class="btn build-toggle"
          :aria-expanded="panelOpen"
          aria-controls="build-panel-body"
          @click="panelOpen = !panelOpen"
        >
          {{ panelOpen ? 'Hide' : 'Build' }}
        </button>
      </div>
    </header>

    <div
      id="build-panel-body"
      class="build-panel-body"
      :class="{ 'build-panel-body-closed': !panelOpen }"
    >
      <div class="tabs build-tabs" role="tablist" aria-label="Build source">
        <button
          v-for="tab in tabs"
          :key="tab.id"
          type="button"
          class="btn"
          :class="{ 'tab-active': sourceKind === tab.id }"
          role="tab"
          :aria-selected="sourceKind === tab.id"
          :aria-controls="'build-source-' + tab.id"
          @click="selectTab(tab.id)"
        >
          {{ tab.label }}
        </button>
      </div>

      <div
        v-show="sourceKind === 'github'"
        id="build-source-github"
        class="build-source"
        role="tabpanel"
        aria-label="GitHub"
      >
        <template v-if="github.connected">
          <p class="node-meta">
            Connected as <strong>{{ github.login || 'GitHub' }}</strong>
          </p>
          <form class="build-search" @submit.prevent="submitRepoSearch">
            <label>
              Search repositories
              <input
                v-model="repoQuery"
                type="search"
                placeholder="owner/name"
                @input="onRepoInput"
              />
            </label>
            <button type="submit" class="btn" :disabled="reposLoading">
              {{ reposLoading ? 'Searching…' : 'Search' }}
            </button>
          </form>
          <p v-if="reposError" class="error-text" role="alert">{{ reposError }}</p>
          <p v-if="reposLoading && repos.length === 0" class="empty">Loading repositories…</p>
          <p v-else-if="repos.length === 0 && !reposError && !reposLoading" class="empty">
            No repositories granted yet. Add repositories on GitHub, then search again.
          </p>
          <ul v-if="repos.length > 0" class="build-repo-list" aria-label="Repositories">
            <li v-for="repo in repos" :key="repo.fullName">
              <label class="build-repo">
                <input
                  type="radio"
                  name="build-repo"
                  :value="repo.fullName"
                  :checked="selectedRepo === repo.fullName"
                  @change="pickRepo(repo)"
                />
                <span class="build-repo-name">{{ repo.fullName }}</span>
                <span v-if="repo.private" class="node-meta">private</span>
              </label>
            </li>
          </ul>
          <button
            v-if="reposNextPage !== null"
            type="button"
            class="btn"
            :disabled="reposLoading"
            @click="builds.loadMoreRepos()"
          >
            {{ reposLoading ? 'Loading…' : 'Load more repositories' }}
          </button>
          <label v-if="selectedRepo">
            Branch
            <select v-model="selectedBranch" :disabled="branchesLoading">
              <option v-if="branchesLoading" value="">Loading branches…</option>
              <option v-for="branch in branches" :key="branch" :value="branch">
                {{ branch }}
              </option>
            </select>
          </label>
          <p v-if="branchesError" class="error-text" role="alert">{{ branchesError }}</p>
          <a
            class="btn build-link-btn"
            :href="github.installUrl"
            target="_blank"
            rel="noopener noreferrer"
          >
            Add repositories
          </a>
        </template>
        <template v-else>
          <p v-if="githubLoading" class="empty">Checking GitHub connection…</p>
          <p v-else class="empty">
            Connect GitHub to pick a repository, or add repositories to the OpenCloudSim GitHub
            App.
          </p>
          <div class="build-connect-actions">
            <a class="btn build-link-btn" :href="githubConnectUrl()">Connect GitHub</a>
            <a
              class="btn build-link-btn"
              :href="github.installUrl"
              target="_blank"
              rel="noopener noreferrer"
            >
              Add repositories
            </a>
          </div>
        </template>
        <p v-if="githubError" class="error-text" role="alert">{{ githubError }}</p>
      </div>

      <div
        v-show="sourceKind === 'git'"
        id="build-source-git"
        class="build-source"
        role="tabpanel"
        aria-label="Git URL"
      >
        <label>
          Git URL
          <input
            v-model="gitUrl"
            type="url"
            inputmode="url"
            placeholder="https://github.com/owner/repo.git"
            autocomplete="off"
          />
        </label>
        <label>
          Branch (optional)
          <input v-model="gitBranch" type="text" placeholder="main" autocomplete="off" />
        </label>
        <label>
          Access token (optional)
          <input
            v-model="gitToken"
            type="password"
            placeholder="Used for this build only, never saved"
            autocomplete="off"
          />
        </label>
      </div>

      <div
        v-show="sourceKind === 'zip'"
        id="build-source-zip"
        class="build-source"
        role="tabpanel"
        aria-label="Upload zip"
      >
        <label>
          Project zip
          <input
            type="file"
            accept=".zip,application/zip"
            :disabled="uploading"
            @change="onZipChange"
          />
        </label>
        <p class="node-meta">Up to 100 MB. The archive is unpacked on the host build account.</p>
        <p v-if="zipName" class="node-meta">{{ zipName }}</p>
        <div
          v-if="uploading || uploadProgress > 0"
          class="build-progress"
          role="progressbar"
          :aria-valuenow="Math.round(uploadProgress * 100)"
          aria-valuemin="0"
          aria-valuemax="100"
          :aria-label="uploading ? 'Uploading zip' : 'Zip uploaded'"
        >
          <span class="build-progress-fill" :style="{ width: Math.round(uploadProgress * 100) + '%' }" />
        </div>
        <p v-if="uploadProgress > 0 && !uploadError" class="node-meta">
          {{ Math.round(uploadProgress * 100) }}%
        </p>
        <p v-if="uploadError" class="error-text" role="alert">{{ uploadError }}</p>
      </div>

      <p v-if="resumeError" class="error-text" role="alert">{{ resumeError }}</p>
      <p v-if="unavailable" class="error-text" role="alert">{{ unavailable }}</p>

      <div class="build-scheme-row">
        <button
          type="button"
          class="btn"
          :disabled="!sourceReady || schemesLoading"
          @click="builds.requestSchemes()"
        >
          {{ schemesLoading ? 'Listing schemes…' : 'List schemes' }}
        </button>
        <label>
          Scheme
          <select v-model="selectedScheme" :disabled="schemes.length === 0 || starting || buildActive">
            <option value="">{{ schemes.length === 0 ? 'No schemes yet' : 'Choose a scheme' }}</option>
            <option v-for="scheme in schemes" :key="scheme" :value="scheme">{{ scheme }}</option>
          </select>
        </label>
        <button
          type="button"
          class="btn build-start-btn"
          :disabled="!selectedScheme || starting || buildActive || uploading"
          @click="builds.startBuild()"
        >
          {{ starting ? 'Starting…' : buildActive ? 'Building…' : 'Start build' }}
        </button>
      </div>
      <p v-if="schemesError" class="error-text" role="alert">{{ schemesError }}</p>
      <p v-else-if="schemesLoaded && schemes.length === 0" class="empty">
        No buildable schemes found in this project.
      </p>
      <p v-if="startError" class="error-text" role="alert">{{ startError }}</p>

      <section v-if="current" class="build-current" aria-label="Current build">
        <ol class="build-steps" aria-label="Build stages">
          <li
            v-for="(stage, index) in BUILD_STAGES"
            :key="stage"
            class="build-step"
            :class="'build-step-' + stepState(index)"
            :aria-current="stepState(index) === 'active' ? 'step' : undefined"
          >
            <span class="build-step-num">{{ index + 1 }}</span>
            <span>{{ stage }}</span>
          </li>
        </ol>
        <div class="build-current-meta">
          <span class="status" :class="'build-status-' + currentStatus">
            {{ currentStatus || 'queued' }}
          </span>
          <span class="build-meta">Elapsed {{ formatClock(elapsedMs) }}</span>
          <span v-if="current.compiled !== null" class="build-meta">
            Compiled {{ current.compiled }}
          </span>
          <button
            v-if="!isTerminalBuildStatus(current.status)"
            type="button"
            class="btn build-cancel-btn"
            :disabled="cancelling"
            @click="builds.cancelBuild()"
          >
            {{ cancelling ? 'Cancelling…' : 'Cancel' }}
          </button>
        </div>
        <p v-if="cancelError" class="error-text" role="alert">{{ cancelError }}</p>
        <p v-if="current.message" class="build-message">{{ current.message }}</p>
        <ul v-if="current.errors.length > 0" class="build-errors" aria-label="Build errors">
          <li v-for="(error, index) in current.errors" :key="index">
            {{ formatBuildError(error) }}
          </li>
        </ul>
        <div
          ref="logEl"
          class="build-log"
          role="log"
          aria-label="Build log"
          tabindex="0"
          @scroll="onLogScroll"
        >
          <pre v-if="current.log.length > 0" class="build-log-text">{{ current.log.join('\n') }}</pre>
          <p v-else class="empty">No log output yet.</p>
        </div>
      </section>
      <p v-else-if="!unavailable" class="empty build-hint">
        Choose a source and list schemes to start a build.
      </p>
    </div>
  </aside>
</template>
