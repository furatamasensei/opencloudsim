<script setup lang="ts">
import { onMounted, ref } from 'vue';

type View = 'session' | 'mine' | 'usage' | 'market';

const view = ref<View | null>(null);

onMounted(() => {
  const params = new URLSearchParams(window.location.search);
  view.value = params.get('node')
    ? 'session'
    : params.get('mine') === '1'
      ? 'mine'
      : params.get('usage') === '1'
        ? 'usage'
        : 'market';
});
</script>

<template>
  <SimulatorStage v-if="view === 'session'" />
  <MyNodes v-else-if="view === 'mine'" />
  <UsageView v-else-if="view === 'usage'" />
  <MarketList v-else-if="view === 'market'" />
</template>
