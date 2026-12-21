// Native Apple iOS Simulator control through xcrun simctl. macOS only.
// Nothing here emulates iOS: every frame comes from a real booted Simulator.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readdirSync, statSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { IdbInputWorker, resolveIdbPython, writeWorkerScript } from './idb-worker';

export type Platform = NodeJS.Platform;

/** Points between HID touch samples during a swipe. Each sample costs ~70ms of simulator HID
 *  dispatch on a CI runner, so a fine 10pt step made every swipe take ~2s. */
const SWIPE_DELTA = 40;

export interface SimDevice {
  udid: string;
  name: string;
  runtime: string;
  state: string;
}

export interface Frame {
  mime: 'image/png' | 'image/jpeg';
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

// Single source of truth shared with the cloud relay.
import type { SimInput } from './sim-input';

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

/** Reads width/height from the first JPEG SOF marker. */
export function jpegSize(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  let offset = 2;
  while (offset + 9 < bytes.length) {
    if (bytes[offset] !== 0xff) {
      offset++;
      continue;
    }
    const marker = bytes[offset + 1]!;
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      offset += 2;
      continue;
    }
    const length = (bytes[offset + 2]! << 8) | bytes[offset + 3]!;
    if (length < 2) return null;
    const isSof = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (isSof) {
      const height = (bytes[offset + 5]! << 8) | bytes[offset + 6]!;
      const width = (bytes[offset + 7]! << 8) | bytes[offset + 8]!;
      return width > 0 && height > 0 ? { width, height } : null;
    }
    if (marker === 0xda) return null;
    offset += 2 + length;
  }
  return null;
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
  // A device already booted (e.g. from a previous node run) is reused instead of booting a second one.
  if (!wanted) return devices.find((device) => device.state === 'Booted') ?? devices[0] ?? null;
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
  private devicePixels: { width: number; height: number } | null = null;
  private worker: IdbInputWorker | null = null;
  private workerPromise: Promise<IdbInputWorker | null> | null = null;
  private running = false;
  private lastCaptureError: string | null = null;
  private readonly run: ExecFn;
  private readonly bootTimeoutMs: number;
  private readonly firstFrameTimeoutMs: number;
  private readonly idbPath: string | null;
  private readonly maxFrameEdge: number;
  private readonly jpegQuality: number;

  constructor(
    readonly device: SimDevice,
    opts: SimctlRuntimeOptions = {},
  ) {
    this.run = opts.run ?? exec;
    // Cold first boots on CI runners can take several minutes.
    this.bootTimeoutMs = opts.bootTimeoutMs ?? Number(process.env.IOS_BOOT_TIMEOUT_MS ?? 360_000);
    this.idbPath = opts.idbPath !== undefined ? opts.idbPath : findExecutable('idb');
    this.firstFrameTimeoutMs = Number(process.env.IOS_FIRST_FRAME_TIMEOUT_MS ?? 180_000);
    this.maxFrameEdge = Number(process.env.IOS_FRAME_MAX_EDGE ?? 900);
    this.jpegQuality = Math.min(100, Math.max(20, Number(process.env.IOS_JPEG_QUALITY ?? 55)));
  }

  get isRunning(): boolean {
    return this.running;
  }

  /** Path to the idb CLI, or null when it is not installed (no touch / video streaming). */
  get idbExecutable(): string | null {
    return this.idbPath;
  }

  /** True while simctl reports this exact device as booted; false when it died or was shut down. */
  async isBooted(): Promise<boolean> {
    const res = await this.run(['xcrun', 'simctl', 'list', 'devices', '-j'], 30_000);
    if (res.code !== 0) return false;
    try {
      const parsed = JSON.parse(decode(res.stdout)) as {
        devices?: Record<string, Array<{ udid?: unknown; state?: unknown }>>;
      };
      for (const list of Object.values(parsed.devices ?? {})) {
        if (!Array.isArray(list)) continue;
        for (const device of list) {
          if (device && device.udid === this.device.udid) return device.state === 'Booted';
        }
      }
    } catch {}
    return false;
  }

