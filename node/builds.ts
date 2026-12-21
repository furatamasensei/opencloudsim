// Node-side build orchestration: spawns the hidden build-runner as _ocsbuild via sudo,
// batches logs, installs and launches the built app on the session simulator, and cleans up.
import { spawn } from 'node:child_process';
import { createHash, type Hash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, open, rm, type FileHandle } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import {
  BUILDS_ROOT,
  MAX_UPLOAD_BYTES,
  encodeJob,
  redactSecrets,
  type BuildDiagnostic,
  type BuildJob,
  type BuildSourceJob,
  type RunnerEvent,
} from './build-runner';

export const BUILD_ROLE_USER = '_ocsbuild';
export const BUILD_TIMEOUT_MS = 30 * 60 * 1000;
export const SCHEMES_TIMEOUT_MS = 180_000;
export const UPLOAD_TIMEOUT_MS = 300_000;
export const CLEANUP_TIMEOUT_MS = 30_000;
export const MAX_LOG_LINES = 200;
export const LOG_FLUSH_MS = 250;
export const KILL_GRACE_MS = 5000;

export type BuildStatus =
  | 'fetching'
  | 'listing'
  | 'building'
  | 'installing'
  | 'launching'
  | 'succeeded'
  | 'failed'
  | 'cancelled';

export type RunnerResult = Extract<RunnerEvent, { event: 'result' }>;

export interface RunnerExit {
  code: number | null;
  signal?: NodeJS.Signals | null;
  error?: Error;
}

export interface RunnerSpawnOptions {
  cmd: string[];
  env?: NodeJS.ProcessEnv;
  onStdoutLine: (line: string) => void;
  onStderrLine: (line: string) => void;
  onExit: (exit: RunnerExit) => void;
}

export interface RunnerHandle {
  writeStdin(chunk: Uint8Array): boolean | void;
  endStdin(): void;
  waitDrain?(): Promise<void>;
  kill(signal?: NodeJS.Signals): void;
}

export type RunnerSpawn = (opts: RunnerSpawnOptions) => RunnerHandle;

export interface HostExecResult {
  code: number;
  stdout: string;
  stderr: string;
}

export type HostExec = (cmd: string[], timeoutMs?: number) => Promise<HostExecResult>;

