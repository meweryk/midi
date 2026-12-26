/* Service Worker приложения «midi».
   Версия задаётся ОДИН раз — в pages.js (MW_VERSION): меняете её при каждой выкладке,
   и браузер сам заметит обновление (pages.js импортируется ниже). */
try { importScripts('/midi/pages.js'); } catch (err) { console.error('[SW] pages.js не загружен', err); }

const VERSION = self.MW_VERSION || 'dev';
const CACHE_NAME = 'midi-core-v' + VERSION;      // страницы и файлы приложения
const DYNAMIC_CACHE = 'midi-dyn-v' + VERSION;    // то, что докачано по ходу работы + временный WAV
// Удаляем только СВОИ старые кеши. На домене meweryk.github.io живут и другие проекты:
// их кеши (и localStorage) трогать нельзя.
const OWN_CACHE_PREFIXES = ['midi-core-v', 'midi-dyn-v', 'midi-bells-v'];
const SCOPE_PATH = '/midi/';
const FALLBACK_HTML = '/midi/index.html';
const FALLBACK_IMAGE = '/midi/icon-192.png';
const TEMP_FILE_URL = '/midi/get-temporary-file';
const NAV_TIMEOUT_MS = 4000;                     // медленная сеть: через 4 с берём копию из кеша
const CDN_HOSTS = ['cdn.jsdelivr.net', 'cdnjs.cloudflare.com', 'fonts.googleapis.com', 'fonts.gstatic.com'];

const CORE_FILES = [
  '/midi/',
  '/midi/index.html',
  '/midi/theme.css',
  '/midi/desktop.css',
  '/midi/pages.js',
  '/midi/menu.js',
  '/midi/splash.js',
  '/midi/native.js',
  '/midi/csv-sound.js',
  '/midi/sw-register.js',
  '/midi/icon-192.png',
  '/midi/icon-512.png',
  '/midi/logo.png',
  '/midi/manifest.json',
  '/midi/README.md',
  '/midi/LICENSE',
  '/midi/NOTICE'
];

// Запасной список страниц на случай, если pages.js не загрузился
const LEGACY_PAGES = [
  '/midi/container/processorG.html',
  '/midi/container/kolokol0018.html',
  '/midi/container/OrganicStudioFinal.html',
  '/midi/container/Handpan_Acoustic_Simulator_432Hz.html',
  '/midi/container/Vortex-gen.html',
  '/midi/container/SWB_Generator.html',
  '/midi/container/binGenCod90.html',
  '/midi/container/HelmgoltzFormGenDrop.html',
  '/midi/container/calc_music.html',
  '/midi/container/tuner.html',
  '/midi/container/genCvetZvukPro.html',
  '/midi/container/Optifreq.html',
  '/midi/container/hladni.html',
  '/midi/container/chladni-vortex.html',
  '/midi/container/dna.html',
  '/midi/container/Raman-ir-uv.html',
  '/midi/container/converter-A.html',
  '/midi/container/sound_color_frequency.html',
  '/midi/container/Eyler.html',
  '/midi/container/Spector_bin.html',
  '/midi/README.html',
  '/midi/license.html'
];

const listedPages = (self.MW_PAGES || [])
  .flatMap(group => group.items)
  .filter(item => !/^https?:/.test(item.path))
  .map(item => '/midi/' + item.path);

// Внешние библиотеки, без которых страницы не работают офлайн
const EXTERNAL_DEPS = [
  'https://cdn.jsdelivr.net/npm/bootstrap@5.3.0/dist/css/bootstrap.min.css',
  'https://cdn.jsdelivr.net/npm/bootstrap@5.3.0/dist/js/bootstrap.bundle.min.js',
  'https://cdnjs.cloudflare.com/ajax/libs/font-awesome/6.4.0/css/all.min.css',
  'https://cdnjs.cloudflare.com/ajax/libs/font-awesome/6.4.0/webfonts/fa-solid-900.woff2',
  'https://cdnjs.cloudflare.com/ajax/libs/three.js/r128/three.min.js',
  'https://cdn.jsdelivr.net/npm/three@0.128.0/examples/js/controls/OrbitControls.js',
  'https://fonts.googleapis.com/css2?family=Cinzel:wght@500;700&family=Inter:wght@300;400;600&display=swap',
  'https://fonts.googleapis.com/css2?family=Inter:wght@300;400;500;600;700&family=JetBrains+Mono:wght@400;600&display=swap'
];

const urlsToCache = [...new Set([
  ...CORE_FILES,
  ...(listedPages.length ? listedPages : LEGACY_PAGES),
  ...EXTERNAL_DEPS
])];

// Ищем только в кешах этого приложения (не в чужих кешах того же домена)
async function matchOwn(request, options) {
  for (const name of [CACHE_NAME, DYNAMIC_CACHE]) {
    const cache = await caches.open(name);
    const hit = await cache.match(request, options);
    if (hit) return hit;
  }
  return undefined;
}

