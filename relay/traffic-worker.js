// Cloudflare Worker: key-holding, caching relay for the traffic glasses page.
//
// Why it exists: TomTom's Traffic API needs an API key. Putting the key in this public
// repo would expose it, so the Worker keeps it as a secret and the page only ever
// talks to the Worker. It also caches, so the free tier's 2,500 incident calls a month
// go further: nearby requests within CACHE_SECONDS share one upstream call.
//
// Routes:
//   GET /incidents?lat=..&lon=..   incidents in a ~54 mi box around the point (TomTom JSON)
//   GET /flow/{z}/{x}/{y}.png      TomTom raster traffic-flow tile (transparent PNG)
//
// Deploy: Cloudflare dashboard > Workers & Pages > Create > "Hello World" Worker >
// Edit code > paste this file > Deploy. Then Settings > Variables and Secrets > Add >
// type Secret, name TOMTOM_KEY, value = your TomTom key > Deploy. Then open
// https://balabonov.github.io/glasses-playground/traffic/#relay=https://<your-worker>.workers.dev

const TT = 'https://api.tomtom.com/maps/orbis/traffic';
const ALLOWED_ORIGINS = ['https://balabonov.github.io'];
const CACHE_SECONDS = 120;
const GRID = 0.05;          // round the center to ~3.5 mi cells so nearby requests share a cache entry
const HALF_MI = 27;         // box half-width; TomTom caps the box at 10,000 km² (this is ~7,500)
const FIELDS = '{incidents{type,geometry{type,coordinates},properties{id,iconCategory,magnitudeOfDelay,'
  + 'events{description},startTime,endTime,from,to,length,delay,roadNumbers}}}';

export default {
  async fetch(request, env, ctx) {
    const origin = request.headers.get('Origin') || '';
    const referer = request.headers.get('Referer') || '';
    const cors = {
      'Access-Control-Allow-Origin': ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0],
      'Access-Control-Allow-Methods': 'GET, OPTIONS',
      'Vary': 'Origin',
    };
    if (request.method === 'OPTIONS') return new Response(null, { headers: cors });
    if (request.method !== 'GET') return new Response('GET only', { status: 405, headers: cors });
    // Light guard against other sites spending the quota. Browsers send Origin on fetch()
    // and usually a Referer on <img>; allow requests that send neither (some webviews strip them).
    const from = origin || (referer && new URL(referer).origin);
    if (from && !ALLOWED_ORIGINS.includes(from)) return new Response('forbidden', { status: 403, headers: cors });
    if (!env.TOMTOM_KEY) return json({ error: 'TOMTOM_KEY secret is not set on the Worker' }, 500, cors);

    const url = new URL(request.url);
    let upstream, cacheKey, type;
    if (url.pathname === '/incidents') {
      const lat = snap(parseFloat(url.searchParams.get('lat'))), lon = snap(parseFloat(url.searchParams.get('lon')));
      if (!isFinite(lat) || !isFinite(lon) || Math.abs(lat) > 85 || Math.abs(lon) > 180)
        return json({ error: 'need lat and lon' }, 400, cors);
      const dLat = HALF_MI / 69.0, dLon = HALF_MI / (69.17 * Math.cos(lat * Math.PI / 180));
      const bbox = [lon - dLon, lat - dLat, lon + dLon, lat + dLat].map(v => v.toFixed(4)).join(',');
      cacheKey = `https://traffic-relay.cache/incidents/${lat.toFixed(2)}/${lon.toFixed(2)}`;
      upstream = `${TT}/incidentDetails?apiVersion=1&bbox=${bbox}&fields=${encodeURIComponent(FIELDS)}`
        + `&timeValidityFilter=present&key=${encodeURIComponent(env.TOMTOM_KEY)}`;
      type = 'application/json';
    } else {
      const m = url.pathname.match(/^\/flow\/(\d{1,2})\/(\d+)\/(\d+)\.png$/);
      if (!m) return new Response('routes: /incidents?lat=&lon=  /flow/{z}/{x}/{y}.png', { status: 404, headers: cors });
      const [z, x, y] = m.slice(1).map(Number), n = 2 ** z;
      if (z > 22 || x >= n || y >= n) return new Response('bad tile', { status: 400, headers: cors });
      const style = url.searchParams.get('style') === 'light' ? 'light' : 'dark';
      cacheKey = `https://traffic-relay.cache/flow/${style}/${z}/${x}/${y}`;
      upstream = `${TT}/tile/flow/${z}/${x}/${y}.png?apiVersion=1&style=${style}&key=${encodeURIComponent(env.TOMTOM_KEY)}`;
      type = 'image/png';
    }

    const cache = caches.default, key = new Request(cacheKey);
    const cached = await cache.match(key);
    if (cached) return withHeaders(cached, cors);

    const res = await fetch(upstream, { headers: { 'Accept-Encoding': 'gzip' } });
    if (!res.ok) {
      // Pass the status through (403 bad key, 429 quota) but never echo the upstream URL.
      const text = (await res.text()).slice(0, 300).replaceAll(env.TOMTOM_KEY, '***');
      return json({ error: `TomTom ${res.status}`, detail: text }, res.status, cors);
    }
    const out = new Response(res.body, {
      headers: { 'Content-Type': type, 'Cache-Control': `public, max-age=${CACHE_SECONDS}` },
    });
    ctx.waitUntil(cache.put(key, out.clone()));
    return withHeaders(out, cors);
  },
};

function snap(v) { return Math.round(v / GRID) * GRID; }
function json(obj, status, cors) {
  return new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json', ...cors } });
}
function withHeaders(res, extra) {
  const r = new Response(res.body, res);
  for (const [k, v] of Object.entries(extra)) r.headers.set(k, v);
  return r;
}
