import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import type { SimulatorSnapshot } from '../server/utils/simulator-manager';
import type { RelayClientOptions, RelayManager } from '../node/relay';
import {
  DEFAULT_SERVER,
  EXPIRED_MESSAGE,
  LOGIN_RETRY_DELAYS_MS,
  deleteCredentials,
  loginWithRetry,
  parseArgs,
  readCredentials,
  readCliVersion,
  relayUrlForServer,
  renderLaunchAgentPlist,
  runCli,
  runEnvDefaults,
  writeCredentials,
  type CliDeps,
  type Launchctl,
} from '../node/cli';

const tempDirs: string[] = [];

async function tempDir(prefix = 'ocs-cli-'): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

function recordingLaunchctl(results: number[] = []): { calls: string[][]; launchctl: Launchctl } {
  const calls: string[][] = [];
  const launchctl: Launchctl = async (args) => {
    calls.push(args);
    const code = results.shift() ?? 0;
    return { code, stdout: '', stderr: code ? 'launchctl failed' : '' };
  };
  return { calls, launchctl };
}

async function makeContext(overrides: Partial<CliDeps> = {}) {
  const homeDir = overrides.homeDir ?? (await tempDir('ocs-home-'));
  const env = overrides.env ?? { ...process.env, OCS_DATA_DIR: join(homeDir, 'data') };
  const launchctl = overrides.launchctl ?? recordingLaunchctl().launchctl;
  const deps: CliDeps = {
    homeDir,
    env,
    binDir: join(homeDir, '.opencloudsim', 'bin'),
    uid: 501,
    fetchImpl: (async () => new Response('{}', { status: 200 })) as unknown as typeof fetch,
    sleep: async () => {},
    prompt: async () => '',
    promptHidden: async () => '',
    write: () => {},
    now: () => new Date('2026-12-21T12:00:00.000Z'),
    exists: existsSync,
    registerSignals: false,
    launchctl,
    ...overrides,
  };
  return { homeDir, env, deps };
}

function fakeManager() {
  let disposed = false;
  const snapshot: SimulatorSnapshot = {
    type: 'state',
    state: 'running',
    error: null,
    nativeIos: true,
    platform: 'darwin',
    remote: false,
    device: { name: 'iPhone 16', udid: 'SIM-1', runtime: 'iOS 18 0' },
    width: 1179,
    height: 2556,
  };
  const manager: RelayManager & { dispose: () => Promise<void> } = {
    start: async () => {},
    snapshot: () => snapshot,
    subscribe: () => () => {},
    input: () => {},
    setVideoFps: () => {},
    dispose: async () => {
      disposed = true;
    },
  };
  return { manager, wasDisposed: () => disposed };
}

describe('parseArgs', () => {
  test('extracts commands and option values in both --flag value and --flag=value forms', () => {
    expect(parseArgs(['login', '--email', 'host@example.com', '--server=https://relay.example'])).toEqual({
      command: 'login',
      positional: ['login'],
      flags: { email: 'host@example.com', server: 'https://relay.example' },
    });
    expect(parseArgs(['run', '--device', 'iPhone 16 Pro']).flags).toEqual({ device: 'iPhone 16 Pro' });
    expect(parseArgs(['--version'])).toEqual({ command: null, positional: [], flags: { version: true } });
    expect(parseArgs(['-h']).flags).toEqual({ help: true });
    expect(parseArgs(['--port', '3000'])).toMatchObject({ command: null, flags: { port: '3000' } });
  });
});

