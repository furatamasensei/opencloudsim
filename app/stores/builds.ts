import { defineStore } from 'pinia';
import { computed, ref, watch } from 'vue';
import { errorFrom } from './market';
import { useSimulatorStore } from './simulator';

export type BuildSourceKind = 'github' | 'git' | 'zip';

export interface GithubStatus {
  connected: boolean;
  login: string | null;
  installUrl: string;
}

export interface GithubRepo {
  fullName: string;
  private: boolean;
  defaultBranch: string | null;
  installationId?: string | number;
}

export interface BuildError {
  file: string;
  line: number;
  column: number;
  message: string;
}

export interface Build {
  id: string;
  sessionId: string | null;
  sourceKind: string | null;
  source: string | Record<string, unknown> | null;
  branch: string | null;
  scheme: string | null;
  status: string;
  compiled: number | string | null;
  log: string[];
  errors: BuildError[];
  bundleId: string | null;
  message: string | null;
  startedAt: number;
  endedAt: number | null;
}

export interface BuildHistoryItem {
  id: string;
  sessionId?: string | null;
  sourceKind?: string | null;
  source?: string | Record<string, unknown> | null;
  branch?: string | null;
  scheme?: string | null;
  status: string;
  compiled?: number | string | null;
  errorCount?: number;
  startedAt?: number | string | null;
  endedAt?: number | string | null;
}

export interface BuildHistoryDetail {
  build: BuildHistoryItem;
  errors: BuildError[];
}

export interface UploadFile {
  name: string;
  size: number;
  arrayBuffer(): Promise<ArrayBuffer>;
}

export type BuildSource =
  | { kind: 'github'; repo: string; branch?: string }
  | { kind: 'git'; url: string; branch?: string; token?: string }
  | { kind: 'zip'; uploadId: string };

export const GITHUB_INSTALL_URL = 'https://github.com/apps/opencloudsim/installations/new';
export const MAX_UPLOAD_BYTES = 100 * 1024 * 1024;
export const UPLOAD_CHUNK_BYTES = 256 * 1024;
export const BUILD_LOG_LIMIT = 5000;
export const BUILD_STAGES = ['Fetch', 'Schemes', 'Build', 'Install', 'Launch'] as const;

const STATUS_ALIASES: Record<string, string> = {
  pending: 'queued',
  cloning: 'fetching',
  fetch: 'fetching',
  schemes: 'listing',
  list: 'listing',
  compiling: 'building',
  compile: 'building',
  build: 'building',
  install: 'installing',
  launch: 'launching',
  done: 'succeeded',
  success: 'succeeded',
  canceled: 'cancelled',
  stopped: 'cancelled',
  stop: 'cancelled',
};

export function normalizeBuildStatus(status: unknown): string {
  const value = String(status ?? '').trim().toLowerCase();
  return STATUS_ALIASES[value] ?? value;
}

export function isTerminalBuildStatus(status: unknown): boolean {
  const value = normalizeBuildStatus(status);
  return value === 'succeeded' || value === 'failed' || value === 'cancelled';
}

export function buildStageIndex(status: unknown): number {
  const value = normalizeBuildStatus(status);
  if (value === 'fetching') return 0;
  if (value === 'listing') return 1;
  if (value === 'building') return 2;
  if (value === 'installing') return 3;
  if (value === 'launching') return 4;
  if (value === 'succeeded') return 5;
  return -1;
}

