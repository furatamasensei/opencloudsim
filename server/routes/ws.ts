import { defineWebSocketHandler } from 'h3';
import { getSimulatorManager } from '../utils/simulator-manager';

// Browser <-> Nitro realtime channel: server sends state/frame/notice/ping, client sends input events.
export default defineWebSocketHandler({
  open(peer) {
    const manager = getSimulatorManager();
    const send = (message: unknown) => {
      try {
        if (message instanceof Uint8Array) {
          peer.send(Buffer.from(message.buffer, message.byteOffset, message.byteLength));
        } else {
          peer.send(JSON.stringify(message));
        }
      } catch {}
    };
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
    let payload: { type?: unknown; event?: unknown };
    try {
      payload = JSON.parse(message.text());
    } catch {
      return;
    }
    if (payload.type === 'input') manager.input(payload.event);
  },
  close(peer) {
    const pingTimer = peer.context.pingTimer;
    if (pingTimer) clearInterval(pingTimer as ReturnType<typeof setInterval>);
    const unsubscribe = peer.context.unsubscribe;
    if (typeof unsubscribe === 'function') unsubscribe();
  },
});
