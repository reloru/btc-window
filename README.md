# btc-window

Single-page web app for 5/15/60-minute Bitcoin prediction windows (DraftKings / Kalshi style).

- Builds a live index estimate from the median of Coinbase, Kraken, Bitstamp and Crypto.com mid prices (all CF Benchmarks BRTI constituent exchanges), streamed in the browser over public WebSockets.
- In the final minute, projects the settlement value as the 60-second average and shows P(Above) and fair prices against a target you enter.
- Shows Crypto.com's gap from the estimate, to compare against the DraftKings "Live Price".
- Calibration box: enter (BRTI − estimate) read from cfbenchmarks.com.

The estimate is not BRTI itself.

Deploy: pushes to `main` deploy via `.github/workflows/deploy.yml` (wrangler, static assets in `public/`), using the `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` repo secrets.

## BRTI backend (v5)

`src/worker.js` runs a Durable Object (`Feed`) that signs in to Kalshi's WebSocket (`wss://external-api-ws.kalshi.com/trade-api/ws/v2`, signature over `timestamp + "GET" + "/trade-api/ws/v2"`, Ed25519 or RSA-PSS key) and subscribes to `cfbenchmarks_value` for `BRTI`. It keeps 16 minutes of ticks and relays them to the page over `/api/ws`. `/api/status` returns connection state and the last tick.

The deploy workflow uploads the `KALSHI_API_KEY_ID` and `KALSHI_PRIVATE_KEY` repo secrets as Worker secrets. If the BRTI feed is down, the page falls back to the exchange estimate.

## Polymarket US (v12)

- `/api/pmbtc?h=5m|15m|1h` returns the current BTC up/down window from the Polymarket US public gateway in one call: slug (`cpc-btc-updown-<h>-YYYY-MM-DD-HHMMz`, window start in UTC), `priceToBeat`, fee coefficient, BBO (Up bid/ask; Down = 100 − opposite side) and the previous window's settlement.
- The gateway edge-caches GETs, 404s included, for 30 s. The Worker adds a unique `_=` query parameter to force fresh reads. Stamped terms are cached for 20 s and settled ones for 10 min.
- Settlement uses the same rule as Kalshi: average of the 60 BRTI seconds in `[T−60s, T)`, rounded to cents. A tie goes Up. Targets match Kalshi to the cent.
- Taker fee is Θ·C·p·(1−p), rounded per fill to the nearest cent (half-even). The page uses the market's live `feeCoefficient`.
- If the gateway fails with a 5xx, the Worker retries against `api.polymarket.us`, signed with Ed25519 over `timestampMs + "GET" + path` using the repo secrets `POLYMARKET_US_KEY_ID` and `POLYMARKET_US_SECRET_KEY`. `/api/pmcheck` reports only the HTTP status of one signed request.

## Live Polymarket quotes and deploy restarts (v14)

- The Durable Object keeps one signed connection to `wss://api.polymarket.us/v1/ws/markets` open. It holds one `MARKET_DATA_LITE` subscription (type 2) per market slug, covering the current and next window for 5m, 15m and 1h. Each 10-s alarm subscribes markets that have just come into range and unsubscribes expired ones. A slug can be subscribed only once per connection: re-sending a slug that is already subscribed is rejected with "slug already subscribed".
- Changed quotes are pushed to pages over `/api/ws` four times a second (`pmBatch`). The page uses them while the stream is connected and the REST snapshot otherwise. A page socket that goes 10 s without a message is replaced.
- Each deploy stamps `BUILD_N` (the GitHub run number). The object restarts only when a request carries a higher `BUILD_N`. While a deploy rolls out, old and new Worker copies both forward requests, so restarting on any different SHA made the object restart repeatedly.

## Kalshi live quotes (v15)

- The backend's existing Kalshi socket also carries a `ticker` subscription for the current and next KXBTC15M markets. Ticker names are generated from the window's close time in US Eastern, e.g. `KXBTC15M-26DEC091330-30`. Each 10-s alarm runs `add_markets` before `delete_markets`, because removing a subscription's last market would switch it to all markets. Quotes are pushed to pages as `k` messages, and the page falls back to REST while the socket is down.
- Kalshi's REST market listings are cached. In testing, the filtered listing the page polls stayed at 60/61¢ for about 25 s while the ticker stream moved between 58 and 65¢.
- Prices are kept to 0.1¢ because KXBTC15M uses the `tapered_deci_cent` price grid.
- Fees: KXBTC15M is `quadratic` with `fee_multiplier` 1, which matches the 0.07·C·P·(1−P) taker fee the page uses. No series fee changes are scheduled.
- Settlement window, checked 2026-12-09 against the last four settlements: the average over [T−60s, T) matches `expiration_value` within 0.3¢. The (T−60s, T] window that the WebSocket docs give for `last_60s_windowed_average_15min` is off by 12–73¢.

