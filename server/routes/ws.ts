import { defineWebSocketHandler } from 'h3';
import { getSimulatorManager } from '../utils/simulator-manager';

// Browser <-> Nitro realtime channel: server sends state/frame/notice, client sends input events.
export default defineWebSocketHandler({
  open(peer) {
    const manager = getSimulatorManager();
    const send = (message: unknown) => {
      try {
        peer.send(JSON.stringify(message));
      } catch {}
    };
    peer.context.unsubscribe = manager.subscribe(send);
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
    const unsubscribe = peer.context.unsubscribe;
    if (typeof unsubscribe === 'function') unsubscribe();
  },
});