describe('renderLaunchAgentPlist', () => {
  test('renders the LaunchAgent contract and escapes XML paths', () => {
    const plist = renderLaunchAgentPlist({
      binPath: '/Users/a&b/.opencloudsim/bin/opencloudsim',
      logPath: '/Users/a&b/Library/Logs/OpenCloudSim/node.log',
    });
    expect(plist.startsWith('<?xml version="1.0" encoding="UTF-8"?>')).toBe(true);
    expect(plist).toContain('<key>Label</key>\n  <string>org.opencloudsim.node</string>');
    expect(plist).toContain(
      '<key>ProgramArguments</key>\n  <array>\n    <string>/Users/a&amp;b/.opencloudsim/bin/opencloudsim</string>\n    <string>run</string>\n  </array>',
    );
    expect(plist).toContain('<key>RunAtLoad</key>\n  <true/>');
    expect(plist).toContain('<key>KeepAlive</key>\n  <dict>\n    <key>SuccessfulExit</key>\n    <false/>\n  </dict>');
    expect(plist).toContain('<key>ThrottleInterval</key>\n  <integer>10</integer>');
    expect(plist).toContain(
      '<key>StandardOutPath</key>\n  <string>/Users/a&amp;b/Library/Logs/OpenCloudSim/node.log</string>',
    );
    expect(plist).toContain(
      '<key>StandardErrorPath</key>\n  <string>/Users/a&amp;b/Library/Logs/OpenCloudSim/node.log</string>',
    );
  });
});

describe('credentials store', () => {
  test('round-trips credentials under nodeDataDir with mode 0600 and deletes them', async () => {
    const root = await tempDir();
    const env = { OCS_DATA_DIR: root } as NodeJS.ProcessEnv;
    const credentials = { server: DEFAULT_SERVER, email: 'host@example.com', token: 'tok-123' };
    await writeCredentials(credentials, env);
    const file = join(root, 'credentials.json');
    expect(await readCredentials(env)).toEqual(credentials);
    if (process.platform !== 'win32') expect((await stat(file)).mode & 0o777).toBe(0o600);

    await writeFile(file, JSON.stringify({ token: 'missing-fields' }), 'utf8');
    expect(await readCredentials(env)).toBeNull();

    await writeFile(file, 'not json', 'utf8');
    expect(await readCredentials(env)).toBeNull();

    await writeCredentials(credentials, env);
    await deleteCredentials(env);
    expect(existsSync(file)).toBe(false);
    expect(await readCredentials(env)).toBeNull();
  });
});

describe('runEnvDefaults', () => {
  test('fills defaults only when unset and prepends bundled idb and venv bins to PATH', async () => {
    const home = await tempDir();
    const binDir = join(home, '.opencloudsim', 'bin');
    const devDir = join(home, '.opencloudsim', 'xcode', 'Xcode.app', 'Contents', 'Developer');
    await mkdir(devDir, { recursive: true });

    const result = runEnvDefaults(binDir, { PATH: '/usr/bin', IOS_VIDEO_FPS: '30' });
    expect(result.IOS_CAPTURE_BIN).toBe(join(binDir, 'opencloudsim-capture'));
    expect(result.IOS_VIDEO_FPS).toBe('30');
    expect(result.IOS_VIDEO_SCALE).toBe('0.75');
    expect(result.DEVELOPER_DIR).toBe(devDir);
    expect(result.PATH).toBe(
      [join(home, '.opencloudsim', 'idb-companion', 'bin'), join(home, '.opencloudsim', 'venv', 'bin'), '/usr/bin'].join(
        delimiter,
      ),
    );

    const plainHome = await tempDir();
    const plainBin = join(plainHome, '.opencloudsim', 'bin');
    const noXcode = runEnvDefaults(plainBin, {});
    expect(noXcode.IOS_CAPTURE_BIN).toBe(join(plainBin, 'opencloudsim-capture'));
    expect(noXcode.IOS_VIDEO_FPS).toBe('60');
    expect(noXcode.DEVELOPER_DIR).toBeUndefined();
    expect(noXcode.PATH).toBe(
      [join(plainHome, '.opencloudsim', 'idb-companion', 'bin'), join(plainHome, '.opencloudsim', 'venv', 'bin')].join(
        delimiter,
      ),
    );

    const preset = runEnvDefaults(binDir, {
      IOS_CAPTURE_BIN: '/custom/capture',
      IOS_VIDEO_SCALE: '0.5',
      DEVELOPER_DIR: '/custom/xcode',
      PATH: '/bin',
    });
    expect(preset.IOS_CAPTURE_BIN).toBe('/custom/capture');
    expect(preset.IOS_VIDEO_SCALE).toBe('0.5');
    expect(preset.DEVELOPER_DIR).toBe('/custom/xcode');
  });
});