export interface BuildsTimers {
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface BuildsDeps {
  send: (message: Record<string, unknown>) => void;
  deviceUdid: () => string | null;
  binPath?: string;
  sudo?: string;
  roleUser?: string;
  buildsRoot?: string;
  spawn?: RunnerSpawn;
  run?: HostExec;
  timers?: BuildsTimers;
  platform?: string;
  stagingDir?: string;
  log?: (line: string) => void;
  maxLogLines?: number;
  logFlushMs?: number;
  buildTimeoutMs?: number;
  schemesTimeoutMs?: number;
  uploadTimeoutMs?: number;
  cleanupTimeoutMs?: number;
  uploadLimitBytes?: number;
}

interface StagedUpload {
  uploadId: string;
  sessionId?: string;
  path: string;
  name: string;
  expectedSize: number;
  bytes: number;
  nextSeq: number | null;
  hash: Hash;
  handle: FileHandle | null;
  failed: string | null;
  ended: boolean;
  sha256: string | null;
  writes: Promise<void>;
  done: Promise<void>;
  resolveDone: () => void;
}

interface ActiveBuild {
  buildId: string;
  sessionId: string;
  workspace: string;
  scheme: string;
  status: BuildStatus;
  compiled: number;
  lastCompiledSent: number;
  errors: BuildDiagnostic[];
  pendingLogs: string[];
  logTimer: unknown | null;
  controller: AbortController;
  cancelled: boolean;
  finished: boolean;
  unavailable?: string;
  redact: (text: string) => string;
  done: Promise<void>;
  resolveDone: () => void;
  runnerResult?: RunnerResult;
  token?: string;
}

interface RunnerOutcome {
  result: RunnerResult | null;
  exitCode: number | null;
  exitSignal?: NodeJS.Signals | null;
  error?: string;
  unavailable?: string;
  stderr: string[];
  aborted?: boolean;
}

class CancelledError extends Error {}
class BuildUnavailableError extends Error {}

type ParsedSource =
  | { kind: 'git'; url: string; branch?: string; token?: string }
  | { kind: 'zip'; uploadId: string };

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function formatLimit(bytes: number): string {
  if (bytes >= 1024 * 1024 && bytes % (1024 * 1024) === 0) return bytes / (1024 * 1024) + ' MB';
  return bytes + ' bytes';
}

function defaultStagingDir(): string {
  const override = process.env.OCS_DATA_DIR?.trim();
  const base = override || join(homedir(), 'Library', 'Application Support', 'OpenCloudSim');
  return join(base, 'build-uploads');
}

const systemTimers: BuildsTimers = {
  setTimeout: (callback, ms) => setTimeout(callback, ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export function runnerCommand(opts: {
  binPath: string;
  job: BuildJob;
  sudo?: string;
  roleUser?: string;
}): string[] {
  return [
    opts.sudo ?? 'sudo',
    '-n',
    '-u',
    opts.roleUser ?? BUILD_ROLE_USER,
    opts.binPath,
    'build-runner',
    encodeJob(opts.job),
  ];
}

export function unavailableReason(stderr: string): string | null {
  if (
    /password is required|terminal is required|no tty present|no password was provided|not in the sudoers|not allowed to execute|unknown user|does not exist/i.test(
      stderr,
    )
  ) {
    return 'the build account (_ocsbuild) is not configured on this Mac; run the opencloudsim installer';
  }
  return null;
}

export function parseUploadFrame(bytes: Uint8Array): { seq: number; data: Uint8Array } | null {
  if (!bytes || bytes.byteLength < 4) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return { seq: view.getUint32(0, false), data: bytes.subarray(4) };
}

export function spawnRunnerProcess(opts: RunnerSpawnOptions): RunnerHandle {
  let child: ReturnType<typeof spawn>;
  let settled = false;
  const notify = (exit: RunnerExit) => {
    if (settled) return;
    settled = true;
    opts.onExit(exit);
  };
  try {
    child = spawn(opts.cmd[0]!, opts.cmd.slice(1), {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: opts.env ?? process.env,
    });
  } catch (error) {
    queueMicrotask(() => notify({ code: -1, error: error as Error }));
    return { writeStdin() {}, endStdin() {}, waitDrain: async () => {}, kill() {} };
  }
  let outBuf = '';
  let errBuf = '';
  child.stdout?.on('data', (chunk: Buffer) => {
    outBuf += chunk.toString('utf8');
    let idx = outBuf.indexOf('\n');
    while (idx >= 0) {
      const line = outBuf.slice(0, idx).replace(/\r$/, '');
      outBuf = outBuf.slice(idx + 1);
      opts.onStdoutLine(line);
      idx = outBuf.indexOf('\n');
    }
  });
  child.stderr?.on('data', (chunk: Buffer) => {
    errBuf += chunk.toString('utf8');
    let idx = errBuf.indexOf('\n');
    while (idx >= 0) {
      const line = errBuf.slice(0, idx).replace(/\r$/, '');
      errBuf = errBuf.slice(idx + 1);
      opts.onStderrLine(line);
      idx = errBuf.indexOf('\n');
    }
  });
  child.on('error', (error) => {
    notify({ code: -1, error });
  });
  child.on('close', (code, signal) => {
    if (outBuf.trim()) opts.onStdoutLine(outBuf.replace(/\r$/, ''));
    if (errBuf.trim()) opts.onStderrLine(errBuf.replace(/\r$/, ''));
    notify({ code, signal });
  });
  return {
    writeStdin(chunk) {
      try {
        return child.stdin ? child.stdin.write(chunk) : true;
      } catch {
        return true;
      }
    },
    endStdin() {
      try {
        child.stdin?.end();
      } catch {}
    },
    waitDrain() {
      return new Promise<void>((resolveDrain) => {
        if (!child.stdin) {
          resolveDrain();
          return;
        }
        const done = () => {
          child.stdin?.removeListener('drain', done);
          child.removeListener('close', done);
          resolveDrain();
        };
        child.stdin.once('drain', done);
        child.once('close', done);
      });
    },
    kill(signal = 'SIGTERM') {
      try {
        child.kill(signal);
      } catch {}
    },
  };
}

const defaultHostExec: HostExec = (cmd, timeoutMs = 30_000) =>
  new Promise((resolveExec) => {
    const [file, ...args] = cmd;
    if (!file) {
      resolveExec({ code: -1, stdout: '', stderr: 'empty command' });
      return;
    }
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(file, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    } catch (error) {
      resolveExec({ code: -1, stdout: '', stderr: errorMessage(error) });
      return;
    }
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let settled = false;
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (code: number, extra?: string) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolveExec({
        code,
        stdout: Buffer.concat(out).toString('utf8'),
        stderr: timedOut
          ? 'Timed out after ' + timeoutMs + 'ms'
          : extra ?? Buffer.concat(err).toString('utf8'),
      });
    };
    timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill('SIGKILL');
      } catch {}
    }, Math.max(1, timeoutMs));
    child.stdout?.on('data', (chunk: Buffer) => out.push(chunk));
    child.stderr?.on('data', (chunk: Buffer) => err.push(chunk));
    child.on('error', (error) => finish(-1, error.message));
    child.on('close', (code) => finish(code ?? -1));
  });

function parseSource(raw: unknown): ParsedSource {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('missing build source');
  const src = raw as Record<string, unknown>;
  if (src.kind === 'git') {
    if (typeof src.url !== 'string') throw new Error('invalid git url');
    const url = src.url.trim();
    if (!url || url.startsWith('-')) throw new Error('invalid git url');
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw new Error('invalid git url');
    }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') throw new Error('git url must use https');
    if (parsed.username || parsed.password) throw new Error('git url must not contain credentials');
    let branch: string | undefined;
    if (src.branch !== undefined && src.branch !== null && src.branch !== '') {
      if (
        typeof src.branch !== 'string' ||
        src.branch.startsWith('-') ||
        /[\s\u0000-\u001f~^:?*\[\\]/.test(src.branch)
      ) {
        throw new Error('invalid git branch');
      }
      branch = src.branch;
    }
    let token: string | undefined;
    if (src.token !== undefined && src.token !== null && src.token !== '') {
      if (typeof src.token !== 'string' || /[\r\n\0]/.test(src.token)) throw new Error('invalid git token');
      token = src.token;
    }
    return {
      kind: 'git',
      url,
      ...(branch ? { branch } : {}),
      ...(token ? { token } : {}),
    };
  }
  if (src.kind === 'zip') {
    if (typeof src.uploadId !== 'string' || !/^[A-Za-z0-9._-]{1,100}$/.test(src.uploadId)) {
      throw new Error('invalid upload id');
    }
    return { kind: 'zip', uploadId: src.uploadId };
  }
  throw new Error('unsupported build source');
}

