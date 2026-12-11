// btc-window backend: relays CF Benchmarks BRTI from Kalshi's authenticated WebSocket.
// Secrets: KALSHI_API_KEY_ID, KALSHI_PRIVATE_KEY (Ed25519 or RSA PEM).

const KALSHI_HOST = 'https://external-api-ws.kalshi.com';
const WS_PATH = '/trade-api/ws/v2';
const KEEP_MS = 60 * 60 * 1000;      // history kept for late joiners and volatility

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.pathname === '/api/kalshi') return kalshiProxy(url, env);
    if (url.pathname === '/api/pm') return pmProxy(url, env);
    if (url.pathname === '/api/pmbtc') return pmBtc(url, env);
    if (url.pathname === '/api/pmcheck') return pmCheck(url, env);
    if (url.pathname.startsWith('/api/')) {
      const stub = env.FEED2.get(env.FEED2.idFromName('brti'));
      const fwd = new Request(req); fwd.headers.set('x-build', env.BUILD || ''); fwd.headers.set('x-build-n', env.BUILD_N || '');
      return stub.fetch(fwd);
    }
    return env.ASSETS.fetch(req);
  },
  // every minute: keep the BRTI feed connected so history always covers the current window
  async scheduled(evt, env, ctx) {
    ctx.waitUntil(env.FEED2.get(env.FEED2.idFromName('brti')).fetch('https://feed/api/status', { headers: { 'x-build': env.BUILD || '', 'x-build-n': env.BUILD_N || '' } }));
  }
};