describe('server URL and login', () => {
  test('relayUrlForServer maps the HTTPS server to WSS and strips trailing slashes', () => {
    expect(DEFAULT_SERVER).toBe('https://opencloudsim.pratamatama1024.workers.dev');
    expect(relayUrlForServer(DEFAULT_SERVER + '/')).toBe('wss://opencloudsim.pratamatama1024.workers.dev');
    expect(relayUrlForServer('http://localhost:8787')).toBe('ws://localhost:8787');
    expect(relayUrlForServer('wss://relay.example/')).toBe('wss://relay.example');
  });

  test('loginWithRetry retries network errors with backoff but not wrong passwords', async () => {
    const sleeps: number[] = [];
    const retries: Array<{ retry: number; delayMs: number; message: string }> = [];
    const requests: Array<{ url: unknown; init: RequestInit | undefined }> = [];
    let calls = 0;
    const fetchImpl = (async (input: unknown, init?: RequestInit) => {
      requests.push({ url: input, init });
      calls++;
      if (calls < 3) throw new Error('network down');
      return Response.json({ token: 'tok-123', account: { id: 'a1', email: 'host@example.com' } });
    }) as unknown as typeof fetch;

    const result = await loginWithRetry({
      server: 'https://relay.example/',
      email: 'host@example.com',
      password: 'correct horse',
      fetchImpl,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      onRetry: (retry, delayMs, message) => retries.push({ retry, delayMs, message }),
    });
    expect(result).toEqual({ ok: true, token: 'tok-123' });
    expect(calls).toBe(3);
    expect(sleeps).toEqual([LOGIN_RETRY_DELAYS_MS[0], LOGIN_RETRY_DELAYS_MS[1]]);
    expect(retries).toEqual([
      { retry: 1, delayMs: 2000, message: 'network down' },
      { retry: 2, delayMs: 4000, message: 'network down' },
    ]);
    expect(requests[0]?.url).toBe('https://relay.example/api/auth/login');
    expect(requests[0]?.init?.method).toBe('POST');
    expect(JSON.parse(String(requests[0]?.init?.body))).toEqual({ email: 'host@example.com', password: 'correct horse' });

    let wrongCalls = 0;
    const wrongSleeps: number[] = [];
    const wrong = await loginWithRetry({
      server: 'https://relay.example',
      email: 'host@example.com',
      password: 'wrong',
      fetchImpl: (async () => {
        wrongCalls++;
        return Response.json({ error: 'invalid email or password' }, { status: 401 });
      }) as unknown as typeof fetch,
      sleep: async (ms) => {
        wrongSleeps.push(ms);
      },
    });
    expect(wrong).toEqual({ ok: false, kind: 'invalid', message: 'invalid email or password' });
    expect(wrongCalls).toBe(1);
    expect(wrongSleeps).toEqual([]);
  });

  test('login prompts again after a wrong password and stores credentials on success', async () => {
    const { homeDir, env } = await makeContext();
    let fetches = 0;
    let hiddenCalls = 0;
    const hiddenPrompts: string[] = [];
    const sleeps: number[] = [];
    let output = '';
    const code = await runCli(['login', '--email', 'host@example.com', '--server', 'https://relay.example/'], {
      homeDir,
      env,
      binDir: join(homeDir, '.opencloudsim', 'bin'),
      uid: 501,
      fetchImpl: (async () => {
        fetches++;
        if (fetches < 3) return Response.json({ error: 'invalid email or password' }, { status: 401 });
        return Response.json({ token: 'tok-ok' });
      }) as unknown as typeof fetch,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      prompt: async () => 'host@example.com',
      promptHidden: async (question) => {
        hiddenPrompts.push(question);
        hiddenCalls++;
        return `pw-${hiddenCalls}`;
      },
      write: (text) => {
        output += text;
      },
      launchctl: async () => ({ code: 0, stdout: '', stderr: '' }),
      registerSignals: false,
    });
    expect(code).toBe(0);
    expect(fetches).toBe(3);
    expect(hiddenCalls).toBe(3);
    expect(hiddenPrompts).toEqual(['Password: ', 'Password: ', 'Password: ']);
    expect(sleeps).toEqual([]);
    expect(await readCredentials(env)).toEqual({
      server: 'https://relay.example',
      email: 'host@example.com',
      token: 'tok-ok',
    });
    expect(output).toContain('signed in as host@example.com');
  });

  test('login gives up after three wrong passwords without storing credentials', async () => {
    const { homeDir, env } = await makeContext();
    let hiddenCalls = 0;
    let fetches = 0;
    let output = '';
    const code = await runCli(['login', '--email', 'host@example.com'], {
      homeDir,
      env,
      binDir: join(homeDir, '.opencloudsim', 'bin'),
      uid: 501,
      fetchImpl: (async () => {
        fetches++;
        return Response.json({ error: 'invalid email or password' }, { status: 401 });
      }) as unknown as typeof fetch,
      promptHidden: async () => {
        hiddenCalls++;
        return 'wrong';
      },
      write: (text) => {
        output += text;
      },
      launchctl: async () => ({ code: 0, stdout: '', stderr: '' }),
      registerSignals: false,
    });
    expect(code).toBe(1);
    expect(fetches).toBe(3);
    expect(hiddenCalls).toBe(3);
    expect(await readCredentials(env)).toBeNull();
    expect(output).toContain('too many attempts');
  });
});

