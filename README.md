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
