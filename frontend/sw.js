// Keeps the heavy downloads (tracking models, MediaPipe engine, three.js, 3D heroes, backgrounds) on the
// device after the first visit. Google serves the tracking models with a 1-hour cache, so without this a
// returning visitor downloads ~20 MB again. App code (html/js/css) is NOT cached here, so a deploy is
// picked up on the next load as usual.
//
// Bump VERSION to force every visitor to re-download everything (e.g. after swapping a model file
// under the same URL).
const VERSION = "v1";
const CACHE = `suitup-${VERSION}`;

// versioned / never-changing URLs: serve from cache, download only once
const IMMUTABLE = [
  /^https:\/\/storage\.googleapis\.com\/mediapipe-models\//,
  /^https:\/\/cdn\.jsdelivr\.net\/npm\/(@mediapipe\/tasks-vision|three)@[\d.]+\//,
];
// our own assets: serve from cache instantly, refresh the copy in the background
const LOCAL_ASSETS = /\/assets\//;

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", e => e.waitUntil((async () => {
  for (const k of await caches.keys()) if (k.startsWith("suitup-") && k !== CACHE) await caches.delete(k);
  await self.clients.claim();
})()));

async function save(req, res) {
  // only full, readable responses (no opaque, partial or error responses)
  if (res.ok && res.status === 200 && res.type !== "opaque") (await caches.open(CACHE)).put(req, res.clone());
  return res;
}

async function cacheFirst(req) {
  return (await caches.match(req)) || save(req, await fetch(req));
}

async function staleWhileRevalidate(req, event) {
  const hit = await caches.match(req);
  const fresh = fetch(req).then(res => save(req, res));
  if (hit) { event.waitUntil(fresh.catch(() => {})); return hit; }
  return fresh;
}

self.addEventListener("fetch", event => {
  const req = event.request;
  if (req.method !== "GET" || req.headers.has("range")) return;
  const url = req.url;
  if (IMMUTABLE.some(re => re.test(url))) event.respondWith(cacheFirst(req));
  // heroes.json is the hero list: always from the network so a newly added hero shows up straight away
  else if (new URL(url).origin === location.origin && LOCAL_ASSETS.test(url) && !url.includes("/heroes.json")) event.respondWith(staleWhileRevalidate(req, event));
});
