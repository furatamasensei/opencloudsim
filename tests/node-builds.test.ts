import { afterEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BUILDS_ROOT, MAX_UPLOAD_BYTES, encodeJob, type BuildJob } from '../node/build-runner';
import {
  BuildManager,
  runnerCommand,
  unavailableReason,
  type BuildsDeps,
  type RunnerExit,
  type RunnerHandle,
  type RunnerSpawn,
  type RunnerSpawnOptions,
} from '../node/builds';
import { RelayClient, type RelayManager, type RelaySocket } from '../node/relay';
import type { SimulatorSnapshot } from '../server/utils/simulator-manager';

const tempDirs: string[] = [];

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function waitFor<T>(fn: () => T | Promise<T>, timeoutMs = 3000): Promise<NonNullable<T>> {
  const start = Date.now();
  for (;;) {
    const value = await fn();
    if (value) return value as NonNullable<T>;
    if (Date.now() - start > timeoutMs) throw new Error('Timed out waiting for condition');
    await Bun.sleep(5);
  }
}

class FakeTimers {
  private nextId = 1;
  readonly timeouts = new Map<number, { fn: () => void; ms: number }>();

  setTimeout = (fn: () => void, ms: number): unknown => {
    const id = this.nextId++;
    this.timeouts.set(id, { fn, ms });
    return id;
  };

  clearTimeout = (handle: unknown): void => {
    this.timeouts.delete(handle as number);
  };

  last(): { id: number; fn: () => void; ms: number } | null {
    const entry = [...this.timeouts.entries()].at(-1);
    return entry ? { id: entry[0], ...entry[1] } : null;
  }

  run(id: number): void {
    const timer = this.timeouts.get(id);
    if (!timer) throw new Error('No timer with id ' + id);
    this.timeouts.delete(id);
    timer.fn();
  }
}

class FakeProc implements RunnerHandle {
  readonly stdinChunks: Uint8Array[] = [];
  readonly killed: Array<NodeJS.Signals | undefined> = [];
  private stdinEnded = false;
  private endCallback: (() => void) | undefined;

  constructor(
    readonly job: any,
    private readonly opts: RunnerSpawnOptions,
  ) {}

  set onStdinEnd(callback: (() => void) | undefined) {
    this.endCallback = callback;
    if (callback && this.stdinEnded) callback();
  }

  emitEvent(event: unknown): void {
    this.opts.onStdoutLine(JSON.stringify(event));
  }

  emitLine(line: string): void {
    this.opts.onStdoutLine(line);
  }

  emitStderr(line: string): void {
    this.opts.onStderrLine(line);
  }

  exit(code: number | null, extra: Partial<RunnerExit> = {}): void {
    this.opts.onExit({ code, ...extra });
  }

  writeStdin(chunk: Uint8Array): boolean {
    this.stdinChunks.push(Buffer.from(chunk));
    return true;
  }

  endStdin(): void {
    this.stdinEnded = true;
    this.endCallback?.();
  }

  waitDrain(): Promise<void> {
    return Promise.resolve();
  }

  kill(signal?: NodeJS.Signals): void {
    this.killed.push(signal);
  }
}

type SpawnHandler = (job: any, proc: FakeProc) => void | Promise<void>;

function fakeSpawn(handlers: Record<string, SpawnHandler>) {
  const calls: string[][] = [];
  const jobs: BuildJob[] = [];
  const procs: FakeProc[] = [];
  const spawn: RunnerSpawn = (opts) => {
    calls.push(opts.cmd);
    const encoded = opts.cmd[opts.cmd.length - 1]!;
    const job = JSON.parse(Buffer.from(encoded, 'base64').toString('utf8')) as BuildJob;
    jobs.push(job);
    const proc = new FakeProc(job, opts);
    procs.push(proc);
    queueMicrotask(() => {
      void handlers[(job as any).op]?.(job, proc);
    });
    return proc;
  };
  return { spawn, calls, jobs, procs };
}

function uploadFrame(seq: number, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(4 + data.length);
  new DataView(out.buffer).setUint32(0, seq, false);
  out.set(data, 4);
  return out;
}

