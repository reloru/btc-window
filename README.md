# btc-window

Single-page web app for 5/15/60-minute Bitcoin prediction windows (DraftKings / Kalshi style).

- Builds a live index estimate from the median of Coinbase, Kraken, Bitstamp and Crypto.com mid prices (all CF Benchmarks BRTI constituent exchanges), streamed in the browser over public WebSockets.
- In the final minute, projects the settlement value as the 60-second average and shows P(Above) and fair prices against a target you enter.
- Shows Crypto.com's gap from the estimate, to compare against the DraftKings "Live Price".
- Calibration box: enter (BRTI − estimate) read from cfbenchmarks.com.

The estimate is not BRTI itself.

Deploy: pushes to `main` deploy via `.github/workflows/deploy.yml` (wrangler, static assets in `public/`), using the `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` repo secrets.
