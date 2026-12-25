'use strict';
// Sharing outside the home: friends (and you, while away) open https://<name>.duckdns.org and sign in.
//
// How it stays safe (read this before changing anything here):
//  - Outside visitors reach a separate HTTPS-only listener (port 8443, opened on the router as 443). Every request
//    there must be signed in, whatever address it seems to come from (some routers make outside visitors look local).
//    The home listener (8420) is unchanged: no login, home network only.
//  - Signed-in visitors can browse and play the library, and nothing else: no settings, rescans, title fixes or
//    accounts. Those are changed only from the home network (the Sharing screen), never from outside.
//  - Off by default. Off closes the listener (open connections are cut) and removes the router's port opening.
//  - Passwords are random (about 80 bits) and made by Home Stream. Sign-in checks an scrypt hash. So that the Sharing
//    screen (home network only) can show a password again, a copy is also kept encrypted (AES-256-GCM) with a key in a
//    separate file (remote/vault.key); nothing on the outside listener can ask for it. Failed sign-ins are
//    limited per address (5 per 15 minutes), and sign-in pauses for everyone for an hour after 40 failures in an hour.
//  - HTTPS uses a free Let's Encrypt certificate for a free DuckDNS name, which also follows the home's changing
//    internet address. The certificate is checked through DNS, so no other port is opened for it.
//  - Video addresses carry a per-sign-in key (/m/<key>/...): Safari's video player and AirPlay don't always send
//    cookies. The key is derived from the sign-in, dies with it, and only opens video and subtitle files.
//  - Requests must name this Home Stream's own web address (scanners that only know the internet address get nothing),
//    and file names in addresses can't climb out of their folders or name Windows devices. Each sign-in has request
//    limits and at most one converted (live) stream at a time, so nobody outside can keep the PC busy.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const https = require('https');
const http2 = require('http2');
const dns = require('dns');
const { execFile, spawn } = require('child_process');
const { Acme, LETS_ENCRYPT } = require('./acme');
const upnp = require('./upnp');
const state = require('./state');
const { isFinished } = require('./library');

const DEFAULTS = {
  enabled: false, domain: '', token: '', port: 8443, publicPort: 443, autoRouter: true, maxStreams: 2, maxMbps: 0, keepAwake: true,
};
const COOKIE = '__Host-hs';
const DAY = 864e5;
const IDLE_MS = 60 * DAY; // signed out after 60 days without a visit
const MAX_AGE_MS = 180 * DAY; // and after 180 days whatever happens
const IP_WINDOW = 15 * 60e3; const IP_MAX = 5;
const ALL_WINDOW = 60 * 60e3; const ALL_MAX = 40;
const SCRYPT = { N: 32768, r: 8, p: 1, maxmem: 96 * 1024 * 1024 };
const DUMMY_HASH = `scrypt$32768$8$1$${'A'.repeat(22)}$${'A'.repeat(43)}`;
const PASSWORD_CHARS = 'abcdefghjkmnpqrstuvwxyz23456789';
const USER_RE = /^[a-z0-9][a-z0-9._-]{0,31}$/;
const DUCK_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const TOKEN_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// The only things anyone can fetch without signing in, besides the sign-in page.
const OPEN_FILES = new Set(['/icon.svg', '/icon-180.png', '/icon-512.png', '/manifest.webmanifest']);
const MEDIA_ROOTS = ['media', 'prep', 'live', 'subs', 'extsubs', 'fonts'];
const GET_ROOTS = [...MEDIA_ROOTS, 'img', 'thumb', 'localimg'];
const API_GET = ['preview', 'profiles', 'library', 'item', 'play', 'events', 'status'];
const API_POST = ['profiles', 'progress', 'stop', 'clientlog'];
// Requests per sign-in per minute (video and subtitle files themselves are not counted).
const RATE = { play: 40, progress: 120, clientlog: 60, stop: 60, party: 400, other: 300 };
const ANON_PER_MIN = 120; // per address, before signing in
const CONN_PER_IP = 48;
// A file or folder name in an address: no folder climbing, drive letters, streams (name:stream) or Windows device names.
// The Samsung TV app (tools/tv): it runs from file:// on the TV, so its sign-in rides in the address
// (/t/<token>/...) instead of a cookie. Its sign-ins don't run out: they end when the password is changed or the
// account is removed (Kong, Dec 13 2026: "saved on that TV forever after they log in unless the sign in gets adjusted").
const TV_PATH = /^\/t\/([A-Za-z0-9_-]{43})(\/.*)$/;
const BAD_NAME = /[\/\\:\u0000-\u001f]|^\.{1,2}$|^(con|prn|aux|nul|com\d|lpt\d|conin\$|conout\$)(\..*)?$/i;

const b64u = (b) => Buffer.from(b).toString('base64url');
const sha = (s) => crypto.createHash('sha256').update(s).digest('base64url');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const cleanIp = (a) => String(a || '').replace(/^::ffff:/, '');
const hostOf = (req) => String(req.headers.host || req.headers[':authority'] || '');
const plainText = (s, n = 60) => String(s || '').replace(/[\u0000-\u001f\u007f]/g, '').slice(0, n);
const encoded = (ps) => Buffer.from(ps, 'utf16le').toString('base64');
const writeJson = (file, data, mode) => state.write(file, JSON.stringify(data, null, 1), { mode });
const writeJsonAsync = (file, data, opts) => state.writeAsync(file, JSON.stringify(data, null, 1), opts)
  .catch((e) => console.error('[remote] save failed:', path.basename(file), e && e.message));

function scrypt(password, salt, o = SCRYPT) {
  return new Promise((resolve, reject) => crypto.scrypt(password, salt, 32, o, (e, k) => (e ? reject(e) : resolve(k))));
}
async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  return `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${b64u(salt)}$${b64u(await scrypt(password, salt))}`;
}
async function checkPassword(password, stored) {
  const [kind, N, r, p, salt, hash] = String(stored || DUMMY_HASH).split('$');
  if (kind !== 'scrypt') return false;
  const got = await scrypt(password, Buffer.from(salt, 'base64url'), { N: Number(N), r: Number(r), p: Number(p), maxmem: SCRYPT.maxmem });
  const want = Buffer.from(hash, 'base64url');
  return stored !== DUMMY_HASH && want.length === got.length && crypto.timingSafeEqual(got, want);
}
// The saved copy of a password, for "View password" on the home network. The account name is bound in (GCM's extra
// data), so a copy can't be moved to another account.
function sealPassword(key, name, password) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  c.setAAD(Buffer.from(`homestream-password:${name}`));
  const ct = Buffer.concat([c.update(password, 'utf8'), c.final()]);
  return `v1$${b64u(iv)}$${b64u(c.getAuthTag())}$${b64u(ct)}`;
}
function openPassword(key, name, box) {
  const [v, iv, tag, ct] = String(box || '').split('$');
  if (v !== 'v1' || !iv || !tag || !ct) return null;
  try {
    const d = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64url'));
    d.setAAD(Buffer.from(`homestream-password:${name}`));
    d.setAuthTag(Buffer.from(tag, 'base64url'));
    return Buffer.concat([d.update(Buffer.from(ct, 'base64url')), d.final()]).toString('utf8');
  } catch { return null; }
}
function newPassword() {
  const group = () => Array.from({ length: 4 }, () => PASSWORD_CHARS[crypto.randomInt(PASSWORD_CHARS.length)]).join('');
  return [group(), group(), group(), group()].join('-');
}

function secureHeaders(res) {
  res.setHeader('Strict-Transport-Security', 'max-age=15552000');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  // not "no-referrer": with it, browsers send "Origin: null" on the sign-in form, which the same-site check needs
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  res.setHeader('Content-Security-Policy', "frame-ancestors 'none'; base-uri 'none'; object-src 'none'; form-action 'self'");
}

class Remote {
  /**
   * @param {object} cfg Home Stream's config
   * @param {object} o
   * @param {(req, res, ctx) => Promise<void>} o.handle the app's own request handler (server.js)
   * @param {object} o.lib the library (to find files for progress)
   * @param {() => string|null} o.encoder the GPU encoder, if any (for the outside-quality limit)
   */
  constructor(cfg, { handle, lib, encoder, onDropSession, hasPartyMediaKey, profiles }) {
    this.profiles = profiles;
    this.cfg = cfg; this.core = handle; this.lib = lib; this.encoder = encoder || (() => null);
    this.onDropSession = onDropSession || (() => {});
    this.hasPartyMediaKey = hasPartyMediaKey || (() => false);
    this.dir = path.join(cfg.dataDir, 'remote');
    this.tlsDir = path.join(this.dir, 'tls');
    fs.mkdirSync(this.tlsDir, { recursive: true });
    this.files = {
      settings: path.join(this.dir, 'settings.json'), users: path.join(this.dir, 'users.json'), sessions: path.join(this.dir, 'sessions.json'),
      progress: path.join(this.dir, 'progress.json'), status: path.join(this.dir, 'status.json'), log: path.join(this.dir, 'access.log'),
      vault: path.join(this.dir, 'vault.key'),
      account: path.join(this.tlsDir, 'account.json'), key: path.join(this.tlsDir, 'key.pem'), cert: path.join(this.tlsDir, 'cert.pem'),
    };
    this.settings = { ...DEFAULTS, ...state.read(this.files.settings, {}) };
    this.users = state.read(this.files.users, {});
    this.sessions = state.read(this.files.sessions, {});
    this.progress = state.read(this.files.progress, {});
    this.mediaIndex = new Map();
    for (const [id, s] of Object.entries(this.sessions)) if (s.media) this.mediaIndex.set(s.media, id);
    this.state = { phase: 'off', error: null, steps: {} };
    this.fails = new Map(); this.globalFails = []; this.pausedUntil = 0; this.hashing = 0;
    this.streams = new Map();
    this.lives = new Map(); // sign-in -> its live (converted) stream
    this.buckets = new Map(); this.perIp = new Map();
    this.server = null; this.sockets = new Set(); this.h2Sessions = new Set(); this.timers = [];
    this.activity = this.readActivity();
    this.publicPort = this.settings.publicPort;
    this._certCache = { checked: 0, mtime: -1, info: null };
    this._progressVer = new Map();
    this._progressItems = new Map();
  }

