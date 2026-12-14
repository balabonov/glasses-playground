#!/usr/bin/env node
// Building Live relay: reads a short list of Niagara points over oBIX and serves them
// as JSON to the glasses app. Runs on your own machine; credentials never leave it.
//
//   node --env-file=.env relay.mjs
//
// Zero dependencies (Node 20+). See README.md in this folder.

import http from 'node:http';
import https from 'node:https';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
const env = process.env;

const NIAGARA_URL = (env.NIAGARA_URL || 'mock').replace(/\/+$/, '');   // e.g. https://10.0.0.5  or  mock
const NIAGARA_USER = env.NIAGARA_USER || '';
const NIAGARA_PASS = env.NIAGARA_PASS || '';
const INSECURE_TLS = env.NIAGARA_INSECURE === '1';                    // self-signed station certs
const PORT = +(env.PORT || 8787);
const POLL_MS = +(env.POLL_MS || 5000);
const HIST = 90;
const ALLOW_ORIGINS = (env.ALLOW_ORIGINS || 'https://balabonov.github.io').split(',').map(s => s.trim());
const POINTS_FILE = path.resolve(here, env.POINTS_FILE || 'points.json');

// Access token: from env, or generated once and kept in .token (git-ignored).
const tokenFile = path.join(here, '.token');
let TOKEN = env.RELAY_TOKEN;
if (!TOKEN) {
  if (existsSync(tokenFile)) TOKEN = readFileSync(tokenFile, 'utf8').trim();
  else { TOKEN = randomBytes(18).toString('base64url'); writeFileSync(tokenFile, TOKEN + '\n', { mode: 0o600 }); }
}

const config = JSON.parse(readFileSync(existsSync(POINTS_FILE) ? POINTS_FILE : path.join(here, 'points.example.json'), 'utf8'));
const SITE = config.site || 'Building';
const POINTS = config.points;                 // [{id, name, ord, unit, lo, hi}]

// ---------- oBIX ----------
const agent = new https.Agent({ rejectUnauthorized: !INSECURE_TLS, keepAlive: true });
const authHeader = 'Basic ' + Buffer.from(`${NIAGARA_USER}:${NIAGARA_PASS}`).toString('base64');

