// Native Apple iOS Simulator control through xcrun simctl. macOS only.
// Nothing here emulates iOS: every frame comes from a real booted Simulator.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readdirSync, statSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';

export type Platform = NodeJS.Platform;

export interface SimDevice {
  udid: string;
  name: string;
  runtime: string;
  state: string;
}

export interface Frame {
  mime: 'image/png';
  data: Uint8Array;
  width: number;
  height: number;
}

export interface ExecResult {
  code: number;
  stdout: Uint8Array;
  stderr: string;
}

export type ExecFn = (cmd: string[], timeoutMs?: number) => Promise<ExecResult>;

export type SimInput =
  | { type: 'touch'; action: 'tap'; x: number; y: number }
  | {
      type: 'touch';
      action: 'swipe';
      x: number;
      y: number;
      x2: number;
      y2: number;
      durationMs: number;
    }
  | { type: 'text'; text: string };

export function exec(cmd: string[], timeoutMs = 30_000): Promise<ExecResult> {
  return new Promise((resolve) => {
    const [file, ...args] = cmd;
    if (!file) {
      resolve({ code: -1, stdout: new Uint8Array(), stderr: 'Empty command' });
      return;
    }
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(file, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    } catch (error) {
      resolve({ code: -1, stdout: new Uint8Array(), stderr: error instanceof Error ? error.message : String(error) });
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
      const stderr = timedOut
        ? `Timed out after ${timeoutMs}ms`
        : (extra ?? Buffer.concat(err).toString('utf8'));
      resolve({ code, stdout: new Uint8Array(Buffer.concat(out)), stderr });
    };
    timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill();
      } catch {}
    }, timeoutMs);
    child.stdout?.on('data', (chunk: Buffer) => out.push(chunk));
    child.stderr?.on('data', (chunk: Buffer) => err.push(chunk));
    child.on('error', (error) => finish(-1, error.message));
    child.on('close', (code) => finish(code ?? -1));
  });
}

export function decode(bytes: Uint8Array): string {
  return new TextDecoder().decode(bytes);
}

/** Reads width/height from the PNG IHDR chunk. */
export function pngSize(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes.length < 24) return null;
  const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  for (let i = 0; i < 8; i++) if (bytes[i] !== sig[i]) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const width = view.getUint32(16);
  const height = view.getUint32(20);
  return width > 0 && height > 0 ? { width, height } : null;
}

function tail(value: string, max = 400): string {
  const trimmed = value.trim();
  return trimmed.length > max ? trimmed.slice(-max) : trimmed;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Finds an executable on PATH without relying on Bun-specific helpers. */
export function findExecutable(name: string): string | null {
  const exts = process.platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : [''];
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      const full = join(dir, name + ext);
      try {
        if (statSync(full).isFile()) return full;
      } catch {}
    }
  }
  return null;
}

/** Parses `xcrun simctl list devices available -j`. Keeps available iPhone simulators, one per name. */
export function parseSimctlDevices(raw: string): SimDevice[] {
  let json: {
    devices?: Record<string, Array<{ udid?: unknown; name?: unknown; state?: unknown; isAvailable?: unknown }>>;
  };
  try {
    json = JSON.parse(raw);
  } catch {
    return [];
  }
  const found: SimDevice[] = [];
  for (const [runtimeKey, list] of Object.entries(json.devices ?? {})) {
    if (!runtimeKey.includes('SimRuntime.iOS') || !Array.isArray(list)) continue;
    const runtime = runtimeKey.replace(/^.*SimRuntime\./, '').replace(/-/g, ' ');
    for (const device of list) {
      if (!device || device.isAvailable === false) continue;
      if (typeof device.udid !== 'string' || typeof device.name !== 'string') continue;
      if (!device.name.startsWith('iPhone')) continue;
      found.push({
        udid: device.udid,
        name: device.name,
        runtime,
        state: typeof device.state === 'string' ? device.state : 'Shutdown',
      });
    }
  }
  // simctl lists older runtimes first, so a later entry with the same name is the newer runtime.
  return [...new Map(found.map((device) => [device.name, device])).values()];
}