  // ------------------------------------------------------------ start / stop
  /** Called once when Home Stream starts. */
  async start() {
    setInterval(() => this.housekeeping(), 60e3).unref();
    if (this.settings.enabled) return this.turnOn();
    this.writeStatus();
    if (this.settings.mapping) await this.closeRouter(); // left over from a crash
    return null;
  }

  fqdn() { return `${this.settings.domain}.duckdns.org`; }
  hasAddress() { return DUCK_RE.test(this.settings.domain || '') && TOKEN_RE.test(this.settings.token || ''); }
  link() { return `https://${this.fqdn()}${this.publicPort === 443 ? '' : `:${this.publicPort}`}`; }
  brief() { return { on: !!this.settings.enabled, phase: this.state.phase, link: this.state.phase === 'on' ? this.link() : null }; }

  turnOn() {
    if (this.turning) return this.turning;
    this.turning = this.doTurnOn().finally(() => { this.turning = null; });
    return this.turning;
  }

  async doTurnOn() {
    clearTimeout(this.retryTimer);
    const s = this.settings;
    s.enabled = true; this.saveSettings();
    this.state = { phase: 'starting', error: null, steps: {} };
    this.writeStatus();
    const stillOn = () => { if (!this.settings.enabled) throw Object.assign(new Error('Turned off'), { stopped: true }); };
    try {
      if (!this.hasAddress()) throw new Error('Add your free web address (DuckDNS name and token) first.');
      if (!Object.keys(this.users).length) throw new Error('Add an account first, so someone can sign in.');
      const existing = this.certInfo();
      const certOk = existing && existing.names.includes(this.fqdn()) && Date.now() < existing.to - 3 * DAY;
      this.step('address', 'working', 'Pointing your web address at your home');
      try {
        const d = await this.duck({});
        this.publicIp = d.ip;
        this.step('address', 'ok', `${this.fqdn()} points to your home (${d.ip || 'address found'})`);
      } catch (e) {
        if (!certOk) throw e;
        this.step('address', 'warn', `Couldn't update the web address just now (${e.message}). Will try again.`);
      }
      stillOn();
      await this.ensureCert();
      stillOn();
      await this.startServer();
      stillOn();
      await this.openRouter();
      stillOn();
      this.checkFirewall();
      this.keepAwake(s.keepAwake);
      this.startTimers();
      this.state.phase = 'on';
      this.writeStatus();
      this.event('on', `Sharing on: ${this.link()}`);
      console.log(`[sharing] on: ${this.link()} (port ${s.port} on this PC)`);
    } catch (e) {
      if (e.stopped) { this.stopServer(); this.keepAwake(false); await this.closeRouter(); return; }
      console.error(`[sharing] could not turn on: ${e.message}`);
      this.state.phase = 'error'; this.state.error = e.message;
      this.writeStatus();
      // keep trying while it's switched on: a PC that just started may not be online yet
      this.retryTimer = setTimeout(() => { if (this.settings.enabled) this.turnOn(); }, 10 * 60e3);
      this.retryTimer.unref();
    }
  }

  async turnOff() {
    this.settings.enabled = false; this.saveSettings();
    clearTimeout(this.retryTimer);
    this.stopTimers();
    this.stopServer();
    this.keepAwake(false);
    await this.closeRouter();
    this.state = { phase: 'off', error: null, steps: {} };
    this.writeStatus();
    this.event('off', 'Sharing off');
    console.log('[sharing] off');
  }

  startTimers() {
    this.stopTimers();
    const every = (ms, fn) => { const t = setInterval(() => fn().catch(() => {}), ms); t.unref(); this.timers.push(t); };
    every(5 * 60e3, async () => { // the home's internet address can change: keep the name pointing at it
      try { const d = await this.duck({}); if (d.ip && d.ip !== this.publicIp) this.event('address', `Home internet address is now ${d.ip}`); this.publicIp = d.ip; this.step('address', 'ok', `${this.fqdn()} points to your home (${d.ip})`); } catch (e) { this.step('address', 'warn', `Couldn't update the web address (${e.message}). Will try again.`); }
    });
    every(20 * 60e3, () => this.refreshRouter());
    every(6 * 3600e3, async () => {
      try { await this.ensureCert(); } catch (e) { this.step('cert', 'warn', `Renewing the certificate failed (${e.message}). Will try again.`); }
    });
  }
  stopTimers() { for (const t of this.timers) clearInterval(t); this.timers = []; }

  // ------------------------------------------------------------ status
  step(name, state, text) { this.state.steps[name] = { state, text, at: Date.now() }; this.writeStatus(); }
  writeStatus() { try { writeJsonAsync(this.files.status, { ...this.adminView(), users: undefined, activity: undefined, at: new Date().toISOString() }, { copy: false }); } catch { /* */ } }
  saveSettings() { writeJson(this.files.settings, this.settings, 0o600); }
  saveUsers() { writeJson(this.files.users, this.users, 0o600); }
  saveSessions() { this.sessionsDirty = false; writeJsonAsync(this.files.sessions, this.sessions, { mode: 0o600 }); }
  saveProgress() { clearTimeout(this.progressTimer); this.progressTimer = setTimeout(() => writeJsonAsync(this.files.progress, this.progress), 1000); }
  flush() {
    clearTimeout(this.progressTimer);
    try { writeJson(this.files.progress, this.progress); } catch (e) { console.error('[remote] flush progress failed:', e.message); }
    if (this.sessionsDirty) { this.sessionsDirty = false; try { writeJson(this.files.sessions, this.sessions, 0o600); } catch (e) { console.error('[remote] flush sessions failed:', e.message); } }
    try { this.keepAwake(false); } catch { /* */ }
  }

  readActivity() {
    try { return fs.readFileSync(this.files.log, 'utf8').trim().split('\n').slice(-40).map((l) => { const [at, kind, ...rest] = l.split('\t'); return { at: Date.parse(at), kind, text: rest.join(' ') }; }); } catch { return []; }
  }
  event(kind, text) {
    const e = { at: Date.now(), kind, text: plainText(text, 200) };
    this.activity.push(e);
    if (this.activity.length > 60) this.activity.splice(0, this.activity.length - 60);
    try { if (fs.statSync(this.files.log).size > 1e6) fs.renameSync(this.files.log, `${this.files.log}.old`); } catch { /* new log */ }
    fs.appendFile(this.files.log, `${new Date(e.at).toISOString()}\t${kind}\t${e.text}\n`, () => {});
  }

  housekeeping() {
    const now = Date.now();
    for (const [id, s] of Object.entries(this.sessions)) this.valid(id, s);
    for (const [sid, st] of this.streams) if (st.open <= 0 && now - st.last > 10 * 60e3) this.streams.delete(sid);
    for (const [ip, list] of this.fails) if (!list.some((t) => now - t < IP_WINDOW)) this.fails.delete(ip);
    for (const [k, b] of this.buckets) if (now - b.start > b.windowMs) this.buckets.delete(k);
    for (const sid of this.lives.keys()) if (!this.sessions[sid]) this.lives.delete(sid);
    if (this.sessionsDirty) this.saveSessions();
  }

  /** Count a request against a limit; false once over it. */
  limit(key, max, windowMs = 60e3) {
    const now = Date.now();
    if (this.buckets.size > 4096) {
      for (const [k, v] of this.buckets) if (now - v.start > v.windowMs) this.buckets.delete(k);
      if (this.buckets.size > 8192) this.buckets.delete(this.buckets.keys().next().value);
    }
    let b = this.buckets.get(key);
    if (!b || now - b.start > windowMs) { b = { start: now, n: 0, windowMs }; this.buckets.set(key, b); }
    b.n++;
    return b.n <= max;
  }

