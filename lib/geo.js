// Shared location helper for the glasses pages (radar, traffic, cams).
//
// On Meta Ray-Ban Display, navigator.geolocation is fed by the paired phone through the Meta AI
// app. Meta's "Sensors and location" guide: getCurrentPosition honors only `timeout` (the host
// clamps it), watchPosition honors only `enableHighAccuracy`, and a watch lives only while the
// page is active. POSITION_UNAVAILABLE "does not prove that the phone is offline".
//
// v3 follows what has been seen to work on the device (the open-source Waypoint glasses app):
//   - Refusals are often transient. A PERMISSION_DENIED is retried in under a second, and we
//     only say "blocked" once refusals persist for 20 s. (v2 waited 30 s and said "blocked"
//     straight away.)
//   - A watch that errors is dead: restart it in ~2.5 s, not after a 5 to 60 s backoff.
//   - With no recent fix, restart the watch every 3 s growing to 15 s, and keep exactly one
//     one-shot request running alongside, so a slow cold fix still has a request waiting for it.
//   - Alternate high-accuracy and any-source watches while there's no fix.
//   - With a recent fix, still restart a silent watch every 15 s: a watch may only report
//     on movement, and a restart usually returns a position at once.
//   - The very first request is a one-shot on its own. The watch starts when it answers or
//     after 4 s, so two requests never race for the permission prompt.
//   - Start even if the page reports hidden at load; pause only on a real hide; resume on
//     visibilitychange, pageshow, focus and online; retry at once when Permissions says allowed.
//   - Ignore a coarse fix that agrees with a better recent one; accept it if it's elsewhere.
//   - Save the last fix under one key every page shares, and give the page a ready-to-show
//     label with a live age whenever there's no live fix: "Last fix 12 min ago · why".
//   - Keep a short event log (GlassesGeo.log) for the /gpstest/ page.
//
// Usage:
//   const geo = GlassesGeo.start({ onFix(fix) {...}, onLost(label) {...}, fallback: 'Flint (default)' });
//   fix = { lat, lon, acc, t }          acc in meters (may be null), t = ms epoch
//   onLost(label) fires when there's no live fix: "<what we're showing> · <why>".
//   geo.retry()  ask again now (e.g. a "g" key)
//   geo.fix      the live fix, or null
//   GlassesGeo.last()        last saved fix from any page, or null
//   GlassesGeo.fixText(fix)  "GPS ±40 ft"
//   GlassesGeo.accText(m)    " ±40 ft" / " ±1.2 mi"
//   GlassesGeo.ago(t)        "just now" / "5 min ago" / "3 h ago" / "2 d ago"
(() => {
  const KEY = 'geo.last';
  const LEGACY = ['radar.last', 'traffic.last', 'cams.last'];
  const SHOT_MS = 15_000;          // one-shot timeout we ask for; the host applies its own cap
  const RECENT_MS = 30_000;        // a fix this new needs no urgent restart
  const LIVE_MS = 2 * 60_000;      // a fix this new is shown as live GPS
  const BLOCKED_AFTER_MS = 20_000; // refusals must persist this long to count as "blocked"
  const REASONS = {
    1: 'blocked, allow in app menu > Permissions',
    2: 'no position from phone, retrying',
    3: 'phone slow to answer, retrying',
  };

  const log = [];
  const note = msg => { log.push({ t: Date.now(), msg }); if (log.length > 200) log.shift(); };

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
    for (const k of LEGACY) { const f = read(k); if (valid(f)) return { lat: f.lat, lon: f.lon, acc: null, t: 0 }; }
    return null;
  }
  function save(f) {
    const old = read(KEY);
    if (valid(old) && old.t > f.t) return;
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
  const fixText = f => 'GPS' + accText(f.acc);

  function start({ onFix = () => {}, onLost = () => {}, fallback = 'Default spot' } = {}) {
    const g = navigator.geolocation;
    const seed = last();
    let best = null, lastFixAt = 0;
    let watchId = null, watchAt = 0, watchDead = false;
    let shotBusy = false, shotAt = 0;
    let fails = 0, denies = 0, firstDenyAt = 0, timer = null;
    let reason = 'locating', shown = '', hidden = false, stopped = false, begun = false;

    const recent = (ms = RECENT_MS) => best && Date.now() - lastFixAt < ms;
    const live = () => recent(LIVE_MS);
    const blocked = () => denies >= 4 && Date.now() - firstDenyAt > BLOCKED_AFTER_MS;
    function label() {
      const ref = best || seed;
      return ref ? `Last fix ${ago(ref.t)} · ${reason}` : `${fallback} · ${reason}`;
    }
    function report() {
      if (live()) return;
      const l = label();
      if (l !== shown) { shown = l; onLost(l); }
    }

    function onPos(p, src) {
      const c = p && p.coords, now = Date.now();
      if (!c) return;
      const fix = { lat: c.latitude, lon: c.longitude, acc: c.accuracy ?? null, t: now };
      if (!valid(fix)) { note(`${src}: invalid position`); return; }
      note(`${src}: fix${accText(fix.acc)}`);
      fails = 0; denies = 0; firstDenyAt = 0;
      // A coarse fallback that agrees with a better recent fix adds nothing and would make
      // the view jump around. If it's clearly elsewhere, we moved: take it.
      if (best && now - best.t < LIVE_MS && best.acc != null && fix.acc != null
          && fix.acc > Math.max(best.acc * 3, 500) && km(best, fix) * 1000 < fix.acc + best.acc) {
        lastFixAt = now; return;
      }
      best = fix; lastFixAt = now; shown = ''; reason = 'locating';
      save(fix);
      onFix(fix);
      schedule();
    }
    function onErr(e, src) {
      const code = e && e.code;
      note(`${src}: error ${code ?? '?'} ${(e && e.message) || ''}`.trim());
      if (code === 1) { denies++; if (!firstDenyAt) firstDenyAt = Date.now(); }
      if (src === 'watch') watchDead = true;
      if (!recent()) {
        reason = code === 1 ? (blocked() ? REASONS[1] : 'locating') : REASONS[code] || 'location unavailable, retrying';
        report();
      }
      if (src === 'watch' || code === 1) schedule(code === 1 ? (denies <= 2 ? 700 : 2000) : 2500);
    }

    function oneShot() {
      if (stopped || hidden) return;
      if (shotBusy && Date.now() - shotAt < SHOT_MS + 5_000) return;   // one at a time
      shotBusy = true; shotAt = Date.now();
      try {
        // The watch starts once the first one-shot answers (see begin()).
        g.getCurrentPosition(p => { shotBusy = false; onPos(p, 'one-shot'); begin(); },
          e => { shotBusy = false; onErr(e, 'one-shot'); begin(); }, { timeout: SHOT_MS });
      } catch (e) { shotBusy = false; onErr({ code: 2, message: e.message }, 'one-shot'); }
    }
    function clearW() {
      if (watchId !== null) { try { g.clearWatch(watchId); } catch {} watchId = null; }
    }
    function startWatch() {
      if (stopped || hidden) return;
      clearW();
      watchAt = Date.now(); watchDead = false;
      // Every other restart without a fix, ask for any source rather than the best one: Meta
      // says high accuracy "can fall back", but a quick coarse fix beats waiting on cold GPS.
      const high = recent() || fails % 2 === 0;
      try { watchId = g.watchPosition(p => onPos(p, high ? 'watch' : 'watch (any source)'), e => onErr(e, 'watch'), { enableHighAccuracy: high }); }
      catch (e) { onErr({ code: 2, message: e.message }, 'watch'); return; }
      if (!recent()) oneShot();
      schedule();
    }
    function schedule(delay) {
      clearTimeout(timer);
      if (stopped || hidden) return;
      if (delay == null) delay = recent() ? 15_000 : Math.min(15_000, 3_000 * Math.pow(1.6, fails));
      timer = setTimeout(check, delay);
    }
    // Health check: restart the watch when it's dead, missing, or quiet with no recent fix.
    function check() {
      timer = null;
      if (stopped || hidden || !begun) return;
      const quiet = Date.now() - Math.max(lastFixAt, watchAt);
      if (watchId === null || watchDead || (!recent() && quiet > 2_500) || quiet > 15_000) {
        if (!recent()) fails++;
        note(`restart watch (${watchDead ? 'errored' : watchId === null ? 'none' : `quiet ${Math.round(quiet / 1000)} s`})`);
        startWatch();
      } else schedule();
    }
    function begin() {
      if (begun || stopped) return;
      begun = true; startWatch();
    }
    function pause() {
      clearW(); clearTimeout(timer); timer = null;
    }
    function resume(why) {
      if (stopped) return;
      const wasHidden = hidden;
      hidden = false;
      if (!wasHidden && recent()) return;
      note(`resume (${why})`);
      fails = 0;
      if (!begun) { begin(); return; }
      startWatch(); report();
    }

    if (!g) {
      reason = 'no location API on this device';
      setTimeout(report);
      return { retry() {}, stop() {}, get fix() { return null; } };
    }
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') { note('hidden, pausing'); hidden = true; pause(); }
      else resume('visible');
    });
    addEventListener('pageshow', e => { if (e.persisted) resume('pageshow'); });
    addEventListener('focus', () => resume('focus'));
    addEventListener('online', () => resume('online'));
    const api = {
      retry() {
        note('retry');
        fails = 0; denies = 0; firstDenyAt = 0; shown = ''; hidden = false; shotBusy = false;
        if (!begun) begin(); else startWatch();
        report();
      },
      stop() { stopped = true; pause(); clearInterval(ageT); },
      get fix() { return live() ? best : null; },
      get state() { return { reason, fails, denies, watching: watchId !== null, lastFixAt, best }; },
    };
    try {
      navigator.permissions?.query({ name: 'geolocation' }).then(st => {
        note(`permission: ${st.state}`);
        st.onchange = () => { note(`permission now: ${st.state}`); if (st.state !== 'denied') api.retry(); };
      }).catch(() => {});
    } catch {}

    // First request on its own, so only one permission prompt can appear.
    note('start');
    oneShot();
    setTimeout(begin, 4_000);
    // Keep the "Last fix N min ago" age current, and notice when the live fix lapses.
    const ageT = setInterval(() => {
      if (stopped || hidden) return;
      if (best && !live() && reason === 'locating') reason = 'no GPS update, retrying';
      report();
      if (begun && !timer) schedule();
    }, 15_000);
    setTimeout(report);

    return api;
  }

  window.GlassesGeo = { start, last, accText, ago, fixText, log };
})();
