import { defineStore } from 'pinia';
import { computed, ref } from 'vue';

export interface FramePayload {
  type: 'frame';
  mime: string;
  data: string;
  width: number;
  height: number;
}

export interface SimulatorStateMessage {
  type: 'state';
  state: 'stopped' | 'booting' | 'running' | 'error' | 'unavailable';
  error: string | null;
  nativeIos: boolean;
  platform: string;
  device: { name: string; udid: string; runtime: string } | null;
  width: number;
  height: number;
}

interface NoticeMessage {
  type: 'notice';
  level?: string;
  message: string;
}

function clampUnit(value: number): number {
  return Math.min(1, Math.max(0, value));
}

/**
 * Owns the whole browser <-> Nitro WebSocket lifecycle and the simulator state.
 * UI components only read refs and call tap/swipe.
 */
export const useSimulatorStore = defineStore('simulator', () => {
  const state = ref<SimulatorStateMessage['state'] | 'connecting'>('connecting');
  const error = ref<string | null>(null);
  const device = ref<SimulatorStateMessage['device']>(null);
  const frame = ref<{ src: string; width: number; height: number } | null>(null);
  const overlayText = ref('Starting iOS Simulator…');
  const overlayVisible = ref(true);
  const spinning = ref(true);

  const frameSrc = computed(() => frame.value?.src ?? '');
  const hasFrame = computed(() => frame.value !== null && !overlayVisible.value);
  const isRunning = computed(() => state.value === 'running');
  const aspectRatio = computed(() =>
    frame.value && frame.value.width > 0 && frame.value.height > 0 ? frame.value.width / frame.value.height : 390 / 844,
  );

  let socket: WebSocket | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let wanted = false;

  function showOverlay(text: string, spin: boolean) {
    overlayVisible.value = true;
    spinning.value = spin;
    overlayText.value = text;
    frame.value = null;
  }

  function showFrame(payload: FramePayload) {
    frame.value = {
      src: `data:${payload.mime};base64,${payload.data}`,
      width: payload.width,
      height: payload.height,
    };
    overlayVisible.value = false;
    spinning.value = false;
  }

  function applyState(msg: SimulatorStateMessage) {
    state.value = msg.state;
    error.value = msg.error;
    device.value = msg.device;
    const name = msg.device ? msg.device.name : 'iOS Simulator';
    if (msg.state === 'running') {
      if (!frame.value) showOverlay(`Running ${name}…`, true);
    } else if (msg.state === 'booting') {
      showOverlay(`Booting ${name}…`, true);
    } else if (msg.state === 'unavailable' || msg.state === 'error') {
      showOverlay(msg.error || 'The iOS Simulator is unavailable.', false);
    } else if (msg.state === 'stopped') {
      showOverlay('Simulator stopped', false);
    }
  }

  function send(event: unknown) {
    if (socket && socket.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify({ type: 'input', event }));
    }
  }

  function connect() {
    wanted = true;
    if (typeof window === 'undefined') return;
    if (socket && (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)) return;

    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(`${proto}//${window.location.host}/ws`);
    socket = ws;

    ws.onmessage = (event) => {
      let msg: FramePayload | SimulatorStateMessage | NoticeMessage;
      try {
        msg = JSON.parse(String(event.data));
      } catch {
        return;
      }
      if (msg.type === 'state') applyState(msg);
      else if (msg.type === 'frame') showFrame(msg);
      else if (msg.type === 'notice') console.warn('[opencloudsim]', msg.message);
    };

    ws.onclose = () => {
      if (socket === ws) socket = null;
      if (!wanted) return;
      state.value = 'connecting';
      showOverlay('Reconnecting…', true);
      retryTimer = setTimeout(connect, 1500);
    };

    ws.onerror = () => {
      // onclose runs next and handles reconnecting.
    };
  }

  function disconnect() {
    wanted = false;
    if (retryTimer) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
    const ws = socket;
    socket = null;
    try {
      ws?.close();
    } catch {}
  }

  function tap(x: number, y: number) {
    if (!isRunning.value) return;
    send({ type: 'touch', action: 'tap', x: clampUnit(x), y: clampUnit(y) });
  }

  function swipe(x: number, y: number, x2: number, y2: number, durationMs: number) {
    if (!isRunning.value) return;
    send({
      type: 'touch',
      action: 'swipe',
      x: clampUnit(x),
      y: clampUnit(y),
      x2: clampUnit(x2),
      y2: clampUnit(y2),
      durationMs: Math.round(Math.min(1500, Math.max(80, durationMs))),
    });
  }

  return {
    state,
    error,
    device,
    frame,
    overlayText,
    overlayVisible,
    spinning,
    frameSrc,
    hasFrame,
    isRunning,
    aspectRatio,
    connect,
    disconnect,
    tap,
    swipe,
  };
});
