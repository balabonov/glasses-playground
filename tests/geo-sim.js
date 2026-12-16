// Simulated-GPS checks for lib/geo.js on the radar, traffic, cams and gpstest pages.
// Run: python3 -m http.server 8765 (repo root), then: node tests/geo-sim.js  (needs Playwright)
const { chromium } = require('playwright');
const BASE = process.env.BASE || 'http://localhost:8765';
const FAKE = `(() => {
  const ls = k => localStorage.getItem(k);
  const S = window.__geo = { watches: new Map(), nextId: 1, cleared: 0, watchesMade: 0, shotsMade: 0, shotPending: 0,
    shotMode: ls('test.shot') || 'hang', perm: ls('test.perm') || 'granted', denyWatches: +(ls('test.denyWatches') || 0),
    clash: ls('test.clash') === '1', autoPos: null, permSt: null };
  const pos = (lat, lon, acc) => ({ coords: { latitude: lat, longitude: lon, accuracy: acc }, timestamp: Date.now() });
  S.emit = (lat, lon, acc) => { for (const w of S.watches.values()) w.ok(pos(lat, lon, acc)); };
  S.watchErr = code => { for (const w of S.watches.values()) w.err({ code }); };
  const geo = {
    getCurrentPosition(ok, err, o) { S.shotsMade++;
      if (S.perm === 'denied') return setTimeout(() => err({ code: 1 }), 50);
      if (S.autoPos) { const p = S.autoPos; return setTimeout(() => ok(pos(...p)), 300); }
      if (S.shotMode === 'timeout') { S.shotPending++; setTimeout(() => { S.shotPending--; err({ code: 3 }); }, o.timeout); }
      if (S.shotMode === 'hang') S.shotPending++;
    },
    watchPosition(ok, err) { S.watchesMade++; const id = S.nextId++; S.watches.set(id, { ok, err });
      if (S.perm === 'denied' || S.denyWatches > 0 || (S.clash && S.shotPending > 0)) {
        if (S.denyWatches > 0) S.denyWatches--;
        setTimeout(() => S.watches.has(id) && err({ code: 1 }), 50);
      } else if (S.autoPos) { const p = S.autoPos; setTimeout(() => S.watches.has(id) && ok(pos(...p)), 200); }
      return id; },
    clearWatch(id) { S.cleared++; S.watches.delete(id); },
  };
  Object.defineProperty(navigator, 'geolocation', { get: () => geo });
  const st = { get state() { return S.perm; }, onchange: null };
  S.permSt = st;
  Object.defineProperty(navigator, 'permissions', { get: () => ({ query: async () => st }) });
  if (ls('test.hidden') === '1') {
    S.hidden = true;
    Object.defineProperty(document, 'visibilityState', { get: () => S.hidden ? 'hidden' : 'visible' });
    Object.defineProperty(document, 'hidden', { get: () => S.hidden });
  }
})();`;

let failed = 0;
const check = (name, cond, extra = '') => { console.log((cond ? 'PASS ' : 'FAIL ') + name + (cond ? '' : '  ' + extra)); if (!cond) failed++; };

async function open(browser, path, pre = {}) {
  const ctx = await browser.newContext({ viewport: { width: 600, height: 600 } });
  await ctx.route(/^(?!http:\/\/localhost)/, r => r.abort());
  const page = await ctx.newPage();
  await page.clock.install({ time: new Date('2026-12-16T12:00:00') });
  await page.addInitScript(pre => { for (const [k, v] of Object.entries(pre)) localStorage.setItem(k, v); }, pre);
  await page.addInitScript(FAKE);
  page.on('pageerror', e => { console.log('PAGEERROR', e.message); failed++; });
  await page.goto(BASE + path);
  await page.clock.runFor(500);
  return { ctx, page };
}
const where = p => p.$eval('#where', e => e.textContent);
const S = (p, f, a) => p.evaluate(f, a);
const run = (p, ms) => p.clock.runFor(ms);

