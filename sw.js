/*
 * H.O Travel - offline support for trip kits.
 *
 * One shared service worker for the whole site (scope "/"). It only acts on
 * kit pages (/kit_*) and on the CDN files they load; every other request
 * (projects.html, 404.html, thank-you.html...) goes straight to the network.
 *
 * - A kit page sends "ho-cache-kit" with its expiry date and the list of its
 *   files. Everything is stored in a per-kit cache ("ho-kit-<code>").
 * - Netlify redirects /kit_ABC/Index.html to /kit_abc/ (lowercase), so cache
 *   keys are normalised to the lowercase path. Both spellings work offline.
 * - On/after the kit's expiry date the cache is deleted and never served.
 *   (A service worker only runs when the browser wakes it, so the deletion
 *   happens the first time any ho-travel page is opened after that date.)
 */
const KIT_PREFIX = 'ho-kit-';
const CDN_CACHE = 'ho-cdn-v1';
const META_KEY = '/__ho_meta__';
const CDN_HOSTS = ['cdn.tailwindcss.com', 'cdnjs.cloudflare.com', 'cdn.jsdelivr.net',
  'unpkg.com', 'fonts.googleapis.com', 'fonts.gstatic.com'];
const NETWORK_TIMEOUT_MS = 5000;

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => {
  e.waitUntil(self.clients.claim().then(purgeExpired));
});

function kitOf(url) {
  const m = url.pathname.toLowerCase().match(/^\/(kit_[a-z0-9]+)(\/|$)/);
  return m ? m[1] : null;
}

function keyFor(url) {
  let p = url.pathname.toLowerCase();
  if (/^\/kit_[a-z0-9]+$/.test(p)) p += '/';
  if (p.endsWith('/')) p += 'index.html';
  return self.location.origin + p;
}

const expiryMemo = new Map();
async function expiryOf(kit) {
  if (expiryMemo.has(kit)) return expiryMemo.get(kit);
  const c = await caches.open(KIT_PREFIX + kit);
  const meta = await c.match(META_KEY);
  const exp = meta ? (await meta.json()).expiry : 0;
  expiryMemo.set(kit, exp);
  return exp;
}

async function deleteKit(kit) {
  expiryMemo.delete(kit);
  await caches.delete(KIT_PREFIX + kit);
  const left = (await caches.keys()).filter((n) => n.startsWith(KIT_PREFIX));
  if (!left.length) await caches.delete(CDN_CACHE);
}

async function purgeExpired() {
  for (const name of await caches.keys()) {
    if (!name.startsWith(KIT_PREFIX)) continue;
    const kit = name.slice(KIT_PREFIX.length);
    const exp = await expiryOf(kit);
    if (!exp || Date.now() >= exp) await deleteKit(kit);
  }
}

/* Returns the kit's cache if it exists and is still valid, otherwise null. */
async function liveCache(kit) {
  if (!(await caches.has(KIT_PREFIX + kit))) return null;
  const exp = await expiryOf(kit);
  if (!exp || Date.now() >= exp) { await deleteKit(kit); return null; }
  return caches.open(KIT_PREFIX + kit);
}

function withTimeout(promise, ms) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('timeout')), ms);
    promise.then((v) => { clearTimeout(t); resolve(v); }, (e) => { clearTimeout(t); reject(e); });
  });
}

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin === self.location.origin) {
    const kit = kitOf(url);
    if (kit) e.respondWith(handleKit(e, req, url, kit));
  } else if (CDN_HOSTS.includes(url.hostname)) {
    e.respondWith(handleCdn(e, req));
  } else if (req.destination === 'image' && url.protocol === 'https:') {
    e.respondWith(handleExternalImage(req));
  }
});

/* Photos a kit embeds from other sites: network first, saved copy when offline. */
async function handleExternalImage(req) {
  const fromNetwork = fetch(req);
  fromNetwork.catch(() => {});
  try {
    return await withTimeout(fromNetwork, NETWORK_TIMEOUT_MS);
  } catch (err) {
    for (const name of await caches.keys()) {
      if (!name.startsWith(KIT_PREFIX)) continue;
      if (!(await liveCache(name.slice(KIT_PREFIX.length)))) continue;
      const hit = await (await caches.open(name)).match(req.url);
      if (hit) return hit;
    }
    return fromNetwork;
  }
}

