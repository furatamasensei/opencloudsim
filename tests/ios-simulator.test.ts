import { describe, expect, test } from 'bun:test';
import { mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  decode,
  IosSimulator,
  jpegSize,
  parseSimctlDevices,
  pickDevice,
  pngSize,
  type ExecFn,
  type ExecResult,
} from '../server/utils/ios-simulator';

function fakePng(width: number, height: number, salt = 0): Uint8Array {
  const bytes = new Uint8Array(33);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  const view = new DataView(bytes.buffer);
  view.setUint32(8, 13);
  bytes.set([0x49, 0x48, 0x44, 0x52], 12); // IHDR
  view.setUint32(16, width);
  view.setUint32(20, height);
  bytes[32] = salt;
  return bytes;
}

function ok(stdout = ''): ExecResult {
  return { code: 0, stdout: new TextEncoder().encode(stdout), stderr: '' };
}

function fakeJpeg(width: number, height: number): Uint8Array {
  return new Uint8Array([
    0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, (height >> 8) & 0xff, height & 0xff, (width >> 8) & 0xff, width & 0xff,
    0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01, 0xff, 0xd9,
  ]);
}

const SIMCTL_LIST = JSON.stringify({
  devices: {
    'com.apple.CoreSimulator.SimRuntime.iOS-17-5': [
      { udid: 'OLD-IPHONE', name: 'iPhone 16', state: 'Shutdown', isAvailable: true },
      { udid: 'OLD-IPAD', name: 'iPad Pro', state: 'Shutdown', isAvailable: true },
    ],
    'com.apple.CoreSimulator.SimRuntime.watchOS-11-0': [
      { udid: 'WATCH-1', name: 'Apple Watch', state: 'Shutdown', isAvailable: true },
    ],
    'com.apple.CoreSimulator.SimRuntime.iOS-18-0': [
      { udid: 'NEW-IPHONE', name: 'iPhone 16', state: 'Shutdown', isAvailable: true },
      { udid: 'BROKEN', name: 'iPhone 15', state: 'Shutdown', isAvailable: false },
    ],
  },
});

describe('simctl parsing', () => {
  test('keeps available iPhones from iOS runtimes, newest runtime wins per name', () => {
    const devices = parseSimctlDevices(SIMCTL_LIST);
    expect(devices).toHaveLength(1);
    expect(devices[0]).toEqual({ udid: 'NEW-IPHONE', name: 'iPhone 16', runtime: 'iOS 18 0', state: 'Shutdown' });
    expect(parseSimctlDevices('not json')).toEqual([]);
  });

  test('picks the device named by IOS_SIM_DEVICE or falls back to the first one', () => {
    const devices = [
      { udid: 'A', name: 'iPhone 16', runtime: 'iOS 18 0', state: 'Shutdown' },
      { udid: 'B', name: 'iPhone 16 Pro', runtime: 'iOS 18 0', state: 'Shutdown' },
    ];
    expect(pickDevice(devices)?.udid).toBe('A');
    expect(pickDevice(devices, 'iPhone 16 Pro')?.udid).toBe('B');
    expect(pickDevice(devices, 'B')?.udid).toBe('B');
    expect(pickDevice(devices, 'iPhone SE')).toBeNull();
    expect(pickDevice([])).toBeNull();
  });

  test('reads PNG dimensions and rejects other bytes', () => {
    expect(pngSize(fakePng(1179, 2556))).toEqual({ width: 1179, height: 2556 });
    expect(pngSize(new Uint8Array(40))).toBeNull();
    expect(pngSize(fakePng(0, 10))).toBeNull();
    expect(jpegSize(fakeJpeg(414, 900))).toEqual({ width: 414, height: 900 });
    expect(jpegSize(fakePng(10, 10))).toBeNull();
  });
});

