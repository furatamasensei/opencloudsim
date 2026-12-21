// @ts-nocheck -- run by bun test; the Nuxt app tsconfig does not load Bun test types.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createPinia, setActivePinia } from 'pinia';
import {
  BUILD_LOG_LIMIT,
  BUILD_STAGES,
  MAX_UPLOAD_BYTES,
  UPLOAD_CHUNK_BYTES,
  buildDurationMs,
  buildStageIndex,
  formatBuildError,
  formatBuildSource,
  isTerminalBuildStatus,
  normalizeBuildStatus,
  useBuildsStore,
} from '../stores/builds';
import { useSimulatorStore } from '../stores/simulator';

const realFetch = globalThis.fetch;
const realWebSocket = globalThis.WebSocket;
const realWindow = (globalThis as any).window;
const realSetInterval = globalThis.setInterval;
const realClearInterval = globalThis.clearInterval;
const realDateNow = Date.now;

class FakeSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  readyState = 0;
  binaryType = '';
  sent: any[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: any }) => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;
  onerror: (() => void) | null = null;

  constructor(public url: string) {
    sockets.push(this);
  }

  send(data: any) {
    if (this.readyState !== FakeSocket.OPEN) throw new Error('socket not open');
    this.sent.push(data);
  }

  open() {
    this.readyState = FakeSocket.OPEN;
    this.onopen?.();
  }

  message(data: unknown) {
    this.onmessage?.({ data });
  }

  parsed() {
    return this.sent.filter((data) => typeof data === 'string').map((line) => JSON.parse(line));
  }
}

let sockets: FakeSocket[] = [];
let fetchCalls: Array<{ url: string; init: any }> = [];
let apiHandler: (url: string, init?: any) => any = () => {
  throw new Error('unexpected fetch');
};
let intervals: Array<{ id: number; fn: () => void; ms: number }> = [];
let cleared: number[] = [];
let nextTimerId = 1;
let now = 1_000_000;

function jsonResponse(status: number, body: unknown) {
  const text = JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => text,
  };
}

function textResponse(status: number, text: string) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => text,
    json: async () => JSON.parse(text),
  };
}

function setWindow(search: string, protocol = 'https:', host = 'app.example') {
  (globalThis as any).window = { location: { search, protocol, host } };
}

async function loadApp() {
  setWindow('?node=node-1');
  globalThis.fetch = (async (input: any, init?: any) => {
    const url = typeof input === 'string' ? input : String(input?.url ?? input);
    if (url === '/api/me') {
      return jsonResponse(200, { account: { id: 'dev1', email: 'dev@example.com' } });
    }
    fetchCalls.push({ url, init });
    return apiHandler(url, init);
  }) as any;
  const simulator = useSimulatorStore();
  await simulator.connect();
  const ws = sockets[0]!;
  ws.open();
  const builds = useBuildsStore();
  fetchCalls = [];
  return { simulator, builds, ws };
}

function repo(fullName: string, isPrivate = false, defaultBranch: string | null = 'main') {
  return { fullName, private: isPrivate, defaultBranch, installationId: 42 };
}

function buildItem(overrides: Record<string, unknown> = {}) {
  return {
    id: 'b1',
    sessionId: 's1',
    sourceKind: 'git',
    source: 'https://github.com/dev/app.git',
    branch: 'main',
    scheme: 'App',
    status: 'building',
    compiled: 12,
    errorCount: 0,
    startedAt: now - 10_000,
    endedAt: null,
    ...overrides,
  };
}

function acceptedBuild(builds: any, ws: FakeSocket, id = 'b1') {
  builds.sourceKind = 'zip';
  builds.zipUploadId = 'upload-1';
  builds.selectedScheme = 'App';
  expect(builds.startBuild()).toBe(true);
  ws.message(JSON.stringify({ type: 'build-accepted', buildId: id }));
}

