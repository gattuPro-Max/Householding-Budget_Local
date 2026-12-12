// オフラインでも開けるように、アプリ本体のファイルを端末に保存する。
// 家計データはここでは扱わない（IndexedDBにだけ入っている）。
//
// 【更新の手動承認】
// 画面のファイルは「承認済みバージョン（ピン留め）」のキャッシュからだけ返す。
// 新しいバージョンが公開されても、利用者が設定画面で「更新する」を押すまで切り替えない。
// これで、改ざんされた画面のコード（index.html / app.js など）が勝手に読み込まれるのを防ぐ。
// ※ ただし sw.js 自体の更新はブラウザが自動で取りに行く仕様のため、このファイルだけは防げない。
const VERSION = '1.1.0';
const CACHE = 'kakeibo-' + VERSION;
const META = 'kakeibo-meta';
const PIN_KEY = './__pinned-cache';
const FILES = ['./', './index.html', './style.css', './app.js', './parser.js', './manifest.webmanifest',
  './icons/icon-180.png', './icons/icon-192.png', './icons/icon-512.png'];

async function getPinned() {
  const meta = await caches.open(META);
  const res = await meta.match(PIN_KEY);
  return res ? res.text() : null;
}

async function setPinned(name) {
  const meta = await caches.open(META);
  await meta.put(PIN_KEY, new Response(name));
}

async function cleanup(keep) {
  const keys = await caches.keys();
  await Promise.all(keys.filter((k) => k !== META && k !== keep && k !== CACHE).map((k) => caches.delete(k)));
}

self.addEventListener('install', (e) => {
  e.waitUntil((async () => {
    const cache = await caches.open(CACHE);
    // HTTPキャッシュを使わず、必ずサーバーの最新ファイルをこのバージョン用に保存する
    await cache.addAll(FILES.map((f) => new Request(f, { cache: 'reload' })));
    // 初回インストールのときだけ、自分を承認済みにする
    if (!(await getPinned())) await setPinned(CACHE);
  })());
});

self.addEventListener('activate', (e) => {
  e.waitUntil((async () => {
    await cleanup(await getPinned());
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== self.location.origin) return;
  e.respondWith((async () => {
    const pinned = await getPinned();
    if (pinned) {
      const cache = await caches.open(pinned);
      const hit = await cache.match(e.request, { ignoreSearch: true });
      if (hit) return hit;
    }
    // 承認済みのキャッシュにないもの（初回の読み込み途中など）だけネットから取る
    return fetch(e.request);
  })());
});

self.addEventListener('message', (e) => {
  const msg = e.data || {};
  if (msg.type === 'STATUS') {
    e.waitUntil((async () => {
      const pinned = await getPinned();
      e.source.postMessage({ type: 'STATUS', available: VERSION, pinned: pinned ? pinned.replace('kakeibo-', '') : null });
    })());
  }
  if (msg.type === 'APPLY') {
    e.waitUntil((async () => {
      await setPinned(CACHE);
      await cleanup(CACHE);
      await self.skipWaiting();
      e.source.postMessage({ type: 'APPLIED', version: VERSION });
    })());
  }
});
