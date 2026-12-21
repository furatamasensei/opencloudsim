<script setup lang="ts">
import { onMounted, ref } from 'vue';

type View = 'session' | 'mine' | 'usage' | 'credits' | 'market' | 'earnings' | 'admin' | 'account' | 'builds';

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
          : params.get('earnings') === '1'
            ? 'earnings'
            : params.get('account') === '1'
              ? 'account'
              : params.get('builds') === '1'
                ? 'builds'
                : params.get('admin') === '1'
                  ? 'admin'
                  : 'market';
});
</script>

<template>
  <SimulatorStage v-if="view === 'session'" />
  <MyNodes v-else-if="view === 'mine'" />
  <UsageView v-else-if="view === 'usage'" />
  <CreditsView v-else-if="view === 'credits'" />
  <EarningsView v-else-if="view === 'earnings'" />
  <AccountView v-else-if="view === 'account'" />
  <AdminPayouts v-else-if="view === 'admin'" />
  <MarketList v-else-if="view === 'market'" />
  <BuildsView v-else-if="view === 'builds'" />
</template>
