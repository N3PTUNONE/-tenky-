// Service worker: aplikace funguje offline. Knihovny pro OCR se uloží při prvním použití.
const VERSION = 'v4';
const SHELL = `uctenky-shell-${VERSION}`;
const VENDOR = 'uctenky-vendor-v1';
const SHELL_FILES = [
  './', 'index.html', 'styles.css', 'manifest.webmanifest',
  'js/app.js', 'js/db.js', 'js/parser.js', 'js/search.js', 'js/categorizer.js', 'js/text.js', 'js/ocr.js', 'js/drive.js',
  'js/ui.js', 'js/icons.js', 'js/isdoc.js', 'js/lock.js', 'js/zip.js', 'js/features.js', 'js/i18n.js',
  'js/i18n-data.js',
  'icons/icon-192.png', 'icons/apple-touch-icon.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(SHELL).then((c) => c.addAll(SHELL_FILES)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    for (const key of await caches.keys()) {
      if (key.startsWith('uctenky-shell-') && key !== SHELL) await caches.delete(key);
    }
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (url.origin !== location.origin) return; // Google API jdou přímo na síť

  // Sdílení souboru z jiné aplikace (Android). iPhone tuto funkci webovým aplikacím nedovoluje.
  if (event.request.method === 'POST' && url.pathname.endsWith('/share-target')) {
    event.respondWith((async () => {
      const form = await event.request.formData();
      const file = form.get('file');
      if (file) {
        const cache = await caches.open('uctenky-share');
        await cache.put('shared-file', new Response(file, { headers: { 'Content-Type': file.type, 'X-Name': encodeURIComponent(file.name || '') } }));
      }
      return Response.redirect('./?shared=1', 303);
    })());
    return;
  }
  if (event.request.method !== 'GET') return;

  if (url.pathname.includes('/vendor/')) {
    // knihovny a jazyková data se nemění: z mezipaměti, jinak stáhnout a uložit
    event.respondWith(caches.open(VENDOR).then(async (cache) => {
      const hit = await cache.match(event.request);
      if (hit) return hit;
      const res = await fetch(event.request);
      if (res.ok) cache.put(event.request, res.clone());
      return res;
    }));
    return;
  }

  // aplikace: nejdřív síť (aby se načetla nová verze), bez sítě z mezipaměti
  event.respondWith((async () => {
    try {
      const res = await fetch(event.request);
      if (res.ok) (await caches.open(SHELL)).put(event.request, res.clone());
      return res;
    } catch {
      const cached = await caches.match(event.request, { ignoreSearch: true });
      return cached || caches.match('index.html');
    }
  })());
});