export class BuildManager {
  private readonly send: (message: Record<string, unknown>) => void;
  private readonly deviceUdid: () => string | null;
  private readonly binPath: string;
  private readonly sudo: string;
  private readonly roleUser: string;
  private readonly buildsRoot: string;
  private readonly spawn: RunnerSpawn;
  private readonly run: HostExec;
  private readonly timers: BuildsTimers;
  private readonly platform: string;
  private readonly stagingDir: string;
  private readonly log: (line: string) => void;
  private readonly maxLogLines: number;
  private readonly logFlushMs: number;
  private readonly buildTimeoutMs: number;
  private readonly schemesTimeoutMs: number;
  private readonly uploadTimeoutMs: number;
  private readonly cleanupTimeoutMs: number;
  private readonly uploadLimit: number;

  private active: ActiveBuild | null = null;
  private readonly knownSessions = new Set<string>();
  private readonly uploads = new Map<string, StagedUpload>();
  private readonly uploaded = new Map<string, { uploadId: string; sha256?: string }>();
  private activeUploadId: string | null = null;
  private cleanupChain: Promise<void> = Promise.resolve();

  constructor(opts: BuildsDeps) {
    this.send = opts.send;
    this.deviceUdid = opts.deviceUdid;
    this.binPath = opts.binPath ?? join(homedir(), '.opencloudsim', 'bin', 'opencloudsim');
    this.sudo = opts.sudo ?? 'sudo';
    this.roleUser = opts.roleUser ?? BUILD_ROLE_USER;
    this.buildsRoot = opts.buildsRoot ?? BUILDS_ROOT;
    this.spawn = opts.spawn ?? spawnRunnerProcess;
    this.run = opts.run ?? defaultHostExec;
    this.timers = opts.timers ?? systemTimers;
    this.platform = opts.platform ?? process.platform;
    this.stagingDir = opts.stagingDir ?? defaultStagingDir();
    this.log = opts.log ?? ((line) => console.log('[opencloudsim] ' + line));
    this.maxLogLines = Math.max(1, opts.maxLogLines ?? MAX_LOG_LINES);
    this.logFlushMs = Math.max(1, opts.logFlushMs ?? LOG_FLUSH_MS);
    this.buildTimeoutMs = opts.buildTimeoutMs ?? BUILD_TIMEOUT_MS;
    this.schemesTimeoutMs = opts.schemesTimeoutMs ?? SCHEMES_TIMEOUT_MS;
    this.uploadTimeoutMs = opts.uploadTimeoutMs ?? UPLOAD_TIMEOUT_MS;
    this.cleanupTimeoutMs = opts.cleanupTimeoutMs ?? CLEANUP_TIMEOUT_MS;
    this.uploadLimit = opts.uploadLimitBytes ?? MAX_UPLOAD_BYTES;
  }

  handleMessage(message: Record<string, unknown>): boolean {
    const type = message.type;
    if (type === 'build-schemes') {
      void this.handleSchemes(message);
      return true;
    }
    if (type === 'build-start') {
      void this.handleBuildStart(message);
      return true;
    }
    if (type === 'build-cancel') {
      this.handleCancel(message);
      return true;
    }
    if (type === 'build-cleanup') {
      void this.handleCleanup(message);
      return true;
    }
    if (type === 'upload-begin') {
      this.handleUploadBegin(message);
      return true;
    }
    if (type === 'upload-end') {
      this.handleUploadEnd(message);
      return true;
    }
    return false;
  }

  handleBinary(data: Uint8Array): void {
    if (!data || data.byteLength === 0) return;
    const uploadId = this.activeUploadId;
    if (!uploadId) return;
    const upload = this.uploads.get(uploadId);
    if (!upload || upload.ended || upload.failed) return;
    const frame = parseUploadFrame(data);
    if (!frame) {
      upload.failed = 'invalid upload frame';
      return;
    }
    if (upload.nextSeq === null) {
      if (frame.seq !== 0 && frame.seq !== 1) {
        upload.failed = 'unexpected upload frame sequence';
        return;
      }
      upload.nextSeq = frame.seq + 1;
    } else {
      if (frame.seq !== upload.nextSeq) {
        upload.failed = 'upload frames were lost or out of order';
        return;
      }
      upload.nextSeq++;
    }
    upload.bytes += frame.data.byteLength;
    if (upload.bytes > this.uploadLimit) {
      upload.failed = 'upload exceeds the ' + formatLimit(this.uploadLimit) + ' limit';
      return;
    }
    if (upload.bytes > upload.expectedSize) {
      upload.failed = 'upload is larger than the declared size';
      return;
    }
    const chunk = Buffer.from(frame.data);
    upload.writes = upload.writes
      .then(async () => {
        if (upload.failed) return;
        if (!upload.handle) throw new Error('upload storage is not ready');
        upload.hash.update(chunk);
        await upload.handle.write(chunk);
      })
      .catch((error) => {
        upload.failed = errorMessage(error);
      });
  }

