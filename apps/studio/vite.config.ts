import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

const __dirname = dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: {
      '@splatstage/core': resolve(__dirname, '../../packages/core/src/index.ts'),
      '@splatstage/renderer': resolve(__dirname, '../../packages/renderer/src/index.ts'),
      '@splatstage/player': resolve(__dirname, '../../packages/player/src/index.ts'),
    },
  },
  optimizeDeps: {
    exclude: ['@splatstage/core', '@splatstage/renderer', '@splatstage/player'],
  },
  server: {
    port: 5173,
    proxy: {
      '/api': 'http://localhost:4179',
      '/exports': 'http://localhost:4179',
      '/sample-assets': 'http://localhost:4179',
    },
  },
});
