// BTC Window PWA: registers the service worker and shows an "Update available" bar while a new version waits.
// The worker is registered as /sw.js?v=<buildN>, the deploy run number reported by /api/status, so each deploy
// installs a new worker with its own cache. Checked on load, on return to the app, and every 10 min while visible.
(() => {
  'use strict';
  const sw = navigator.serviceWorker;
  if (!sw) return;

  const style = document.createElement('style');
  style.textContent = `
#pwaUpdate{position:fixed;left:0;right:0;bottom:0;z-index:50;width:100%;margin:0;border:0;border-radius:0;
 background:var(--acc,#f5a623);color:#111;font:600 15px/1.2 -apple-system,system-ui,sans-serif;min-height:44px;
 padding:12px max(16px,env(safe-area-inset-right)) calc(12px + env(safe-area-inset-bottom)) max(16px,env(safe-area-inset-left))}
body.pwa-bar{padding-bottom:calc(64px + env(safe-area-inset-bottom))}`;
  document.head.appendChild(style);

  let bar = null, tapped = false, reloaded = false, busy = false, again = false;
  const reload = () => { if (!reloaded) { reloaded = true; location.reload(); } };
  const ver = w => (w ? +new URL(w.scriptURL).searchParams.get('v') || 0 : 0);

  function showBar(reg) {
    if (bar) return;
    bar = document.createElement('button');
    bar.type = 'button'; bar.id = 'pwaUpdate'; bar.textContent = 'Update available – tap to reload';
    bar.onclick = () => {
      tapped = true; bar.textContent = 'Updating…';
      if (reg.waiting) reg.waiting.postMessage({ type: 'SKIP_WAITING' }); else reload();
      setTimeout(reload, 3000);                    // if controllerchange never arrives
    };
    document.body.appendChild(bar); document.body.classList.add('pwa-bar');
  }

  const watched = new WeakSet();
  function watch(reg) {
    if (watched.has(reg)) return;
    watched.add(reg);
    const check = () => { if (reg.waiting && sw.controller) showBar(reg); };
    reg.addEventListener('updatefound', () => { const w = reg.installing; if (w) w.addEventListener('statechange', check); });
    check();
  }

  async function deployN() {
    try {
      const r = await fetch('/api/status', { cache: 'no-store' });
      return r.ok ? +(await r.json()).buildN || 0 : 0;
    } catch (e) { return 0; }
  }

  async function checkVersion() {
    if (busy) { again = true; return; }              // run once more after the check in flight
    busy = true;
    do {
      again = false;
      try {
        let reg = await sw.getRegistration('/');
        if (reg) watch(reg);
        const n = await deployN(), newest = reg && (reg.installing || reg.waiting || reg.active);
        if (n && ver(newest) < n) { reg = await sw.register('/sw.js?v=' + n); watch(reg); }   // only ever moves forward
        else if (reg) await reg.update();
      } catch (e) {}
    } while (again);
    busy = false;
  }

  sw.addEventListener('controllerchange', () => { if (tapped) reload(); });
  if (document.readyState === 'complete') checkVersion(); else addEventListener('load', checkVersion);
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') checkVersion(); });
  setInterval(() => { if (document.visibilityState === 'visible') checkVersion(); }, 600000);
})();
