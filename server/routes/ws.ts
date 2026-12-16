import { defineWebSocketHandler } from 'h3';
import { getSimulatorManager } from '../utils/simulator-manager';

// Browser <-> Nitro realtime channel: server sends state/frame/notice/ping, client sends input events.
export default defineWebSocketHandler({
  open(peer) {
    const manager = getSimulatorManager();
    // How much video the tunnel has not drained yet: a growing buffer is the delay users feel.
    const stats = { bytes: 0, maxBuffered: 0 };
    const bufferedBytes = () => {
      const ws = (peer as unknown as { _internal?: { ws?: { bufferedAmount?: number } } })._internal?.ws;
      return typeof ws?.bufferedAmount === 'number' ? ws.bufferedAmount : 0;
    };
    const statsTimer = setInterval(() => {
      if (!stats.bytes) return;
      const kbpsOut = Math.round(stats.bytes / 5 / 1024);
      const bufferKb = Math.round(stats.maxBuffered / 1024);
      console.log(`[opencloudsim] video out ${kbpsOut} KB/s, socket buffer max ${bufferKb} KB`);
      // Same numbers in the browser console: the job log is unreadable while the session runs.
      try {
        peer.send(JSON.stringify({ type: 'video-stats', kbpsOut, bufferKb }));
      } catch {}
      stats.bytes = 0;
      stats.maxBuffered = 0;
    }, 5000);
    const send = (message: unknown) => {
      try {
        if (message instanceof Uint8Array) {
          const buffer = Buffer.from(message.buffer, message.byteOffset, message.byteLength);
          stats.bytes += buffer.length;
          stats.maxBuffered = Math.max(stats.maxBuffered, bufferedBytes());
          peer.send(buffer);
        } else {
          peer.send(JSON.stringify(message));
        }
      } catch {}
    };
    peer.context.statsTimer = statsTimer;
    peer.context.unsubscribe = manager.subscribe(send);
    // Keeps WebSocket connections alive through tunnels/proxies while the screen is static.
    peer.context.pingTimer = setInterval(() => {
      try {
        peer.send(JSON.stringify({ type: 'ping' }));
      } catch {}
    }, 20_000);
  },
  message(peer, message) {
    const manager = getSimulatorManager();
    let payload: { type?: unknown; event?: unknown; cid?: unknown; fps?: unknown };
    try {
      payload = JSON.parse(message.text());
    } catch {
      return;
    }
    if (payload.type === 'input') manager.input(payload.event, payload.cid);
  },
  close(peer) {
    const statsTimer = peer.context.statsTimer;
    if (statsTimer) clearInterval(statsTimer as ReturnType<typeof setInterval>);
    const pingTimer = peer.context.pingTimer;
    if (pingTimer) clearInterval(pingTimer as ReturnType<typeof setInterval>);
    const unsubscribe = peer.context.unsubscribe;
    if (typeof unsubscribe === 'function') unsubscribe();
  },
});
