# btc-window

Cloudflare Worker plus one static page: a live BRTI-based settlement projection for 5/15/60-minute Bitcoin windows,
with Kalshi and Polymarket US quotes. Live at https://btc-window.reloru.workers.dev. README.md documents the data
sources, settlement rules and fee math.

## Layout

- `public/index.html`: the whole page (inline CSS and script). The header shows the page version label (`v17`), which
  is bumped with page changes.
- `public/pwa.js`, `public/sw.js`, `public/manifest.webmanifest`, `public/icon-*.png`, `public/apple-touch-icon.png`:
  installable app, service worker and update bar.
- `public/lifecycle.js`: on return to the foreground, reconnects sockets that are not open and polls at once; the
  Keep-screen-on toggle (Screen Wake Lock).
- `src/worker.js`: the Worker. `/api/kalshi`, `/api/pm`, `/api/pmbtc` and `/api/pmcheck` are handled in the Worker;
  every other `/api/*` path goes to the `FeedV2` Durable Object (`/api/status`, `/api/ws`). Static files are served
  by the assets binding before the Worker runs, so a file in `public/` shadows any Worker route with the same path.
- `wrangler.jsonc`: Durable Object binding `FEED2` → `FeedV2`, migrations `v1`/`v2`, a cron every minute.

## Checks

There is no build step and no test suite. Before pushing:

- `node --check src/worker.js public/sw.js public/pwa.js public/lifecycle.js`
- Inline page script:
  `python3 -c "import re;open('/tmp/inline.js','w').write(re.findall(r'<script>(.*?)</script>',open('public/index.html').read(),re.S)[0])" && node --check /tmp/inline.js`
- Local run: `npx wrangler@4.172.1 dev --var BUILD_N:1`. Without the Kalshi and Polymarket secrets the BRTI feed shows
  an error; the exchange feeds still stream in the browser. Service workers work on `http://127.0.0.1`.

## Deploy

- A push to `main` runs `.github/workflows/deploy.yml`: wrangler 4.172.1
  `deploy --var BUILD:<sha> --var BUILD_N:<run number>`, uploading the Kalshi and Polymarket repo secrets as Worker
  secrets.
- The `main` ruleset only blocks deletion; there are no required checks. Commits have reached `main` both as direct
  pushes and as squash-merged pull requests (#1, #2); either triggers the deploy.
- Confirm a deploy: `curl -s https://btc-window.reloru.workers.dev/api/status` returns `build` equal to the merged
  commit SHA and `buildN` equal to the workflow run number.
- The Durable Object restarts only when a request carries a higher `BUILD_N` than its own.

## Service worker

- `pwa.js` reads `buildN` from `/api/status` and registers `/sw.js?v=<buildN>`; it only moves to a higher number.
  The cache is `btcw-static-<buildN>`; activation deletes other `btcw-*` caches.
- `sw.js` returns early for `/api/*`, non-GET and cross-origin requests, so those are never cached or answered by it.
- HTML is network-first with the cache as the offline fallback; other same-origin files are cache-first.
- `PRECACHE` in `sw.js` lists the files installed with each version. A missing file there fails the install, and a
  new static file the page needs offline belongs in that list.
- A new worker waits for the update bar; `skipWaiting()` runs only on the bar's `SKIP_WAITING` message.

## Resume hooks

- `lifecycle.js` uses `window.btcwFeeds` and `window.btcwPoll` from the inline script. Each WebSocket loop registers
  `{ws, at, rx, timer, kick}` in `btcwFeeds`; `kick()` clears that loop's pending retry timer (and, for `/api/ws`, the
  watchdog interval) and detaches `onclose` before reconnecting, which is what keeps a forced reconnect from
  starting a second loop. A new socket loop needs the same entry to be covered by the resume reconnect.