function toMs(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const asNumber = Number(value);
    if (Number.isFinite(asNumber)) return asNumber;
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

export function buildDurationMs(build: { startedAt?: unknown; endedAt?: unknown }): number | null {
  const start = toMs(build.startedAt);
  const end = toMs(build.endedAt);
  if (start === null || end === null) return null;
  return Math.max(0, end - start);
}

export function formatBuildError(error: BuildError): string {
  const parts: string[] = [];
  if (error.file) parts.push(error.file);
  if (error.line) parts.push(String(error.line));
  if (error.column) parts.push(String(error.column));
  const location = parts.join(':');
  return location ? `${location} ${error.message}` : error.message;
}

export function formatBuildSource(build: {
  sourceKind?: string | null;
  source?: string | Record<string, unknown> | null;
  branch?: string | null;
}): string {
  const src = build.source;
  if (src && typeof src === 'object') {
    const kind = String((src as Record<string, unknown>).kind ?? build.sourceKind ?? '');
    const branch = String((src as Record<string, unknown>).branch ?? build.branch ?? '');
    let base = '';
    if (kind === 'github') {
      base = String((src as Record<string, unknown>).repo ?? (src as Record<string, unknown>).fullName ?? 'GitHub');
    } else if (kind === 'git') {
      base = String((src as Record<string, unknown>).url ?? 'Git');
    } else if (kind === 'zip') {
      base = String((src as Record<string, unknown>).name ?? (src as Record<string, unknown>).uploadId ?? 'Zip');
    } else {
      try {
        base = JSON.stringify(src);
      } catch {
        base = kind;
      }
    }
    return branch && !base.includes(branch) ? `${base} (${branch})` : base;
  }
  const text = src == null ? '' : String(src);
  const branch = build.branch == null ? '' : String(build.branch);
  if (!text) return build.sourceKind ? String(build.sourceKind) : '';
  return branch && !text.includes(branch) ? `${text} (${branch})` : text;
}

function normalizeError(raw: any): BuildError {
  const line = Number(raw?.line);
  const column = Number(raw?.column);
  return {
    file: typeof raw?.file === 'string' ? raw.file : '',
    line: Number.isFinite(line) ? line : 0,
    column: Number.isFinite(column) ? column : 0,
    message: typeof raw?.message === 'string' ? raw.message : String(raw?.message ?? ''),
  };
}

function errorKey(error: BuildError): string {
  return `${error.file}\u0000${error.line}\u0000${error.column}\u0000${error.message}`;
}

function splitLog(text: string): string[] {
  if (!text) return [];
  const lines = text.split(/\r?\n/);
  if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

function linesFrom(input: unknown): string[] {
  if (typeof input === 'string') return splitLog(input);
  if (!Array.isArray(input)) return [];
  const out: string[] = [];
  for (const entry of input) {
    if (entry == null) continue;
    const lines = String(entry).split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      if (i === lines.length - 1 && lines[i] === '' && lines.length > 1) continue;
      out.push(lines[i]!);
    }
  }
  return out;
}

function tailLog(lines: string[]): string[] {
  return lines.length > BUILD_LOG_LIMIT ? lines.slice(lines.length - BUILD_LOG_LIMIT) : lines;
}

let uploadCounter = 0;

export const useBuildsStore = defineStore('builds', () => {
  const simulator = useSimulatorStore();

  // GitHub
  const github = ref<GithubStatus>({
    connected: false,
    login: null,
    installUrl: GITHUB_INSTALL_URL,
  });
  const githubLoading = ref(false);
  const githubError = ref<string | null>(null);
  const repoQuery = ref('');
  const repos = ref<GithubRepo[]>([]);
  const reposLoading = ref(false);
  const reposError = ref<string | null>(null);
  const reposNextPage = ref<number | null>(null);
  const selectedRepo = ref<string | null>(null);
  const branches = ref<string[]>([]);
  const selectedBranch = ref('');
  const branchesLoading = ref(false);
  const branchesError = ref<string | null>(null);
  let reposSeq = 0;
  let branchesSeq = 0;

  // Source
  const sourceKind = ref<BuildSourceKind>('github');
  const gitUrl = ref('');
  const gitBranch = ref('');
  // Memory only: never written to storage and cleared once a build starts.
  const gitToken = ref('');
  const zipUploadId = ref<string | null>(null);
  const zipName = ref<string | null>(null);
  const zipSize = ref(0);
  const zipSent = ref(0);
  const uploading = ref(false);
  const uploadError = ref<string | null>(null);
  const uploadProgress = computed(() => (zipSize.value > 0 ? Math.min(1, zipSent.value / zipSize.value) : 0));

  // Schemes
  const schemes = ref<string[]>([]);
  const selectedScheme = ref('');
  const schemesLoading = ref(false);
  const schemesLoaded = ref(false);
  const schemesError = ref<string | null>(null);

  // Current build
  const current = ref<Build | null>(null);
  const currentStage = ref(-1);
  const starting = ref(false);
  const startError = ref<string | null>(null);
  const cancelling = ref(false);
  const cancelError = ref<string | null>(null);
  const unavailable = ref<string | null>(null);
  const now = ref(Date.now());
  const resumeError = ref<string | null>(null);
  let elapsedTimer: ReturnType<typeof setInterval> | null = null;
  let pendingSource: {
    sourceKind: string;
    source: string | Record<string, unknown>;
    branch: string | null;
    scheme: string;
  } | null = null;

  // Resume
  let resumedSessionId: string | null = null;
  let resumePromise: Promise<void> | null = null;

  // History
  const history = ref<BuildHistoryItem[]>([]);
  const nextBefore = ref<number | null>(null);
  const historyLoading = ref(false);
  const historyError = ref<string | null>(null);
  const selectedBuildId = ref<string | null>(null);
  const historyDetail = ref<BuildHistoryDetail | null>(null);
  const historyDetailLoading = ref(false);
  const historyDetailError = ref<string | null>(null);
  const historyLog = ref<string[]>([]);
  let detailSeq = 0;

  const selectedHistoryBuild = computed<BuildHistoryItem | null>(() => {
    if (historyDetail.value) return historyDetail.value.build;
    if (!selectedBuildId.value) return null;
    return history.value.find((build) => build.id === selectedBuildId.value) ?? null;
  });

  const elapsedMs = computed(() => {
    const build = current.value;
    if (!build) return 0;
    const end = build.endedAt ?? now.value;
    return Math.max(0, end - build.startedAt);
  });

  const buildActive = computed(
    () => current.value !== null && !isTerminalBuildStatus(current.value.status),
  );

  function currentSource(): BuildSource | null {
    if (sourceKind.value === 'github') {
      if (!selectedRepo.value) return null;
      const source: BuildSource = { kind: 'github', repo: selectedRepo.value };
      if (selectedBranch.value) source.branch = selectedBranch.value;
      return source;
    }
    if (sourceKind.value === 'git') {
      const url = gitUrl.value.trim();
      if (!url) return null;
      const source: BuildSource = { kind: 'git', url };
      const branch = gitBranch.value.trim();
      if (branch) source.branch = branch;
      const token = gitToken.value.trim();
      if (token) source.token = token;
      return source;
    }
    if (!zipUploadId.value) return null;
    return { kind: 'zip', uploadId: zipUploadId.value };
  }

  const sourceReady = computed(() => !uploading.value && currentSource() !== null);

  // Any source edit invalidates listed schemes (sync so a request right after sees a clean state).
  watch(
    [sourceKind, selectedRepo, selectedBranch, gitUrl, gitBranch, zipUploadId],
    () => {
      schemes.value = [];
      selectedScheme.value = '';
      schemesLoaded.value = false;
      schemesError.value = null;
      schemesLoading.value = false;
    },
    { flush: 'sync' },
  );

  async function loadGithubStatus() {
    if (githubLoading.value) return;
    githubLoading.value = true;
    githubError.value = null;
    try {
      const res = await fetch('/api/github/status', { credentials: 'same-origin' });
      const data: any = await res.json().catch(() => ({}));
      if (!res.ok) {
        githubError.value = errorFrom(data, 'Could not load GitHub status.');
        return;
      }
      github.value = {
        connected: data?.connected === true,
        login: typeof data?.login === 'string' ? data.login : null,
        installUrl:
          typeof data?.installUrl === 'string' && data.installUrl
            ? data.installUrl
            : GITHUB_INSTALL_URL,
      };
    } catch {
      githubError.value = 'Network error. Try again.';
    } finally {
      githubLoading.value = false;
    }
  }

  async function fetchRepos(reset: boolean) {
    if (reposLoading.value) return;
    const page = reset ? 1 : reposNextPage.value;
    if (page === null) return;
    const seq = ++reposSeq;
    reposLoading.value = true;
    reposError.value = null;
    const params = new URLSearchParams({ q: repoQuery.value.trim(), page: String(page) });
    try {
      const res = await fetch(`/api/github/repos?${params}`, { credentials: 'same-origin' });
      const data: any = await res.json().catch(() => ({}));
      if (seq !== reposSeq) return;
      if (!res.ok) {
        if (res.status === 409) github.value = { ...github.value, connected: false };
        reposError.value = errorFrom(data, 'Could not load repositories.');
        return;
      }
      const list: GithubRepo[] = Array.isArray(data?.repos)
        ? data.repos
            .filter((item: any) => item && typeof item.fullName === 'string')
            .map((item: any) => ({
              fullName: item.fullName,
              private: item.private === true,
              defaultBranch:
                typeof item.defaultBranch === 'string' && item.defaultBranch ? item.defaultBranch : null,
              ...(item.installationId !== undefined ? { installationId: item.installationId } : {}),
            }))
        : [];
      repos.value = reset ? list : [...repos.value, ...list];
      reposNextPage.value =
        typeof data?.nextPage === 'number' && Number.isFinite(data.nextPage) ? data.nextPage : null;
    } catch {
      if (seq === reposSeq) reposError.value = 'Network error. Try again.';
    } finally {
      if (seq === reposSeq) reposLoading.value = false;
    }
  }

  function loadRepos(reset = true) {
    return fetchRepos(reset);
  }

  function loadMoreRepos() {
    if (reposNextPage.value === null) return Promise.resolve();
    return fetchRepos(false);
  }

  async function loadBranches(repo: string, preferred?: string | null) {
    const seq = ++branchesSeq;
    branchesLoading.value = true;
    branchesError.value = null;
    branches.value = [];
    selectedBranch.value = preferred ?? '';
    const params = new URLSearchParams({ repo });
    try {
      const res = await fetch(`/api/github/branches?${params}`, { credentials: 'same-origin' });
      const data: any = await res.json().catch(() => ({}));
      if (seq !== branchesSeq) return;
      if (!res.ok) {
        branchesError.value = errorFrom(data, 'Could not load branches.');
        return;
      }
      const list: string[] = Array.isArray(data?.branches)
        ? data.branches.filter((branch: unknown): branch is string => typeof branch === 'string' && branch.length > 0)
        : [];
      branches.value = list;
      if (!selectedBranch.value || !list.includes(selectedBranch.value)) {
        selectedBranch.value = preferred && list.includes(preferred) ? preferred : (list[0] ?? '');
      }
    } catch {
      if (seq === branchesSeq) branchesError.value = 'Network error. Try again.';
    } finally {
      if (seq === branchesSeq) branchesLoading.value = false;
    }
  }

  async function selectRepo(repo: GithubRepo) {
    sourceKind.value = 'github';
    selectedRepo.value = repo.fullName;
    await loadBranches(repo.fullName, repo.defaultBranch);
  }

  function newUploadId(): string {
    const cryptoApi = (globalThis as any).crypto;
    if (cryptoApi && typeof cryptoApi.randomUUID === 'function') return cryptoApi.randomUUID();
    uploadCounter += 1;
    return `upload-${Date.now().toString(36)}-${uploadCounter}`;
  }

  async function sha256Hex(buffer: ArrayBuffer): Promise<string> {
    const subtle = (globalThis as any).crypto?.subtle;
    if (!subtle) throw new Error('SHA-256 is unavailable in this browser.');
    const digest = await subtle.digest('SHA-256', buffer);
    return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
  }

  async function uploadZip(file: UploadFile): Promise<boolean> {
    if (uploading.value) return false;
    uploadError.value = null;
    zipUploadId.value = null;
    zipName.value = file?.name ?? null;
    zipSize.value = file?.size ?? 0;
    zipSent.value = 0;
    if (!file) return false;
    if (file.size > MAX_UPLOAD_BYTES) {
      uploadError.value = 'Zip must be 100 MB or smaller.';
      zipName.value = null;
      zipSize.value = 0;
      return false;
    }
    const uploadId = newUploadId();
    if (!simulator.sendRelay({ type: 'upload-begin', uploadId, name: file.name, size: file.size })) {
      uploadError.value = 'Not connected to the session.';
      return false;
    }
    uploading.value = true;
    try {
      const buffer = await file.arrayBuffer();
      const bytes = new Uint8Array(buffer);
      let seq = 0;
      for (let offset = 0; offset < bytes.length; offset += UPLOAD_CHUNK_BYTES) {
        const end = Math.min(bytes.length, offset + UPLOAD_CHUNK_BYTES);
        const frame = new Uint8Array(4 + (end - offset));
        new DataView(frame.buffer).setUint32(0, seq, false);
        frame.set(bytes.subarray(offset, end), 4);
        if (!simulator.sendRelayBinary(frame)) throw new Error('Not connected to the session.');
        seq += 1;
        zipSent.value = end;
      }
      const sha256 = await sha256Hex(buffer);
      if (!simulator.sendRelay({ type: 'upload-end', uploadId, sha256 })) {
        throw new Error('Not connected to the session.');
      }
      zipUploadId.value = uploadId;
      zipName.value = file.name;
      zipSize.value = file.size;
      zipSent.value = file.size;
      sourceKind.value = 'zip';
      return true;
    } catch (err) {
      uploadError.value = err instanceof Error && err.message ? err.message : 'Upload failed.';
      zipUploadId.value = null;
      return false;
    } finally {
      uploading.value = false;
    }
  }

  function requestSchemes(): boolean {
    if (schemesLoading.value) return false;
    schemesError.value = null;
    if (uploading.value) {
      schemesError.value = 'Wait for the upload to finish.';
      return false;
    }
    const source = currentSource();
    if (!source) {
      schemesError.value =
        sourceKind.value === 'github'
          ? 'Choose a repository first.'
          : sourceKind.value === 'git'
            ? 'Enter a git URL first.'
            : 'Upload a zip first.';
      return false;
    }
    if (!simulator.sendRelay({ type: 'build-schemes', source })) {
      schemesError.value = 'Not connected to the session.';
      return false;
    }
    schemesLoading.value = true;
    schemes.value = [];
    selectedScheme.value = '';
    schemesLoaded.value = false;
    return true;
  }

  function stopElapsedTimer() {
    if (elapsedTimer !== null) {
      clearInterval(elapsedTimer);
      elapsedTimer = null;
    }
  }

  function startElapsedTimer() {
    stopElapsedTimer();
    now.value = Date.now();
    elapsedTimer = setInterval(() => {
      now.value = Date.now();
    }, 1000);
  }

  function summaryOf(source: BuildSource) {
    if (source.kind === 'github') {
      return { sourceKind: 'github', source: source.repo, branch: source.branch ?? null };
    }
    if (source.kind === 'git') {
      return { sourceKind: 'git', source: source.url, branch: source.branch ?? null };
    }
    return { sourceKind: 'zip', source: zipName.value ?? source.uploadId, branch: null };
  }

  function startBuild(): boolean {
    if (starting.value || buildActive.value) return false;
    startError.value = null;
    cancelError.value = null;
    if (uploading.value) {
      startError.value = 'Wait for the upload to finish.';
      return false;
    }
    const scheme = selectedScheme.value;
    if (!scheme) {
      startError.value = 'Choose a scheme first.';
      return false;
    }
    const source = currentSource();
    if (!source) {
      startError.value = 'Choose a source first.';
      return false;
    }
    if (!simulator.sendRelay({ type: 'build-start', source, scheme })) {
      startError.value = 'Not connected to the session.';
      return false;
    }
    starting.value = true;
    cancelling.value = false;
    pendingSource = { ...summaryOf(source), scheme };
    if (source.kind === 'git') gitToken.value = '';
    return true;
  }

  function emptyBuild(
    id: string,
    fallback: {
      sessionId?: string | null;
      sourceKind?: string | null;
      source?: string | Record<string, unknown> | null;
      branch?: string | null;
      scheme?: string | null;
      startedAt?: number;
      endedAt?: number | null;
    } = {},
  ): Build {
    return {
      id,
      sessionId: fallback.sessionId ?? null,
      sourceKind: fallback.sourceKind ?? pendingSource?.sourceKind ?? null,
      source: fallback.source ?? pendingSource?.source ?? null,
      branch: fallback.branch ?? pendingSource?.branch ?? null,
      scheme: fallback.scheme ?? pendingSource?.scheme ?? null,
      status: 'queued',
      compiled: null,
      log: [],
      errors: [],
      bundleId: null,
      message: null,
      startedAt: fallback.startedAt ?? Date.now(),
      endedAt: fallback.endedAt ?? null,
    };
  }

  function appendLog(build: Build, lines: string[]) {
    if (lines.length === 0) return;
    const next = build.log.concat(lines);
    build.log = next.length > BUILD_LOG_LIMIT ? next.slice(next.length - BUILD_LOG_LIMIT) : next;
  }

  function onBuildAccepted(msg: Record<string, any>) {
    const buildId = typeof msg.buildId === 'string' ? msg.buildId : '';
    if (!buildId) return;
    starting.value = false;
    startError.value = null;
    cancelling.value = false;
    cancelError.value = null;
    if (current.value && current.value.id === buildId) {
      pendingSource = null;
      return;
    }
    current.value = emptyBuild(buildId, { startedAt: Date.now() });
    pendingSource = null;
    currentStage.value = -1;
    startElapsedTimer();
  }

  function applyBuildEvent(msg: Record<string, any>) {
    const buildId = typeof msg.buildId === 'string' ? msg.buildId : '';
    if (!buildId) return;
    let build = current.value;
    if (!build || build.id !== buildId) {
      if (build && !isTerminalBuildStatus(build.status)) return;
      build = emptyBuild(buildId, { startedAt: Date.now() });
      current.value = build;
      currentStage.value = -1;
      pendingSource = null;
      startElapsedTimer();
    }
    const rawStatus = typeof msg.status === 'string' ? msg.status : null;
    if (rawStatus) {
      const normalized = normalizeBuildStatus(rawStatus);
      build.status = normalized;
      const stage = buildStageIndex(normalized);
      if (normalized === 'succeeded') currentStage.value = BUILD_STAGES.length;
      else if (stage >= 0) currentStage.value = stage;
    }
    if (typeof msg.compiled === 'number' && Number.isFinite(msg.compiled)) build.compiled = msg.compiled;
    else if (typeof msg.compiled === 'string' && msg.compiled.trim() !== '') build.compiled = msg.compiled;
    if (Array.isArray(msg.log)) appendLog(build, linesFrom(msg.log));
    if (Array.isArray(msg.errors)) {
      const seen = new Set(build.errors.map(errorKey));
      for (const raw of msg.errors) {
        const error = normalizeError(raw);
        const key = errorKey(error);
        if (!seen.has(key)) {
          seen.add(key);
          build.errors.push(error);
        }
      }
    }
    if (typeof msg.bundleId === 'string' && msg.bundleId) build.bundleId = msg.bundleId;
    if (typeof msg.message === 'string' && msg.message) build.message = msg.message;
    if (rawStatus && isTerminalBuildStatus(build.status)) {
      if (build.endedAt === null) build.endedAt = Date.now();
      now.value = Date.now();
      stopElapsedTimer();
      starting.value = false;
      cancelling.value = false;
      cancelError.value = null;
    }
  }

  function onBuildUnavailable(msg: Record<string, any>) {
    const reason =
      typeof msg.reason === 'string' && msg.reason.trim()
        ? msg.reason
        : 'Builds are unavailable on this host.';
    unavailable.value = reason;
    if (schemesLoading.value) {
      schemesLoading.value = false;
      schemesError.value = reason;
    }
    if (starting.value) {
      starting.value = false;
      startError.value = reason;
    }
  }

  function handleBuildMessage(msg: Record<string, any>) {
    if (!msg || typeof msg.type !== 'string') return;
    if (msg.type === 'build-schemes-result') {
      if (!schemesLoading.value) return;
      schemesLoading.value = false;
      schemesLoaded.value = true;
      const error = typeof msg.error === 'string' && msg.error ? msg.error : null;
      if (error) {
        schemesError.value = error;
        schemes.value = [];
        selectedScheme.value = '';
        return;
      }
      schemes.value = Array.isArray(msg.schemes)
        ? msg.schemes.filter((scheme: unknown): scheme is string => typeof scheme === 'string' && scheme.length > 0)
        : [];
      selectedScheme.value = schemes.value[0] ?? '';
    } else if (msg.type === 'build-accepted') {
      onBuildAccepted(msg);
    } else if (msg.type === 'build-event') {
      applyBuildEvent(msg);
    } else if (msg.type === 'build-unavailable') {
      onBuildUnavailable(msg);
    }
  }

  simulator.onBuildMessage(handleBuildMessage);

  function cancelBuild(): boolean {
    const build = current.value;
    if (!build || isTerminalBuildStatus(build.status) || cancelling.value) return false;
    cancelError.value = null;
    if (!simulator.sendRelay({ type: 'build-cancel', buildId: build.id })) {
      cancelError.value = 'Not connected to the session.';
      return false;
    }
    cancelling.value = true;
    return true;
  }

  async function fetchLog(id: string): Promise<{ ok: true; lines: string[] } | { ok: false; message: string }> {
    try {
      const res = await fetch(`/api/builds/${encodeURIComponent(id)}/log`, {
        credentials: 'same-origin',
      });
      const text = await res.text().catch(() => '');
      if (!res.ok) {
        let data: any = null;
        try {
          data = JSON.parse(text);
        } catch {}
        return { ok: false, message: errorFrom(data, 'Could not load the build log.') };
      }
      return { ok: true, lines: splitLog(text) };
    } catch {
      return { ok: false, message: 'Network error. Try again.' };
    }
  }

  function resume(sessionId: string | null | undefined): Promise<void> {
    const sid = typeof sessionId === 'string' ? sessionId.trim() : '';
    if (!sid || resumedSessionId === sid) return Promise.resolve();
    if (resumePromise) return resumePromise;
    resumePromise = (async () => {
      resumeError.value = null;
      try {
        const res = await fetch('/api/builds?limit=20', { credentials: 'same-origin' });
        const data: any = await res.json().catch(() => ({}));
        if (!res.ok) {
          resumeError.value = errorFrom(data, 'Could not load your current build.');
          return;
        }
        const list: BuildHistoryItem[] = Array.isArray(data?.builds) ? data.builds : [];
        const mine = list
          .filter((item) => item && item.sessionId === sid && typeof item.id === 'string')
          .sort((a, b) => (toMs(b.startedAt) ?? 0) - (toMs(a.startedAt) ?? 0));
        const found = mine[0];
        if (!found) {
          resumedSessionId = sid;
          return;
        }
        if (current.value && current.value.id !== found.id && !isTerminalBuildStatus(current.value.status)) {
          return;
        }
        const sameLive = current.value?.id === found.id;
        if (sameLive && current.value && current.value.log.length > 0) {
          resumedSessionId = sid;
          return;
        }
        const logResult = await fetchLog(found.id);
        if (current.value && current.value.id !== found.id && !isTerminalBuildStatus(current.value.status)) {
          return;
        }
        if (current.value && current.value.id === found.id) {
          const live = current.value;
          if (live.log.length === 0 && logResult.ok) live.log = tailLog(logResult.lines);
          resumedSessionId = sid;
          return;
        }
        const startedAt = toMs(found.startedAt) ?? Date.now();
        const build = emptyBuild(found.id, {
          sessionId: sid,
          sourceKind: found.sourceKind ?? null,
          source: found.source ?? null,
          branch: found.branch ?? null,
          scheme: found.scheme ?? null,
          startedAt,
          endedAt: toMs(found.endedAt),
        });
        build.status = normalizeBuildStatus(found.status);
        if (typeof found.compiled === 'number' || typeof found.compiled === 'string') {
          build.compiled = found.compiled;
        }
        build.log = logResult.ok ? tailLog(logResult.lines) : [];
        if (isTerminalBuildStatus(build.status) && build.endedAt === null) {
          build.endedAt = Date.now();
        }
        current.value = build;
        currentStage.value = isTerminalBuildStatus(build.status) ? -1 : buildStageIndex(build.status);
        if (isTerminalBuildStatus(build.status)) {
          stopElapsedTimer();
          now.value = Date.now();
        } else {
          startElapsedTimer();
        }
        resumedSessionId = sid;
      } catch {
        resumeError.value = 'Network error. Try again.';
      } finally {
        resumePromise = null;
      }
    })();
    return resumePromise;
  }

  async function loadHistoryPage(before?: number) {
    if (historyLoading.value) return;
    historyLoading.value = true;
    historyError.value = null;
    const initial = before === undefined;
    const params = new URLSearchParams();
    if (!initial) params.set('before', String(before));
    params.set('limit', '20');
    try {
      const res = await fetch(`/api/builds?${params}`, { credentials: 'same-origin' });
      const data: any = await res.json().catch(() => ({}));
      if (!res.ok) {
        historyError.value = errorFrom(data, 'Could not load build history.');
        return;
      }
      const list: BuildHistoryItem[] = Array.isArray(data?.builds) ? data.builds : [];
      history.value = initial ? list : [...history.value, ...list];
      nextBefore.value =
        typeof data?.nextBefore === 'number' && Number.isFinite(data.nextBefore)
          ? data.nextBefore
          : null;
    } catch {
      historyError.value = 'Network error. Try again.';
    } finally {
      historyLoading.value = false;
    }
  }

  function loadHistory() {
    return loadHistoryPage();
  }

  function loadOlderHistory() {
    const before = nextBefore.value;
    if (before === null) return Promise.resolve();
    return loadHistoryPage(before);
  }

  async function openHistoryBuild(id: string) {
    const seq = ++detailSeq;
    selectedBuildId.value = id;
    historyDetail.value = null;
    historyLog.value = [];
    historyDetailError.value = null;
    historyDetailLoading.value = true;
    try {
      const [detailRes, logRes] = await Promise.all([
        fetch(`/api/builds/${encodeURIComponent(id)}`, { credentials: 'same-origin' }),
        fetch(`/api/builds/${encodeURIComponent(id)}/log`, { credentials: 'same-origin' }),
      ]);
      const detailData: any = await detailRes.json().catch(() => ({}));
      const logText = await logRes.text().catch(() => '');
      if (seq !== detailSeq) return;
      if (!detailRes.ok) {
        historyDetailError.value = errorFrom(detailData, 'Could not load this build.');
        return;
      }
      if (!logRes.ok) {
        let logData: any = null;
        try {
          logData = JSON.parse(logText);
        } catch {}
        historyDetailError.value = errorFrom(logData, 'Could not load the build log.');
      } else {
        historyLog.value = splitLog(logText);
      }
      const rawBuild =
        detailData?.build && typeof detailData.build === 'object' ? detailData.build : detailData;
      const build: BuildHistoryItem = {
        ...(rawBuild as BuildHistoryItem),
        id: typeof rawBuild?.id === 'string' ? rawBuild.id : id,
      };
      const errors: BuildError[] = Array.isArray(detailData?.errors)
        ? detailData.errors.map(normalizeError)
        : [];
      historyDetail.value = { build, errors };
    } catch {
      if (seq === detailSeq) historyDetailError.value = 'Network error. Try again.';
    } finally {
      if (seq === detailSeq) historyDetailLoading.value = false;
    }
  }

  return {
    github,
    githubLoading,
    githubError,
    loadGithubStatus,
    repoQuery,
    repos,
    reposLoading,
    reposError,
    reposNextPage,
    loadRepos,
    loadMoreRepos,
    selectedRepo,
    branches,
    selectedBranch,
    branchesLoading,
    branchesError,
    selectRepo,
    sourceKind,
    gitUrl,
    gitBranch,
    gitToken,
    zipUploadId,
    zipName,
    zipSize,
    zipSent,
    uploading,
    uploadError,
    uploadProgress,
    sourceReady,
    currentSource,
    uploadZip,
    schemes,
    selectedScheme,
    schemesLoading,
    schemesLoaded,
    schemesError,
    requestSchemes,
    current,
    currentStage,
    starting,
    startError,
    cancelling,
    cancelError,
    unavailable,
    elapsedMs,
    buildActive,
    startBuild,
    cancelBuild,
    resume,
    resumeError,
    history,
    nextBefore,
    historyLoading,
    historyError,
    loadHistory,
    loadOlderHistory,
    selectedBuildId,
    historyDetail,
    selectedHistoryBuild,
    historyDetailLoading,
    historyDetailError,
    historyLog,
    openHistoryBuild,
  };
});
