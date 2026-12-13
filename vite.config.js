import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { VitePWA } from 'vite-plugin-pwa'

// https://vite.dev/config/
export default defineConfig({
  // The short commit this build came from (set by Vercel), shown in problem reports.
  define: {
    'import.meta.env.VITE_APP_VERSION': JSON.stringify((process.env.VERCEL_GIT_COMMIT_SHA || '').slice(0, 7) || 'dev'),
  },
  server: {
    port: Number(process.env.PORT) || 5183,
  },
  // Loaded on demand (Community's word filter); pre-bundling it stops the dev
  // server discovering it mid-session and reloading the page under a test.
  optimizeDeps: { include: ['obscenity'] },
  // Generous timeouts: the SQL tests boot an in-process Postgres and every
  // component test spins up jsdom, so on a busy machine (or CI) the 5s default
  // fails tests that are merely slow, not broken.
  test: {
    testTimeout: 60000, // the database tests build the whole schema; slow when many run at once
    hookTimeout: 120000,
    // Unit tests never talk to a real Supabase project, and a fresh checkout
    // (or CI) has no .env.local — without these, any test that imports
    // src/lib/supabase.js dies with "supabaseUrl is required". Test env wins
    // over .env.local, so a developer's real keys aren't picked up either.
    env: {
      VITE_SUPABASE_URL: 'https://unit-tests.supabase.test',
      VITE_SUPABASE_ANON_KEY: 'unit-test-anon-key',
    },
  },
  plugins: [
    react(),
    VitePWA({
      registerType: 'autoUpdate',
      // Custom service worker (src/sw.js) instead of the fully-generated
      // one — needed to handle 'push' and 'notificationclick' events for
      // reminder notifications, which generateSW mode has no hook for.
      strategies: 'injectManifest',
      srcDir: 'src',
      filename: 'sw.js',
      injectManifest: {
        globPatterns: ['**/*.{js,css,html,svg,png,ico,woff2}'],
      },
      includeAssets: ['favicon.svg', 'icons/apple-touch-icon.png'],
      manifest: {
        name: 'Attune',
        short_name: 'Attune',
        description: 'Track food. Feel the pattern. Attune connects what you eat to how you feel.',
        theme_color: '#0f0f0f',
        background_color: '#1c1612',
        display: 'standalone',
        start_url: '/',
        icons: [
          { src: '/icons/icon-192.png', sizes: '192x192', type: 'image/png' },
          { src: '/icons/icon-512.png', sizes: '512x512', type: 'image/png' },
          { src: '/icons/icon-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
        ],
      },
    }),
  ],
})
