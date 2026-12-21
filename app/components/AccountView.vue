<script setup lang="ts">
import { storeToRefs } from 'pinia';
import { onMounted, ref, watch } from 'vue';
import { startUrl, useAccountStore } from '~/stores/account';
import type { AuthProvider } from '~/stores/account';
import { useSimulatorStore } from '~/stores/simulator';

const PROVIDERS: Array<{ id: AuthProvider; label: string }> = [
  { id: 'google', label: 'Google' },
  { id: 'github', label: 'GitHub' },
];

const simulator = useSimulatorStore();
const accountStore = useAccountStore();
const { authRequired, account, admin } = storeToRefs(simulator);
const {
  providers,
  identities,
  hasPassword,
  identitiesLoading,
  identitiesError,
  unlinkBusy,
  unlinkError,
  password,
  currentPassword,
  fieldErrors,
  passwordError,
  passwordSaving,
  passwordSaved,
} = storeToRefs(accountStore);

const checking = ref(true);

onMounted(async () => {
  if (!simulator.account) await simulator.checkAuth();
  checking.value = false;
  if (simulator.account) {
    void accountStore.loadProviders();
    void accountStore.loadIdentities();
  }
});

watch(account, (value) => {
  if (value && !checking.value) {
    void accountStore.loadProviders();
    void accountStore.loadIdentities();
  }
});

function identityFor(provider: AuthProvider) {
  return identities.value.find((identity) => identity.provider === provider) ?? null;
}
</script>

<template>
  <main v-if="checking" class="auth">
    <p class="empty">Checking sign-in…</p>
  </main>
  <RelaySignIn v-else-if="authRequired || !account" hint="Sign in to manage your account." />
  <main v-else class="account">
    <header class="page-head">
      <h1>Account</h1>
      <nav class="page-links" aria-label="Account">
        <a href="/">Marketplace</a>
        <a href="/?mine=1">My nodes</a>
        <a href="/?usage=1">Usage</a>
        <a href="/?earnings=1">Earnings</a>
        <a href="/?credits=1">Balance</a>
        <a v-if="admin" href="/?admin=1">Admin</a>
      </nav>
    </header>

    <section class="usage-section" aria-labelledby="providers-heading">
      <h2 id="providers-heading">Sign-in methods</h2>
      <p v-if="identitiesError" class="error-text" role="alert">{{ identitiesError }}</p>
      <p v-if="unlinkError" class="error-text" role="alert">{{ unlinkError }}</p>
      <p v-if="identitiesLoading && identities.length === 0" class="empty">Loading sign-in methods…</p>
      <ul class="account-list">
        <li v-for="provider in PROVIDERS" :key="provider.id" class="node-card account-row">
          <div class="account-row-head">
            <span class="node-name">{{ provider.label }}</span>
            <template v-if="identityFor(provider.id)">
              <span class="node-meta">{{ identityFor(provider.id)?.email }}</span>
              <span
                v-if="provider.id === 'github' && identityFor(provider.id)?.login"
                class="node-meta"
              >
                Username: {{ identityFor(provider.id)?.login }}
              </span>
            </template>
            <span v-else class="node-meta">Not connected</span>
          </div>
          <div class="account-row-actions">
            <button
              v-if="identityFor(provider.id)"
              type="button"
              class="btn"
              :disabled="unlinkBusy === provider.id"
              :aria-label="`Disconnect ${provider.label}`"
              @click="accountStore.unlink(provider.id)"
            >
              {{ unlinkBusy === provider.id ? 'Disconnecting…' : 'Disconnect' }}
            </button>
            <a
              v-else-if="providers[provider.id]"
              class="btn account-connect"
              :href="startUrl(provider.id, 'link', '/?account=1')"
              :aria-label="`Connect ${provider.label}`"
            >
              Connect
            </a>
            <span v-else class="empty">Not configured</span>
          </div>
        </li>
      </ul>
    </section>

    <section class="usage-section" aria-labelledby="password-heading">
      <h2 id="password-heading">{{ hasPassword ? 'Change password' : 'Set password' }}</h2>
      <p class="empty">
        Used to sign in with email and password, including the OpenCloudSim host CLI.
      </p>
      <form class="method-form" @submit.prevent="accountStore.savePassword()">
        <template v-if="hasPassword">
          <label>
            Current password
            <input v-model="currentPassword" type="password" autocomplete="current-password" required />
          </label>
          <p v-if="fieldErrors.currentPassword" class="error-text" role="alert">
            {{ fieldErrors.currentPassword }}
          </p>
        </template>
        <label>
          {{ hasPassword ? 'New password' : 'Password' }}
          <input
            v-model="password"
            type="password"
            autocomplete="new-password"
            minlength="8"
            maxlength="200"
            required
          />
        </label>
        <p v-if="fieldErrors.password" class="error-text" role="alert">{{ fieldErrors.password }}</p>
        <p v-if="passwordError" class="error-text" role="alert">{{ passwordError }}</p>
        <p v-if="passwordSaved" class="empty" role="status">Password saved.</p>
        <button type="submit" class="btn" :disabled="passwordSaving">
          {{ passwordSaving ? 'Saving…' : hasPassword ? 'Change password' : 'Set password' }}
        </button>
      </form>
    </section>
  </main>
</template>
