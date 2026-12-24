// Minimal Service Worker to enable PWA "Add to Home Screen / Install App" without stale cache issues.
self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener('fetch', (event) => {
  // Pass through to network so real-time matches and deployments always stay fresh.
  event.respondWith(fetch(event.request));
});