describe('run', () => {
  test('exits 1 when there are no stored credentials', async () => {
    const { homeDir, env } = await makeContext();
    let output = '';
    const code = await runCli(['run'], {
      homeDir,
      env,
      binDir: join(homeDir, '.opencloudsim', 'bin'),
      uid: 501,
      write: (text) => {
        output += text;
      },
      createManager: () => {
        throw new Error('manager should not start');
      },
      createRelay: () => {
        throw new Error('relay should not connect');
      },
    });
    expect(code).toBe(1);
    expect(output).toContain('not signed in, run opencloudsim login');
  });

  test('logs an ISO-timestamped expiry line and exits 0 when the server rejects the token with 401', async () => {
    const { homeDir, env } = await makeContext();
    await writeCredentials({ server: 'https://relay.example', email: 'host@example.com', token: 'expired' }, env);
    let output = '';
    const code = await runCli(['run'], {
      homeDir,
      env,
      binDir: join(homeDir, '.opencloudsim', 'bin'),
      uid: 501,
      write: (text) => {
        output += text;
      },
      now: () => new Date('2026-12-21T12:00:00.000Z'),
      fetchImpl: (async () => Response.json({ error: 'unauthorized' }, { status: 401 })) as unknown as typeof fetch,
      createManager: () => {
        throw new Error('manager should not start when the token is expired');
      },
      createRelay: () => {
        throw new Error('relay should not connect when the token is expired');
      },
    });
    expect(code).toBe(0);
    expect(output.split('\n')[0]).toBe(`2026-12-21T12:00:00.000Z ${EXPIRED_MESSAGE}`);
  });

  test('applies run defaults, keeps overrides, and exits 0 when the relay rejects the token mid-session', async () => {
    const { homeDir, env } = await makeContext();
    env.IOS_CAPTURE_BIN = '/custom/capture';
    env.IOS_VIDEO_FPS = '30';
    await writeCredentials({ server: 'https://relay.example/', email: 'host@example.com', token: 'tok' }, env);
    let output = '';
    let relayOptions: RelayClientOptions | null = null;
    const fake = fakeManager();
    const code = await runCli(['run', '--device', 'iPhone 16 Pro'], {
      homeDir,
      env,
      binDir: join(homeDir, '.opencloudsim', 'bin'),
      uid: 501,
      write: (text) => {
        output += text;
      },
      now: () => new Date('2026-12-21T12:00:00.000Z'),
      fetchImpl: (async () => Response.json({ account: { email: 'host@example.com' } })) as unknown as typeof fetch,
      createManager: () => fake.manager,
      createRelay: (options) => {
        relayOptions = options;
        return {
          start() {
            queueMicrotask(() => options.onAuthRejected?.());
          },
          stop: async () => {},
        } as never;
      },
      registerSignals: false,
    });
    expect(code).toBe(0);
    expect(fake.wasDisposed()).toBe(true);
    expect(output).toContain(`2026-12-21T12:00:00.000Z ${EXPIRED_MESSAGE}`);
    expect(relayOptions?.url).toBe('wss://relay.example');
    expect(relayOptions?.token).toBe('tok');
    expect(typeof relayOptions?.nodeId).toBe('string');
    expect(relayOptions?.nodeId.length).toBeGreaterThan(0);
    expect(env.IOS_CAPTURE_BIN).toBe('/custom/capture');
    expect(env.IOS_VIDEO_FPS).toBe('30');
    expect(env.IOS_VIDEO_SCALE).toBe('0.75');
    expect(env.IOS_SIM_DEVICE).toBe('iPhone 16 Pro');
    expect(env.PATH).toContain(join(homeDir, '.opencloudsim', 'idb-companion', 'bin'));
    expect(env.PATH).toContain(join(homeDir, '.opencloudsim', 'venv', 'bin'));
  });
});

