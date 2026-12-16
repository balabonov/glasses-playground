// Simulated-GPS checks for lib/geo.js on the radar, traffic and cams pages.
// Run: python3 -m http.server 8765 (repo root), then: node tests/geo-sim.js  (needs Playwright)

const { chromium } = require('playwright');
const BASE = 'http://localhost:8765';
const FAKE = `(() => {
  const S = window.__geo = { watches: new Map(), shots: [], nextId: 1, cleared: 0, watchesMade: 0, shotsMade: 0,
    shotMode: localStorage.getItem('test.shot') || 'hang', perm: 'granted', permSt: null };
  const pos = (lat, lon, acc, age=0) => ({ coords: { latitude: lat, longitude: lon, accuracy: acc }, timestamp: Date.now() - age });
  S.emit = (lat, lon, acc, age) => { for (const w of S.watches.values()) w.ok(pos(lat, lon, acc, age)); };
  S.watchErr = code => { for (const w of S.watches.values()) w.err({ code }); };
  S.shotPos = null;
  const geo = {
    getCurrentPosition(ok, err, o) { S.shotsMade++;
      if (S.perm === 'denied') return setTimeout(() => err({ code: 1 }), 50);
      if (S.shotPos) { const p = S.shotPos; return setTimeout(() => ok(pos(...p)), 100); }
      if (S.shotMode === 'timeout') setTimeout(() => err({ code: 3 }), o.timeout);
    },
    watchPosition(ok, err) { S.watchesMade++; const id = S.nextId++; S.watches.set(id, { ok, err });
      if (S.perm === 'denied') setTimeout(() => err({ code: 1 }), 50); return id; },
    clearWatch(id) { S.cleared++; S.watches.delete(id); },
  };
  Object.defineProperty(navigator, 'geolocation', { get: () => geo });
  const st = { get state() { return S.perm; }, onchange: null };
  S.permSt = st;
  Object.defineProperty(navigator, 'permissions', { get: () => ({ query: async () => st }) });
  if (localStorage.getItem('test.hidden') === '1') {
    S.hidden = true;
    Object.defineProperty(document, 'visibilityState', { get: () => S.hidden ? 'hidden' : 'visible' });
    Object.defineProperty(document, 'hidden', { get: () => S.hidden });
  }
})();`;

let failed = 0;
const check = (name, cond, extra='') => { console.log((cond ? 'PASS ' : 'FAIL ') + name + (cond ? '' : '  ' + extra)); if (!cond) failed++; };

