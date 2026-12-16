<script setup lang="ts">
import { storeToRefs } from 'pinia';
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { useSimulatorStore } from '~/stores/simulator';

const store = useSimulatorStore();
const { frameSrc, hasFrame, hasVideo, overlayVisible, spinning, overlayText, aspectRatio } = storeToRefs(store);

const screenEl = ref<HTMLElement | null>(null);
const canvasEl = ref<HTMLCanvasElement | null>(null);
let drag: { x: number; y: number; t: number; pointerId: number } | null = null;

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

function onPointerDown(event: PointerEvent) {
  if (!store.isRunning) return;
  if (event.pointerType === 'mouse' && event.button !== 0) return;
  screenEl.value?.setPointerCapture(event.pointerId);
  const p = relativePoint(event);
  drag = { ...p, t: performance.now(), pointerId: event.pointerId };
  console.info('[ocs:pointer] down', JSON.stringify({ x: +p.x.toFixed(3), y: +p.y.toFixed(3), pointerType: event.pointerType, t: Math.round(drag.t) }));
}

function onPointerUp(event: PointerEvent) {
  if (!drag || drag.pointerId !== event.pointerId) return;
  const start = drag;
  drag = null;
  const end = relativePoint(event);
  const rect = screenEl.value!.getBoundingClientRect();
  const moved = Math.hypot((end.x - start.x) * rect.width, (end.y - start.y) * rect.height);
  const elapsed = performance.now() - start.t;
  const gesture = moved < 10 ? 'tap' : 'swipe';
  console.info('[ocs:pointer] up', JSON.stringify({ gesture, x: +start.x.toFixed(3), y: +start.y.toFixed(3), x2: +end.x.toFixed(3), y2: +end.y.toFixed(3), moved: Math.round(moved), elapsed: Math.round(elapsed) }));
  if (gesture === 'tap') {
    store.tap(start.x, start.y);
  } else {
    store.swipe(start.x, start.y, end.x, end.y, elapsed);
  }
}

function onPointerCancel() {
  drag = null;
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
        @pointerup="onPointerUp"
        @pointercancel="onPointerCancel"
        @contextmenu="preventContextMenu"
      >
        <img v-show="hasFrame && !hasVideo" class="frame" :src="frameSrc" alt="iOS Simulator screen" draggable="false" />
        <canvas v-show="hasVideo" ref="canvasEl" class="frame" aria-hidden="true"></canvas>
        <div v-show="overlayVisible" class="overlay">
          <span v-show="spinning" class="spinner" />
          <span>{{ overlayText }}</span>
        </div>
      </div>
    </div>
  </main>
</template>
