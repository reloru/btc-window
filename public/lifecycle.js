// BTC Window foreground lifecycle (aimed at iOS, where a backgrounded page is frozen and its sockets die):
// on return to the app, reconnect every WebSocket that is not open and poll Kalshi/Polymarket at once;
// plus the "Keep screen on" toggle (Screen Wake Lock), shown only where the API exists.
// Uses what the page's inline script exposes:
//   window.btcwFeeds  {name: {ws, at, rx, kick()}}, one per socket loop (4 exchanges + /api/ws); at = socket
//                     created, rx = last message; kick() drops the socket and its pending retry and connects now
//   window.btcwPoll() runs the Kalshi and Polymarket polls now
(() => {
  'use strict';
  const CONNECTING = 0, OPEN = 1;
  let lastResume = 0, sweepId = 0;

  // Kick each feed at most once per resume. Re-checked every 250 ms for 5 s, because iOS often reports a socket
  // as open at the moment of resume and delivers its close a little later; a socket still open but silent
  // 4 s after the resume is treated as dead too. A connect attempt younger than 3 s is left to finish.
  function sweep(id, t0, done) {
    if (id !== sweepId || document.visibilityState !== 'visible') return;
    const now = Date.now();
    for (const [name, f] of Object.entries(window.btcwFeeds || {})) {
      if (done.has(name)) continue;
      const st = f.ws ? f.ws.readyState : 3;
      if (st === CONNECTING && now - f.at < 3000) continue;
      if (st === OPEN && !(now - t0 >= 4000 && f.at < t0 && f.rx < t0)) continue;
      done.add(name);
      try { f.kick(); } catch (e) {}
    }
    if (now - t0 < 5000) setTimeout(() => sweep(id, t0, done), 250);
  }

  function resume() {
    wakeAcquire();
    const now = Date.now();
    if (now - lastResume < 500) return;           // visibilitychange and pageshow often arrive together
    lastResume = now;
    sweep(++sweepId, now, new Set());
    try { if (window.btcwPoll) window.btcwPoll(); } catch (e) {}
  }

  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') resume(); });
  addEventListener('pageshow', e => { if (e.persisted) resume(); });

  // ---------- Keep screen on ----------
  let wakeAcquire = () => {};
  if (!('wakeLock' in navigator)) return;

  const style = document.createElement('style');
  style.textContent = `
#pwaRow{display:flex;justify-content:flex-end;align-items:center;gap:10px;margin-top:8px}
#pwaWakeNote{flex:1 1 auto;text-align:right;font-size:12px;color:var(--dim,#8b95a5)}
#pwaWakeNote:empty{display:none}
#pwaWake{flex:none;white-space:nowrap;display:inline-flex;align-items:center;gap:10px;min-height:44px;padding:6px 8px 6px 14px;font-size:14px;
 color:var(--dim,#8b95a5);background:var(--card,#171b22);border:1px solid #2a313c;border-radius:22px}
#pwaWake i{position:relative;flex:none;width:36px;height:22px;border-radius:11px;background:#2a313c;transition:background .15s}
#pwaWake i::after{content:'';position:absolute;top:3px;left:3px;width:16px;height:16px;border-radius:50%;background:#8b95a5;transition:transform .15s}
#pwaWake[data-state=on]{color:var(--ink,#e8ecf2)}
#pwaWake[data-state=on] i{background:var(--up,#2ecc71)}
#pwaWake[data-state=on] i::after{transform:translateX(14px);background:#fff}
#pwaWake[data-state=wait] i{background:var(--acc,#f5a623)}`;
  document.head.appendChild(style);

  const row = document.createElement('div'), note = document.createElement('span'), btn = document.createElement('button');
  row.id = 'pwaRow'; note.id = 'pwaWakeNote'; btn.id = 'pwaWake'; btn.type = 'button';
  note.setAttribute('role', 'status');
  btn.innerHTML = '<span>Keep screen on</span><i aria-hidden="true"></i>';
  row.append(note, btn);
  const header = document.getElementById('len') && document.getElementById('len').parentElement;
  if (header && header.parentElement === document.body) header.after(row); else document.body.prepend(row);

  let want = false, lock = null, pending = false, err = '';
  try { want = localStorage.getItem('btcw.wake') === '1'; } catch (e) {}
  const save = () => { try { localStorage.setItem('btcw.wake', want ? '1' : '0'); } catch (e) {} };
  // on = lock held; wait = wanted but not held (page hidden, or the request was refused); off = not wanted
  const paint = () => {
    btn.dataset.state = lock ? 'on' : want ? 'wait' : 'off';
    btn.setAttribute('aria-pressed', lock ? 'true' : 'false');
    btn.title = lock ? 'The screen stays on while this page is open' : '';
    note.textContent = !lock && want && err ? err : '';      // iPhone shows no tooltips, so the reason is visible text
  };

  wakeAcquire = async () => {
    if (!want || lock || pending || document.visibilityState !== 'visible') return paint();
    pending = true;
    try {
      const l = await navigator.wakeLock.request('screen');
      lock = l; err = '';
      l.addEventListener('release', () => { if (lock === l) lock = null; paint(); });   // the system drops it when the page is hidden
      if (!want) { lock = null; l.release().catch(() => {}); }   // toggled off while the request was pending
    } catch (e) { err = 'Refused: ' + (e.message || e.name); }
    pending = false;
    paint();
  };

  btn.addEventListener('click', () => {
    if (lock) { want = false; const l = lock; lock = null; l.release().catch(() => {}); }
    else want = true;
    save(); paint(); wakeAcquire();
  });

  paint();
  wakeAcquire();
})();
