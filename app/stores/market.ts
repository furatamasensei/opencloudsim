import { defineStore } from 'pinia';
import { ref } from 'vue';

export interface MarketNode {
  id: string;
  name: string;
  deviceModel: string;
  iosVersion: string;
  status: 'free' | 'busy';
  pricePerHour: number;
}

export interface MarketFilters {
  models: string[];
  iosVersions: string[];
}

export interface MyNode {
  id: string;
  name: string;
  deviceModel: string;
  iosVersion: string;
  status: 'offline' | 'free' | 'busy';
  listed: boolean;
  pricePerHour: number | null;
  lastSeenAt: string | number | null;
}

export interface NodeSession {
  id: string;
  startedAt: number;
  endedAt: number | null;
  durationMs: number | null;
  endReason: string | null;
  billableMs: number | null;
  costCredits: number | null;
  hostShareCredits: number | null;
}

// 1 credit = 1 USD: every amount is shown as dollars.
export function formatPrice(pricePerHour: number): string {
  return `${formatCredits(pricePerHour)}/hr`;
}

export function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const totalSeconds = Math.round(ms / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  return hours > 0 ? `${hours}h ${minutes}m ${seconds}s` : `${minutes}m ${seconds}s`;
}

export function formatCredits(credits: number): string {
  const sign = credits < 0 ? '-' : '';
  const abs = Math.abs(credits);
  // Cents for normal amounts; sub-cent session charges keep up to 6 decimals so they never show as $0.00.
  const text = abs === 0 || abs >= 0.01 ? abs.toFixed(2) : abs.toFixed(6).replace(/0+$/, '');
  return `${sign}$${text}`;
}

export function formatClock(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${pad(hours)}:${pad(minutes)}:${pad(seconds)}`;
}

export function errorFrom(data: any, fallback: string): string {
  return typeof data?.error === 'string' ? data.error : fallback;
}

export const useMarketStore = defineStore('market', () => {
  const nodes = ref<MarketNode[]>([]);
  const filters = ref<MarketFilters>({ models: [], iosVersions: [] });
  const filterModel = ref('');
  const filterIos = ref('');
  const nodesLoading = ref(false);
  const nodesError = ref<string | null>(null);

  const myNodes = ref<MyNode[]>([]);
  const myLoading = ref(false);
  const myError = ref<string | null>(null);

  const history = ref<Record<string, NodeSession[]>>({});
  const nextBefore = ref<Record<string, number | null>>({});
  const historyLoading = ref<Record<string, boolean>>({});
  const historyError = ref<Record<string, string | null>>({});

  let listSeq = 0;
  let pollTimer: ReturnType<typeof setInterval> | null = null;

  async function loadNodes() {
    const seq = ++listSeq;
    nodesLoading.value = true;
    nodesError.value = null;
    const params = new URLSearchParams();
    if (filterModel.value) params.set('model', filterModel.value);
    if (filterIos.value) params.set('ios', filterIos.value);
    const query = params.toString();
    try {
      const res = await fetch(`/api/market/nodes${query ? `?${query}` : ''}`, { credentials: 'same-origin' });
      const data = await res.json().catch(() => ({}));
      if (seq !== listSeq) return;
      if (!res.ok) {
        nodesError.value = errorFrom(data, 'Could not load the marketplace.');
        return;
      }
      nodes.value = Array.isArray(data?.nodes) ? data.nodes : [];
      filters.value = {
        models: Array.isArray(data?.filters?.models) ? data.filters.models : [],
        iosVersions: Array.isArray(data?.filters?.iosVersions) ? data.filters.iosVersions : [],
      };
    } catch {
      if (seq === listSeq) nodesError.value = 'Network error. Try again.';
    } finally {
      if (seq === listSeq) nodesLoading.value = false;
    }
  }

  function startPolling() {
    if (pollTimer !== null) return Promise.resolve();
    const initial = loadNodes();
    pollTimer = setInterval(() => {
      void loadNodes();
    }, 5000);
    return initial;
  }

  function stopPolling() {
    if (pollTimer === null) return;
    clearInterval(pollTimer);
    pollTimer = null;
  }

  async function loadMyNodes() {
    myLoading.value = true;
    myError.value = null;
    try {
      const res = await fetch('/api/my/nodes', { credentials: 'same-origin' });
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        myError.value = errorFrom(data, 'Could not load your nodes.');
        return;
      }
      myNodes.value = Array.isArray(data) ? data : [];
    } catch {
      myError.value = 'Network error. Try again.';
    } finally {
      myLoading.value = false;
    }
  }

  async function patchNode(id: string, body: { name?: string; listed?: boolean }): Promise<MyNode | null> {
    myError.value = null;
    try {
      const res = await fetch(`/api/my/nodes/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        myError.value = errorFrom(data, 'Could not update the node.');
        return null;
      }
      const updated = data as MyNode;
      myNodes.value = myNodes.value.map((node) => (node.id === id ? updated : node));
      return updated;
    } catch {
      myError.value = 'Network error. Try again.';
      return null;
    }
  }

  async function renameNode(id: string, name: string): Promise<boolean> {
    const trimmed = name.trim();
    if (trimmed.length > 60) {
      myError.value = 'Name must be 60 characters or fewer.';
      return false;
    }
    const updated = await patchNode(id, { name: trimmed });
    return updated !== null;
  }

  async function toggleListed(id: string): Promise<boolean> {
    const node = myNodes.value.find((item) => item.id === id);
    if (!node) return false;
    const updated = await patchNode(id, { listed: !node.listed });
    return updated !== null;
  }

  async function fetchHistory(nodeId: string, before?: number) {
    if (historyLoading.value[nodeId]) return;
    historyLoading.value = { ...historyLoading.value, [nodeId]: true };
    historyError.value = { ...historyError.value, [nodeId]: null };
    const params = new URLSearchParams();
    if (before !== undefined) params.set('before', String(before));
    params.set('limit', '20');
    try {
      const res = await fetch(`/api/my/nodes/${encodeURIComponent(nodeId)}/sessions?${params}`, {
        credentials: 'same-origin',
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        historyError.value = { ...historyError.value, [nodeId]: errorFrom(data, 'Could not load session history.') };
        return;
      }
      const sessions: NodeSession[] = Array.isArray(data?.sessions) ? data.sessions : [];
      history.value = {
        ...history.value,
        [nodeId]: before === undefined ? sessions : [...(history.value[nodeId] ?? []), ...sessions],
      };
      nextBefore.value = {
        ...nextBefore.value,
        [nodeId]: typeof data?.nextBefore === 'number' ? data.nextBefore : null,
      };
    } catch {
      historyError.value = { ...historyError.value, [nodeId]: 'Network error. Try again.' };
    } finally {
      historyLoading.value = { ...historyLoading.value, [nodeId]: false };
    }
  }

  function loadHistory(nodeId: string) {
    return fetchHistory(nodeId);
  }

  function loadOlderHistory(nodeId: string) {
    const before = nextBefore.value[nodeId];
    if (before === undefined || before === null) return Promise.resolve();
    return fetchHistory(nodeId, before);
  }

  return {
    nodes,
    filters,
    filterModel,
    filterIos,
    nodesLoading,
    nodesError,
    loadNodes,
    startPolling,
    stopPolling,
    myNodes,
    myLoading,
    myError,
    loadMyNodes,
    renameNode,
    toggleListed,
    history,
    nextBefore,
    historyLoading,
    historyError,
    loadHistory,
    loadOlderHistory,
  };
});
