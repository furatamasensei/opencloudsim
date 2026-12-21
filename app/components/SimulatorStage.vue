<script setup lang="ts">
import { storeToRefs } from 'pinia';
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useCreditsStore } from '~/stores/credits';
import { formatClock, formatCredits, formatPrice } from '~/stores/market';
import { useSimulatorStore } from '~/stores/simulator';

const store = useSimulatorStore();
const creditsStore = useCreditsStore();
const {
  frameSrc,
  hasFrame,
  hasVideo,
  overlayVisible,
  spinning,
  overlayText,
  aspectRatio,
  authRequired,
  account,
  meter,
  meterBillableMs,
  meterCostCredits,
  meterPaused,
  meterTimeLeftMs,
  outOfCredits,
} = storeToRefs(store);
const { balance } = storeToRefs(creditsStore);

const screenEl = ref<HTMLElement | null>(null);
const canvasEl = ref<HTMLCanvasElement | null>(null);
// Drag samples at most every 16 ms (~60 Hz) to match the video frame rate.
const MOVE_INTERVAL_MS = 16;
let drag: {
  pointerId: number;
  startX: number;
  startY: number;
  x: number;
  y: number;
  sentX: number;
  sentY: number;
  sentAt: number;
  startedAt: number;
  rawX: number;
  rawY: number;
} | null = null;
// Instant press dot drawn locally: the screen itself arrives one tunnel trip later.
const pressDot = ref({ visible: false, x: 0, y: 0 });

const iphoneStyle = computed<Record<string, string>>(() => ({
  '--ar': String(aspectRatio.value),
  aspectRatio: String(aspectRatio.value),
}));

const meterText = computed(() => {
  if (!meter.value) return '';
  const parts = [
    formatPrice(meter.value.pricePerHour),
    formatClock(meterBillableMs.value),
    formatCredits(meterCostCredits.value),
  ];
  if (meterPaused.value) parts.push('paused');
  if (meterTimeLeftMs.value !== null) parts.push(`${formatClock(meterTimeLeftMs.value)} left`);
  return parts.join(' · ');
});

function relativePoint(event: PointerEvent) {
  const rect = screenEl.value!.getBoundingClientRect();
  return {
    x: Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width)),
    y: Math.min(1, Math.max(0, (event.clientY - rect.top) / rect.height)),
  };
}

const clamp01 = (v: number) => Math.min(1, Math.max(0, v));

/** Maps a pointer position on the element into device coordinates, skipping the bezel if present. */
function devicePoint(raw: { x: number; y: number }) {
  const [sx, sy, sw, sh] = store.videoScreen;
  const x = (raw.x - sx) / (sw || 1);
  const y = (raw.y - sy) / (sh || 1);
  return { x, y, inside: x >= 0 && x <= 1 && y >= 0 && y <= 1 };
}

function setDot(x: number, y: number, visible: boolean) {
  pressDot.value = { visible, x: x * 100, y: y * 100 };
}

function onPointerDown(event: PointerEvent) {
  if (!store.isRunning) return;
  if (event.pointerType === 'mouse' && event.button !== 0) return;
  const raw = relativePoint(event);
  const mapped = devicePoint(raw);
  if (!mapped.inside) return;
  screenEl.value?.setPointerCapture(event.pointerId);
  const now = performance.now();
  drag = {
    pointerId: event.pointerId,
    startX: mapped.x,
    startY: mapped.y,
    x: mapped.x,
    y: mapped.y,
    sentX: mapped.x,
    sentY: mapped.y,
    sentAt: 0,
    startedAt: now,
    rawX: raw.x,
    rawY: raw.y,
  };
  store.touchDown(mapped.x, mapped.y);
  setDot(raw.x, raw.y, true);
  console.info('[ocs:pointer] down', JSON.stringify({ x: +mapped.x.toFixed(3), y: +mapped.y.toFixed(3), pointerType: event.pointerType, t: Math.round(now) }));
}

function sendMove(x: number, y: number, now: number) {
  if (!drag) return;
  drag.sentAt = now;
  drag.sentX = x;
  drag.sentY = y;
  store.touchMove(x, y);
}

