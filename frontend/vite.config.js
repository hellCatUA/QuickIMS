import { createHash } from 'node:crypto'
import { fileURLToPath, URL } from 'node:url'
import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'

/**
 * Emits /sw.js with the list of built files so the app shell (including the barcode
 * WebAssembly) is cached for offline use. API calls are never cached by the worker.
 */
function serviceWorker() {
  return {
    name: 'quickims-service-worker',
    apply: 'build',
    generateBundle(_options, bundle) {
      const files = Object.keys(bundle).filter((f) => !f.endsWith('.map'))
      const version = createHash('sha1').update(files.sort().join('|')).digest('hex').slice(0, 12)
      const precache = ['/', '/manifest.webmanifest', '/icon.svg', '/icon-192.png', '/icon-512.png', '/scanner-test-code.svg', ...files.map((f) => '/' + f)]
      const source = `// generated at build time
const VERSION = ${JSON.stringify(version)};
const CACHE = 'quickims-' + VERSION;
const PRECACHE = ${JSON.stringify(precache)};
self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((c) => c.addAll(PRECACHE)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (event) => {
  event.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k.startsWith('quickims-') && k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/auth/') || url.pathname === '/healthz') return;
  if (req.mode === 'navigate') {
    // the saved app when offline, and when a reverse proxy answers 502/503/504 itself (QuickIMS is
    // restarting): QuickIMS's own responses carry X-QuickIMS
    const saved = () => caches.match('/', { ignoreSearch: true });
    event.respondWith(fetch(req).then((res) => ([502, 503, 504].includes(res.status) && !res.headers.has('x-quickims') ? saved().then((hit) => hit || res) : res), saved));
    return;
  }
  event.respondWith(caches.match(req).then((hit) => hit || fetch(req)));
});
`
      this.emitFile({ type: 'asset', fileName: 'sw.js', source })
    },
  }
}

export default defineConfig({
  plugins: [vue(), serviceWorker()],
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
      '@couriers': fileURLToPath(new URL('../backend/app/data/couriers', import.meta.url)),
    },
  },
  build: {
    outDir: 'dist',
    assetsInlineLimit: 0,
    chunkSizeWarningLimit: 1200,
  },
  server: {
    port: 5173,
    fs: { allow: ['..'] },
    proxy: {
      '/api': 'http://127.0.0.1:8000',
      '/auth': 'http://127.0.0.1:8000',
      '/healthz': 'http://127.0.0.1:8000',
    },
  },
})
