import { describe, expect, test } from 'bun:test';
import { parseSimInput } from '../server/utils/sim-input';
import { SimulatorManager } from '../server/utils/simulator-manager';
import type { ExecFn, ExecResult } from '../server/utils/ios-simulator';

function fakePng(width: number, height: number, salt = 0): Uint8Array {
  const bytes = new Uint8Array(33);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  const view = new DataView(bytes.buffer);
  view.setUint32(8, 13);
  bytes.set([0x49, 0x48, 0x44, 0x52], 12);
  view.setUint32(16, width);
  view.setUint32(20, height);
  bytes[32] = salt;
  return bytes;
}

function ok(stdout = ''): ExecResult {
  return { code: 0, stdout: new TextEncoder().encode(stdout), stderr: '' };
}

async function waitFor<T>(fn: () => T | Promise<T>, timeoutMs = 4000): Promise<NonNullable<T>> {
  const start = Date.now();
  for (;;) {
    const value = await fn();
    if (value) return value as NonNullable<T>;
    if (Date.now() - start > timeoutMs) throw new Error('Timed out waiting for condition');
    await Bun.sleep(15);
  }
}

function fakeSimctl() {
  const calls: string[][] = [];
  let shots = 0;
  let booted = false;
  const run: ExecFn = async (cmd) => {
    calls.push(cmd);
    if (cmd[0] === 'xcrun' && cmd[2] === 'list') {
      return ok(
        JSON.stringify({
          devices: {
            'com.apple.CoreSimulator.SimRuntime.iOS-18-0': [
              { udid: 'SIM-1', name: 'iPhone 16', state: booted ? 'Booted' : 'Shutdown', isAvailable: true },
            ],
          },
        }),
      );
    }
    if (cmd[0] === 'xcrun' && cmd[2] === 'io' && cmd[4] === 'screenshot') {
      shots++;
      await Bun.write(cmd[cmd.length - 1]!, fakePng(1179, 2556, shots));
      return ok();
    }
    if (cmd[0] === 'xcrun' && cmd[2] === 'boot') {
      booted = true;
      return ok();
    }
    if (cmd[0] === 'xcrun' && cmd[2] === 'shutdown') {
      booted = false;
      return ok();
    }
    if (cmd[0] === 'xcrun' && cmd[2] === 'bootstatus') return ok();
    return { code: 1, stdout: new Uint8Array(), stderr: 'unexpected command ' + cmd.join(' ') };
  };
  return { run, calls };
}

describe('parseSimInput', () => {
  test('accepts normalized taps, swipes, and text; rejects everything else', () => {
    expect(parseSimInput({ type: 'touch', action: 'tap', x: 0.25, y: 0.5 })).toEqual({
      type: 'touch',
      action: 'tap',
      x: 0.25,
      y: 0.5,
    });
    expect(parseSimInput({ type: 'touch', action: 'tap', x: 2, y: 0.5 })).toBeNull();
    expect(parseSimInput({ type: 'touch', action: 'swipe', x: 0, y: 1, x2: 1, y2: 0, durationMs: 99_999 })).toEqual({
      type: 'touch',
      action: 'swipe',
      x: 0,
      y: 1,
      x2: 1,
      y2: 0,
      durationMs: 3000,
    });
    expect(parseSimInput({ type: 'touch', action: 'swipe', x: 0, y: 1, x2: 1, y2: 0 })).toMatchObject({
      durationMs: 300,
    });
    expect(parseSimInput({ type: 'touch', action: 'swipe', x: 0, y: 1, x2: 2, y2: 0 })).toBeNull();
    expect(parseSimInput({ type: 'touch', action: 'down', x: 0.4, y: 0.6 })).toEqual({ type: 'touch', action: 'down', x: 0.4, y: 0.6 });
    expect(parseSimInput({ type: 'touch', action: 'move', x: 0.4, y: 0.6 })).toEqual({ type: 'touch', action: 'move', x: 0.4, y: 0.6 });
    expect(parseSimInput({ type: 'touch', action: 'up', x: 0.4, y: 0.6 })).toEqual({ type: 'touch', action: 'up', x: 0.4, y: 0.6 });
    expect(parseSimInput({ type: 'touch', action: 'move', x: -0.1, y: 0.6 })).toBeNull();
    expect(parseSimInput({ type: 'text', text: ' hi\nthere ' })).toEqual({ type: 'text', text: 'hi there' });
    expect(parseSimInput({ type: 'text', text: '   ' })).toBeNull();
    expect(parseSimInput(null)).toBeNull();
    expect(parseSimInput({ type: 'key', key: 'home' })).toBeNull();
  });
});