function get(url) {
  return new Promise((resolve, reject) => {
    const mod = url.startsWith('https:') ? https : http;
    const req = mod.get(url, { agent: url.startsWith('https:') ? agent : undefined,
      headers: { Authorization: authHeader, Accept: 'text/xml' }, timeout: 8000 }, res => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', c => body += c);
      res.on('end', () => res.statusCode === 200 ? resolve(body)
        : reject(new Error(`HTTP ${res.statusCode}${res.statusCode === 401 ? ' (check user, password, and that the user uses HTTP Basic auth)' : ''}`)));
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
  });
}

// "ord" in points.json is the station slot path, e.g. "Drivers/BacnetNetwork/AHU1/points/SAT".
// We read its "out" slot: /obix/config/<path>/out/
function pointUrl(ord) {
  const clean = ord.replace(/^station:\|/, '').replace(/^slot:\/?/, '').replace(/^\/+|\/+$/g, '');
  const enc = clean.split('/').map(encodeURIComponent).join('/');
  return `${NIAGARA_URL}/obix/config/${enc}/out/`;
}

const attr = (tag, name) => (tag.match(new RegExp(`\\b${name}="([^"]*)"`)) || [])[1];
const unxml = s => s?.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');

function parseObix(xml) {
  // The out slot is a single element, e.g. <real val="55.2" display="55.2 °F {ok}" status="alarm" .../>
  // Some stations wrap it in <obj> with a child named "value"; take the first element carrying val=.
  const tag = (xml.match(/<(real|int|bool|enum|str|abstime|reltime)\b[^>]*\bval="[^"]*"[^>]*>/) || [])[0];
  if (!tag) throw new Error('no value in oBIX response');
  const kind = tag.match(/^<(\w+)/)[1];
  const raw = unxml(attr(tag, 'val'));
  let value = raw;
  if (kind === 'real' || kind === 'int') value = Number(raw);
  else if (kind === 'bool') value = raw === 'true';
  const status = attr(tag, 'status') || 'ok';    // oBIX: ok|alarm|unackedAlarm|fault|down|disabled|overridden|stale
  return { value, display: unxml(attr(tag, 'display')), status: status === 'unackedAlarm' ? 'alarm' : status };
}

// ---------- Mock station (NIAGARA_URL=mock) for testing without a building ----------
const t0 = Date.now();
function mockRead(p, i) {
  const base = p.mock ?? ((p.lo ?? 0) + (p.hi ?? 100)) / 2;
  const v = base + Math.sin((Date.now() - t0) / 60000 + i) * ((p.hi ?? 100) - (p.lo ?? 0)) * .15 + (Math.random() - .5);
  return { value: +v.toFixed(1), status: 'ok' };
}

// ---------- Poll loop with cache ----------
const state = Object.fromEntries(POINTS.map(p => [p.id, { hist: [], value: null, status: 'down', error: null }]));
let lastPoll = 0;

async function pollOnce() {
  await Promise.all(POINTS.map(async (p, i) => {
    const s = state[p.id];
    try {
      const r = NIAGARA_URL === 'mock' ? mockRead(p, i) : parseObix(await get(pointUrl(p.ord)));
      Object.assign(s, r, { error: null });
      if (typeof r.value === 'number' && Number.isFinite(r.value)) {
        s.hist.push(+r.value.toFixed(2)); if (s.hist.length > HIST) s.hist.shift();
      }
    } catch (e) {
      if (s.error !== e.message) console.warn(`[${p.id}] ${e.message}`);
      Object.assign(s, { status: 'down', error: e.message });
    }
  }));
  lastPoll = Date.now();
}

function snapshot() {
  return {
    site: SITE, ts: lastPoll, pollMs: POLL_MS,
    points: POINTS.map(p => {
      const s = state[p.id];
      return { id: p.id, name: p.name, unit: p.unit || '', lo: p.lo ?? null, hi: p.hi ?? null,
               value: s.value, display: s.display, status: s.status, hist: s.hist };
    }),
  };
}

// ---------- HTTP server ----------
function tokenOk(req) {
  const h = req.headers.authorization || '';
  const got = Buffer.from(h.startsWith('Bearer ') ? h.slice(7) : '');
  const want = Buffer.from(TOKEN);
  return got.length === want.length && timingSafeEqual(got, want);
}

const server = http.createServer((req, res) => {
  const origin = req.headers.origin;
  if (origin && (ALLOW_ORIGINS.includes(origin) || ALLOW_ORIGINS.includes('*'))) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Headers', 'Authorization');
    res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
    res.setHeader('Access-Control-Max-Age', '600');
  }
  if (req.method === 'OPTIONS') { res.writeHead(204).end(); return; }
  const url = new URL(req.url, 'http://x');
  if (req.method === 'GET' && url.pathname === '/health') { res.writeHead(200).end('ok'); return; }
  if (req.method !== 'GET' || url.pathname !== '/points') { res.writeHead(404).end(); return; }
  if (!tokenOk(req)) { res.writeHead(401).end('bad token'); return; }
  res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(snapshot()));
});

await pollOnce();
setInterval(pollOnce, POLL_MS);
// Listen on localhost only: the tunnel connects locally, nothing else on your network can reach it.
server.listen(PORT, '127.0.0.1', () => {
  const ok = POINTS.filter(p => !state[p.id].error).length;
  console.log(`\nBuilding Live relay on http://127.0.0.1:${PORT}  (${NIAGARA_URL === 'mock' ? 'MOCK data' : NIAGARA_URL})`);
  console.log(`Points readable: ${ok}/${POINTS.length}${ok < POINTS.length ? '  (see warnings above)' : ''}`);
  console.log(`Token: ${TOKEN}`);
  console.log(`\nNext: in another terminal run   cloudflared tunnel --url http://localhost:${PORT}`);
  console.log(`then open on the glasses (or register in the Meta AI app):`);
  console.log(`  https://balabonov.github.io/glasses-playground/bms/#relay=<TUNNEL_URL>&token=${TOKEN}\n`);
});