beforeEach(() => {
  sockets = [];
  fetchCalls = [];
  intervals = [];
  cleared = [];
  nextTimerId = 1;
  now = 1_000_000;
  apiHandler = () => {
    throw new Error('unexpected fetch');
  };
  setActivePinia(createPinia());
  setWindow('?node=node-1');
  (globalThis as any).WebSocket = FakeSocket;
  globalThis.setInterval = ((fn: () => void, ms: number) => {
    const id = nextTimerId++;
    intervals.push({ id, fn, ms });
    return id;
  }) as any;
  globalThis.clearInterval = ((id: number) => {
    cleared.push(id);
  }) as any;
  Date.now = () => now;
});

afterEach(() => {
  globalThis.fetch = realFetch;
  (globalThis as any).WebSocket = realWebSocket;
  (globalThis as any).window = realWindow;
  globalThis.setInterval = realSetInterval;
  globalThis.clearInterval = realClearInterval;
  Date.now = realDateNow;
});

describe('relay build hook', () => {
  test('sends build json and binary frames on the relay socket and dispatches build messages', async () => {
    const { simulator, builds, ws } = await loadApp();
    expect(simulator.sendRelay({ type: 'build-schemes', source: { kind: 'zip', uploadId: 'u1' } })).toBe(true);
    expect(ws.parsed().at(-1)).toEqual({ type: 'build-schemes', source: { kind: 'zip', uploadId: 'u1' } });

    const frame = new Uint8Array([0, 0, 0, 0, 1, 2, 3]);
    expect(simulator.sendRelayBinary(frame)).toBe(true);
    expect(ws.sent.at(-1)).toBe(frame);

    const got: any[] = [];
    const off = simulator.onBuildMessage((msg) => got.push(msg));
    ws.message(JSON.stringify({ type: 'build-unavailable', reason: 'No build account.' }));
    expect(got).toEqual([{ type: 'build-unavailable', reason: 'No build account.' }]);
    expect(builds.unavailable).toBe('No build account.');

    off();
    ws.message(JSON.stringify({ type: 'build-event', buildId: 'b1', status: 'fetching' }));
    expect(got).toHaveLength(1);
  });

  test('refuses relay sends when the socket is closed', async () => {
    const { simulator, ws } = await loadApp();
    ws.readyState = FakeSocket.CLOSED;
    expect(simulator.sendRelay({ type: 'build-cancel', buildId: 'b1' })).toBe(false);
    expect(simulator.sendRelayBinary(new Uint8Array([1]))).toBe(false);
  });
});

