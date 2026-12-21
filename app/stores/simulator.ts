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
  remote?: boolean;
  device: { name: string; udid: string; runtime: string } | null;
  width: number;
  height: number;
}

interface NoticeMessage {
  type: 'notice';
  level?: string;
  message: string;
}

export interface SessionMeter {
  sessionId: string;
  startedAt: number;
  pricePerHour: number;
  pausedMs: number;
  paused: boolean;
  pausedSince: number | null;
  allowedMs?: number;
}

/** Bottom strip (normalized y) where the home indicator lives, and the upward travel that means "go home". */
const HOME_EDGE = 0.96;
const HOME_SWIPE = 0.1;

function clampUnit(value: number): number {
  return Math.min(1, Math.max(0, value));
}

/**
 * Owns the whole browser <-> Nitro WebSocket lifecycle and the simulator state:
 * JSON control messages, screenshot fallback frames, H.264 video decoded with WebCodecs,
 * and tap/swipe input. UI components only read refs, draw the canvas and call actions.
 */
export const useSimulatorStore = defineStore('simulator', () => {
  const state = ref<SimulatorStateMessage['state'] | 'connecting'>('connecting');
  const error = ref<string | null>(null);
  const device = ref<SimulatorStateMessage['device']>(null);
  const frame = ref<{ src: string; width: number; height: number } | null>(null);
  const deviceAspect = ref<number | null>(null);
  /** Device screen rect inside the video frame; full frame unless the capture reports a bezel. */
  const videoScreen = ref<[number, number, number, number]>([0, 0, 1, 1]);
  const overlayText = ref('Starting iOS Simulator…');
  const overlayVisible = ref(true);
  const spinning = ref(true);
  const hasVideo = ref(false);
  const relayNodeId = ref<string | null>(null);
  const authRequired = ref(false);
  const account = ref<{ id: string; email: string } | null>(null);
  const admin = ref(false);
  const authBusy = ref(false);
  const authError = ref<string | null>(null);
  const meter = ref<SessionMeter | null>(null);
  const meterNow = ref(0);
  const outOfCredits = ref(false);

  const frameSrc = computed(() => frame.value?.src ?? '');
  const hasFrame = computed(() => frame.value !== null && !overlayVisible.value);
  const isRunning = computed(() => state.value === 'running');
  const aspectRatio = computed(() => {
    if (frame.value && frame.value.width > 0 && frame.value.height > 0) {
      return frame.value.width / frame.value.height;
    }
    return deviceAspect.value ?? 390 / 844;
  });
  const meterBillableMs = computed(() => {
    const current = meter.value;
    if (!current) return 0;
    const until = current.paused ? (current.pausedSince ?? current.startedAt) : meterNow.value;
    return Math.max(0, until - current.startedAt - current.pausedMs);
  });
  const meterCostCredits = computed(() => {
    const current = meter.value;
    return current ? (meterBillableMs.value * current.pricePerHour) / 3_600_000 : 0;
  });
  const meterPaused = computed(() => meter.value?.paused ?? false);
  const meterTimeLeftMs = computed(() => {
    const allowed = meter.value?.allowedMs;
    if (typeof allowed !== 'number') return null;
    return Math.max(0, allowed - meterBillableMs.value);
  });

  let socket: WebSocket | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let wanted = false;
  const buildSubscribers = new Set<(msg: Record<string, any>) => void>();

  // WebCodecs H.264 decoding (server sends: JSON video-config, then binary [0x01, keyFlag, ...annexB AU]).
  let canvas: HTMLCanvasElement | null = null;
  let ctx: CanvasRenderingContext2D | null = null;
  let decoder: VideoDecoder | null = null;
  let decoderReady = false;
  let jpegBusy = false;
  let pendingJpeg: Uint8Array | null = null;
  let awaitingKey = true;
  let lastInputSentAt = 0;
  let inputSocket: WebSocket | null = null;
  let relayPingTimer: ReturnType<typeof setInterval> | null = null;
  let meterTimer: ReturnType<typeof setInterval> | null = null;
  // Local clock minus server clock, from the relay's `now`; keeps the counter right on a skewed device clock.
  let clockSkew = 0;
  const serverNow = () => Date.now() - clockSkew;
  const syncClock = (msg: Record<string, any>) => {
    if (typeof msg.now === 'number' && Number.isFinite(msg.now)) clockSkew = Date.now() - msg.now;
  };
  let stateAspect: number | null = null;
  let lastDecodedAt = 0;
  let drawnFrames = 0;
  let currentVideoFps = 15;
  let rttBaseline = 0;
  let nextInputId = 1;
  let lastInputCid = 0;
  let fastAckStreak = 0;
  let gapSum = 0;
  let gapMax = 0;
  let gapCount = 0;

  function showOverlay(text: string, spin: boolean) {
    overlayVisible.value = true;
    spinning.value = spin;
    overlayText.value = text;
    frame.value = null;
  }

  function startMeterTimer() {
    if (meterTimer !== null) return;
    meterTimer = setInterval(() => {
      meterNow.value = serverNow();
    }, 1000);
  }

  function freezeMeter() {
    if (meterTimer === null) return;
    clearInterval(meterTimer);
    meterTimer = null;
    if (meter.value) meterNow.value = serverNow();
  }

  function applySession(msg: Record<string, any>) {
    const startedAt = Number(msg.startedAt);
    const pricePerHour = Number(msg.pricePerHour);
    if (!Number.isFinite(startedAt) || !Number.isFinite(pricePerHour)) return;
    const pausedMs = Number(msg.pausedMs);
    syncClock(msg);
    const next: SessionMeter = {
      sessionId: String(msg.sessionId ?? ''),
      startedAt,
      pricePerHour,
      pausedMs: Number.isFinite(pausedMs) ? pausedMs : 0,
      paused: Boolean(msg.paused),
      pausedSince: typeof msg.pausedSince === 'number' ? msg.pausedSince : null,
    };
    if (typeof msg.allowedMs === 'number' && Number.isFinite(msg.allowedMs)) next.allowedMs = msg.allowedMs;
    meter.value = next;
    meterNow.value = serverNow();
    startMeterTimer();
  }

  function applyMeter(msg: Record<string, any>) {
    if (!meter.value) return;
    syncClock(msg);
    const pausedMs = Number(msg.pausedMs);
    meter.value = {
      ...meter.value,
      pausedMs: Number.isFinite(pausedMs) ? pausedMs : meter.value.pausedMs,
      paused: Boolean(msg.paused),
      pausedSince: typeof msg.pausedSince === 'number' ? msg.pausedSince : null,
    };
    meterNow.value = serverNow();
  }

  function showFrame(payload: FramePayload) {
    if (payload.width > 0 && payload.height > 0) {
      deviceAspect.value = payload.width / payload.height;
    }
    frame.value = {
      src: `data:${payload.mime};base64,${payload.data}`,
      width: payload.width,
      height: payload.height,
    };
    overlayVisible.value = false;
    spinning.value = false;
  }

  function closeDecoder() {
    const current = decoder;
    decoder = null;
    decoderReady = false;
    awaitingKey = true;
    if (current) {
      try {
        current.close();
      } catch {}
    }
  }

  function resetVideoMeta() {
    videoScreen.value = [0, 0, 1, 1];
    if (stateAspect) deviceAspect.value = stateAspect;
  }

  function stopVideo() {
    resetVideoMeta();
    closeDecoder();
    hasVideo.value = false;
  }

  function configureVideo(codec: string) {
    if (codec === 'mjpeg') {
      closeDecoder();
      decoderReady = false;
      awaitingKey = false;
      pendingJpeg = null;
      console.info('[ocs:video] config mjpeg');
      return;
    }
    pendingJpeg = null;
    if (typeof VideoDecoder === 'undefined') {
      console.warn('[opencloudsim] WebCodecs VideoDecoder is unavailable; keeping screenshot frames.');
      return;
    }
    closeDecoder();
    try {
      const dec = new VideoDecoder({
        output: (decoded) => {
          try {
            if (canvas && ctx) {
              if (canvas.width !== decoded.displayWidth || canvas.height !== decoded.displayHeight) {
                canvas.width = decoded.displayWidth;
                canvas.height = decoded.displayHeight;
              }
              ctx.drawImage(decoded, 0, 0);
              drawnFrames++;
              trackFrameGap();
              hasVideo.value = true;
              overlayVisible.value = false;
              spinning.value = false;
              frame.value = null;
            }
          } finally {
            decoded.close();
          }
        },
        error: (err) => {
          console.warn('[opencloudsim] H.264 decoder error; keeping screenshot frames:', err);
          stopVideo();
        },
      });
      const config = { codec, optimizeForLatency: true, avc: { format: 'annexb' } } as VideoDecoderConfig;
      dec.configure(config);
      decoder = dec;
      decoderReady = true;
      awaitingKey = true;
    } catch (err) {
      console.warn('[opencloudsim] could not configure the H.264 decoder:', err);
      closeDecoder();
    }
  }

  // Logs the gap between drawn frames every 30 frames, for both H.264 and MJPEG.
  function trackFrameGap() {
    const now = performance.now();
    if (lastDecodedAt > 0) {
      const gap = now - lastDecodedAt;
      gapSum += gap;
      gapMax = Math.max(gapMax, gap);
      if (++gapCount >= 30) {
        console.info('[ocs:video] frames', `avg=${Math.round(gapSum / gapCount)}ms`, `max=${Math.round(gapMax)}ms`, `queue=${decoder?.decodeQueueSize ?? 0}`);
        gapSum = 0;
        gapMax = 0;
        gapCount = 0;
      }
    }
    lastDecodedAt = now;
  }

  function queueJpeg(bytes: Uint8Array) {
    pendingJpeg = bytes;
    if (!jpegBusy) void pumpJpeg();
  }

  // MJPEG frames are complete images: always draw the newest, dropping any that piled up.
  async function pumpJpeg() {
    jpegBusy = true;
    try {
      while (pendingJpeg) {
        const data = pendingJpeg;
        pendingJpeg = null;
        try {
          const bmp = await createImageBitmap(new Blob([data as unknown as BlobPart], { type: 'image/jpeg' }));
          try {
            if (canvas && ctx) {
              if (canvas.width !== bmp.width || canvas.height !== bmp.height) {
                canvas.width = bmp.width;
                canvas.height = bmp.height;
              }
              ctx.drawImage(bmp, 0, 0);
              drawnFrames++;
              trackFrameGap();
              hasVideo.value = true;
              overlayVisible.value = false;
              spinning.value = false;
              frame.value = null;
            }
          } finally {
            bmp.close();
          }
        } catch (err) {
          console.warn('[opencloudsim] JPEG frame decode failed:', err);
        }
      }
    } finally {
      jpegBusy = false;
    }
  }

  function handleVideoChunk(buffer: ArrayBuffer) {
    const bytes = new Uint8Array(buffer);
    if (bytes.length < 1) return;
    if (bytes[0] === 2) {
      queueJpeg(bytes.subarray(1));
      return;
    }
    if (bytes.length < 2 || bytes[0] !== 1) return;
    const dec = decoder;
    if (!dec || !decoderReady) return;
    const key = bytes[1] === 1;
    if (awaitingKey) {
      if (!key) return;
      awaitingKey = false;
    }
    try {
      dec.decode(
        new EncodedVideoChunk({
          type: key ? 'key' : 'delta',
          timestamp: performance.now() * 1000,
          data: bytes.subarray(2),
        }),
      );
    } catch (err) {
      console.warn('[opencloudsim] H.264 decode failed:', err);
    }
  }

  function setCanvas(element: HTMLCanvasElement | null) {
    canvas = element;
    ctx = element ? element.getContext('2d') : null;
  }

  function applyState(msg: SimulatorStateMessage) {
    state.value = msg.state;
    error.value = msg.error;
    device.value = msg.device;
    if (msg.width > 0 && msg.height > 0) {
      stateAspect = msg.width / msg.height;
      if (videoScreen.value[2] === 1 && videoScreen.value[3] === 1) deviceAspect.value = stateAspect;
    }
    const name = msg.device ? msg.device.name : 'iOS Simulator';
    if (msg.state === 'running') {
      if (!frame.value && !hasVideo.value) showOverlay(`Running ${name}…`, true);
    } else {
      stopVideo();
      if (msg.state === 'booting') showOverlay(`Booting ${name}…`, true);
      else if (msg.state === 'unavailable' || msg.state === 'error') {
        showOverlay(msg.error || 'The iOS Simulator is unavailable.', false);
      } else if (msg.state === 'stopped') showOverlay('Simulator stopped', false);
    }
  }

  function send(event: Record<string, unknown>) {
    // The input socket is separate so a tap never queues behind video frames.
    const target = inputSocket && inputSocket.readyState === WebSocket.OPEN ? inputSocket : socket;
    // Drag samples are streamed at ~50 Hz: keep them out of the log and off the ack timer.
    const isMove = event.type === 'touch' && event.action === 'move';
    if (target && target.readyState === WebSocket.OPEN) {
      let cid: number | undefined;
      if (!isMove) {
        cid = nextInputId++;
        lastInputCid = cid;
        lastInputSentAt = performance.now();
        console.info('[ocs:input] send', JSON.stringify(event));
      }
      target.send(JSON.stringify({ type: 'input', event, cid }));
    } else {
      console.info('[ocs:input] dropped (socket not open)', JSON.stringify(event));
    }
  }

  function connectInput() {
    if (typeof window === 'undefined' || inputSocket) return;
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(`${proto}//${window.location.host}/ws-input`);
    inputSocket = ws;
    // This socket carries no video, so its echo time is the pure network + tunnel RTT.
    const pingTimer = setInterval(() => {
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'ping', t: performance.now() }));
    }, 5000);
    ws.onmessage = (event) => {
      if (typeof event.data !== 'string') return;
      try {
        const msg = JSON.parse(event.data);
        if (msg.type === 'pong' && typeof msg.t === 'number') {
          console.info('[ocs:net] rtt', `${Math.round(performance.now() - msg.t)}ms`);
        }
      } catch {}
    };
    ws.onclose = () => {
      clearInterval(pingTimer);
      if (inputSocket === ws) inputSocket = null;
      if (wanted) setTimeout(connectInput, 1500);
    };
    ws.onerror = () => {
      // onclose handles reconnecting.
    };
  }

  function handleMessage(event: MessageEvent) {
    if (event.data instanceof ArrayBuffer) {
      handleVideoChunk(event.data);
      return;
    }
    if (typeof event.data !== 'string') return;
    let msg: Record<string, any>;
    try {
      msg = JSON.parse(event.data);
    } catch {
      return;
    }
    if (typeof msg.type === 'string' && msg.type.startsWith('build-')) {
      for (const handler of [...buildSubscribers]) {
        try {
          handler(msg);
        } catch (err) {
          console.warn('[opencloudsim] build message handler failed:', err);
        }
      }
      return;
    }
    if (msg.type === 'state') applyState(msg as SimulatorStateMessage);
    else if (msg.type === 'frame') showFrame(msg as FramePayload);
    else if (msg.type === 'video-config') {
      console.info('[ocs:video] config', String(msg.codec));
      resetVideoMeta();
      configureVideo(String(msg.codec));
    } else if (msg.type === 'video-meta') {
      const screen = msg.screen;
      if (typeof msg.aspect === 'number' && msg.aspect > 0) deviceAspect.value = msg.aspect;
      if (Array.isArray(screen) && screen.length === 4) {
        videoScreen.value = [Number(screen[0]), Number(screen[1]), Number(screen[2]), Number(screen[3])];
        console.info('[ocs:video] screen rect', JSON.stringify(videoScreen.value));
      }
    } else if (msg.type === 'video-stop') stopVideo();
    else if (msg.type === 'input-ack') {
      if (msg.cid !== lastInputCid) return;
      const roundtrip = lastInputSentAt > 0 ? Math.round(performance.now() - lastInputSentAt) : -1;
      console.info('[ocs:input] ack', String(msg.kind), `ok=${String(msg.ok)}`, `server=${String(msg.ms)}ms`, `roundtrip=${roundtrip}ms`, msg.error ? `err=${String(msg.error)}` : '');
      if (msg.moves) {
        console.info('[ocs:input] gesture', `moves=${String(msg.moves.count)}`, `slowest=${String(msg.moves.maxMs)}ms`, `dropped=${String(msg.moves.dropped)}`);
      }
      // Adaptive video rate: on a congested link the stream queues ahead of input.
      const requestFps = (fps: number) => {
        currentVideoFps = fps;
        fastAckStreak = 0;
        const target = relayNodeId.value ? socket : inputSocket;
        if (target && target.readyState === WebSocket.OPEN) target.send(JSON.stringify({ type: 'video-fps', fps }));
        console.info('[ocs:video] adapting fps ->', fps);
      };
      if (roundtrip > 0) {
        if (rttBaseline === 0 || roundtrip < rttBaseline) rttBaseline = roundtrip;
        const slow = Math.max(700, rttBaseline * 2.5);
        const verySlow = Math.max(1400, rttBaseline * 4);
        const fast = Math.max(500, rttBaseline * 1.5);
        if (roundtrip > verySlow && currentVideoFps > 4) requestFps(4);
        else if (roundtrip > slow && currentVideoFps > 8) requestFps(8);
        else if (roundtrip < fast && currentVideoFps < 15) {
          if (++fastAckStreak >= 6) requestFps(15);
        } else if (roundtrip >= fast) {
          fastAckStreak = 0;
        }
      }
    } else if (msg.type === 'video-produced') {
      console.info('[ocs:video] produced', `fps=${String(msg.fps)}`, `kb/s=${String(msg.kbps)}`, `peak=${String(msg.peak)}/s`, `idle=${String(msg.zeros)}s`);
    } else if (msg.type === 'video-stats') {
      console.info('[ocs:video] transport', `out=${String(msg.kbpsOut)}KB/s`, `buffer=${String(msg.bufferKb)}KB`, `drawn=${drawnFrames}`);
      drawnFrames = 0;
    } else if (msg.type === 'pong' && typeof msg.t === 'number') {
      console.info('[ocs:net] rtt', `${Math.round(performance.now() - msg.t)}ms`);
    } else if (msg.type === 'session') {
      applySession(msg);
    } else if (msg.type === 'meter') {
      applyMeter(msg);
    } else if (msg.type === 'node-offline' && relayNodeId.value) {
      freezeMeter();
      wanted = false;
      state.value = 'error';
      stopVideo();
      showOverlay('The node went offline.', false);
    } else if (msg.type === 'credits-exhausted') {
      freezeMeter();
      wanted = false;
      state.value = 'error';
      stopVideo();
      outOfCredits.value = true;
      showOverlay('Balance is empty', false);
    } else if (msg.type === 'notice') console.warn('[opencloudsim]', msg.message);
  }

  function sendRelay(message: Record<string, unknown>): boolean {
    if (!relayNodeId.value) return false;
    if (!socket || socket.readyState !== WebSocket.OPEN) return false;
    socket.send(JSON.stringify(message));
    return true;
  }

  function sendRelayBinary(frame: Uint8Array): boolean {
    if (!relayNodeId.value) return false;
    if (!socket || socket.readyState !== WebSocket.OPEN) return false;
    socket.send(frame);
    return true;
  }

  function onBuildMessage(handler: (msg: Record<string, any>) => void): () => void {
    buildSubscribers.add(handler);
    return () => {
      buildSubscribers.delete(handler);
    };
  }

  function connectLocal() {
    wanted = true;
    if (typeof window === 'undefined') return;
    if (socket && (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)) return;

    connectInput();
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(`${proto}//${window.location.host}/ws`);
    ws.binaryType = 'arraybuffer';
    socket = ws;
    ws.onmessage = handleMessage;

    ws.onclose = () => {
      if (socket === ws) socket = null;
      stopVideo();
      if (!wanted) return;
      state.value = 'connecting';
      showOverlay('Reconnecting…', true);
      retryTimer = setTimeout(connectLocal, 1500);
    };

    ws.onerror = () => {
      // onclose runs next and handles reconnecting.
    };
  }

  function connectRelay() {
    wanted = true;
    if (typeof window === 'undefined' || !relayNodeId.value) return;
    if (socket && (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)) return;
    if (retryTimer) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(`${proto}//${window.location.host}/relay/dev/${encodeURIComponent(relayNodeId.value)}`);
    ws.binaryType = 'arraybuffer';
    socket = ws;
    state.value = 'connecting';
    showOverlay('Connecting to node…', true);
    relayPingTimer = setInterval(() => {
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'ping', t: performance.now() }));
    }, 5000);
    ws.onmessage = handleMessage;

    ws.onclose = (event: CloseEvent) => {
      if (socket === ws) socket = null;
      if (relayPingTimer) {
        clearInterval(relayPingTimer);
        relayPingTimer = null;
      }
      stopVideo();
      freezeMeter();
      if (!wanted) return;
      if (event.code === 4402) {
        wanted = false;
        state.value = 'error';
        outOfCredits.value = true;
        showOverlay('Balance is empty', false);
      } else if (event.code === 4409) {
        wanted = false;
        state.value = 'error';
        showOverlay('This node is busy right now.', false);
      } else if (event.code === 4404) {
        wanted = false;
        state.value = 'error';
        showOverlay('This node is offline.', false);
      } else if (event.code === 4410) {
        wanted = false;
        state.value = 'error';
        showOverlay('This node is not available.', false);
      } else if (event.code === 4401) {
        wanted = false;
        account.value = null;
        admin.value = false;
        authRequired.value = true;
        state.value = 'error';
        showOverlay('Sign in required.', false);
      } else {
        state.value = 'connecting';
        showOverlay('Reconnecting…', true);
        retryTimer = setTimeout(connectRelay, 1500);
      }
    };

    ws.onerror = () => {
      // onclose runs next and handles reconnecting.
    };
  }

  async function checkAuth() {
    authBusy.value = true;
    showOverlay('Checking sign-in…', true);
    try {
      const res = await fetch('/api/me', { credentials: 'same-origin' });
      if (!res.ok) {
        admin.value = false;
        authRequired.value = true;
        spinning.value = false;
        return;
      }
      const data = await res.json();
      account.value = data?.account ?? null;
      admin.value = data?.admin === true;
      authRequired.value = false;
      authError.value = null;
      connectRelay();
    } catch {
      authRequired.value = true;
      spinning.value = false;
    } finally {
      authBusy.value = false;
    }
  }

  async function authenticate(path: string, email: string, password: string): Promise<boolean> {
    authBusy.value = true;
    authError.value = null;
    try {
      const res = await fetch(path, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, password }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        authError.value = typeof data?.error === 'string' ? data.error : 'Something went wrong. Try again.';
        return false;
      }
      account.value = data?.account ?? null;
      admin.value = data?.admin === true;
      authRequired.value = false;
      connectRelay();
      return true;
    } catch {
      authError.value = 'Network error. Try again.';
      return false;
    } finally {
      authBusy.value = false;
    }
  }

  function signIn(email: string, password: string) {
    return authenticate('/api/auth/login', email, password);
  }

  function signUp(email: string, password: string) {
    return authenticate('/api/auth/signup', email, password);
  }

  async function connect() {
    if (typeof window === 'undefined') return;
    const nodeId = new URLSearchParams(window.location.search).get('node');
    if (nodeId) {
      relayNodeId.value = nodeId;
      await checkAuth();
      return;
    }
    connectLocal();
  }

  /** Ends the session on purpose: the relay frees the node now instead of holding it for a reconnect. */
  function stopSession() {
    disconnect(true);
  }

  function disconnect(stopped = false) {
    wanted = false;
    if (retryTimer) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
    if (relayPingTimer) {
      clearInterval(relayPingTimer);
      relayPingTimer = null;
    }
    stopVideo();
    freezeMeter();
    const ws = socket;
    socket = null;
    const input = inputSocket;
    inputSocket = null;
    try {
      if (stopped) ws?.close(1000, 'stop');
      else ws?.close();
      input?.close();
    } catch {}
  }

  // Live touch stream: press goes out on pointerdown, drag samples follow the pointer, release
  // lifts on pointerup. iOS sees a real gesture instead of a replayed swipe after the fact.
  // A press in the home-indicator strip is held back: idb touches carry no screen-edge flag, so
  // iOS would read a swipe up from there as an in-app drag instead of the home gesture.
  let edgeStart: { x: number; y: number } | null = null;

  function touchDown(x: number, y: number) {
    if (!isRunning.value) return;
    if (clampUnit(y) >= HOME_EDGE) {
      edgeStart = { x: clampUnit(x), y: clampUnit(y) };
      return;
    }
    edgeStart = null;
    send({ type: 'touch', action: 'down', x: clampUnit(x), y: clampUnit(y) });
  }

  function touchMove(x: number, y: number) {
    if (!isRunning.value || edgeStart) return;
    send({ type: 'touch', action: 'move', x: clampUnit(x), y: clampUnit(y) });
  }

  function touchUp(x: number, y: number) {
    if (!isRunning.value) return;
    const start = edgeStart;
    edgeStart = null;
    if (start) {
      if (start.y - clampUnit(y) >= HOME_SWIPE) send({ type: 'button', button: 'home' });
      else {
        send({ type: 'touch', action: 'down', x: start.x, y: start.y });
        send({ type: 'touch', action: 'up', x: start.x, y: start.y });
      }
      return;
    }
    send({ type: 'touch', action: 'up', x: clampUnit(x), y: clampUnit(y) });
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
    hasVideo,
    isRunning,
    aspectRatio,
    authRequired,
    authBusy,
    authError,
    account,
    admin,
    meter,
    meterBillableMs,
    meterCostCredits,
    meterPaused,
    meterTimeLeftMs,
    outOfCredits,
    connect,
    disconnect,
    stopSession,
    checkAuth,
    signIn,
    signUp,
    setCanvas,
    sendRelay,
    sendRelayBinary,
    onBuildMessage,
    videoScreen,
    touchDown,
    touchMove,
    touchUp,
  };
});