  handleRenterDisconnected(): Promise<void> {
    return this.enqueueCleanup(async () => {
      const active = this.active;
      if (active) {
        this.cancelActive(active);
        await active.done;
      }
      const sessions = [...this.knownSessions];
      this.knownSessions.clear();
      this.uploaded.clear();
      await this.removeAllUploads();
      if (this.platform !== 'darwin') return;
      for (const sessionId of sessions) {
        let workspace: string;
        try {
          workspace = this.workspaceFor(sessionId);
        } catch {
          continue;
        }
        await this.cleanupWorkspace(workspace);
      }
    });
  }

  dispose(): Promise<void> {
    return this.handleRenterDisconnected();
  }

  private workspaceFor(sessionId: string): string {
    if (
      typeof sessionId !== 'string' ||
      !/^[A-Za-z0-9._-]{1,100}$/.test(sessionId) ||
      sessionId === '.' ||
      sessionId === '..'
    ) {
      throw new Error('invalid session id');
    }
    return join(this.buildsRoot, sessionId);
  }

  private rememberSession(sessionId: string): void {
    this.knownSessions.add(sessionId);
  }

  private enqueueCleanup(task: () => Promise<void>): Promise<void> {
    const next = this.cleanupChain.then(task, task);
    this.cleanupChain = next.catch(() => {});
    return next;
  }

  private async handleSchemes(message: Record<string, unknown>): Promise<void> {
    const requestId = typeof message.requestId === 'string' ? message.requestId : '';
    const sessionId = typeof message.sessionId === 'string' ? message.sessionId : '';
    const sendError = (error: string, unavailable?: string) => {
      if (unavailable) this.send({ type: 'build-unavailable', reason: unavailable });
      this.send({ type: 'build-schemes-result', requestId, error });
    };
    if (this.platform !== 'darwin') {
      const reason = 'builds are only available on macOS hosts';
      sendError(reason, reason);
      return;
    }
    let workspace = '';
    let source: BuildSourceJob = { kind: 'zip' };
    let token: string | undefined;
    try {
      workspace = this.workspaceFor(sessionId);
      const parsed = parseSource(message.source);
      token = parsed.kind === 'git' ? parsed.token : undefined;
      this.rememberSession(sessionId);
      if (parsed.kind === 'zip') {
        await this.ensureUploaded(workspace, sessionId, parsed.uploadId);
        source = { kind: 'zip' };
      } else {
        source = {
          kind: 'git',
          url: parsed.url,
          ...(parsed.branch ? { branch: parsed.branch } : {}),
          ...(parsed.token ? { token: parsed.token } : {}),
        };
      }
    } catch (error) {
      if (error instanceof BuildUnavailableError) {
        sendError(error.message, error.message);
        return;
      }
      sendError(redactSecrets(errorMessage(error), [token]));
      return;
    }
    const job: BuildJob = {
      op: 'schemes',
      workspace,
      source,
      simulatorUdid: this.deviceUdid() ?? '',
      timeoutMs: this.schemesTimeoutMs,
    };
    let unavailable: string | undefined;
    const outcome = await this.runRunner(job, {
      onUnavailable: (reason) => {
        unavailable = reason;
      },
      onLogLine: (line) => this.log(redactSecrets(line, [token])),
    });
    if (unavailable || outcome.unavailable) {
      const reason = (unavailable ?? outcome.unavailable)!;
      sendError(reason, reason);
      return;
    }
    const result = outcome.result;
    if (!result) {
      sendError(
        redactSecrets(
          outcome.error || 'build runner exited with code ' + (outcome.exitCode ?? 'unknown'),
          [token],
        ),
      );
      return;
    }
    if (result.status === 'succeeded') {
      const schemes = Array.isArray(result.schemes)
        ? result.schemes.filter((item): item is string => typeof item === 'string')
        : [];
      this.send({ type: 'build-schemes-result', requestId, schemes });
      return;
    }
    const detail = result.message || result.errors?.[0]?.message || 'could not list schemes';
    sendError(redactSecrets(detail, [token]));
  }