function baseDeps(overrides: Partial<BuildsDeps> & { sent: any[]; spawn: RunnerSpawn; timers?: FakeTimers }): BuildsDeps {
  const timers = overrides.timers ?? new FakeTimers();
  return {
    send: (message) => overrides.sent.push(message),
    deviceUdid: () => 'SIM-1',
    platform: 'darwin',
    binPath: '/opt/opencloudsim/bin/opencloudsim',
    buildsRoot: BUILDS_ROOT,
    timers,
    log: () => {},
    ...overrides,
  };
}

describe('runner command and availability', () => {
  test('builds the sudo command with the base64 job on argv', () => {
    const job: BuildJob = {
      op: 'build',
      workspace: BUILDS_ROOT + '/session-1',
      source: { kind: 'git', url: 'https://github.com/o/r.git', branch: 'main', token: 'tok-secret' },
      scheme: 'App',
      simulatorUdid: 'SIM-1',
      timeoutMs: 1_800_000,
    };
    const cmd = runnerCommand({ binPath: '/Users/host/.opencloudsim/bin/opencloudsim', job });
    expect(cmd.slice(0, 6)).toEqual([
      'sudo',
      '-n',
      '-u',
      '_ocsbuild',
      '/Users/host/.opencloudsim/bin/opencloudsim',
      'build-runner',
    ]);
    expect(cmd).toHaveLength(7);
    expect(cmd[6]).toBe(encodeJob(job));
    expect(JSON.parse(Buffer.from(cmd[6]!, 'base64').toString('utf8'))).toEqual(job);
  });

  test('recognizes a missing sudo rule for the build account', () => {
    expect(unavailableReason('sudo: a password is required')).toContain('build account');
    expect(unavailableReason('sudo: unknown user: _ocsbuild')).toContain('build account');
    expect(unavailableReason('sudo: not allowed to execute')).toContain('build account');
    expect(unavailableReason('fatal: repository not found')).toBeNull();
  });
});