describe('GitHub API', () => {
  test('loads GitHub status and falls back to the install url', async () => {
    apiHandler = (url) => {
      if (url === '/api/github/status') return jsonResponse(200, { connected: true, login: 'octocat' });
      throw new Error('unexpected fetch ' + url);
    };
    const { builds } = await loadApp();
    await builds.loadGithubStatus();
    expect(fetchCalls).toEqual([{ url: '/api/github/status', init: { credentials: 'same-origin' } }]);
    expect(builds.github).toEqual({
      connected: true,
      login: 'octocat',
      installUrl: 'https://github.com/apps/opencloudsim/installations/new',
    });
    expect(builds.githubLoading).toBe(false);
    expect(builds.githubError).toBeNull();
  });

  test('records GitHub status errors', async () => {
    apiHandler = (url) => {
      if (url === '/api/github/status') return jsonResponse(500, { error: 'github down' });
      throw new Error('unexpected fetch ' + url);
    };
    const { builds } = await loadApp();
    await builds.loadGithubStatus();
    expect(builds.github.connected).toBe(false);
    expect(builds.githubError).toBe('github down');
    expect(builds.githubLoading).toBe(false);
  });

  test('search repositories and pages with nextPage', async () => {
    apiHandler = (url) => {
      if (url === '/api/github/repos?q=demo&page=1') {
        return jsonResponse(200, {
          repos: [repo('org/a', true, 'main'), repo('org/b', false, 'dev')],
          nextPage: 2,
        });
      }
      if (url === '/api/github/repos?q=demo&page=2') {
        return jsonResponse(200, { repos: [repo('org/c')], nextPage: null });
      }
      throw new Error('unexpected fetch ' + url);
    };
    const { builds } = await loadApp();
    builds.repoQuery = 'demo';
    await builds.loadRepos(true);
    expect(fetchCalls.map((c) => c.url)).toEqual(['/api/github/repos?q=demo&page=1']);
    expect(builds.repos.map((r) => r.fullName)).toEqual(['org/a', 'org/b']);
    expect(builds.reposNextPage).toBe(2);
    expect(builds.reposLoading).toBe(false);

    await builds.loadMoreRepos();
    expect(fetchCalls.map((c) => c.url)).toEqual([
      '/api/github/repos?q=demo&page=1',
      '/api/github/repos?q=demo&page=2',
    ]);
    expect(builds.repos.map((r) => r.fullName)).toEqual(['org/a', 'org/b', 'org/c']);
    expect(builds.reposNextPage).toBeNull();
  });

  test('marks GitHub disconnected when repositories return 409', async () => {
    apiHandler = (url) => {
      if (url === '/api/github/repos?q=&page=1') {
        return jsonResponse(409, { error: 'github not connected' });
      }
      throw new Error('unexpected fetch ' + url);
    };
    const { builds } = await loadApp();
    builds.github.connected = true;
    await builds.loadRepos(true);
    expect(builds.reposError).toBe('github not connected');
    expect(builds.github.connected).toBe(false);
  });

  test('selecting a repository loads branches and preselects its default branch', async () => {
    apiHandler = (url) => {
      if (url === '/api/github/branches?repo=org%2Frepo') {
        return jsonResponse(200, { branches: ['main', 'release'] });
      }
      throw new Error('unexpected fetch ' + url);
    };
    const { builds } = await loadApp();
    await builds.selectRepo(repo('org/repo', false, 'release'));
    expect(fetchCalls).toEqual([
      { url: '/api/github/branches?repo=org%2Frepo', init: { credentials: 'same-origin' } },
    ]);
    expect(builds.selectedRepo).toBe('org/repo');
    expect(builds.branches).toEqual(['main', 'release']);
    expect(builds.selectedBranch).toBe('release');
    expect(builds.branchesLoading).toBe(false);
    expect(builds.branchesError).toBeNull();
    expect(builds.currentSource()).toEqual({ kind: 'github', repo: 'org/repo', branch: 'release' });
  });
});