describe('SimulatorManager', () => {
  test('reports native iOS as unavailable on non-macOS hosts', async () => {
    const manager = new SimulatorManager({ platform: 'win32', hasXcrun: false, log: () => {} });
    try {
      expect(manager.supported).toBe(false);
      expect(manager.snapshot()).toMatchObject({ state: 'unavailable', nativeIos: false, platform: 'win32' });
      expect(manager.snapshot().error).toContain('macOS');

      const messages: any[] = [];
      const unsubscribe = manager.subscribe((msg) => messages.push(msg));
      expect(messages.some((m) => m.type === 'state' && m.state === 'unavailable')).toBe(true);

      await manager.start();
      manager.input({ type: 'touch', action: 'tap', x: 0.5, y: 0.5 });
      await expect(manager.install('/tmp/app.zip', 'app.zip')).rejects.toThrow('not running');
      unsubscribe();
    } finally {
      await manager.dispose();
    }
  });

  test('boots a stubbed native simulator, streams changed frames, and stops', async () => {
    const fake = fakeSimctl();
    const manager = new SimulatorManager({
      platform: 'darwin',
      hasXcrun: true,
      run: fake.run,
      idbPath: null,
      frameIntervalMs: 20,
      log: () => {},
    });
    const messages: any[] = [];
    try {
      manager.subscribe((msg) => messages.push(msg));

      const running = await waitFor(() => messages.find((m) => m.type === 'state' && m.state === 'running'));
      expect(running.device).toMatchObject({ name: 'iPhone 16', udid: 'SIM-1' });
      expect(running.width).toBe(1179);
      expect(running.height).toBe(2556);
      expect(messages.some((m) => m.type === 'state' && m.state === 'booting')).toBe(true);

      const firstFrame = await waitFor(() => messages.find((m) => m.type === 'frame'));
      expect(firstFrame.mime).toBe('image/png');
      expect(Buffer.from(firstFrame.data, 'base64').length).toBeGreaterThan(24);

      // The frame loop only broadcasts when screenshot bytes change.
      await waitFor(() => messages.filter((m) => m.type === 'frame').length >= 2);

      manager.input({ type: 'touch', action: 'tap', x: 0.5, y: 0.5 });
      const notice = await waitFor(() => messages.find((m) => m.type === 'notice'));
      expect(notice.message).toContain('idb-companion');

      manager.input({ type: 'touch', action: 'tap', x: 9, y: 9 });
      manager.input({ type: 'unknown' });

      await manager.stop();
      expect(manager.state).toBe('stopped');
      expect(messages.some((m) => m.type === 'state' && m.state === 'stopped')).toBe(true);
      expect(fake.calls.some((c) => c[2] === 'shutdown' && c[3] === 'SIM-1')).toBe(true);
    } finally {
      await manager.dispose();
    }
  });

  test('surfaces simulator boot failures as error state', async () => {
    const run: ExecFn = async (cmd) => {
      if (cmd[2] === 'list') {
        return ok(
          JSON.stringify({
            devices: {
              'com.apple.CoreSimulator.SimRuntime.iOS-18-0': [
                { udid: 'SIM-1', name: 'iPhone 16', state: 'Shutdown', isAvailable: true },
              ],
            },
          }),
        );
      }
      if (cmd[2] === 'bootstatus') return { code: 1, stdout: new Uint8Array(), stderr: 'Unable to boot device' };
      return ok();
    };
    const manager = new SimulatorManager({ platform: 'darwin', hasXcrun: true, run, idbPath: null, log: () => {} });
    try {
      const messages: any[] = [];
      manager.subscribe((msg) => messages.push(msg));
      const error = await waitFor(() => messages.find((m) => m.type === 'state' && m.state === 'error'));
      expect(error.error).toContain('Unable to boot device');
      expect(manager.state).toBe('error');
    } finally {
      await manager.dispose();
    }
  });
});

