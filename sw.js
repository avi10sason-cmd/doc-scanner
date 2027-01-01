/* Offline support: app files network-first, heavy OCR files cache-first. Bump V when vendor files change. */
const V = 'scanner-1', CORE = ['./', 'index.html', 'app.css', 'js/app.js', 'js/cv.js', 'js/pdf.js', 'sample.jpg', 'manifest.webmanifest', 'icons/icon-192.png'];
self.addEventListener('install', e => { e.waitUntil(caches.open(V).then(c => c.addAll(CORE)).then(() => self.skipWaiting())); });
self.addEventListener('activate', e => { e.waitUntil(caches.keys().then(k => Promise.all(k.filter(x => x !== V).map(x => caches.delete(x)))).then(() => self.clients.claim())); });
self.addEventListener('fetch', e => {
  const u = new URL(e.request.url); if (e.request.method !== 'GET' || !(u.origin === location.origin || /fonts\.(googleapis|gstatic)\.com$/.test(u.host))) return;
  const keep = r => { if (r.ok || r.type === 'opaque') { const c = r.clone(); caches.open(V).then(s => s.put(e.request, c)); } return r; };
  const heavy = u.pathname.includes('/vendor/') || u.host !== location.host;
  e.respondWith(heavy ? caches.match(e.request).then(r => r || fetch(e.request).then(keep)) : fetch(e.request).then(keep).catch(() => caches.match(e.request, { ignoreSearch: true })));
});