describe('schemes and starting a build', () => {
  test('rejects listing schemes without a source', async () => {
    const { builds, ws } = await loadApp();
    expect(builds.requestSchemes()).toBe(false);
    expect(builds.schemesError).toBe('Choose a repository first.');
    expect(ws.sent).toHaveLength(0);
  });

  test('lists schemes from a git url with an in-memory token and selects the first scheme', async () => {
    const { builds, ws } = await loadApp();
    builds.sourceKind = 'git';
    builds.gitUrl = ' https://github.com/dev/app.git ';
    builds.gitBranch = 'dev';
    builds.gitToken = 'secret-token';
    expect(builds.requestSchemes()).toBe(true);
    expect(ws.parsed().at(-1)).toEqual({
      type: 'build-schemes',
      source: {
        kind: 'git',
        url: 'https://github.com/dev/app.git',
        branch: 'dev',
        token: 'secret-token',
      },
    });
    expect(builds.schemesLoading).toBe(true);
    ws.message(
      JSON.stringify({ type: 'build-schemes-result', requestId: 'r1', schemes: ['App', 'AppTests'] }),
    );
    expect(builds.schemes).toEqual(['App', 'AppTests']);
    expect(builds.selectedScheme).toBe('App');
    expect(builds.schemesLoading).toBe(false);
    expect(builds.schemesLoaded).toBe(true);
    expect(builds.schemesError).toBeNull();
  });

  test('records a schemes error and clears schemes when the source changes', async () => {
    const { builds, ws } = await loadApp();
    builds.sourceKind = 'zip';
    builds.zipUploadId = 'u1';
    expect(builds.requestSchemes()).toBe(true);
    ws.message(
      JSON.stringify({ type: 'build-schemes-result', requestId: 'r1', schemes: ['App'] }),
    );
    expect(builds.selectedScheme).toBe('App');

    builds.sourceKind = 'git';
    builds.gitUrl = 'https://github.com/dev/other.git';
    expect(builds.schemes).toEqual([]);
    expect(builds.selectedScheme).toBe('');
    expect(builds.schemesLoaded).toBe(false);

    expect(builds.requestSchemes()).toBe(true);
    ws.message(
      JSON.stringify({ type: 'build-schemes-result', requestId: 'r2', error: 'Unsupported project.' }),
    );
    expect(builds.schemesError).toBe('Unsupported project.');
    expect(builds.schemesLoading).toBe(false);
    expect(builds.schemes).toEqual([]);
    expect(builds.selectedScheme).toBe('');
  });

  test('starts a build with the selected scheme, clears the git token and tracks the accepted build', async () => {
    const { builds, ws } = await loadApp();
    builds.sourceKind = 'git';
    builds.gitUrl = 'https://github.com/dev/app.git';
    builds.gitToken = 'secret-token';
    expect(builds.startBuild()).toBe(false);
    expect(builds.startError).toBe('Choose a scheme first.');

    expect(builds.requestSchemes()).toBe(true);
    ws.message(
      JSON.stringify({ type: 'build-schemes-result', requestId: 'r1', schemes: ['App'] }),
    );
    expect(builds.startBuild()).toBe(true);
    expect(ws.parsed().at(-1)).toEqual({
      type: 'build-start',
      source: { kind: 'git', url: 'https://github.com/dev/app.git', token: 'secret-token' },
      scheme: 'App',
    });
    expect(builds.gitToken).toBe('');
    expect(builds.starting).toBe(true);
    expect(builds.startError).toBeNull();

    now += 1500;
    ws.message(JSON.stringify({ type: 'build-accepted', buildId: 'b1' }));
    expect(builds.starting).toBe(false);
    expect(builds.current.id).toBe('b1');
    expect(builds.current.status).toBe('queued');
    expect(builds.current.scheme).toBe('App');
    expect(builds.current.sourceKind).toBe('git');
    expect(builds.current.source).toBe('https://github.com/dev/app.git');
    expect(builds.current.startedAt).toBe(now);
    expect(builds.buildActive).toBe(true);

    const elapsedTimer = intervals.find((item) => item.ms === 1000);
    expect(elapsedTimer).toBeTruthy();
    now += 2000;
    elapsedTimer!.fn();
    expect(builds.elapsedMs).toBe(2000);
  });

  test('applies build events: stages, compiled count, log tail, pinned errors and terminal status', async () => {
    const { builds, ws } = await loadApp();
    acceptedBuild(builds, ws);

    ws.message(
      JSON.stringify({
        type: 'build-event',
        buildId: 'b1',
        status: 'fetching',
        log: ['Cloning into workspace…'],
      }),
    );
    expect(builds.current.status).toBe('fetching');
    expect(builds.currentStage).toBe(0);

    ws.message(
      JSON.stringify({
        type: 'build-event',
        buildId: 'b1',
        status: 'building',
        compiled: 34,
        log: ['CompileSwift App.swift', 'CompileSwift View.swift'],
      }),
    );
    expect(builds.currentStage).toBe(2);
    expect(builds.current.compiled).toBe(34);
    expect(builds.current.log).toEqual([
      'Cloning into workspace…',
      'CompileSwift App.swift',
      'CompileSwift View.swift',
    ]);

    const error = { file: 'App.swift', line: 12, column: 5, message: 'cannot find value' };
    ws.message(
      JSON.stringify({
        type: 'build-event',
        buildId: 'b1',
        status: 'building',
        compiled: 35,
        errors: [error, error],
      }),
    );
    expect(builds.current.compiled).toBe(35);
    expect(builds.current.errors).toEqual([error]);

    const batch = Array.from({ length: BUILD_LOG_LIMIT + 5 }, (_, index) => `line ${index + 1}`);
    ws.message(JSON.stringify({ type: 'build-event', buildId: 'b1', status: 'building', log: batch }));
    expect(builds.current.log).toHaveLength(BUILD_LOG_LIMIT);
    expect(builds.current.log[0]).toBe('line 6');
    expect(builds.current.log.at(-1)).toBe(`line ${BUILD_LOG_LIMIT + 5}`);

    const elapsedTimer = intervals.find((item) => item.ms === 1000)!;
    now += 5000;
    ws.message(
      JSON.stringify({
        type: 'build-event',
        buildId: 'b1',
        status: 'failed',
        message: 'Build failed',
        errors: [{ file: 'App.swift', line: 20, column: 1, message: 'linker error' }],
      }),
    );
    expect(builds.current.status).toBe('failed');
    expect(builds.current.message).toBe('Build failed');
    expect(builds.current.errors).toEqual([
      error,
      { file: 'App.swift', line: 20, column: 1, message: 'linker error' },
    ]);
    expect(builds.current.endedAt).toBe(now);
    expect(builds.buildActive).toBe(false);
    expect(cleared).toContain(elapsedTimer.id);

    now += 10_000;
    expect(builds.elapsedMs).toBe(5000);
  });

  test('cancels the active build over the relay and marks it cancelled on the event', async () => {
    const { builds, ws } = await loadApp();
    expect(builds.cancelBuild()).toBe(false);
    acceptedBuild(builds, ws);
    expect(builds.cancelBuild()).toBe(true);
    expect(ws.parsed().at(-1)).toEqual({ type: 'build-cancel', buildId: 'b1' });
    expect(builds.cancelling).toBe(true);
    expect(builds.cancelBuild()).toBe(false);

    ws.message(JSON.stringify({ type: 'build-event', buildId: 'b1', status: 'cancelled' }));
    expect(builds.current.status).toBe('cancelled');
    expect(builds.cancelling).toBe(false);
    expect(builds.buildActive).toBe(false);
    expect(builds.cancelBuild()).toBe(false);
  });

  test('surfaces build-unavailable and clears pending scheme and start requests', async () => {
    const { builds, ws } = await loadApp();
    builds.sourceKind = 'zip';
    builds.zipUploadId = 'u1';
    expect(builds.requestSchemes()).toBe(true);
    ws.message(JSON.stringify({ type: 'build-unavailable', reason: 'Host has no build account.' }));
    expect(builds.unavailable).toBe('Host has no build account.');
    expect(builds.schemesLoading).toBe(false);
    expect(builds.schemesError).toBe('Host has no build account.');

    builds.schemesError = null;
    builds.selectedScheme = 'App';
    expect(builds.startBuild()).toBe(true);
    expect(builds.starting).toBe(true);
    ws.message(JSON.stringify({ type: 'build-unavailable', reason: 'Host has no build account.' }));
    expect(builds.starting).toBe(false);
    expect(builds.startError).toBe('Host has no build account.');
  });
});

