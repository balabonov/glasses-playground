// Shared location helper for the glasses pages (radar, traffic, cams).
//
// On Meta Ray-Ban Display, navigator.geolocation is fed by the paired phone. Per Meta's
// "Sensors and location" guide: getCurrentPosition honors only `timeout` (the host clamps it),
// watchPosition honors only `enableHighAccuracy`, and a watch is "not a background-execution
// contract": it lives only while the page is active. In practice that means a watch can go
// quiet after the app is put away and brought back, with no error. This helper:
//   - runs a one-shot plus a watch, and restarts both whenever the page becomes visible again
//   - re-asks with a one-shot when the watch has been silent for a while (silent != stationary)
//   - retries with backoff after errors (5 s, 10 s, 20 s, 40 s, then every 60 s)
//   - ignores a coarse fix (cell/Wi-Fi) that arrives right after a much better one
//   - saves the last fix with its time and accuracy under one key that every page shares
//
// Usage:
//   const geo = GlassesGeo.start({ onFix(fix) {...}, onLost(reason) {...} });
//   fix = { lat, lon, acc, t }          acc in meters (may be null), t = ms epoch
//   onLost fires when there's no fresh fix, with a short plain reason.
//   geo.retry()  ask again now (e.g. a "g" key)
//   GlassesGeo.last()  last saved fix from any page, or null
//   GlassesGeo.accText(m)  " ±40 ft" / " ±1.2 mi"
//   GlassesGeo.ago(t)  "just now" / "5 min ago" / "3 h ago" / "2 d ago"
(() => {
  const KEY = 'geo.last';
  const LEGACY = ['radar.last', 'traffic.last', 'cams.last'];
  const ONE_SHOT_MS = 15_000;     // Meta's example value; the host applies its own cap anyway
  const QUIET_MS = 60_000;        // watch silent this long -> ask with a one-shot
  const STALE_MS = 3 * 60_000;    // no fresh fix this long -> tell the page
  const BACKOFF = [5_000, 10_000, 20_000, 40_000, 60_000];
  const REASONS = { 1: 'location blocked', 2: 'no position from phone', 3: 'location timed out' };

  const read = k => { try { return JSON.parse(localStorage.getItem(k) || 'null'); } catch { return null; } };
  const valid = f => f && isFinite(f.lat) && isFinite(f.lon) && Math.abs(f.lat) <= 90 && Math.abs(f.lon) <= 180;

  function last() {
    const shared = read(KEY);
    if (valid(shared)) return shared;
    // Older pages saved {lat, lon} with no time under their own keys.
    for (const k of LEGACY) { const f = read(k); if (valid(f)) return { lat: f.lat, lon: f.lon, acc: null, t: 0 }; }
    return null;
  }
  function save(f) { try { localStorage.setItem(KEY, JSON.stringify(f)); } catch {} }

  const accText = m => m == null ? '' : ` ±${m < 1000 ? Math.round(m * 3.28084) + ' ft' : (m / 1609).toFixed(1) + ' mi'}`;
  function ago(t) {
    if (!t) return 'time unknown';
    const s = (Date.now() - t) / 1000;
    if (s < 60) return 'just now';
    if (s < 3600) return `${Math.round(s / 60)} min ago`;
    if (s < 86400) return `${Math.round(s / 3600)} h ago`;
    return `${Math.round(s / 86400)} d ago`;
  }

  function start({ onFix = () => {}, onLost = () => {} } = {}) {
    const g = navigator.geolocation;
    let watchId = null, best = null, lastEventAt = 0, fails = 0, retryT = null, tickT = null;
    let lostShown = '', stopped = false;

    function lost(reason) {
      if (reason === lostShown) return;
      lostShown = reason; onLost(reason);
    }
    function fresh() { return best && Date.now() - best.t < STALE_MS; }

    function onPos(p) {
      const c = p.coords, now = Date.now();
      const fix = { lat: c.latitude, lon: c.longitude, acc: c.accuracy ?? null, t: now };
      lastEventAt = now; fails = 0; clearTimeout(retryT); retryT = null;
      if (!valid(fix)) return;
      // A coarse fallback right after a good fix would yank the view kilometers away.
      if (fresh() && best.acc != null && fix.acc != null && fix.acc > Math.max(best.acc * 3, 500)) {
        best.t = now;   // the phone is still talking to us, so keep the good fix alive
        return;
      }
      best = fix; lostShown = '';
      save(fix);
      onFix(fix);
    }
    function onErr(e) {
      lastEventAt = Date.now();
      if (fresh()) return;            // keep the good fix; the watchdog will re-ask
      lost(REASONS[e && e.code] || 'location unavailable');
      if (retryT) return;             // one-shot and watch can both fail; retry once
      const wait = e && e.code === 1 ? 30_000 : BACKOFF[Math.min(fails, BACKOFF.length - 1)];
      fails++;
      retryT = setTimeout(() => { retryT = null; restart(); }, wait);
    }

    function oneShot() { g.getCurrentPosition(onPos, onErr, { timeout: ONE_SHOT_MS }); }
    function restart() {
      if (stopped || document.hidden) return;
      if (watchId !== null) { g.clearWatch(watchId); watchId = null; }
      lastEventAt = Date.now();
      oneShot();
      watchId = g.watchPosition(onPos, onErr, { enableHighAccuracy: true });
    }
    function pause() {
      if (watchId !== null) { g.clearWatch(watchId); watchId = null; }
      clearTimeout(retryT); retryT = null;
    }
    // Watchdog: a watch only reports when the position changes, and can die silently.
    function tick() {
      if (stopped || document.hidden) return;
      if (!retryT && Date.now() - lastEventAt > QUIET_MS) { lastEventAt = Date.now(); oneShot(); }
      if (best && !fresh()) lost(`no GPS update since ${ago(best.t)}`);
    }

    if (!g) { setTimeout(() => onLost('no location API')); return { retry() {}, stop() {}, get fix() { return null; } }; }
    document.addEventListener('visibilitychange', () => { if (document.hidden) pause(); else { fails = 0; restart(); tick(); } });
    addEventListener('pageshow', e => { if (e.persisted) { fails = 0; restart(); } });
    tickT = setInterval(tick, 15_000);
    restart();

    return {
      retry() { fails = 0; clearTimeout(retryT); retryT = null; lostShown = ''; restart(); },
      stop() { stopped = true; pause(); clearInterval(tickT); },
      get fix() { return fresh() ? best : null; },
    };
  }

  window.GlassesGeo = { start, last, accText, ago };
})();