describe('build manager', () => {
  test('lists schemes from the runner and never sends the token back', async () => {
    const runner = fakeSpawn({
      schemes: (_job, proc) => {
        proc.emitLine(JSON.stringify({ event: 'log', line: 'list tok-secret' }));
        proc.emitEvent({ event: 'result', status: 'succeeded', compiled: 0, errors: [], schemes: ['App', 'AppTests'] });
        proc.exit(0);
      },
    });
    const sent: any[] = [];
    const builds = new BuildManager(baseDeps({ sent, spawn: runner.spawn }));
    builds.handleMessage({
      type: 'build-schemes',
      requestId: 'r1',
      sessionId: 'session-1',
      source: { kind: 'git', url: 'https://github.com/o/r.git', branch: 'main', token: 'tok-secret' },
    });
    await waitFor(() => sent.some((m) => m.type === 'build-schemes-result'));
    expect(sent.find((m) => m.type === 'build-schemes-result')).toEqual({
      type: 'build-schemes-result',
      requestId: 'r1',
      schemes: ['App', 'AppTests'],
    });
    const job = runner.jobs[0]! as Extract<BuildJob, { op: 'schemes' }>;
    expect(job).toMatchObject({
      op: 'schemes',
      workspace: join(BUILDS_ROOT, 'session-1'),
      simulatorUdid: 'SIM-1',
      timeoutMs: 180_000,
    });
    expect(job.source).toEqual({
      kind: 'git',
      url: 'https://github.com/o/r.git',
      branch: 'main',
      token: 'tok-secret',
    });
    expect(runner.calls[0]![0]).toBe('sudo');
    expect(JSON.stringify(sent)).not.toContain('tok-secret');
  });

  test('reports scheme listing failures as build-schemes-result errors', async () => {
    const runner = fakeSpawn({
      schemes: (_job, proc) => {
        proc.emitEvent({
          event: 'result',
          status: 'failed',
          compiled: 0,
          errors: [{ file: '', line: 0, column: 0, message: 'xcodebuild: error: missing project' }],
          message: 'could not list schemes',
        });
        proc.exit(1);
      },
    });
    const sent: any[] = [];
    const builds = new BuildManager(baseDeps({ sent, spawn: runner.spawn }));
    builds.handleMessage({
      type: 'build-schemes',
      requestId: 'r2',
      sessionId: 'session-1',
      source: { kind: 'git', url: 'https://github.com/o/r.git' },
    });
    await waitFor(() => sent.some((m) => m.type === 'build-schemes-result'));
    expect(sent.find((m) => m.type === 'build-schemes-result')).toEqual({
      type: 'build-schemes-result',
      requestId: 'r2',
      error: 'could not list schemes',
    });
  });

  test('reports build-unavailable when the sudo rule for _ocsbuild is missing', async () => {
    const runner = fakeSpawn({
      schemes: (_job, proc) => {
        proc.emitStderr('sudo: a password is required');
        proc.exit(1);
      },
      build: (_job, proc) => {
        proc.emitStderr('sudo: a password is required');
        proc.exit(1);
      },
    });
    const sent: any[] = [];
    const builds = new BuildManager(baseDeps({ sent, spawn: runner.spawn }));
    builds.handleMessage({
      type: 'build-schemes',
      requestId: 'r3',
      sessionId: 'session-1',
      source: { kind: 'git', url: 'https://github.com/o/r.git' },
    });
    await waitFor(() => sent.some((m) => m.type === 'build-schemes-result'));
    expect(sent.find((m) => m.type === 'build-unavailable').reason).toContain('build account');
    expect(sent.find((m) => m.type === 'build-schemes-result').error).toContain('build account');

    sent.length = 0;
    builds.handleMessage({
      type: 'build-start',
      buildId: 'b3',
      sessionId: 'session-1',
      source: { kind: 'git', url: 'https://github.com/o/r.git' },
      scheme: 'App',
    });
    await waitFor(() => sent.some((m) => m.type === 'build-event' && m.status === 'failed'));
    expect(sent.some((m) => m.type === 'build-unavailable')).toBe(true);
    const failed = sent.filter((m) => m.type === 'build-event').at(-1)!;
    expect(failed.message).toContain('build account');
  });

  test('builds, installs, reads the bundle id, launches, and streams redacted logs', async () => {
    const workspace = join(BUILDS_ROOT, 'session-1');
    const appPath = join(workspace, 'DerivedData', 'Build', 'Products', 'Debug-iphonesimulator', 'App.app');
    const runner = fakeSpawn({
      build: (_job, proc) => {
        proc.emitEvent({ event: 'stage', stage: 'fetching' });
        proc.emitEvent({ event: 'log', line: 'CompileSwift normal arm64 /x/App.swift' });
        proc.emitEvent({ event: 'compiled', count: 1 });
        proc.emitEvent({ event: 'log', line: 'note: tok-secret leaked' });
        proc.emitEvent({ event: 'stage', stage: 'building' });
        proc.emitEvent({ event: 'log', line: 'CompileC /y.o /y.m' });
        proc.emitEvent({ event: 'compiled', count: 2 });
        proc.emitEvent({ event: 'result', status: 'succeeded', compiled: 2, errors: [], appPath });
        proc.exit(0);
      },
    });
    const sent: any[] = [];
    const runs: Array<{ cmd: string[]; timeoutMs?: number }> = [];
    const builds = new BuildManager(
      baseDeps({
        sent,
        spawn: runner.spawn,
        run: async (cmd, timeoutMs) => {
          runs.push({ cmd, timeoutMs });
          if (cmd[0] === 'plutil') return { code: 0, stdout: 'com.example.app\n', stderr: '' };
          return { code: 0, stdout: '', stderr: '' };
        },
      }),
    );
    builds.handleMessage({
      type: 'build-start',
      buildId: 'b1',
      sessionId: 'session-1',
      source: { kind: 'git', url: 'https://github.com/o/r.git', token: 'tok-secret' },
      scheme: 'App',
    });
    await waitFor(() => sent.some((m) => m.type === 'build-event' && m.status === 'succeeded'));
    const job = runner.jobs[0]! as Extract<BuildJob, { op: 'build' }>;
    expect(job).toMatchObject({
      op: 'build',
      workspace,
      scheme: 'App',
      simulatorUdid: 'SIM-1',
      timeoutMs: 1_800_000,
    });
    expect(job.source).toEqual({ kind: 'git', url: 'https://github.com/o/r.git', token: 'tok-secret' });
    expect(runs.map((r) => r.cmd)).toEqual([
      ['xcrun', 'simctl', 'install', 'SIM-1', appPath],
      ['plutil', '-extract', 'CFBundleIdentifier', 'raw', '-o', '-', join(appPath, 'Info.plist')],
      ['xcrun', 'simctl', 'launch', 'SIM-1', 'com.example.app'],
    ]);
    expect(runs.map((r) => r.timeoutMs)).toEqual([120000, 10000, 30000]);
    const events = sent.filter((m) => m.type === 'build-event');
    const statuses = events.map((e) => e.status);
    expect(statuses[0]).toBe('fetching');
    expect(statuses).toContain('building');
    expect(statuses).toContain('installing');
    expect(statuses).toContain('launching');
    expect(events.at(-1)).toMatchObject({
      type: 'build-event',
      buildId: 'b1',
      status: 'succeeded',
      compiled: 2,
      errors: [],
      bundleId: 'com.example.app',
    });
    const logs = events.flatMap((e) => (Array.isArray(e.log) ? e.log : []));
    expect(logs).toContain('note: *** leaked');
    expect(logs.some((line: string) => line.includes('CompileSwift'))).toBe(true);
    expect(JSON.stringify(sent)).not.toContain('tok-secret');
  });

  test('reports parsed errors and does not touch the simulator when the build fails', async () => {
    const runner = fakeSpawn({
      build: (_job, proc) => {
        proc.emitEvent({
          event: 'result',
          status: 'failed',
          compiled: 1,
          errors: [{ file: '/ws/ContentView.swift', line: 12, column: 5, message: "cannot find 'foo' in scope" }],
          message: 'xcodebuild exited with code 65',
        });
        proc.exit(1);
      },
    });
    const sent: any[] = [];
    const runs: string[][] = [];
    const builds = new BuildManager(
      baseDeps({
        sent,
        spawn: runner.spawn,
        run: async (cmd) => {
          runs.push(cmd);
          return { code: 0, stdout: '', stderr: '' };
        },
      }),
    );
    builds.handleMessage({
      type: 'build-start',
      buildId: 'b2',
      sessionId: 'session-1',
      source: { kind: 'git', url: 'https://github.com/o/r.git' },
      scheme: 'App',
    });
    await waitFor(() => sent.some((m) => m.type === 'build-event' && m.status === 'failed'));
    const final = sent.filter((m) => m.type === 'build-event').at(-1)!;
    expect(final.errors).toEqual([
      { file: '/ws/ContentView.swift', line: 12, column: 5, message: "cannot find 'foo' in scope" },
    ]);
    expect(final.message).toBe('xcodebuild exited with code 65');
    expect(runs).toEqual([]);
  });

  test('cancels a running build and reports cancelled without installing', async () => {
    let procRef!: FakeProc;
    const runner = fakeSpawn({
      build: (_job, proc) => {
        procRef = proc;
      },
    });
    const sent: any[] = [];
    const runs: string[][] = [];
    const timers = new FakeTimers();
    const builds = new BuildManager(
      baseDeps({
        sent,
        spawn: runner.spawn,
        timers,
        run: async (cmd) => {
          runs.push(cmd);
          return { code: 0, stdout: '', stderr: '' };
        },
      }),
    );
    builds.handleMessage({
      type: 'build-start',
      buildId: 'b4',
      sessionId: 'session-1',
      source: { kind: 'git', url: 'https://github.com/o/r.git' },
      scheme: 'App',
    });
    await waitFor(() => Boolean(procRef));
    builds.handleMessage({ type: 'build-cancel', buildId: 'b4' });
    expect(procRef.killed).toEqual(['SIGTERM']);
    procRef.emitEvent({ event: 'result', status: 'cancelled', compiled: 0, errors: [], message: 'build cancelled' });
    procRef.exit(1);
    await waitFor(() => sent.some((m) => m.type === 'build-event' && m.status === 'cancelled'));
    expect(runs).toEqual([]);
    expect(sent.filter((m) => m.type === 'build-event').at(-1)).toMatchObject({
      status: 'cancelled',
      buildId: 'b4',
    });
    expect(timers.timeouts.size).toBe(0);
  });

  test('batches logs at 200 lines or every 250 ms', async () => {
    let procRef!: FakeProc;
    const runner = fakeSpawn({
      build: (_job, proc) => {
        procRef = proc;
        for (let i = 0; i < 250; i++) proc.emitEvent({ event: 'log', line: 'line ' + i });
      },
    });
    const sent: any[] = [];
    const timers = new FakeTimers();
    const builds = new BuildManager(baseDeps({ sent, spawn: runner.spawn, timers }));
    builds.handleMessage({
      type: 'build-start',
      buildId: 'b5',
      sessionId: 'session-1',
      source: { kind: 'git', url: 'https://github.com/o/r.git' },
      scheme: 'App',
    });
    await waitFor(() => sent.filter((m) => m.type === 'build-event' && Array.isArray(m.log)).length === 1);
    const firstBatch = sent.filter((m) => m.type === 'build-event' && Array.isArray(m.log));
    expect(firstBatch).toHaveLength(1);
    expect(firstBatch[0].log).toHaveLength(200);
    expect(firstBatch[0].log[0]).toBe('line 0');
    const pendingTimer = timers.last();
    expect(pendingTimer?.ms).toBe(250);
    timers.run(pendingTimer!.id);
    await waitFor(() => sent.filter((m) => m.type === 'build-event' && Array.isArray(m.log)).length === 2);
    const secondBatch = sent.filter((m) => m.type === 'build-event' && Array.isArray(m.log))[1];
    expect(secondBatch.log).toHaveLength(50);
    expect(secondBatch.log.at(-1)).toBe('line 249');
    procRef.emitEvent({ event: 'result', status: 'failed', compiled: 0, errors: [], message: 'done' });
    procRef.exit(1);
    await waitFor(() => sent.some((m) => m.type === 'build-event' && m.status === 'failed'));
  });

  test('cancels the active build and cleans the session workspace on build-cleanup', async () => {
    let buildProc!: FakeProc;
    const runner = fakeSpawn({
      build: (_job, proc) => {
        buildProc = proc;
      },
      cleanup: (_job, proc) => {
        proc.emitEvent({ event: 'result', status: 'succeeded', compiled: 0, errors: [] });
        proc.exit(0);
      },
    });
    const sent: any[] = [];
    const builds = new BuildManager(baseDeps({ sent, spawn: runner.spawn }));
    builds.handleMessage({
      type: 'build-start',
      buildId: 'b6',
      sessionId: 'session-1',
      source: { kind: 'git', url: 'https://github.com/o/r.git' },
      scheme: 'App',
    });
    await waitFor(() => Boolean(buildProc));
    builds.handleMessage({ type: 'build-cleanup', sessionId: 'session-1' });
    await waitFor(() => buildProc.killed.length > 0);
    expect(buildProc.killed).toEqual(['SIGTERM']);
    buildProc.emitEvent({ event: 'result', status: 'cancelled', compiled: 0, errors: [] });
    buildProc.exit(1);
    await waitFor(() =>
      runner.jobs.some((job) => job.op === 'cleanup' && job.workspace === join(BUILDS_ROOT, 'session-1')),
    );
    expect(sent.filter((m) => m.type === 'build-event').at(-1)).toMatchObject({
      status: 'cancelled',
      buildId: 'b6',
    });
  });

  test('cleans known session workspaces when the renter disconnects', async () => {
    const runner = fakeSpawn({
      schemes: (_job, proc) => {
        proc.emitEvent({ event: 'result', status: 'succeeded', compiled: 0, errors: [], schemes: ['App'] });
        proc.exit(0);
      },
      cleanup: (_job, proc) => {
        proc.emitEvent({ event: 'result', status: 'succeeded', compiled: 0, errors: [] });
        proc.exit(0);
      },
    });
    const sent: any[] = [];
    const builds = new BuildManager(baseDeps({ sent, spawn: runner.spawn }));
    builds.handleMessage({
      type: 'build-schemes',
      requestId: 'r9',
      sessionId: 'session-7',
      source: { kind: 'git', url: 'https://github.com/o/r.git' },
    });
    await waitFor(() => sent.some((m) => m.type === 'build-schemes-result' && m.requestId === 'r9'));
    await builds.handleRenterDisconnected();
    expect(
      runner.jobs.some((job) => job.op === 'cleanup' && job.workspace === join(BUILDS_ROOT, 'session-7')),
    ).toBe(true);
  });

  test('streams uploaded zip frames into the workspace via the runner and lists schemes', async () => {
    const stagingDir = await mkdtemp(join(tmpdir(), 'ocs-uploads-'));
    tempDirs.push(stagingDir);
    const payload = Buffer.from('PK fake zip bytes');
    const sha = createHash('sha256').update(payload).digest('hex');
    const runner = fakeSpawn({
      upload: (job, proc) => {
        proc.onStdinEnd = () => {
          const bytes = Buffer.concat(proc.stdinChunks).length;
          proc.emitEvent({ event: 'result', status: 'succeeded', compiled: 0, errors: [], bytes, sha256: job.sha256 });
          proc.exit(0);
        };
      },
      schemes: (_job, proc) => {
        proc.emitEvent({ event: 'result', status: 'succeeded', compiled: 0, errors: [], schemes: ['App'] });
        proc.exit(0);
      },
      cleanup: (_job, proc) => {
        proc.emitEvent({ event: 'result', status: 'succeeded', compiled: 0, errors: [] });
        proc.exit(0);
      },
    });
    const sent: any[] = [];
    const builds = new BuildManager(baseDeps({ sent, spawn: runner.spawn, stagingDir }));
    builds.handleMessage({ type: 'upload-begin', uploadId: 'u1', name: 'proj.zip', size: payload.length });
    builds.handleBinary(uploadFrame(0, new Uint8Array(payload.subarray(0, 4))));
    builds.handleBinary(uploadFrame(1, new Uint8Array(payload.subarray(4))));
    builds.handleMessage({ type: 'upload-end', uploadId: 'u1', sha256: sha });
    builds.handleMessage({
      type: 'build-schemes',
      requestId: 'rz',
      sessionId: 'session-9',
      source: { kind: 'zip', uploadId: 'u1' },
    });
    await waitFor(() => sent.some((m) => m.type === 'build-schemes-result' && m.requestId === 'rz'));
    expect(sent.find((m) => m.requestId === 'rz')).toMatchObject({ schemes: ['App'] });
    const uploadIndex = runner.jobs.findIndex((job) => job.op === 'upload');
    expect(uploadIndex).toBeGreaterThanOrEqual(0);
    expect(runner.jobs[uploadIndex]).toMatchObject({
      op: 'upload',
      workspace: join(BUILDS_ROOT, 'session-9'),
      sha256: sha,
    });
    expect(Buffer.concat(runner.procs[uploadIndex]!.stdinChunks).equals(payload)).toBe(true);
    const schemeJob = runner.jobs.find((job) => job.op === 'schemes')!;
    expect(schemeJob).toMatchObject({
      op: 'schemes',
      workspace: join(BUILDS_ROOT, 'session-9'),
      source: { kind: 'zip' },
    });
    expect(existsSync(join(stagingDir, 'u1.zip'))).toBe(true);
    await builds.handleRenterDisconnected();
    expect(existsSync(join(stagingDir, 'u1.zip'))).toBe(false);
  });

  test('refuses oversized or checksum-mismatched uploads before building', async () => {
    const stagingDir = await mkdtemp(join(tmpdir(), 'ocs-uploads-'));
    tempDirs.push(stagingDir);
    const runner = fakeSpawn({});
    const sent: any[] = [];
    const builds = new BuildManager(baseDeps({ sent, spawn: runner.spawn, stagingDir }));
    builds.handleMessage({ type: 'upload-begin', uploadId: 'big', name: 'big.zip', size: MAX_UPLOAD_BYTES + 1 });
    builds.handleMessage({
      type: 'build-schemes',
      requestId: 'rbig',
      sessionId: 'session-1',
      source: { kind: 'zip', uploadId: 'big' },
    });
    await waitFor(() => sent.some((m) => m.type === 'build-schemes-result' && m.requestId === 'rbig'));
    expect(sent.find((m) => m.requestId === 'rbig').error).toContain('100 MB');
    expect(runner.jobs).toEqual([]);

    const payload = Buffer.from('data');
    builds.handleMessage({ type: 'upload-begin', uploadId: 'bad', name: 'bad.zip', size: payload.length });
    builds.handleBinary(uploadFrame(0, new Uint8Array(payload)));
    builds.handleMessage({ type: 'upload-end', uploadId: 'bad', sha256: '0'.repeat(64) });
    builds.handleMessage({
      type: 'build-schemes',
      requestId: 'rbad',
      sessionId: 'session-1',
      source: { kind: 'zip', uploadId: 'bad' },
    });
    await waitFor(() => sent.some((m) => m.type === 'build-schemes-result' && m.requestId === 'rbad'));
    expect(sent.find((m) => m.requestId === 'rbad').error).toContain('checksum');
    expect(runner.jobs).toEqual([]);
    expect(existsSync(join(stagingDir, 'bad.zip'))).toBe(false);
  });
});