  /** Boots the device and returns the first real screenshot. */
  async start(): Promise<Frame> {
    // `simctl boot` errors when the device is already booted; bootstatus decides readiness either way.
    await this.run(['xcrun', 'simctl', 'boot', this.device.udid], 60_000);
    const status = await this.run(['xcrun', 'simctl', 'bootstatus', this.device.udid, '-b'], this.bootTimeoutMs);
    if (status.code !== 0) {
      throw new Error(`iOS Simulator failed to boot: ${tail(status.stderr || decode(status.stdout)) || 'bootstatus failed'}`);
    }
    // Simulator.app owns the host display: without it a freshly booted device can keep
    // `simctl io screenshot` waiting for screen surfaces until it times out.
    await this.run(['open', '-a', 'Simulator', '--args', '-CurrentDeviceUDID', this.device.udid], 15_000);
    // Warm the input worker up in parallel with the first capture: the first tap used to wait
    // for Python to connect while the CPU was already busy encoding video.
    const warming = this.ensureWorker().catch(() => null);
    // The first frame can lag bootstatus by a minute on a cold CI runner, so keep retrying
    // until the budget runs out instead of giving up after a few attempts.
    const deadline = Date.now() + this.firstFrameTimeoutMs;
    for (let attempt = 1; ; attempt++) {
      const first = await this.capture();
      if (first) {
        await Promise.race([warming, delay(8_000)]);
        this.running = true;
        return first;
      }
      if (Date.now() >= deadline) break;
      await delay(Math.min(5_000, attempt * 1_000));
    }
    throw new Error(
      `Booted the simulator, but could not capture a screenshot within ${Math.round(this.firstFrameTimeoutMs / 1000)}s: ${this.lastCaptureError ?? 'unknown error'}`,
    );
  }

  /** Milliseconds the most recent screenshot took; 0 until one completes. */
  lastCaptureMs = 0;

  async capture(): Promise<Frame | null> {
    const startedAt = Date.now();
    try {
      return await this.captureOnce();
    } finally {
      this.lastCaptureMs = Date.now() - startedAt;
    }
  }

  private async captureOnce(): Promise<Frame | null> {
    const dir = join(tmpdir(), 'opencloudsim');
    await mkdir(dir, { recursive: true });
    const id = randomUUID();
    const pngFile = join(dir, `ios-${id}.png`);
    const jpgFile = join(dir, `ios-${id}.jpg`);
    try {
      // A hung screenshot means no display surface yet: fail fast so the retry loop can try again.
      const res = await this.run(['xcrun', 'simctl', 'io', this.device.udid, 'screenshot', pngFile], 20_000);
      if (res.code !== 0) {
        this.lastCaptureError = `simctl screenshot failed (exit ${res.code}): ${tail(res.stderr || decode(res.stdout)) || 'no output'}`;
        return null;
      }
      let pngData: Uint8Array;
      try {
        pngData = new Uint8Array(await readFile(pngFile));
      } catch (error) {
        this.lastCaptureError = `screenshot file could not be read: ${errorMessage(error)}`;
        return null;
      }
      const full = pngSize(pngData);
      if (!full) {
        this.lastCaptureError = `screenshot is not a valid PNG (${pngData.length} bytes)`;
        return null;
      }
      // Full-resolution pixels are what idb HID coordinates are derived from.
      this.devicePixels = full;

      // Downscale and re-encode so frames are small enough to stream smoothly.
      const jpg = await this.run(
        [
          '/usr/bin/sips',
          '-Z',
          String(this.maxFrameEdge),
          '-s',
          'format',
          'jpeg',
          '-s',
          'formatOptions',
          String(this.jpegQuality),
          pngFile,
          '--out',
          jpgFile,
        ],
        10_000,
      );
      if (jpg.code === 0) {
        try {
          const data = new Uint8Array(await readFile(jpgFile));
          const size = jpegSize(data);
          if (size) {
            this.lastCaptureError = null;
            this.currentFrame = { mime: 'image/jpeg', data, width: size.width, height: size.height };
            return this.currentFrame;
          }
        } catch {}
      }

      // Fallback: full-resolution PNG when sips is unavailable.
      this.lastCaptureError = null;
      this.currentFrame = { mime: 'image/png', data: pngData, width: full.width, height: full.height };
      return this.currentFrame;
    } finally {
      await rm(pngFile, { force: true }).catch(() => {});
      await rm(jpgFile, { force: true }).catch(() => {});
    }
  }