  private async handleBuildStart(message: Record<string, unknown>): Promise<void> {
    const buildId = typeof message.buildId === 'string' ? message.buildId : '';
    if (!buildId) return;
    const sessionId = typeof message.sessionId === 'string' ? message.sessionId : '';
    const failNow = (text: string, unavailable?: string) => {
      if (unavailable) this.send({ type: 'build-unavailable', reason: unavailable });
      this.send({
        type: 'build-event',
        buildId,
        status: 'failed',
        compiled: 0,
        errors: [],
        message: text,
      });
    };
    if (this.platform !== 'darwin') {
      const reason = 'builds are only available on macOS hosts';
      failNow(reason, reason);
      return;
    }
    let workspace = '';
    let source: ParsedSource;
    let scheme = '';
    try {
      workspace = this.workspaceFor(sessionId);
      source = parseSource(message.source);
      const rawScheme = message.scheme;
      if (
        typeof rawScheme !== 'string' ||
        !rawScheme.trim() ||
        rawScheme !== rawScheme.trim() ||
        rawScheme.startsWith('-') ||
        /[\u0000-\u001f]/.test(rawScheme)
      ) {
        throw new Error('invalid scheme');
      }
      scheme = rawScheme;
    } catch (error) {
      failNow(errorMessage(error));
      return;
    }
    const udid = this.deviceUdid();
    if (!udid) {
      failNow('the simulator is not running');
      return;
    }
    const token = source.kind === 'git' ? source.token : undefined;
    let resolveDone!: () => void;
    const done = new Promise<void>((resolvePromise) => {
      resolveDone = resolvePromise;
    });
    const active: ActiveBuild = {
      buildId,
      sessionId,
      workspace,
      scheme,
      status: 'fetching',
      compiled: 0,
      lastCompiledSent: 0,
      errors: [],
      pendingLogs: [],
      logTimer: null,
      controller: new AbortController(),
      cancelled: false,
      finished: false,
      redact: (text) => redactSecrets(text, [token]),
      done,
      resolveDone,
      token,
    };
    this.rememberSession(sessionId);
    const previous = this.active;
    this.active = active;
    this.send({ type: 'build-event', buildId, status: 'fetching', compiled: 0 });
    try {
      if (previous) {
        this.cancelActive(previous);
        await previous.done;
      }
      if (active.cancelled) throw new CancelledError();
      let jobSource: BuildSourceJob;
      if (source.kind === 'zip') {
        await this.ensureUploaded(workspace, sessionId, source.uploadId, active);
        jobSource = { kind: 'zip' };
      } else {
        jobSource = {
          kind: 'git',
          url: source.url,
          ...(source.branch ? { branch: source.branch } : {}),
          ...(source.token ? { token: source.token } : {}),
        };
      }
      if (active.cancelled) throw new CancelledError();
      const job: BuildJob = {
        op: 'build',
        workspace,
        source: jobSource,
        scheme,
        simulatorUdid: udid,
        timeoutMs: this.buildTimeoutMs,
      };
      const outcome = await this.runRunner(job, {
        signal: active.controller.signal,
        onEvent: (event) => this.onRunnerEvent(active, event),
        onLogLine: (line) => this.pushLog(active, active.redact(line)),
        onUnavailable: (reason) => {
          active.unavailable = reason;
        },
        onResult: (result) => {
          active.runnerResult = result;
        },
      });
      if (active.cancelled || active.controller.signal.aborted) throw new CancelledError();
      if (outcome.unavailable || active.unavailable) {
        throw new BuildUnavailableError((outcome.unavailable ?? active.unavailable)!);
      }
      const result = outcome.result ?? active.runnerResult ?? null;
      if (!result) {
        throw new Error(
          outcome.error || 'build runner exited with code ' + (outcome.exitCode ?? 'unknown'),
        );
      }
      if (typeof result.compiled === 'number' && Number.isFinite(result.compiled)) {
        active.compiled = result.compiled;
      }
      if (result.status === 'cancelled') throw new CancelledError();
      if (result.status !== 'succeeded') {
        const errors = Array.isArray(result.errors)
          ? result.errors.slice(0, 50).map((item) => ({
              file: String(item.file ?? ''),
              line: Number(item.line) || 0,
              column: Number(item.column) || 0,
              message: active.redact(String(item.message ?? '')),
            }))
          : [];
        active.errors = errors;
        const detail = result.message || errors[0]?.message || 'build failed';
        await this.finishActive(active, 'failed', {
          message: active.redact(detail),
          errors,
        });
        return;
      }
      const appPath = typeof result.appPath === 'string' ? result.appPath : '';
      const wsResolved = resolve(workspace);
      const appResolved = resolve(appPath);
      if (!appPath || !appResolved.startsWith(wsResolved + sep) || !appPath.endsWith('.app')) {
        throw new Error('the built .app was not found in the workspace');
      }
      active.errors = [];
      this.setActiveStatus(active, 'installing');
      this.flushLogs(active);
      const install = await this.runHost(['xcrun', 'simctl', 'install', udid, appPath], 120_000);
      if (active.cancelled) throw new CancelledError();
      if (install.code !== 0) {
        throw new Error(active.redact(install.stderr.trim() || install.stdout.trim() || 'simctl install failed'));
      }
      const plist = await this.runHost(
        ['plutil', '-extract', 'CFBundleIdentifier', 'raw', '-o', '-', join(appPath, 'Info.plist')],
        10_000,
      );
      if (active.cancelled) throw new CancelledError();
      const bundleId = plist.stdout.trim();
      if (plist.code !== 0 || !/^[A-Za-z0-9_.-]+$/.test(bundleId)) {
        throw new Error(
          active.redact(plist.stderr.trim() || 'could not read CFBundleIdentifier from the built app'),
        );
      }
      this.setActiveStatus(active, 'launching');
      const launch = await this.runHost(['xcrun', 'simctl', 'launch', udid, bundleId], 30_000);
      if (active.cancelled) throw new CancelledError();
      if (launch.code !== 0) {
        throw new Error(active.redact(launch.stderr.trim() || launch.stdout.trim() || 'simctl launch failed'));
      }
      await this.finishActive(active, 'succeeded', { bundleId });
    } catch (error) {
      if (error instanceof CancelledError || active.cancelled || active.controller.signal.aborted) {
        await this.finishActive(active, 'cancelled', { message: 'build cancelled' });
      } else if (error instanceof BuildUnavailableError) {
        active.unavailable = error.message;
        await this.finishActive(active, 'failed', { message: active.redact(error.message) });
      } else {
        await this.finishActive(active, 'failed', { message: active.redact(errorMessage(error)) });
      }
    }
  }

