/* Dinkabalen Match Control: keeps a copy of the app files so the page opens with no connection.
   Network first (online always gets the latest files), the copy only when the network fails or takes over 6 s.
   Only this site's own files: score-server requests (supabase.co) are never touched. */
const CACHE = 'dk-match-control-v2';
const FILES = ['./', './index.html', './admin.js', './engine.js', './admin.css', './theme.js', './fonts.css', './logo.jpg',
  './logo-sticker.webp', './qourts-wordmark.webp', './vendor/supabase-js-2.118.0.umd.js', '../config.js'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => Promise.all(FILES.map(f => c.add(new Request(f, { cache: 'reload' })).catch(() => { /* fetched again later */ }))))
    .then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k.startsWith('dk-match-control-') && k !== CACHE).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});
self.addEventListener('fetch', e => {
  const req = e.request, url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== self.location.origin) return;
  e.respondWith((async () => {
    const cache = await caches.open(CACHE);
    try {
      // no-cache: the browser checks with the server instead of reusing its own short-lived copy
      const net = req.mode === 'navigate' ? fetch(req.url, { cache: 'no-cache', credentials: 'same-origin' }) : fetch(req, { cache: 'no-cache' });
      const res = await Promise.race([net, new Promise((_, no) => setTimeout(() => no(new Error('timeout')), 6000))]);
      // A Wi-Fi sign-in page answering for a script or style is not the file: use the kept copy instead
      if ((req.destination === 'script' || req.destination === 'style') && (res.headers.get('content-type') || '').includes('text/html')) throw new Error('not the file');
      if (res.ok && res.type === 'basic') e.waitUntil(cache.put(req, res.clone()).catch(() => { /* storage full: keep the old copy */ }));
      return res;
    } catch (err) {
      const hit = await cache.match(req, { ignoreSearch: true }) || (req.mode === 'navigate' ? await cache.match('./index.html') : null);
      if (hit) return hit;
      throw err;
    }
  })());
});
