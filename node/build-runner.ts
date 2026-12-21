// Hidden build runner executed as the _ocsbuild role account:
// opencloudsim build-runner <base64 json job>. Prints one JSON event per line on stdout.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmod,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  rm,
  stat,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve, sep } from 'node:path';

export const BUILDS_ROOT = '/Users/Shared/OpenCloudSim/builds';
export const DEFAULT_TIMEOUT_MS = 30 * 60 * 1000;
export const MAX_UPLOAD_BYTES = 100 * 1024 * 1024;
export const MAX_UNPACKED_BYTES = 512 * 1024 * 1024;
export const MAX_ZIP_ENTRIES = 20_000;
export const MAX_ERRORS = 50;
export const GIT_TOKEN_ENV = 'OCS_GIT_TOKEN';
export const ASKPASS_FILE = '.ocs-git-askpass.sh';

export type BuildStage = 'fetching' | 'listing' | 'building';
export type RunnerStatus = 'succeeded' | 'failed' | 'cancelled';

export interface BuildDiagnostic {
  file: string;
  line: number;
  column: number;
  message: string;
}

export type BuildSourceJob =
  | { kind: 'git'; url: string; branch?: string; token?: string }
  | { kind: 'zip'; uploadId?: string };

export type BuildJob =
  | {
      op: 'schemes';
      workspace: string;
      source: BuildSourceJob;
      simulatorUdid?: string;
      timeoutMs?: number;
    }
  | {
      op: 'build';
      workspace: string;
      source: BuildSourceJob;
      scheme: string;
      simulatorUdid: string;
      timeoutMs?: number;
    }
  | { op: 'upload'; workspace: string; timeoutMs?: number; sha256?: string; maxBytes?: number }
  | { op: 'cleanup'; workspace: string; timeoutMs?: number };

export type RunnerEvent =
  | { event: 'stage'; stage: BuildStage }
  | { event: 'log'; line: string }
  | { event: 'compiled'; count: number }
  | {
      event: 'result';
      status: RunnerStatus;
      compiled: number;
      errors: BuildDiagnostic[];
      message?: string;
      schemes?: string[];
      appPath?: string;
      bytes?: number;
      sha256?: string;
    };

export interface RunOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  signal?: AbortSignal;
  onLine?: (line: string) => void;
}

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
  timedOut?: boolean;
  aborted?: boolean;
}

export type RunnerExec = (cmd: string[], opts?: RunOptions) => Promise<RunResult>;

export interface RunnerDeps {
  write?: (chunk: string) => void;
  run?: RunnerExec;
  stdin?: AsyncIterable<Uint8Array | string> | Uint8Array;
  buildsRoot?: string;
  env?: NodeJS.ProcessEnv;
  registerSignals?: boolean;
  signal?: AbortSignal;
  now?: () => number;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

class CancelledError extends Error {}
class TimedOutError extends Error {}

export function workspaceInside(workspace: string, root: string): boolean {
  if (typeof workspace !== 'string' || typeof root !== 'string' || !workspace || !root) return false;
  if (workspace.includes('\0') || root.includes('\0')) return false;
  if (!isAbsolute(workspace) || !isAbsolute(root)) return false;
  const ws = resolve(workspace);
  const r = resolve(root);
  if (!ws.startsWith(r + sep)) return false;
  const rel = ws.slice(r.length + 1);
  if (!rel || rel.includes(sep) || rel.includes('/') || rel.includes('\\')) return false;
  return /^[A-Za-z0-9._-]+$/.test(rel) && rel !== '.' && rel !== '..';
}

export function encodeJob(job: BuildJob): string {
  return Buffer.from(JSON.stringify(job), 'utf8').toString('base64');
}

function validateSource(raw: unknown): BuildSourceJob {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('missing build source');
  const src = raw as Record<string, unknown>;
  if (src.kind === 'zip') {
    if (src.uploadId !== undefined && typeof src.uploadId !== 'string') throw new Error('invalid upload id');
    return src.uploadId !== undefined
      ? { kind: 'zip', uploadId: src.uploadId }
      : { kind: 'zip' };
  }
  if (src.kind === 'git') {
    if (typeof src.url !== 'string') throw new Error('invalid git url');
    const url = src.url.trim();
    if (!url || url.startsWith('-') || /[\s\u0000-\u001f]/.test(url)) throw new Error('invalid git url');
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
        !src.branch.trim() ||
        src.branch !== src.branch.trim() ||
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
      ...(branch !== undefined ? { branch } : {}),
      ...(token !== undefined ? { token } : {}),
    };
  }
  throw new Error('unsupported build source');
}

function validateScheme(raw: unknown): string {
  if (
    typeof raw !== 'string' ||
    !raw.trim() ||
    raw !== raw.trim() ||
    raw.startsWith('-') ||
    /[\u0000-\u001f]/.test(raw)
  ) {
    throw new Error('invalid scheme');
  }
  return raw;
}