async function fresh(browser, path, pre = {}) {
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
const S = (p, f) => p.evaluate(f);

(async () => {
  const browser = await chromium.launch();
  const lastFix = JSON.stringify({ lat: 43.1, lon: -83.7, acc: 30, t: Date.parse('2026-12-16T11:48:00') });

  // 1. Cold start: one-shot times out at 30 s, watch answers at 45 s. Watch must survive.
  { const { ctx, page } = await fresh(browser, '/radar/', { 'geo.last': lastFix, 'test.shot': 'timeout' });
    check('1 shows last fix age + locating at load', /Last fix 12 min ago · locating/.test(await where(page)), await where(page));
    await page.clock.runFor(31_000);
    check('1 timeout reason shown', /slow to answer/.test(await where(page)), await where(page));
    await page.clock.runFor(14_000);
    check('1 watch never torn down by one-shot timeout', await S(page, () => __geo.cleared === 0 && __geo.watches.size === 1),
      JSON.stringify(await S(page, () => ({ c: __geo.cleared, n: __geo.watches.size }))));
    await S(page, () => __geo.emit(43.0, -83.69, 20));
    await page.clock.runFor(200);
    check('1 live fix shown', /GPS ±66 ft/.test(await where(page)), await where(page));
    await ctx.close(); }

  // 2. Hidden at load (v1 never started) 
  { const { ctx, page } = await fresh(browser, '/radar/', { 'test.hidden': '1' });
    check('2 watch started even though page reports hidden', await S(page, () => __geo.watches.size === 1));
    await ctx.close(); }

  // 3. Denied, then allowed in Permissions -> immediate retry
  { const { ctx, page } = await fresh(browser, '/radar/', {});
    await S(page, () => { __geo.perm = 'denied'; });
    await S(page, () => { __geo.watchErr(1); });
    await page.clock.runFor(200);
    check('3 blocked reason with how-to', /Flint \(default\) · blocked, allow in app menu > Permissions/.test(await where(page)), await where(page));
    const before = await S(page, () => __geo.watchesMade);
    await S(page, () => { __geo.perm = 'granted'; __geo.permSt.onchange && __geo.permSt.onchange(); });
    await page.clock.runFor(100);
    check('3 retried at once on permission change', (await S(page, () => __geo.watchesMade)) > before);
    await S(page, () => __geo.emit(43.0, -83.69, 20));
    await page.clock.runFor(100);
    check('3 fix after allow', /GPS ±66 ft/.test(await where(page)), await where(page));
    await ctx.close(); }

  // 4. Old cached position is not labelled live
  { const { ctx, page } = await fresh(browser, '/radar/', {});
    await S(page, () => __geo.emit(43.0, -83.69, 20, 10 * 60_000));
    await page.clock.runFor(100);
    check('4 cached 10-min-old fix flagged', /Last fix 10 min ago · waiting for a live fix/.test(await where(page)), await where(page));
    await ctx.close(); }

  // 5. Coarse fix: nearby ignored, far accepted
  { const { ctx, page } = await fresh(browser, '/radar/', {});
    await S(page, () => __geo.emit(43.0, -83.69, 15)); await page.clock.runFor(1000);
    await S(page, () => __geo.emit(43.005, -83.69, 1500)); await page.clock.runFor(100);
    check('5 nearby coarse ignored', /±49 ft/.test(await where(page)), await where(page));
    await S(page, () => __geo.emit(43.3, -83.69, 1500)); await page.clock.runFor(100);
    check('5 far coarse accepted', /±0\.9 mi/.test(await where(page)), await where(page));
    await ctx.close(); }

  // 6. Watch dies silently after a fix -> one-shot at ~1 min, watch recreated by ~3 min, stale label
  { const { ctx, page } = await fresh(browser, '/radar/', {});
    await S(page, () => __geo.emit(43.0, -83.69, 15)); await page.clock.runFor(100);
    const shots0 = await S(page, () => __geo.shotsMade);
    await page.clock.runFor(76_000);
    check('6 one-shot asked when quiet', (await S(page, () => __geo.shotsMade)) > shots0);
    await page.clock.runFor(150_000);
    check('6 watch recreated after 3 min silence', (await S(page, () => __geo.watchesMade)) >= 2);
    check('6 stale label with age', /Last fix [34] min ago · no GPS update, retrying/.test(await where(page)), await where(page));
    await S(page, () => __geo.emit(43.0, -83.69, 15)); await page.clock.runFor(100);
    check('6 recovers', /GPS ±49 ft$/.test(await where(page)), await where(page));
    await ctx.close(); }

  // 7. Hide then show restarts the watch
  { const { ctx, page } = await fresh(browser, '/radar/', { 'test.hidden': '1' });
    await S(page, () => { __geo.hidden = true; document.dispatchEvent(new Event('visibilitychange')); });
    check('7 paused on hide', await S(page, () => __geo.watches.size === 0), JSON.stringify(await S(page, () => [__geo.watches.size, __geo.cleared, document.visibilityState])));
    await page.clock.runFor(5000);
    await S(page, () => { __geo.hidden = false; document.dispatchEvent(new Event('visibilitychange')); });
    check('7 restarted on show', await S(page, () => __geo.watches.size === 1));
    await ctx.close(); }

  // 8. Traffic + cams smoke: label flows through
  { const { ctx, page } = await fresh(browser, '/traffic/#demo=0', { 'geo.last': lastFix, 'traffic.helped2': '1' });
    await page.clock.runFor(1000);
    const w = await where(page);
    check('8 traffic shows last fix + locating', /Last fix 12 min ago · locating/.test(w), w);
    await S(page, () => __geo.emit(43.0, -83.69, 20)); await page.clock.runFor(500);
    check('8 traffic live', /GPS ±66 ft/.test(await where(page)), await where(page));
    await page.screenshot({ path: '/tmp/geotest/traffic.png' });
    await ctx.close(); }
  { const { ctx, page } = await fresh(browser, '/cams/', { 'geo.last': lastFix });
    await page.clock.runFor(1000);
    const p = await page.$eval('#pos', e => e.textContent);
    check('8 cams shows fix age + locating', /fix 12 min ago · locating/.test(p), p);
    await S(page, () => __geo.emit(43.0, -83.69, 20)); await page.clock.runFor(500);
    const p2 = await page.$eval('#pos', e => e.textContent);
    check('8 cams note cleared on fix', !/locating/.test(p2), p2);
    await ctx.close(); }
  { const { ctx, page } = await fresh(browser, '/radar/', { 'geo.last': lastFix, 'test.shot': 'timeout' });
    await page.clock.runFor(31_000);
    await page.keyboard.press('h'); await page.clock.runFor(100);
    await page.screenshot({ path: '/tmp/geotest/radar-timeout.png' });
    await S(page, () => { __geo.perm = 'denied'; __geo.watchErr(1); }); await page.clock.runFor(100);
    await page.screenshot({ path: '/tmp/geotest/radar-denied.png' });
    await ctx.close(); }

  await browser.close();
  console.log(failed ? `${failed} FAILED` : 'ALL PASS');
  process.exit(failed ? 1 : 0);
})();
