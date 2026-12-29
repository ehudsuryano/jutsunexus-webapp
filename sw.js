/*
 * Offline support: the app's own files are cached on install and served from the cache, so the
 * app opens with no connection. The library itself is in IndexedDB, not here.
 *
 * Bump VERSION with every release: the new worker caches the new files, and the page offers an
 * "Update" button that swaps it in.
 *
 * Also shows syllabus update notifications (web push through Firebase Cloud Messaging; see
 * js/notify.js), in the language the page last stored in the PREFS cache.
 */
const VERSION = 'jn-web-1.10.0';
const PREFS = 'jn-prefs';
const FILES = [
  './',
  'index.html',
  'style.css',
  'graph.css',
  'extras.css',
  'manifest.webmanifest',
  'logo.png',
  'icons/icon-192.png',
  'icons/icon-512.png',
  'icons/apple-touch-icon.png',
  'icons/emblem-large.webp',
  'icons/emblem-small.webp',
  'vendor/pako.min.js',
  'vendor/qrcode.js',
  'vendor/jsQR.js',
  'js/scan.js',
  'js/prefs.js',
  'js/addmedia.js',
  'js/config.js',
  'js/drive.js',
  'js/subscriptions.js',
  'js/notify.js',
  'js/views/drivescreen.js',
  'js/views/sharescreens.js',
  'js/app.js',
  'js/launch.js',
  'js/spiral.js',
  'js/views/nexus.js',
  'js/db.js',
  'js/diagnostics.js',
  'js/avcfix.js',
  'js/dom.js',
  'js/i18n.js',
  'js/library.js',
  'js/links.js',
  'js/media.js',
  'js/packages.js',
  'js/player.js',
  'js/markers.js',
  'js/share.js',
  'js/ui.js',
  'js/zip.js',
  'js/graph/model.js',
  'js/graph/view.js',
  'js/views/map.js',
  'js/strings/en.js',
  'js/strings/he.js',
  'js/views/editors.js',
  'js/views/import.js',
  'js/views/library.js',
  'js/views/more.js',
  'js/views/technique.js',
  'js/practice.js',
  'js/views/practice.js',
  'js/views/session.js',
  'js/views/askai.js',
  'js/ai/reply.js',
  'js/ai/world.js',
  'js/ai/brief.js',
  'js/ai/plan.js',
];

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(VERSION).then((cache) => cache.addAll(FILES.map((f) => new Request(f, { cache: 'reload' })))));
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    for (const key of await caches.keys()) if (key !== VERSION && key !== PREFS) await caches.delete(key);
    await self.clients.claim();
  })());
});

self.addEventListener('message', (event) => {
  if (event.data === 'skipWaiting') self.skipWaiting();
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return; // package links and Google go straight to the network
  event.respondWith((async () => {
    const cache = await caches.open(VERSION);
    // Any page navigation (?open=… included) is the one-page app.
    const hit = req.mode === 'navigate'
      ? await cache.match('index.html')
      : await cache.match(req, { ignoreSearch: true });
    if (hit) return hit;
    try {
      return await fetch(req);
    } catch {
      return new Response('Offline', { status: 503, headers: { 'Content-Type': 'text/plain' } });
    }
  })());
});

// --- syllabus update notifications ------------------------------------------------------------

const TEXT = {
  en: {
    title: 'Syllabus updated',
    body: '{name} has new changes. Tap to get them.',
    unnamed: 'A syllabus you follow has new changes. Tap to get them.',
  },
  he: {
    title: 'תוכנית הלימוד עודכנה',
    body: 'יש שינויים חדשים ב־{name}. הקישו כדי לקבל אותם.',
    unnamed: 'יש שינויים חדשים בתוכנית לימוד שאתם עוקבים אחריה. הקישו כדי לקבל אותם.',
  },
};

async function notifyLanguage() {
  try {
    const hit = await (await caches.open(PREFS)).match('notify-lang');
    const code = hit ? (await hit.text()).trim() : '';
    return TEXT[code] ? code : 'en';
  } catch {
    return 'en';
  }
}

self.addEventListener('push', (event) => {
  let payload = {};
  try { payload = event.data ? event.data.json() : {}; } catch { /* not ours */ }
  // FCM wraps the message's data fields in `data`.
  const d = payload.data || payload;
  // The instructor's own words, with no update behind them: shown as written.
  if (d && d.kind === 'syllabus-message' && d.text) {
    event.waitUntil(self.registration.showNotification(d.name || 'JutsuNexus', {
      body: d.text, icon: 'icons/icon-192.png', dir: 'auto', data: { message: true },
    }));
    return;
  }
  if (!d || d.kind !== 'syllabus-update' || !d.fileId) return;
  event.waitUntil((async () => {
    const code = await notifyLanguage();
    const tx = TEXT[code];
    await self.registration.showNotification(tx.title, {
      body: d.name ? tx.body.replace('{name}', d.name) : tx.unnamed,
      icon: 'icons/icon-192.png',
      lang: code,
      dir: code === 'he' ? 'rtl' : 'ltr',
      // One per syllabus: a newer update replaces the older notification.
      tag: `syl.${d.fileId}`,
      data: { fileId: d.fileId },
    });
  })());
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const { fileId, message } = event.notification.data || {};
  if (!fileId && !message) return;
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const open = windows.find((w) => w.url.startsWith(self.registration.scope));
    if (open) {
      await open.focus();
      if (fileId) open.postMessage({ type: 'syllabus-check', fileId });
      return;
    }
    await self.clients.openWindow(new URL(fileId ? `./#/check/${encodeURIComponent(fileId)}` : './', self.registration.scope).href);
  })());
});
