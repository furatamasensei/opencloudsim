import { defineWebSocketHandler } from 'h3';
import { getSimulatorManager } from '../utils/simulator-manager';

// Input-only channel: taps and swipes must never queue behind video frames on the main socket.
export default defineWebSocketHandler({
  message(peer, message) {
    let payload: { type?: unknown; event?: unknown; cid?: unknown; fps?: unknown };
    try {
      payload = JSON.parse(message.text());
    } catch {
      return;
    }
    const manager = getSimulatorManager();
    if (payload.type === 'input') manager.input(payload.event, payload.cid);
    else if (payload.type === 'video-fps' && typeof payload.fps === 'number') manager.setVideoFps(payload.fps);
  },
});
