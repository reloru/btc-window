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
    if (url.pathname.startsWith('/api/')) {
      const stub = env.FEED2.get(env.FEED2.idFromName('brti'));
      const fwd = new Request(req); fwd.headers.set('x-build', env.BUILD || '');
      return stub.fetch(fwd);
    }
    return env.ASSETS.fetch(req);
  },
  // every minute: keep the BRTI feed connected so history always covers the current window
  async scheduled(evt, env, ctx) {
    ctx.waitUntil(env.FEED2.get(env.FEED2.idFromName('brti')).fetch('https://feed/api/status', { headers: { 'x-build': env.BUILD || '' } }));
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
async function kalshiProxy(url, env) {
  const p = url.searchParams.get('p') || '/trade-api/v2/markets?series_ticker=KXBTC15M&status=open';
  if (!/^\/trade-api\/v2\/(markets|series|events|cfbenchmarks)(\/|\?|$)/.test(p)) return new Response('{"error":"path not allowed"}', { status: 400, headers: { 'content-type': 'application/json' } });
  const hit = cache.get(p);
  if (hit && Date.now() - hit.at < 1000) return new Response(hit.body, { status: hit.status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
  try { const r = await kalshiGet(env, p); cache.set(p, { at: Date.now(), ...r }); return new Response(r.body, { status: r.status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } }); }
  catch (e) { return new Response(JSON.stringify({ error: String(e.message || e) }), { status: 502, headers: { 'content-type': 'application/json' } }); }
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
  } catch (e) { return new Response(JSON.stringify({ error: String(e.message || e) }), { status: 502, headers: { 'content-type': 'application/json' } }); }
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
  }

  json(o, code = 200) { return new Response(JSON.stringify(o), { status: code, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } }); }

  async fetch(req) {
    const url = new URL(req.url);
    const b = req.headers.get('x-build');           // a newer deploy forwarded this request: restart on the new code
    if (b && this.env.BUILD && b !== this.env.BUILD) { this.state.abort('new build ' + b); }
    if (url.pathname === '/api/status') {
      this.touch(); this.ensureUp();
      for (let i = 0; i < 30 && !this.buf.length && !this.status.error; i++) await new Promise(r => setTimeout(r, 200));
      return this.json({ ...this.status, build: this.env.BUILD || null, clients: this.clients.size, history: this.buf.length, last: this.buf[this.buf.length - 1] || null });
    }
    if (url.pathname === '/api/ws') {
      if (req.headers.get('Upgrade') !== 'websocket') return this.json({ error: 'expected websocket' }, 426);
      const pair = new WebSocketPair(); const [client, server] = Object.values(pair);
      server.accept(); this.clients.add(server);
      server.send(JSON.stringify({ type: 'hist', d: this.buf.map(r => [r.t, r.v]), last: this.buf[this.buf.length - 1] || null, status: this.status }));
      const drop = () => { this.clients.delete(server); this.touch(); };
      server.addEventListener('close', drop); server.addEventListener('error', drop);
      this.touch(); this.ensureUp();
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
    } catch (e) { this.status.backfillError = String(e.message || e); }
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
      ws.addEventListener('message', e => this.onMsg(e.data));
      const gone = () => {
        if (this.up !== ws) return;
        this.up = null; this.status.connected = false; this.status.subscribed = false;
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

  onMsg(raw) {
    let m; try { m = JSON.parse(typeof raw === 'string' ? raw : new TextDecoder().decode(raw)); } catch (e) { return; }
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
