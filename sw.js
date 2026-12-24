// Self-cleaning, zero-precache Service Worker (v4)
// Installs in <1ms without precaching 27 remote assets, immediately clears all
// old Cache-First caches, claims clients, and unregisters itself so iOS Home Screen
// PWAs always receive live updates directly from the network.

self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
      .then(() => self.clients.matchAll({ type: 'window', includeUncontrolled: true }))
      .then((clients) => {
        clients.forEach((client) => {
          try { client.navigate(client.url); } catch (e) {}
        });
      })
      .then(() => self.registration.unregister())
  );
});
