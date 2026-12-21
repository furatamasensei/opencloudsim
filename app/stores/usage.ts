import { defineStore } from 'pinia';
import { ref } from 'vue';
import { errorFrom } from './market';

export interface DeveloperSession {
  id: string;
  nodeId: string;
  nodeName: string;
  startedAt: number;
  endedAt: number | null;
  billableMs: number | null;
  pricePerHour: number | null;
  costCredits: number | null;
  endReason: string | null;
}

export interface DeveloperTotal {
  sessions: number;
  billableMs: number;
  costCredits: number;
}

export interface HostTotal {
  sessions: number;
  billableMs: number;
  earningsCredits: number;
}

export interface UsageSummary {
  developer: { month: DeveloperTotal; allTime: DeveloperTotal };
  host: { month: HostTotal; allTime: HostTotal };
}

export const useUsageStore = defineStore('usage', () => {
  const sessions = ref<DeveloperSession[]>([]);
  const nextBefore = ref<number | null>(null);
  const sessionsLoading = ref(false);
  const sessionsError = ref<string | null>(null);
  const usage = ref<UsageSummary | null>(null);
  const usageLoading = ref(false);
  const usageError = ref<string | null>(null);

  async function fetchSessions(before?: number) {
    if (sessionsLoading.value) return;
    sessionsLoading.value = true;
    sessionsError.value = null;
    const params = new URLSearchParams();
    if (before !== undefined) params.set('before', String(before));
    params.set('limit', '20');
    try {
      const res = await fetch(`/api/my/sessions?${params}`, { credentials: 'same-origin' });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        sessionsError.value = errorFrom(data, 'Could not load sessions.');
        return;
      }
      const page: DeveloperSession[] = Array.isArray(data?.sessions) ? data.sessions : [];
      sessions.value = before === undefined ? page : [...sessions.value, ...page];
      nextBefore.value = typeof data?.nextBefore === 'number' ? data.nextBefore : null;
    } catch {
      sessionsError.value = 'Network error. Try again.';
    } finally {
      sessionsLoading.value = false;
    }
  }

  function loadSessions() {
    return fetchSessions();
  }

  function loadOlderSessions() {
    const before = nextBefore.value;
    if (typeof before !== 'number') return Promise.resolve();
    return fetchSessions(before);
  }

  async function loadUsage() {
    if (usageLoading.value) return;
    usageLoading.value = true;
    usageError.value = null;
    try {
      const res = await fetch('/api/my/usage', { credentials: 'same-origin' });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        usageError.value = errorFrom(data, 'Could not load usage.');
        return;
      }
      usage.value = data as UsageSummary;
    } catch {
      usageError.value = 'Network error. Try again.';
    } finally {
      usageLoading.value = false;
    }
  }

  return {
    sessions,
    nextBefore,
    sessionsLoading,
    sessionsError,
    usage,
    usageLoading,
    usageError,
    loadSessions,
    loadOlderSessions,
    loadUsage,
  };
});
