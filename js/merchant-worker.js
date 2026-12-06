// =====================================================================================================
// VYQILPAY MERCHANT SERVICE (its own Cloudflare Worker, separate from the payments/sponsor worker)
// Merchants, payment requests, API keys, webhooks, on-chain verification, statements.
// It NEVER holds funds or keys. It only reads the Solana chain and remembers who asked to be paid.
//
//  Public (no sign-in):
//    GET  /m/pub?u=name.biz     merchant name + verified badge (for the "pay a business" page)
//    GET  /m/r?id=...           one payment request (safe fields) + its verified status
//    POST /m/open               { u, amount }  customer-entered amount for a permanent QR
//    POST /m/r/report           { id, signature }  the customer app tells us which transaction it sent
//  Merchant (Firebase sign-in OR an API key "vqk_live_..."):
//    GET  /m/me   POST /m/profile   POST /m/challenge   POST /m/verify   POST /m/settings
//    POST /m/request   POST /m/cancel   GET /m/list   GET /m/statement?month=YYYY-MM
//    POST /m/webhook   POST /m/apikey   POST /m/apikey/revoke
//  Settings (Cloudflare dashboard): ALLOWED_ORIGIN, FIREBASE_PROJECT_ID, SOLANA_RPC (secret), SITE_URL,
//    and a Durable Object binding named MHUB to class MerchantHub (SQLite).
// =====================================================================================================

export const FEE_WALLET = 'HeGjhmZESYB17wcErsq82GcrAhwKyzQL8SZEqd8D6uQV';
export const MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
export const FEE_BPS = 200n;                    // 2%, paid by the merchant out of the gross amount
const MAX_STARTUP = 2000000n;                   // one-time USDC account opening cost allowed on top of the 2% ($2)
const MIN_CENTS = 50, MAX_CENTS = 10000000;     // $0.50 .. $100,000.00
const EXPIRE_MIN = 15, EXPIRE_MAX = 1440;
const HANDLE = /^[a-z0-9_]{3,24}\.biz$/;        // business handles always end in .biz; personal usernames can never contain a dot

// ---------------------------------------------------------------- small helpers
const B58A = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
export function b58enc(u8) { let n = 0n; for (let i = 0; i < u8.length; i++) n = (n << 8n) | BigInt(u8[i]); let s = ''; while (n > 0n) { s = B58A[Number(n % 58n)] + s; n /= 58n; } let z = 0; while (z < u8.length && u8[z] === 0) z++; return '1'.repeat(z) + s; }
export function b58dec(str) { let n = 0n; for (let i = 0; i < str.length; i++) { const v = B58A.indexOf(str[i]); if (v < 0) throw new Error('bad-base58'); n = n * 58n + BigInt(v); } const out = []; while (n > 0n) { out.unshift(Number(n & 255n)); n >>= 8n; } let z = 0; while (z < str.length && str[z] === '1') z++; return Uint8Array.from(new Array(z).fill(0).concat(out)); }
function b64dec(s) { const bin = atob(s), o = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) o[i] = bin.charCodeAt(i); return o; }
function d64(s) { s = s.replace(/-/g, '+').replace(/_/g, '/'); while (s.length % 4) s += '='; return b64dec(s); }
const hex = (u8) => Array.from(u8).map((b) => b.toString(16).padStart(2, '0')).join('');
async function sha256hex(s) { return hex(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)))); }
export async function hmacHex(secret, msg) { const k = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']); return hex(new Uint8Array(await crypto.subtle.sign('HMAC', k, new TextEncoder().encode(msg)))); }
function rand(n) { return crypto.getRandomValues(new Uint8Array(n)); }
const rid = () => hex(rand(12));                          // request id, 96 bits, unguessable
const clean = (s, n) => String(s == null ? '' : s).replace(/[\u0000-\u001f\u007f<>]/g, '').trim().slice(0, n);
const now = () => Date.now();

// "12.50" -> 1250 cents. Whole dollars or up to 2 decimals only.
export function parseCents(v) {
  const s = String(v == null ? '' : v).trim();
  if (!/^\d{1,9}(\.\d{1,2})?$/.test(s)) return null;
  const c = Math.round(parseFloat(s) * 100);
  return c >= MIN_CENTS && c <= MAX_CENTS ? c : null;
}
// The fee is worked out from the GROSS amount and never added on top. USDC has 6 decimals; 1 cent = 10000 units.
export function split(grossUnits) {
  const g = BigInt(grossUnits), fee = (g * FEE_BPS + 9999n) / 10000n;
  return { gross: g, fee: fee, net: g - fee };
}

// ---------------------------------------------------------------- reading the chain
// Pure check: does this parsed Solana transaction really pay this request? No trust in anything the browser says.
export function verifyTx(tx, o) {
  if (!tx || !tx.meta) return { ok: false, error: 'not-found' };
  if (tx.meta.err) return { ok: false, error: 'failed' };
  const msg = tx.transaction && tx.transaction.message; if (!msg) return { ok: false, error: 'bad-tx' };
  const keys = (msg.accountKeys || []).map((k) => (typeof k === 'string' ? k : k.pubkey));
  if (keys.indexOf(o.ref) < 0) return { ok: false, error: 'no-reference' };
  const delta = {};
  const add = (arr, sign) => (arr || []).forEach((b) => { if (b.mint !== o.mint || !b.owner) return; delta[b.owner] = (delta[b.owner] || 0n) + sign * BigInt(b.uiTokenAmount.amount); });
  add(tx.meta.postTokenBalances, 1n); add(tx.meta.preTokenBalances, -1n);
  const R = delta[o.merchantWallet] || 0n, F = delta[FEE_WALLET] || 0n, gross = BigInt(o.gross);
  if (R <= 0n) return { ok: false, error: 'merchant-not-paid' };
  if (R + F !== gross) return { ok: false, error: 'wrong-amount' };            // the customer's wallet must lose exactly the gross amount
  const need = (gross * FEE_BPS + 9999n) / 10000n;
  if (F < need || F > need + MAX_STARTUP) return { ok: false, error: 'wrong-fee' };
  let payer = ''; Object.keys(delta).forEach((k) => { if (delta[k] < 0n && delta[k] === -gross) payer = k; });
  if (!payer) return { ok: false, error: 'wrong-payer' };
  return { ok: true, payer: payer, merchantUnits: R, feeUnits: F, startupUnits: F - need };
}

async function rpc(env, method, params) {
  const r = await fetch(env.SOLANA_RPC, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: method, params: params }) });
  const j = await r.json(); if (j.error) throw new Error(j.error.message || 'rpc'); return j.result;
}

