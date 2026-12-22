/*
 * Service Worker der Web-Version "Zuglord Historie".
 * Cacht die App-Hülle (HTML/CSS/JS/WASM/Icons), damit die App als PWA
 * vom Homescreen startet und offline läuft. Monatspakete und index.json
 * (eine Ebene über der App, im Root des Update-Servers) verwaltet die
 * App selbst in der Cache API ("zuglord-monatspakete-v1") – hier wird
 * dafür nichts angefasst.
 */
var SHELL_CACHE = 'zuglord-web-shell-v5';
var SHELL_FILES = [
  '.',
  'index.html',
  'style.css',
  'manifest.webmanifest',
  'portrait.webp',
  'icons/icon-192.png',
  'icons/icon-512.png',
  'icons/icon-maskable-512.png',
  'js/core.js',
  'js/fcb-schemas.js',
  'js/uper.js',
  'js/ticket-parser.js',
  'js/app.js',
  'vendor/pako.min.js',
  'vendor/sql-wasm.js',
  'vendor/sql-wasm.wasm',
  'vendor/zxing-library.min.js'
];

self.addEventListener('install', function (event) {
  event.waitUntil(
    caches.open(SHELL_CACHE)
      .then(function (cache) { return cache.addAll(SHELL_FILES); })
      .then(function () { return self.skipWaiting(); })
  );
});

self.addEventListener('activate', function (event) {
  event.waitUntil(
    caches.keys().then(function (keys) {
      return Promise.all(keys.map(function (key) {
        // Nur alte App-Hüllen löschen, Monatspakete bleiben.
        if (key.indexOf('zuglord-web-shell-') === 0 && key !== SHELL_CACHE) {
          return caches.delete(key);
        }
        return null;
      }));
    }).then(function () { return self.clients.claim(); })
  );
});

self.addEventListener('fetch', function (event) {
  var url = new URL(event.request.url);
  // Nur die eigene App-Hülle bedienen; index.json/Monatspakete im Root
  // und alles Fremde gehen normal ans Netz (App cacht Pakete selbst).
  if (url.origin !== self.location.origin ||
      url.pathname.indexOf(new URL('.', self.location.href).pathname) !== 0) {
    return;
  }
  if (event.request.mode === 'navigate') {
    // Seite: Netzwerk zuerst, offline die gecachte Hülle.
    event.respondWith(
      fetch(event.request).catch(function () {
        return caches.match('index.html');
      })
    );
    return;
  }
  // Statische Dateien: Cache zuerst, sonst Netz + nachcachen.
  event.respondWith(
    caches.match(event.request).then(function (cached) {
      if (cached) return cached;
      return fetch(event.request).then(function (resp) {
        if (resp.ok) {
          var clone = resp.clone();
          caches.open(SHELL_CACHE).then(function (cache) {
            cache.put(event.request, clone);
          });
        }
        return resp;
      });
    })
  );
});