export async function listIphones(run: ExecFn = exec): Promise<SimDevice[]> {
  // First CoreSimulatorService call on a fresh runner can take well over 20s.
  const res = await run(['xcrun', 'simctl', 'list', 'devices', 'available', '-j'], 120_000);
  if (res.code !== 0) {
    throw new Error(`xcrun simctl list failed: ${tail(res.stderr || decode(res.stdout)) || 'unknown error'}`);
  }
  return parseSimctlDevices(decode(res.stdout));
}

export function pickDevice(devices: SimDevice[], wanted?: string): SimDevice | null {
  if (!wanted) return devices[0] ?? null;
  return devices.find((device) => device.udid === wanted || device.name === wanted) ?? null;
}

export function nativeIosSupported(
  platform: Platform = process.platform,
  hasXcrun: boolean = findExecutable('xcrun') !== null,
): boolean {
  return platform === 'darwin' && hasXcrun;
}

function findAppBundle(dir: string, depth = 0): string | null {
  if (depth > 4) return null;
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return null;
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name === '__MACOSX') continue;
    const full = join(dir, entry.name);
    if (entry.name.endsWith('.app')) return full;
    const nested = findAppBundle(full, depth + 1);
    if (nested) return nested;
  }
  return null;
}

export interface SimctlRuntimeOptions {
  run?: ExecFn;
  bootTimeoutMs?: number;
  /** idb binary used for touch/text injection. Pass null to disable. Defaults to idb on PATH. */
  idbPath?: string | null;
}

/** One native iOS Simulator device, driven with simctl. */
export class IosSimulator {
  private currentFrame: Frame | null = null;
  private running = false;
  private lastCaptureError: string | null = null;
  private readonly run: ExecFn;
  private readonly bootTimeoutMs: number;
  private readonly idbPath: string | null;

  constructor(
    readonly device: SimDevice,
    opts: SimctlRuntimeOptions = {},
  ) {
    this.run = opts.run ?? exec;
    // Cold first boots on CI runners can take several minutes.
    this.bootTimeoutMs = opts.bootTimeoutMs ?? Number(process.env.IOS_BOOT_TIMEOUT_MS ?? 360_000);
    this.idbPath = opts.idbPath !== undefined ? opts.idbPath : findExecutable('idb');
  }

  get isRunning(): boolean {
    return this.running;
  }

  /** Boots the device and returns the first real screenshot. */
  async start(): Promise<Frame> {
    // `simctl boot` errors when the device is already booted; bootstatus decides readiness either way.
    await this.run(['xcrun', 'simctl', 'boot', this.device.udid], 60_000);
    const status = await this.run(['xcrun', 'simctl', 'bootstatus', this.device.udid, '-b'], this.bootTimeoutMs);
    if (status.code !== 0) {
      throw new Error(`iOS Simulator failed to boot: ${tail(status.stderr || decode(status.stdout)) || 'bootstatus failed'}`);
    }
    // A freshly booted Simulator can need a moment before its display produces a frame.
    for (let attempt = 1; attempt <= 3; attempt++) {
      const first = await this.capture();
      if (first) {
        this.running = true;
        return first;
      }
      if (attempt < 3) await delay(2000);
    }
    throw new Error(
      `Booted the simulator, but could not capture a screenshot: ${this.lastCaptureError ?? 'unknown error'}`,
    );
  }

  async capture(): Promise<Frame | null> {
    const dir = join(tmpdir(), 'opencloudsim');
    await mkdir(dir, { recursive: true });
    const file = join(dir, `ios-${randomUUID()}.png`);
    try {
      const res = await this.run(['xcrun', 'simctl', 'io', this.device.udid, 'screenshot', file], 30_000);
      if (res.code !== 0) {
        this.lastCaptureError = `simctl screenshot failed (exit ${res.code}): ${tail(res.stderr || decode(res.stdout)) || 'no output'}`;
        return null;
      }
      let data: Uint8Array;
      try {
        data = new Uint8Array(await readFile(file));
      } catch (error) {
        this.lastCaptureError = `screenshot file could not be read: ${errorMessage(error)}`;
        return null;
      }
      const size = pngSize(data);
      if (!size) {
        this.lastCaptureError = `screenshot is not a valid PNG (${data.length} bytes)`;
        return null;
      }
      this.lastCaptureError = null;
      this.currentFrame = { mime: 'image/png', data, width: size.width, height: size.height };
      return this.currentFrame;
    } finally {
      await rm(file, { force: true }).catch(() => {});
    }
  }

