<script setup lang="ts">
import { onMounted, ref } from 'vue';

type View = 'session' | 'mine' | 'usage' | 'credits' | 'market';

const view = ref<View | null>(null);

onMounted(() => {
  const params = new URLSearchParams(window.location.search);
  view.value = params.get('node')
    ? 'session'
    : params.get('mine') === '1'
      ? 'mine'
      : params.get('usage') === '1'
        ? 'usage'
        : params.get('credits') === '1'
          ? 'credits'
          : 'market';
});
</script>

<template>
  <SimulatorStage v-if="view === 'session'" />
  <MyNodes v-else-if="view === 'mine'" />
  <UsageView v-else-if="view === 'usage'" />
  <CreditsView v-else-if="view === 'credits'" />
  <MarketList v-else-if="view === 'market'" />
</template>