class StubManager implements RelayManager {
  start(): Promise<void> {
    return Promise.resolve();
  }

  snapshot(): SimulatorSnapshot {
    return {
      type: 'state',
      state: 'running',
      error: null,
      nativeIos: true,
      platform: 'darwin',
      remote: false,
      device: { name: 'iPhone 16', udid: 'SIM-1', runtime: 'iOS 18 0' },
      width: 0,
      height: 0,
    };
  }

  subscribe(): () => void {
    return () => {};
  }

  input(): void {}

  setVideoFps(): void {}
}

class RelayFakeSocket implements RelaySocket {
  static instances: RelayFakeSocket[] = [];
  sent: Array<string | Uint8Array> = [];
  closed: { code?: number; reason?: string } | null = null;
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event: { code?: number; reason?: string }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;

  constructor(
    readonly url: string,
    readonly options?: { headers?: Record<string, string> },
  ) {
    RelayFakeSocket.instances.push(this);
  }

  send(data: string | Uint8Array): void {
    this.sent.push(data);
  }

  close(code?: number, reason?: string): void {
    this.closed = { code, reason };
    queueMicrotask(() => this.onclose?.({ code: code ?? 1000, reason: reason ?? '' }));
  }
}

describe('relay build wiring', () => {
  test('routes build messages and binary upload frames to the build manager', async () => {
    RelayFakeSocket.instances = [];
    const calls: unknown[] = [];
    const builds = {
      handleMessage: (message: Record<string, unknown>) => {
        calls.push(['message', message]);
        return true;
      },
      handleBinary: (data: Uint8Array) => {
        calls.push(['binary', Array.from(data)]);
      },
      handleRenterDisconnected: () => {
        calls.push(['renter-left']);
      },
      dispose: async () => {
        calls.push(['dispose']);
      },
    };
    const client = new RelayClient({
      url: 'wss://relay.example',
      token: 'tok',
      nodeId: 'node-1',
      manager: new StubManager(),
      WebSocket: RelayFakeSocket as unknown as new (url: string) => RelaySocket,
      emit: () => {},
      builds,
    });
    client.start();
    const ws = RelayFakeSocket.instances[0]!;
    ws.onopen?.({});
    ws.onmessage?.({
      data: JSON.stringify({
        type: 'build-start',
        buildId: 'b1',
        sessionId: 's1',
        source: { kind: 'git', url: 'https://x' },
        scheme: 'App',
      }),
    });
    ws.onmessage?.({ data: JSON.stringify({ type: 'upload-begin', uploadId: 'u1', name: 'a.zip', size: 3 }) });
    ws.onmessage?.({ data: new Uint8Array([0, 0, 0, 0, 1, 2, 3]).buffer });
    ws.onmessage?.({ data: JSON.stringify({ type: 'renter', connected: true }) });
    ws.onmessage?.({ data: JSON.stringify({ type: 'renter', connected: false }) });
    expect(calls[0]).toEqual(['message', expect.objectContaining({ type: 'build-start', buildId: 'b1' })]);
    expect(calls[1]).toEqual(['message', expect.objectContaining({ type: 'upload-begin', uploadId: 'u1' })]);
    expect(calls[2]).toEqual(['binary', [0, 0, 0, 0, 1, 2, 3]]);
    expect(calls.filter((call: any) => call[0] === 'renter-left')).toHaveLength(1);
    await client.stop();
    expect(calls).toContainEqual(['dispose']);
  });
});
