'use strict';

/**
 * AirGrab AI — Service Worker (v2.0.0)
 * Caches app shell for offline startup AND caches immutable AI model weights/WASM
 * from jsDelivr for fast subsequent launches.
 *
 * PRIVACY GUARANTEE:
 *   - NEVER caches WebSocket signaling responses, biometric data, or user file transfers.
 */

const SHELL_CACHE = 'airgrab-shell-v5';
const MODEL_CACHE = 'airgrab-models-v2';

const APP_SHELL = [
  './',
  './index.html',
  './styles.css',
  './manifest.json',
  './icons/icon-96.png',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/apple-touch-icon.png',
  './js/app.js',
  './js/state.js',
  './js/sha256.js',
  './js/utils.js',
  './js/security.js',
  './js/notifications.js',
  './js/mqtt-lite.js',
  './js/discovery.js',
  './js/transfer.js',
  './js/diagnostics.js',
  './js/ui/icons.js',
  './js/ui/views.js',
  './js/vision/gesture-classifier.js',
  './js/vision/liveness.js',
  './js/vision/hand-tracker.js',
  './js/vision/face-verifier.js',
  './js/vision/vision-manager.js',
];

const MODEL_HOSTS = new Set(['cdn.jsdelivr.net']);

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(SHELL_CACHE).then((cache) => cache.addAll(APP_SHELL)).catch(() => {})
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys
          .filter((k) => k !== SHELL_CACHE && k !== MODEL_CACHE)
          .map((k) => caches.delete(k))
      )
    ).then(() => self.clients.claim())
  );
});

self.addEventListener('message', (event) => {
  if (event.data?.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);

  // Never cache WebSocket upgrades, health probes, API routes, or blob URLs
  if (url.protocol === 'blob:' || url.protocol === 'data:' || url.pathname.startsWith('/ws') || url.pathname === '/health') {
    return;
  }

  // Immutable AI model weights & scripts: Cache-First
  if (MODEL_HOSTS.has(url.hostname)) {
    event.respondWith(
      caches.open(MODEL_CACHE).then(async (cache) => {
        const cached = await cache.match(req);
        if (cached) return cached;
        const fresh = await fetch(req);
        if (fresh && fresh.ok) cache.put(req, fresh.clone());
        return fresh;
      }).catch(() => caches.match(req))
    );
    return;
  }

  // Same-origin app shell: Stale-While-Revalidate (fast offline + auto-updates)
  if (url.origin === self.location.origin) {
    event.respondWith(
      caches.open(SHELL_CACHE).then(async (cache) => {
        const cached = await cache.match(req);
        const networkPromise = fetch(req).then((res) => {
          if (res && res.ok) cache.put(req, res.clone());
          return res;
        }).catch(() => cached);
        return cached || networkPromise;
      })
    );
  }
});
