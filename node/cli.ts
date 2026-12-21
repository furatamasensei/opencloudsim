// Host CLI for the headless OpenCloudSim node (login, service management, foreground run).
import { spawn } from 'node:child_process';
import { existsSync, openSync } from 'node:fs';
import { chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { SimulatorManager } from '../server/utils/simulator-manager';
import { runBuildRunner } from './build-runner';
import {
  loadOrCreateNodeId,
  nodeDataDir,
  RelayClient,
  type RelayClientOptions,
  type RelayEvent,
  type RelayManager,
} from './relay';

export const DEFAULT_SERVER = 'https://opencloudsim.pratamatama1024.workers.dev';
export const LAUNCH_AGENT_LABEL = 'org.opencloudsim.node';
export const EXPIRED_MESSAGE = 'sign-in expired, run opencloudsim login';
export const LOGIN_RETRY_DELAYS_MS = [2000, 4000, 8000, 16000, 30000];
export const BUILD_SUDOERS_PATH = '/etc/sudoers.d/opencloudsim';
export const BUILD_WORKSPACE_ROOT = '/Users/Shared/OpenCloudSim/builds';
export const BUILD_ACCOUNT_RECORD = '/var/db/dslocal/nodes/Default/users/_ocsbuild.plist';
export const UNINSTALL_BUILD_COMMAND =
  "rm -f /etc/sudoers.d/opencloudsim; rm -rf /Users/Shared/OpenCloudSim/builds; rmdir /Users/Shared/OpenCloudSim 2>/dev/null || true; if dscl . -read /Users/_ocsbuild >/dev/null 2>&1; then sysadminctl -deleteUser _ocsbuild >/dev/null 2>&1 || dscl . -delete /Users/_ocsbuild; fi";

export interface Credentials {
  server: string;
  email: string;
  token: string;
}

export interface ParsedArgs {
  command: string | null;
  positional: string[];
  flags: Record<string, string | boolean>;
}

export interface LaunchctlResult {
  code: number;
  stdout: string;
  stderr: string;
}

export type Launchctl = (args: string[]) => Promise<LaunchctlResult>;
export type SudoFn = (args: string[]) => Promise<LaunchctlResult>;
/** Starts `bin args` in the background with output appended to logPath; returns its pid. */
export type SpawnDetached = (bin: string, args: string[], logPath: string) => number;

function defaultSpawnDetached(bin: string, args: string[], logPath: string): number {
  const out = openSync(logPath, 'a');
  const child = spawn(bin, args, { detached: true, stdio: ['ignore', out, out] });
  child.unref();
  return child.pid ?? 0;
}

function defaultIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export type CliManager = RelayManager & {
  dispose?: () => Promise<void>;
  stop?: () => Promise<void>;
};

export interface CliDeps {
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  binDir?: string;
  uid?: number;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  prompt?: (question: string) => Promise<string>;
  promptHidden?: (question: string) => Promise<string>;
  write?: (text: string) => void;
  now?: () => Date;
  exists?: (path: string) => boolean;
  launchctl?: Launchctl;
  spawnDetached?: SpawnDetached;
  isAlive?: (pid: number) => boolean;
  kill?: (pid: number) => void;
  sudo?: SudoFn;
  createManager?: (opts: { log: (line: string) => void }) => CliManager;
  createRelay?: (opts: RelayClientOptions) => RelayClient;
  registerSignals?: boolean;
}

export interface CliContext {
  env: NodeJS.ProcessEnv;
  homeDir: string;
  binDir: string;
  uid: number;
  fetchImpl: typeof fetch;
  sleep: (ms: number) => Promise<void>;
  prompt: (question: string) => Promise<string>;
  promptHidden: (question: string) => Promise<string>;
  write: (text: string) => void;
  now: () => Date;
  exists: (path: string) => boolean;
  launchctl: Launchctl;
  spawnDetached: SpawnDetached;
  isAlive: (pid: number) => boolean;
  kill: (pid: number) => void;
  sudo: SudoFn;
  createManager: (opts: { log: (line: string) => void }) => CliManager;
  createRelay: (opts: RelayClientOptions) => RelayClient;
  registerSignals: boolean;
}

export interface CliPaths {
  installRoot: string;
  binDir: string;
  launchAgentDir: string;
  launchAgentPath: string;
  logDir: string;
  logPath: string;
  pidPath: string;
  localBinPath: string;
  dataDir: string;
  credentialsPath: string;
  nodeJsonPath: string;
  versionPath: string;
}

export interface LoginRequestOptions {
  server: string;
  email: string;
  password: string;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  onRetry?: (retry: number, delayMs: number, message: string) => void;
  retryDelaysMs?: number[];
}

export type LoginRequestResult =
  | { ok: true; token: string }
  | { ok: false; kind: 'invalid' | 'network' | 'error'; message: string };

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function normalizeServer(server: string): string {
  return server.trim().replace(/\/+$/, '');
}

function flagString(flags: Record<string, string | boolean>, name: string): string | undefined {
  const value = flags[name];
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

export function parseArgs(argv: string[]): ParsedArgs {
  const flags: Record<string, string | boolean> = {};
  const positional: string[] = [];
  const booleanFlags = new Set(['version', 'help']);
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;
    if (token === '--') {
      positional.push(...argv.slice(i + 1));
      break;
    }
    if (token.startsWith('--')) {
      const eq = token.indexOf('=');
      const name = eq >= 0 ? token.slice(2, eq) : token.slice(2);
      if (booleanFlags.has(name)) {
        flags[name] = true;
      } else if (eq >= 0) {
        flags[name] = token.slice(eq + 1);
      } else {
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith('--')) {
          flags[name] = next;
          i++;
        } else {
          flags[name] = true;
        }
      }
      continue;
    }
    if (token === '-h' || token === '-v') {
      flags[token === '-h' ? 'help' : 'version'] = true;
      continue;
    }
    positional.push(token);
  }
  return { command: positional[0] ?? null, positional, flags };
}

