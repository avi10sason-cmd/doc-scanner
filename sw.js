/* Offline support. App files always come fresh from the server when there is a connection;
   the heavy text-recognition files are kept. Bump APP together with the version in app.js. */
const APP = 'scanner-app-4', KEEP = 'scanner-vendor-1';
const CORE = ['./', 'index.html', 'app.css', 'js/app.js', 'js/cv.js', 'js/pdf.js', 'sample.jpg', 'manifest.webmanifest', 'icons/icon-192.png'];
self.addEventListener('install', e => { e.waitUntil(caches.open(APP).then(c => c.addAll(CORE.map(u => new Request(u, { cache: 'reload' })))).then(() => self.skipWaiting())); });
self.addEventListener('activate', e => { e.waitUntil(caches.keys().then(k => Promise.all(k.filter(x => x !== APP && x !== KEEP).map(x => caches.delete(x)))).then(() => self.clients.claim())); });
self.addEventListener('fetch', e => {
  const u = new URL(e.request.url); if (e.request.method !== 'GET' || !(u.origin === location.origin || /fonts\.(googleapis|gstatic)\.com$/.test(u.host))) return;
  const heavy = u.pathname.includes('/vendor/') || u.host !== location.host;
  const keep = r => { if (r.ok || r.type === 'opaque') { const c = r.clone(); e.waitUntil(caches.open(heavy ? KEEP : APP).then(s => s.put(e.request, c))); } return r; };
  // no-cache: ask the server every time instead of trusting the browser's ten-minute copy
  e.respondWith(heavy ? caches.match(e.request).then(r => r || fetch(e.request).then(keep)) : fetch(e.request, { cache: 'no-cache' }).then(keep).catch(() => caches.match(e.request, { ignoreSearch: true })));
});
