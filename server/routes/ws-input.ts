import { defineWebSocketHandler } from 'h3';
import { getSimulatorManager } from '../utils/simulator-manager';

// Input-only channel: taps and swipes must never queue behind video frames on the main socket.
export default defineWebSocketHandler({
  message(peer, message) {
    let payload: { type?: unknown; event?: unknown };
    try {
      payload = JSON.parse(message.text());
    } catch {
      return;
    }
    if (payload.type === 'input') getSimulatorManager().input(payload.event);
  },
});