  // ------------------------------------------------------------ web address (DuckDNS)
  duck(params = {}) {
    const q = new URLSearchParams({ domains: params.domains || this.settings.domain, token: params.token || this.settings.token, verbose: 'true', ...params });
    return new Promise((resolve, reject) => {
      // IPv4 on purpose: the A record is what friends' devices use
      const req = https.get(`https://www.duckdns.org/update?${q}`, { family: 4, timeout: 20e3, headers: { 'User-Agent': 'HomeStream/1.0' } }, (res) => {
        let t = '';
        res.setEncoding('utf8');
        res.on('data', (c) => { t += c; if (t.length > 4096) req.destroy(new Error('unexpected answer')); });
        res.on('end', () => {
          const lines = t.trim().split(/\r?\n/);
          if (lines[0] !== 'OK') { reject(new Error('DuckDNS did not accept the name and token')); return; }
          resolve({ ip: params.txt === undefined ? (lines[1] || '') : '' });
        });
      });
      req.on('timeout', () => req.destroy(new Error('DuckDNS did not answer')));
      req.on('error', (e) => reject(new Error(e.message.includes('DuckDNS') ? e.message : `could not reach DuckDNS (${e.code || e.message})`)));
    });
  }

  /** Wait until DuckDNS's own name servers answer with the TXT value (Let's Encrypt asks them directly). */
  async waitTxt(fqdn, value) {
    const until = Date.now() + 150e3;
    const servers = [];
    try {
      for (const n of (await dns.promises.resolveNs('duckdns.org')).slice(0, 4)) { try { servers.push(...await dns.promises.resolve4(n)); } catch { /* */ } }
    } catch { /* */ }
    if (!servers.length) { await sleep(60e3); return; }
    const r = new dns.promises.Resolver({ timeout: 4000, tries: 1 });
    r.setServers(servers.slice(0, 4));
    while (Date.now() < until) {
      try {
        const recs = await r.resolveTxt(`_acme-challenge.${fqdn}`);
        if (recs.some((x) => x.join('') === value)) { await sleep(5e3); return; }
      } catch { /* not yet */ }
      await sleep(5e3);
    }
  }

  // ------------------------------------------------------------ certificate (Let's Encrypt)
  certInfo(force = false) {
    const now = Date.now();
    if (!force && now - this._certCache.checked < 30e3) return this._certCache.info;
    this._certCache.checked = now;
    try {
      const m = fs.statSync(this.files.cert).mtimeMs;
      const km = fs.statSync(this.files.key).mtimeMs;
      const sig = `${m}:${km}`;
      if (force || sig !== this._certCache.mtime) {
        const pem = fs.readFileSync(this.files.cert, 'utf8');
        const keyPem = fs.readFileSync(this.files.key, 'utf8');
        const c = new crypto.X509Certificate(pem.split(/(?=-----BEGIN CERTIFICATE-----)/)[0]);
        if (!crypto.createPublicKey(keyPem).equals(c.publicKey)) throw new Error('key/cert mismatch');
        const from = Date.parse(c.validFrom); const to = Date.parse(c.validTo);
        const names = String(c.subjectAltName || '').split(',').map((x) => x.trim().replace(/^DNS:/, '')).filter(Boolean);
        this._certCache = { checked: now, mtime: sig, info: { names, from, to, renewAt: from + ((to - from) * 2) / 3 } };
      }
      return this._certCache.info;
    } catch {
      this._certCache = { checked: now, mtime: '', info: null };
      return null;
    }
  }

  async ensureCert(force) {
    const fqdn = this.fqdn();
    const have = this.certInfo();
    if (!force && have && have.names.includes(fqdn) && Date.now() < have.renewAt) {
      this.step('cert', 'ok', `Security certificate valid until ${new Date(have.to).toDateString()}`);
      return have;
    }
    if (this.certJob) return this.certJob;
    this.certJob = (async () => {
      this.step('cert', 'working', 'Getting a security certificate from Let\'s Encrypt (about a minute)');
      const directory = this.settings.acmeDirectory || LETS_ENCRYPT;
      let acct = state.read(this.files.account, null);
      if (!acct || !acct.keyPem || acct.directory !== directory) { acct = { directory, keyPem: Acme.newAccountKey() }; writeJson(this.files.account, acct, 0o600); }
      const client = new Acme({ directory, accountKeyPem: acct.keyPem, accountUrl: acct.url, log: (m) => console.log(`[sharing] ${m}`) });
      const keyPem = await new Promise((resolve, reject) => crypto.generateKeyPair('rsa', { modulusLength: 2048 }, (e, _pub, priv) => (e ? reject(e) : resolve(priv.export({ type: 'pkcs8', format: 'pem' })))));
      let certPem;
      try {
        certPem = await client.issue({
          domain: fqdn, keyPem,
          setTxt: (v) => this.duck({ txt: v }),
          waitTxt: (v) => this.waitTxt(fqdn, v),
          clearTxt: () => this.duck({ txt: 'none', clear: 'true' }),
        });
      } finally {
        if (client.accountUrl && client.accountUrl !== acct.url) { acct.url = client.accountUrl; writeJson(this.files.account, acct, 0o600); }
      }
      state.write(this.files.key, keyPem, { mode: 0o600, copy: false });
      state.write(this.files.cert, certPem, { copy: false });
      if (this.server) this.server.setSecureContext({ key: keyPem, cert: certPem });
      const info = this.certInfo(true);
      this.step('cert', 'ok', `Security certificate valid until ${new Date(info.to).toDateString()}`);
      this.event('cert', `New security certificate for ${fqdn}, valid until ${new Date(info.to).toDateString()}`);
      return info;
    })();
    try { return await this.certJob; } catch (e) {
      const msg = `Could not get a security certificate: ${e.message}`;
      this.step('cert', 'error', msg);
      throw new Error(msg);
    } finally { this.certJob = null; }
  }

  // ------------------------------------------------------------ the outside listener
  startServer() {
    if (this.server) return Promise.resolve();
    // HTTP/2 with seamless HTTP/1.1 fallback (allowHTTP1): modern browsers multiplex all posters, API calls, and SSE
    // over one TLS connection instead of 6 parallel HTTP/1.1 connections, while older TVs and HTTP/1.1 clients still work.
    const tlsOpts = {
      key: fs.readFileSync(this.files.key), cert: fs.readFileSync(this.files.cert),
      minVersion: 'TLSv1.2', allowHTTP1: true, handshakeTimeout: 10e3,
      maxSessionMemory: 16,
      settings: { maxConcurrentStreams: 100, maxHeaderListSize: 16384 },
    };
    const server = http2.createSecureServer(tlsOpts, (req, res) => {
      this.onRequest(req, res).catch((e) => {
        console.error('[sharing]', e);
        if (!res.headersSent) { res.writeHead(500, { 'Content-Type': 'text/plain' }); res.end('Something went wrong'); } else res.destroy();
      });
    });
    server.headersTimeout = 20e3;
    server.requestTimeout = 60e3; // receiving a request, not sending a long video
    server.keepAliveTimeout = 65e3;
    server.maxHeadersCount = 64;
    server.maxConnections = 256;
    server.on('session', (sess) => {
      this.h2Sessions.add(sess);
      let activeStreams = 0;
      sess.on('stream', (st) => {
        activeStreams++;
        st.on('close', () => { activeStreams = Math.max(0, activeStreams - 1); });
      });
      // Close idle HTTP/2 sessions with 0 active streams after 120s so zombie sockets can't hold maxConnections slots.
      sess.setTimeout(120e3, () => {
        if (!sess.destroyed && activeStreams === 0) sess.close();
      });
      sess.on('error', () => {});
      sess.on('close', () => this.h2Sessions.delete(sess));
    });
    server.on('connection', (sock) => {
      // One address can't hold more than a few dozen connections (a phone playing video uses a handful).
      const ip = cleanIp(sock.remoteAddress);
      const n = (this.perIp.get(ip) || 0) + 1;
      if (n > CONN_PER_IP) { sock.destroy(); return; }
      sock.setNoDelay(true);
      this.perIp.set(ip, n);
      this.sockets.add(sock);
      sock.on('close', () => {
        this.sockets.delete(sock);
        const left = (this.perIp.get(ip) || 1) - 1;
        if (left > 0) this.perIp.set(ip, left); else this.perIp.delete(ip);
      });
    });
    server.on('tlsClientError', () => { /* scanners, old devices */ });
    return new Promise((resolve, reject) => {
      const fail = (e) => reject(new Error(e.code === 'EADDRINUSE' ? `Port ${this.settings.port} is used by another program on this PC` : e.message));
      server.once('error', fail);
      server.listen(this.settings.port, '0.0.0.0', () => {
        server.removeListener('error', fail);
        server.on('error', (e) => console.error('[sharing] listener:', e.message));
        this.server = server;
        this.step('listen', 'ok', `Answering on port ${this.settings.port} (HTTPS HTTP/2, sign-in required)`);
        resolve();
      });
    });
  }

  stopServer() {
    if (!this.server) return;
    const s = this.server; this.server = null;
    s.close();
    for (const sess of this.h2Sessions) try { sess.destroy(); } catch { /* */ }
    this.h2Sessions.clear();
    for (const sock of this.sockets) sock.destroy();
    this.sockets.clear();
    this.streams.clear();
  }