// ---------------------------------------------------------------- Firebase sign-in check (same method as the payments worker)
let jwks = null, jwksAt = 0;
async function jwk(kid) {
  if (!jwks || now() - jwksAt > 3600000) { const r = await fetch('https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com', { cf: { cacheTtl: 3600, cacheEverything: true } }); if (!r.ok) throw new Error('keys'); jwks = (await r.json()).keys || []; jwksAt = now(); }
  return jwks.filter((k) => k.kid === kid)[0];
}
async function firebaseUser(token, env) {
  const p = String(token).split('.'); if (p.length !== 3) return null;
  let head, c; try { head = JSON.parse(new TextDecoder().decode(d64(p[0]))); c = JSON.parse(new TextDecoder().decode(d64(p[1]))); } catch (e) { return null; }
  const t = Math.floor(now() / 1000), pid = env.FIREBASE_PROJECT_ID;
  if (head.alg !== 'RS256' || !head.kid || c.aud !== pid || c.iss !== 'https://securetoken.google.com/' + pid || !c.sub || c.exp < t || c.iat > t + 300) return null;
  const k = await jwk(head.kid); if (!k) return null;
  const key = await crypto.subtle.importKey('jwk', k, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
  const ok = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, d64(p[2]), new TextEncoder().encode(p[0] + '.' + p[1]));
  return ok ? { uid: c.sub, email: String(c.email || '').toLowerCase(), verified: c.email_verified === true } : null;
}
async function edVerify(pubB58, msg, sig) {
  try {
    const raw = b58dec(pubB58); if (raw.length !== 32) return false;
    let k; try { k = await crypto.subtle.importKey('raw', raw, { name: 'Ed25519' }, false, ['verify']); return await crypto.subtle.verify({ name: 'Ed25519' }, k, sig, msg); }
    catch (e) { k = await crypto.subtle.importKey('raw', raw, { name: 'NODE-ED25519', namedCurve: 'NODE-ED25519' }, false, ['verify']); return await crypto.subtle.verify('NODE-ED25519', k, sig, msg); }
  } catch (e) { return false; }
}