## Kalshi doc findings applied (v16–v17)

- **Fees by order size.** A Kalshi.com (direct-member) account's balance changes align to $0.0001. This was verified on the account's own fills: 33.87 × $0.029 + fee $0.06677 = $1.04900. An order therefore costs ceil_$0.0001(N·P + 0.07·N·P(1−P)): 1 contract at 5¢ costs 5.34¢. FCM-cleared broker accounts align to $0.01. Polymarket rounds each fill's fee half-even to the cent, and Θ = 0.11 is the app's Tier 1 rate for hand trades (the API rate 0.0695 plus rebate is API-only). The **Contracts** input feeds every edge and cost comparison.
- **No maker fee.** KXBTC15M is `fee_type: quadratic`, so resting limit orders pay no fee. Price ticks are 0.1¢ below 10¢ and above 90¢, and 1¢ in between (`tapered_deci_cent`).
- **Market discovery.** The page builds the current ticker from the close time and reads that single market, because the filtered listing lags at rollover (it returned a finalized market after 19:00). The next market exists early with `floor_strike: null` until it opens; the card shows "stamping…" until then.
- **Rules.** The market resolves Yes if the 60-s BRTI average before close is greater than or equal to the target (`strike_type: greater_or_equal`), with the value rounded to 2 decimals. `settlement_timer_seconds` is 1, and settlement landed about 6 s after close.
- **Kalshi's chart.** `GET /live_data/events/{event}` (type `crypto`) plots the rolling 60-s BRTI average over (t−60s, t]; it matched 3,598 points within 0.1¢ on average. In the hour checked it was on average $20 and at most $306 away from BRTI spot (during a $382 one-minute drop). The Kalshi card shows that chart value and its gap to BRTI.
- **Exchange status.** `GET /exchange/status` is polled every 30 s, and the card shows a banner when `trading_active` is false. Scheduled maintenance is Thursday 3–5 AM ET.

## Installable app and service worker

- `public/manifest.webmanifest` and the icons (`icon-192.png`, `icon-512.png`, 180-px `apple-touch-icon.png`) make the page installable. On iPhone: Safari → Share → Add to Home Screen. The app opens standalone with a translucent dark status bar, and the body padding uses the safe-area insets so content clears the notch and home bar.
- `public/pwa.js` registers `public/sw.js` as `/sw.js?v=<buildN>`, where `buildN` is the deploy run number reported by `/api/status`. Each deploy therefore installs a new worker with its own cache (`btcw-static-<buildN>`), and activating it deletes the older caches.
- The worker does not handle `/api/*` at all (no `respondWith`, nothing cached), so REST polls, `/api/status` and the `/api/ws` socket always go to the network. WebSocket connections never pass through a service worker.
- HTML is network-first; the cached copy is served only when the request fails (offline). Static files are served from the versioned cache.
- While a new worker is waiting, the page shows **Update available – tap to reload**. Tapping activates it and reloads once. `pwa.js` checks for a newer deploy on load, when the app returns to the foreground, and every 10 minutes while visible.

## iPhone resume and Keep screen on

- iOS freezes a backgrounded page and its sockets die. `public/lifecycle.js` runs on `visibilitychange` (to visible) and `pageshow` (back/forward cache restore): it reconnects every WebSocket that is not open (Coinbase, Kraken, Bitstamp, Crypto.com and `/api/ws`) at once, instead of waiting out the reconnect backoff or the 10-s watchdog, and runs the Kalshi and Polymarket polls immediately.
- For 5 s after a resume it re-checks every 250 ms, because iOS often reports a socket as open when the page wakes and delivers its close a moment later. A socket still open but silent 4 s after the resume is replaced as well. A connect attempt younger than 3 s is left to finish, and each feed is reconnected at most once per resume.
- The inline script exposes the hooks: `window.btcwFeeds`, one entry per socket loop with `ws`, `at` (created), `rx` (last message) and `kick()`, which cancels the pending retry (and the `/api/ws` watchdog) before connecting again, so a forced reconnect never leaves a second socket running; and `window.btcwPoll()`, which also clears the polls' busy flags in case a request from before the suspension never finished.
- **Keep screen on** (under the header) uses the Screen Wake Lock API. The setting is stored in the browser, and the lock is requested again whenever the page becomes visible, since the system releases it when the page is hidden. Green means held; amber means wanted but not held (page hidden, or the request was refused, with the reason shown next to the toggle); grey means off. The toggle is not shown where the API is missing. Safari supports it from iOS 16.4, and Home Screen apps from iOS 18.4.