describe('zip upload', () => {
  test('rejects zips over 100 MB without sending', async () => {
    const { builds, ws } = await loadApp();
    const ok = await builds.uploadZip({
      name: 'huge.zip',
      size: MAX_UPLOAD_BYTES + 1,
      arrayBuffer: async () => new ArrayBuffer(0),
    });
    expect(ok).toBe(false);
    expect(builds.uploadError).toBe('Zip must be 100 MB or smaller.');
    expect(builds.uploading).toBe(false);
    expect(ws.sent).toHaveLength(0);
  });

  test('uploads a zip in 256 KiB sequenced frames with progress and SHA-256, then lists schemes', async () => {
    const { builds, ws } = await loadApp();
    const bytes = new Uint8Array(UPLOAD_CHUNK_BYTES * 2 + 3);
    for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 7) % 251;
    let release!: (value: ArrayBuffer) => void;
    let ready = false;
    const file = {
      name: 'app.zip',
      size: bytes.length,
      arrayBuffer: () => {
        ready = true;
        return new Promise<ArrayBuffer>((resolve) => {
          release = resolve;
        });
      },
    };
    const job = builds.uploadZip(file);
    expect(builds.uploading).toBe(true);
    expect(ready).toBe(true);
    expect(builds.uploadError).toBeNull();
    expect(ws.parsed()).toHaveLength(1);
    expect(ws.parsed()[0].type).toBe('upload-begin');

    release(bytes.buffer);
    const ok = await job;
    expect(ok).toBe(true);
    expect(builds.uploading).toBe(false);
    expect(builds.uploadProgress).toBe(1);
    expect(builds.zipName).toBe('app.zip');
    expect(builds.zipUploadId).toEqual(expect.any(String));
    expect(builds.sourceKind).toBe('zip');
    expect(builds.sourceReady).toBe(true);
    expect(builds.uploadError).toBeNull();

    const messages = ws.parsed();
    expect(messages).toHaveLength(2);
    const begin = messages[0];
    expect(begin.type).toBe('upload-begin');
    expect(begin.name).toBe('app.zip');
    expect(begin.size).toBe(bytes.length);
    expect(typeof begin.uploadId).toBe('string');

    const binary = ws.sent.filter((data) => data instanceof Uint8Array);
    expect(binary).toHaveLength(3);
    const seqs = binary.map((frame: Uint8Array) => {
      const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
      return view.getUint32(0, false);
    });
    expect(seqs).toEqual([0, 1, 2]);
    expect(binary[0].length).toBe(4 + UPLOAD_CHUNK_BYTES);
    expect(binary[1].length).toBe(4 + UPLOAD_CHUNK_BYTES);
    expect(binary[2].length).toBe(4 + 3);
    expect(Array.from(binary[0].subarray(4, 12))).toEqual(Array.from(bytes.subarray(0, 8)));
    expect(Array.from(binary[1].subarray(4, 12))).toEqual(
      Array.from(bytes.subarray(UPLOAD_CHUNK_BYTES, UPLOAD_CHUNK_BYTES + 8)),
    );
    expect(Array.from(binary[2].subarray(4))).toEqual(
      Array.from(bytes.subarray(UPLOAD_CHUNK_BYTES * 2)),
    );

    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes.buffer));
    const sha256 = Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('');
    expect(messages[1]).toEqual({ type: 'upload-end', uploadId: begin.uploadId, sha256 });

    expect(builds.requestSchemes()).toBe(true);
    expect(ws.parsed().at(-1)).toEqual({
      type: 'build-schemes',
      source: { kind: 'zip', uploadId: begin.uploadId },
    });
  });

  test('reports an upload error when the relay socket is closed', async () => {
    const { builds, ws } = await loadApp();
    ws.readyState = FakeSocket.CLOSED;
    const bytes = new Uint8Array([1, 2, 3]);
    const ok = await builds.uploadZip({
      name: 'app.zip',
      size: bytes.length,
      arrayBuffer: async () => bytes.buffer,
    });
    expect(ok).toBe(false);
    expect(builds.uploadError).toBe('Not connected to the session.');
    expect(builds.uploading).toBe(false);
    expect(builds.zipUploadId).toBeNull();
  });
});

