// Keeps the phone app available offline. All files of one version are stored together and a new
// version is only used once every file has arrived and was checked against the version's list, so
// old and new files never mix.
//
// Why the checks: right after a new version is published, GitHub's servers can still hand out some
// old files for a few minutes. Every file is therefore requested with the version in the address
// (which skips those server caches) and compared with its checksum; a version that did not arrive
// completely is thrown away and downloaded again later, never used.
const PREFIX = 'opening-trainer-';
const DONE = '__complete__';
const scoped = path => new URL(path, self.registration.scope).href;

async function fetchManifest() {
  const res = await fetch(scoped(`precache.json?t=${Date.now()}`), { cache: 'no-store' });
  if (!res.ok) throw new Error('no manifest');
  return res.json();
}

async function sha256(buf) {
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', buf));
  return Array.from(d, b => b.toString(16).padStart(2, '0')).join('');
}

async function fetchChecked(file, manifest) {
  const want = manifest.hashes?.[file];
  for (let attempt = 0; attempt < 3; attempt++) {
    const url = scoped(file) + `?v=${manifest.version}` + (attempt ? `&r=${Date.now()}` : '');
    const res = await fetch(url, { cache: 'no-store' });
    if (!res.ok) continue;
    const buf = await res.arrayBuffer();
    if (want && (await sha256(buf)) !== want) continue; // an old copy: ask again
    const headers = new Headers();
    const type = res.headers.get('content-type');
    if (type) headers.set('content-type', type);
    return new Response(buf, { status: 200, headers });
  }
  throw new Error(`Could not fetch ${file}`);
}

const isComplete = async name => !!(await (await caches.open(name)).match(scoped(DONE)));

async function install(manifest) {
  const name = PREFIX + manifest.version;
  if ((await caches.has(name)) && (await isComplete(name))) return name;
  await caches.delete(name); // a half-finished earlier attempt
  try {
    const cache = await caches.open(name);
    // a few at a time: gentler on a phone connection than 50 requests at once
    const files = [...manifest.files];
    const worker = async () => {
      while (files.length) {
        const file = files.shift();
        await cache.put(scoped(file), await fetchChecked(file, manifest));
      }
    };
    await Promise.all([worker(), worker(), worker(), worker()]);
    await cache.put(scoped(DONE), new Response(manifest.version));
    return name;
  } catch (e) {
    await caches.delete(name);
    throw e;
  }
}

/** Complete versions, newest first. */
async function completeCaches() {
  const keys = (await caches.keys()).filter(k => k.startsWith(PREFIX)).reverse();
  const out = [];
  for (const k of keys) if (await isComplete(k)) out.push(k);
  return out;
}

// Each open page keeps using the version it was started with, even if a newer one arrives meanwhile.
const pinned = new Map(); // client id -> cache name

/** Throw away every version that is neither the newest complete one nor in use by an open page. */
async function cleanUp() {
  const [newest] = await completeCaches();
  const open = new Set((await self.clients.matchAll({ includeUncontrolled: true })).map(c => c.id));
  const keep = new Set([newest]);
  for (const [id, name] of pinned) {
    if (open.has(id)) keep.add(name);
    else pinned.delete(id);
  }
  for (const key of await caches.keys()) {
    if (key.startsWith(PREFIX) && !keep.has(key)) await caches.delete(key);
  }
}

self.addEventListener('install', event => {
  event.waitUntil(fetchManifest().then(install).then(() => self.skipWaiting()));
});

self.addEventListener('activate', event => {
  event.waitUntil(cleanUp().catch(() => {}).then(() => self.clients.claim()));
});

/** Look for a newer version in the background; it is used from the next start on. */
let checking = null;
function checkForUpdate() {
  if (checking) return checking;
  checking = fetchManifest().then(install).then(cleanUp).catch(() => {}).finally(() => { checking = null; });
  return checking;
}

self.addEventListener('fetch', event => {
  const { request } = event;
  if (request.method !== 'GET' || !request.url.startsWith(self.registration.scope)) return;
  const isPage = request.mode === 'navigate';
  event.respondWith((async () => {
    let name = !isPage && pinned.get(event.clientId);
    if (!name || !(await caches.has(name))) {
      [name] = await completeCaches();
      const id = isPage ? event.resultingClientId : event.clientId;
      if (name && id) pinned.set(id, name);
    }
    const url = new URL(request.url);
    url.hash = '';
    url.search = '';
    const cache = name && await caches.open(name);
    const hit = cache && await cache.match(isPage ? scoped('index.html') : url.href);
    if (isPage) event.waitUntil(checkForUpdate());
    return hit || fetch(request);
  })());
});