function xmlEscape(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export function renderLaunchAgentPlist(opts: { binPath: string; logPath: string }): string {
  const binPath = xmlEscape(opts.binPath);
  const logPath = xmlEscape(opts.logPath);
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LAUNCH_AGENT_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${binPath}</string>
    <string>run</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>ThrottleInterval</key>
  <integer>10</integer>
  <key>StandardOutPath</key>
  <string>${logPath}</string>
  <key>StandardErrorPath</key>
  <string>${logPath}</string>
</dict>
</plist>
`;
}

export function credentialsFile(env: NodeJS.ProcessEnv = process.env): string {
  return join(nodeDataDir(env), 'credentials.json');
}

export async function readCredentials(env: NodeJS.ProcessEnv = process.env): Promise<Credentials | null> {
  try {
    const parsed = JSON.parse(await readFile(credentialsFile(env), 'utf8')) as Record<string, unknown>;
    if (
      parsed &&
      typeof parsed.server === 'string' &&
      parsed.server.trim() &&
      typeof parsed.email === 'string' &&
      parsed.email.trim() &&
      typeof parsed.token === 'string' &&
      parsed.token.trim()
    ) {
      return { server: parsed.server, email: parsed.email, token: parsed.token };
    }
  } catch {}
  return null;
}

export async function writeCredentials(creds: Credentials, env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const file = credentialsFile(env);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, `${JSON.stringify(creds, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  await chmod(file, 0o600);
}

export async function deleteCredentials(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  await rm(credentialsFile(env), { force: true });
}

export function runEnvDefaults(
  binDir: string,
  env: NodeJS.ProcessEnv = process.env,
  exists: (path: string) => boolean = existsSync,
): NodeJS.ProcessEnv {
  const root = dirname(binDir);
  const out: NodeJS.ProcessEnv = { ...env };
  if (!out.IOS_CAPTURE_BIN) out.IOS_CAPTURE_BIN = join(binDir, 'opencloudsim-capture');
  if (!out.IOS_VIDEO_FPS) out.IOS_VIDEO_FPS = '60';
  if (!out.IOS_VIDEO_SCALE) out.IOS_VIDEO_SCALE = '0.75';
  const developerDir = join(root, 'xcode', 'Xcode.app', 'Contents', 'Developer');
  if (!out.DEVELOPER_DIR && exists(developerDir)) out.DEVELOPER_DIR = developerDir;
  const pathParts = [join(root, 'idb-companion', 'bin'), join(root, 'venv', 'bin')];
  if (out.PATH) pathParts.push(out.PATH);
  out.PATH = pathParts.join(delimiter);
  return out;
}

export function relayUrlForServer(server: string): string {
  const base = normalizeServer(server || DEFAULT_SERVER);
  if (/^wss?:\/\//i.test(base)) return base;
  if (/^https?:\/\//i.test(base)) return base.replace(/^http/i, 'ws');
  return `wss://${base}`;
}

export async function loginWithRetry(opts: LoginRequestOptions): Promise<LoginRequestResult> {
  const server = normalizeServer(opts.server);
  const fetchImpl = opts.fetchImpl ?? ((input, init) => fetch(input, init));
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const delays = opts.retryDelaysMs ?? LOGIN_RETRY_DELAYS_MS;
  let lastMessage = 'network error';
  for (let attempt = 0; attempt <= delays.length; attempt++) {
    let response: Response;
    try {
      response = await fetchImpl(`${server}/api/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: opts.email, password: opts.password }),
      });
    } catch (error) {
      lastMessage = errorMessage(error);
      if (attempt < delays.length) {
        const delayMs = delays[attempt]!;
        opts.onRetry?.(attempt + 1, delayMs, lastMessage);
        await sleep(delayMs);
        continue;
      }
      return { ok: false, kind: 'network', message: lastMessage };
    }
    let body: Record<string, unknown> | null = null;
    try {
      body = (await response.json()) as Record<string, unknown>;
    } catch {}
    if (response.status === 401 || response.status === 400) {
      return {
        ok: false,
        kind: 'invalid',
        message: typeof body?.error === 'string' ? body.error : 'invalid email or password',
      };
    }
    if (!response.ok) {
      return {
        ok: false,
        kind: 'error',
        message: typeof body?.error === 'string' ? body.error : `server returned ${response.status}`,
      };
    }
    const token = body && typeof body.token === 'string' ? body.token : '';
    if (!token) return { ok: false, kind: 'error', message: 'server response has no token' };
    return { ok: true, token };
  }
  return { ok: false, kind: 'network', message: lastMessage };
}

export function cliPaths(homeDir: string, binDir: string, env: NodeJS.ProcessEnv): CliPaths {
  const installRoot = dirname(binDir);
  const launchAgentDir = join(homeDir, 'Library', 'LaunchAgents');
  const logDir = join(homeDir, 'Library', 'Logs', 'OpenCloudSim');
  const dataDir = nodeDataDir(env);
  return {
    installRoot,
    binDir,
    launchAgentDir,
    launchAgentPath: join(launchAgentDir, `${LAUNCH_AGENT_LABEL}.plist`),
    logDir,
    logPath: join(logDir, 'node.log'),
    pidPath: join(logDir, 'node.pid'),
    localBinPath: join(homeDir, '.local', 'bin', 'opencloudsim'),
    dataDir,
    credentialsPath: join(dataDir, 'credentials.json'),
    nodeJsonPath: join(dataDir, 'node.json'),
    versionPath: join(installRoot, 'VERSION'),
  };
}

export async function readCliVersion(binDir: string): Promise<string> {
  try {
    const value = (await readFile(join(dirname(binDir), 'VERSION'), 'utf8')).trim();
    if (value) return value;
  } catch {}
  return 'dev';
}

export function spawnLaunchctl(args: string[]): Promise<LaunchctlResult> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result: LaunchctlResult) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn('launchctl', args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    } catch (error) {
      finish({ code: -1, stdout: '', stderr: errorMessage(error) });
      return;
    }
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr?.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', (error) => finish({ code: -1, stdout, stderr: error.message }));
    child.on('close', (code) => finish({ code: code ?? -1, stdout, stderr }));
  });
}

export function spawnSudo(args: string[]): Promise<LaunchctlResult> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result: LaunchctlResult) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn('sudo', args, { stdio: ['inherit', 'pipe', 'pipe'], windowsHide: true });
    } catch (error) {
      finish({ code: -1, stdout: '', stderr: errorMessage(error) });
      return;
    }
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (chunk: Buffer | string) => {
      stdout += chunk.toString();
    });
    child.stderr?.on('data', (chunk: Buffer | string) => {
      stderr += chunk.toString();
    });
    child.on('error', (error) => finish({ code: -1, stdout, stderr: error.message }));
    child.on('close', (code) => finish({ code: code ?? -1, stdout, stderr }));
  });
}

async function defaultPrompt(question: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return await rl.question(question);
  } finally {
    rl.close();
  }
}

async function defaultPromptHidden(question: string): Promise<string> {
  if (!process.stdin.isTTY) return defaultPrompt(question);
  return await new Promise<string>((resolve, reject) => {
    const stdin = process.stdin;
    const stdout = process.stdout;
    stdout.write(question);
    let value = '';
    const raw = stdin as unknown as { setRawMode?: (mode: boolean) => void; isRaw?: boolean };
    const wasRaw = Boolean(raw.isRaw);
    const cleanup = () => {
      stdin.removeListener('data', onData);
      stdin.removeListener('end', onEnd);
      raw.setRawMode?.(wasRaw);
      stdin.pause();
    };
    const finish = (error?: Error) => {
      stdout.write('\n');
      cleanup();
      if (error) reject(error);
      else resolve(value);
    };
    const onData = (chunk: string | Buffer) => {
      for (const ch of chunk.toString('utf8')) {
        if (ch === '\r' || ch === '\n') {
          finish();
          return;
        }
        if (ch === '\u0003') {
          finish(new Error('cancelled'));
          return;
        }
        if (ch === '\u007f' || ch === '\b') {
          value = value.slice(0, -1);
          continue;
        }
        if (ch >= ' ') value += ch;
      }
    };
    const onEnd = () => finish();
    raw.setRawMode?.(true);
    stdin.resume();
    stdin.on('data', onData);
    stdin.on('end', onEnd);
  });
}

export function resolveContext(deps: CliDeps = {}): CliContext {
  const env = deps.env ?? process.env;
  const homeDir = deps.homeDir ?? homedir();
  const binDir = deps.binDir ?? join(homeDir, '.opencloudsim', 'bin');
  return {
    env,
    homeDir,
    binDir,
    uid: deps.uid ?? (typeof process.getuid === 'function' ? process.getuid() : 0),
    fetchImpl: deps.fetchImpl ?? ((input, init) => fetch(input, init)),
    sleep: deps.sleep ?? ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms))),
    prompt: deps.prompt ?? defaultPrompt,
    promptHidden: deps.promptHidden ?? defaultPromptHidden,
    write: deps.write ?? ((text) => { process.stdout.write(text); }),
    now: deps.now ?? (() => new Date()),
    exists: deps.exists ?? ((path) => existsSync(path)),
    launchctl: deps.launchctl ?? spawnLaunchctl,
    spawnDetached: deps.spawnDetached ?? defaultSpawnDetached,
    isAlive: deps.isAlive ?? defaultIsAlive,
    kill: deps.kill ?? ((pid) => { process.kill(pid, 'SIGTERM'); }),
    sudo: deps.sudo ?? spawnSudo,
    createManager: deps.createManager ?? ((opts) => new SimulatorManager({ log: opts.log })),
    createRelay: deps.createRelay ?? ((opts) => new RelayClient(opts)),
    registerSignals: deps.registerSignals ?? true,
  };
}

async function checkRelayAuth(
  server: string,
  token: string,
  fetchImpl: typeof fetch,
): Promise<'ok' | 'expired' | 'unavailable'> {
  try {
    const abort = AbortSignal as unknown as { timeout?: (ms: number) => AbortSignal };
    const response = await fetchImpl(`${normalizeServer(server)}/api/me`, {
      headers: { Authorization: `Bearer ${token}` },
      ...(typeof abort.timeout === 'function' ? { signal: abort.timeout(5000) } : {}),
    });
    return response.status === 401 ? 'expired' : 'ok';
  } catch {
    return 'unavailable';
  }
}

async function loginCommand(flags: Record<string, string | boolean>, ctx: CliContext): Promise<number> {
  const existing = await readCredentials(ctx.env);
  const server = normalizeServer(flagString(flags, 'server') ?? existing?.server ?? DEFAULT_SERVER);
  let email = flagString(flags, 'email') ?? '';
  if (!email) {
    try {
      email = (await ctx.prompt('Email: ')).trim();
    } catch {
      return 1;
    }
  }
  if (!email) {
    ctx.write('email is required\n');
    return 1;
  }
  for (let attempt = 1; attempt <= 3; attempt++) {
    let password: string;
    try {
      password = await ctx.promptHidden('Password: ');
    } catch {
      return 1;
    }
    const result = await loginWithRetry({
      server,
      email,
      password,
      fetchImpl: ctx.fetchImpl,
      sleep: ctx.sleep,
      onRetry: (retry, delayMs) => {
        ctx.write(`retrying (${retry}/5) in ${Math.round(delayMs / 1000)}s: login\n`);
      },
    });
    if (result.ok) {
      await writeCredentials({ server, email, token: result.token }, ctx.env);
      ctx.write(`signed in as ${email}\n`);
      return 0;
    }
    if (result.kind === 'invalid') {
      ctx.write(`sign-in failed: ${result.message}\n`);
      if (attempt < 3) ctx.write(`try again (${3 - attempt} attempts left)\n`);
      continue;
    }
    ctx.write(`sign-in failed: ${result.message}\n`);
    return 1;
  }
  ctx.write('sign-in failed: too many attempts\n');
  return 1;
}

async function startCommand(ctx: CliContext): Promise<number> {
  const creds = await readCredentials(ctx.env);
  if (!creds) {
    ctx.write('not signed in, run opencloudsim login\n');
    return 1;
  }
  const paths = cliPaths(ctx.homeDir, ctx.binDir, ctx.env);
  await mkdir(paths.launchAgentDir, { recursive: true });
  await mkdir(paths.logDir, { recursive: true });
  const plist = renderLaunchAgentPlist({ binPath: join(ctx.binDir, 'opencloudsim'), logPath: paths.logPath });
  await writeFile(paths.launchAgentPath, plist, 'utf8');
  // gui/<uid> exists only with a desktop login; a headless account (SSH, server Mac) uses user/<uid>.
  let result = { code: 1, stdout: '', stderr: '' };
  for (const domain of [`gui/${ctx.uid}`, `user/${ctx.uid}`]) {
    await ctx.launchctl(['bootout', domain, paths.launchAgentPath]);
    result = await ctx.launchctl(['bootstrap', domain, paths.launchAgentPath]);
    if (result.code === 0) break;
  }
  if (result.code === 0) {
    ctx.write('service started\n');
    return 0;
  }
  // No desktop login (a headless Mac reached over SSH): launchd refuses agents, so run detached instead.
  await rm(paths.launchAgentPath, { force: true });
  await stopDetached(ctx, paths);
  const pid = ctx.spawnDetached(join(ctx.binDir, 'opencloudsim'), ['run'], paths.logPath);
  if (!pid) {
    ctx.write(`could not start service: ${result.stderr.trim() || `launchctl exited ${result.code}`}\n`);
    return 1;
  }
  await writeFile(paths.pidPath, `${pid}\n`, 'utf8');
  ctx.write('service started in the background (no desktop login: run opencloudsim start again after a restart)\n');
  return 0;
}

async function readPid(path: string): Promise<number | null> {
  try {
    const pid = Number((await readFile(path, 'utf8')).trim());
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

async function stopDetached(ctx: CliContext, paths: CliPaths): Promise<void> {
  const pid = await readPid(paths.pidPath);
  if (pid !== null && ctx.isAlive(pid)) ctx.kill(pid);
  await rm(paths.pidPath, { force: true });
}

async function stopCommand(ctx: CliContext): Promise<number> {
  const paths = cliPaths(ctx.homeDir, ctx.binDir, ctx.env);
  await ctx.launchctl(['bootout', `gui/${ctx.uid}`, paths.launchAgentPath]);
  await ctx.launchctl(['bootout', `user/${ctx.uid}`, paths.launchAgentPath]);
  await rm(paths.launchAgentPath, { force: true });
  await stopDetached(ctx, paths);
  return 0;
}

async function logoutCommand(ctx: CliContext): Promise<number> {
  await stopCommand(ctx);
  await deleteCredentials(ctx.env);
  ctx.write('signed out\n');
  return 0;
}

async function statusCommand(ctx: CliContext): Promise<number> {
  const creds = await readCredentials(ctx.env);
  const paths = cliPaths(ctx.homeDir, ctx.binDir, ctx.env);
  let nodeId = 'unknown';
  try {
    nodeId = await loadOrCreateNodeId(paths.dataDir);
  } catch {}
  const version = await readCliVersion(ctx.binDir);
  ctx.write(`account: ${creds?.email ?? 'not signed in'}\n`);
  ctx.write(`server: ${creds?.server ?? DEFAULT_SERVER}\n`);
  ctx.write(`node id: ${nodeId}\n`);
  const pid = await readPid(paths.pidPath);
  const running = ctx.exists(paths.launchAgentPath) || (pid !== null && ctx.isAlive(pid));
  ctx.write(`service running: ${running ? 'yes' : 'no'}\n`);
  ctx.write(`version: ${version}\n`);
  ctx.write(`log: ${paths.logPath}\n`);
  return 0;
}

async function uninstallCommand(ctx: CliContext): Promise<number> {
  await stopCommand(ctx);
  const paths = cliPaths(ctx.homeDir, ctx.binDir, ctx.env);
  await rm(paths.installRoot, { recursive: true, force: true });
  const homeRoot = join(ctx.homeDir, '.opencloudsim');
  if (homeRoot !== paths.installRoot) await rm(homeRoot, { recursive: true, force: true });
  await rm(paths.localBinPath, { force: true });
  await rm(paths.dataDir, { recursive: true, force: true });
  await rm(paths.logDir, { recursive: true, force: true });
  const hasBuildSetup =
    ctx.exists(BUILD_SUDOERS_PATH) ||
    ctx.exists(BUILD_WORKSPACE_ROOT) ||
    ctx.exists(BUILD_ACCOUNT_RECORD);
  if (hasBuildSetup) {
    let result: LaunchctlResult;
    try {
      result = await ctx.sudo(['sh', '-c', UNINSTALL_BUILD_COMMAND]);
    } catch (error) {
      result = { code: -1, stdout: '', stderr: errorMessage(error) };
    }
    if (result.code === 0) ctx.write('removed build account and sudo rule\n');
    else ctx.write('warning: could not remove the build account (sudo failed)\n');
  }
  ctx.write('uninstalled\n');
  return 0;
}

async function runCommand(flags: Record<string, string | boolean>, ctx: CliContext): Promise<number> {
  const log = (line: string) => ctx.write(`${ctx.now().toISOString()} ${line}\n`);
  const creds = await readCredentials(ctx.env);
  if (!creds) {
    log('not signed in, run opencloudsim login');
    return 1;
  }
  const device = flagString(flags, 'device');
  const baseEnv: NodeJS.ProcessEnv = { ...ctx.env };
  if (device) baseEnv.IOS_SIM_DEVICE = device;
  const resolved = runEnvDefaults(ctx.binDir, baseEnv, ctx.exists);
  const target = ctx.env === process.env ? process.env : ctx.env;
  for (const [key, value] of Object.entries(resolved)) {
    if (value !== undefined) target[key] = value;
  }
  const server = normalizeServer(creds.server || DEFAULT_SERVER);
  const paths = cliPaths(ctx.homeDir, ctx.binDir, target);
  let nodeId: string;
  try {
    nodeId = await loadOrCreateNodeId(paths.dataDir);
  } catch (error) {
    log(`failed to load node id: ${errorMessage(error)}`);
    return 1;
  }
  const auth = await checkRelayAuth(server, creds.token, ctx.fetchImpl);
  if (auth === 'expired') {
    log(EXPIRED_MESSAGE);
    return 0;
  }
  const manager = ctx.createManager({ log });
  let settled = false;
  let client: RelayClient | null = null;
  let finish!: (code: number) => void;
  const done = new Promise<number>((resolve) => {
    finish = resolve;
  });
  let shutdown: (code: number) => Promise<void>;
  const onSignal = () => {
    void shutdown(0);
  };
  const cleanup = () => {
    if (ctx.registerSignals) {
      process.removeListener('SIGTERM', onSignal);
      process.removeListener('SIGINT', onSignal);
    }
  };
  shutdown = async (code: number) => {
    if (settled) return;
    settled = true;
    cleanup();
    try {
      await client?.stop();
    } catch {}
    try {
      if (manager.dispose) await manager.dispose();
      else if (manager.stop) await manager.stop();
    } catch {}
    finish(code);
  };
  if (ctx.registerSignals) {
    process.once('SIGTERM', onSignal);
    process.once('SIGINT', onSignal);
  }
  let expiryLogged = false;
  const expire = () => {
    if (expiryLogged) return;
    expiryLogged = true;
    log(EXPIRED_MESSAGE);
    void shutdown(0);
  };
  const emit = (event: RelayEvent) => {
    if (event.event === 'log') log(event.line);
    else if (event.event === 'status') {
      log(`relay ${event.status}`);
      if (event.status === 'offline') {
        void checkRelayAuth(server, creds.token, ctx.fetchImpl).then((status) => {
          if (status === 'expired') expire();
        });
      }
    } else log(event.connected ? 'renter connected' : 'renter disconnected');
  };
  const options: RelayClientOptions = {
    url: relayUrlForServer(server),
    token: creds.token,
    nodeId,
    manager,
    emit,
    onAuthRejected: expire,
    binPath: join(ctx.binDir, 'opencloudsim'),
  };
  try {
    client = ctx.createRelay(options);
    client.start();
  } catch (error) {
    log(`relay failed to start: ${errorMessage(error)}`);
    await shutdown(1);
  }
  return await done;
}

const HELP = `Usage: opencloudsim <command> [options]

Commands:
  login [--email EMAIL] [--server URL]   sign in and store credentials
  logout                                 stop the node and delete credentials
  start                                  start the node at every login
  stop                                   stop the node and keep it off
  run [--device NAME]                    run the relay node in the foreground
  status                                 show account, server, node id, service, version and log path
  uninstall                              stop and remove the CLI, credentials and logs
  help                                   show this help
  --version                              print the installed version

Legacy modes:
  --relay <wss url>                      JSON-line relay node (GUI)
  (no command)                           local HTTP server`;

export async function runCli(argv: string[], deps: CliDeps = {}): Promise<number> {
  const parsed = parseArgs(argv);
  const ctx = resolveContext(deps);
  if (parsed.flags.version) {
    ctx.write(`${await readCliVersion(ctx.binDir)}\n`);
    return 0;
  }
  if (parsed.flags.help || parsed.command === null || parsed.command === 'help') {
    ctx.write(`${HELP}\n`);
    return 0;
  }
  try {
    switch (parsed.command) {
      case 'login':
        return await loginCommand(parsed.flags, ctx);
      case 'logout':
        return await logoutCommand(ctx);
      case 'start':
        return await startCommand(ctx);
      case 'stop':
        return await stopCommand(ctx);
      case 'run':
        return await runCommand(parsed.flags, ctx);
      case 'status':
        return await statusCommand(ctx);
      case 'uninstall':
        return await uninstallCommand(ctx);
      case 'build-runner':
        return await runBuildRunner(parsed.positional[1] ?? '');
      default:
        ctx.write(`unknown command: ${parsed.command}\n${HELP}\n`);
        return 1;
    }
  } catch (error) {
    ctx.write(`error: ${errorMessage(error)}\n`);
    return 1;
  }
}