describe('drag move coalescing', () => {
  test('keeps one move in flight and only the newest waiting; release drops a stale move', async () => {
    const manager = new SimulatorManager({ platform: 'darwin', hasXcrun: true, log: () => {} });
    const sent: string[] = [];
    let release: (() => void) | null = null;
    const fakeSim = {
      stop: async () => {},
      input: (event: { action?: string; x?: number }) => {
        sent.push(`${event.action}:${event.x}`);
        return event.action === 'move' && !release ? new Promise<void>((r) => (release = r)) : Promise.resolve();
      },
    };
    const internals = manager as unknown as { sim: unknown; state: string };
    internals.sim = fakeSim;
    internals.state = 'running';
    const acks: Record<string, unknown>[] = [];
    manager.subscribe((m) => {
      if ((m as { type?: string }).type === 'input-ack') acks.push(m as Record<string, unknown>);
    });

    manager.input({ type: 'touch', action: 'down', x: 0.1, y: 0.5 });
    for (const x of [0.2, 0.3, 0.4, 0.5]) manager.input({ type: 'touch', action: 'move', x, y: 0.5 });
    // 0.2 is in flight; 0.3 and 0.4 were superseded by 0.5.
    expect(sent).toEqual(['down:0.1', 'move:0.2']);
    release!();
    await waitFor(() => sent.length === 3);
    expect(sent[2]).toBe('move:0.5');

    // A move waiting when the finger lifts is dropped: the release carries the final point.
    let hold: (() => void) | null = null;
    fakeSim.input = (event: { action?: string; x?: number }) => {
      sent.push(`${event.action}:${event.x}`);
      return event.action === 'move' && !hold ? new Promise<void>((r) => (hold = r)) : Promise.resolve();
    };
    manager.input({ type: 'touch', action: 'move', x: 0.6, y: 0.5 });
    await waitFor(() => sent.includes('move:0.6'));
    manager.input({ type: 'touch', action: 'move', x: 0.7, y: 0.5 });
    manager.input({ type: 'touch', action: 'up', x: 0.8, y: 0.5 });
    hold!();
    await waitFor(() => acks.some((a) => a.kind === 'touch:up'));
    expect(sent).not.toContain('move:0.7');
    expect(sent.at(-1)).toBe('up:0.8');
    const up = acks.find((a) => a.kind === 'touch:up')!;
    expect(up.moves).toMatchObject({ dropped: 3 });
    await manager.dispose();
  });
});

describe('home button input', () => {
  test('accepts only the home button', () => {
    expect(parseSimInput({ type: 'button', button: 'home' })).toEqual({ type: 'button', button: 'home' });
    expect(parseSimInput({ type: 'button', button: 'lock' })).toBeNull();
  });
});