  private handleCancel(message: Record<string, unknown>): void {
    const buildId = typeof message.buildId === 'string' ? message.buildId : '';
    if (!this.active || this.active.buildId !== buildId) return;
    this.cancelActive(this.active);
  }

  private cancelActive(active: ActiveBuild): void {
    if (active.finished) return;
    active.cancelled = true;
    try {
      active.controller.abort();
    } catch {}
  }

  private onRunnerEvent(active: ActiveBuild, event: Exclude<RunnerEvent, RunnerResult>): void {
    if (active.finished) return;
    if (event.event === 'stage') {
      this.setActiveStatus(active, event.stage);
    } else if (event.event === 'log') {
      this.pushLog(active, active.redact(event.line));
    } else if (event.event === 'compiled' && typeof event.count === 'number' && Number.isFinite(event.count)) {
      active.compiled = event.count;
      this.scheduleLogFlush(active);
    }
  }

  private setActiveStatus(active: ActiveBuild, status: BuildStatus): void {
    if (active.finished || active.status === status) return;
    active.status = status;
    active.lastCompiledSent = active.compiled;
    this.send({
      type: 'build-event',
      buildId: active.buildId,
      status,
      compiled: active.compiled,
    });
  }

  private pushLog(active: ActiveBuild, line: string): void {
    if (active.finished) return;
    active.pendingLogs.push(line);
    if (active.pendingLogs.length >= this.maxLogLines) {
      this.flushLogs(active);
      return;
    }
    this.scheduleLogFlush(active);
  }

  private scheduleLogFlush(active: ActiveBuild): void {
    if (active.logTimer !== null || active.finished) return;
    active.logTimer = this.timers.setTimeout(() => {
      active.logTimer = null;
      this.flushLogs(active);
    }, this.logFlushMs);
  }

  private flushLogs(active: ActiveBuild): void {
    if (active.logTimer !== null) {
      this.timers.clearTimeout(active.logTimer);
      active.logTimer = null;
    }
    let sentAny = false;
    while (active.pendingLogs.length > 0) {
      const chunk = active.pendingLogs.splice(0, this.maxLogLines);
      this.send({
        type: 'build-event',
        buildId: active.buildId,
        status: active.status,
        compiled: active.compiled,
        log: chunk,
      });
      sentAny = true;
    }
    if (!sentAny && active.compiled !== active.lastCompiledSent) {
      this.send({
        type: 'build-event',
        buildId: active.buildId,
        status: active.status,
        compiled: active.compiled,
      });
      sentAny = true;
    }
    active.lastCompiledSent = active.compiled;
  }

  private async finishActive(
    active: ActiveBuild,
    status: BuildStatus,
    extra: { message?: string; errors?: BuildDiagnostic[]; bundleId?: string } = {},
  ): Promise<void> {
    if (active.finished) return;
    this.flushLogs(active);
    active.finished = true;
    if (this.active === active) this.active = null;
    if (active.unavailable) {
      this.send({ type: 'build-unavailable', reason: active.unavailable });
    }
    const event: Record<string, unknown> = {
      type: 'build-event',
      buildId: active.buildId,
      status,
      compiled: active.compiled,
      errors: extra.errors ?? active.errors,
    };
    if (extra.message !== undefined) event.message = extra.message;
    if (extra.bundleId !== undefined) event.bundleId = extra.bundleId;
    this.send(event);
    active.resolveDone();
  }

  private runHost(cmd: string[], timeoutMs: number): Promise<HostExecResult> {
    return this.run(cmd, timeoutMs);
  }