describe('resume after reload', () => {
  test('resumes the latest build of the current session with its log and live events', async () => {
    apiHandler = (url) => {
      if (url === '/api/builds?limit=20') {
        return jsonResponse(200, {
          builds: [
            buildItem({
              id: 'old',
              sessionId: 's0',
              status: 'succeeded',
              startedAt: now - 50_000,
              endedAt: now - 40_000,
            }),
            buildItem({ id: 'b1', sessionId: 's1', startedAt: now - 10_000, status: 'building' }),
          ],
          nextBefore: null,
        });
      }
      if (url === '/api/builds/b1/log') {
        return textResponse(200, 'CompileSwift A.swift\nCompileSwift B.swift\n');
      }
      throw new Error('unexpected fetch ' + url);
    };
    const { builds, ws } = await loadApp();
    await builds.resume('s1');
    expect(fetchCalls.map((c) => c.url)).toEqual(['/api/builds?limit=20', '/api/builds/b1/log']);
    expect(fetchCalls[0]!.init).toEqual({ credentials: 'same-origin' });
    expect(builds.current.id).toBe('b1');
    expect(builds.current.sessionId).toBe('s1');
    expect(builds.current.status).toBe('building');
    expect(builds.current.compiled).toBe(12);
    expect(builds.current.sourceKind).toBe('git');
    expect(builds.current.source).toBe('https://github.com/dev/app.git');
    expect(builds.current.branch).toBe('main');
    expect(builds.current.scheme).toBe('App');
    expect(builds.current.startedAt).toBe(now - 10_000);
    expect(builds.current.log).toEqual(['CompileSwift A.swift', 'CompileSwift B.swift']);
    expect(builds.currentStage).toBe(2);
    expect(builds.buildActive).toBe(true);

    const elapsedTimer = intervals.find((item) => item.ms === 1000);
    expect(elapsedTimer).toBeTruthy();
    expect(builds.elapsedMs).toBe(10_000);
    now += 5000;
    elapsedTimer!.fn();
    expect(builds.elapsedMs).toBe(15_000);

    ws.message(
      JSON.stringify({
        type: 'build-event',
        buildId: 'b1',
        status: 'installing',
        log: ['Installing…'],
      }),
    );
    expect(builds.current.status).toBe('installing');
    expect(builds.currentStage).toBe(3);
    expect(builds.current.log.at(-1)).toBe('Installing…');

    await builds.resume('s1');
    expect(fetchCalls.map((c) => c.url)).toEqual(['/api/builds?limit=20', '/api/builds/b1/log']);
  });

  test('resumes a finished build without starting a timer', async () => {
    apiHandler = (url) => {
      if (url === '/api/builds?limit=20') {
        return jsonResponse(200, {
          builds: [
            buildItem({
              id: 'b1',
              sessionId: 's1',
              status: 'succeeded',
              startedAt: now - 30_000,
              endedAt: now - 10_000,
            }),
          ],
          nextBefore: null,
        });
      }
      if (url === '/api/builds/b1/log') return textResponse(200, 'done\n');
      throw new Error('unexpected fetch ' + url);
    };
    const { builds } = await loadApp();
    await builds.resume('s1');
    expect(builds.current.status).toBe('succeeded');
    expect(builds.current.log).toEqual(['done']);
    expect(builds.current.endedAt).toBe(now - 10_000);
    expect(builds.elapsedMs).toBe(20_000);
    expect(builds.buildActive).toBe(false);
    expect(intervals.filter((item) => item.ms === 1000)).toHaveLength(0);
  });

  test('leaves no current build when the session has none', async () => {
    apiHandler = (url) => {
      if (url === '/api/builds?limit=20') {
        return jsonResponse(200, {
          builds: [buildItem({ id: 'old', sessionId: 's0' })],
          nextBefore: null,
        });
      }
      throw new Error('unexpected fetch ' + url);
    };
    const { builds } = await loadApp();
    await builds.resume('s1');
    expect(builds.current).toBeNull();
    expect(fetchCalls.map((c) => c.url)).toEqual(['/api/builds?limit=20']);
  });
});