(async () => {
  const browser = await chromium.launch();
  const lastFix = JSON.stringify({ lat: 43.1, lon: -83.7, acc: 30, t: Date.parse('2026-12-16T11:48:00') });

  // 1. Cold phone GPS: one-shots time out, watches silent for 40 s, then a position arrives.
  { const { ctx, page } = await open(browser, '/radar/', { 'geo.last': lastFix, 'test.shot': 'timeout' });
    check('1 last fix age + locating at load', /Last fix 12 min ago · locating/.test(await where(page)), await where(page));
    await run(page, 16_000);
    check('1 timeout reason shown', /slow to answer/.test(await where(page)), await where(page));
    await run(page, 24_000);
    const st = await S(page, () => ({ w: __geo.watchesMade, s: __geo.shotsMade }));
    check('1 watch restarted and one-shot re-asked while waiting', st.w >= 3 && st.s >= 2, JSON.stringify(st));
    await S(page, () => __geo.emit(43.0, -83.69, 20)); await run(page, 200);
    check('1 live fix shown', /GPS ±66 ft$/.test(await where(page)), await where(page));
    await ctx.close(); }

  // 2. Hidden at load still starts
  { const { ctx, page } = await open(browser, '/radar/', { 'test.hidden': '1' });
    await run(page, 4_500);
    check('2 started even though page reports hidden', await S(page, () => __geo.watches.size === 1 && __geo.shotsMade >= 1));
    await ctx.close(); }

  // 3. A transient refusal (first two watches refused) recovers in seconds and never says "blocked"
  { const { ctx, page } = await open(browser, '/radar/', { 'test.denyWatches': '2' });
    await S(page, () => { __geo.autoPos = [43.0, -83.69, 20]; });
    let sawBlocked = false;
    for (let i = 0; i < 16; i++) { await run(page, 500); if (/blocked/.test(await where(page))) sawBlocked = true; }
    check('3 transient refusal not shown as blocked', !sawBlocked);
    check('3 fix within ~4 s of the watch starting', /GPS ±66 ft$/.test(await where(page)), await where(page));
    await ctx.close(); }

  // 4. Persistent refusal says blocked after ~20 s; allowing it in Permissions retries at once
  { const { ctx, page } = await open(browser, '/radar/', { 'test.perm': 'denied' });
    await run(page, 10_000);
    check('4 not "blocked" before 20 s', !/blocked/.test(await where(page)), await where(page));
    await run(page, 15_000);
    check('4 blocked + how-to after 20 s', /Flint \(default\) · blocked, allow in app menu > Permissions/.test(await where(page)), await where(page));
    const before = await S(page, () => __geo.watchesMade);
    await S(page, () => { __geo.perm = 'granted'; __geo.autoPos = [43.0, -83.69, 20]; __geo.permSt.onchange && __geo.permSt.onchange(); });
    await run(page, 600);
    check('4 retried at once on permission change', (await S(page, () => __geo.watchesMade)) > before);
    check('4 fix after allow', /GPS ±66 ft$/.test(await where(page)), await where(page));
    await ctx.close(); }

  // 5. Coarse fixes: nearby ignored, far accepted
  { const { ctx, page } = await open(browser, '/radar/', {});
    await run(page, 4_000);
    await S(page, () => __geo.emit(43.0, -83.69, 15)); await run(page, 1000);
    await S(page, () => __geo.emit(43.005, -83.69, 1500)); await run(page, 100);
    check('5 nearby coarse ignored', /±49 ft$/.test(await where(page)), await where(page));
    await S(page, () => __geo.emit(43.3, -83.69, 1500)); await run(page, 100);
    check('5 far coarse accepted', /±0\.9 mi$/.test(await where(page)), await where(page));
    await ctx.close(); }

  // 6. Watch goes silent after a fix: restarted within ~30 s; label goes stale after 2 min
  { const { ctx, page } = await open(browser, '/radar/', {});
    await run(page, 4_000);
    await S(page, () => __geo.emit(43.0, -83.69, 15)); await run(page, 100);
    const w0 = await S(page, () => __geo.watchesMade);
    await run(page, 31_000);
    check('6 silent watch restarted', (await S(page, () => __geo.watchesMade)) > w0);
    await run(page, 110_000);
    check('6 stale label with age', /Last fix 2 min ago · no GPS update, retrying/.test(await where(page)), await where(page));
    await S(page, () => __geo.emit(43.0, -83.69, 15)); await run(page, 100);
    check('6 recovers', /GPS ±49 ft$/.test(await where(page)), await where(page));
    await ctx.close(); }

  // 7. Hide pauses, show restarts
  { const { ctx, page } = await open(browser, '/radar/', { 'test.hidden': '1' });
    await run(page, 4_500);
    await S(page, () => { __geo.hidden = true; document.dispatchEvent(new Event('visibilitychange')); });
    check('7 paused on hide', await S(page, () => __geo.watches.size === 0));
    await run(page, 60_000);
    check('7 stays paused while hidden', await S(page, () => __geo.watches.size === 0));
    await S(page, () => { __geo.hidden = false; document.dispatchEvent(new Event('visibilitychange')); });
    check('7 restarted on show', await S(page, () => __geo.watches.size === 1));
    await ctx.close(); }

  // 8. Host refuses a watch made while a one-shot is pending: v3 waits for the one-shot first
  { const { ctx, page } = await open(browser, '/radar/', { 'test.clash': '1', 'test.shot': 'timeout' });
    await S(page, () => { __geo.autoPos = [43.0, -83.69, 20]; });
    // The first one-shot was sent before autoPos was set and times out at 15 s; watches made
    // while it's pending are refused. Once it ends, the next watch works.
    await run(page, 19_000);
    const w = await where(page);
    check('8 recovers from start-up clash without "blocked"', /GPS ±66 ft$/.test(w), w);
    await ctx.close(); }

  // 9. Traffic, cams and the GPS test page
  { const { ctx, page } = await open(browser, '/traffic/', { 'geo.last': lastFix, 'traffic.helped2': '1' });
    await run(page, 1000);
    check('9 traffic shows last fix + locating', /Last fix 12 min ago · locating/.test(await where(page)), await where(page));
    await run(page, 4_000);
    await S(page, () => __geo.emit(43.0, -83.69, 20)); await run(page, 500);
    check('9 traffic live', /GPS ±66 ft/.test(await where(page)), await where(page));
    await ctx.close(); }
  { const { ctx, page } = await open(browser, '/cams/', { 'geo.last': lastFix });
    await run(page, 1000);
    const p = await page.$eval('#pos', e => e.textContent);
    check('9 cams shows fix age + locating', /fix 12 min ago · locating/.test(p), p);
    await run(page, 4_000);
    await S(page, () => __geo.emit(43.0, -83.69, 20)); await run(page, 500);
    const p2 = await page.$eval('#pos', e => e.textContent);
    check('9 cams note cleared on fix', !/locating/.test(p2), p2);
    await ctx.close(); }
  { const { ctx, page } = await open(browser, '/gpstest/', { 'test.shot': 'timeout', 'test.denyWatches': '1' });
    await run(page, 20_000);
    await S(page, () => __geo.emit(43.0, -83.69, 20)); await run(page, 1500);
    const big = await page.$eval('#big', e => e.textContent);
    check('9 gpstest shows GPS OK + log', /GPS OK/.test(big) && (await page.$$('#log div')).length > 3, big);
    if (process.env.SHOT) await page.screenshot({ path: process.env.SHOT });
    await ctx.close(); }

  await browser.close();
  console.log(failed ? `${failed} FAILED` : 'ALL PASS');
  process.exit(failed ? 1 : 0);
})();
