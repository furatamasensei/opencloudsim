#!/usr/bin/env bun
// Headless CLI device node: boots the local native iOS Simulator, logs to the terminal, and
// exposes the device API + WebSocket stream for remote browser clients (no UI is served here).
import { getSimulatorManager, SimulatorManager } from '../server/utils/simulator-manager';
import { parseArgs, runCli } from './cli';
import { loadOrCreateNodeId, RelayClient, writeRelayEvent, type RelayEvent } from './relay';

function arg(name: string, fallback: string): string {
  const i = process.argv.indexOf(name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function runRelayMode(url: string): Promise<number> {
  const emit = (event: RelayEvent) => writeRelayEvent(event);
  if (!url || url.startsWith('--')) {
    emit({ event: 'log', line: 'Missing relay URL (usage: --relay <wss url>)' });
    return 1;
  }
  const token = process.env.OCS_TOKEN?.trim();
  if (!token) {
    emit({ event: 'log', line: 'OCS_TOKEN is required for --relay mode' });
    return 1;
  }
  let nodeId: string;
  try {
    nodeId = await loadOrCreateNodeId();
  } catch (error) {
    emit({ event: 'log', line: `Failed to load node id: ${errorMessage(error)}` });
    return 1;
  }
  const manager = new SimulatorManager({ log: (line) => emit({ event: 'log', line }) });
  const client = new RelayClient({ url, token, nodeId, manager, emit });
  return await new Promise<number>((resolve) => {
    let stopping = false;
    const shutdown = async () => {
      if (stopping) return;
      stopping = true;
      await client.stop().catch(() => {});
      await manager.dispose().catch(() => {});
      resolve(0);
    };
    process.on('SIGTERM', () => {
      void shutdown();
    });
    let buffered = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk: string) => {
      buffered += chunk;
      let newline = buffered.indexOf('\n');
      while (newline >= 0) {
        const line = buffered.slice(0, newline).trim();
        buffered = buffered.slice(newline + 1);
        if (line === 'stop') {
          void shutdown();
          return;
        }
        newline = buffered.indexOf('\n');
      }
    });
    process.stdin.resume();
    client.start();
  });
}

const relayIndex = process.argv.indexOf('--relay');
if (relayIndex >= 0) {
  process.exit(await runRelayMode(process.argv[relayIndex + 1] ?? ''));
}

const cliArgs = process.argv.slice(2);
const parsedCli = parseArgs(cliArgs);
if (parsedCli.command !== null || parsedCli.flags.version || parsedCli.flags.help) {
  process.exit(await runCli(cliArgs));
}

const port = Number(arg('--port', process.env.PORT ?? '3000'));
const hostname = arg('--bind', process.env.HOST ?? '0.0.0.0');
const manager = getSimulatorManager();
const subscribers = new Map<number, () => void>();
let nextId = 1;

const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, OPTIONS',
  'access-control-allow-headers': 'content-type',
};

function sendJson(ws: any, value: unknown) {
  try {
    ws.send(JSON.stringify(value));
  } catch {}
}

function handleMessage(raw: string) {
  let payload: { type?: unknown; event?: unknown; cid?: unknown; fps?: unknown };
  try {
    payload = JSON.parse(raw);
  } catch {
    return;
  }
  if (payload.type === 'input') manager.input(payload.event, payload.cid);
  else if (payload.type === 'video-fps' && typeof payload.fps === 'number') manager.setVideoFps(payload.fps);
}

const server = Bun.serve({
  port,
  hostname,
  async fetch(req, srv) {
    const url = new URL(req.url);
    if (req.method === 'OPTIONS') return new Response(null, { headers: CORS });
    if (url.pathname === '/ws') {
      if (srv.upgrade(req, { data: { route: 'video', id: 0, unsub: null as (() => void) | null } })) return undefined as any;
      return new Response('WebSocket upgrade failed', { status: 400 });
    }
    if (url.pathname === '/ws-input') {
      if (srv.upgrade(req, { data: { route: 'input', id: 0, unsub: null as (() => void) | null } })) return undefined as any;
      return new Response('WebSocket upgrade failed', { status: 400 });
    }
    if (url.pathname === '/api/health') {
      return Response.json({ ok: true, name: 'opencloudsim', nativeIos: manager.supported, platform: process.platform }, { headers: CORS });
    }
    if (url.pathname === '/api/simulator') return Response.json(manager.snapshot(), { headers: CORS });
    if (url.pathname === '/api/simulator/start' && req.method === 'POST') {
      void manager.start();
      return Response.json({ ok: true, state: manager.state }, { headers: CORS });
    }
    if (url.pathname === '/api/simulator/stats') return Response.json(manager.stats(), { headers: CORS });
    return new Response('Not found', { status: 404, headers: CORS });
  },
  websocket: {
    open(ws: any) {
      if (ws.data?.route !== 'video') return;
      const id = nextId++;
      ws.data.id = id;
      const unsubscribe = manager.subscribe((message) => {
        if (message instanceof Uint8Array) {
          try {
            ws.send(message);
          } catch {}
        } else {
          sendJson(ws, message);
        }
      });
      ws.data.unsub = unsubscribe;
      subscribers.set(id, unsubscribe);
      console.log(`[node] browser connected (${subscribers.size} active)`);
    },
    message(_ws: any, message: any) {
      handleMessage(typeof message === 'string' ? message : String(message));
    },
    close(ws: any) {
      if (ws.data?.route !== 'video') return;
      const id = ws.data?.id as number;
      const unsubscribe = ws.data?.unsub as (() => void) | null;
      if (unsubscribe) unsubscribe();
      ws.data.unsub = null;
      if (id) subscribers.delete(id);
      console.log(`[node] browser disconnected (${subscribers.size} active)`);
    },
  },
});

console.log(`[node] opencloudsim-node listening on http://${hostname}:${port}`);
console.log(`[node] endpoints: /ws (state+video+input), /ws-input, /api/simulator`);

if (manager.supported) {
  void manager.start().then(() => console.log(`[node] simulator state: ${manager.state}`));
} else {
  console.log(`[node] ${manager.error ?? 'Simulator is unavailable on this host'}`);
}

process.on('SIGINT', async () => {
  console.log('[node] shutting down');
  for (const unsubscribe of subscribers.values()) unsubscribe();
  await manager.dispose().catch(() => {});
  server.stop();
  process.exit(0);
});