function onPointerMove(event: PointerEvent) {
  if (!drag || drag.pointerId !== event.pointerId) return;
  const raw = relativePoint(event);
  const mapped = devicePoint(raw);
  const x = clamp01(mapped.x);
  const y = clamp01(mapped.y);
  drag.x = x;
  drag.y = y;
  drag.rawX = raw.x;
  drag.rawY = raw.y;
  setDot(raw.x, raw.y, true);
  const now = performance.now();
  if (Math.abs(x - drag.sentX) < 0.0015 && Math.abs(y - drag.sentY) < 0.0015) return;
  // The first movement always goes out immediately, so even a very fast flick never looks like a tap.
  if (drag.sentAt !== 0 && now - drag.sentAt < MOVE_INTERVAL_MS) return;
  sendMove(x, y, now);
}

function onPointerUp(event: PointerEvent) {
  if (!drag || drag.pointerId !== event.pointerId) return;
  const start = drag;
  drag = null;
  const raw = relativePoint(event);
  const mapped = devicePoint(raw);
  const endX = mapped.inside ? mapped.x : start.x;
  const endY = mapped.inside ? mapped.y : start.y;
  const rect = screenEl.value!.getBoundingClientRect();
  const moved = Math.hypot((endX - start.startX) * rect.width, (endY - start.startY) * rect.height);
  const elapsed = performance.now() - start.startedAt;
  setDot(start.rawX, start.rawY, false);
  console.info('[ocs:pointer] up', JSON.stringify({ x: +start.startX.toFixed(3), y: +start.startY.toFixed(3), x2: +endX.toFixed(3), y2: +endY.toFixed(3), moved: Math.round(moved), elapsed: Math.round(elapsed) }));
  // Flush the final position before lifting so a fast gesture never collapses into a tap.
  if (moved > 2 && (Math.abs(endX - start.sentX) > 0.0015 || Math.abs(endY - start.sentY) > 0.0015)) {
    store.touchMove(endX, endY);
  }
  store.touchUp(endX, endY);
}

function onPointerCancel(event: PointerEvent) {
  if (!drag || drag.pointerId !== event.pointerId) return;
  const last = drag;
  drag = null;
  setDot(last.rawX, last.rawY, false);
  store.touchUp(last.x, last.y);
}

function preventContextMenu(event: Event) {
  event.preventDefault();
}

watch(canvasEl, (element) => {
  store.setCanvas(element);
});

watch(
  account,
  (value) => {
    if (value) void creditsStore.load();
  },
  { immediate: true },
);

onMounted(() => {
  store.connect();
});

function stop() {
  store.stopSession();
  window.location.assign('/');
}

onBeforeUnmount(() => {
  store.disconnect();
  store.setCanvas(null);
});
</script>

<template>
  <RelaySignIn v-if="authRequired" />
  <main v-else class="stage">
    <div v-if="meter || balance !== null" class="meter-row" role="group" aria-label="Session meter">
      <div v-if="meter" class="meter-badge" :class="{ 'meter-badge-paused': meterPaused }">
        {{ meterText }}
      </div>
      <a v-if="balance !== null" class="balance-chip" href="/?credits=1" aria-label="Credit balance">
        {{ formatCredits(balance) }}
      </a>
      <button v-if="meter" type="button" class="stop-button" @click="stop">Stop</button>
    </div>
    <div class="iphone" :style="iphoneStyle" role="application" aria-label="iOS Simulator">
      <div
        ref="screenEl"
        class="iphone-screen"
        @pointerdown="onPointerDown"
        @pointermove="onPointerMove"
        @pointerup="onPointerUp"
        @pointercancel="onPointerCancel"
        @contextmenu="preventContextMenu"
      >
        <img v-show="hasFrame && !hasVideo" class="frame" :src="frameSrc" alt="iOS Simulator screen" draggable="false" />
        <canvas v-show="hasVideo" ref="canvasEl" class="frame" aria-hidden="true"></canvas>
        <span
          v-show="pressDot.visible"
          class="press-dot"
          :style="{ left: pressDot.x + '%', top: pressDot.y + '%' }"
          aria-hidden="true"
        />
        <div v-show="overlayVisible" class="overlay">
          <span v-show="spinning" class="spinner" />
          <span>{{ overlayText }}</span>
          <a v-if="outOfCredits" class="overlay-link" href="/?credits=1">Top up</a>
        </div>
      </div>
    </div>
    <BuildPanel />
  </main>
</template>