  async input(event: SimInput): Promise<void> {
    const idb = this.idbPath;
    if (!idb) {
      throw new Error(
        'Native iOS Simulator touch/text input needs idb-companion on the Mac: brew install idb-companion',
      );
    }
    const withUdid = (args: string[]) => [idb, ...args, '--udid', this.device.udid];
    if (event.type === 'text') {
      const res = await this.run(withUdid(['ui', 'text', event.text]), 15_000);
      if (res.code !== 0) throw new Error(tail(res.stderr || decode(res.stdout)) || 'idb text failed');
      return;
    }
    const frame = this.currentFrame;
    if (!frame) throw new Error('No simulator frame captured yet');
    const divisor = this.idbDivisor(frame);
    const coord = (value: number, max: number) => this.idbCoordinate(value, max, divisor);
    if (event.action === 'tap') {
      const res = await this.run(
        withUdid(['ui', 'tap', String(coord(event.x, frame.width)), String(coord(event.y, frame.height))]),
        15_000,
      );
      if (res.code !== 0) throw new Error(tail(res.stderr || decode(res.stdout)) || 'idb tap failed');
      return;
    }
    const seconds = Math.min(3, Math.max(0.05, event.durationMs / 1000)).toFixed(2);
    const res = await this.run(
      withUdid([
        'ui',
        'swipe',
        String(coord(event.x, frame.width)),
        String(coord(event.y, frame.height)),
        String(coord(event.x2, frame.width)),
        String(coord(event.y2, frame.height)),
        '--duration',
        seconds,
      ]),
      20_000,
    );
    if (res.code !== 0) throw new Error(tail(res.stderr || decode(res.stdout)) || 'idb swipe failed');
  }

  /**
   * idb HID coordinates: iOS 26 simulators expect screenshot pixels / 2 (facebook/idb#964);
   * older runtimes expect points, approximated from the screenshot size (3x on tall iPhones).
   */
  private idbDivisor(frame: Frame): number {
    const match = this.device.runtime.match(/iOS (\d+)/);
    const major = match ? Number(match[1]) : 0;
    if (major >= 26) return 2;
    return frame.height > 2000 ? 3 : 2;
  }

  private idbCoordinate(value: number, max: number, divisor: number): number {
    const limit = Math.max(0, Math.round(max / divisor) - 1);
    return Math.min(limit, Math.max(0, Math.round((value * max) / divisor)));
  }

  /** Installs a zipped simulator .app bundle and launches it when its bundle id can be read. */
  async install(zipPath: string, filename: string): Promise<string> {
    if (!filename.toLowerCase().endsWith('.zip')) {
      throw new Error('Upload a .zip containing a simulator .app bundle (xcodebuild or "flutter build ios --simulator").');
    }
    const workDir = await mkdtemp(join(tmpdir(), 'opencloudsim-app-'));
    try {
      const unzip = await this.run(['/usr/bin/ditto', '-x', '-k', zipPath, workDir], 180_000);
      if (unzip.code !== 0) throw new Error(`Could not extract archive: ${tail(unzip.stderr || decode(unzip.stdout))}`);
      const appDir = findAppBundle(workDir);
      if (!appDir) throw new Error('The archive has no .app bundle. Zip Runner.app built for the iOS Simulator.');
      const install = await this.run(['xcrun', 'simctl', 'install', this.device.udid, appDir], 180_000);
      if (install.code !== 0) throw new Error(tail(install.stderr || decode(install.stdout)) || 'simctl install failed');
      const plist = await this.run(
        ['/usr/libexec/PlistBuddy', '-c', 'Print :CFBundleIdentifier', join(appDir, 'Info.plist')],
        10_000,
      );
      const bundleId = decode(plist.stdout).trim();
      if (plist.code === 0 && /^[A-Za-z0-9_.-]+$/.test(bundleId)) {
        const launch = await this.run(['xcrun', 'simctl', 'launch', this.device.udid, bundleId], 30_000);
        if (launch.code === 0) return `Installed and launched ${bundleId}`;
      }
      return 'Installed app';
    } finally {
      await rm(workDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  async stop(): Promise<void> {
    this.running = false;
    this.currentFrame = null;
    try {
      await this.run(['xcrun', 'simctl', 'shutdown', this.device.udid], 30_000);
    } catch {}
  }
}
