import { afterEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  BUILDS_ROOT,
  GIT_TOKEN_ENV,
  MAX_UPLOAD_BYTES,
  encodeJob,
  inspectZip,
  parseBuildJob,
  parseXcodeList,
  parseXcodeOutput,
  pickProject,
  redactSecrets,
  runBuildRunner,
  workspaceInside,
  type BuildJob,
  type RunnerExec,
} from '../node/build-runner';

const tempDirs: string[] = [];

async function tempRoot(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'ocs-build-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

function outputCollector() {
  const chunks: string[] = [];
  return {
    write: (chunk: string) => {
      chunks.push(chunk);
    },
    events: (): any[] =>
      chunks
        .join('')
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line)),
    text: () => chunks.join(''),
  };
}

interface ZipFixtureEntry {
  name: string;
  data?: Uint8Array;
  unixMode?: number;
  flags?: number;
  declaredSize?: number;
}

function makeStoredZip(entries: ZipFixtureEntry[]): Uint8Array {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8');
    const data = Buffer.from(entry.data ?? new Uint8Array());
    const uncompressed = entry.declaredSize ?? data.length;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(entry.flags ?? 0, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt32LE(0, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(uncompressed, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    localParts.push(local, name, data);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE((3 << 8) | 20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(entry.flags ?? 0, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt32LE(0, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(uncompressed, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE((((entry.unixMode ?? 0o100644) & 0xffff) << 16) >>> 0, 38);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, name);
    offset += local.length + name.length + data.length;
  }
  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return new Uint8Array(Buffer.concat([...localParts, centralDir, eocd]));
}

const successFixture = [
  "CompileSwift normal arm64 /repo/App/App.swift (in target 'App' from project 'App')",
  "SwiftCompile normal arm64 Compiling\\ ContentView.swift /repo/App/ContentView.swift (in target 'App' from project 'App')",
  "CompileC /repo/DerivedData/App.build/Objects-normal/arm64/main.o /repo/App/main.m normal arm64 objective-c com.apple.compilers.llvm.clang.1_0.compiler (in target 'App' from project 'App')",
  "CompileSwiftSources normal arm64 com.apple.xcode.tools.swift.compiler (in target 'App' from project 'App')",
  'Ld /repo/DerivedData/Build/Products/Debug-iphonesimulator/App.app/App normal arm64',
  '** BUILD SUCCEEDED **',
].join('\n');

const compileErrorFixture = [
  'CompileSwift normal arm64 /repo/App/ContentView.swift',
  "/repo/App/ContentView.swift:12:5: error: cannot find 'foo' in scope",
  "/repo/App/AppDelegate.swift:3:15: warning: unused variable 'x'",
  "/repo/App/App.swift:8:9: error: expected '}'",
  "/repo/App/App.swift:8:9: error: expected '}'",
  '** BUILD FAILED **',
].join('\n');

const linkerErrorFixture = [
  'Ld /repo/App.app/App normal arm64',
  "ld: warning: ignoring duplicate libraries: '-lc++'",
  'ld: Undefined symbols:',
  '  "_main", referenced from:',
  'clang: error: linker command failed with exit code 1 (use -v to see invocation)',
].join('\n');

const missingSchemeFixture = [
  "xcodebuild: error: The project 'App.xcodeproj' does not contain a scheme named \"Nope\".",
  '** BUILD FAILED **',
].join('\n');

describe('xcodebuild output parser', () => {
  test('counts CompileSwift, SwiftCompile and CompileC lines and enters the building stage', () => {
    const parsed = parseXcodeOutput(successFixture);
    expect(parsed.compiled).toBe(3);
    expect(parsed.errors).toEqual([]);
    expect(parsed.events.filter((e) => e.event === 'compiled').map((e: any) => e.count)).toEqual([1, 2, 3]);
    const stages = parsed.events.filter((e) => e.event === 'stage').map((e: any) => e.stage);
    expect(stages).toEqual(['building']);
  });

  test('extracts path:line:col errors, ignores warnings, and deduplicates diagnostics', () => {
    const parsed = parseXcodeOutput(compileErrorFixture);
    expect(parsed.compiled).toBe(1);
    expect(parsed.errors).toEqual([
      { file: '/repo/App/ContentView.swift', line: 12, column: 5, message: "cannot find 'foo' in scope" },
      { file: '/repo/App/App.swift', line: 8, column: 9, message: "expected '}'" },
    ]);
  });

  test('extracts linker errors from ld: and error: lines without treating ld warnings as errors', () => {
    const parsed = parseXcodeOutput(linkerErrorFixture);
    expect(parsed.errors).toEqual([
      { file: '', line: 0, column: 0, message: 'ld: Undefined symbols:' },
      {
        file: '',
        line: 0,
        column: 0,
        message: 'clang: error: linker command failed with exit code 1 (use -v to see invocation)',
      },
    ]);
  });

  test('extracts a missing scheme error from xcodebuild output', () => {
    const parsed = parseXcodeOutput(missingSchemeFixture);
    expect(parsed.errors).toHaveLength(1);
    expect(parsed.errors[0]).toMatchObject({ file: '', line: 0, column: 0 });
    expect(parsed.errors[0]!.message).toContain('does not contain a scheme named');
  });

  test('detects dependency fetching and build preparation stages', () => {
    const parsed = parseXcodeOutput(
      ['Fetching https://github.com/example/pkg.git', 'Resolve Package Graph', 'Prepare build'].join('\n'),
    );
    const stages = parsed.events.filter((e) => e.event === 'stage').map((e: any) => e.stage);
    expect(stages).toEqual(['fetching', 'building']);
  });

  test('parses xcodebuild -list -json workspace and project output', () => {
    expect(
      parseXcodeList(JSON.stringify({ workspace: { path: '/x/App.xcworkspace', schemes: ['App', 'AppTests'] } })),
    ).toEqual(['App', 'AppTests']);
    expect(parseXcodeList('some preamble\n' + JSON.stringify({ project: { schemes: ['App'] } }))).toEqual(['App']);
    expect(parseXcodeList(JSON.stringify({ workspace: {} }))).toEqual([]);
    expect(() => parseXcodeList('not json')).toThrow();
  });
});

describe('project selection', () => {
  test('prefers the shallowest workspace and falls back to projects', () => {
    expect(pickProject(['App.xcodeproj', 'App.xcworkspace'])).toBe('App.xcworkspace');
    expect(pickProject(['App.xcodeproj', 'ios/App.xcworkspace'])).toBe('ios/App.xcworkspace');
    expect(pickProject(['nested/deep/App.xcworkspace', 'App.xcworkspace'])).toBe('App.xcworkspace');
    expect(pickProject(['a/App.xcworkspace', 'b/App.xcworkspace'])).toBe('a/App.xcworkspace');
    expect(pickProject(['b/App.xcodeproj', 'a/App.xcodeproj'])).toBe('a/App.xcodeproj');
    expect(pickProject(['README.md', 'App.swift'])).toBeNull();
  });
});

describe('job validation and redaction', () => {
  const job: BuildJob = {
    op: 'build',
    workspace: BUILDS_ROOT + '/session-1',
    source: { kind: 'git', url: 'https://github.com/o/r.git', branch: 'main', token: 'tok-secret' },
    scheme: 'App',
    simulatorUdid: 'SIM-1',
    timeoutMs: 60_000,
  };

  test('round-trips valid jobs, keeps the token inside the base64 job, and validates the workspace root', () => {
    expect(parseBuildJob(encodeJob(job))).toEqual(job);
    expect(parseBuildJob(encodeJob({ op: 'cleanup', workspace: BUILDS_ROOT + '/session-2' }))).toEqual({
      op: 'cleanup',
      workspace: BUILDS_ROOT + '/session-2',
    });
    expect(workspaceInside(BUILDS_ROOT + '/session-1', BUILDS_ROOT)).toBe(true);
    expect(workspaceInside(BUILDS_ROOT, BUILDS_ROOT)).toBe(false);
    expect(workspaceInside(BUILDS_ROOT + '/session-1/src', BUILDS_ROOT)).toBe(false);
    expect(workspaceInside(BUILDS_ROOT + '/../evil', BUILDS_ROOT)).toBe(false);
  });

  test('rejects path escapes, unsafe git arguments, and incomplete build jobs', () => {
    expect(() => parseBuildJob(encodeJob({ ...job, workspace: '/etc/passwd' }))).toThrow();
    expect(() => parseBuildJob(encodeJob({ ...job, workspace: BUILDS_ROOT + '/../evil' }))).toThrow();
    expect(() =>
      parseBuildJob(encodeJob({ ...job, source: { kind: 'git', url: 'file:///etc/passwd' } })),
    ).toThrow();
    expect(() =>
      parseBuildJob(encodeJob({ ...job, source: { kind: 'git', url: 'https://github.com/o/r.git', branch: '--upload-pack=x' } })),
    ).toThrow();
    expect(() => parseBuildJob(encodeJob({ ...job, scheme: '-evil' }))).toThrow();
    expect(() => parseBuildJob(encodeJob({ ...job, scheme: '' }))).toThrow();
    expect(() => parseBuildJob(encodeJob({ ...job, simulatorUdid: '' }))).toThrow();
    expect(() => parseBuildJob('not base64 json')).toThrow();
  });

  test('redacts the token from text', () => {
    expect(redactSecrets('push failed for tok-secret (tok-secret)', ['tok-secret'])).toBe('push failed for *** (***)');
    expect(redactSecrets('nothing here', [undefined, ''])).toBe('nothing here');
  });
});

describe('zip guards', () => {
  test('accepts safe zip entries and rejects traversal, absolute paths, symlinks, encryption and oversized archives', () => {
    const safe = inspectZip(
      makeStoredZip([
        { name: 'App/', data: new Uint8Array(0), unixMode: 0o040755 },
        { name: 'App/App.swift', data: new Uint8Array([1, 2, 3]) },
      ]),
    );
    expect(safe.map((entry) => entry.name)).toEqual(['App/', 'App/App.swift']);
    expect(() => inspectZip(makeStoredZip([{ name: '../evil.swift' }]))).toThrow(/escapes/);
    expect(() => inspectZip(makeStoredZip([{ name: '/etc/passwd' }]))).toThrow(/absolute/);
    expect(() => inspectZip(makeStoredZip([{ name: 'link', unixMode: 0o120777 }]))).toThrow(/symbolic link/);
    expect(() => inspectZip(makeStoredZip([{ name: 'secret', flags: 0x1 }]))).toThrow(/encrypted/);
    expect(() => inspectZip(makeStoredZip([{ name: 'big.bin', declaredSize: 20 }]), { maxUnpackedBytes: 10 })).toThrow(
      /limit/,
    );
    expect(() => inspectZip(new Uint8Array([1, 2, 3]))).toThrow(/valid zip/);
  });

  test('constants match the build limits', () => {
    expect(MAX_UPLOAD_BYTES).toBe(100 * 1024 * 1024);
  });
});

describe('build-runner schemes', () => {
  test('clones with a GIT_ASKPASS script, redacts the token, and lists schemes', async () => {
    const root = await tempRoot();
    const workspace = join(root, 'session-1');
    const out = outputCollector();
    const calls: string[][] = [];
    const token = 'ghs_supersecret';
    let askpassPath = '';
    let askpassScript = '';
    let askpassMode = 0;
    let cloneEnv: NodeJS.ProcessEnv | undefined;
    const run: RunnerExec = async (cmd, opts) => {
      calls.push(cmd);
      if (cmd[0] === 'git') {
        cloneEnv = opts?.env;
        askpassPath = opts?.env?.GIT_ASKPASS ?? '';
        askpassScript = await readFile(askpassPath, 'utf8');
        askpassMode = (await stat(askpassPath)).mode & 0o777;
        opts?.onLine?.('remote: rejected ghs_supersecret');
        opts?.onLine?.('Cloning into src...');
        await mkdir(join(workspace, 'src', 'App.xcworkspace'), { recursive: true });
        return { code: 0, stdout: '', stderr: '' };
      }
      if (cmd[0] === 'xcodebuild' && cmd.includes('-list')) {
        return {
          code: 0,
          stdout: JSON.stringify({
            workspace: { path: join(workspace, 'src', 'App.xcworkspace'), schemes: ['App', 'AppTests'] },
          }),
          stderr: '',
        };
      }
      return { code: 1, stdout: '', stderr: 'unexpected command ' + cmd.join(' ') };
    };
    const code = await runBuildRunner(
      encodeJob({
        op: 'schemes',
        workspace,
        source: { kind: 'git', url: 'https://github.com/o/r.git', branch: 'main', token },
        simulatorUdid: 'SIM-1',
        timeoutMs: 60_000,
      }),
      { buildsRoot: root, write: out.write, run, registerSignals: false },
    );
    expect(code).toBe(0);
    expect(calls[0]).toEqual([
      'git',
      'clone',
      '--depth',
      '1',
      '--branch',
      'main',
      '--',
      'https://github.com/o/r.git',
      join(workspace, 'src'),
    ]);
    expect(calls.join(' ')).not.toContain(token);
    expect(cloneEnv?.[GIT_TOKEN_ENV]).toBe(token);
    expect(cloneEnv?.GIT_TERMINAL_PROMPT).toBe('0');
    expect(askpassPath).toBe(join(workspace, '.ocs-git-askpass.sh'));
    expect(askpassScript).toContain(GIT_TOKEN_ENV);
    expect(askpassScript).not.toContain(token);
    if (process.platform !== 'win32') expect(askpassMode).toBe(0o700);
    expect(existsSync(askpassPath)).toBe(false);

    const listCmd = calls[1]!;
    expect(listCmd).toContain('-list');
    expect(listCmd).toContain('-json');
    expect(listCmd).toContain('-workspace');
    expect(listCmd).toContain(join(workspace, 'src', 'App.xcworkspace'));
    const events = out.events();
    expect(events.some((e) => e.event === 'stage' && e.stage === 'fetching')).toBe(true);
    expect(events.some((e) => e.event === 'stage' && e.stage === 'listing')).toBe(true);
    expect(events.find((e) => e.event === 'result')).toMatchObject({
      status: 'succeeded',
      schemes: ['App', 'AppTests'],
      compiled: 0,
      errors: [],
    });
    expect(out.text()).not.toContain(token);
    expect(out.text()).toContain('remote: rejected ***');
  });

  test('refuses a zip upload with a traversal entry before unpacking', async () => {
    const root = await tempRoot();
    const workspace = join(root, 'session-1');
    await mkdir(workspace, { recursive: true });
    await writeFile(join(workspace, 'upload.zip'), makeStoredZip([{ name: '../escape.txt', data: new Uint8Array([1]) }]));
    const out = outputCollector();
    let called = false;
    const run: RunnerExec = async () => {
      called = true;
      return { code: 0, stdout: '', stderr: '' };
    };
    const code = await runBuildRunner(
      encodeJob({ op: 'schemes', workspace, source: { kind: 'zip' }, timeoutMs: 60_000 }),
      { buildsRoot: root, write: out.write, run, registerSignals: false },
    );
    expect(code).toBe(1);
    expect(called).toBe(false);
    const result = out.events().find((e) => e.event === 'result');
    expect(result.status).toBe('failed');
    expect(result.message).toContain('escapes the workspace');
  });

  test('fails when the command times out', async () => {
    const root = await tempRoot();
    const workspace = join(root, 'session-1');
    const out = outputCollector();
    const run: RunnerExec = async () => ({ code: -1, stdout: '', stderr: '', timedOut: true });
    const code = await runBuildRunner(
      encodeJob({
        op: 'schemes',
        workspace,
        source: { kind: 'git', url: 'https://github.com/o/r.git' },
        timeoutMs: 1000,
      }),
      { buildsRoot: root, write: out.write, run, registerSignals: false },
    );
    expect(code).toBe(1);
    const result = out.events().find((e) => e.event === 'result');
    expect(result.status).toBe('failed');
    expect(result.message).toContain('timed out');
  });

  test('stops the running command and reports cancelled when the job is aborted', async () => {
    const root = await tempRoot();
    const workspace = join(root, 'session-1');
    const out = outputCollector();
    let started!: () => void;
    const startedPromise = new Promise<void>((resolve) => {
      started = resolve;
    });
    const run: RunnerExec = async (_cmd, opts) => {
      started();
      return await new Promise((resolve) => {
        if (opts?.signal?.aborted) {
          resolve({ code: -1, stdout: '', stderr: '', aborted: true });
          return;
        }
        opts?.signal?.addEventListener(
          'abort',
          () => resolve({ code: -1, stdout: '', stderr: '', aborted: true }),
          { once: true },
        );
      });
    };
    const controller = new AbortController();
    const pending = runBuildRunner(
      encodeJob({
        op: 'schemes',
        workspace,
        source: { kind: 'git', url: 'https://github.com/o/r.git' },
        timeoutMs: 60_000,
      }),
      {
        buildsRoot: root,
        write: out.write,
        run,
        registerSignals: false,
        signal: controller.signal,
      },
    );
    await startedPromise;
    controller.abort();
    const code = await pending;
    expect(code).toBe(1);
    expect(out.events().find((e) => e.event === 'result').status).toBe('cancelled');
  });
});

describe('build-runner build', () => {
  test('builds with derived data in the workspace and locates the built .app', async () => {
    const root = await tempRoot();
    const workspace = join(root, 'session-1');
    const out = outputCollector();
    const calls: Array<{ cmd: string[]; env?: NodeJS.ProcessEnv }> = [];
    const appPath = join(workspace, 'DerivedData', 'Build', 'Products', 'Debug-iphonesimulator', 'App.app');
    const fixture = [
      'CompileSwift normal arm64 /x/App.swift',
      'SwiftCompile normal arm64 Compiling\\ Second.swift /x/Second.swift',
      'CompileC /x/main.o /x/main.m normal arm64 objective-c',
      'Ld /x/App normal arm64',
      '** BUILD SUCCEEDED **',
    ];
    const run: RunnerExec = async (cmd, opts) => {
      calls.push({ cmd, env: opts?.env });
      if (cmd[0] === 'git') {
        await mkdir(join(workspace, 'src', 'App.xcodeproj'), { recursive: true });
        return { code: 0, stdout: '', stderr: '' };
      }
      if (cmd[0] === 'xcodebuild' && cmd.includes('-list')) {
        return { code: 0, stdout: JSON.stringify({ project: { schemes: ['App'] } }), stderr: '' };
      }
      if (cmd[0] === 'xcodebuild') {
        await mkdir(appPath, { recursive: true });
        for (const line of fixture) opts?.onLine?.(line);
        return { code: 0, stdout: fixture.join('\n'), stderr: '' };
      }
      return { code: 1, stdout: '', stderr: 'unexpected' };
    };
    const code = await runBuildRunner(
      encodeJob({
        op: 'build',
        workspace,
        source: { kind: 'git', url: 'https://github.com/o/r.git' },
        scheme: 'App',
        simulatorUdid: 'SIM-1',
        timeoutMs: 60_000,
      }),
      { buildsRoot: root, write: out.write, run, registerSignals: false },
    );
    expect(code).toBe(0);
    const buildCall = calls.find((entry) => entry.cmd[0] === 'xcodebuild' && !entry.cmd.includes('-list'))!;
    expect(buildCall.cmd).toEqual([
      'xcodebuild',
      '-scheme',
      'App',
      '-sdk',
      'iphonesimulator',
      '-destination',
      'id=SIM-1',
      '-derivedDataPath',
      join(workspace, 'DerivedData'),
      '-project',
      join(workspace, 'src', 'App.xcodeproj'),
      'CODE_SIGNING_ALLOWED=NO',
      'build',
    ]);
    expect(buildCall.env?.HOME).toBe(workspace);
    expect(buildCall.env?.TMPDIR).toBe(join(workspace, 'tmp'));
    const events = out.events();
    const stages = events.filter((e) => e.event === 'stage').map((e) => e.stage);
    expect(stages).toEqual(['fetching', 'listing', 'building']);
    expect(events.filter((e) => e.event === 'compiled').map((e) => e.count)).toEqual([1, 2, 3]);
    expect(events.find((e) => e.event === 'result')).toMatchObject({
      status: 'succeeded',
      compiled: 3,
      errors: [],
      appPath,
    });
  });

  test('reports the missing scheme error from xcodebuild', async () => {
    const root = await tempRoot();
    const workspace = join(root, 'session-1');
    const out = outputCollector();
    const failure = missingSchemeFixture.split('\n');
    const run: RunnerExec = async (cmd, opts) => {
      if (cmd[0] === 'git') {
        await mkdir(join(workspace, 'src', 'App.xcodeproj'), { recursive: true });
        return { code: 0, stdout: '', stderr: '' };
      }
      if (cmd[0] === 'xcodebuild') {
        for (const line of failure) opts?.onLine?.(line);
        return { code: 65, stdout: failure.join('\n'), stderr: '' };
      }
      return { code: 1, stdout: '', stderr: 'unexpected' };
    };
    const code = await runBuildRunner(
      encodeJob({
        op: 'build',
        workspace,
        source: { kind: 'git', url: 'https://github.com/o/r.git' },
        scheme: 'Nope',
        simulatorUdid: 'SIM-1',
        timeoutMs: 60_000,
      }),
      { buildsRoot: root, write: out.write, run, registerSignals: false },
    );
    expect(code).toBe(1);
    const result = out.events().find((e) => e.event === 'result');
    expect(result.status).toBe('failed');
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toMatchObject({ file: '', line: 0, column: 0 });
    expect(result.errors[0].message).toContain('does not contain a scheme named');
    expect(result.message).toContain('does not contain a scheme named');
  });
});

describe('build-runner upload and cleanup', () => {
  test('streams uploads into workspace/upload.zip and verifies size cap and checksum', async () => {
    const root = await tempRoot();
    const workspace = join(root, 'session-1');
    const payload = new Uint8Array([1, 2, 3, 4, 5]);
    const sha = createHash('sha256').update(payload).digest('hex');
    const out = outputCollector();
    let code = await runBuildRunner(
      encodeJob({ op: 'upload', workspace, sha256: sha, maxBytes: 1024, timeoutMs: 60_000 }),
      { buildsRoot: root, write: out.write, stdin: payload, registerSignals: false },
    );
    expect(code).toBe(0);
    expect(new Uint8Array(await readFile(join(workspace, 'upload.zip')))).toEqual(payload);
    expect(out.events().find((e) => e.event === 'result')).toMatchObject({
      status: 'succeeded',
      bytes: 5,
      sha256: sha,
    });

    const mismatchOut = outputCollector();
    code = await runBuildRunner(
      encodeJob({ op: 'upload', workspace, sha256: '0'.repeat(64), timeoutMs: 60_000 }),
      { buildsRoot: root, write: mismatchOut.write, stdin: payload, registerSignals: false },
    );
    expect(code).toBe(1);
    expect(mismatchOut.events().find((e) => e.event === 'result').message).toContain('checksum');
    expect(existsSync(join(workspace, 'upload.zip'))).toBe(false);

    const cappedOut = outputCollector();
    code = await runBuildRunner(
      encodeJob({ op: 'upload', workspace, maxBytes: 4, timeoutMs: 60_000 }),
      { buildsRoot: root, write: cappedOut.write, stdin: payload, registerSignals: false },
    );
    expect(code).toBe(1);
    expect(cappedOut.events().find((e) => e.event === 'result').message).toMatch(/limit/);
    expect(existsSync(join(workspace, 'upload.zip'))).toBe(false);
  });

  test('cleanup removes the session workspace and refuses invalid jobs', async () => {
    const root = await tempRoot();
    const workspace = join(root, 'session-1');
    await mkdir(workspace, { recursive: true });
    await writeFile(join(workspace, 'file.txt'), 'x');
    const out = outputCollector();
    const code = await runBuildRunner(encodeJob({ op: 'cleanup', workspace }), {
      buildsRoot: root,
      write: out.write,
      registerSignals: false,
    });
    expect(code).toBe(0);
    expect(existsSync(workspace)).toBe(false);
    expect(out.events().find((e) => e.event === 'result').status).toBe('succeeded');

    const badOut = outputCollector();
    expect(
      await runBuildRunner(encodeJob({ op: 'cleanup', workspace: '/etc' }), {
        buildsRoot: root,
        write: badOut.write,
        registerSignals: false,
      }),
    ).toBe(1);
    expect(badOut.events()[0]).toMatchObject({ event: 'result', status: 'failed' });

    const garbageOut = outputCollector();
    expect(
      await runBuildRunner('not-base64-json', {
        buildsRoot: root,
        write: garbageOut.write,
        registerSignals: false,
      }),
    ).toBe(1);
    expect(garbageOut.events()[0].status).toBe('failed');
  });
});