// ---------------------------------------------------------------- web front door
function origins(env) { return String(env.ALLOWED_ORIGIN || '').split(',').map((x) => x.trim()).filter(Boolean); }
function cors(env, origin) { const ok = origins(env).indexOf(origin) >= 0; return { 'Access-Control-Allow-Origin': ok ? origin : (origins(env)[0] || ''), 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type, Authorization', 'Vary': 'Origin' }; }
function reply(env, origin, obj, status, extra) { return new Response(typeof obj === 'string' ? obj : JSON.stringify(obj), { status: status || 200, headers: Object.assign({ 'Content-Type': typeof obj === 'string' ? 'text/csv; charset=utf-8' : 'application/json', 'Cache-Control': 'no-store' }, cors(env, origin), extra || {}) }); }

const AUTH_PATHS = ['/m/me', '/m/profile', '/m/challenge', '/m/verify', '/m/settings', '/m/request', '/m/cancel', '/m/list', '/m/statement', '/m/webhook', '/m/apikey', '/m/apikey/revoke'];
const API_KEY_OK = ['/m/me', '/m/request', '/m/cancel', '/m/list', '/m/statement'];   // an API key can create and read requests, never change the wallet or settings

export default {
  async fetch(req, env) {
    const origin = req.headers.get('Origin') || '';
    const url = new URL(req.url), path = url.pathname;
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors(env, origin) });
    if (path === '/' || path === '/health') return reply(env, origin, { ok: true, service: 'vyqil-merchant' });
    const hub = env.MHUB.get(env.MHUB.idFromName('main'));
    const call = async (op, args) => { const r = await hub.fetch('https://hub/op', { method: 'POST', body: JSON.stringify({ op: op, a: args }) }); return { status: r.status, body: await r.json() }; };
    const out = (r) => reply(env, origin, r.body, r.status);
    // Browsers must come from our own site. Server-to-server API-key calls send no Origin header.
    const browser = !!origin; if (browser && origins(env).indexOf(origin) < 0) return reply(env, origin, { error: 'origin-not-allowed' }, 403);
    const ip = req.headers.get('CF-Connecting-IP') || 'x';
    try {
      if (req.method === 'GET' && path === '/m/pub') return out(await call('pub', { u: clean(url.searchParams.get('u'), 40).toLowerCase() }));
      if (req.method === 'GET' && path === '/m/r') return out(await call('get', { id: clean(url.searchParams.get('id'), 40), env: envPick(env) }));
      if (req.method === 'POST' && (path === '/m/open' || path === '/m/r/report')) {
        let b; try { b = await req.json(); } catch (e) { return reply(env, origin, { error: 'bad-json' }, 400); }
        if (path === '/m/open') return out(await call('open', { u: clean(b.u, 40).toLowerCase(), amount: b.amount, ip: ip, site: env.SITE_URL }));
        return out(await call('report', { id: clean(b.id, 40), signature: clean(b.signature, 100), env: envPick(env), ip: ip }));
      }
      if (AUTH_PATHS.indexOf(path) < 0) return reply(env, origin, { error: 'not-found' }, 404);
      const tok = (req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
      let uid = null, viaKey = false;
      if (/^vqk_(live|test)_[A-Za-z0-9]{20,}$/.test(tok)) {
        if (API_KEY_OK.indexOf(path) < 0) return reply(env, origin, { error: 'key-not-allowed', detail: 'API keys cannot change settings.' }, 403);
        const k = await call('keyUid', { hash: await sha256hex(tok) }); if (!k.body.uid) return reply(env, origin, { error: 'bad-key' }, 401); uid = k.body.uid; viaKey = true;
      } else { const u = await firebaseUser(tok, env); if (!u) return reply(env, origin, { error: 'signin', detail: 'Please sign in again.' }, 401); if (!u.verified) return reply(env, origin, { error: 'verify-email', detail: 'Please verify your email first.' }, 403); uid = u.uid; }
      let b = {}; if (req.method === 'POST') { try { b = await req.json(); } catch (e) { return reply(env, origin, { error: 'bad-json' }, 400); } }
      const a = Object.assign({}, b, { uid: uid, viaKey: viaKey, site: env.SITE_URL, env: envPick(env), month: url.searchParams.get('month') || '', ip: ip });
      const op = path.slice(3).replace('/', '_');
      const r = await call(op, a);
      if (path === '/m/statement' && r.status === 200) return reply(env, origin, r.body.csv, 200, { 'Content-Disposition': 'attachment; filename="vyqilpay-' + (a.month || 'all') + '.csv"' });
      return out(r);
    } catch (e) { return reply(env, origin, { error: 'busy', detail: 'Something went wrong. Please try again.' }, 502); }
  }
};
function envPick(env) { return { SOLANA_RPC: env.SOLANA_RPC || '' }; }

// ---------------------------------------------------------------- all data and rules live here
export class MerchantHub {
  constructor(state, env) {
    this.state = state; this.env = env; this.sql = state.storage.sql;
    this.sql.exec('CREATE TABLE IF NOT EXISTS merchants (uid TEXT PRIMARY KEY, name TEXT, handle TEXT UNIQUE, wallet TEXT, verified INTEGER DEFAULT 0, threshold TEXT DEFAULT \'confirmed\', hook_url TEXT, hook_secret TEXT, created INTEGER)');
    this.sql.exec('CREATE TABLE IF NOT EXISTS apikeys (hash TEXT PRIMARY KEY, uid TEXT, label TEXT, created INTEGER, last INTEGER)');
    this.sql.exec('CREATE TABLE IF NOT EXISTS challenges (uid TEXT PRIMARY KEY, wallet TEXT, msg TEXT, exp INTEGER)');
    this.sql.exec('CREATE TABLE IF NOT EXISTS requests (id TEXT PRIMARY KEY, uid TEXT, ref TEXT, units TEXT, cents INTEGER, invoice TEXT, note TEXT, status TEXT, source TEXT, created INTEGER, expires INTEGER, sig TEXT, payer TEXT, m_units TEXT, f_units TEXT, s_units TEXT, confirmed_at INTEGER, finalized_at INTEGER, idem TEXT, issue TEXT, wallet TEXT, checked INTEGER DEFAULT 0)');
    this.sql.exec('CREATE UNIQUE INDEX IF NOT EXISTS req_idem ON requests (uid, idem) WHERE idem IS NOT NULL AND idem != \'\'');
    this.sql.exec('CREATE INDEX IF NOT EXISTS req_uid ON requests (uid, created)');
    this.sql.exec('CREATE TABLE IF NOT EXISTS events (n INTEGER PRIMARY KEY AUTOINCREMENT, req TEXT, uid TEXT, type TEXT, at INTEGER)');   // append-only history
    this.sql.exec('CREATE TABLE IF NOT EXISTS deliveries (id INTEGER PRIMARY KEY AUTOINCREMENT, uid TEXT, url TEXT, body TEXT, attempts INTEGER DEFAULT 0, next_at INTEGER, state TEXT DEFAULT \'queued\', last TEXT)');
    this.sql.exec('CREATE TABLE IF NOT EXISTS rate (k TEXT PRIMARY KEY, n INTEGER, win INTEGER)');
  }
  out(o, s) { return new Response(JSON.stringify(o), { status: s || 200 }); }
  limit(k, max, ms) { const t = now(), r = this.sql.exec('SELECT n, win FROM rate WHERE k=?', k).toArray()[0]; if (!r || t - r.win > ms) { this.sql.exec('INSERT OR REPLACE INTO rate VALUES (?,?,?)', k, 1, t); return true; } if (r.n >= max) return false; this.sql.exec('UPDATE rate SET n=n+1 WHERE k=?', k); return true; }
  me(uid) { return this.sql.exec('SELECT * FROM merchants WHERE uid=?', uid).toArray()[0] || null; }
  byHandle(h) { return this.sql.exec('SELECT * FROM merchants WHERE handle=?', h).toArray()[0] || null; }
  event(rq, type) { this.sql.exec('INSERT INTO events (req, uid, type, at) VALUES (?,?,?,?)', rq.id, rq.uid, type, now()); }

  async fetch(req) {
    const { op, a } = await req.json();
    const fn = this['op_' + op]; if (!fn) return this.out({ error: 'not-found' }, 404);
    return fn.call(this, a || {});
  }

  // ---- merchants ----
  op_keyUid(a) { const r = this.sql.exec('SELECT uid FROM apikeys WHERE hash=?', a.hash).toArray()[0]; if (r) this.sql.exec('UPDATE apikeys SET last=? WHERE hash=?', now(), a.hash); return this.out({ uid: r ? r.uid : '' }); }
  op_pub(a) { const m = HANDLE.test(a.u) ? this.byHandle(a.u) : null; if (!m || !m.verified) return this.out({ error: 'not-found', detail: 'No verified business has that name.' }, 404); return this.out({ ok: true, handle: m.handle, name: m.name, business: true }); }
  op_me(a) {
    const m = this.me(a.uid); if (!m) return this.out({ ok: true, merchant: null });
    const keys = this.sql.exec('SELECT label, created, last, substr(hash,1,6) AS id FROM apikeys WHERE uid=?', a.uid).toArray();
    return this.out({ ok: true, merchant: { name: m.name, handle: m.handle, wallet: m.wallet, verified: !!m.verified, threshold: m.threshold, hookUrl: m.hook_url || '', hasSecret: !!m.hook_secret }, keys: keys, site: a.site });
  }
  op_profile(a) {
    const name = clean(a.name, 60), handle = clean(a.handle, 40).toLowerCase(), wallet = clean(a.wallet, 60);
    if (name.length < 2) return this.out({ error: 'bad-name', detail: 'Enter your business name.' }, 400);
    if (!HANDLE.test(handle)) return this.out({ error: 'bad-handle', detail: 'Business usernames are 3-24 letters, numbers or underscores, followed by .biz (example: joes_coffee.biz).' }, 400);
    let ok = false; try { ok = b58dec(wallet).length === 32; } catch (e) { /* invalid */ }
    if (!ok) return this.out({ error: 'bad-wallet', detail: 'That is not a Solana wallet address.' }, 400);
    const taken = this.byHandle(handle); if (taken && taken.uid !== a.uid) return this.out({ error: 'taken', detail: 'That business username is already taken.' }, 409);
    const cur = this.me(a.uid);
    if (!cur) this.sql.exec('INSERT INTO merchants (uid, name, handle, wallet, verified, created) VALUES (?,?,?,?,0,?)', a.uid, name, handle, wallet, now());
    else { const changed = cur.wallet !== wallet; this.sql.exec('UPDATE merchants SET name=?, handle=?, wallet=?, verified=? WHERE uid=?', name, handle, wallet, changed ? 0 : cur.verified, a.uid); }
    return this.out({ ok: true });
  }
  // Wallet ownership check: sign a harmless message. It moves no money and gives us no permission over the wallet.
  op_challenge(a) {
    const m = this.me(a.uid); if (!m) return this.out({ error: 'no-profile', detail: 'Save your business profile first.' }, 400);
    const exp = now() + 10 * 60000, nonce = hex(rand(16));
    const msg = 'Vyqil wallet check (no payment, no permission to spend)\nBusiness: ' + m.handle + '\nWallet: ' + m.wallet + '\nNonce: ' + nonce + '\nExpires: ' + new Date(exp).toISOString();
    this.sql.exec('INSERT OR REPLACE INTO challenges VALUES (?,?,?,?)', a.uid, m.wallet, msg, exp);
    return this.out({ ok: true, message: msg });
  }
  async op_verify(a) {
    const m = this.me(a.uid), c = this.sql.exec('SELECT * FROM challenges WHERE uid=?', a.uid).toArray()[0];
    if (!m || !c || c.exp < now() || c.wallet !== m.wallet) return this.out({ error: 'expired', detail: 'That check expired. Start again.' }, 400);
    let sig; try { const s = String(a.signature || ''); sig = /^[1-9A-HJ-NP-Za-km-z]{80,90}$/.test(s) ? b58dec(s) : b64dec(s); } catch (e) { return this.out({ error: 'bad-signature' }, 400); }
    if (sig.length !== 64 || !(await edVerify(m.wallet, new TextEncoder().encode(c.msg), sig))) return this.out({ error: 'bad-signature', detail: 'That signature does not match this wallet.' }, 400);
    this.sql.exec('DELETE FROM challenges WHERE uid=?', a.uid); this.sql.exec('UPDATE merchants SET verified=1 WHERE uid=?', a.uid);
    return this.out({ ok: true });
  }
  op_settings(a) { const t = a.threshold === 'finalized' ? 'finalized' : 'confirmed'; this.sql.exec('UPDATE merchants SET threshold=? WHERE uid=?', t, a.uid); return this.out({ ok: true, threshold: t }); }

  // ---- requests ----
  makeRequest(m, cents, o) {
    const id = rid(), ref = b58enc(rand(32)), units = BigInt(cents) * 10000n, t = now();
    const mins = Math.min(EXPIRE_MAX, Math.max(5, Math.round(+o.expiresMin || EXPIRE_MIN)));
    if (o.idem) { const ex = this.sql.exec('SELECT * FROM requests WHERE uid=? AND idem=?', m.uid, o.idem).toArray()[0]; if (ex) return { rq: ex, existing: true }; }
    this.sql.exec('INSERT INTO requests (id, uid, ref, units, cents, invoice, note, status, source, created, expires, idem, wallet) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)',
      id, m.uid, ref, units.toString(), cents, clean(o.invoice, 40), clean(o.note, 140), 'open', o.source || 'portal', t, t + mins * 60000, o.idem || null, m.wallet);
    const rq = this.sql.exec('SELECT * FROM requests WHERE id=?', id).toArray()[0]; this.event(rq, 'created'); return { rq: rq, existing: false };
  }
  view(rq, m, site) {
    const s = split(rq.units), paid = rq.status === 'finalized' || (rq.status === 'confirmed' && m && m.threshold === 'confirmed');
    return { id: rq.id, status: rq.status, paid: paid, businessName: m ? m.name : '', handle: m ? m.handle : '', business: true, wallet: rq.wallet, ref: rq.ref, units: rq.units, usdCents: rq.cents, invoice: rq.invoice, note: rq.note,
      fee: s.fee.toString(), net: s.net.toString(), expiresAt: rq.expires, createdAt: rq.created, signature: rq.sig || '', issue: rq.issue || '', link: (site || '') + (String(site || '').indexOf('?') < 0 ? '?pay=' : '&pay=') + rq.id };
  }
  op_request(a) {
    const m = this.me(a.uid); if (!m || !m.verified) return this.out({ error: 'not-ready', detail: 'Finish your business profile and verify your wallet first.' }, 403);
    if (!this.limit('rq:' + a.uid, 600, 3600000)) return this.out({ error: 'slow-down' }, 429);
    const cents = parseCents(a.amount); if (cents == null) return this.out({ error: 'bad-amount', detail: 'Amount must be between $0.50 and $100,000.00, with at most 2 decimals.' }, 400);
    const r = this.makeRequest(m, cents, { invoice: a.invoice, note: a.note, expiresMin: a.expiresMin, idem: clean(a.idempotencyKey, 64), source: a.viaKey ? 'api' : 'portal' });
    return this.out({ ok: true, existing: r.existing, request: this.view(r.rq, m, a.site) });
  }
  op_open(a) {
    const m = HANDLE.test(a.u) ? this.byHandle(a.u) : null; if (!m || !m.verified) return this.out({ error: 'not-found', detail: 'No verified business has that name.' }, 404);
    if (!this.limit('open:' + a.ip, 30, 3600000) || !this.limit('openm:' + m.uid, 400, 3600000)) return this.out({ error: 'slow-down', detail: 'Too many requests. Try again later.' }, 429);
    const cents = parseCents(a.amount); if (cents == null) return this.out({ error: 'bad-amount', detail: 'Enter an amount between $0.50 and $100,000.00.' }, 400);
    const r = this.makeRequest(m, cents, { source: 'qr', expiresMin: 30 });
    return this.out({ ok: true, request: this.view(r.rq, m, a.site) });
  }
  op_cancel(a) {
    const rq = this.sql.exec('SELECT * FROM requests WHERE id=? AND uid=?', clean(a.id, 40), a.uid).toArray()[0]; if (!rq) return this.out({ error: 'not-found' }, 404);
    if (rq.status !== 'open' && rq.status !== 'expired') return this.out({ error: 'too-late', detail: 'This request already has a payment on its way, so it cannot be cancelled.' }, 409);
    this.sql.exec("UPDATE requests SET status='cancelled' WHERE id=?", rq.id); this.event(rq, 'cancelled'); return this.out({ ok: true });
  }
  op_list(a) {
    const m = this.me(a.uid); if (!m) return this.out({ ok: true, requests: [] });
    const rows = this.sql.exec('SELECT * FROM requests WHERE uid=? ORDER BY created DESC LIMIT 100', a.uid).toArray();
    return this.out({ ok: true, requests: rows.map((r) => this.view(r, m, a.site)) });
  }
  async op_get(a) {
    const rq = this.sql.exec('SELECT * FROM requests WHERE id=?', a.id).toArray()[0]; if (!rq) return this.out({ error: 'not-found', detail: 'This payment request was not found.' }, 404);
    const m = this.me(rq.uid), r2 = await this.refresh(rq, m, a.env);
    const v = this.view(r2, m, ''); delete v.link; return this.out({ ok: true, request: v });
  }
  async op_report(a) {
    const rq = this.sql.exec('SELECT * FROM requests WHERE id=?', a.id).toArray()[0]; if (!rq) return this.out({ error: 'not-found' }, 404);
    if (!/^[1-9A-HJ-NP-Za-km-z]{80,90}$/.test(a.signature || '')) return this.out({ error: 'bad-signature' }, 400);
    if (!this.limit('rep:' + a.ip, 60, 3600000)) return this.out({ error: 'slow-down' }, 429);
    if (!rq.sig && (rq.status === 'open' || rq.status === 'expired' || rq.status === 'mismatch')) this.sql.exec('UPDATE requests SET sig=? WHERE id=?', a.signature, rq.id);   // a hint only; it is checked on-chain below
    const m = this.me(rq.uid), r2 = await this.refresh(this.sql.exec('SELECT * FROM requests WHERE id=?', rq.id).toArray()[0], m, a.env);
    return this.out({ ok: true, status: r2.status });
  }

  // Look at the chain and move the request forward. Nothing is ever marked paid on the customer's word alone.
  async refresh(rq, m, env) {
    if (!m || ['cancelled', 'finalized', 'failed'].indexOf(rq.status) >= 0 || !env || !env.SOLANA_RPC) return rq;
    if (now() - (rq.checked || 0) < 1500) return rq;
    this.sql.exec('UPDATE requests SET checked=? WHERE id=?', now(), rq.id);
    let sig = rq.sig;
    try {
      if (!sig) { const l = await rpc(env, 'getSignaturesForAddress', [rq.ref, { limit: 5, commitment: 'confirmed' }]); const hit = (l || []).filter((x) => !x.err)[0]; sig = hit ? hit.signature : ''; }
      if (!sig) {
        if (rq.status === 'open' && rq.expires < now()) { this.sql.exec("UPDATE requests SET status='expired' WHERE id=?", rq.id); rq.status = 'expired'; this.event(rq, 'expired'); }
        return rq;
      }
      const st = await rpc(env, 'getSignatureStatuses', [[sig], { searchTransactionHistory: true }]), s = st && st.value && st.value[0];
      if (!s) return rq;                                                                       // not on the chain (yet)
      if (s.err) { this.sql.exec("UPDATE requests SET status='failed', sig=? WHERE id=?", sig, rq.id); rq.status = 'failed'; this.event(rq, 'failed'); return rq; }
      if (s.confirmationStatus !== 'confirmed' && s.confirmationStatus !== 'finalized') return rq;
      const tx = await rpc(env, 'getTransaction', [sig, { encoding: 'jsonParsed', commitment: 'confirmed', maxSupportedTransactionVersion: 0 }]);
      const v = verifyTx(tx, { mint: MINT, merchantWallet: rq.wallet, ref: rq.ref, gross: rq.units });
      if (!v.ok) { this.sql.exec("UPDATE requests SET status='mismatch', issue=?, sig=? WHERE id=?", v.error, sig, rq.id); rq.status = 'mismatch'; rq.issue = v.error; return rq; }
      const next = s.confirmationStatus === 'finalized' ? 'finalized' : 'confirmed';
      if (rq.status !== next && !(rq.status === 'finalized')) {
        this.sql.exec('UPDATE requests SET status=?, sig=?, payer=?, m_units=?, f_units=?, s_units=?, issue=NULL, confirmed_at=COALESCE(confirmed_at,?), finalized_at=CASE WHEN ?=\'finalized\' THEN ? ELSE finalized_at END WHERE id=?',
          next, sig, v.payer, v.merchantUnits.toString(), v.feeUnits.toString(), v.startupUnits.toString(), now(), next, now(), rq.id);
        rq = this.sql.exec('SELECT * FROM requests WHERE id=?', rq.id).toArray()[0];
        this.event(rq, next); await this.queueHook(m, rq, 'payment.' + next);
      }
    } catch (e) { /* the chain or the network was busy: the next look will try again */ }
    return this.sql.exec('SELECT * FROM requests WHERE id=?', rq.id).toArray()[0] || rq;
  }

  // ---- API keys and webhooks ----
  op_apikey(a) {
    const n = this.sql.exec('SELECT COUNT(*) AS n FROM apikeys WHERE uid=?', a.uid).toArray()[0].n; if (n >= 5) return this.out({ error: 'too-many', detail: 'You can have up to 5 keys. Revoke one first.' }, 400);
    const key = 'vqk_live_' + b58enc(rand(24)).replace(/[^A-Za-z0-9]/g, 'x');
    return crypto.subtle.digest('SHA-256', new TextEncoder().encode(key)).then((h) => { this.sql.exec('INSERT INTO apikeys VALUES (?,?,?,?,NULL)', hex(new Uint8Array(h)), a.uid, clean(a.label, 40) || 'Key', now()); return this.out({ ok: true, key: key, note: 'Copy this now. We store only a fingerprint and cannot show it again.' }); });
  }
  op_apikey_revoke(a) { this.sql.exec('DELETE FROM apikeys WHERE uid=? AND substr(hash,1,6)=?', a.uid, clean(a.id, 6)); return this.out({ ok: true }); }
  op_webhook(a) {
    const u = clean(a.url, 300);
    if (u) { let p; try { p = new URL(u); } catch (e) { return this.out({ error: 'bad-url', detail: 'Enter a full https:// address.' }, 400); }
      if (p.protocol !== 'https:' || /^(localhost|\d+\.\d+\.\d+\.\d+|\[.*\])$/.test(p.hostname) || /\.(local|internal)$/.test(p.hostname)) return this.out({ error: 'bad-url', detail: 'The webhook address must be a public https:// address.' }, 400); }
    const m = this.me(a.uid); const secret = (u && (!m.hook_secret || a.rotate)) ? 'whsec_' + hex(rand(24)) : m.hook_secret;
    this.sql.exec('UPDATE merchants SET hook_url=?, hook_secret=? WHERE uid=?', u || null, u ? secret : null, a.uid);
    return this.out({ ok: true, secret: (u && (!m.hook_secret || a.rotate)) ? secret : '' });
  }
  // Signed, retried, one delivery per event. Receivers dedupe on event id.
  async queueHook(m, rq, type) {
    if (!m || !m.hook_url) return;
    const evId = 'evt_' + rq.id + '_' + type.replace('payment.', ''), s = split(rq.units);
    const body = JSON.stringify({ id: evId, type: type, created: Math.floor(now() / 1000), data: { request_id: rq.id, order_id: rq.invoice || '', status: rq.status, gross_usdc: (Number(rq.units) / 1e6).toFixed(2), vyqil_fee_usdc: (Number(rq.f_units || s.fee.toString()) / 1e6).toFixed(2), merchant_net_usdc: (Number(rq.m_units || s.net.toString()) / 1e6).toFixed(2), transaction_signature: rq.sig, network: 'solana', asset: 'USDC' } });
    this.sql.exec('INSERT INTO deliveries (uid, url, body, next_at) VALUES (?,?,?,?)', m.uid, m.hook_url, body, now());
    await this.pump();
  }
  async pump() {
    const rows = this.sql.exec("SELECT * FROM deliveries WHERE state='queued' AND next_at<=? ORDER BY id LIMIT 10", now()).toArray();
    for (const d of rows) {
      const m = this.me(d.uid), secret = m && m.hook_secret; if (!secret) { this.sql.exec("UPDATE deliveries SET state='dropped' WHERE id=?", d.id); continue; }
      const t = Math.floor(now() / 1000); let ok = false, why = '';
      try { const r = await fetch(d.url, { method: 'POST', headers: { 'Content-Type': 'application/json', 'Vyqil-Signature': 't=' + t + ',v1=' + await hmacHex(secret, t + '.' + d.body) }, body: d.body, redirect: 'manual' }); ok = r.status >= 200 && r.status < 300; why = 'HTTP ' + r.status; } catch (e) { why = 'no response'; }
      const left = [60000, 300000, 1800000, 7200000, 43200000], n = d.attempts + 1;
      if (ok) this.sql.exec("UPDATE deliveries SET state='sent', attempts=?, last=? WHERE id=?", n, why, d.id);
      else if (n > left.length) this.sql.exec("UPDATE deliveries SET state='failed', attempts=?, last=? WHERE id=?", n, why, d.id);
      else this.sql.exec('UPDATE deliveries SET attempts=?, last=?, next_at=? WHERE id=?', n, why, now() + left[n - 1], d.id);
    }
    const nx = this.sql.exec("SELECT MIN(next_at) AS t FROM deliveries WHERE state='queued'").toArray()[0];
    if (nx && nx.t) await this.state.storage.setAlarm(Math.max(nx.t, now() + 1000));
  }
  async alarm() { await this.pump(); }

  // ---- statements ----
  async op_statement(a) {
    const m = this.me(a.uid); if (!m) return this.out({ error: 'no-profile' }, 400);
    let from = 0, to = 9e15; const mm = /^(\d{4})-(\d{2})$/.exec(a.month || ''); if (mm) { from = Date.UTC(+mm[1], +mm[2] - 1, 1); to = Date.UTC(+mm[1], +mm[2], 1); }
    // look at anything still waiting on the chain so the statement is current
    const open = this.sql.exec("SELECT * FROM requests WHERE uid=? AND status IN ('open','expired','confirmed','mismatch') AND created>=? AND created<? LIMIT 40", a.uid, from, to).toArray();
    for (const r of open) await this.refresh(r, m, a.env);
    const rows = this.sql.exec("SELECT * FROM requests WHERE uid=? AND created>=? AND created<? ORDER BY created", a.uid, from, to).toArray();
    const q = (s) => '"' + String(s == null ? '' : s).replace(/"/g, '""') + '"', usd = (u) => (Number(u || 0) / 1e6).toFixed(2);
    const head = ['Date (UTC)', 'Request ID', 'Order / invoice', 'Status', 'Gross sale (USDC)', 'Vyqil fee 2% (USDC)', 'One-time account startup fee (USDC)', 'You received (USDC)', 'Transaction'];
    const lines = [head.join(',')]; let g = 0n, f = 0n, n = 0n;
    rows.forEach((r) => { const paid = r.status === 'confirmed' || r.status === 'finalized'; const fee = paid ? BigInt(r.f_units || 0) - BigInt(r.s_units || 0) : 0n; if (paid) { g += BigInt(r.units); f += BigInt(r.f_units || 0); n += BigInt(r.m_units || 0); }
      lines.push([q(new Date(r.created).toISOString().slice(0, 19).replace('T', ' ')), q(r.id), q(r.invoice), q(r.status), paid ? usd(r.units) : '', paid ? usd(fee) : '', paid ? usd(r.s_units) : '', paid ? usd(r.m_units) : '', q(paid ? r.sig : '')].join(',')); });
    lines.push(['', '', '', q('TOTAL (paid only)'), usd(g), '', '', usd(n), ''].join(','));
    return this.out({ ok: true, csv: lines.join('\r\n') + '\r\n' });
  }
}