async function handleKit(e, req, url, kit) {
  const cache = await liveCache(kit);
  if (!cache) return fetch(req);
  const key = keyFor(url);
  const isDoc = req.mode === 'navigate' || /\.(html|pdf)$/.test(key);

  const fromNetwork = fetch(req).then((res) => {
    if (res.ok && res.type === 'basic') {
      const copy = res.clone();
      e.waitUntil(cache.put(key, copy));
    }
    return res;
  });
  fromNetwork.catch(() => {});

  if (isDoc) {
    // Pages and PDFs: network first (so updates show up), cache when offline or very slow.
    try {
      return await withTimeout(fromNetwork, NETWORK_TIMEOUT_MS);
    } catch (err) {
      const hit = await cache.match(key);
      if (hit) return hit;
      return fromNetwork;
    }
  }
  // Images and other files: cache first, refresh in the background.
  const hit = await cache.match(key);
  if (hit) {
    e.waitUntil(fromNetwork.catch(() => {}));
    return hit;
  }
  return fromNetwork;
}

async function handleCdn(e, req) {
  const cache = await caches.open(CDN_CACHE);
  const hit = await cache.match(req.url);
  const fromNetwork = fetch(req).then((res) => {
    if (res.ok || res.type === 'opaque') e.waitUntil(cache.put(req.url, res.clone()));
    return res;
  });
  if (hit) {
    e.waitUntil(fromNetwork.catch(() => {}));
    return hit;
  }
  return fromNetwork;
}

self.addEventListener('message', (e) => {
  const d = e.data || {};
  if (d.type === 'ho-cache-kit') e.waitUntil(cacheKit(d, e.source));
  if (d.type === 'ho-purge-kit') {
    const kit = String(d.kit || '').toLowerCase();
    if (/^kit_[a-z0-9]+$/.test(kit)) e.waitUntil(deleteKit(kit));
  }
});

async function cacheCdnUrl(cdn, href) {
  if (await cdn.match(href)) return;
  let res;
  try { res = await fetch(href, { mode: 'cors', credentials: 'omit' }); }
  catch (err) { res = await fetch(href, { mode: 'no-cors' }); }
  if (!(res.ok || res.type === 'opaque')) return;
  await cdn.put(href, res.clone());
  // Stylesheets: also save the fonts/images they point to.
  const type = res.headers.get('content-type') || '';
  if (res.type !== 'opaque' && type.includes('text/css')) {
    const css = await res.text();
    const refs = [...css.matchAll(/url\(\s*['"]?([^'")]+)['"]?\s*\)/g)]
      .map((m) => m[1]).filter((u) => !u.startsWith('data:'));
    for (const r of refs) {
      const abs = new URL(r, href);
      if (CDN_HOSTS.includes(abs.hostname)) {
        try { await cacheCdnUrl(cdn, abs.href); } catch (err) { /* skip */ }
      }
    }
  }
}

async function cacheKit(d, client) {
  const kit = String(d.kit || '').toLowerCase();
  if (!/^kit_[a-z0-9]+$/.test(kit)) return;
  const exp = Date.parse(d.expiry);
  if (!exp || Date.now() >= exp) { await deleteKit(kit); return; }

  const cache = await caches.open(KIT_PREFIX + kit);
  await cache.put(META_KEY, new Response(JSON.stringify({ expiry: exp })));
  expiryMemo.set(kit, exp);
  const cdn = await caches.open(CDN_CACHE);

  let saved = 0, failed = 0;
  const queue = [...new Set(d.urls || [])];
  async function worker() {
    while (queue.length) {
      const u = queue.shift();
      try {
        const url = new URL(u, self.location.origin);
        if (url.origin === self.location.origin) {
          if (kitOf(url) !== kit) continue;
          const key = keyFor(url);
          // The page itself is always refreshed; other files only if missing.
          if (!key.endsWith('/index.html') && await cache.match(key)) { saved++; continue; }
          const res = await fetch(url.href, { cache: 'no-cache' });
          if (res.ok) { await cache.put(key, res); saved++; } else failed++;
        } else if (CDN_HOSTS.includes(url.hostname)) {
          await cacheCdnUrl(cdn, url.href);
        } else if (url.protocol === 'https:' && d.images && d.images.includes(u)) {
          // Photo from another site: kept in the kit's own cache (deleted with the kit).
          if (await cache.match(url.href)) { saved++; continue; }
          const res = await fetch(url.href, { mode: 'no-cors', credentials: 'omit' });
          await cache.put(url.href, res); saved++;
        }
      } catch (err) { failed++; }
    }
  }
  await Promise.all([worker(), worker(), worker(), worker()]);
  if (client) client.postMessage({ type: 'ho-kit-cached', kit, saved, failed });
}
