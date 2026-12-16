// Shared location helper for the glasses pages (radar, traffic, cams).
//
// On Meta Ray-Ban Display, navigator.geolocation is fed by the paired phone. Per Meta's
// "Sensors and location" guide: getCurrentPosition honors only `timeout` (the host clamps it),
// watchPosition honors only `enableHighAccuracy`, and a watch is "not a background-execution
// contract": it lives only while the page is active. So a watch can go quiet after the app is
// put away and brought back, with no error, and a cold phone GPS can take longer than one
// one-shot timeout to answer. This helper:
//   - keeps one watch running and never tears it down just because a one-shot timed out
//     (v1 did, which could cancel a slow first fix over and over)
//   - asks with a one-shot when the watch has been quiet for a minute, one at a time
//   - recreates the watch if it stays silent for 3 minutes, or after a watch error
//   - restarts on resume: visibilitychange, pageshow, focus and coming back online
//   - starts even if the host reports the page hidden at load (only a real hide pauses it)
//   - retries with backoff after errors (5, 10, 20, 40, then every 60 s; 30 s if blocked)
//     and retries at once if the Permissions API says location was just allowed
//   - uses the phone's own timestamp, so an old cached position isn't shown as live
//   - ignores a coarse fix (cell/Wi-Fi) that agrees with a better recent one, but accepts it
//     if it's clearly somewhere else (you moved)
//   - saves the last fix with time and accuracy under one key every page shares
//   - hands the page a ready-to-show label whenever there's no live fix, with the last fix's
//     age kept current: "Last fix 12 min ago · location blocked"
//
// Usage:
//   const geo = GlassesGeo.start({ onFix(fix) {...}, onLost(label) {...}, fallback: 'Flint (default)' });
//   fix = { lat, lon, acc, t }          acc in meters (may be null), t = ms epoch of the fix
//   onLost(label) fires when there's no live fix: "<what we're showing> · <why>".
//   geo.retry()  ask again now (e.g. a "g" key)
//   geo.fix      the live fix, or null
//   GlassesGeo.last()        last saved fix from any page, or null
//   GlassesGeo.fixText(fix)  "GPS ±40 ft", or "GPS ±40 ft, 2 min old" for an older fix
//   GlassesGeo.accText(m)    " ±40 ft" / " ±1.2 mi"
//   GlassesGeo.ago(t)        "just now" / "5 min ago" / "3 h ago" / "2 d ago"
(() => {
  const KEY = 'geo.last';
  const LEGACY = ['radar.last', 'traffic.last', 'cams.last'];
  const ONE_SHOT_MS = 30_000;          // cold phone GPS can take >15 s; the host caps it anyway
  const QUIET_MS = 60_000;             // no news this long -> ask with a one-shot
  const WATCH_DEAD_MS = 3 * 60_000;    // watch silent this long -> recreate it
  const STALE_MS = 3 * 60_000;         // no fix this long -> not live any more
  const BACKOFF = [5_000, 10_000, 20_000, 40_000, 60_000];
  const REASONS = {
    1: 'blocked, allow in app menu > Permissions',
    2: 'no position from phone, retrying',
    3: 'phone slow to answer, retrying',
  };

  const read = k => { try { return JSON.parse(localStorage.getItem(k) || 'null'); } catch { return null; } };
  const valid = f => f && isFinite(f.lat) && isFinite(f.lon) && Math.abs(f.lat) <= 90 && Math.abs(f.lon) <= 180
    && !(f.lat === 0 && f.lon === 0);
  const km = (a, b) => {
    const r = Math.PI / 180, x = (b.lon - a.lon) * r * Math.cos((a.lat + b.lat) * r / 2), y = (b.lat - a.lat) * r;
    return 6371 * Math.hypot(x, y);
  };

  function last() {
    const shared = read(KEY);
    if (valid(shared)) return shared;
    // Older pages saved {lat, lon} with no time under their own keys.
    for (const k of LEGACY) { const f = read(k); if (valid(f)) return { lat: f.lat, lon: f.lon, acc: null, t: 0 }; }
    return null;
  }
  function save(f) {
    const old = read(KEY);
    if (valid(old) && old.t > f.t) return;   // another page already saved something newer
    try { localStorage.setItem(KEY, JSON.stringify(f)); } catch {}
  }

  const accText = m => m == null ? '' : ` ±${m < 1000 ? Math.round(m * 3.28084) + ' ft' : (m / 1609).toFixed(1) + ' mi'}`;
  function ago(t) {
    if (!t) return 'time unknown';
    const s = (Date.now() - t) / 1000;
    if (s < 60) return 'just now';
    if (s < 3600) return `${Math.round(s / 60)} min ago`;
    if (s < 86400) return `${Math.round(s / 3600)} h ago`;
    return `${Math.round(s / 86400)} d ago`;
  }
  const fixText = f => 'GPS' + accText(f.acc) + (Date.now() - f.t > 90_000 ? `, ${ago(f.t).replace(' ago', ' old')}` : '');

  // The phone's timestamp tells us how old the position really is. Some WebViews have
  // reported odd clocks, so only trust it if it's within the last day and not in the future.
  function fixTime(p, now) {
    const ts = +p.timestamp;
    return isFinite(ts) && ts <= now + 5_000 && now - ts < 86_400_000 ? Math.min(ts, now) : now;
  }

  function start({ onFix = () => {}, onLost = () => {}, fallback = 'Default spot' } = {}) {
    const g = navigator.geolocation;
    const seed = last();
    let best = null;            // best live fix this session
    let heardAt = 0;            // last time the phone gave us any position (even an ignored one)
    let watchId = null, watchAt = 0, shotBusy = false, shotAt = 0;
    let fails = 0, retryT = null, reason = 'locating', shown = '', hidden = false, stopped = false;
    let lastRestart = 0;

    const fresh = () => best && Date.now() - heardAt < STALE_MS && Date.now() - best.t < STALE_MS * 5;
    function label() {
      const ref = best || seed;
      return ref ? `Last fix ${ago(ref.t)} · ${reason}` : `${fallback} · ${reason}`;
    }
    function report() {
      if (fresh()) return;
      const l = label();
      if (l !== shown) { shown = l; onLost(l); }
    }
    function setReason(r) { reason = r; report(); }

    function onPos(p, fromWatch) {
      const c = p && p.coords, now = Date.now();
      if (fromWatch) watchAt = now;
      if (!c) return;
      const fix = { lat: c.latitude, lon: c.longitude, acc: c.accuracy ?? null, t: fixTime(p, now) };
      if (!valid(fix)) return;
      fails = 0; clearTimeout(retryT); retryT = null;
      if (now - fix.t > STALE_MS) {
        // A position the phone had cached for a while. Better than nothing, but not live.
        if (!best || fix.t > best.t) { best = fix; save(fix); onFix(fix); }
        setReason('waiting for a live fix');
        return;
      }
      heardAt = now;
      // A coarse fallback that agrees with a better recent fix adds nothing and would make
      // the view jump around. If it's clearly elsewhere, we moved: take it.
      if (best && now - best.t < 2 * 60_000 && best.acc != null && fix.acc != null
          && fix.acc > Math.max(best.acc * 3, 500) && km(best, fix) * 1000 < fix.acc + best.acc) return;
      best = fix; shown = ''; reason = 'locating';
      save(fix);
      onFix(fix);
    }
    function onErr(e, fromWatch) {
      if (fromWatch) watchAt = Date.now();
      const code = e && e.code;
      if (fresh()) return;            // keep the good fix; the watchdog will re-ask
      setReason(REASONS[code] || 'location unavailable, retrying');
      if (retryT) return;
      const wait = code === 1 ? 30_000 : BACKOFF[Math.min(fails, BACKOFF.length - 1)];
      fails++;
      // A blocked or broken watch needs recreating; a one-shot timeout just needs another ask.
      const fix = fromWatch || code === 1 ? restart : oneShot;
      retryT = setTimeout(() => { retryT = null; fix(); }, wait);
    }

    function oneShot() {
      if (stopped || hidden) return;
      if (shotBusy && Date.now() - shotAt < ONE_SHOT_MS + 10_000) return;   // one at a time
      shotBusy = true; shotAt = Date.now();
      const done = () => { shotBusy = false; };
      try {
        g.getCurrentPosition(p => { done(); onPos(p, false); }, e => { done(); onErr(e, false); },
          { timeout: ONE_SHOT_MS, enableHighAccuracy: true, maximumAge: 30_000 });
      } catch (e) { done(); onErr(e, false); }
    }
    function startWatch() {
      if (watchId !== null) { try { g.clearWatch(watchId); } catch {} watchId = null; }
      watchAt = Date.now();
      try {
        watchId = g.watchPosition(p => onPos(p, true), e => onErr(e, true), { enableHighAccuracy: true });
      } catch (e) { onErr(e, true); }
    }
    function restart() {
      if (stopped || hidden) return;
      lastRestart = Date.now();
      startWatch();
      oneShot();
    }
    function pause() {
      if (watchId !== null) { try { g.clearWatch(watchId); } catch {} watchId = null; }
      clearTimeout(retryT); retryT = null;
    }
    function resume() {
      if (stopped) return;
      const wasHidden = hidden;
      hidden = false;
      if (Date.now() - lastRestart < 3_000) return;   // focus + visibilitychange arrive together
      // A plain focus/online with a healthy watch: don't cancel a fix that's on its way.
      if (!wasHidden && watchId !== null && (fresh() || Date.now() - watchAt < QUIET_MS)) { tick(); return; }
      fails = 0; clearTimeout(retryT); retryT = null;
      restart(); report();
    }
    // Watchdog: a watch may only report when the position changes, and can die silently.
    function tick() {
      if (stopped || hidden) return;
      const now = Date.now();
      if (watchId === null || now - watchAt > WATCH_DEAD_MS) { if (!retryT) restart(); }
      else if (!retryT && now - Math.max(heardAt, shotAt) > QUIET_MS) oneShot();
      if (best && !fresh() && reason === 'locating') reason = 'no GPS update, retrying';
      report();
    }

    if (!g) {
      reason = 'no location API on this device';
      setTimeout(report);
      return { retry() {}, stop() {}, get fix() { return null; } };
    }
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') { hidden = true; pause(); } else resume();
    });
    addEventListener('pageshow', e => { if (e.persisted) resume(); });
    addEventListener('focus', resume);
    addEventListener('online', resume);
    // If the Permissions API is there, hear about "allowed" the moment it happens.
    try {
      navigator.permissions?.query({ name: 'geolocation' }).then(st => {
        if (st.state === 'denied') setReason(REASONS[1]);
        st.onchange = () => { if (st.state !== 'denied') api.retry(); };
      }).catch(() => {});
    } catch {}
    const tickT = setInterval(tick, 15_000);
    restart();
    setTimeout(report);   // show "locating" right away instead of a bare old label

    const api = {
      retry() { fails = 0; clearTimeout(retryT); retryT = null; shown = ''; hidden = false; shotBusy = false; restart(); report(); },
      stop() { stopped = true; pause(); clearInterval(tickT); },
      get fix() { return fresh() ? best : null; },
    };
    return api;
  }

  window.GlassesGeo = { start, last, accText, ago, fixText };
})();
