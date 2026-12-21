<script setup lang="ts">
import { onMounted, ref } from 'vue';

type View = 'session' | 'mine' | 'market';

const view = ref<View | null>(null);

onMounted(() => {
  const params = new URLSearchParams(window.location.search);
  view.value = params.get('node') ? 'session' : params.get('mine') === '1' ? 'mine' : 'market';
});
</script>

<template>
  <SimulatorStage v-if="view === 'session'" />
  <MyNodes v-else-if="view === 'mine'" />
  <MarketList v-else-if="view === 'market'" />
</template>