export function validateJob(value: unknown, buildsRoot: string = BUILDS_ROOT): BuildJob {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('build job must be an object');
  const job = value as Record<string, unknown>;
  const op = job.op;
  if (op !== 'schemes' && op !== 'build' && op !== 'upload' && op !== 'cleanup') {
    throw new Error('unsupported build job operation');
  }
  const workspace = typeof job.workspace === 'string' ? job.workspace : '';
  if (!workspaceInside(workspace, buildsRoot)) throw new Error('workspace is outside the builds directory');
  let timeoutMs: number | undefined;
  if (job.timeoutMs !== undefined) {
    if (typeof job.timeoutMs !== 'number' || !Number.isFinite(job.timeoutMs) || job.timeoutMs <= 0) {
      throw new Error('invalid timeout');
    }
    timeoutMs = Math.floor(job.timeoutMs);
  }
  const withTimeout = timeoutMs !== undefined ? { timeoutMs } : {};
  if (op === 'cleanup') return { op, workspace, ...withTimeout };
  if (op === 'upload') {
    let sha256: string | undefined;
    if (job.sha256 !== undefined) {
      if (typeof job.sha256 !== 'string' || !/^[0-9a-fA-F]{64}$/.test(job.sha256)) {
        throw new Error('invalid upload checksum');
      }
      sha256 = job.sha256.toLowerCase();
    }
    let maxBytes: number | undefined;
    if (job.maxBytes !== undefined) {
      if (
        typeof job.maxBytes !== 'number' ||
        !Number.isInteger(job.maxBytes) ||
        job.maxBytes <= 0 ||
        job.maxBytes > MAX_UPLOAD_BYTES
      ) {
        throw new Error('invalid upload size limit');
      }
      maxBytes = job.maxBytes;
    }
    return {
      op,
      workspace,
      ...withTimeout,
      ...(sha256 !== undefined ? { sha256 } : {}),
      ...(maxBytes !== undefined ? { maxBytes } : {}),
    };
  }
  const source = validateSource(job.source);
  if (op === 'schemes') {
    let simulatorUdid: string | undefined;
    if (job.simulatorUdid !== undefined) {
      if (typeof job.simulatorUdid !== 'string') throw new Error('invalid simulator udid');
      simulatorUdid = job.simulatorUdid;
    }
    return {
      op,
      workspace,
      source,
      ...(simulatorUdid !== undefined ? { simulatorUdid } : {}),
      ...withTimeout,
    };
  }
  const scheme = validateScheme(job.scheme);
  const simulatorUdid = typeof job.simulatorUdid === 'string' ? job.simulatorUdid : '';
  if (!/^[A-Za-z0-9-]+$/.test(simulatorUdid)) throw new Error('invalid simulator udid');
  return { op: 'build', workspace, source, scheme, simulatorUdid, ...withTimeout };
}

export function parseBuildJob(encoded: string, buildsRoot: string = BUILDS_ROOT): BuildJob {
  if (typeof encoded !== 'string' || !encoded.trim()) throw new Error('missing build job');
  let value: unknown;
  try {
    value = JSON.parse(Buffer.from(encoded, 'base64').toString('utf8'));
  } catch {
    throw new Error('build job is not valid base64 JSON');
  }
  return validateJob(value, buildsRoot);
}

export function redactSecrets(text: string, secrets: Array<string | null | undefined>): string {
  let out = text;
  for (const secret of secrets) {
    if (!secret) continue;
    out = out.split(secret).join('***');
    const encoded = encodeURIComponent(secret);
    if (encoded !== secret) out = out.split(encoded).join('***');
  }
  return out;
}

function redactValue<T>(value: T, token?: string): T {
  if (!token) return value;
  if (typeof value === 'string') return redactSecrets(value, [token]) as unknown as T;
  if (Array.isArray(value)) return value.map((item) => redactValue(item, token)) as unknown as T;
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      out[key] = redactValue(item, token);
    }
    return out as T;
  }
  return value;
}

const COMPILE_RE = /^\s*(?:CompileSwift|SwiftCompile|CompileC)\s/;
const PATH_ERROR_COL_RE = /^(.*?):(\d+):(\d+):\s*(?:fatal\s+)?error:\s*(.+)$/;
const PATH_ERROR_LINE_RE = /^(.*?):(\d+):\s*(?:fatal\s+)?error:\s*(.+)$/;
const LD_RE = /^\s*ld:\s+(.+)$/;

function stageForLine(line: string): BuildStage | null {
  if (/^\s*(?:Fetching\s|Cloning\s|Resolve Package Graph|Resolved source packages)/.test(line)) return 'fetching';
  if (
    COMPILE_RE.test(line) ||
    /^\s*(?:Prepare build|Build description|Building targets|CreateBuildDirectory|WriteAuxiliaryFile|SwiftDriver|SwiftEmitModule|Ld\s|PhaseScriptExecution|ProcessInfoPlistFile|CpResource|Copy)/.test(
      line,
    )
  ) {
    return 'building';
  }
  return null;
}