describe('service management commands', () => {
  test('start requires credentials, writes the plist, and bootstrap-loads it (restarting if loaded)', async () => {
    const { homeDir, env, deps } = await makeContext();
    let output = '';
    const launchctl = recordingLaunchctl();
    const first = await runCli(['start'], {
      ...deps,
      launchctl: launchctl.launchctl,
      write: (text) => {
        output += text;
      },
    });
    expect(first).toBe(1);
    expect(output).toContain('not signed in');
    expect(launchctl.calls).toEqual([]);

    await writeCredentials({ server: DEFAULT_SERVER, email: 'host@example.com', token: 'tok' }, env);
    const code = await runCli(['start'], {
      ...deps,
      launchctl: launchctl.launchctl,
      write: () => {},
    });
    expect(code).toBe(0);
    const plistPath = join(homeDir, 'Library', 'LaunchAgents', 'org.opencloudsim.node.plist');
    const logPath = join(homeDir, 'Library', 'Logs', 'OpenCloudSim', 'node.log');
    expect(launchctl.calls).toEqual([
      ['bootout', 'gui/501', plistPath],
      ['bootstrap', 'gui/501', plistPath],
    ]);
    expect(await readFile(plistPath, 'utf8')).toBe(
      renderLaunchAgentPlist({ binPath: join(homeDir, '.opencloudsim', 'bin', 'opencloudsim'), logPath }),
    );
  });

  test('start exits 1 when launchctl bootstrap fails', async () => {
    const { homeDir, env } = await makeContext();
    await writeCredentials({ server: DEFAULT_SERVER, email: 'host@example.com', token: 'tok' }, env);
    const launchctl = recordingLaunchctl([1, 1, 1, 1]);
    let output = '';
    const code = await runCli(['start'], {
      spawnDetached: () => 0,
      homeDir,
      env,
      binDir: join(homeDir, '.opencloudsim', 'bin'),
      uid: 501,
      launchctl: launchctl.launchctl,
      write: (text) => {
        output += text;
      },
    });
    expect(code).toBe(1);
    expect(output).toContain('could not start service');
  });

  test('start falls back to the user domain when there is no desktop login', async () => {
    const { homeDir, env, deps } = await makeContext();
    await writeCredentials({ server: DEFAULT_SERVER, email: 'host@example.com', token: 'tok' }, env);
    const launchctl = recordingLaunchctl([0, 125, 0, 0]);
    const code = await runCli(['start'], { ...deps, launchctl: launchctl.launchctl, write: () => {} });
    const plistPath = join(homeDir, 'Library', 'LaunchAgents', 'org.opencloudsim.node.plist');
    expect(code).toBe(0);
    expect(launchctl.calls).toEqual([
      ['bootout', 'gui/501', plistPath],
      ['bootstrap', 'gui/501', plistPath],
      ['bootout', 'user/501', plistPath],
      ['bootstrap', 'user/501', plistPath],
    ]);
  });

  test('start runs detached when launchd refuses both domains, and stop kills it', async () => {
    const { homeDir, env, deps } = await makeContext();
    await writeCredentials({ server: DEFAULT_SERVER, email: 'host@example.com', token: 'tok' }, env);
    const launchctl = recordingLaunchctl([0, 125, 0, 5]);
    const spawned: string[][] = [];
    const killed: number[] = [];
    let output = '';
    const extra = {
      launchctl: launchctl.launchctl,
      spawnDetached: (bin: string, args: string[]) => {
        spawned.push([bin, ...args]);
        return 4242;
      },
      isAlive: (pid: number) => pid === 4242 && killed.length === 0,
      kill: (pid: number) => {
        killed.push(pid);
      },
      write: (text: string) => {
        output += text;
      },
    };
    expect(await runCli(['start'], { ...deps, ...extra })).toBe(0);
    expect(spawned).toEqual([[join(homeDir, '.opencloudsim', 'bin', 'opencloudsim'), 'run']]);
    expect(output).toContain('in the background');
    const pidPath = join(homeDir, 'Library', 'Logs', 'OpenCloudSim', 'node.pid');
    expect((await readFile(pidPath, 'utf8')).trim()).toBe('4242');
    output = '';
    await runCli(['status'], { ...deps, ...extra });
    expect(output).toContain('service running: yes');
    await runCli(['stop'], { ...deps, ...extra });
    expect(killed).toEqual([4242]);
    expect(existsSync(pidPath)).toBe(false);
  });

  test('stop boots out the LaunchAgent and removes the plist', async () => {
    const { homeDir, env, deps } = await makeContext();
    await writeCredentials({ server: DEFAULT_SERVER, email: 'host@example.com', token: 'tok' }, env);
    const launchctl = recordingLaunchctl();
    await runCli(['start'], { ...deps, launchctl: launchctl.launchctl });
    launchctl.calls.length = 0;
    const plistPath = join(homeDir, 'Library', 'LaunchAgents', 'org.opencloudsim.node.plist');
    expect(await runCli(['stop'], { ...deps, launchctl: launchctl.launchctl })).toBe(0);
    expect(launchctl.calls).toEqual([['bootout', 'gui/501', plistPath], ['bootout', 'user/501', plistPath]]);
    expect(existsSync(plistPath)).toBe(false);
  });

  test('logout stops the service and deletes credentials', async () => {
    const { homeDir, env, deps } = await makeContext();
    await writeCredentials({ server: DEFAULT_SERVER, email: 'host@example.com', token: 'tok' }, env);
    const launchctl = recordingLaunchctl();
    await runCli(['start'], { ...deps, launchctl: launchctl.launchctl });
    launchctl.calls.length = 0;
    const code = await runCli(['logout'], { ...deps, launchctl: launchctl.launchctl });
    expect(code).toBe(0);
    expect(launchctl.calls).toEqual([
      ['bootout', 'gui/501', join(homeDir, 'Library', 'LaunchAgents', 'org.opencloudsim.node.plist')],
      ['bootout', 'user/501', join(homeDir, 'Library', 'LaunchAgents', 'org.opencloudsim.node.plist')],
    ]);
    expect(await readCredentials(env)).toBeNull();
    expect(existsSync(join(homeDir, 'Library', 'LaunchAgents', 'org.opencloudsim.node.plist'))).toBe(false);
  });

  test('status prints account, server, node id, service state, version and log path', async () => {
    const { homeDir, env, deps } = await makeContext();
    await writeCredentials({ server: 'https://relay.example', email: 'host@example.com', token: 'tok' }, env);
    await mkdir(join(homeDir, '.opencloudsim'), { recursive: true });
    await writeFile(join(homeDir, '.opencloudsim', 'VERSION'), 'v1.2.3\n', 'utf8');
    const launchctl = recordingLaunchctl();
    await runCli(['start'], { ...deps, launchctl: launchctl.launchctl });

    let output = '';
    const running = await runCli(['status'], {
      ...deps,
      launchctl: launchctl.launchctl,
      write: (text) => {
        output += text;
      },
    });
    expect(running).toBe(0);
    expect(output).toContain('account: host@example.com');
    expect(output).toContain('server: https://relay.example');
    expect(output).toMatch(/node id: [0-9a-f-]{36}/);
    expect(output).toContain('service running: yes');
    expect(output).toContain('version: v1.2.3');
    expect(output).toContain(`log: ${join(homeDir, 'Library', 'Logs', 'OpenCloudSim', 'node.log')}`);

    launchctl.calls.length = 0;
    await runCli(['stop'], { ...deps, launchctl: launchctl.launchctl });
    output = '';
    await runCli(['status'], {
      ...deps,
      launchctl: launchctl.launchctl,
      write: (text) => {
        output += text;
      },
    });
    expect(output).toContain('service running: no');
  });

  test('uninstall stops the service and removes installed files, credentials, node id and logs', async () => {
    const { homeDir, env, deps } = await makeContext();
    await writeCredentials({ server: DEFAULT_SERVER, email: 'host@example.com', token: 'tok' }, env);
    const launchctl = recordingLaunchctl();
    await runCli(['start'], { ...deps, launchctl: launchctl.launchctl });
    const dataDir = env.OCS_DATA_DIR!;
    await mkdir(dataDir, { recursive: true });
    await writeFile(join(dataDir, 'node.json'), JSON.stringify({ nodeId: 'node-1' }), 'utf8');
    const logPath = join(homeDir, 'Library', 'Logs', 'OpenCloudSim', 'node.log');
    await mkdir(join(homeDir, 'Library', 'Logs', 'OpenCloudSim'), { recursive: true });
    await writeFile(logPath, 'log line\n', 'utf8');
    const localBin = join(homeDir, '.local', 'bin', 'opencloudsim');
    await mkdir(join(homeDir, '.local', 'bin'), { recursive: true });
    await writeFile(localBin, 'binary', 'utf8');
    launchctl.calls.length = 0;
    const sudoCalls: string[][] = [];

    const code = await runCli(['uninstall'], {
      ...deps,
      launchctl: launchctl.launchctl,
      exists: (path) => path === '/etc/sudoers.d/opencloudsim' || existsSync(path),
      sudo: async (args) => {
        sudoCalls.push(args);
        return { code: 0, stdout: '', stderr: '' };
      },
      write: () => {},
    });
    expect(code).toBe(0);
    expect(sudoCalls).toHaveLength(1);
    expect(sudoCalls[0]![0]).toBe('sh');
    expect(sudoCalls[0]![1]).toBe('-c');
    expect(sudoCalls[0]![2]).toContain('/etc/sudoers.d/opencloudsim');
    expect(sudoCalls[0]![2]).toContain('_ocsbuild');
    expect(launchctl.calls).toEqual([
      ['bootout', 'gui/501', join(homeDir, 'Library', 'LaunchAgents', 'org.opencloudsim.node.plist')],
      ['bootout', 'user/501', join(homeDir, 'Library', 'LaunchAgents', 'org.opencloudsim.node.plist')],
    ]);
    expect(existsSync(join(homeDir, '.opencloudsim'))).toBe(false);
    expect(existsSync(localBin)).toBe(false);
    expect(existsSync(join(dataDir, 'credentials.json'))).toBe(false);
    expect(existsSync(join(dataDir, 'node.json'))).toBe(false);
    expect(existsSync(logPath)).toBe(false);
    expect(existsSync(join(homeDir, 'Library', 'LaunchAgents', 'org.opencloudsim.node.plist'))).toBe(false);
  });
});

