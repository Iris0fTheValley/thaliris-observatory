import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// Dev: `npm run dev` at the repo root starts the API server with a fixed OBSERVATORY_TOKEN and
// allows http://localhost:5173. The proxy must rewrite Host (changeOrigin) or the server's
// DNS-rebinding guard refuses the request.
const api = `http://127.0.0.1:${process.env.OBSERVATORY_PORT ?? 7842}`;

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    strictPort: true,
    proxy: {
      '/api': { target: api, changeOrigin: true, ws: false },
    },
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    sourcemap: false,
    chunkSizeWarningLimit: 700,
  },
});