describe('simulator crash recovery', () => {
  test('reuses an already booted iPhone instead of booting another one', async () => {
    const calls: string[][] = [];
    const states: Record<string, string> = { 'SIM-1': 'Shutdown', 'SIM-2': 'Booted' };
    let shots = 0;
    const run: ExecFn = async (cmd) => {
      calls.push(cmd);
      if (cmd[0] === 'xcrun' && cmd[2] === 'list') {
        return ok(
          JSON.stringify({
            devices: {
              'com.apple.CoreSimulator.SimRuntime.iOS-18-0': [
                { udid: 'SIM-1', name: 'iPhone 15', state: states['SIM-1'], isAvailable: true },
                { udid: 'SIM-2', name: 'iPhone 16 Pro', state: states['SIM-2'], isAvailable: true },
              ],
            },
          }),
        );
      }
      if (cmd[0] === 'xcrun' && cmd[2] === 'boot') {
        states[cmd[3]!] = 'Booted';
        return ok();
      }
      if (cmd[0] === 'xcrun' && cmd[2] === 'shutdown') {
        states[cmd[3]!] = 'Shutdown';
        return ok();
      }
      if (cmd[0] === 'xcrun' && cmd[2] === 'bootstatus') return ok();
      if (cmd[0] === 'xcrun' && cmd[2] === 'io' && cmd[4] === 'screenshot') {
        shots++;
        await Bun.write(cmd[cmd.length - 1]!, fakePng(1179, 2556, shots));
        return ok();
      }
      if (cmd[0] === 'open') return ok();
      return { code: 1, stdout: new Uint8Array(), stderr: 'unexpected command ' + cmd.join(' ') };
    };
    const manager = new SimulatorManager({
      platform: 'darwin',
      hasXcrun: true,
      run,
      idbPath: null,
      frameIntervalMs: 20,
      healthIntervalMs: 50,
      log: () => {},
    });
    try {
      manager.subscribe(() => {});
      await waitFor(() => manager.state === 'running');
      expect(manager.snapshot().device?.udid).toBe('SIM-2');
      const boots = calls.filter((c) => c[2] === 'boot').map((c) => c[3]);
      expect(boots).toEqual(['SIM-2']);
    } finally {
      await manager.dispose();
    }
  });

  test('reboots the same device with backoff after the simulator dies', async () => {
    let booted = false;
    let dead = false;
    let bootAttempts = 0;
    let shots = 0;
    const calls: string[][] = [];
    const logs: string[] = [];
    const run: ExecFn = async (cmd) => {
      calls.push(cmd);
      if (cmd[0] === 'xcrun' && cmd[2] === 'list') {
        return ok(
          JSON.stringify({
            devices: {
              'com.apple.CoreSimulator.SimRuntime.iOS-18-0': [
                { udid: 'SIM-1', name: 'iPhone 16', state: booted && !dead ? 'Booted' : 'Shutdown', isAvailable: true },
              ],
            },
          }),
        );
      }
      if (cmd[0] === 'xcrun' && cmd[2] === 'boot') {
        bootAttempts++;
        booted = true;
        return ok();
      }
      if (cmd[0] === 'xcrun' && cmd[2] === 'bootstatus') {
        if (bootAttempts === 2) return { code: 1, stdout: new Uint8Array(), stderr: 'reboot failed' };
        dead = false;
        booted = true;
        return ok();
      }
      if (cmd[0] === 'xcrun' && cmd[2] === 'shutdown') {
        booted = false;
        return ok();
      }
      if (cmd[0] === 'xcrun' && cmd[2] === 'io' && cmd[4] === 'screenshot') {
        shots++;
        await Bun.write(cmd[cmd.length - 1]!, fakePng(1179, 2556, shots));
        return ok();
      }
      if (cmd[0] === 'open') return ok();
      return { code: 1, stdout: new Uint8Array(), stderr: 'unexpected command ' + cmd.join(' ') };
    };
    const manager = new SimulatorManager({
      platform: 'darwin',
      hasXcrun: true,
      run,
      idbPath: null,
      frameIntervalMs: 20,
      healthIntervalMs: 10,
      rebootBaseMs: 20,
      rebootMaxMs: 40,
      log: (line) => logs.push(line),
    });
    try {
      manager.subscribe(() => {});
      await waitFor(() => manager.state === 'running');
      expect(manager.snapshot().device?.udid).toBe('SIM-1');

      dead = true;
      await waitFor(() => logs.some((line) => line.includes('rebooting')), 2000);
      await waitFor(() => bootAttempts >= 3 && manager.state === 'running' && !dead, 4000);

      expect(manager.snapshot().device?.udid).toBe('SIM-1');
      expect(logs.some((line) => line.includes('simulator reboot failed'))).toBe(true);
      expect(logs.some((line) => line.includes('simulator reboot retry in 20ms'))).toBe(true);
      const boots = calls.filter((c) => c[2] === 'boot').map((c) => c[3]);
      expect(boots.every((udid) => udid === 'SIM-1')).toBe(true);
      expect(boots).toEqual(['SIM-1', 'SIM-1', 'SIM-1']);
    } finally {
      await manager.dispose();
    }
  });
});