  private resetWorker(): void {
    const worker = this.worker;
    this.worker = null;
    this.workerPromise = null;
    if (worker) worker.kill();
  }

  /** Lazily starts the persistent idb Python worker; returns null when idb is unavailable. */
  private ensureWorker(): Promise<IdbInputWorker | null> {
    if (this.worker) return Promise.resolve(this.worker);
    if (this.workerPromise) return this.workerPromise;
    const idb = this.idbPath;
    if (!idb) return Promise.resolve(null);
    this.workerPromise = (async () => {
      try {
        const python = await resolveIdbPython(idb);
        if (!python) {
          this.workerPromise = null;
          return null;
        }
        const scriptPath = await writeWorkerScript();
        const worker = new IdbInputWorker(python, scriptPath, this.device.udid, (message) => console.warn(`[opencloudsim] ${message}`));
        worker.start();
        await worker.waitReady(25_000);
        this.worker = worker;
        this.workerError = '';
        this.workerPromise = null;
        return worker;
      } catch (error) {
        this.workerError = errorMessage(error);
        console.warn(`[opencloudsim] idb worker failed to start: ${this.workerError}`);
        this.workerPromise = null;
        return null;
      }
    })();
    return this.workerPromise;
  }

  /** True when touch down fell back to a one-shot CLI tap, so its move/up are skipped. */
  private fallbackTap = false;
  /** Last error from starting or talking to the persistent idb worker; empty when healthy. */
  private workerError = '';

  inputDiagnostics(): { worker: boolean; fallbackTap: boolean; error: string } {
    return { worker: this.worker !== null, fallbackTap: this.fallbackTap, error: this.workerError };
  }

