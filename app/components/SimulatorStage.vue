<script setup lang="ts">
import { storeToRefs } from 'pinia';
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { useSimulatorStore } from '~/stores/simulator';

const store = useSimulatorStore();
const { frameSrc, hasFrame, hasVideo, overlayVisible, spinning, overlayText, aspectRatio } = storeToRefs(store);

const screenEl = ref<HTMLElement | null>(null);
const canvasEl = ref<HTMLCanvasElement | null>(null);
// Drag samples at most every 20 ms (50 Hz): enough for iOS to track the finger smoothly
// without flooding the tunnel.
const MOVE_INTERVAL_MS = 20;
let drag: {
  pointerId: number;
  x: number;
  y: number;
  sentX: number;
  sentY: number;
  sentAt: number;
  startedAt: number;
} | null = null;
// Instant press dot drawn locally: the screen itself arrives one tunnel trip later.
const pressDot = ref({ visible: false, x: 0, y: 0 });

const iphoneStyle = computed<Record<string, string>>(() => ({
  '--ar': String(aspectRatio.value),
  aspectRatio: String(aspectRatio.value),
}));

function relativePoint(event: PointerEvent) {
  const rect = screenEl.value!.getBoundingClientRect();
  return {
    x: Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width)),
    y: Math.min(1, Math.max(0, (event.clientY - rect.top) / rect.height)),
  };
}

function setDot(x: number, y: number, visible: boolean) {
  pressDot.value = { visible, x: x * 100, y: y * 100 };
}

function onPointerDown(event: PointerEvent) {
  if (!store.isRunning) return;
  if (event.pointerType === 'mouse' && event.button !== 0) return;
  screenEl.value?.setPointerCapture(event.pointerId);
  const p = relativePoint(event);
  const now = performance.now();
  drag = { pointerId: event.pointerId, x: p.x, y: p.y, sentX: p.x, sentY: p.y, sentAt: now, startedAt: now };
  store.touchDown(p.x, p.y);
  setDot(p.x, p.y, true);
  console.info('[ocs:pointer] down', JSON.stringify({ x: +p.x.toFixed(3), y: +p.y.toFixed(3), pointerType: event.pointerType, t: Math.round(now) }));
}

function onPointerMove(event: PointerEvent) {
  if (!drag || drag.pointerId !== event.pointerId) return;
  const p = relativePoint(event);
  drag.x = p.x;
  drag.y = p.y;
  setDot(p.x, p.y, true);
  const now = performance.now();
  if (now - drag.sentAt < MOVE_INTERVAL_MS) return;
  if (Math.abs(p.x - drag.sentX) < 0.001 && Math.abs(p.y - drag.sentY) < 0.001) return;
  drag.sentAt = now;
  drag.sentX = p.x;
  drag.sentY = p.y;
  store.touchMove(p.x, p.y);
}

function onPointerUp(event: PointerEvent) {
  if (!drag || drag.pointerId !== event.pointerId) return;
  const start = drag;
  drag = null;
  const end = relativePoint(event);
  const rect = screenEl.value!.getBoundingClientRect();
  const moved = Math.hypot((end.x - start.x) * rect.width, (end.y - start.y) * rect.height);
  const elapsed = performance.now() - start.startedAt;
  setDot(end.x, end.y, false);
  console.info('[ocs:pointer] up', JSON.stringify({ x: +start.x.toFixed(3), y: +start.y.toFixed(3), x2: +end.x.toFixed(3), y2: +end.y.toFixed(3), moved: Math.round(moved), elapsed: Math.round(elapsed) }));
  store.touchUp(end.x, end.y);
}

function onPointerCancel(event: PointerEvent) {
  if (!drag || drag.pointerId !== event.pointerId) return;
  const last = drag;
  drag = null;
  setDot(last.x, last.y, false);
  store.touchUp(last.x, last.y);
}

function preventContextMenu(event: Event) {
  event.preventDefault();
}

onMounted(() => {
  store.setCanvas(canvasEl.value);
  store.connect();
});

onBeforeUnmount(() => {
  store.disconnect();
  store.setCanvas(null);
});
</script>

<template>
  <main class="stage">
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
        </div>
      </div>
    </div>
  </main>
</template>