  // ------------------------------------------------------------ router port (UPnP)
  async openRouter() {
    const s = this.settings;
    const lan = (upnp.lanAddresses().find((a) => !a.virtual) || {}).address || 'this PC';
    const manual = (why) => {
      this.publicPort = s.publicPort;
      this.step('router', 'manual', `${why} Open your router's settings and forward TCP port ${s.publicPort} to ${lan} port ${s.port}.`);
    };
    if (!s.autoRouter) { manual('Automatic port opening is off.'); return; }
    this.step('router', 'working', 'Asking your router to open one port');
    try {
      const gw = await upnp.findGateway(s.mapping && s.mapping.gateway);
      try { this.routerIp = await gw.externalIp(); } catch { this.routerIp = null; }
      const tries = [...new Set([s.mapping && s.mapping.publicPort, s.publicPort, 443, 8443].filter(Boolean))];
      const notes = [];
      let mapped = null;
      for (const pub of tries) {
        const cur = await gw.get(pub).catch(() => null);
        if (cur && cur.client && (cur.client !== gw.localAddress || (cur.internalPort && cur.internalPort !== s.port))) { notes.push(`port ${pub} is already used by ${cur.client}`); continue; }
        try { this.lease = await gw.add({ externalPort: pub, internalPort: s.port }); mapped = pub; break; } catch (e) { notes.push(`port ${pub}: ${e.message}`); }
      }
      if (!mapped) throw new Error(`The router would not open a port (${notes.join('; ')}).`);
      s.mapping = { publicPort: mapped, gateway: gw.toJSON() };
      // Remember the port the router gave (a Verizon CR1000A refuses 443 but gives 8443), so the address shown and
      // put in invites stays the same before sharing is on and after a restart.
      s.publicPort = mapped;
      this.saveSettings();
      this.gw = gw; this.publicPort = mapped;
      const cgnat = this.routerIp && (upnp.isPrivateV4(this.routerIp) || upnp.isCgnat(this.routerIp));
      this.step('router', cgnat ? 'warn' : 'ok', cgnat
        ? `Port ${mapped} opened on ${gw.name || 'your router'}, but the router's own internet address is ${this.routerIp}: your internet provider shares addresses between homes (CGNAT), so visitors from outside probably can't get in this way.`
        : `Port ${mapped} opened on ${gw.name || 'your router'} automatically (it closes again when sharing is turned off)`);
    } catch (e) {
      manual(e.message);
    }
  }

  async refreshRouter() {
    const m = this.settings.mapping;
    if (!this.settings.enabled || !this.settings.autoRouter) return;
    if (!m || !this.gw) { await this.openRouter(); return; }
    try {
      const cur = await this.gw.get(m.publicPort).catch(() => null);
      if (cur && cur.client && cur.client !== this.gw.localAddress) throw new Error('taken');
      await this.gw.add({ externalPort: m.publicPort, internalPort: this.settings.port });
    } catch { await this.openRouter(); }
  }

  async closeRouter() {
    const m = this.settings.mapping;
    if (!m) return;
    try {
      const gw = this.gw || new upnp.Gateway(m.gateway || {});
      const cur = await gw.get(m.publicPort).catch(() => null);
      if (cur && cur.client === gw.localAddress) await gw.remove(m.publicPort);
      this.settings.mapping = null;
      this.saveSettings();
      this.event('router', `Port ${m.publicPort} closed on the router`);
    } catch (e) {
      // nothing answers on that port any more anyway; try again next start
      console.error(`[sharing] could not close the router port: ${e.message}`);
    }
    this.gw = null;
  }