describe('IosSimulator with a stubbed simctl command runner', () => {
  function createFake() {
    const calls: string[][] = [];
    let shots = 0;
    const run: ExecFn = async (cmd) => {
      calls.push(cmd);
      if (cmd[0] === 'xcrun' && cmd[1] === 'simctl' && cmd[2] === 'list') return ok(SIMCTL_LIST);
      if (cmd[0] === 'xcrun' && cmd[2] === 'io' && cmd[4] === 'screenshot') {
        shots++;
        await Bun.write(cmd[cmd.length - 1]!, fakePng(1179, 2556, shots));
        return ok();
      }
      if (cmd[0] === 'xcrun' && ['boot', 'bootstatus', 'shutdown', 'install', 'launch'].includes(cmd[2] ?? '')) return ok();
      if (cmd[0] === '/usr/bin/ditto') {
        const dest = cmd[cmd.length - 1]!;
        mkdirSync(join(dest, 'Payload', 'Runner.app'), { recursive: true });
        return ok();
      }
      if (cmd[0] === '/usr/libexec/PlistBuddy') return ok('com.example.runner\n');
      if (cmd[0] === '/fake/idb') return ok();
      return { code: 1, stdout: new Uint8Array(), stderr: 'unexpected command ' + cmd.join(' ') };
    };
    return { run, calls };
  }

  test('boots, captures real frames through simctl, and shuts down', async () => {
    const fake = createFake();
    const device = { udid: 'SIM-1', name: 'iPhone 16', runtime: 'iOS 18 0', state: 'Shutdown' };
    const sim = new IosSimulator(device, { run: fake.run, idbPath: null });

    const first = await sim.start();
    expect(sim.isRunning).toBe(true);
    expect(first.mime).toBe('image/png');
    expect(first.width).toBe(1179);
    expect(first.height).toBe(2556);
    expect(fake.calls.some((c) => c[2] === 'boot' && c[3] === 'SIM-1')).toBe(true);
    expect(fake.calls.some((c) => c[2] === 'bootstatus' && c.includes('-b'))).toBe(true);

    const second = await sim.capture();
    expect(decode(second!.data)).not.toBe(decode(first.data));

    await sim.stop();
    expect(sim.isRunning).toBe(false);
    expect(fake.calls.some((c) => c[2] === 'shutdown' && c[3] === 'SIM-1')).toBe(true);
  });

  test('keeps retrying the first screenshot after a hung capture', async () => {
    let shots = 0;
    const run: ExecFn = async (cmd) => {
      if (cmd[0] === 'xcrun' && cmd[2] === 'io' && cmd[4] === 'screenshot') {
        shots++;
        // The first two captures hang before a display surface exists; the third succeeds.
        if (shots < 3) return { code: -1, stdout: new Uint8Array(), stderr: 'Timed out after 20000ms' };
        await Bun.write(cmd[cmd.length - 1]!, fakePng(1179, 2556));
        return ok();
      }
      if (cmd[0] === 'xcrun' && ['boot', 'bootstatus', 'shutdown'].includes(cmd[2] ?? '')) return ok();
      if (cmd[0] === '/usr/bin/sips') {
        await Bun.write(cmd[cmd.length - 1]!, fakeJpeg(414, 900));
        return ok();
      }
      return { code: 1, stdout: new Uint8Array(), stderr: 'unexpected command ' + cmd.join(' ') };
    };
    const sim = new IosSimulator(
      { udid: 'SIM-1', name: 'iPhone 16', runtime: 'iOS 18 0', state: 'Shutdown' },
      { run, idbPath: null },
    );
    const first = await sim.start();
    expect(shots).toBe(3);
    expect(first).toMatchObject({ width: 414, height: 900, mime: 'image/jpeg' });
  }, 20_000);

  test('reports boot failures with the simctl reason', async () => {
    const run: ExecFn = async (cmd) => {
      if (cmd[2] === 'bootstatus') return { code: 1, stdout: new Uint8Array(), stderr: 'Unable to boot device' };
      return ok();
    };
    const sim = new IosSimulator(
      { udid: 'SIM-2', name: 'iPhone 16', runtime: 'iOS 18 0', state: 'Shutdown' },
      { run, idbPath: null },
    );
    await expect(sim.start()).rejects.toThrow('Unable to boot device');
  });

  test('installs and launches a zipped .app bundle', async () => {
    const fake = createFake();
    const sim = new IosSimulator(
      { udid: 'SIM-1', name: 'iPhone 16', runtime: 'iOS 18 0', state: 'Shutdown' },
      { run: fake.run, idbPath: null },
    );
    const zip = join(tmpdir(), `test-${Date.now()}.zip`);
    await Bun.write(zip, 'not a real zip');
    const message = await sim.install(zip, 'Runner.app.zip');
    expect(message).toBe('Installed and launched com.example.runner');
    await expect(sim.install(zip, 'Runner.ipa')).rejects.toThrow('.zip');
    expect(fake.calls.some((c) => c[2] === 'install' && c[4]?.endsWith('Runner.app'))).toBe(true);
  });

  test('requires idb for touch/text and passes pixel coordinates when available', async () => {
    const noIdb = new IosSimulator(
      { udid: 'SIM-1', name: 'iPhone 16', runtime: 'iOS 18 0', state: 'Shutdown' },
      { run: createFake().run, idbPath: null },
    );
    await noIdb.start();
    await expect(noIdb.input({ type: 'touch', action: 'tap', x: 0.5, y: 0.5 })).rejects.toThrow('idb-companion');

    const fake = createFake();
    const withIdb = new IosSimulator(
      { udid: 'SIM-1', name: 'iPhone 16', runtime: 'iOS 18 0', state: 'Shutdown' },
      { run: fake.run, idbPath: '/fake/idb' },
    );
    await withIdb.start();
    await withIdb.input({ type: 'touch', action: 'tap', x: 0.5, y: 0.5 });
    const tap = fake.calls.find((c) => c[0] === '/fake/idb' && c[2] === 'tap');
    expect(tap).toEqual(['/fake/idb', 'ui', 'tap', '197', '426', '--udid', 'SIM-1']);
    await withIdb.input({ type: 'text', text: 'hello' });
    expect(fake.calls.some((c) => c[0] === '/fake/idb' && c.includes('hello'))).toBe(true);
  });

  test('converts screenshot pixels to 3x screen points for idb taps on iOS 26 simulators', async () => {
    const fake = createFake();
    const sim = new IosSimulator(
      { udid: 'SIM-26', name: 'iPhone 16 Pro', runtime: 'iOS 26 2', state: 'Shutdown' },
      { run: fake.run, idbPath: '/fake/idb' },
    );
    await sim.start();
    await sim.input({ type: 'touch', action: 'tap', x: 0.5, y: 0.5 });
    const tap = fake.calls.find((c) => c[0] === '/fake/idb' && c[2] === 'tap');
    expect(tap).toEqual(['/fake/idb', 'ui', 'tap', '197', '426', '--udid', 'SIM-26']);
  });

  test('downscales frames to JPEG with sips while keeping full-resolution input coordinates', async () => {
    const fake = createFake();
    const run: ExecFn = async (cmd) => {
      if (cmd[0] === '/usr/bin/sips') {
        fake.calls.push(cmd);
        const out = cmd[cmd.indexOf('--out') + 1]!;
        await Bun.write(out, fakeJpeg(414, 900));
        return ok();
      }
      return fake.run(cmd);
    };
    const sim = new IosSimulator(
      { udid: 'SIM-JPG', name: 'iPhone 16 Pro', runtime: 'iOS 26 2', state: 'Shutdown' },
      { run, idbPath: '/fake/idb' },
    );
    const first = await sim.start();
    expect(first.mime).toBe('image/jpeg');
    expect(first.width).toBe(414);
    expect(first.height).toBe(900);
    expect(fake.calls.some((c) => c[0] === '/usr/bin/sips' && c.includes('900') && c.includes('jpeg'))).toBe(true);

    await sim.input({ type: 'touch', action: 'tap', x: 0.5, y: 0.5 });
    const tap = fake.calls.find((c) => c[0] === '/fake/idb' && c[2] === 'tap');
    // devicePixels is still 1179x2556, so points use /3, not /2 from the 900px-high JPEG.
    expect(tap).toEqual(['/fake/idb', 'ui', 'tap', '197', '426', '--udid', 'SIM-JPG']);
  });
});

describe('resolveIdbPython', () => {
  test('reads plain, env and pip sh-trampoline shebangs', async () => {
    const { resolveIdbPython } = await import('../server/utils/idb-worker');
    const dir = join(tmpdir(), `ocs-idb-${Date.now()}`);
    mkdirSync(dir, { recursive: true });
    const write = async (name: string, body: string) => {
      const file = join(dir, name);
      await Bun.write(file, body);
      return file;
    };
    expect(await resolveIdbPython(await write('plain', '#!/opt/venv/bin/python3\nimport idb\n'))).toBe('/opt/venv/bin/python3');
    expect(await resolveIdbPython(await write('env', '#!/usr/bin/env python3\n'))).toBe('python3');
    const trampoline = `#!/bin/sh\n'''exec' "/Volumes/IT DATA SSD/Xcode.app/usr/bin/python3" "$0" "$@"\n' '''\n`;
    expect(await resolveIdbPython(await write('spaces', trampoline))).toBe('/Volumes/IT DATA SSD/Xcode.app/usr/bin/python3');
    expect(await resolveIdbPython(join(dir, 'missing'))).toBeNull();
  });
});