function parseErrorLine(line: string): BuildDiagnostic | null {
  const col = PATH_ERROR_COL_RE.exec(line);
  if (col) {
    return {
      file: col[1]!.trim(),
      line: Number(col[2]),
      column: Number(col[3]),
      message: col[4]!.trim(),
    };
  }
  const noCol = PATH_ERROR_LINE_RE.exec(line);
  if (noCol) {
    return {
      file: noCol[1]!.trim(),
      line: Number(noCol[2]),
      column: 0,
      message: noCol[3]!.trim(),
    };
  }
  const ld = LD_RE.exec(line);
  if (ld) {
    if (/^ld:\s*warning:/i.test(line.trim())) return null;
    return { file: '', line: 0, column: 0, message: line.trim() };
  }
  if (line.includes('error:')) {
    if (/^\s*warning:/.test(line)) return null;
    return { file: '', line: 0, column: 0, message: line.trim() };
  }
  return null;
}

export class XcodeOutputParser {
  compiled = 0;
  readonly errors: BuildDiagnostic[] = [];
  private stage: BuildStage | null = null;
  private readonly seen = new Set<string>();
  private readonly onEvent: ((event: RunnerEvent) => void) | undefined;

  constructor(onEvent?: (event: RunnerEvent) => void) {
    this.onEvent = onEvent;
  }

  feedLine(raw: string): void {
    const line = raw.replace(/\r$/, '');
    if (!line.trim()) return;
    this.onEvent?.({ event: 'log', line });
    const stage = stageForLine(line);
    if (stage && stage !== this.stage) {
      this.stage = stage;
      this.onEvent?.({ event: 'stage', stage });
    }
    if (COMPILE_RE.test(line)) {
      this.compiled++;
      this.onEvent?.({ event: 'compiled', count: this.compiled });
    }
    const diagnostic = parseErrorLine(line);
    if (diagnostic && this.errors.length < MAX_ERRORS) {
      const key = diagnostic.file + '|' + diagnostic.line + '|' + diagnostic.column + '|' + diagnostic.message;
      if (!this.seen.has(key)) {
        this.seen.add(key);
        this.errors.push(diagnostic);
      }
    }
  }
}

export function parseXcodeOutput(output: string | string[]): {
  events: RunnerEvent[];
  compiled: number;
  errors: BuildDiagnostic[];
} {
  const events: RunnerEvent[] = [];
  const parser = new XcodeOutputParser((event) => events.push(event));
  const lines = Array.isArray(output) ? output : output.split('\n');
  for (const line of lines) parser.feedLine(line);
  return { events, compiled: parser.compiled, errors: parser.errors };
}

export function parseXcodeList(text: string): string[] {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) throw new Error('xcodebuild -list did not return JSON');
  let parsed: unknown;
  try {
    parsed = JSON.parse(text.slice(start, end + 1));
  } catch {
    throw new Error('xcodebuild -list did not return valid JSON');
  }
  const root = parsed as Record<string, any>;
  const holder = root?.workspace ?? root?.project ?? root;
  const schemes = holder?.schemes;
  if (!Array.isArray(schemes)) return [];
  const out: string[] = [];
  for (const scheme of schemes) {
    if (typeof scheme === 'string' && scheme.trim() && !out.includes(scheme)) out.push(scheme);
  }
  return out;
}