// ================= УСТАНОВКА: кешируем всё приложение =================
// skipWaiting здесь НЕТ: новая версия ждёт, пока пользователь согласится обновиться
// (см. sw-register.js). При первой установке она активируется сразу сама.
self.addEventListener('install', event => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE_NAME);
    const failed = [];
    await Promise.all(urlsToCache.map(async url => {
      try {
        // свои файлы просим у сервера заново, внешние — обычным запросом
        await cache.add(new Request(url, url.startsWith('http') ? {} : { cache: 'reload' }));
      } catch (err) {
        failed.push(url);
      }
    }));
    if (failed.length) console.warn('[SW] не удалось закешировать:', failed);
  })());
});

// ================= АКТИВАЦИЯ: убираем только свои старые кеши =================
self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.map(async key => {
      if (key === CACHE_NAME || key === DYNAMIC_CACHE) return;
      if (OWN_CACHE_PREFIXES.some(prefix => key.startsWith(prefix))) {
        await caches.delete(key);
        return;
      }
      // Старое имя 'dynamic-cache-v*' могло принадлежать и другому проекту:
      // удаляем, только если внутри лежат файлы из /midi/
      if (key.startsWith('dynamic-cache-v')) {
        const requests = await (await caches.open(key)).keys();
        if (requests.some(r => new URL(r.url).pathname.startsWith(SCOPE_PATH))) await caches.delete(key);
      }
    }));
    await self.clients.claim();
  })());
});

// Команда от страницы: пользователь согласился обновиться
self.addEventListener('message', event => {
  if (event.data && event.data.action === 'skipWaiting') self.skipWaiting();
});

// ================= ЗАПРОСЫ =================
async function handleNavigation(request) {
  const url = new URL(request.url);
  const key = url.origin + url.pathname;          // одна копия страницы, без ?параметров
  const cache = await caches.open(CACHE_NAME);
  const network = fetch(request).then(res => {
    if (res.ok) cache.put(key, res.clone());       // кешируем только успешные ответы
    return res;
  });
  network.catch(() => {});
  const timeout = new Promise(resolve => setTimeout(() => resolve(null), NAV_TIMEOUT_MS));
  try {
    const res = await Promise.race([network, timeout]);
    if (res) return res;
    return (await matchOwn(key)) || network;       // сеть тормозит: показываем копию из кеша
  } catch (err) {
    return (await matchOwn(key)) || (await matchOwn(FALLBACK_HTML)) || Response.error();
  }
}

async function handleStatic(request) {
  const cached = await matchOwn(request, { ignoreVary: true });
  if (cached) return cached;
  try {
    const res = await fetch(request);
    const url = new URL(request.url);
    const allowed = url.origin === self.location.origin || CDN_HOSTS.includes(url.hostname);
    if (allowed && res.ok && res.status === 200) {
      const copy = res.clone();
      caches.open(DYNAMIC_CACHE).then(cache => cache.put(request, copy));
    }
    return res;
  } catch (err) {
    if (request.destination === 'image') return (await matchOwn(FALLBACK_IMAGE)) || Response.error();
    if (request.destination === 'style') return new Response('', { status: 204, headers: { 'Content-Type': 'text/css' } });
    if (request.destination === 'script') return new Response('// Offline', { status: 200, headers: { 'Content-Type': 'application/javascript' } });
    return new Response('', { status: 503 });
  }
}

self.addEventListener('fetch', event => {
  const request = event.request;

  // 1. ВРЕМЕННЫЙ WAV между страницами (processorG -> Spector_bin)
  if (request.url.includes(TEMP_FILE_URL) && request.method === 'PUT') {
    event.respondWith(
      caches.open(DYNAMIC_CACHE)
        .then(cache => request.blob().then(blob => cache.put(TEMP_FILE_URL, new Response(blob, {
          status: 200,
          headers: { 'Content-Type': 'audio/wav' }
        }))))
        .then(() => new Response(JSON.stringify({ success: true }), { headers: { 'Content-Type': 'application/json' } }))
        .catch(err => new Response(JSON.stringify({ error: err.message }), { status: 500, headers: { 'Content-Type': 'application/json' } }))
    );
    return;
  }
  if (request.url.includes(TEMP_FILE_URL) && request.method === 'GET') {
    event.respondWith(
      caches.open(DYNAMIC_CACHE)
        .then(cache => cache.match(TEMP_FILE_URL))
        .then(cached => cached || new Response('Файл не найден или устарел', { status: 404 }))
    );
    return;
  }

  if (request.method !== 'GET' || request.headers.has('range')) return;

  // 2. Переходы по страницам: сеть, а без сети (или при медленной сети) — копия из кеша
  if (request.mode === 'navigate' || request.destination === 'document') {
    event.respondWith(handleNavigation(request));
    return;
  }

  // 3. Всё остальное: сначала кеш приложения, потом сеть
  event.respondWith(handleStatic(request));
});