describe('build history', () => {
  test('loads build history pages and appends older builds', async () => {
    apiHandler = (url) => {
      if (url === '/api/builds?limit=20') {
        return jsonResponse(200, {
          builds: [buildItem({ id: 'b2', startedAt: 9000, endedAt: 10_000, status: 'succeeded' })],
          nextBefore: 100,
        });
      }
      if (url === '/api/builds?before=100&limit=20') {
        return jsonResponse(200, {
          builds: [buildItem({ id: 'b1', startedAt: 8000, endedAt: 8500, status: 'failed' })],
          nextBefore: null,
        });
      }
      throw new Error('unexpected fetch ' + url);
    };
    const { builds } = await loadApp();
    await builds.loadHistory();
    expect(fetchCalls.map((c) => c.url)).toEqual(['/api/builds?limit=20']);
    expect(builds.history.map((build) => build.id)).toEqual(['b2']);
    expect(builds.nextBefore).toBe(100);
    expect(builds.historyLoading).toBe(false);
    expect(builds.historyError).toBeNull();

    await builds.loadOlderHistory();
    expect(fetchCalls.map((c) => c.url)).toEqual([
      '/api/builds?limit=20',
      '/api/builds?before=100&limit=20',
    ]);
    expect(builds.history.map((build) => build.id)).toEqual(['b2', 'b1']);
    expect(builds.nextBefore).toBeNull();
  });

  test('opens a history build with pinned errors and its log', async () => {
    const detail = buildItem({
      id: 'b1',
      status: 'failed',
      endedAt: now - 1000,
      errorCount: 1,
    });
    const errors = [{ file: 'App.swift', line: 12, column: 5, message: 'cannot find value' }];
    apiHandler = (url) => {
      if (url === '/api/builds/b1') return jsonResponse(200, { build: detail, errors });
      if (url === '/api/builds/b1/log') return textResponse(200, 'line one\nline two\n');
      throw new Error('unexpected fetch ' + url);
    };
    const { builds } = await loadApp();
    await builds.openHistoryBuild('b1');
    expect(fetchCalls.map((c) => c.url)).toEqual(['/api/builds/b1', '/api/builds/b1/log']);
    expect(builds.selectedBuildId).toBe('b1');
    expect(builds.historyDetail.build.id).toBe('b1');
    expect(builds.historyDetail.errors).toEqual(errors);
    expect(builds.selectedHistoryBuild.id).toBe('b1');
    expect(builds.historyLog).toEqual(['line one', 'line two']);
    expect(builds.historyDetailError).toBeNull();
    expect(builds.historyDetailLoading).toBe(false);
  });

  test('reports a history detail error', async () => {
    apiHandler = (url) => {
      if (url === '/api/builds/missing') return jsonResponse(404, { error: 'Build not found' });
      if (url === '/api/builds/missing/log') {
        return textResponse(404, JSON.stringify({ error: 'Build not found' }));
      }
      throw new Error('unexpected fetch ' + url);
    };
    const { builds } = await loadApp();
    await builds.openHistoryBuild('missing');
    expect(builds.historyDetailError).toBe('Build not found');
    expect(builds.historyDetail).toBeNull();
    expect(builds.historyDetailLoading).toBe(false);
  });
});

