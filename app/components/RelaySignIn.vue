<script setup lang="ts">
import { storeToRefs } from 'pinia';
import { computed, onMounted, ref } from 'vue';
import { startUrl, useAccountStore } from '~/stores/account';
import { useSimulatorStore } from '~/stores/simulator';

const props = withDefaults(defineProps<{ hint?: string }>(), {
  hint: 'Sign in to open this simulator node.',
});

const store = useSimulatorStore();
const { authBusy, authError } = storeToRefs(store);
const accountStore = useAccountStore();
const { providers, authError: oauthError } = storeToRefs(accountStore);
const mode = ref<'login' | 'signup'>('login');
const email = ref('');
const password = ref('');

const hasProviders = computed(() => providers.value.google || providers.value.github);
const shownError = computed(() => oauthError.value ?? authError.value);

function returnPath() {
  return typeof window === 'undefined' ? '/' : `${window.location.pathname}${window.location.search}`;
}

function switchMode() {
  mode.value = mode.value === 'login' ? 'signup' : 'login';
  authError.value = null;
}

function submit() {
  if (mode.value === 'login') void store.signIn(email.value, password.value);
  else void store.signUp(email.value, password.value);
}

onMounted(() => {
  void accountStore.loadProviders();
  accountStore.readAuthError();
});
</script>

<template>
  <main class="auth">
    <form class="auth-card" @submit.prevent="submit">
      <h1>{{ mode === 'login' ? 'Sign in' : 'Create account' }}</h1>
      <p class="auth-hint">{{ props.hint }}</p>
      <template v-if="hasProviders">
        <div class="auth-providers">
          <a
            v-if="providers.google"
            class="auth-provider"
            :href="startUrl('google', 'login', returnPath())"
          >
            Continue with Google
          </a>
          <a
            v-if="providers.github"
            class="auth-provider"
            :href="startUrl('github', 'login', returnPath())"
          >
            Continue with GitHub
          </a>
        </div>
        <p class="auth-divider">or</p>
      </template>
      <label>
        Email
        <input v-model.trim="email" type="email" autocomplete="email" required />
      </label>
      <label>
        Password
        <input
          v-model="password"
          type="password"
          :autocomplete="mode === 'login' ? 'current-password' : 'new-password'"
          :minlength="mode === 'signup' ? 8 : undefined"
          required
        />
      </label>
      <p v-if="shownError" class="auth-error" role="alert">{{ shownError }}</p>
      <button type="submit" :disabled="authBusy">
        {{ authBusy ? 'Please wait…' : mode === 'login' ? 'Sign in' : 'Sign up' }}
      </button>
      <button type="button" class="auth-switch" @click="switchMode">
        {{ mode === 'login' ? 'Need an account? Sign up' : 'Already have an account? Sign in' }}
      </button>
    </form>
  </main>
</template>