  private runRunner(
    job: BuildJob,
    opts: {
      signal?: AbortSignal;
      stdinFile?: string;
      onEvent?: (event: Exclude<RunnerEvent, RunnerResult>) => void;
      onResult?: (result: RunnerResult) => void;
      onLogLine?: (line: string) => void;
      onUnavailable?: (reason: string) => void;
    } = {},
  ): Promise<RunnerOutcome> {
    if (opts.signal?.aborted) {
      return Promise.resolve({ result: null, exitCode: null, stderr: [], aborted: true });
    }
    return new Promise((resolveOutcome) => {
      const stderr: string[] = [];
      let result: RunnerResult | null = null;
      let settled = false;
      let proc: RunnerHandle | null = null;
      let killTimer: unknown = null;
      const onAbort = () => {
        if (!proc) return;
        try {
          proc.kill('SIGTERM');
        } catch {}
        if (killTimer === null) {
          killTimer = this.timers.setTimeout(() => {
            killTimer = null;
            try {
              proc?.kill('SIGKILL');
            } catch {}
          }, KILL_GRACE_MS);
        }
      };
      const cleanup = () => {
        if (killTimer !== null) {
          this.timers.clearTimeout(killTimer);
          killTimer = null;
        }
        opts.signal?.removeEventListener('abort', onAbort);
      };
      const cmd = runnerCommand({
        binPath: this.binPath,
        sudo: this.sudo,
        roleUser: this.roleUser,
        job,
      });
      try {
        proc = this.spawn({
          cmd,
          onStdoutLine: (line) => {
            if (!line.trim()) return;
            let parsed: unknown;
            try {
              parsed = JSON.parse(line);
            } catch {
              opts.onLogLine?.(line);
              return;
            }
            const event = parsed as { event?: unknown };
            if (!parsed || typeof parsed !== 'object' || typeof event.event !== 'string') {
              opts.onLogLine?.(line);
              return;
            }
            if (event.event === 'result') {
              result = parsed as RunnerResult;
              opts.onResult?.(result);
            } else {
              opts.onEvent?.(parsed as Exclude<RunnerEvent, RunnerResult>);
            }
          },
          onStderrLine: (line) => {
            if (!line.trim()) return;
            stderr.push(line);
            if (stderr.length > 50) stderr.shift();
            opts.onLogLine?.(line);
          },
          onExit: (exit) => {
            if (settled) return;
            settled = true;
            cleanup();
            let unavailable: string | undefined;
            if (!result) {
              unavailable =
                unavailableReason(stderr.join('\n')) ??
                (exit.error ? unavailableReason(errorMessage(exit.error)) : null) ??
                undefined;
            }
            if (unavailable) opts.onUnavailable?.(unavailable);
            resolveOutcome({
              result,
              exitCode: exit.code,
              exitSignal: exit.signal ?? null,
              error: exit.error ? errorMessage(exit.error) : undefined,
              unavailable,
              stderr,
            });
          },
        });
      } catch (error) {
        const message = errorMessage(error);
        const unavailable = unavailableReason(message) ?? undefined;
        if (unavailable) opts.onUnavailable?.(unavailable);
        resolveOutcome({ result: null, exitCode: null, error: message, unavailable, stderr: [] });
        return;
      }
      if (opts.signal) {
        if (opts.signal.aborted) onAbort();
        else opts.signal.addEventListener('abort', onAbort, { once: true });
      }
      if (opts.stdinFile) {
        const stdinFile = opts.stdinFile;
        void (async () => {
          try {
            const stream = createReadStream(stdinFile);
            for await (const chunk of stream) {
              if (settled) break;
              const data = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
              const ok = proc!.writeStdin(data);
              if (ok === false && proc!.waitDrain) await proc!.waitDrain();
            }
            proc?.endStdin();
          } catch (error) {
            stderr.push('stdin: ' + errorMessage(error));
            try {
              proc?.endStdin();
            } catch {}
            try {
              proc?.kill('SIGTERM');
            } catch {}
          }
        })();
      }
    });
  }

  private handleUploadBegin(message: Record<string, unknown>): void {
    const uploadId = typeof message.uploadId === 'string' ? message.uploadId : '';
    if (!/^[A-Za-z0-9._-]{1,100}$/.test(uploadId)) {
      this.log('build upload ignored: invalid upload id');
      return;
    }
    const existing = this.uploads.get(uploadId);
    if (existing) void this.removeUpload(existing);
    const sessionId =
      typeof message.sessionId === 'string' && /^[A-Za-z0-9._-]{1,100}$/.test(message.sessionId)
        ? message.sessionId
        : undefined;
    const size =
      typeof message.size === 'number' && Number.isFinite(message.size) ? Math.floor(message.size) : -1;
    let resolveDone!: () => void;
    const done = new Promise<void>((resolvePromise) => {
      resolveDone = resolvePromise;
    });
    const upload: StagedUpload = {
      uploadId,
      sessionId,
      path: join(this.stagingDir, uploadId + '.zip'),
      name: typeof message.name === 'string' ? message.name.slice(0, 200) : 'upload.zip',
      expectedSize: size,
      bytes: 0,
      nextSeq: null,
      hash: createHash('sha256'),
      handle: null,
      failed: null,
      ended: false,
      sha256: null,
      writes: Promise.resolve(),
      done,
      resolveDone,
    };
    if (size < 0) upload.failed = 'upload size is missing or invalid';
    else if (size > this.uploadLimit) {
      upload.failed = 'upload exceeds the ' + formatLimit(this.uploadLimit) + ' limit';
    }
    if (upload.failed) {
      upload.ended = true;
      upload.resolveDone();
    } else {
      upload.writes = (async () => {
        await mkdir(this.stagingDir, { recursive: true });
        upload.handle = await open(upload.path, 'w', 0o600);
      })().catch((error) => {
        upload.failed = errorMessage(error);
      });
    }
    this.uploads.set(uploadId, upload);
    this.activeUploadId = uploadId;
  }