export function pickProject(candidates: string[]): string | null {
  const projects = candidates
    .map((candidate) => candidate.replace(/\\/g, '/').replace(/^\.\//, ''))
    .filter((candidate) => /\.(xcworkspace|xcodeproj)$/.test(candidate));
  if (projects.length === 0) return null;
  const rank = (value: string) => ({
    kind: value.endsWith('.xcworkspace') ? 0 : 1,
    depth: value.split('/').length,
  });
  projects.sort((a, b) => {
    const ra = rank(a);
    const rb = rank(b);
    return ra.kind - rb.kind || ra.depth - rb.depth || a.localeCompare(b);
  });
  return projects[0]!;
}

async function findXcodeProjects(srcDir: string): Promise<string[]> {
  const found: string[] = [];
  const skip = new Set(['.git', 'node_modules', 'DerivedData', 'Pods', '.build', 'build']);
  async function walk(dir: string, rel: string, depth: number): Promise<void> {
    if (depth > 6) return;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const childRel = rel ? rel + '/' + entry.name : entry.name;
      if (
        entry.name.endsWith('.xcworkspace') ||
        entry.name.endsWith('.xcodeproj')
      ) {
        if (entry.isDirectory()) {
          found.push(childRel);
          continue;
        }
      }
      if (entry.isDirectory() && !skip.has(entry.name) && !entry.name.startsWith('.')) {
        await walk(join(dir, entry.name), childRel, depth + 1);
      }
    }
  }
  await walk(srcDir, '', 1);
  return found;
}

export interface ZipEntry {
  name: string;
  size: number;
  isDirectory: boolean;
}

function validateZipEntryName(raw: string): void {
  if (!raw || raw.includes('\0')) throw new Error('zip contains an invalid entry name');
  const name = raw.replace(/\\/g, '/');
  if (name.startsWith('/') || /^[A-Za-z]:/.test(name)) {
    throw new Error('zip entry has an absolute path: ' + raw);
  }
  for (const part of name.split('/')) {
    if (part === '..') throw new Error('zip entry escapes the workspace: ' + raw);
  }
}

export function inspectZip(
  buffer: Uint8Array,
  opts: { maxUnpackedBytes?: number } = {},
): ZipEntry[] {
  const maxUnpacked = opts.maxUnpackedBytes ?? MAX_UNPACKED_BYTES;
  const len = buffer.byteLength;
  if (len < 22) throw new Error('upload is not a valid zip archive');
  const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  let eocd = -1;
  const min = Math.max(0, len - 22 - 0xffff);
  for (let i = len - 22; i >= min; i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error('upload is not a valid zip archive');
  const disk = view.getUint16(eocd + 4, true);
  const cdDisk = view.getUint16(eocd + 6, true);
  const totalEntries = view.getUint16(eocd + 10, true);
  const cdSize = view.getUint32(eocd + 12, true);
  const cdOffset = view.getUint32(eocd + 16, true);
  if (disk !== 0 || cdDisk !== 0) throw new Error('multi-volume zip archives are not supported');
  if (totalEntries === 0xffff || cdOffset === 0xffffffff || cdSize === 0xffffffff) {
    throw new Error('zip64 archives are not supported');
  }
  if (totalEntries > MAX_ZIP_ENTRIES) throw new Error('zip archive has too many entries');
  if (cdOffset + cdSize > len) throw new Error('upload is not a valid zip archive');
  const decoder = new TextDecoder('utf-8', { fatal: false });
  const entries: ZipEntry[] = [];
  let p = cdOffset;
  let total = 0;
  for (let i = 0; i < totalEntries; i++) {
    if (p + 46 > len || view.getUint32(p, true) !== 0x02014b50) {
      throw new Error('upload is not a valid zip archive');
    }
    const versionMadeBy = view.getUint16(p + 4, true);
    const flags = view.getUint16(p + 8, true);
    const method = view.getUint16(p + 10, true);
    const compressedSize = view.getUint32(p + 20, true);
    const uncompressedSize = view.getUint32(p + 24, true);
    const nameLen = view.getUint16(p + 28, true);
    const extraLen = view.getUint16(p + 30, true);
    const commentLen = view.getUint16(p + 32, true);
    const extAttr = view.getUint32(p + 38, true);
    if (p + 46 + nameLen + extraLen + commentLen > len) {
      throw new Error('upload is not a valid zip archive');
    }
    if (flags & 0x1) throw new Error('encrypted zip entries are not supported');
    if (method !== 0 && method !== 8) throw new Error('unsupported zip compression method');
    if (uncompressedSize === 0xffffffff || compressedSize === 0xffffffff) {
      throw new Error('zip64 archives are not supported');
    }
    const name = decoder.decode(buffer.subarray(p + 46, p + 46 + nameLen));
    validateZipEntryName(name);
    const os = versionMadeBy >> 8;
    const unixMode = (extAttr >>> 16) & 0xffff;
    if (os === 3 && (unixMode & 0o170000) === 0o120000) {
      throw new Error('zip contains a symbolic link: ' + name);
    }
    total += uncompressedSize;
    if (total > maxUnpacked) {
      throw new Error('zip archive expands beyond the ' + formatByteLimit(maxUnpacked) + ' limit');
    }
    entries.push({ name, size: uncompressedSize, isDirectory: name.endsWith('/') });
    p += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

function formatByteLimit(bytes: number): string {
  if (bytes >= 1024 * 1024 && bytes % (1024 * 1024) === 0) return bytes / (1024 * 1024) + ' MB';
  return bytes + ' bytes';
}

export async function locateBuiltApp(productsDir: string): Promise<string | null> {
  let runtimeDirs;
  try {
    runtimeDirs = await readdir(productsDir, { withFileTypes: true });
  } catch {
    return null;
  }
  const candidates: string[] = [];
  for (const runtime of runtimeDirs) {
    if (!runtime.isDirectory() || !runtime.name.endsWith('-iphonesimulator')) continue;
    const dir = join(productsDir, runtime.name);
    let apps;
    try {
      apps = await readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of apps) {
      if (!entry.isDirectory() || entry.isSymbolicLink() || !entry.name.endsWith('.app')) continue;
      candidates.push(join(dir, entry.name));
    }
  }
  if (candidates.length === 0) return null;
  candidates.sort((a, b) => {
    const aTests = /Tests\.app$/.test(a) ? 1 : 0;
    const bTests = /Tests\.app$/.test(b) ? 1 : 0;
    return aTests - bTests || a.localeCompare(b);
  });
  return candidates[0]!;
}

function lastMeaningfulLine(text: string): string {
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  return lines.at(-1) ?? '';
}

function defaultRunnerExec(cmd: string[], opts: RunOptions = {}): Promise<RunResult> {
  return new Promise((resolveResult) => {
    const [file, ...args] = cmd;
    if (!file) {
      resolveResult({ code: -1, stdout: '', stderr: 'empty command' });
      return;
    }
    if (opts.signal?.aborted) {
      resolveResult({ code: -1, stdout: '', stderr: '', aborted: true });
      return;
    }
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(file, args, {
        cwd: opts.cwd,
        env: opts.env,
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
      });
    } catch (error) {
      resolveResult({ code: -1, stdout: '', stderr: errorMessage(error) });
      return;
    }
    let stdout = '';
    let stderr = '';
    let outBuf = '';
    let errBuf = '';
    let settled = false;
    let timedOut = false;
    let aborted = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const killTree = () => {
      const pid = child.pid;
      if (process.platform !== 'win32' && pid) {
        try {
          process.kill(-pid, 'SIGKILL');
        } catch {}
      }
      try {
        child.kill('SIGKILL');
      } catch {}
    };
    const onAbort = () => {
      if (settled) return;
      aborted = true;
      killTree();
    };
    const finish = (code: number) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onAbort);
      if (outBuf) {
        opts.onLine?.(outBuf.replace(/\r$/, ''));
        outBuf = '';
      }
      if (errBuf) {
        opts.onLine?.(errBuf.replace(/\r$/, ''));
        errBuf = '';
      }
      resolveResult({
        code,
        stdout,
        stderr,
        ...(timedOut ? { timedOut: true } : {}),
        ...(aborted ? { aborted: true } : {}),
      });
    };
    const feed = (which: 'out' | 'err', chunk: Buffer | string) => {
      const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      if (which === 'out') stdout += text;
      else stderr += text;
      let buf = (which === 'out' ? outBuf : errBuf) + text;
      let idx = buf.indexOf('\n');
      while (idx >= 0) {
        const line = buf.slice(0, idx).replace(/\r$/, '');
        buf = buf.slice(idx + 1);
        opts.onLine?.(line);
        idx = buf.indexOf('\n');
      }
      if (which === 'out') outBuf = buf;
      else errBuf = buf;
    };
    child.stdout?.on('data', (chunk: Buffer) => feed('out', chunk));
    child.stderr?.on('data', (chunk: Buffer) => feed('err', chunk));
    child.on('error', (error) => {
      if (!stderr) stderr = errorMessage(error);
      finish(-1);
    });
    child.on('close', (code) => finish(code ?? -1));
    if (opts.signal) opts.signal.addEventListener('abort', onAbort, { once: true });
    if (opts.timeoutMs !== undefined) {
      timer = setTimeout(() => {
        if (settled) return;
        timedOut = true;
        killTree();
      }, Math.max(1, opts.timeoutMs));
    }
  });
}

async function nextChunkOrAbort(
  iterator: AsyncIterator<Uint8Array | string>,
  signal: AbortSignal,
): Promise<IteratorResult<Uint8Array | string>> {
  if (signal.aborted) return { done: true, value: undefined } as IteratorResult<Uint8Array | string>;
  return await new Promise<IteratorResult<Uint8Array | string>>((resolveNext, rejectNext) => {
    const onAbort = () => resolveNext({ done: true, value: undefined } as IteratorResult<Uint8Array | string>);
    signal.addEventListener('abort', onAbort, { once: true });
    iterator.next().then(
      (result) => {
        signal.removeEventListener('abort', onAbort);
        resolveNext(result);
      },
      (error) => {
        signal.removeEventListener('abort', onAbort);
        rejectNext(error);
      },
    );
  });
}

async function* iterateStdin(
  input: RunnerDeps['stdin'],
  signal: AbortSignal,
): AsyncGenerator<Uint8Array | string> {
  if (!input) return;
  if (input instanceof Uint8Array) {
    if (!signal.aborted) yield input;
    return;
  }
  const iterator = input[Symbol.asyncIterator]();
  try {
    for (;;) {
      const next = await nextChunkOrAbort(iterator, signal);
      if (next.done) return;
      yield next.value;
    }
  } finally {
    try {
      await iterator.return?.();
    } catch {}
  }
}

export async function runBuildRunner(encodedJob: string, deps: RunnerDeps = {}): Promise<number> {
  const write = deps.write ?? ((chunk: string) => { process.stdout.write(chunk); });
  const root = deps.buildsRoot ?? BUILDS_ROOT;
  const run = deps.run ?? defaultRunnerExec;
  const envBase = deps.env ?? process.env;
  const now = deps.now ?? (() => Date.now());
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  if (deps.signal) {
    if (deps.signal.aborted) controller.abort();
    else deps.signal.addEventListener('abort', onAbort, { once: true });
  }
  const signalCleanups: Array<() => void> = [];
  if (deps.registerSignals !== false) {
    for (const sig of ['SIGTERM', 'SIGINT'] as const) {
      const handler = () => controller.abort();
      process.once(sig, handler);
      signalCleanups.push(() => process.removeListener(sig, handler));
    }
  }
  const cleanupSignals = () => {
    deps.signal?.removeEventListener('abort', onAbort);
    for (const off of signalCleanups) off();
  };

  try {
    let job: BuildJob;
    try {
      job = parseBuildJob(encodedJob, root);
    } catch (error) {
      write(
        JSON.stringify({
          event: 'result',
          status: 'failed',
          compiled: 0,
          errors: [],
          message: errorMessage(error),
        }) + '\n',
      );
      return 1;
    }
    const token =
      job.op === 'schemes' || job.op === 'build'
        ? job.source.kind === 'git'
          ? job.source.token
          : undefined
        : undefined;
    const redact = (text: string) => redactSecrets(text, [token]);
    let lastStage: BuildStage | null = null;
    const emit = (event: RunnerEvent) => {
      if (event.event === 'stage') {
        if (event.stage === lastStage) return;
        lastStage = event.stage;
      }
      write(JSON.stringify(redactValue(event, token)) + '\n');
    };
    const emitLog = (line: string) => emit({ event: 'log', line });
    const emitStage = (stage: BuildStage) => emit({ event: 'stage', stage });
    const workspace = job.workspace;
    const timeoutMs = job.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const deadline = now() + timeoutMs;
    const metrics = { compiled: 0, errors: [] as BuildDiagnostic[] };

    const xcodeEnv = (): NodeJS.ProcessEnv => {
      const env: NodeJS.ProcessEnv = { ...envBase };
      delete env[GIT_TOKEN_ENV];
      env.HOME = workspace;
      env.TMPDIR = join(workspace, 'tmp');
      return env;
    };

    const remaining = () => deadline - now();
    const runLimited = async (
      cmd: string[],
      options: { cwd?: string; env?: NodeJS.ProcessEnv; onLine?: (line: string) => void } = {},
    ): Promise<RunResult> => {
      if (controller.signal.aborted) throw new CancelledError('build cancelled');
      const left = remaining();
      if (left <= 0) throw new TimedOutError('timed out after ' + Math.round(timeoutMs / 1000) + 's');
      const res = await run(cmd, { ...options, timeoutMs: left, signal: controller.signal });
      if (res.aborted || controller.signal.aborted) throw new CancelledError('build cancelled');
      if (res.timedOut) throw new TimedOutError('timed out after ' + Math.round(timeoutMs / 1000) + 's');
      return res;
    };

    const ensureWorkspace = async (): Promise<void> => {
      if (!workspaceInside(workspace, root)) throw new Error('workspace is outside the builds directory');
      let rootStat;
      try {
        rootStat = await stat(root);
      } catch {
        throw new Error('builds directory is missing (run the installer on this Mac)');
      }
      if (!rootStat.isDirectory()) throw new Error('builds directory is missing (run the installer on this Mac)');
      try {
        await mkdir(workspace, { mode: 0o750 });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
      const workspaceStat = await lstat(workspace);
      if (workspaceStat.isSymbolicLink() || !workspaceStat.isDirectory()) {
        throw new Error('workspace is not a directory');
      }
      await chmod(workspace, 0o750);
      await mkdir(join(workspace, 'tmp'), { recursive: true });
    };

    const removeWithin = async (target: string): Promise<void> => {
      const ws = resolve(workspace);
      const resolved = resolve(target);
      if (!resolved.startsWith(ws + sep)) {
        throw new Error('refusing to touch a path outside the workspace');
      }
      let st;
      try {
        st = await lstat(resolved);
      } catch {
        return;
      }
      if (st.isSymbolicLink() || !st.isDirectory()) {
        await rm(resolved, { force: true });
        return;
      }
      await rm(resolved, { recursive: true, force: true });
    };

    const prepareSource = async (source: BuildSourceJob): Promise<string> => {
      emitStage('fetching');
      const srcDir = join(workspace, 'src');
      if (source.kind === 'git') {
        await removeWithin(srcDir);
        const askpassPath = join(workspace, ASKPASS_FILE);
        const script = [
          '#!/bin/sh',
          'case "$1" in',
          '  *Username*) printf \'%s\\n\' "x-access-token" ;;',
          '  *) printf \'%s\\n\' "$' + GIT_TOKEN_ENV + '" ;;',
          'esac',
          '',
        ].join('\n');
        await writeFile(askpassPath, script, { encoding: 'utf8', mode: 0o700 });
        await chmod(askpassPath, 0o700);
        const env = xcodeEnv();
        env.GIT_ASKPASS = askpassPath;
        env.GIT_TERMINAL_PROMPT = '0';
        env[GIT_TOKEN_ENV] = source.token ?? '';
        try {
          const args = ['git', 'clone', '--depth', '1'];
          if (source.branch) args.push('--branch', source.branch);
          args.push('--', source.url, srcDir);
          const res = await runLimited(args, { env, onLine: (line) => emitLog(line) });
          if (res.code !== 0) {
            const detail =
              lastMeaningfulLine(res.stderr) ||
              lastMeaningfulLine(res.stdout) ||
              'exit ' + res.code;
            throw new Error(redact('git clone failed: ' + detail));
          }
        } finally {
          await rm(askpassPath, { force: true }).catch(() => {});
        }
      } else {
        const zipPath = join(workspace, 'upload.zip');
        let buffer: Buffer;
        try {
          buffer = await readFile(zipPath);
        } catch {
          throw new Error('uploaded zip was not found in the workspace');
        }
        if (buffer.byteLength > MAX_UPLOAD_BYTES) throw new Error('upload exceeds the 100 MB limit');
        inspectZip(buffer);
        await removeWithin(srcDir);
        await mkdir(srcDir, { recursive: true });
        const res = await runLimited(['/usr/bin/unzip', '-q', '-o', zipPath, '-d', srcDir], {
          env: xcodeEnv(),
          onLine: (line) => emitLog(line),
        });
        if (res.code !== 0) {
          const detail =
            lastMeaningfulLine(res.stderr) ||
            lastMeaningfulLine(res.stdout) ||
            'exit ' + res.code;
          throw new Error('could not unpack upload: ' + detail);
        }
      }
      return srcDir;
    };

    const findProject = async (srcDir: string): Promise<{ projectAbs: string; flag: string }> => {
      emitStage('listing');
      const candidates = await findXcodeProjects(srcDir);
      const projectRel = pickProject(candidates);
      if (!projectRel) throw new Error('No .xcworkspace or .xcodeproj found in the project');
      const projectAbs = join(srcDir, projectRel);
      const flag = projectAbs.endsWith('.xcworkspace') ? '-workspace' : '-project';
      return { projectAbs, flag };
    };

    const executeSchemes = async (
      schemesJob: Extract<BuildJob, { op: 'schemes' }>,
    ): Promise<RunnerEvent> => {
      await ensureWorkspace();
      const srcDir = await prepareSource(schemesJob.source);
      const { projectAbs, flag } = await findProject(srcDir);
      const parser = new XcodeOutputParser((event) => emit(event));
      const res = await runLimited(['xcodebuild', flag, projectAbs, '-list', '-json'], {
        cwd: dirname(projectAbs),
        env: xcodeEnv(),
        onLine: (line) => {
          parser.feedLine(line);
          metrics.compiled = parser.compiled;
          metrics.errors = parser.errors;
        },
      });
      const combined = [res.stdout, res.stderr].filter(Boolean).join('\n');
      if (res.code !== 0) {
        const fallback = parseXcodeOutput(combined);
        const errors = parser.errors.length > 0 ? parser.errors : fallback.errors;
        const detail =
          errors[0]?.message ||
          lastMeaningfulLine(combined) ||
          'xcodebuild exited with code ' + res.code;
        return {
          event: 'result',
          status: 'failed',
          compiled: parser.compiled,
          errors,
          message: detail,
        };
      }
      let schemes: string[];
      try {
        schemes = parseXcodeList(res.stdout || combined);
      } catch (error) {
        return { event: 'result', status: 'failed', compiled: parser.compiled, errors: [], message: errorMessage(error) };
      }
      if (schemes.length === 0) {
        return { event: 'result', status: 'failed', compiled: parser.compiled, errors: [], message: 'No schemes found in the project' };
      }
      return { event: 'result', status: 'succeeded', compiled: parser.compiled, errors: parser.errors, schemes };
    };

    const executeBuild = async (buildJob: Extract<BuildJob, { op: 'build' }>): Promise<RunnerEvent> => {
      await ensureWorkspace();
      const srcDir = await prepareSource(buildJob.source);
      const { projectAbs, flag } = await findProject(srcDir);
      const derivedData = join(workspace, 'DerivedData');
      const parser = new XcodeOutputParser((event) => emit(event));
      emitStage('building');
      const res = await runLimited(
        [
          'xcodebuild',
          '-scheme',
          buildJob.scheme,
          '-sdk',
          'iphonesimulator',
          '-destination',
          'id=' + buildJob.simulatorUdid,
          '-derivedDataPath',
          derivedData,
          flag,
          projectAbs,
          'CODE_SIGNING_ALLOWED=NO',
          'build',
        ],
        {
          cwd: dirname(projectAbs),
          env: xcodeEnv(),
          onLine: (line) => {
            parser.feedLine(line);
            metrics.compiled = parser.compiled;
            metrics.errors = parser.errors;
          },
        },
      );
      if (res.code !== 0) {
        const combined = [res.stdout, res.stderr].filter(Boolean).join('\n');
        const fallback = parseXcodeOutput(combined);
        const errors = parser.errors.length > 0 ? parser.errors : fallback.errors;
        const detail =
          errors[0]?.message ||
          lastMeaningfulLine(res.stderr) ||
          lastMeaningfulLine(res.stdout) ||
          'xcodebuild exited with code ' + res.code;
        return {
          event: 'result',
          status: 'failed',
          compiled: parser.compiled,
          errors,
          message: detail,
        };
      }
      const appPath = await locateBuiltApp(join(derivedData, 'Build', 'Products'));
      if (!appPath) {
        return {
          event: 'result',
          status: 'failed',
          compiled: parser.compiled,
          errors: parser.errors,
          message: 'built .app was not found in DerivedData',
        };
      }
      return { event: 'result', status: 'succeeded', compiled: parser.compiled, errors: parser.errors, appPath };
    };

    const executeUpload = async (uploadJob: Extract<BuildJob, { op: 'upload' }>): Promise<RunnerEvent> => {
      await ensureWorkspace();
      const zipPath = join(workspace, 'upload.zip');
      const maxBytes = uploadJob.maxBytes ?? MAX_UPLOAD_BYTES;
      const handle = await open(zipPath, 'w', 0o600);
      const hash = createHash('sha256');
      let bytes = 0;
      try {
        for await (const chunk of iterateStdin(deps.stdin, controller.signal)) {
          if (controller.signal.aborted) throw new CancelledError('build cancelled');
          const data = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : Buffer.from(chunk);
          bytes += data.byteLength;
          if (bytes > maxBytes) {
            throw new Error('upload exceeds the ' + formatByteLimit(maxBytes) + ' limit');
          }
          hash.update(data);
          await handle.write(data);
        }
        if (controller.signal.aborted) throw new CancelledError('build cancelled');
        const digest = hash.digest('hex');
        if (uploadJob.sha256 && uploadJob.sha256.toLowerCase() !== digest) {
          throw new Error('upload checksum mismatch');
        }
        await handle.close();
        return { event: 'result', status: 'succeeded', compiled: 0, errors: [], bytes, sha256: digest };
      } catch (error) {
        await handle.close().catch(() => {});
        await rm(zipPath, { force: true }).catch(() => {});
        if (error instanceof CancelledError || controller.signal.aborted) {
          return { event: 'result', status: 'cancelled', compiled: 0, errors: [], message: 'build cancelled' };
        }
        return { event: 'result', status: 'failed', compiled: 0, errors: [], message: errorMessage(error) };
      }
    };

    const executeCleanup = async (
      cleanupJob: Extract<BuildJob, { op: 'cleanup' }>,
    ): Promise<RunnerEvent> => {
      try {
        if (!workspaceInside(cleanupJob.workspace, root)) {
          throw new Error('workspace is outside the builds directory');
        }
        let st;
        try {
          st = await lstat(cleanupJob.workspace);
        } catch {
          st = null;
        }
        if (st) {
          if (st.isSymbolicLink()) await unlink(cleanupJob.workspace);
          else if (st.isDirectory()) await rm(cleanupJob.workspace, { recursive: true, force: true });
          else await rm(cleanupJob.workspace, { force: true });
        }
        return { event: 'result', status: 'succeeded', compiled: 0, errors: [] };
      } catch (error) {
        return { event: 'result', status: 'failed', compiled: 0, errors: [], message: errorMessage(error) };
      }
    };

    let result: RunnerEvent;
    try {
      if (job.op === 'cleanup') result = await executeCleanup(job);
      else if (job.op === 'upload') result = await executeUpload(job);
      else if (job.op === 'schemes') result = await executeSchemes(job);
      else result = await executeBuild(job);
    } catch (error) {
      if (error instanceof CancelledError || controller.signal.aborted) {
        result = {
          event: 'result',
          status: 'cancelled',
          compiled: metrics.compiled,
          errors: metrics.errors,
          message: 'build cancelled',
        };
      } else if (error instanceof TimedOutError) {
        result = {
          event: 'result',
          status: 'failed',
          compiled: metrics.compiled,
          errors: metrics.errors,
          message: error.message,
        };
      } else {
        result = {
          event: 'result',
          status: 'failed',
          compiled: metrics.compiled,
          errors: metrics.errors,
          message: errorMessage(error),
        };
      }
    }
    emit(result);
    return result.event === 'result' && result.status === 'succeeded' ? 0 : 1;
  } finally {
    cleanupSignals();
  }
}
