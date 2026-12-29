import { defineConfig } from 'vite';

export default defineConfig({
  optimizeDeps: {
    exclude: ['@splatstage/core', '@splatstage/renderer', '@splatstage/player'],
  },
  server: {
    port: 5174,
    proxy: {
      '/api': 'http://localhost:4179',
      '/exports': 'http://localhost:4179',
      '/sample-assets': 'http://localhost:4179',
    },
  },
});