  async input(event: SimInput): Promise<void> {
    const idb = this.idbPath;
    if (!idb) {
      throw new Error(
        'Native iOS Simulator touch/text input needs idb-companion on the Mac: brew install idb-companion',
      );
    }
    const withUdid = (args: string[]) => [idb, ...args, '--udid', this.device.udid];

    // idb touches carry no screen-edge flag, so iOS never sees a bottom-edge swipe as the home gesture.
    if (event.type === 'button') {
      const worker = await this.ensureWorker().catch(() => null);
      if (worker) {
        try {
          await worker.send({ cmd: 'button', button: 'HOME' });
          return;
        } catch (error) {
          this.workerError = errorMessage(error);
          console.warn(`[opencloudsim] idb worker command failed: ${this.workerError}`);
          this.resetWorker();
        }
      }
      const res = await this.run(withUdid(['ui', 'button', 'HOME']), 15_000);
      if (res.code !== 0) throw new Error(tail(res.stderr || decode(res.stdout)) || 'idb button failed');
      return;
    }

    // Fast path: persistent Python worker (one long-lived gRPC connection to idb_companion).
    if (event.type === 'text') {
      const worker = await this.ensureWorker().catch(() => null);
      if (worker) {
        try {
          await worker.send({ cmd: 'text', text: event.text });
          return;
        } catch (error) {
          this.workerError = errorMessage(error);
          console.warn(`[opencloudsim] idb worker command failed: ${this.workerError}`);
          this.resetWorker();
        }
      }
      const res = await this.run(withUdid(['ui', 'text', event.text]), 15_000);
      if (res.code !== 0) throw new Error(tail(res.stderr || decode(res.stdout)) || 'idb text failed');
      return;
    }

    const pixels = this.devicePixels ?? (this.currentFrame ? { width: this.currentFrame.width, height: this.currentFrame.height } : null);
    if (!pixels) throw new Error('No simulator frame captured yet');
    const divisor = this.idbDivisor(pixels.height);
    const coord = (value: number, max: number) => this.idbCoordinate(value, max, divisor);

    if (event.action === 'down' || event.action === 'move' || event.action === 'up') {
      const x = coord(event.x, pixels.width);
      const y = coord(event.y, pixels.height);
      const worker = await this.ensureWorker().catch(() => null);
      if (worker) {
        try {
          await worker.send({ cmd: event.action, x, y });
          return;
        } catch (error) {
          this.workerError = errorMessage(error);
          console.warn(`[opencloudsim] idb worker command failed: ${this.workerError}`);
          this.resetWorker();
        }
      }
      // No worker: approximate a click with a one-shot CLI tap on press and drop the rest.
      if (event.action === 'down') {
        this.fallbackTap = true;
        const res = await this.run(withUdid(['ui', 'tap', String(x), String(y)]), 15_000);
        if (res.code !== 0) throw new Error(tail(res.stderr || decode(res.stdout)) || 'idb tap failed');
        return;
      }
      if (event.action === 'up') this.fallbackTap = false;
      return;
    }

    if (event.action === 'tap') {
      const x = coord(event.x, pixels.width);
      const y = coord(event.y, pixels.height);
      const worker = await this.ensureWorker().catch(() => null);
      if (worker) {
        try {
          await worker.send({ cmd: 'tap', x, y });
          return;
        } catch (error) {
          this.workerError = errorMessage(error);
          console.warn(`[opencloudsim] idb worker command failed: ${this.workerError}`);
          this.resetWorker();
        }
      }
      const res = await this.run(withUdid(['ui', 'tap', String(x), String(y)]), 15_000);
      if (res.code !== 0) throw new Error(tail(res.stderr || decode(res.stdout)) || 'idb tap failed');
      return;
    }

    const x1 = coord(event.x, pixels.width);
    const y1 = coord(event.y, pixels.height);
    const x2 = coord(event.x2, pixels.width);
    const y2 = coord(event.y2, pixels.height);
    const seconds = Math.min(3, Math.max(0.05, event.durationMs / 1000)).toFixed(2);
    const worker = await this.ensureWorker().catch(() => null);
    if (worker) {
      try {
        await worker.send({ cmd: 'swipe', x1, y1, x2, y2, duration: Number(seconds), delta: SWIPE_DELTA });
        return;
      } catch (error) {
        this.workerError = errorMessage(error);
        console.warn(`[opencloudsim] idb worker command failed: ${this.workerError}`);
        this.resetWorker();
      }
    }
    const res = await this.run(
      withUdid([
        'ui',
        'swipe',
        String(x1),
        String(y1),
        String(x2),
        String(y2),
        '--duration',
        seconds,
        '--delta',
        String(SWIPE_DELTA),
      ]),
      20_000,
    );
    if (res.code !== 0) throw new Error(tail(res.stderr || decode(res.stdout)) || 'idb swipe failed');
  }

  /**
   * idb ui tap/swipe use screen points while screenshots are pixels.
   * Tall iPhones (11 Pro and newer) are 3x; SE/XR/11-class phones are 2x.
   */
  private idbDivisor(screenshotHeight: number): number {
    return screenshotHeight > 2000 ? 3 : 2;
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
    this.devicePixels = null;
    this.resetWorker();
    try {
      await this.run(['xcrun', 'simctl', 'shutdown', this.device.udid], 30_000);
    } catch {}
  }
}
