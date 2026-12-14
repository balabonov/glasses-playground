// Cloudflare Worker: tiny read-only relay for the Flint 911 glasses page.
//
// Why it exists: flintpoliceops.com/911-log is server-rendered HTML with no
// CORS header, so a page on github.io can't read it directly. This Worker
// fetches the page, pulls out the incident list, and returns compact JSON
// with a CORS header for the glasses page only.
//
// Politeness: responses are cached at the edge for CACHE_SECONDS, so the
// source site sees at most about one request per minute no matter how many
// times the glasses refresh. It never touches /api/ (disallowed in robots.txt).
//
// Deploy: Cloudflare dashboard > Workers & Pages > Create > "Hello World"
// Worker > Edit code > paste this file > Deploy. Then open
// https://balabonov.github.io/glasses-playground/flint911/#relay=https://<your-worker>.workers.dev

const SOURCE = 'https://www.flintpoliceops.com/911-log';
const ALLOWED_ORIGINS = ['https://balabonov.github.io'];
const CACHE_SECONDS = 60;

export default {
  async fetch(request, env, ctx) {
    const origin = request.headers.get('Origin') || '';
    const cors = {
      'Access-Control-Allow-Origin': ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0],
      'Access-Control-Allow-Methods': 'GET, OPTIONS',
      'Vary': 'Origin',
    };
    if (request.method === 'OPTIONS') return new Response(null, { headers: cors });
    if (request.method !== 'GET') return new Response('GET only', { status: 405, headers: cors });

    const cache = caches.default;
    const key = new Request('https://flint911-relay.cache/v1');
    let cached = await cache.match(key);
    if (cached) return withHeaders(cached, cors);

    let body, status = 200;
    try {
      const res = await fetch(SOURCE, {
        headers: { 'User-Agent': 'personal-glasses-911-viewer/1.0 (cached 60s)' },
      });
      if (!res.ok) throw new Error(`source HTTP ${res.status}`);
      const items = parse911(await res.text());
      if (!items.length) throw new Error('no incidents parsed (page layout may have changed)');
      body = JSON.stringify({ fetched: new Date().toISOString(), source: SOURCE, items });
    } catch (e) {
      status = 502;
      body = JSON.stringify({ error: String(e.message || e) });
    }
    const out = new Response(body, {
      status,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': `public, max-age=${status === 200 ? CACHE_SECONDS : 15}`,
      },
    });
    ctx.waitUntil(cache.put(key, out.clone()));
    return withHeaders(out, cors);
  },
};

function withHeaders(res, extra) {
  const r = new Response(res.body, res);
  for (const [k, v] of Object.entries(extra)) r.headers.set(k, v);
  return r;
}

const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
function decode(s) {
  return s.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (m, e) =>
    e[0] === '#' ? String.fromCodePoint(e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : +e.slice(1))
                 : (ENT[e.toLowerCase()] ?? m));
}
const text = (html) => decode(html.replace(/<!--.*?-->/g, '').replace(/<br\s*\/?>/g, ' ').replace(/<[^>]+>/g, ''))
  .replace(/\s+/g, ' ').trim();

// Turns the 911-log HTML into [{day, time, type, color, addr, note, id, active, cleared, dur}].
export function parse911(html) {
  const items = [];
  for (const sec of html.split(/<section\b[^>]*>/).slice(1)) {
    const h2 = sec.match(/<h2\b[^>]*>([\s\S]*?)<\/h2>/);
    if (!h2) continue;
    const day = text(h2[1].replace(/<span[\s\S]*?<\/span>/, ''));
    const body = sec.split('</section>')[0];
    for (const li of body.split(/<li\b[^>]*>/).slice(1)) {
      if (/<a\b/.test(li.slice(0, 40))) continue; // "Earlier" day links, not incidents
      const time = li.match(/tabular-nums[^>]*>([^<]+)</);
      const type = li.match(/<span[^>]*background-color:\s*(#[0-9a-f]{3,8})[^>]*>([\s\S]*?)<\/span>/i);
      const addr = li.match(/font-semibold text-gray-900[^>]*>([\s\S]*?)<\/span>/);
      if (!time || !type || !addr) continue;
      const p = li.match(/<p\b[^>]*>([\s\S]*?)<\/p>/);
      const ptext = p ? text(p[1]) : '';
      const id = (ptext.match(/Board ID\s+(\w+)/) || [])[1] || '';
      const note = ptext.split(/\s*·?\s*Source:/)[0].trim();
      const tail = text(li.slice(li.lastIndexOf('</p>') + 4));
      const active = /^Active\b/.test(tail) || /\bActive$/.test(tail);
      const cl = tail.match(/Cleared\s+(\d{1,2}:\d{2}\s*[AP]M)\s*(.*)$/i);
      items.push({
        day, time: text(time[1]), type: text(type[2]), color: type[1],
        addr: text(addr[1]), note, id, active,
        cleared: cl ? cl[1] : '', dur: cl ? cl[2].trim() : '',
      });
    }
  }
  return items;
}