// ---------- Kalshi REST (read-only, allow-listed paths) ----------
const REST_BASE = 'https://external-api.kalshi.com';
let restKey = null;
const cache = new Map();           // 1-s cache per path, protects Kalshi rate limits
async function kalshiGet(env, path) {           // path like /trade-api/v2/markets?series_ticker=...
  if (!restKey) restKey = await loadKey(env.KALSHI_PRIVATE_KEY);
  const ts = String(Date.now()), bare = path.split('?')[0];
  const sig = await sign(restKey, ts + 'GET' + bare);
  const r = await fetch(REST_BASE + path, { headers: { 'KALSHI-ACCESS-KEY': env.KALSHI_API_KEY_ID, 'KALSHI-ACCESS-TIMESTAMP': ts, 'KALSHI-ACCESS-SIGNATURE': sig, accept: 'application/json' } });
  return { status: r.status, body: await r.text() };
}
// Error text for API responses: the message of an Error, never the stack or an arbitrary thrown value.
const errText = e => (e instanceof Error ? e.message : 'request failed');
async function kalshiProxy(url, env) {
  const p = url.searchParams.get('p') || '/trade-api/v2/markets?series_ticker=KXBTC15M&status=open';
  if (!/^\/trade-api\/v2\/(markets|series|events|cfbenchmarks|exchange|live_data)(\/|\?|$)/.test(p)) return new Response('{"error":"path not allowed"}', { status: 400, headers: { 'content-type': 'application/json' } });
  const hit = cache.get(p);
  if (hit && Date.now() - hit.at < 1000) return new Response(hit.body, { status: hit.status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
  try { const r = await kalshiGet(env, p); cache.set(p, { at: Date.now(), ...r }); return new Response(r.body, { status: r.status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } }); }
  catch (e) { return new Response(JSON.stringify({ error: errText(e) }), { status: 502, headers: { 'content-type': 'application/json' } }); }
}

// ---------- Polymarket US public gateway (read-only, allow-listed paths) ----------
const PM_GATEWAY = 'https://gateway.polymarket.us';
async function pmProxy(url, env) {
  const p = url.searchParams.get('p') || '/v1/markets?limit=5';
  if (!/^\/v1\/(markets?|events|series|search|price-history|asset-prices)(\/|\?|$)/.test(p)) return new Response('{"error":"path not allowed"}', { status: 400, headers: { 'content-type': 'application/json' } });
  const key = 'pm:' + p, hit = cache.get(key);
  if (hit && Date.now() - hit.at < 1000) return new Response(hit.body, { status: hit.status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
  try {
    const r = await fetch(PM_GATEWAY + p, { headers: { accept: 'application/json', 'user-agent': 'btc-window/1.0' } });
    const body = await r.text(); cache.set(key, { at: Date.now(), status: r.status, body });
    return new Response(body, { status: r.status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
  } catch (e) { return new Response(JSON.stringify({ error: errText(e) }), { status: 502, headers: { 'content-type': 'application/json' } }); }
}

// ---------- Polymarket US authenticated API (Ed25519 over ts + METHOD + path, no query) ----------
const PM_API = 'https://api.polymarket.us';
let pmKeyP = null;
function pmKey(env) {
  if (!pmKeyP) pmKeyP = (async () => {
    const raw = b64ToBytes(String(env.POLYMARKET_US_SECRET_KEY || '').trim());
    if (raw.length !== 32 && raw.length !== 64) throw new Error(`POLYMARKET_US_SECRET_KEY decodes to ${raw.length} bytes, expected 32 or 64`);
    const pk8 = Uint8Array.from([...[0x30,0x2e,0x02,0x01,0x00,0x30,0x05,0x06,0x03,0x2b,0x65,0x70,0x04,0x22,0x04,0x20], ...raw.slice(0, 32)]);
    return crypto.subtle.importKey('pkcs8', pk8, { name: 'Ed25519' }, false, ['sign']);
  })().catch(e => { pmKeyP = null; throw e; });
  return pmKeyP;
}
async function pmAuthGet(env, path) {
  const key = await pmKey(env), ts = String(Date.now()), bare = path.split('?')[0];
  const sig = await crypto.subtle.sign({ name: 'Ed25519' }, key, new TextEncoder().encode(ts + 'GET' + bare));
  return fetch(PM_API + path, { headers: { accept: 'application/json', 'X-PM-Access-Key': String(env.POLYMARKET_US_KEY_ID || '').trim(), 'X-PM-Timestamp': ts, 'X-PM-Signature': bytesToB64(sig) } });
}
// key check: reports only HTTP status per probe path (never account data, since this URL is public)
async function pmCheck(url, env) {
  const out = { keyIdSet: !!env.POLYMARKET_US_KEY_ID, secretSet: !!env.POLYMARKET_US_SECRET_KEY, probes: [] };
  try { await pmKey(env); out.keyImport = 'ok'; } catch (e) { out.keyImport = errText(e); }
  if (out.keyImport === 'ok') for (const p of ['/v1/account/balances']) {
    try { const r = await pmAuthGet(env, p); const t = await r.text(); out.probes.push({ path: p, status: r.status, error: r.ok ? undefined : t.slice(0, 200) }); }
    catch (e) { out.probes.push({ path: p, error: errText(e) }); }
  }
  return new Response(JSON.stringify(out, null, 1), { headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
}
// current BTC up/down window on Polymarket US: market terms + BBO + previous window, one call
const PM_H = { '5m': 300, '15m': 900, '1h': 3600 };
// Kalshi KXBTC15M ticker for a window closing at closeSec: close time in US Eastern, e.g. KXBTC15M-26DEC091330-30
const ET_FMT = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', year: '2-digit', month: 'short', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const kTicker = closeSec => { const p = Object.fromEntries(ET_FMT.formatToParts(new Date(closeSec * 1000)).map(x => [x.type, x.value])); return `KXBTC15M-${p.year}${p.month.toUpperCase()}${p.day}${p.hour}${p.minute}-${p.minute}`; };
const kCents = x => x == null || x === '' ? null : Math.round(parseFloat(x) * 1000) / 10;
const pmSlug = (h, t) => { const d = new Date(t * 1000), z = n => String(n).padStart(2, '0'); return `cpc-btc-updown-${h}-${d.getUTCFullYear()}-${z(d.getUTCMonth() + 1)}-${z(d.getUTCDate())}-${z(d.getUTCHours())}${z(d.getUTCMinutes())}z`; };
// gateway edge-caches GETs (incl. 404s) for 30 s; a unique query param forces a fresh read.
// ttl(j) lets settled/stamped data stay cached longer so only the BBO is polled hard.
async function pmJson(env, path, ttl = () => 1000) {
  const hit = cache.get('pmj:' + path);
  if (hit && Date.now() - hit.at < hit.ttl) return hit.j;
  let r = null, j = null;
  const bust = PM_GATEWAY + path + (path.includes('?') ? '&' : '?') + '_=' + Date.now();
  try { r = await fetch(bust, { headers: { accept: 'application/json', 'user-agent': 'btc-window/1.0' } }); } catch (e) {}
  if ((!r || r.status >= 500) && env.POLYMARKET_US_SECRET_KEY) { try { r = await pmAuthGet(env, path); } catch (e) {} }
  if (r) { try { j = await r.json(); } catch (e) {} if (!r.ok) j = { error: (j && (j.message || j.error)) || 'HTTP ' + r.status, status: r.status }; }
  else j = { error: 'network' };
  cache.set('pmj:' + path, { at: Date.now(), j, ttl: j && !j.error ? ttl(j) : 1000 }); return j;
}
async function pmBtc(url, env) {
  const h = PM_H[url.searchParams.get('h')] ? url.searchParams.get('h') : '15m', L = PM_H[h];
  const start = Math.floor(Date.now() / 1000 / L) * L, slug = pmSlug(h, start), prevSlug = pmSlug(h, start - L);
  const ptb = j => j.market && j.market.assetPriceTerms || {};
  const [m, b, pm] = await Promise.all([
    pmJson(env, '/v1/market/slug/' + slug, j => ptb(j).priceToBeat ? 20000 : 1000),
    pmJson(env, `/v1/markets/${slug}/bbo`),
    pmJson(env, '/v1/market/slug/' + prevSlug, j => ptb(j).settlementPrice ? 600000 : 3000)]);
  const v = x => x && x.value != null ? +x.value : null;
  const terms = mk => (mk && mk.market && mk.market.assetPriceTerms) || {};
  const t = terms(m), pt = terms(pm), md = (b && b.marketData) || {};
  const body = {
    h, slug, start, end: start + L,
    status: m && m.market ? m.market.status : null, error: m && m.error || null,
    priceToBeat: v(t.priceToBeat), fee: m && m.market ? m.market.feeCoefficient : null, tick: m && m.market ? m.market.orderPriceMinTickSize : null,
    bbo: b && b.marketData ? { bid: v(md.bestBid), ask: v(md.bestAsk), last: v(md.lastTradePx), bidShares: md.bidShares, askShares: md.askShares, state: md.state, ts: md.lastPriceSample && md.lastPriceSample.ts } : null,
    bboError: b && b.error || null,
    prev: pm && pm.market ? { slug: prevSlug, end: start, priceToBeat: v(pt.priceToBeat), settlement: v(pt.settlementPrice), status: pm.market.status } : null,
  };
  return new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
}

// ---------- signing ----------
function b64ToBytes(b64) { const s = atob(b64); const a = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) a[i] = s.charCodeAt(i); return a; }
function bytesToB64(buf) { const a = new Uint8Array(buf); let s = ''; for (const c of a) s += String.fromCharCode(c); return btoa(s); }
function derLen(n) { if (n < 128) return [n]; const out = []; while (n) { out.unshift(n & 255); n >>= 8; } return [0x80 | out.length, ...out]; }
function der(tag, bytes) { return Uint8Array.from([tag, ...derLen(bytes.length), ...bytes]); }
function wrapPkcs1(pkcs1) {        // PKCS#1 RSAPrivateKey -> PKCS#8 PrivateKeyInfo
  const version = Uint8Array.from([0x02, 0x01, 0x00]);
  const algId = Uint8Array.from([0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01, 0x05, 0x00]);
  return der(0x30, Uint8Array.from([...version, ...algId, ...der(0x04, pkcs1)]));
}
async function loadKey(pemRaw) {
  const pem = pemRaw.replace(/\\n/g, '\n');
  let derBytes = b64ToBytes(pem.replace(/-----[^-]+-----/g, '').replace(/\s+/g, ''));
  if (/BEGIN RSA PRIVATE KEY/.test(pem)) {
    derBytes = wrapPkcs1(derBytes);
    return { alg: 'RSA', key: await crypto.subtle.importKey('pkcs8', derBytes, { name: 'RSA-PSS', hash: 'SHA-256' }, false, ['sign']) };
  }
  try { return { alg: 'Ed25519', key: await crypto.subtle.importKey('pkcs8', derBytes, { name: 'Ed25519' }, false, ['sign']) }; }
  catch (e) { return { alg: 'RSA', key: await crypto.subtle.importKey('pkcs8', derBytes, { name: 'RSA-PSS', hash: 'SHA-256' }, false, ['sign']) }; }
}
async function sign(k, msg) {
  const data = new TextEncoder().encode(msg);
  const sig = k.alg === 'Ed25519' ? await crypto.subtle.sign({ name: 'Ed25519' }, k.key, data)
                                  : await crypto.subtle.sign({ name: 'RSA-PSS', saltLength: 32 }, k.key, data);
  return bytesToB64(sig);
}

// ---------- Durable Object ----------
export class FeedV2 {
  constructor(state, env) {
    this.state = state; this.sql = state.storage.sql;
    this.env = env; this.clients = new Set(); this.buf = []; this.up = null; this.connecting = false;
    this.sql.exec('CREATE TABLE IF NOT EXISTS ticks (t INTEGER PRIMARY KEY, v REAL, a REAL, q REAL)');
    const cut = Date.now() - KEEP_MS;
    this.buf = this.sql.exec('SELECT t, v, a, q FROM ticks WHERE t >= ? ORDER BY t', cut).toArray().map(r => ({ t: r.t, v: r.v, a: r.a, q: r.q }));
    this.lastPrune = 0;
    this.status = { connected: false, subscribed: false, error: null, keyAlg: null, lastTickAt: null, connects: 0 };
    this.idleTimer = null; this.retry = 1000;
    // Polymarket US markets stream: live BBO for current + next BTC up/down windows
    this.pmUp = null; this.pmConnecting = false; this.pmRetry = 1000; this.pmSub = null; this.pmBbo = {};
    this.pmSt = { connected: false, error: null, connects: 0, msgs: 0, lastMsgAt: null, lastBboAt: null, slugs: [] };
    // Kalshi ticker channel (best bid/ask, 1-s flush) on the same Kalshi socket as BRTI
    this.kSid = null; this.kPending = false; this.kSubs = new Set(); this.kBbo = {}; this.kCmd = 101;
    this.kSt = { sid: null, error: null, markets: [], lastAt: null, msgs: 0 };
  }

  json(o, code = 200) { return new Response(JSON.stringify(o), { status: code, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } }); }

  async fetch(req) {
    const url = new URL(req.url);
    // restart on new code only when a NEWER deploy forwarded this request. During a rollout old and new Worker
    // copies both forward; comparing the run number (not just "different SHA") stops the object restart-flapping.
    const n = +req.headers.get('x-build-n') || 0, own = +this.env.BUILD_N || 0;
    if (n > own) { this.state.abort('new build #' + n); }
    if (url.pathname === '/api/status') {
      this.touch(); this.ensureUp();
      for (let i = 0; i < 30 && !this.buf.length && !this.status.error; i++) await new Promise(r => setTimeout(r, 200));
      this.pmEnsure();
      return this.json({ ...this.status, build: this.env.BUILD || null, buildN: +this.env.BUILD_N || null, clients: this.clients.size, history: this.buf.length, last: this.buf[this.buf.length - 1] || null, pm: { ...this.pmSt, bbo: Object.values(this.pmBbo) }, kalshiTicker: { ...this.kSt, bbo: Object.values(this.kBbo) } });
    }
    if (url.pathname === '/api/ws') {
      if (req.headers.get('Upgrade') !== 'websocket') return this.json({ error: 'expected websocket' }, 426);
      const pair = new WebSocketPair(); const [client, server] = Object.values(pair);
      server.accept(); this.clients.add(server);
      server.send(JSON.stringify({ type: 'hist', d: this.buf.map(r => [r.t, r.v]), last: this.buf[this.buf.length - 1] || null, status: this.status }));
      server.send(JSON.stringify({ type: 'pmAll', d: Object.values(this.pmBbo), st: this.pmSt }));
      server.send(JSON.stringify({ type: 'kAll', d: Object.values(this.kBbo), st: this.kSt }));
      const drop = () => { this.clients.delete(server); this.touch(); };
      server.addEventListener('close', drop); server.addEventListener('error', drop);
      this.touch(); this.ensureUp(); this.pmEnsure();
      return new Response(null, { status: 101, webSocket: client });
    }
    return this.json({ error: 'not found' }, 404);
  }

  touch() {                          // keep a 20-s alarm chain running so the object stays loaded
    this.state.storage.getAlarm().then(a => { if (!a) this.state.storage.setAlarm(Date.now() + 10000); });
  }

  async backfill(force = false) {    // fill gaps from CF Benchmarks' last hour of 1-s values (REST passthrough)
    const now = Date.now();
    if (!force && now - (this.lastBackfill || 0) < 60000) return;
    this.lastBackfill = now;
    try {
      const r = await kalshiGet(this.env, '/trade-api/v2/cfbenchmarks/values?id=BRTI');
      if (r.status !== 200) throw new Error('HTTP ' + r.status + ' ' + r.body.slice(0, 120));
      const pts = (JSON.parse(r.body).data?.payload || []).map(x => ({ t: +x.time, v: +x.value })).filter(x => isFinite(x.t) && isFinite(x.v));
      const have = new Set(this.buf.map(x => x.t)); const add = pts.filter(x => !have.has(x.t) && x.t >= now - KEEP_MS);
      if (add.length) {
        for (const x of add) { x.a = null; x.q = null; try { this.sql.exec('INSERT OR IGNORE INTO ticks (t, v, a, q) VALUES (?, ?, ?, NULL)', x.t, x.v, null); } catch (e) {} }
        this.buf = this.buf.concat(add).sort((a, b) => a.t - b.t);
        this.broadcast({ type: 'hist', d: add.map(x => [x.t, x.v]) });
      }
      this.status.backfilled = (this.status.backfilled || 0) + add.length; this.status.backfillError = null;
    } catch (e) { this.status.backfillError = errText(e); }
  }

  hasGap() {                         // any hole > 2 s in the kept window, or history shorter than an hour
    const b = this.buf; if (!b.length) return true;
    if (b[0].t > Date.now() - KEEP_MS + 120000) return true;
    for (let i = 1; i < b.length; i++) if (b[i].t - b[i - 1].t > 2000) return true;
    return false;
  }

  async alarm() {                    // watchdog: reconnect if ticks stall for 6 s
    if (this.up && this.status.lastTickAt && Date.now() - this.status.lastTickAt > 6000) {
      this.status.stalls = (this.status.stalls || 0) + 1;
      const ws = this.up; this.up = null; this.status.connected = false;
      try { ws.close(1000, 'stalled') } catch (e) {}
    }
    await this.ensureUp();
    if (this.pmUp && this.pmSt.lastMsgAt && Date.now() - this.pmSt.lastMsgAt > 60000) {   // PM stream silent (no heartbeat) for 60 s
      this.pmSt.stalls = (this.pmSt.stalls || 0) + 1;
      const ws = this.pmUp; this.pmUp = null; this.pmSub = null; this.pmSt.connected = false;
      try { ws.close(1000, 'stalled') } catch (e) {}
    }
    await this.pmEnsure();
    this.kResub();
    if (this.hasGap()) await this.backfill();
    await this.state.storage.setAlarm(Date.now() + 10000);
  }

  broadcast(o) { const s = JSON.stringify(o); for (const c of this.clients) { try { c.send(s) } catch (e) { this.clients.delete(c) } } }

  async ensureUp() {
    if (this.up || this.connecting) return;
    this.connecting = true;
    try {
      const id = this.env.KALSHI_API_KEY_ID, pem = this.env.KALSHI_PRIVATE_KEY;
      if (!id || !pem) throw new Error('missing KALSHI_API_KEY_ID or KALSHI_PRIVATE_KEY secret');
      if (!this.key) { this.key = await loadKey(pem); this.status.keyAlg = this.key.alg; }
      const ts = String(Date.now());
      const sig = await sign(this.key, ts + 'GET' + WS_PATH);
      const resp = await fetch(KALSHI_HOST + WS_PATH, { headers: { Upgrade: 'websocket', 'KALSHI-ACCESS-KEY': id, 'KALSHI-ACCESS-TIMESTAMP': ts, 'KALSHI-ACCESS-SIGNATURE': sig } });
      const ws = resp.webSocket;
      if (!ws) throw new Error(`upgrade refused: HTTP ${resp.status} ${(await resp.text()).slice(0, 300)}`);
      ws.accept(); this.up = ws; this.status.connected = true; this.status.error = null; this.status.connects++; this.retry = 1000;
      ws.send(JSON.stringify({ id: 1, cmd: 'subscribe', params: { channels: ['cfbenchmarks_value'], index_ids: ['BRTI'] } }));
      this.kSid = null; this.kPending = false; this.kSubs = new Set(); this.kCmd = 101; this.kResub();
      ws.addEventListener('message', e => this.onMsg(e.data));
      const gone = () => {
        if (this.up !== ws) return;
        this.up = null; this.status.connected = false; this.status.subscribed = false;
        this.kSid = null; this.kPending = false; this.kSubs = new Set(); this.kSt.sid = null;
        this.broadcast({ type: 'status', status: this.status });
        setTimeout(() => this.ensureUp(), this.retry), this.retry = Math.min(this.retry * 2, 30000);
      };
      ws.addEventListener('close', gone); ws.addEventListener('error', gone);
    } catch (e) {
      this.status.error = String(e && e.message || e);
      this.broadcast({ type: 'status', status: this.status });
      setTimeout(() => this.ensureUp(), this.retry), this.retry = Math.min(this.retry * 2, 30000);
    } finally { this.connecting = false; }
  }

  pmSlugs() {                        // current and next window for each horizon, so a rollover is already streaming
    const now = Date.now() / 1000, out = [];
    for (const [h, L] of Object.entries(PM_H)) { const st = Math.floor(now / L) * L; out.push(pmSlug(h, st), pmSlug(h, st + L)); }
    return out;
  }

  pmStatus() { this.broadcast({ type: 'pmst', st: this.pmSt }); }

  async pmEnsure() {
    if (!this.env.POLYMARKET_US_KEY_ID || !this.env.POLYMARKET_US_SECRET_KEY) { this.pmSt.error = 'missing POLYMARKET_US_* secrets'; return; }
    if (this.pmUp) { this.pmResub(); return; }
    if (this.pmConnecting) return;
    this.pmConnecting = true;
    try {
      const key = await pmKey(this.env), ts = String(Date.now()), path = '/v1/ws/markets';
      const sig = await crypto.subtle.sign({ name: 'Ed25519' }, key, new TextEncoder().encode(ts + 'GET' + path));
      const resp = await fetch(PM_API + path, { headers: { Upgrade: 'websocket', 'X-PM-Access-Key': String(this.env.POLYMARKET_US_KEY_ID).trim(), 'X-PM-Timestamp': ts, 'X-PM-Signature': bytesToB64(sig) } });
      const ws = resp.webSocket;
      if (!ws) throw new Error(`upgrade refused: HTTP ${resp.status} ${(await resp.text()).slice(0, 300)}`);
      ws.accept(); this.pmUp = ws; this.pmSub = null; this.pmRetry = 1000;
      Object.assign(this.pmSt, { connected: true, error: null, lastMsgAt: Date.now() }); this.pmSt.connects++;
      ws.addEventListener('message', e => this.pmMsg(e.data));
      const gone = ev => {
        if (this.pmUp !== ws) return;
        this.pmUp = null; this.pmSub = null; this.pmSt.connected = false;
        this.pmSt.closed = ev && ev.code ? `${ev.code} ${ev.reason || ''}`.trim() : 'error';
        this.pmStatus();
        setTimeout(() => this.pmEnsure(), this.pmRetry); this.pmRetry = Math.min(this.pmRetry * 2, 60000);
      };
      ws.addEventListener('close', gone); ws.addEventListener('error', gone);
      this.pmResub(); this.pmStatus();
    } catch (e) {
      this.pmSt.error = String(e && e.message || e); this.pmStatus();
      setTimeout(() => this.pmEnsure(), this.pmRetry); this.pmRetry = Math.min(this.pmRetry * 2, 60000);
    } finally { this.pmConnecting = false; }
  }

  pmResub() {                        // one subscription per slug: a slug may only be subscribed once per connection
    const want = new Set(this.pmSlugs()), subs = this.pmSub ||= new Map();
    for (const [slug, id] of subs) if (!want.has(slug)) {
      try { this.pmUp.send(JSON.stringify({ unsubscribe: { request_id: id } })); } catch (e) {}
      subs.delete(slug); delete this.pmBbo[slug];
    }
    for (const slug of want) if (!subs.has(slug)) {
      const id = 'bbo-' + slug;
      try { this.pmUp.send(JSON.stringify({ subscribe: { request_id: id, subscription_type: 2, market_slugs: [slug] } })); subs.set(slug, id); }
      catch (e) { this.pmSt.error = 'subscribe: ' + (e.message || e); }
    }
    this.pmSt.slugs = [...subs.keys()];
  }

  pmMsg(raw) {
    let m; try { m = JSON.parse(typeof raw === 'string' ? raw : new TextDecoder().decode(raw)); } catch (e) { return; }
    this.pmSt.lastMsgAt = Date.now(); this.pmSt.msgs++;
    if (m.heartbeat) return;
    if (m.error) {                   // failed subscribe (e.g. window not listed yet): forget it so the next alarm retries
      const id = m.request_id || m.requestId || '';
      if (id.startsWith('bbo-') && this.pmSub) this.pmSub.delete(id.slice(4));
      this.pmSt.error = 'polymarket: ' + (typeof m.error === 'string' ? m.error : JSON.stringify(m.error)) + (id ? ` (${id})` : '');
      this.pmStatus(); return;
    }
    const d = m.marketDataLite || m.market_data_lite;
    if (!d) { if (!this.pmSt.other) this.pmSt.other = JSON.stringify(m).slice(0, 400); return; }
    if (!this.pmSt.sample) this.pmSt.sample = JSON.stringify(m).slice(0, 600);
    const g = (a, b) => d[a] !== undefined ? d[a] : d[b];
    const num = x => x == null ? null : typeof x === 'object' ? (x.value != null ? +x.value : null) : +x;
    const slug = g('marketSlug', 'market_slug'); if (!slug) return;
    const rec = { slug, bid: num(g('bestBid', 'best_bid')), ask: num(g('bestAsk', 'best_ask')), last: num(g('lastTradePx', 'last_trade_px')),
      bidDepth: g('bidDepth', 'bid_depth') ?? null, askDepth: g('askDepth', 'ask_depth') ?? null, t: Date.now() };
    this.pmBbo[slug] = rec; this.pmSt.lastBboAt = rec.t; this.pmSt.error = null;
    (this.pmDirty ||= new Set()).add(slug);
    if (!this.pmFlush) this.pmFlush = setTimeout(() => {   // stream runs ~30 msg/s; push changed slugs to browsers 4x/s
      this.pmFlush = null; const d = [...this.pmDirty].map(k => this.pmBbo[k]).filter(Boolean); this.pmDirty.clear();
      if (d.length) this.broadcast({ type: 'pmBatch', d });
    }, 250);
  }

  kResub() {                         // ticker subscription for the current and next KXBTC15M windows
    if (!this.up) return;
    const L = 900, close = (Math.floor(Date.now() / 1000 / L) + 1) * L, want = [kTicker(close), kTicker(close + L)];
    try {
      if (this.kSid == null) {
        if (this.kPending) return;
        this.up.send(JSON.stringify({ id: this.kCmd++, cmd: 'subscribe', params: { channels: ['ticker'], market_tickers: want, send_initial_snapshot: true } }));
        this.kPending = true; this.kSubs = new Set(want);
      } else {
        const add = want.filter(t => !this.kSubs.has(t)), del = [...this.kSubs].filter(t => !want.includes(t));
        // add before delete: removing a filter's last market would switch the subscription to ALL markets
        if (add.length) this.up.send(JSON.stringify({ id: this.kCmd++, cmd: 'update_subscription', params: { sid: this.kSid, market_tickers: add, action: 'add_markets', send_initial_snapshot: true } }));
        if (del.length) this.up.send(JSON.stringify({ id: this.kCmd++, cmd: 'update_subscription', params: { sid: this.kSid, market_tickers: del, action: 'delete_markets' } }));
        for (const t of add) this.kSubs.add(t);
        for (const t of del) { this.kSubs.delete(t); delete this.kBbo[t]; }
      }
    } catch (e) { this.kSt.error = 'subscribe: ' + (e.message || e); }
    this.kSt.markets = [...this.kSubs];
  }

  onMsg(raw) {
    let m; try { m = JSON.parse(typeof raw === 'string' ? raw : new TextDecoder().decode(raw)); } catch (e) { return; }
    if (m.type === 'ticker' && m.msg) {
      const t = m.msg, rec = { ticker: t.market_ticker, yb: kCents(t.yes_bid_dollars), ya: kCents(t.yes_ask_dollars),
        ybs: t.yes_bid_size_fp != null ? +t.yes_bid_size_fp : null, yas: t.yes_ask_size_fp != null ? +t.yes_ask_size_fp : null,
        last: kCents(t.price_dollars), ts: t.ts_ms || null, t: Date.now() };
      if (!rec.ticker) return;
      this.kBbo[rec.ticker] = rec; this.kSt.lastAt = rec.t; this.kSt.msgs++; this.kSt.error = null;
      this.broadcast({ type: 'k', ...rec }); return;
    }
    if (m.type === 'subscribed' && m.msg && m.msg.channel === 'ticker') { this.kSid = m.msg.sid; this.kSt.sid = m.msg.sid; this.kPending = false; return; }
    if (m.type === 'ok') return;
    if (m.type === 'error' && m.id >= 101) {       // ticker command failed: start the ticker subscription over on the next alarm
      this.kSt.error = JSON.stringify(m.msg);
      if (this.kSid == null) { this.kPending = false; this.kSubs = new Set(); }
      return;
    }
    if (m.type === 'subscribed') { this.status.subscribed = true; this.broadcast({ type: 'status', status: this.status }); return; }
    if (m.type === 'error') { this.status.error = 'kalshi: ' + JSON.stringify(m.msg); this.broadcast({ type: 'status', status: this.status }); return; }
    if (m.type !== 'cfbenchmarks_value' || !m.msg || m.msg.index_id !== 'BRTI') return;
    let d; try { d = JSON.parse(m.msg.data); } catch (e) { return; }
    const rec = { t: +d.time, v: +d.value,
      a: m.msg.avg_60s_data ? +m.msg.avg_60s_data.value : null,
      q: m.msg.last_60s_windowed_average_15min ? +m.msg.last_60s_windowed_average_15min.value : null };
    if (!isFinite(rec.t) || !isFinite(rec.v)) return;
    const last = this.buf[this.buf.length - 1];
    if (last && rec.t <= last.t) return;
    this.buf.push(rec); this.status.lastTickAt = Date.now();
    const cut = rec.t - KEEP_MS; while (this.buf.length && this.buf[0].t < cut) this.buf.shift();
    try {
      this.sql.exec('INSERT OR REPLACE INTO ticks (t, v, a, q) VALUES (?, ?, ?, ?)', rec.t, rec.v, rec.a, rec.q);
      if (rec.t - this.lastPrune > 60000) { this.sql.exec('DELETE FROM ticks WHERE t < ?', cut); this.lastPrune = rec.t; }
    } catch (e) { this.status.error = 'storage: ' + e.message; }
    this.broadcast({ type: 'v', ...rec });
  }
}
