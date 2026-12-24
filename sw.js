const CACHE_NAME = 'phototuck-gemini-v3';
const ASSETS = [
  './',
  './index.html',
  './styles.css?v=3',
  './data.js?v=3',
  './app.js?v=3',
  './manifest.webmanifest',
  './icon-192.png',
  './icon-512.png',
  './apple-touch-icon.png',
  './assets/portrait_1.jpg',
  './assets/portrait_2.jpg',
  './assets/portrait_3.jpg',
  './assets/portrait_4.jpg',
  './assets/travel_tram.jpg',
  './assets/travel_kyoto.jpg',
  './assets/travel_sunset.jpg',
  './assets/travel_camp.jpg',
  './assets/life_cat.jpg',
  './assets/cat_burst_2.jpg',
  './assets/cat_burst_3.jpg',
  './assets/life_ramen.jpg',
  './assets/life_shibuya.jpg',
  './assets/life_cosmos.jpg',
  './assets/ocr_boarding.svg',
  './assets/ocr_shinkansen.svg',
  './assets/ocr_shinkansen_13a.svg',
  './assets/ocr_wifi.svg'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(ASSETS)).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
    ).then(() => self.clients.claim())
  );
});

// Network-first strategy: online visits always receive latest updates immediately;
// offline visits gracefully fall back to cached assets.
self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET') return;
  event.respondWith(
    fetch(event.request)
      .then((res) => {
        if (res && res.status === 200) {
          const copy = res.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(event.request, copy));
        }
        return res;
      })
      .catch(() => caches.match(event.request))
  );
});