describe('version and help', () => {
  test('readCliVersion reads VERSION next to bin and falls back to dev', async () => {
    const home = await tempDir();
    const binDir = join(home, '.opencloudsim', 'bin');
    expect(await readCliVersion(binDir)).toBe('dev');
    await mkdir(join(home, '.opencloudsim'), { recursive: true });
    await writeFile(join(home, '.opencloudsim', 'VERSION'), 'node-v1.4.0\n', 'utf8');
    expect(await readCliVersion(binDir)).toBe('node-v1.4.0');
  });

  test('--version prints VERSION and help prints usage, both exit 0', async () => {
    const { homeDir, deps } = await makeContext();
    await mkdir(join(homeDir, '.opencloudsim'), { recursive: true });
    await writeFile(join(homeDir, '.opencloudsim', 'VERSION'), 'v2.0.0\n', 'utf8');
    let output = '';
    expect(
      await runCli(['--version'], {
        ...deps,
        write: (text) => {
          output += text;
        },
      }),
    ).toBe(0);
    expect(output).toBe('v2.0.0\n');

    output = '';
    expect(
      await runCli(['help'], {
        ...deps,
        write: (text) => {
          output += text;
        },
      }),
    ).toBe(0);
    expect(output).toContain('Usage: opencloudsim');
    expect(output).toContain('uninstall');
    expect(output).toContain('--relay');
  });
});