  // ------------------------------------------------------------ Windows: firewall and staying awake
  checkFirewall() {
    if (process.platform !== 'win32') return;
    const port = String(this.settings.port);
    const prog = process.execPath;
    const alt = prog.replace(/^C:\\Program Files\\/i, '%ProgramFiles%\\');
    const q = (s) => `'${s.replace(/'/g, "''")}'`;
    const ps = `$ErrorActionPreference = 'SilentlyContinue'
$rules = @()
$rules += Get-NetFirewallApplicationFilter -Program ${q(prog)} | Get-NetFirewallRule
$rules += Get-NetFirewallApplicationFilter -Program ${q(alt)} | Get-NetFirewallRule
$rules += Get-NetFirewallPortFilter -Protocol TCP | Where-Object { $_.LocalPort -contains ${q(port)} } | Get-NetFirewallRule
$out = @()
foreach ($r in $rules) {
  if ("$($r.Direction)" -ne 'Inbound' -or "$($r.Enabled)" -ne 'True') { continue }
  $pf = $r | Get-NetFirewallPortFilter; $af = $r | Get-NetFirewallApplicationFilter
  $out += [pscustomobject]@{ n = "$($r.DisplayName)"; a = "$($r.Action)"; pr = "$($r.Profile)"; p = "$($pf.Protocol)"; lp = "$($pf.LocalPort)"; app = "$($af.Program)" }
}
$fw = Get-NetFirewallProfile -Name Private
$cat = (Get-NetConnectionProfile | ForEach-Object { "$($_.NetworkCategory)" }) -join ','
[pscustomobject]@{ on = "$($fw.Enabled)"; cat = $cat; rules = @($out) } | ConvertTo-Json -Depth 4 -Compress`;
    this.step('firewall', 'working', 'Checking Windows Firewall');
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded(ps)], { windowsHide: true, timeout: 90e3, maxBuffer: 2e6 }, (err, out) => {
      let r = null; try { r = JSON.parse(String(out).trim()); } catch { /* */ }
      if (!r) { this.step('firewall', 'warn', `Couldn't check Windows Firewall${err ? ` (${err.message.split('\n')[0]})` : ''}.`); return; }
      const expand = (s) => String(s || '').replace(/%ProgramFiles%/i, 'C:\\Program Files').toLowerCase();
      const portOk = (lp) => lp === 'Any' || String(lp).split(/\s+/).some((x) => x === port || (/^\d+-\d+$/.test(x) && Number(x.split('-')[0]) <= Number(port) && Number(port) <= Number(x.split('-')[1])));
      const rules = [].concat(r.rules || []).filter((x) => /Any|Private/.test(x.pr) && portOk(x.lp) && /TCP|Any/.test(x.p) && (!x.app || x.app === 'Any' || expand(x.app) === prog.toLowerCase()));
      if (r.on === 'False') this.step('firewall', 'ok', 'Windows Firewall is off for this network');
      else if (rules.some((x) => x.a === 'Block')) this.step('firewall', 'error', `A Windows Firewall rule blocks Node.js ("${rules.find((x) => x.a === 'Block').n}"). Remove it in Windows Security > Firewall > Allow an app.`);
      else if (rules.some((x) => x.a === 'Allow')) this.step('firewall', 'ok', 'Windows Firewall lets it through');
      else this.step('firewall', 'fix', `Windows Firewall may block port ${port}. Press "Allow" (on the PC: Windows asks you to confirm).`);
      if (r.cat && !/Private|Domain/.test(r.cat)) this.step('network', 'warn', 'Windows treats this network as Public: set it to Private in Settings > Network & internet.');
    });
  }

  /** Add a firewall rule for this one port and program (Windows asks the person at the PC to confirm). */
  fixFirewall() {
    if (process.platform !== 'win32') return;
    const port = Number(this.settings.port);
    const prog = process.execPath.replace(/'/g, "''");
    const inner = `New-NetFirewallRule -DisplayName 'Home Stream sharing' -Description 'Lets signed-in visitors reach Home Stream over HTTPS.' -Direction Inbound -Protocol TCP -LocalPort ${port} -Program '${prog}' -Action Allow -Profile Private | Out-Null`;
    const outer = `Start-Process powershell.exe -Verb RunAs -WindowStyle Hidden -Wait -ArgumentList '-NoProfile','-EncodedCommand','${encoded(inner)}'`;
    this.step('firewall', 'working', 'Waiting for you to confirm on the PC (Windows asks "Do you want to allow this app to make changes")');
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded(outer)], { windowsHide: true, timeout: 5 * 60e3 }, () => this.checkFirewall());
  }

  /** While sharing is on, stop Windows from going to sleep (the screen can still turn off). */
  keepAwake(on) {
    if (process.platform !== 'win32') return;
    if (on && !this.awake) {
      // ES_CONTINUOUS | ES_SYSTEM_REQUIRED, held by a small helper that ends by itself if Home Stream does
      const ps = `Add-Type -Namespace HomeStream -Name Power -MemberDefinition '[DllImport("kernel32.dll")] public static extern uint SetThreadExecutionState(uint f);'
[HomeStream.Power]::SetThreadExecutionState([uint32]2147483649) | Out-Null
while (Get-Process -Id ${process.pid} -ErrorAction SilentlyContinue) { Start-Sleep -Seconds 30 }`;
      try {
        this.awake = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded(ps)], { windowsHide: true, stdio: 'ignore' });
        this.awake.on('exit', () => { this.awake = null; });
        this.awake.on('error', () => { this.awake = null; });
      } catch { this.awake = null; }
    } else if (!on && this.awake) {
      try { this.awake.kill(); } catch { /* */ }
      this.awake = null;
    }
  }

  // ------------------------------------------------------------ accounts and sign-in
  /** The key for saved passwords: made once, kept apart from users.json. */
  vaultKey() {
    if (this.vault) return this.vault;
    try {
      const k = Buffer.from(fs.readFileSync(this.files.vault, 'utf8').trim(), 'base64');
      if (k.length === 32) return (this.vault = k);
    } catch { /* not made yet */ }
    const k = crypto.randomBytes(32);
    if (fs.existsSync(this.files.vault)) fs.renameSync(this.files.vault, `${this.files.vault}.bad-${Date.now()}`);
    fs.writeFileSync(this.files.vault, k.toString('base64'), { mode: 0o600, flag: 'wx' });
    return (this.vault = k);
  }
  savePassword(u, password) {
    try { u.box = sealPassword(this.vaultKey(), u.name, password); } catch (e) { delete u.box; console.error('[remote] could not keep a password copy:', e.message); }
  }
  /** Home network only (admin route): the account's current password, to send again. */
  viewPassword(name) {
    const u = Object.hasOwn(this.users, name) ? this.users[name] : null;
    if (!u) throw new Error('No such account');
    let password = null;
    try { password = u.box ? openPassword(this.vaultKey(), u.name, u.box) : null; } catch { password = null; }
    if (!password) throw new Error(`${u.name}'s password was made before Home Stream kept a copy. It can be viewed after ${u.role === 'owner' ? 'you sign' : 'they sign'} in once more from outside, or press New password.`);
    this.event('account', `Password shown on the Sharing screen for ${u.name}`);
    return { name: u.name, password };
  }

  async addUser(name, role) {
    name = String(name || '').trim().toLowerCase();
    if (!USER_RE.test(name)) throw new Error('Use letters, numbers, dots or dashes for the name (up to 32).');
    if (Object.hasOwn(this.users, name)) throw new Error('There is already an account with that name.');
    const password = newPassword();
    this.users[name] = { name, role: role === 'owner' ? 'owner' : 'guest', hash: await hashPassword(password), created: Date.now(), since: Date.now() };
    this.savePassword(this.users[name], password);
    this.saveUsers();
    this.event('account', `Account added: ${name}${role === 'owner' ? ' (you)' : ''}`);
    return { name, password };
  }
  async resetPassword(name) {
    const u = Object.hasOwn(this.users, name) ? this.users[name] : null;
    if (!u) throw new Error('No such account');
    const password = newPassword();
    u.hash = await hashPassword(password);
    this.savePassword(u, password);
    u.since = Date.now(); // signs out every device that used the old password
    this.dropSessions((s) => s.user === name);
    this.saveUsers();
    this.event('account', `New password for ${name} (signed out everywhere)`);
    return { name, password };
  }
  removeUser(name) {
    if (!Object.hasOwn(this.users, name)) throw new Error('No such account');
    if (this.profiles) {
      const ctx = { remote: true, user: name };
      for (const p of this.profiles.list(ctx)) if (p.id) this.clearProgress('profile:' + p.id);
      this.profiles.save(this.profiles.scope(ctx), null);
    }
    delete this.users[name];
    delete this.progress[name];
    this._progressVer.delete(name);
    this._progressItems.delete(name);
    this.dropSessions((s) => s.user === name);
    this.saveUsers(); this.saveProgress();
    this.event('account', `Account removed: ${name}`);
  }
  dropSessions(match) {
    const dropped = [];
    for (const [id, s] of Object.entries(this.sessions)) {
      if (!match(s, id)) continue;
      delete this.sessions[id];
      if (s.media) this.mediaIndex.delete(s.media);
      this.streams.delete(id);
      const liveSid = this.lives.get(id) || null;
      this.lives.delete(id);
      dropped.push({ id, liveSid });
    }
    this.saveSessions();
    for (const d of dropped) { try { this.onDropSession(d.id, d.liveSid); } catch { /* */ } }
  }

  valid(id, s) {
    if (!s) return false;
    const u = this.users[s.user];
    const now = Date.now();
    if (!u || (s.app !== 'tv' && (now - s.seen > IDLE_MS || now - s.created > MAX_AGE_MS)) || (u.since && s.created < u.since)) {
      delete this.sessions[id];
      if (s.media) this.mediaIndex.delete(s.media);
      this.sessionsDirty = true;
      return false;
    }
    return true;
  }
  sessionFromCookie(req) {
    const m = new RegExp(`(?:^|;\\s*)${COOKIE}=([A-Za-z0-9_-]{43})(?:;|$)`).exec(req.headers.cookie || '');
    if (!m) return null;
    const id = sha(m[1]);
    const s = this.sessions[id];
    if (!s || s.app === 'tv') return null; // TV tokens belong exclusively to /t/<token>/
    return this.valid(id, s) ? { id, s, mediaKey: Remote.mediaKeyOf(m[1]) } : null;
  }
  sessionByMediaKey(key) {
    const id = this.mediaIndex.get(sha(key));
    const s = id && this.sessions[id];
    return this.valid(id, s) ? { id, s, mediaKey: key } : null;
  }
  static mediaKeyOf(token) { return b64u(crypto.createHmac('sha256', token).update('media').digest()); }

  /** Was this POST sent by Home Stream's own pages (not by another website)? */
  sameOrigin(req) {
    const origin = req.headers.origin;
    const site = req.headers['sec-fetch-site'];
    if (site && site !== 'same-origin' && site !== 'none') return false;
    if (origin && origin !== 'null') {
      try {
        const u = new URL(origin);
        return u.protocol === 'https:' && u.host.toLowerCase() === hostOf(req).toLowerCase().replace(/:443$/, '');
      } catch { return false; }
    }
    return origin === 'null' ? site === 'same-origin' : true;
  }

  readForm(req) {
    return new Promise((resolve) => {
      let data = '';
      let tooLarge = false;
      req.setEncoding('utf8');
      req.on('data', (c) => { data += c; if (data.length > 4096) { tooLarge = true; req.destroy(); resolve(null); } });
      req.on('end', () => {
        if (tooLarge) return;
        try {
          if (/json/.test(req.headers['content-type'] || '')) resolve(JSON.parse(data || '{}'));
          else resolve(Object.fromEntries(new URLSearchParams(data)));
        } catch { resolve({}); }
      });
      req.on('error', () => resolve(tooLarge ? null : {}));
    });
  }

  /** Shared authentication, lockout and session creation for both web (cookie) and Samsung TV (token) sign-ins. */
  async authenticate(req, ip, rawName, rawPass, { viaTv = false } = {}) {
    const now = Date.now();
    if (now < this.pausedUntil) return { ok: false, code: 429, error: 'Signing in is paused for a while because of too many wrong passwords. Please try again later.' };
    const pre = (this.fails.get(ip) || []).filter((t) => now - t < IP_WINDOW);
    if (pre.length >= IP_MAX) return { ok: false, code: 429, error: 'Too many wrong tries. Wait 15 minutes, then try again.' };
    if (this.hashing >= 2) return { ok: false, code: 503, error: 'Busy for a moment. Please try again.' };
    const name = plainText(rawName, 40).trim().toLowerCase();
    const password = String(rawPass || '').slice(0, 200);
    const user = Object.hasOwn(this.users, name) ? this.users[name] : null;
    this.hashing++;
    let ok = false;
    try { ok = await checkPassword(password, user ? user.hash : DUMMY_HASH); } finally { this.hashing--; }
    if (!ok || !user) {
      // Re-read fails after async scrypt so concurrent failed logins cannot overwrite each other's counts.
      const at = Date.now();
      const mine = (this.fails.get(ip) || []).filter((t) => at - t < IP_WINDOW);
      mine.push(at); this.fails.set(ip, mine);
      this.globalFails = this.globalFails.filter((t) => at - t < ALL_WINDOW).concat(at);
      this.event('failed', `Wrong password for "${name}" from ${ip}${viaTv ? ' (TV app)' : ''}${mine.length >= IP_MAX ? ' (address blocked for 15 minutes)' : ''}`);
      if (this.globalFails.length >= ALL_MAX && at >= this.pausedUntil) {
        this.pausedUntil = at + ALL_WINDOW;
        this.event('alert', `${ALL_MAX} wrong passwords in an hour: signing in is paused for an hour (people already signed in can keep watching)`);
      }
      await sleep(300 + crypto.randomInt(400));
      return { ok: false, code: 401, error: 'Wrong name or password.', name };
    }
    this.fails.delete(ip);
    const token = b64u(crypto.randomBytes(32));
    const media = sha(Remote.mediaKeyOf(token));
    const id = sha(token);
    const sess = { user: user.name, created: now, seen: now, ip, ua: plainText(req.headers['user-agent'], 120), media };
    if (viaTv) sess.app = 'tv';
    this.sessions[id] = sess;
    this.mediaIndex.set(media, id);
    this.saveSessions();
    user.lastLogin = now; user.lastIp = ip;
    if (!user.box) this.savePassword(user, password);
    this.saveUsers();
    this.event('signin', `${user.name} signed in${viaTv ? ' on a TV' : ''} from ${ip}`);
    return { ok: true, token, user: user.name };
  }

  async login(req, res, ip) {
    if (!this.limit(`ip:${ip}`, ANON_PER_MIN)) return this.loginPage(res, 'Too many requests. Please wait a minute.', 429);
    if (!this.sameOrigin(req)) return this.loginPage(res, 'Please try again.', 403);
    const body = await this.readForm(req);
    if (!body) { if (!res.writableEnded && !res.destroyed) { res.writeHead(413, { 'Content-Type': 'text/plain' }); res.end('Too large'); } return; }
    const r = await this.authenticate(req, ip, body.username, body.password, { viaTv: false });
    if (!r.ok) return this.loginPage(res, r.error, r.code, r.name || '');
    res.writeHead(303, { Location: '/', 'Set-Cookie': `${COOKIE}=${r.token}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${Math.round(MAX_AGE_MS / 1000)}`, 'Cache-Control': 'no-store' });
    return res.end();
  }

  logout(req, res, sess) {
    if (sess) {
      delete this.sessions[sess.id];
      if (sess.s.media) this.mediaIndex.delete(sess.s.media);
      this.streams.delete(sess.id);
      const liveSid = this.lives.get(sess.id) || null;
      this.lives.delete(sess.id);
      this.saveSessions();
      try { this.onDropSession(sess.id, liveSid); } catch { /* */ }
    }
    res.writeHead(303, { Location: '/login', 'Set-Cookie': `${COOKIE}=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0`, 'Cache-Control': 'no-store' });
    res.end();
  }

  loginPage(res, message = '', code = 200, name = '') {
    const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    res.writeHead(code, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(`<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="theme-color" content="#0b0b0f"><meta name="apple-mobile-web-app-capable" content="yes"><meta name="apple-mobile-web-app-title" content="Home Stream">
<link rel="apple-touch-icon" href="/icon-180.png"><link rel="icon" href="/icon.svg" type="image/svg+xml"><link rel="manifest" href="/manifest.webmanifest">
<title>Sign in · Home Stream</title>
<style>
*{box-sizing:border-box}html,body{margin:0;min-height:100%;background:#0b0b0f;color:#f4f4f6;font:16px/1.45 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Arial,sans-serif;color-scheme:dark}
body{display:grid;place-items:center;min-height:100vh;padding:24px;background:radial-gradient(circle at 30% 0%,#2a1218 0,#0b0b0f 55%)}
form{width:min(380px,100%);background:#15151c;border:1px solid #262633;border-radius:14px;padding:28px}
.brand{display:flex;align-items:center;gap:8px;font-weight:800;letter-spacing:.08em;font-size:18px;margin-bottom:22px}
.mark{display:grid;place-items:center;width:28px;height:28px;border-radius:7px;font-size:12px;background:linear-gradient(135deg,#ff5a3c,#e0245e);color:#fff}
.brand b{color:#ff5a3c}h1{font-size:22px;margin:0 0 16px}label{display:block;font-size:13px;color:#a3a3b2;margin:12px 0 6px}
input{width:100%;padding:12px 14px;border-radius:8px;border:1px solid #6b6b80;background:#0f0f15;color:#f4f4f6;font-size:16px}
input:focus{outline:2px solid #ff5a3c;outline-offset:1px}
button:focus-visible{outline:3px solid #fff;outline-offset:3px}
button{margin-top:20px;width:100%;padding:12px;border:0;border-radius:8px;background:#fff;color:#000;font-weight:700;font-size:16px;cursor:pointer}
.msg{background:#3a1820;border:1px solid #6b2433;color:#ffd5dc;border-radius:8px;padding:10px 12px;font-size:14px;margin-bottom:6px}
.note{color:#a3a3b2;font-size:13px;margin:18px 0 0;text-align:center}
</style></head><body>
<form method="post" action="/login">
<div class="brand"><span class="mark">&#9654;</span><span>HOME<b>STREAM</b></span></div>
<h1>Sign in</h1>
${message ? `<div class="msg" role="alert">${esc(message)}</div>` : ''}
<label for="u">Name</label><input id="u" name="username" autocomplete="username" autocapitalize="none" autocorrect="off" spellcheck="false" required value="${esc(name)}">
<label for="p">Password</label><input id="p" name="password" type="password" autocomplete="current-password" required>
<button type="submit">Sign in</button>
<p class="note">A private library. Ask its owner for an account.</p>
</form></body></html>`);
  }

  sessionFromToken(token) {
    const id = sha(token);
    const s = this.sessions[id];
    if (!s || s.app !== 'tv') return null; // only TV tokens are accepted in /t/<token>/ URLs
    return this.valid(id, s) ? { id, s, mediaKey: Remote.mediaKeyOf(token) } : null;
  }

  /** The TV app's sign-in: { username, password } as JSON (sent as text/plain, so the TV needs no pre-flight). */
  async tvLogin(req, res, ip) {
    const reply = (code, body) => {
      res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*' });
      res.end(JSON.stringify(body));
    };
    if (!this.limit(`ip:${ip}`, ANON_PER_MIN)) return reply(429, { error: 'Too many requests. Please wait a minute.' });
    // Block cross-site web pages from abusing /tvlogin (Samsung Tizen app sends no Sec-Fetch-Site and file:// or null Origin).
    const site = req.headers['sec-fetch-site'];
    const origin = req.headers.origin;
    if (site === 'cross-site') return reply(403, { error: 'Not allowed' });
    if (origin && /^https?:/i.test(origin)) {
      try {
        const u = new URL(origin);
        if (u.protocol !== 'https:' || u.host.toLowerCase() !== hostOf(req).toLowerCase().replace(/:443$/, '')) return reply(403, { error: 'Not allowed' });
      } catch { return reply(403, { error: 'Not allowed' }); }
    }
    let body = {};
    let tooLarge = false;
    const raw = await new Promise((resolve) => {
      let data = '';
      req.setEncoding('utf8');
      req.on('data', (c) => { data += c; if (data.length > 4096) { tooLarge = true; req.destroy(); resolve(''); } });
      req.on('end', () => resolve(data));
      req.on('error', () => resolve(''));
    });
    if (tooLarge) { if (!res.writableEnded && !res.destroyed) reply(413, { error: 'Too large' }); return; }
    try { body = JSON.parse(raw || '{}') || {}; } catch { body = {}; }
    const r = await this.authenticate(req, ip, body.username, body.password, { viaTv: true });
    if (!r.ok) return reply(r.code, { error: r.error });
    return reply(200, { token: r.token, user: r.user });
  }

  /** A request from the TV app: /t/<token>/<address>. Same rules as a signed-in visitor's, minus the cookie checks. */
  tvRequest(req, res, ip, t, url) {
    res.setHeader('Access-Control-Allow-Origin', '*');
    const plain = (code, text) => { res.writeHead(code, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(req.method === 'HEAD' ? undefined : text); };
    const json = (code, body) => { res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(req.method === 'HEAD' ? undefined : JSON.stringify(body)); };
    const sess = this.sessionFromToken(t[1]);
    if (!sess) {
      if (!this.limit(`ip:${ip}`, ANON_PER_MIN)) return plain(429, 'Too many requests. Please wait a minute.');
      return json(401, { error: 'Please sign in again.', login: true });
    }
    const route = t[2];
    if (route.includes('//')) return plain(400, 'Bad request');
    let names;
    try { names = route.split('/').filter(Boolean).map(decodeURIComponent); } catch { return plain(400, 'Bad request'); }
    if (names[0] === 'm' || !Remote.allowed(names, req.method)) return plain(404, 'Not found');
    if (names[0] !== 'api' && names.some((n, i) => names[i - 2] !== 'media' && BAD_NAME.test(n))) return plain(400, 'Bad request');
    if (names[0] === 'api') {
      const which = names[1];
      const k = Object.hasOwn(RATE, which) ? which : 'other';
      if (!this.limit(`${k}:${sess.id}`, RATE[k])) return json(429, { error: 'Too many requests. Please wait a minute.' });
    }
    req.url = route + url.search;
    const s = sess.s;
    const now = Date.now();
    if (now - s.seen > 60e3 || s.ip !== ip) { s.seen = now; s.ip = ip; this.sessionsDirty = true; }
    const user = this.users[s.user];
    return this.core(req, res, { remote: true, tv: true, user: user.name, role: user.role, sid: sess.id, ip, mediaPrefix: `/m/${sess.mediaKey}` });
  }

  // ------------------------------------------------------------ outside requests
  async onRequest(req, res) {
    secureHeaders(res);
    const ip = cleanIp(req.socket && req.socket.remoteAddress);
    const raw = req.url || '/';
    const plain = (code, text) => { res.writeHead(code, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(req.method === 'HEAD' ? undefined : text); };
    const json = (code, body) => { res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(req.method === 'HEAD' ? undefined : JSON.stringify(body)); };
    const rawPath = raw.split('?')[0];
    // Only requests for this Home Stream's own name: scanners trying the bare internet address get nothing.
    const host = hostOf(req).toLowerCase().replace(/:\d+$/, '').replace(/\.$/, '');
    if (!this.settings.domain || host !== this.fqdn()) return plain(404, 'Not found');
    if (raw.length > 2048 || !raw.startsWith('/') || rawPath.includes('//') || /\\|%5c|%00/i.test(raw) || /(^|\/)(\.|%2e){1,2}(\/|$)/i.test(rawPath)) return plain(400, 'Bad request');
    if (!['GET', 'HEAD', 'POST'].includes(req.method)) return plain(405, 'Not allowed');
    const segs = rawPath.split('/').filter(Boolean);
    let names;
    try { names = segs.map(decodeURIComponent); } catch { return plain(400, 'Bad request'); }
    let url;
    try { url = new URL(raw, 'https://home.stream'); } catch { return plain(400, 'Bad request'); }
    const p = url.pathname;
    const isGet = req.method !== 'POST';

    if (isGet && /^\/clip\/[A-Za-z0-9_-]{43}$/.test(raw)) {
      if (!this.limit('clip:' + ip, 240)) return plain(429, 'Too many requests');
      return this.core(req, res, { remote: true, clip: raw.slice(6) });
    }

    if (p === '/tvlogin' && !isGet) return this.tvLogin(req, res, ip);
    const tvm = TV_PATH.exec(rawPath);
    if (tvm) return this.tvRequest(req, res, ip, tvm, url);
    if (p === '/login') return isGet ? this.loginPage(res) : this.login(req, res, ip);
    if (p === '/robots.txt' && isGet) return plain(200, 'User-agent: *\nDisallow: /\n'); // a private library: keep search engines out
    if (OPEN_FILES.has(p) && isGet) return this.core(req, res, { remote: true, open: true });

    // Video and subtitle addresses carry their own key; everything else needs the sign-in cookie.
    const m = /^\/m\/([A-Za-z0-9_-]{43})(\/([a-z]+)\/.*)$/.exec(p);
    const viaKey = !!(m && MEDIA_ROOTS.includes(m[3]));
    if (m && !viaKey) return plain(404, 'Not found');
    const sess = viaKey ? this.sessionByMediaKey(m[1]) : this.sessionFromCookie(req);
    if (!sess) {
      // Watch Party (lib/party.js): the invite page, and a joined guest's own calls and video addresses. What a guest may do
      // is decided there (a token per guest); nothing else of the library is reachable this way.
      const party = this.partyAddress(p, req.method, names);
      if (party) {
        if (party === 'media' && !this.hasPartyMediaKey(names[1])) {
          if (!this.limit(`ip:${ip}`, ANON_PER_MIN)) return plain(429, 'Too many requests. Please wait a minute.');
          return plain(404, 'Not found');
        }
        const guestCookie = /(?:^|;\s*)__Host-hsp=([A-Za-z0-9_-]{43})(?:;|$)/.exec(req.headers.cookie || '');
        const key = party === 'media' ? `pm:${sha(names[1]).slice(0, 16)}`
          : party === 'emote' ? `pe:${ip}`
          : party === 'page' ? `pp:${ip}`
          : guestCookie ? `pg:${sha(guestCookie[1]).slice(0, 16)}` : `pa:${ip}`;
        const lim = party === 'media' || party === 'emote' ? 1500 : party === 'page' ? 600 : 300;
        if (!this.limit(key, lim)) {
          return party === 'api' ? json(429, { error: 'Too many requests. Please wait a minute.' }) : plain(429, 'Too many requests. Please wait a minute.');
        }
        return this.core(req, res, { remote: true, open: true });
      }
      if (!this.limit(`ip:${ip}`, ANON_PER_MIN)) return plain(429, 'Too many requests. Please wait a minute.');
      if (p === '/logout') return this.logout(req, res, null);
      if (isGet && !viaKey && names[0] !== 'api' && !GET_ROOTS.includes(names[0])) { res.writeHead(303, { Location: '/login', 'Cache-Control': 'no-store' }); return res.end(); }
      return json(401, { error: 'Please sign in again.', login: true });
    }
    if (!isGet) {
      if (!this.sameOrigin(req)) return json(403, { error: 'Not allowed' });
      if (p === '/logout') return this.logout(req, res, sess);
      if (!/^application\/json\b/i.test(req.headers['content-type'] || '')) return json(415, { error: 'Not allowed' });
    }
    const route = viaKey ? m[2] : p;
    const routeNames = viaKey ? names.slice(2) : names;
    if (!Remote.allowed(routeNames, req.method)) return plain(404, 'Not found');
    // File and folder names (not the app's own API, whose item names have a colon in them, nor the name at the end of a
    // /media/<id>/<name> address, which is only for show: that file is found by its id)
    if (routeNames[0] !== 'api' && routeNames.some((n, i) => routeNames[i - 2] !== 'media' && BAD_NAME.test(n))) return plain(400, 'Bad request');
    if (routeNames[0] === 'api') {
      const which = routeNames[1];
      const k = Object.hasOwn(RATE, which) ? which : 'other';
      if (!this.limit(`${k}:${sess.id}`, RATE[k])) return json(429, { error: 'Too many requests. Please wait a minute.' });
    }
    if (viaKey) { req.url = route + url.search; res.setHeader('Access-Control-Allow-Origin', '*'); }

    const s = sess.s;
    const now = Date.now();
    if (now - s.seen > 60e3 || s.ip !== ip) { s.seen = now; s.ip = ip; this.sessionsDirty = true; }
    const user = this.users[s.user];
    return this.core(req, res, { remote: true, user: user.name, role: user.role, sid: sess.id, ip, mediaPrefix: `/m/${sess.mediaKey}` });
  }

  /** Is this a Watch Party address a visitor may use without signing in? 'page', 'emote', 'api' or 'media', else null. */
  partyAddress(p, method, names) {
    const get = method === 'GET' || method === 'HEAD';
    if (names.some((n, i) => names[i - 2] !== 'media' && BAD_NAME.test(n))) return null;
    if (get && (p === '/party' || /^\/party\/(jassub\/((wasm|worker)\/)?)?[\w.-]{1,64}$/.test(p))) return 'page';
    if (get && /^\/emotes\/[\w.-]{1,64}$/.test(p)) return 'emote';
    if (/^\/api\/party\/[a-z]{2,12}$/.test(p) && (get || method === 'POST')) return 'api';
    if (get && /^\/pm\/[A-Za-z0-9_-]{43}\/(media|prep|live|subs|extsubs|fonts|img)\/.+/.test(p)) return 'media';
    return null;
  }

  /** What a signed-in outside visitor may ask for: browsing and playing, nothing that changes Home Stream. */
  static allowed(routeOrSegs, method) {
    const seg = Array.isArray(routeOrSegs) ? routeOrSegs : String(routeOrSegs).split('/').filter(Boolean);
    if (seg.some((s) => s === '.' || s === '..')) return false;
    const [a, b] = seg;
    const al = (a || '').toLowerCase();
    if (al === 'api') {
      if (b === 'party') return seg.length === 3 && /^[a-z]{2,12}$/.test(seg[2]); // Watch Party: lib/party.js checks the rest
      if (method === 'POST') return API_POST.includes(b) && seg.length === 2;
      return API_GET.includes(b) && (b !== 'item' || seg.length === 3) && (!['play', 'preview'].includes(b) || seg.length === 3);
    }
    if (method === 'POST') return false;
    if (GET_ROOTS.includes(a)) return true;
    if (al === 'diag.html' || al === 'login' || al === 'm' || al === 'control' || al === 'clips') return false;
    return true; // the app's own files (server.js serves only files inside public\)
  }

  // ------------------------------------------------------------ used by server.js for outside visitors
  progressOf(user, fileId) { return (this.progress[user] || {})[fileId] || null; }
  progressVersionOf(user) { return this._progressVer.get(user) || 0; }
  progressItemKeys(user) {
    const cached = this._progressItems.get(user);
    const v = this.lib.version || 0;
    if (cached && cached.v === v) return cached.set;
    const set = new Set();
    for (const id of Object.keys(this.progress[user] || {})) {
      const f = this.lib.file(id);
      if (f && f.itemKey) set.add(f.itemKey);
    }
    this._progressItems.set(user, { v, set });
    return set;
  }
  setProgress(user, fileId, position, duration) {
    const f = this.lib.file(fileId);
    if (!f) return;
    const finished = isFinished(position, duration);
    (this.progress[user] = this.progress[user] || {})[f.id] = { position: finished ? 0 : position, duration, finished, updatedAt: Date.now() };
    this._progressVer.set(user, (this._progressVer.get(user) || 0) + 1);
    const cached = this._progressItems.get(user);
    if (cached && f.itemKey) cached.set.add(f.itemKey);
    this.saveProgress();
  }
  migrateProgress(oldId, newId) {
    let changed = false;
    for (const [user, map] of Object.entries(this.progress)) {
      if (!map || !Object.hasOwn(map, oldId)) continue;
      if (!Object.hasOwn(map, newId) || (map[oldId].updatedAt || 0) > (map[newId].updatedAt || 0)) map[newId] = map[oldId];
      delete map[oldId];
      this._progressVer.set(user, (this._progressVer.get(user) || 0) + 1);
      this._progressItems.delete(user);
      changed = true;
    }
    if (changed) this.saveProgress();
  }
  /** Mark files watched or not watched (see Library.markWatched). Not watched also forgets a place kept under a file's old id. */
  markWatched(user, files, watched) {
    const map = (this.progress[user] = this.progress[user] || {});
    const now = Date.now();
    files.forEach((f, i) => {
      if (watched) map[f.id] = { position: 0, duration: f.probe.duration, finished: true, updatedAt: now + i };
      else for (const id of [f.id, ...(this.lib.movedFrom(f.id) || [])]) delete map[id];
    });
    this._progressVer.set(user, (this._progressVer.get(user) || 0) + 1);
    this._progressItems.delete(user);
    this.saveProgress();
  }
  clearProgress(user, itemKeys = null) {
    const map = this.progress[user];
    if (!map) return 0;
    let removed = 0;
    if (Array.isArray(itemKeys) && itemKeys.length) {
      const want = new Set(itemKeys);
      for (const id of Object.keys(map)) {
        const f = this.lib.file(id);
        if (f && want.has(f.itemKey)) { delete map[id]; removed++; }
      }
    } else if (itemKeys == null) {
      removed = Object.keys(map).length;
      delete this.progress[user];
    }
    if (removed) {
      this._progressVer.set(user, (this._progressVer.get(user) || 0) + 1);
      this._progressItems.delete(user);
      this.saveProgress();
    }
    return removed;
  }

  noteStream(ctx, res) {
    let st = this.streams.get(ctx.sid);
    if (!st) { st = { user: ctx.user, role: ctx.role, open: 0, last: 0, since: Date.now(), title: null, ip: ctx.ip }; this.streams.set(ctx.sid, st); }
    st.open++; st.last = Date.now();
    res.on('close', () => { st.open--; st.last = Date.now(); });
  }
  activeStreams() {
    const now = Date.now();
    return [...this.streams.entries()].filter(([, st]) => st.open > 0 || now - st.last < 60e3);
  }
  /** A reason to refuse a new outside stream, or null. You (the owner) are never refused. */
  busyFor(ctx) {
    if (ctx.role === 'owner') return null;
    const others = this.activeStreams().filter(([sid]) => sid !== ctx.sid);
    const max = Math.max(1, Number(this.settings.maxStreams) || 2);
    return others.length >= max ? `Home Stream is busy: ${others.length} ${others.length === 1 ? 'person is' : 'people are'} already watching from outside. Please try again later.` : null;
  }
  notePlay(ctx, title) {
    let st = this.streams.get(ctx.sid);
    if (!st) { st = { user: ctx.user, role: ctx.role, open: 0, last: Date.now(), since: Date.now(), title: null, ip: ctx.ip }; this.streams.set(ctx.sid, st); }
    if (st.title !== title) { st.title = title; st.since = Date.now(); this.event('play', `${ctx.user} is watching ${title}`); }
  }
  maxBitrate() { const m = Number(this.settings.maxMbps) || 0; return m > 0 && this.encoder() ? m * 1e6 : 0; }
  /** One converted (live) stream per sign-in: a new one ends the one before it. */
  noteLive(ctx, liveSid, stop) {
    const prev = this.lives.get(ctx.sid);
    if (prev && prev !== liveSid) stop(prev);
    this.lives.set(ctx.sid, liveSid);
  }
  /** Outside visitors can only stop their own stream. */
  ownsLive(ctx, liveSid) { return this.lives.get(ctx.sid) === liveSid; }

  // ------------------------------------------------------------ the Sharing screen (home network only)
  adminView() {
    const s = this.settings;
    const cert = this.certInfo();
    const now = Date.now();
    const counts = {};
    for (const x of Object.values(this.sessions)) counts[x.user] = (counts[x.user] || 0) + 1;
    return {
      on: !!s.enabled, phase: this.state.phase, error: this.state.error, steps: this.state.steps,
      link: this.hasAddress() ? this.link() : null,
      settings: { domain: s.domain, hasToken: !!s.token, port: s.port, publicPort: s.publicPort, autoRouter: s.autoRouter, maxStreams: s.maxStreams, maxMbps: s.maxMbps, keepAwake: s.keepAwake },
      cert: cert ? { to: cert.to, names: cert.names, valid: cert.names.includes(this.fqdn()) && now < cert.to } : null,
      lanIp: (upnp.lanAddresses().find((a) => !a.virtual) || {}).address || null,
      publicIp: this.publicIp || null, routerIp: this.routerIp || null, publicPort: this.publicPort,
      gpu: !!this.encoder(),
      pausedUntil: now < this.pausedUntil ? this.pausedUntil : null,
      watching: this.activeStreams().map(([, st]) => ({ user: st.user, title: st.title, since: st.since })),
      users: Object.values(this.users).sort((a, b) => (a.role === 'owner' ? -1 : 0) - (b.role === 'owner' ? -1 : 0) || a.name.localeCompare(b.name))
        .map((u) => ({ name: u.name, role: u.role, saved: !!u.box, created: u.created, lastLogin: u.lastLogin || null, lastIp: u.lastIp || null, devices: counts[u.name] || 0 })),
      activity: this.activity.slice(-25).reverse(),
    };
  }

  /** Only the Home Stream page itself, opened by its own address on the home network (not another website). */
  static homePage(req) {
    const host = String(req.headers.host || '').toLowerCase();
    const hostname = host.replace(/:\d+$/, '').replace(/^\[|\]$/g, '');
    const okHost = /^(\d{1,3}\.){3}\d{1,3}$/.test(hostname) || hostname === 'localhost' || hostname === '::1' || /^[a-z0-9-]+(\.(local|lan))?$/.test(hostname);
    if (!okHost) return false;
    const origin = req.headers.origin;
    const site = req.headers['sec-fetch-site'];
    if (site && site !== 'same-origin' && site !== 'none') return false;
    if (origin && origin !== 'null') {
      try { const u = new URL(origin); return u.protocol === 'http:' && u.host.toLowerCase() === host.replace(/:80$/, ''); } catch { return false; }
    }
    return origin === 'null' ? site === 'same-origin' : true;
  }

  async admin(req, res, rest, { readBody, send }) {
    if (!Remote.homePage(req)) return send(res, 403, { error: 'Not allowed' });
    const [what, name, action] = rest;
    if (req.method === 'GET' && !what) return send(res, 200, this.adminView());
    if (req.method !== 'POST') return send(res, 404, { error: 'unknown' });
    if (!/^application\/json\b/i.test(req.headers['content-type'] || '')) return send(res, 415, { error: 'Not allowed' });
    const body = await readBody(req).catch(() => ({}));
    try {
      if (what === 'toggle') {
        if (body.on) { this.turnOn(); await sleep(300); } else await this.turnOff();
        return send(res, 200, this.adminView());
      }
      if (what === 'settings') { await this.updateSettings(body); return send(res, 200, this.adminView()); }
      if (what === 'users' && !name) return send(res, 200, { ...(await this.addUser(body.name, body.role)), view: this.adminView() });
      if (what === 'users' && action === 'password') return send(res, 200, { ...(await this.resetPassword(name)), view: this.adminView() });
      if (what === 'users' && action === 'view') return send(res, 200, { ...this.viewPassword(name), view: this.adminView() });
      if (what === 'users' && action === 'remove') { this.removeUser(name); return send(res, 200, this.adminView()); }
      if (what === 'signout-all') { this.dropSessions(() => true); this.event('account', 'Everyone signed out'); return send(res, 200, this.adminView()); }
      if (what === 'firewall') { this.fixFirewall(); return send(res, 200, this.adminView()); }
      if (what === 'recheck') {
        if (this.settings.enabled && this.state.phase !== 'on') this.turnOn();
        else if (this.settings.enabled) { this.checkFirewall(); await this.openRouter(); }
        return send(res, 200, this.adminView());
      }
    } catch (e) { return send(res, 400, { error: e.message }); }
    return send(res, 404, { error: 'unknown' });
  }

  async updateSettings(b) {
    const s = this.settings;
    const next = { ...s };
    if (b.domain !== undefined) {
      const d = String(b.domain).trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\.duckdns\.org\/?$/, '');
      if (!DUCK_RE.test(d)) throw new Error('The DuckDNS name is the part before .duckdns.org (letters, numbers and dashes).');
      next.domain = d;
    }
    if (b.token !== undefined && String(b.token).trim()) {
      const t = String(b.token).trim();
      if (!TOKEN_RE.test(t)) throw new Error('The DuckDNS token looks like a1b2c3d4-.... Copy it from the top of duckdns.org after signing in.');
      next.token = t;
    }
    if (b.maxStreams !== undefined) next.maxStreams = Math.min(10, Math.max(1, Number(b.maxStreams) || 2));
    if (b.maxMbps !== undefined) next.maxMbps = Math.min(200, Math.max(0, Number(b.maxMbps) || 0));
    if (b.keepAwake !== undefined) next.keepAwake = !!b.keepAwake;
    if (b.autoRouter !== undefined) next.autoRouter = !!b.autoRouter;
    if (b.publicPort !== undefined) { const n = Number(b.publicPort); if (!(n >= 1 && n <= 65535)) throw new Error('Port must be 1 to 65535'); next.publicPort = n; }
    const addressChanged = next.domain !== s.domain || next.token !== s.token;
    if (addressChanged && next.domain && next.token) {
      try { await this.duck({ domains: next.domain, token: next.token }); } catch (e) { throw new Error(`${e.message}. Check the name and token.`); }
    }
    const restart = s.enabled && (addressChanged || next.publicPort !== s.publicPort || next.autoRouter !== s.autoRouter);
    Object.assign(s, next);
    this.saveSettings();
    if (s.enabled) this.keepAwake(s.keepAwake);
    if (restart) { await this.turnOff(); this.turnOn(); }
    this.writeStatus();
  }
}

module.exports = { Remote, newPassword, hashPassword, checkPassword };