describe('build helpers', () => {
  test('formats build sources, durations, errors and stage indexes', () => {
    expect(formatBuildSource({ sourceKind: 'github', source: 'org/repo', branch: 'main' })).toBe(
      'org/repo (main)',
    );
    expect(
      formatBuildSource({
        sourceKind: 'git',
        source: 'https://github.com/org/repo.git',
        branch: null,
      }),
    ).toBe('https://github.com/org/repo.git');
    expect(formatBuildSource({ sourceKind: 'zip', source: { kind: 'zip', name: 'app.zip' } })).toBe(
      'app.zip',
    );
    expect(formatBuildSource({ sourceKind: 'zip', source: 'app.zip' })).toBe('app.zip');
    expect(buildDurationMs({ startedAt: 1000, endedAt: 4500 })).toBe(3500);
    expect(buildDurationMs({ startedAt: 1000, endedAt: null })).toBeNull();
    expect(
      formatBuildError({ file: 'App.swift', line: 12, column: 5, message: 'cannot find value' }),
    ).toBe('App.swift:12:5 cannot find value');
    expect(formatBuildError({ file: '', line: 0, column: 0, message: 'No scheme' })).toBe(
      'No scheme',
    );
    expect(normalizeBuildStatus('done')).toBe('succeeded');
    expect(normalizeBuildStatus('stopped')).toBe('cancelled');
    expect(isTerminalBuildStatus('succeeded')).toBe(true);
    expect(isTerminalBuildStatus('building')).toBe(false);
    expect(BUILD_STAGES).toEqual(['Fetch', 'Schemes', 'Build', 'Install', 'Launch']);
    expect(buildStageIndex('fetching')).toBe(0);
    expect(buildStageIndex('listing')).toBe(1);
    expect(buildStageIndex('building')).toBe(2);
    expect(buildStageIndex('installing')).toBe(3);
    expect(buildStageIndex('launching')).toBe(4);
    expect(buildStageIndex('succeeded')).toBe(5);
    expect(buildStageIndex('failed')).toBe(-1);
  });
});
