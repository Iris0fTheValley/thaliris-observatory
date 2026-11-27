import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

const api = `http://127.0.0.1:${process.env.OBSERVATORY_PORT || 7842}`;
const dev = new URL(process.env.OBSERVATORY_DEV_ORIGIN || `http://127.0.0.1:${process.env.OBSERVATORY_VITE_PORT || 5173}`);

if (!['127.0.0.1', 'localhost'].includes(dev.hostname) || dev.protocol !== 'http:' || dev.username || dev.password ||
    dev.pathname !== '/' || dev.search || dev.hash) throw new Error('Vite 地址必须为本地 HTTP 地址。');

function currentToken() {
  if (process.env.VITE_OBSERVATORY_TOKEN) return process.env.VITE_OBSERVATORY_TOKEN;
  try {
    const home = process.env.OBSERVATORY_HOME || path.join(os.homedir(), '.thaliris-observatory');
    const connection = JSON.parse(fs.readFileSync(path.join(home, 'wish-connection.json'), 'utf8'));
    if (new URL(connection.url).origin === api && typeof connection.token === 'string') return connection.token;
  } catch { /* A separately started backend may still be writing its connection file. */ }
  return '';
}

export default defineConfig({
  plugins: [react(), {
    name: 'observatory-development-token',
    apply: 'serve',
    configureServer(server) {
      const p = server.config.server.port;
      const hosts = new Set([`127.0.0.1:${p}`, `localhost:${p}`]);
      if (p === 80) { hosts.add('127.0.0.1'); hosts.add('localhost'); }
      server.middlewares.use((req, res, next) => {
        if (hosts.has(req.headers.host || '')) return next();
        res.writeHead(421).end('host not allowed');
      });
    },
    transformIndexHtml() {
      const token = currentToken();
      return [{ tag: 'meta', attrs: { name: 'observatory-token', content: token }, injectTo: 'head' }];
    },
  }],
  define: { 'import.meta.env.VITE_OBSERVATORY_TOKEN': 'undefined' },
  server: {
    host: dev.hostname,
    port: Number(dev.port || 80),
    strictPort: true,
    cors: false,
    headers: process.env.OBSERVATORY_VITE_INSTANCE ? { 'X-Observatory-Vite': process.env.OBSERVATORY_VITE_INSTANCE } : {},
    proxy: {
      '/api': {
        target: api, changeOrigin: true, ws: false,
        configure(proxy) {
          proxy.on('proxyReq', (outgoing, incoming) => {
            // An existing backend cannot acquire a new origin whitelist at runtime. Only
            // translate requests from this exact development origin; leave all others intact.
            if (process.env.OBSERVATORY_PROXY_REUSED_BACKEND === '1' &&
                incoming.headers.origin === dev.origin && incoming.headers.host === dev.host) {
              outgoing.setHeader('origin', api);
            }
          });
        },
      },
    },
  },
  build: { outDir: 'dist', emptyOutDir: true, sourcemap: false, chunkSizeWarningLimit: 700 },
});
