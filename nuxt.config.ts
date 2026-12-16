// https://nuxt.com/docs/api/configuration/nuxt-config
export default defineNuxtConfig({
  compatibilityDate: '2025-07-15',
  devtools: { enabled: false },
  modules: ['@pinia/nuxt'],
  css: ['~/assets/css/main.css'],
  app: {
    head: {
      title: 'iOS Simulator',
      meta: [
        { name: 'viewport', content: 'width=device-width, initial-scale=1.0' },
        { name: 'theme-color', content: '#ffffff' },
      ],
    },
  },
  nitro: {
    // Nitro handles the upgrade on /ws; the handler lives in server/routes/ws.ts
    experimental: { websocket: true },
  },
});