  private handleUploadEnd(message: Record<string, unknown>): void {
    const uploadId = typeof message.uploadId === 'string' ? message.uploadId : '';
    const upload = this.uploads.get(uploadId);
    if (!upload || upload.ended) return;
    upload.ended = true;
    if (this.activeUploadId === uploadId) this.activeUploadId = null;
    let expectedSha: string | null = null;
    let shaInvalid = false;
    if (message.sha256 !== undefined && message.sha256 !== null && message.sha256 !== '') {
      if (typeof message.sha256 !== 'string' || !/^[0-9a-fA-F]{64}$/.test(message.sha256.trim())) {
        shaInvalid = true;
      } else {
        expectedSha = message.sha256.trim().toLowerCase();
      }
    }
    upload.writes = upload.writes
      .then(async () => {
        if (upload.handle) {
          await upload.handle.close();
          upload.handle = null;
        }
        if (upload.failed) throw new Error(upload.failed);
        if (shaInvalid) throw new Error('invalid upload checksum');
        if (upload.bytes !== upload.expectedSize) {
          throw new Error(
            'upload size mismatch (expected ' + upload.expectedSize + ' bytes, got ' + upload.bytes + ')',
          );
        }
        const digest = upload.hash.digest('hex');
        if (expectedSha && expectedSha !== digest) throw new Error('upload checksum mismatch');
        upload.sha256 = digest;
      })
      .catch(async (error) => {
        upload.failed = errorMessage(error);
        if (upload.handle) {
          await upload.handle.close().catch(() => {});
          upload.handle = null;
        }
        await rm(upload.path, { force: true }).catch(() => {});
      })
      .finally(() => {
        upload.resolveDone();
      });
  }

  private async ensureUploaded(
    workspace: string,
    sessionId: string,
    uploadId: string,
    active?: ActiveBuild,
  ): Promise<void> {
    const upload = this.uploads.get(uploadId);
    if (!upload) throw new Error('uploaded zip was not found for this session');
    if (upload.sessionId && upload.sessionId !== sessionId) {
      throw new Error('upload belongs to a different session');
    }
    if (upload.failed) throw new Error(upload.failed);
    if (!upload.ended) throw new Error('upload has not finished');
    await upload.done;
    if (upload.failed) throw new Error(upload.failed);
    upload.sessionId = sessionId;
    const cached = this.uploaded.get(workspace);
    if (cached && cached.uploadId === uploadId && cached.sha256 === upload.sha256) return;
    let unavailable: string | undefined;
    const outcome = await this.runRunner(
      {
        op: 'upload',
        workspace,
        timeoutMs: this.uploadTimeoutMs,
        ...(upload.sha256 ? { sha256: upload.sha256 } : {}),
        maxBytes: this.uploadLimit,
      },
      {
        signal: active?.controller.signal,
        stdinFile: upload.path,
        onUnavailable: (reason) => {
          unavailable = reason;
        },
        onLogLine: (line) => this.log(redactSecrets(line, [active?.token])),
      },
    );
    if (unavailable || outcome.unavailable) {
      throw new BuildUnavailableError((unavailable ?? outcome.unavailable)!);
    }
    if (!outcome.result || outcome.result.status !== 'succeeded') {
      throw new Error(outcome.result?.message || outcome.error || 'uploading the zip to the workspace failed');
    }
    this.uploaded.set(workspace, { uploadId, sha256: upload.sha256 ?? undefined });
  }

  private async handleCleanup(message: Record<string, unknown>): Promise<void> {
    const sessionId = typeof message.sessionId === 'string' ? message.sessionId : '';
    await this.enqueueCleanup(async () => {
      let workspace: string;
      try {
        workspace = this.workspaceFor(sessionId);
      } catch {
        return;
      }
      const active = this.active;
      if (active && active.sessionId === sessionId) {
        this.cancelActive(active);
        await active.done;
      }
      this.knownSessions.delete(sessionId);
      this.uploaded.delete(workspace);
      await this.removeUploadsForSession(sessionId);
      if (this.platform !== 'darwin') return;
      await this.cleanupWorkspace(workspace);
    });
  }

  private async cleanupWorkspace(workspace: string): Promise<void> {
    const outcome = await this.runRunner({ op: 'cleanup', workspace, timeoutMs: this.cleanupTimeoutMs });
    if (outcome.unavailable) {
      this.log('build cleanup unavailable: ' + outcome.unavailable);
      return;
    }
    if (!outcome.result || outcome.result.status !== 'succeeded') {
      this.log(
        'build cleanup failed: ' +
          (outcome.result?.message || outcome.error || 'unknown error'),
      );
    }
  }

  private async removeUploadsForSession(sessionId: string): Promise<void> {
    for (const [id, upload] of [...this.uploads]) {
      if (upload.sessionId === sessionId || upload.sessionId === undefined) {
        this.uploads.delete(id);
        if (this.activeUploadId === id) this.activeUploadId = null;
        await this.removeUpload(upload);
      }
    }
  }

  private async removeAllUploads(): Promise<void> {
    for (const [id, upload] of [...this.uploads]) {
      this.uploads.delete(id);
      if (this.activeUploadId === id) this.activeUploadId = null;
      await this.removeUpload(upload);
    }
  }

  private async removeUpload(upload: StagedUpload): Promise<void> {
    await upload.writes.catch(() => {});
    if (upload.handle) {
      await upload.handle.close().catch(() => {});
      upload.handle = null;
    }
    await rm(upload.path, { force: true }).catch(() => {});
    upload.resolveDone();
  }
}
