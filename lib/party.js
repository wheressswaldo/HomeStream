'use strict';
// Watch Party (Kong, Dec 15 2026): one shared viewing at a time, run by whoever starts it.
//
//  - The host (any real user: on the home network, or signed in from outside) starts the party in the app and then plays
//    things as usual; the player reports play / pause / seek to /api/party/host. Everyone else follows that state.
//  - Real users (home network or signed-in accounts) see "Active Watch Party" on the home screen and join with one tap.
//  - Friends without an account join through a link: https://<name>.duckdns.org:8443/party/<token>.
//      * The token is 256 random bits. It lives in memory only (never on disk, never in a log), only its hash is kept.
//      * Opening the link shows the same small page whether the token is good, used up or made up; only the "Join"
//        button (a POST with a name) spends it. So link previews, scanners and bots can't use it up or learn anything.
//      * There is ONE link for the whole party (no per-use limit: Kong asked for a reusable link). The host can show it
//        again any time, or make a new one if it leaks (the old one then stops working). It dies with the party.
//      * Joining sets a cookie (random, HttpOnly, Secure outside); the token leaves the address bar at once.
//      * A guest can ONLY: read the party's state, chat, and play the one title the party is watching, through addresses
//        of the form /pm/<key>/... that open only that file's video/subtitles (see mediaAllowed). No library, no search.
//  - Three roles, by a person's `kind`: 'host' runs the party; 'member' (a user: on the home network or signed in, however
//    they came in) may also play, pause and seek; 'guest' (anyone else with the link) only watches and chats. The host's
//    player stays the one everybody follows: a member's command (/api/party/control) goes to it as an `act` event.
//  - The host can line up titles to play next. Everyone sees their names; the host's player starts the first one when a
//    video ends, so what guests may open still follows only what is playing.
//  - State and chat push live over SSE (/api/party/events) with automatic HTTP polling fallback, so sync stays sub-second behind any proxy or TV.
//  - Everything is in memory: a restart ends the party. Parties also end after 12 hours or when the host has been gone
//    for 10 minutes. At most 10 people (Kong).
//
// Identity: every participant holds a random 256-bit token (guests: cookie; real users and the TV: sent as the
// X-Party-Token header, or ?pt= for the TV, whose cross-origin requests can't carry custom headers without a pre-flight).
const crypto = require('crypto');
const fs = require('fs');
const { isFinished } = require('./library');

const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const same = (a, b) => crypto.timingSafeEqual(Buffer.from(sha(a)), Buffer.from(sha(b)));
const rnd = () => crypto.randomBytes(32).toString('base64url');
const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;
const FILE_RE = /^[\w-]{1,48}$/;
const ART_RE = /^\/(?:img|localimg)\/[\w.%/-]{1,200}$/;
const MAX_PEOPLE = 10;
const HOST_GONE_MS = 10 * 60e3;
const MAX_AGE_MS = 12 * 3600e3; // a party lasts 12 hours at most (Kong: that is the total length, not an idle limit)
const ACTIVE_MS = 20e3; // a participant not heard from for this long is shown as gone
const DROP_MS = 15 * 60e3; // and removed after this long
const AWAY_MS = 15e3; // the host not heard from for this long: everyone's picture pauses
const CHAT_KEEP = 300;
const ACTIONS = new Set(['play', 'pause', 'seek']);
const MAX_QUEUE = 20;
const REACTIONS = new Set(['😂', '😱', '🔥', '😭', '❤️', '👏']);
const JOIN_FAILS = 8; const JOIN_WINDOW = 15 * 60e3;
const MEDIA_ROOTS = new Set(['media', 'prep', 'live', 'subs', 'extsubs', 'fonts', 'img']);

/** A display name: printable text, no control or direction-changing characters, at most 24 characters. */
function cleanName(s, fallback = 'Guest') {
  const t = String(s == null ? '' : s).normalize('NFKC').replace(/[\u0000-\u001f\u007f-\u009f​-‏‪-‮⁦-⁩﻿]/g, '').replace(/\s+/g, ' ').trim();
  return Array.from(t).slice(0, 24).join('') || fallback;
}
function cleanText(s, max) {
  return Array.from(String(s == null ? '' : s).normalize('NFC').replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f​-‏‪-‮⁦-⁩﻿]/g, '').replace(/\r?\n+/g, ' ').replace(/[ \t]+/g, ' ').trim()).slice(0, max).join('');
}
function cookieOf(req) {
  const secure = !!(req.socket && req.socket.encrypted);
  const re = secure ? /(?:^|;\s*)__Host-hsp=([A-Za-z0-9_-]{43})(?:;|$)/ : /(?:^|;\s*)hsp=([A-Za-z0-9_-]{43})(?:;|$)/;
  const m = re.exec(req.headers.cookie || '');
  return m ? m[1] : null;
}
const resClosed = (res) => !!(res.writableEnded || res.destroyed || res.closed || (res.stream && (res.stream.closed || res.stream.destroyed)));
const sseBackedUp = (res) => ((res.stream ? res.stream.writableLength : res.writableLength) || 0) > 256 * 1024;
const num = (v, lo, hi) => { const n = Number(v); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : lo; };

class Party {
  /**
   * @param {object} o
   * @param {object} o.lib the library (a file must exist to be played)
   * @param {(fileId, q, ctx, ip) => Promise<{code, body}>} o.plan the app's own "how to play this file here" (server.js)
   * @param {(sid: string) => void} o.stopLive ends a converted stream
   * @param {() => void} o.onChange the party started, ended or changed what it watches (apps refresh their row)
   * @param {(req) => {outside: string|null, lan: string|null}} o.links the web addresses invites can use
   * @param {(line: string) => void} o.log
   */
  constructor(o) {
    Object.assign(this, { lib: o.lib, planFor: o.plan, stopLive: o.stopLive || (() => {}), onChange: o.onChange || (() => {}), links: o.links, log: o.log || (() => {}) });
    this.party = null;
    this.byToken = new Map(); // sha256(token) -> person
    this.byMedia = new Map(); // sha256(media key) -> person (guests only)
    this.sse = new Map(); // ServerResponse -> { person, ping, since }
    this.lastAway = false;
    this.lastActiveSig = '';
    this.tomb = new Map(); // sha256(token) -> { why, until }: told "the party ended" / "you were removed" for a few minutes
    this.fails = new Map(); // ip -> times of failed joins
    this.timer = setInterval(() => this.sweep(), 3e3);
    if (this.timer.unref) this.timer.unref();
  }

  // ------------------------------------------------------------ identity and views
  identify(req, q) {
    const t = req.headers['x-party-token'] || (q && q.pt) || cookieOf(req);
    if (!t || !TOKEN_RE.test(String(t))) return {};
    const h = sha(t);
    const person = this.byToken.get(h);
    if (person && this.party) return { person };
    const gone = this.tomb.get(h);
    return gone ? { gone } : {};
  }
  byMediaKey(key) { return TOKEN_RE.test(String(key)) ? this.byMedia.get(sha(key)) || null : null; }
  /** Which of the party's files and streams a guest's /pm/<key>/ address may open (parts: ['media', id, ...]). */
  mediaAllowed(person, parts) {
    const [root, id] = parts;
    if (!person || !this.party || this.byToken.get(person.hash) !== person || !MEDIA_ROOTS.has(root)) return false;
    if (root === 'fonts' || root === 'img') return true; // content-addressed fonts and posters
    if (root === 'live') return person.live === id;
    const st = this.party.state;
    return !!id && (id === person.planFile || (!!st && id === st.fileId));
  }
  /** Is this person still an active member of the current party (and optionally still watching fileId)? */
  isActiveMember(person, fileId = null) {
    if (!person || !this.party || this.byToken.get(person.hash) !== person) return false;
    if (fileId && (!this.party.state || this.party.state.fileId !== fileId)) return false;
    return true;
  }
  /** Revoke Watch Party access when an outside account session is deleted/reset/signed out. */
  revokeSession(sid) {
    const P = this.party;
    if (!P || !sid) return;
    if (P.hostSid === sid) { this.end('ended'); return; }
    let changed = false;
    for (const p of [...P.people.values()]) {
      if (p.remoteSid === sid) {
        this.removePerson(p, 'ended');
        this.say(`${p.name} left.`);
        changed = true;
      }
    }
    if (changed) this.broadcast();
  }
  /** Is this request from the host while they are signed in from outside the home network? */
  isOutsideHost(ctx) { return !!(this.party && this.party.hostSid && ctx.remote && !ctx.guest && ctx.sid === this.party.hostSid); }
  /** Is any other active participant still using this live stream id? (Shared Watch Party sessions stay alive while anyone watches.) */
  liveInUse(sid, except = null) {
    if (!this.party || !sid) return false;
    for (const p of this.party.people.values()) if (p !== except && p.live === sid) return true;
    return false;
  }
  noteLive(person, sid, fileId = null) {
    if (!person) return;
    if (person.live && person.live !== sid) {
      const old = person.live;
      person.live = null;
      person.liveFile = null;
      if (!this.liveInUse(old, person)) this.stopLive(old);
    }
    person.live = sid;
    person.liveFile = fileId || null;
  }
  stopPartyLives(exceptFileId = null) {
    if (!this.party) return;
    const seen = new Set();
    for (const p of this.party.people.values()) {
      if (p.live && (!exceptFileId || p.liveFile !== exceptFileId)) {
        seen.add(p.live);
        p.live = null;
        p.liveFile = null;
      }
    }
    for (const sid of seen) if (!this.liveInUse(sid)) this.stopLive(sid);
  }
  active(p, now = Date.now()) { return p.kind === 'host' || now - p.seen < ACTIVE_MS; }
  host() { return this.party ? [...this.party.people.values()].find((p) => p.kind === 'host') : null; }

  summary(person) {
    const P = this.party;
    if (!P) return null;
    const st = P.state; const now = Date.now(); const host = this.host();
    return {
      id: P.id, host: host ? host.name : '', startedAt: P.created, title: st ? st.title : '', sub: st ? st.sub : '', art: st ? st.art : '',
      itemKey: st ? st.itemKey : '', fileId: st ? st.fileId : '', hasContent: !!st, watching: [...P.people.values()].filter((p) => this.active(p, now)).length,
      mine: !!person && person.kind === 'host',
    };
  }

  hostIsAway(host, P = this.party, now = Date.now()) {
    if (!host) return true;
    const staleSeen = now - host.seen > AWAY_MS;
    const stalePlay = !!(P && P.state && P.state.playing && now - P.state.at > AWAY_MS);
    return staleSeen || stalePlay;
  }
  evictIdleSlot(now = Date.now()) {
    const P = this.party;
    if (!P || P.people.size < MAX_PEOPLE) return false;
    let oldest = null;
    for (const p of P.people.values()) {
      if (p.kind !== 'host' && now - p.seen > ACTIVE_MS * 2 && (!oldest || p.seen < oldest.seen)) oldest = p;
    }
    if (!oldest) return false;
    this.removePerson(oldest, null);
    this.say(`${oldest.name} left.`);
    return true;
  }

  // ------------------------------------------------------------ the party
  start(name, hostSid) {
    if (this.party) return { error: 'A watch party is already going.', code: 409 };
    const key = rnd();
    const id = crypto.randomBytes(4).toString('hex');
    const P = { id, created: Date.now(), people: new Map(), link: rnd(), chat: [], chatSeq: 0, reactSeq: 0, queue: [], queueSeq: 0, queueNow: 0, queueLast: 0, queueResume: false, queueTaken: null, queueMoved: false, state: null, lastActive: Date.now(), hostSid: hostSid || null };
    this.party = P;
    this.lastAway = false;
    this.lastActiveSig = '';
    const host = this.addPerson(key, 'host', cleanName(name, 'Host'), { remoteSid: hostSid || null });
    this.say(`${host.name} started a watch party.`);
    this.log(`started by ${host.name} (${id})`);
    this.onChange();
    return { token: key, party: this.summary(host) };
  }
  addPerson(token, kind, name, extra = {}) {
    const P = this.party;
    const taken = new Set([...P.people.values()].map((p) => p.name.toLowerCase()));
    let n = name; let i = 2;
    while (taken.has(n.toLowerCase())) n = `${Array.from(name).slice(0, 20).join('')} ${i++}`;
    const person = { id: crypto.randomBytes(4).toString('hex'), hash: sha(token), kind, name: n, seen: Date.now(), joined: Date.now(), sent: [], reacts: [], acts: [], live: null, liveFile: null, planFile: null, remoteSid: null, ...extra };
    P.people.set(person.id, person);
    this.byToken.set(person.hash, person);
    if (kind === 'guest') {
      person.mediaKey = crypto.createHmac('sha256', token).update('party-media').digest('base64url');
      this.byMedia.set(sha(person.mediaKey), person);
    }
    return person;
  }
  /** Push live Watch Party state & chat immediately to every connected SSE client (sub-second sync). */
  broadcast() {
    const P = this.party;
    if (!P || !this.sse.size) return;
    const now = Date.now();
    const host = this.host();
    if (!host) return;
    const shared = {
      now, host, hostAway: this.hostIsAway(host, P, now),
      activePeople: [...P.people.values()].filter((p) => this.active(p, now)),
      endsAt: P.created + MAX_AGE_MS,
    };
    for (const [res, client] of [...this.sse]) {
      if (resClosed(res) || sseBackedUp(res)) { this.closeSse(res); continue; }
      try {
        const data = this.stateFor(client.person, client.since, shared);
        client.since = data.chatSeq;
        res.write(`event: sync\ndata: ${JSON.stringify(data)}\n\n`);
        if (sseBackedUp(res)) this.closeSse(res);
      } catch { this.closeSse(res); }
    }
  }
  /** Push a one-off event (a floating reaction, someone's play, pause or seek) immediately to every connected SSE participant. */
  broadcastEvent(name, data) {
    if (!this.party || !this.sse.size) return;
    const frame = `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const [res] of [...this.sse]) {
      if (resClosed(res) || sseBackedUp(res)) { this.closeSse(res); continue; }
      try {
        res.write(frame);
        if (sseBackedUp(res)) this.closeSse(res);
      } catch { this.closeSse(res); }
    }
  }
  closeSse(res, endMsg = null) {
    const c = this.sse.get(res);
    if (!c) return;
    this.sse.delete(res);
    clearInterval(c.ping);
    if (resClosed(res)) return;
    try {
      if (endMsg) res.write(`event: ended\ndata: ${JSON.stringify(endMsg)}\n\n`);
      res.end();
    } catch { /* already closed */ }
  }
  closePersonSse(person, why) {
    const msg = why ? { why, error: why === 'kicked' ? 'The host removed you from the watch party.' : 'The watch party has ended.' } : null;
    for (const [res, c] of [...this.sse]) if (c.person === person) this.closeSse(res, msg);
  }
  openEvents(req, res, person, since) {
    if (resClosed(res)) return;
    // Cap concurrent SSE streams per participant (max 3) so reconnect loops or abusive clients cannot exhaust memory.
    const mine = [];
    for (const [r, c] of this.sse) if (c.person === person) mine.push(r);
    while (mine.length >= 3) this.closeSse(mine.shift());
    const h = { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' };
    if (req.httpVersionMajor < 2) h.Connection = 'keep-alive';
    res.writeHead(200, h);
    res.write('retry: 1500\n\n');
    const init = this.stateFor(person, since);
    const client = { person, since: init.chatSeq, ping: null };
    client.ping = setInterval(() => {
      if (!this.party || this.byToken.get(person.hash) !== person) return this.closeSse(res, { why: 'ended', error: 'The watch party has ended.' });
      if (resClosed(res) || sseBackedUp(res)) return this.closeSse(res);
      try {
        if (res.write(': ping\n\n')) person.seen = Date.now();
        else if (sseBackedUp(res)) this.closeSse(res);
      } catch { this.closeSse(res); }
    }, 10e3);
    if (client.ping.unref) client.ping.unref();
    this.sse.set(res, client);
    const drop = () => this.closeSse(res);
    req.on('close', drop);
    res.on('close', drop);
    try { res.write(`event: sync\ndata: ${JSON.stringify(init)}\n\n`); } catch { this.closeSse(res); }
  }

  removePerson(person, why) {
    const P = this.party;
    if (!P || !P.people.delete(person.id)) return;
    this.byToken.delete(person.hash);
    if (person.mediaKey) this.byMedia.delete(sha(person.mediaKey));
    if (person.live) {
      const old = person.live;
      person.live = null;
      person.liveFile = null;
      if (!this.liveInUse(old, person)) this.stopLive(old);
    }
    this.closePersonSse(person, why);
    if (why) this.tomb.set(person.hash, { why, until: Date.now() + 10 * 60e3 });
  }
  end(why = 'ended') {
    const P = this.party;
    if (!P) return;
    for (const person of [...P.people.values()]) this.removePerson(person, why);
    for (const res of [...this.sse.keys()]) this.closeSse(res, { why, error: 'The watch party has ended.' });
    this.party = null;
    this.lastAway = false;
    this.lastActiveSig = '';
    this.log(`ended (${why}, ${P.id})`);
    this.onChange();
  }
  say(text) { this.push({ name: '', kind: 'system', text }); }
  push(m) {
    const P = this.party;
    if (!P) return null;
    const msg = { id: ++P.chatSeq, t: Date.now(), name: m.name, kind: m.kind, text: m.text };
    P.chat.push(msg);
    if (P.chat.length > CHAT_KEEP) P.chat.splice(0, P.chat.length - CHAT_KEEP);
    return msg;
  }
  sweep() {
    const now = Date.now();
    for (const [h, t] of this.tomb) if (t.until < now) this.tomb.delete(h);
    for (const [ip, list] of this.fails) { const keep = list.filter((t) => now - t < JOIN_WINDOW); if (keep.length) this.fails.set(ip, keep); else this.fails.delete(ip); }
    const P = this.party;
    if (!P) return;
    const host = this.host();
    if (now - P.created > MAX_AGE_MS) return this.end('timeout');
    if (!host || now - host.seen > HOST_GONE_MS) return this.end('host-gone');
    let changed = false;
    for (const p of [...P.people.values()]) {
      if (p.kind !== 'host' && now - p.seen > DROP_MS) { this.removePerson(p, null); this.say(`${p.name} left.`); changed = true; }
    }
    const away = this.hostIsAway(host, P, now);
    if (away !== this.lastAway) { this.lastAway = away; changed = true; }
    const activeSig = [...P.people.values()].filter((p) => this.active(p, now)).map((p) => p.id).join(',');
    if (activeSig !== this.lastActiveSig) { this.lastActiveSig = activeSig; changed = true; }
    if (changed) this.broadcast();
    this.checkQueue();
  }

  // ------------------------------------------------------------ HTTP: /api/party/<route>
  /**
   * @param {object} ctx { open: true } for visitors with no sign-in (guests), else a real user (home network or account)
   * @param {{readBody: Function, send: Function, ip: string}} io
   */
  async api(req, res, parts, ctx, q, io) {
    const { readBody, send, ip } = io;
    const route = parts[0] || '';
    const isPost = req.method === 'POST';
    const real = !ctx.open && !ctx.guest;
    const json = (code, body) => send(res, code, body, { 'Cache-Control': 'no-store' });
    const body = async () => {
      if (!isPost) return {};
      try { return (await readBody(req)) || {}; } catch { return {}; }
    };
    if (isPost && !this.sameSite(req, ctx)) {
      this.log(`blocked POST /api/party/${route}: origin=${req.headers.origin || ''} site=${req.headers['sec-fetch-site'] || ''} ua=${String(req.headers['user-agent'] || '').slice(0, 80)}`);
      return json(403, { error: 'Not allowed' });
    }

    // --- no sign-in needed: the invite link's "Join" button
    if (route === 'join' && isPost) return await this.join(req, res, await body(), ip, json, real ? ctx : null);

    // --- real users only
    if (route === 'info' && !isPost) {
      if (!real) return json(404, { error: 'unknown api' });
      const { person } = this.identify(req, q);
      return json(200, { party: this.summary(person) });
    }
    if (route === 'start' && isPost) {
      if (!real) return json(404, { error: 'unknown api' });
      if (!/^application\/json\b/i.test(req.headers['content-type'] || '')) return json(415, { error: 'Not allowed' });
      const b = await body();
      const r = this.start(cleanName(b.name || ctx.user, 'Host'), ctx.remote ? ctx.sid : null);
      if (r.error) return json(r.code, { error: r.error, party: this.summary(null) });
      return json(200, r);
    }
    if (route === 'enter' && isPost) {
      if (!real) return json(404, { error: 'unknown api' });
      const b = await body();
      if (!this.party) return json(404, { error: 'There is no watch party right now.' });
      if (this.party.people.size >= MAX_PEOPLE && !this.evictIdleSlot()) return json(409, { error: 'The watch party is full.' });
      const token = rnd();
      const app = cleanName(b.app || '', '').slice(0, 12);
      const rawName = app === 'tv' && ctx.user ? `${ctx.user} (TV)` : (b.name || ctx.user);
      const person = this.addPerson(token, 'member', cleanName(rawName, 'Viewer'), { app, remoteSid: ctx.remote ? ctx.sid : null });
      this.say(`${person.name} joined.`);
      this.broadcast();
      return json(200, { token, name: person.name, party: this.summary(person) });
    }

    // --- everything else: a participant with a token (read POST body before checking mutable party state to avoid TOCTOU races)
    const b = isPost ? await body() : {};
    const { person, gone } = this.identify(req, q);
    if (!person) return json(gone ? 410 : 401, { error: gone ? (gone.why === 'kicked' ? 'The host removed you from the watch party.' : 'The watch party has ended.') : 'This watch party isn\'t available.', ended: !!gone });
    // If an outside host/member's Home Stream account session was revoked/logged out, reject their lingering party token.
    if (person.remoteSid && ctx.open) return json(401, { error: 'Please sign in again.', ended: true });
    person.seen = Date.now();
    const P = this.party;
    if (!P) return json(410, { error: 'The watch party has ended.', ended: true });
    P.lastActive = person.seen;
    const isHost = person.kind === 'host';

    if (route === 'ping' && !isPost) return json(200, { t: Date.now() });
    if (route === 'events' && !isPost) return this.openEvents(req, res, person, Number(q.since) || 0);
    if (route === 'state' && !isPost) return json(200, this.stateFor(person, Number(q.since) || 0));
    if (route === 'chat' && isPost) {
      const text = cleanText(b.text, 500);
      if (!text) return json(400, { error: 'Empty message' });
      const now = Date.now();
      person.sent = person.sent.filter((t) => now - t < 10e3);
      if (person.sent.length >= 6) return json(429, { error: 'Slow down a little.' });
      person.sent.push(now);
      const m = this.push({ name: person.name, kind: person.kind, text });
      if (!m) return json(410, { error: 'The watch party has ended.', ended: true });
      this.broadcast();
      return json(200, { ok: true, id: m.id });
    }
    if (route === 'react' && isPost) {
      const emoji = String(b.emoji || '').trim();
      if (!REACTIONS.has(emoji)) return json(400, { error: 'Unknown reaction' });
      const now = Date.now();
      person.reacts = person.reacts.filter((t) => now - t < 5e3);
      if (person.reacts.length >= 8) return json(429, { error: 'Slow down a little.' });
      person.reacts.push(now);
      const r = { id: ++P.reactSeq, emoji, name: person.name, kind: person.kind, t: now };
      this.broadcastEvent('react', r);
      return json(200, { ok: true, id: r.id });
    }
    if (route === 'control' && isPost) {
      if (person.kind === 'guest') return json(403, { error: 'Guests can\'t control playback.' });
      const act = String(b.action || '');
      const seek = act === 'seek';
      if (!ACTIONS.has(act) || (seek && !(typeof b.pos === 'number' && Number.isFinite(b.pos)))) return json(400, { error: 'Unknown command' });
      const st = P.state;
      if (!st || String(b.fileId) !== st.fileId) return json(409, { error: 'The host is playing something else now.' });
      const now = Date.now();
      person.acts = person.acts.filter((t) => now - t < 5e3);
      if (person.acts.length >= 20) return json(429, { error: 'Slow down a little.' });
      const host = this.host();
      if (!isHost && (this.hostIsAway(host, P, now) || ![...this.sse].some(([r, c]) => c.person === host && !resClosed(r)))) {
        return json(409, { error: 'The host isn\'t connected right now.' });
      }
      person.acts.push(now);
      // Everyone shows who did it. The host's player also does it, unless it was the host's own, and reports back as usual.
      this.broadcastEvent('act', { action: act, pos: seek ? num(b.pos, 0, st.duration || 1e6) : null, fileId: st.fileId, by: person.id, name: person.name });
      return json(200, { ok: true });
    }
    if (route === 'plan' && !isPost) {
      const st = P.state;
      if (!st) return json(404, { error: 'Nothing is playing yet.' });
      const f = this.lib.file(st.fileId);
      if (!f) return json(404, { error: 'This title isn\'t available.' });
      if (person.planning) return json(429, { error: 'Already starting playback, please wait a moment.' });
      person.planning = true;
      person.planFile = f.id;
      // High-bitrate files (> partyMaxMbps) get bitrate-capped to 1080p for Watch Party viewers (server.js playPlan)
      const pctx = person.kind === 'guest' ? { remote: true, guest: true, person, user: person.name, sid: `g:${person.id}`, mediaPrefix: `/pm/${person.mediaKey}`, ip }
        : person.kind === 'member' ? { ...ctx, party: true, person } : { ...ctx, person };
      let r;
      try { r = await this.planFor(f.id, q, pctx, ip); } finally { person.planning = false; }
      if (!this.isActiveMember(person)) return json(410, { error: 'The watch party has ended.', ended: true });
      return json(r.code, r.body);
    }
    if (route === 'leave' && isPost) {
      if (isHost) return json(400, { error: 'The host ends the party instead.' });
      this.removePerson(person, 'left');
      this.say(`${person.name} left.`);
      this.broadcast();
      return json(200, { ok: true });
    }

    // --- host only
    if (!isHost) return json(404, { error: 'unknown api' });
    if (route === 'host' && isPost) {
      this.setState(b);
      return json(200, { ok: true });
    }
    if (route === 'queue' && isPost) {
      if (b.remove) {
        const i = P.queue.findIndex((x) => x.id === b.remove);
        if (i < 0) return json(404, { error: 'That is no longer in the queue.' });
        P.queue.splice(i, 1);
        if (b.remove === P.queueNow) P.queueNow = 0;
        if (b.remove === P.queueLast) { P.queueLast = 0; P.queueResume = false; }
      } else if (b.take) {
        // The host's player starts this one. The answer says where it is now: it may have been moved, renamed or converted since.
        const q = P.queue.find((x) => x.id === b.take);
        const f = q && await this.queuedFile(q);
        if (!P.queue.includes(q)) return json(404, { error: 'That is no longer in the queue.' });
        q.missing = !f;
        if (f) {
          q.fileId = f.id;
          if (P.state && P.state.fileId === f.id) P.queueNow = q.id; else P.queueTaken = { id: q.id, fileId: f.id };
        }
        this.broadcast();
        return json(200, f ? { fileId: f.id, itemKey: f.itemKey } : { missing: true });
      } else if (b.move) {
        const q = P.queue.find((x) => x.id === b.move);
        const next = P.queue.find((x) => x.id === b.before);
        if (!q || q === next || (b.before && !next)) return json(404, { error: 'That is no longer in the queue.' });
        P.queue.splice(P.queue.indexOf(q), 1);
        P.queue.splice(next ? P.queue.indexOf(next) : P.queue.length, 0, q);
        P.queueMoved = true;
      } else if (b.clear) {
        P.queue = []; P.queueNow = 0; P.queueLast = 0; P.queueResume = false;
      } else {
        const added = this.enqueue(b);
        if (added < 0) return json(404, { error: 'This title isn\'t available.' });
        this.broadcast();
        return json(200, { added });
      }
      this.broadcast();
      return json(200, { ok: true });
    }
    if (route === 'invite' && isPost) {
      // The party's one link: the same address for the whole party, shown again whenever the host asks.
      // { renew: true } makes a new one (the old one stops working; people already inside stay).
      if (b.renew) { P.link = rnd(); this.log('link renewed'); }
      const base = this.links(req);
      const urls = { outside: base.outside ? `${base.outside}/party/${P.link}` : null, lan: base.lan ? `${base.lan}/party/${P.link}` : null };
      return json(200, { url: urls.outside || urls.lan, outside: !!urls.outside, lan: urls.lan, expires: P.created + MAX_AGE_MS });
    }
    if (route === 'kick' && isPost) {
      const target = P.people.get(String(b.id));
      if (!target || target.kind === 'host') return json(404, { error: 'Not found' });
      this.removePerson(target, 'kicked');
      this.say(`${target.name} was removed.`);
      this.broadcast();
      return json(200, { ok: true });
    }
    if (route === 'end' && isPost) {
      this.end('ended');
      return json(200, { ok: true });
    }
    return json(404, { error: 'unknown api' });
  }

  /** Was this POST sent by Home Stream's own pages (not by another website)? The TV app (packaged Tizen/file:// pages) is allowed too. */
  sameSite(req, ctx) {
    const origin = req.headers.origin;
    const site = req.headers['sec-fetch-site'];
    const ua = req.headers['user-agent'] || '';
    if (ctx && ctx.tv) return true; // outside TV app authenticated by 256-bit /t/<token>/ URL (no cookies)
    if (!(ctx && ctx.remote)) {
      if (/SMART-TV|Tizen/i.test(ua)) return true; // LAN Samsung Tizen .wgt sends widget://, file://, null, or localhost origins
      if (origin && /^(file|app|tizen|wgt|widget):/i.test(origin)) return true;
    }
    if (site && site !== 'same-origin' && site !== 'none') return false;
    if (!origin) return true;
    if (origin === 'null') return site === 'same-origin';
    const proto = req.socket && req.socket.encrypted ? 'https:' : 'http:';
    const host = String(req.headers.host || req.headers[':authority'] || '').toLowerCase().replace(proto === 'https:' ? /:443$/ : /:80$/, '');
    try { const u = new URL(origin); return u.protocol === proto && u.host.toLowerCase() === host; } catch { return false; }
  }

  // ------------------------------------------------------------ joining by link
  /** @param {object|null} ctx a real user who opened the link (home network or account): they join as one, not as a guest */
  async join(req, res, b, ip, json, ctx = null) {
    const now = Date.now();
    const bad = async () => {
      const list = (this.fails.get(ip) || []).filter((t) => now - t < JOIN_WINDOW);
      list.push(now); this.fails.set(ip, list);
      await new Promise((r) => setTimeout(r, 400 + crypto.randomInt(400)));
      if (resClosed(res)) return;
      return json(403, { error: 'This link isn\'t valid any more. Ask the host for the current one.' });
    };
    if ((this.fails.get(ip) || []).filter((t) => now - t < JOIN_WINDOW).length >= JOIN_FAILS) return json(429, { error: 'Too many tries. Please wait a while.' });
    const token = String(b.token || '');
    const P = this.party;
    if (!P || !TOKEN_RE.test(token) || !same(token, P.link)) return await bad();
    // If this browser already holds a guest cookie in the current party, replace that prior slot instead of leaking a ghost.
    const existingTok = cookieOf(req);
    const prior = existingTok ? this.byToken.get(sha(existingTok)) : null;
    if (prior && prior.kind === 'guest' && P.people.has(prior.id)) this.removePerson(prior, null);
    if (P.people.size >= MAX_PEOPLE && !this.evictIdleSlot(now)) return json(409, { error: 'The watch party is full.' });
    const mine = rnd();
    const person = this.addPerson(mine, ctx ? 'member' : 'guest', cleanName(b.name, 'Guest'), ctx ? { remoteSid: ctx.remote ? ctx.sid : null } : { ip });
    this.say(`${person.name} joined.`);
    this.broadcast();
    if (ctx) return json(200, { ok: true, name: person.name, token: mine }); // held by the page, as after /enter
    const secure = !!(req.socket && req.socket.encrypted);
    res.setHeader('Set-Cookie', `${secure ? '__Host-hsp' : 'hsp'}=${mine}; Path=/; HttpOnly; SameSite=Lax${secure ? '; Secure' : ''}`);
    this.log(`guest joined: ${person.name}`);
    return json(200, { ok: true, name: person.name });
  }

  // ------------------------------------------------------------ queue
  /** Queue one title's files in the order given, skipping those still waiting to play. Those move in line with the rest,
   *  starting where the first of them was; once the host has moved entries by hand they stay put, and new ones follow the
   *  last of them. Never lands above the entry that is playing, where it would be passed over. When not all fit, the
   *  earliest do. @returns {number} how many were added, -1 if none exist */
  enqueue(b) {
    const P = this.party;
    const files = new Map((Array.isArray(b.files) ? b.files : []).filter((f) => f && FILE_RE.test(String(f.fileId)) && this.lib.file(String(f.fileId))).map((f) => [String(f.fileId), f]));
    if (!files.size) return -1;
    if (!P.queue.length) P.queueMoved = false;
    const waiting = new Map(P.queue.filter((q) => !q.watched).map((q) => [q.fileId, q]));
    let room = MAX_QUEUE - P.queue.length; let added = 0;
    const group = [];
    for (const [fileId, f] of files) {
      const q = waiting.get(fileId);
      const playing = P.state && P.state.fileId === fileId && !P.queue.some((x) => x.fileId === fileId); // watched entries can be queued again
      if (q) { if (!P.queueMoved && q.id !== P.queueNow) group.push(q); } else if (!playing && room > 0) {
        room--; added++;
        group.push({ id: ++P.queueSeq, fileId, title: cleanText(b.title, 200), sub: cleanText(f.sub, 200) });
      }
    }
    if (!added) return 0;
    const spots = P.queue.flatMap((q, i) => (!q.watched && files.has(q.fileId) ? [i] : []));
    let at = !spots.length ? P.queue.length : P.queueMoved ? spots[spots.length - 1] + 1 : spots[0];
    at = Math.max(at, P.queue.findIndex((q) => q.id === P.queueNow) + 1);
    const stays = (q) => !group.includes(q);
    P.queue = [...P.queue.slice(0, at).filter(stays), ...group, ...P.queue.slice(at).filter(stays)];
    return added;
  }

  /** Whether two files are versions of the same movie or episode. */
  sameVideo(a, b) {
    const f = this.lib.file(a); const g = this.lib.file(b);
    return !!f && !!g && (f.id === g.id || (!!f.itemKey && f.itemKey === g.itemKey && (!f.parsed || f.parsed.type !== 'episode' || this.lib.versionsOf(f).some((v) => v.id === g.id))));
  }
  /** Point the queue at what the host just started: its entry, else a new one at the top, even when the queue is full. The
   *  episode a show goes on with at the end of the queue joins below instead, or the whole queue would play again after it. */
  queuePlaying(st, prev) {
    const P = this.party;
    const same = P.queue.filter((x) => this.sameVideo(x.fileId, st.fileId));
    let q = same.find((x) => P.queueTaken && P.queueTaken.fileId === st.fileId && x.id === P.queueTaken.id) || same.find((x) => !x.watched) || same[0];
    if (!q) {
      const at = P.queue.findIndex((x) => x.id === P.queueNow);
      // Without a playing entry (the host removed it), the end is when only watched or missing ones are left.
      const atEnd = at < 0 ? P.queue.every((x) => x.watched || x.missing) : P.queue.slice(at + 1).every((x) => x.missing);
      const goesOn = atEnd && prev && st.itemKey && prev.itemKey === st.itemKey;
      P.queue.splice(!goesOn ? 0 : at < 0 ? P.queue.length : at + 1, 0, q = { id: ++P.queueSeq, title: st.title, sub: st.sub });
    }
    q.fileId = this.lib.file(st.fileId).id; q.missing = false;
    P.queueNow = q.id;
    P.queueTaken = null;
  }

  /** A queued title's file, or null when it isn't there (deleted, or its drive is away). */
  async queuedFile(q) {
    const f = this.lib.file(q.fileId);
    return f && f.path && await fs.promises.access(f.path).then(() => f, () => null);
  }
  /** Mark queued titles whose file is missing, and unmark those that are back. */
  async checkQueue() {
    if (!this.party || this.checkingQueue) return; // a sleeping drive can take longer to answer than the time between checks
    this.checkingQueue = true;
    let changed = false;
    for (const q of [...this.party.queue]) {
      const missing = !await this.queuedFile(q);
      if (missing !== !!q.missing) { q.missing = missing; changed = true; }
    }
    this.checkingQueue = false;
    if (changed) this.broadcast();
  }

  // ------------------------------------------------------------ state
  setState(b) {
    const P = this.party;
    if (!P) return;
    if (b.idle || !b.fileId) {
      if (P.state) {
        // Remember where the host stopped so "Start Party" can pick up here (or at the next entry if this one finished).
        P.queueLast = P.queueNow;
        P.queueResume = !!P.queueNow && !isFinished(P.state.pos, P.state.duration);
        P.state = null; P.queueNow = 0;
        for (const p of P.people.values()) p.planFile = null;
        this.stopPartyLives();
        this.say('The host stopped playing. Back to the waiting room.');
        this.onChange();
        this.broadcast();
      }
      return;
    }
    const fileId = String(b.fileId);
    if (!FILE_RE.test(fileId) || !this.lib.file(fileId)) return;
    const prev = P.state;
    const st = {
      fileId, itemKey: cleanText(b.itemKey, 200), title: cleanText(b.title, 200), sub: cleanText(b.sub, 200),
      art: typeof b.art === 'string' && ART_RE.test(b.art) ? b.art : '',
      pos: num(b.pos, 0, 1e6), duration: num(b.duration, 0, 1e6), playing: !!b.playing, at: Date.now(),
      seq: (prev ? prev.seq : 0) + (prev && prev.fileId === fileId ? 0 : 1),
    };
    P.state = st;
    const wasAway = this.lastAway;
    if (this.lastAway) this.lastAway = false;
    const changedFile = !prev || prev.fileId !== fileId;
    P.queueLast = 0; P.queueResume = false;
    if (changedFile) {
      this.queuePlaying(st, prev);
      for (const p of P.people.values()) p.planFile = null;
      if (prev) this.stopPartyLives(fileId);
      this.say(`Now playing: ${st.title}${st.sub ? ` · ${st.sub}` : ''}`);
      this.onChange();
    }
    // Only on reaching the end, so that the same title queued again during its last minutes stays unwatched.
    if (isFinished(st.pos, st.duration) && (changedFile || !isFinished(prev.pos, prev.duration))) {
      for (const q of P.queue) if (q.id === P.queueNow) q.watched = true;
    }
    // Skip redundant 2s broadcasts when paused at the exact same position and nothing else changed.
    if (!changedFile && !wasAway && prev && !prev.playing && !st.playing && Math.abs(st.pos - prev.pos) < 0.05) return;
    this.broadcast();
  }
  stateFor(person, since, shared = null) {
    const P = this.party;
    const now = shared ? shared.now : Date.now();
    const host = shared ? shared.host : this.host();
    const activePeople = shared ? shared.activePeople : [...P.people.values()].filter((p) => this.active(p, now));
    const people = activePeople.map((p) => ({ id: p.id, name: p.name, kind: p.kind, you: p === person }));
    const chat = since >= P.chatSeq ? [] : P.chat.filter((m) => m.id > since).slice(-100);
    const out = {
      now, id: P.id, host: host ? host.name : '', hostAway: shared ? shared.hostAway : this.hostIsAway(host, P, now),
      you: { id: person.id, name: person.name, kind: person.kind },
      state: P.state, chat, chatSeq: P.chatSeq, people,
      queue: P.queue.map(({ id, fileId, title, sub, missing, watched }) => ({
        id, title, sub, missing: !!missing, watched: !!watched, playing: id === P.queueNow, ...(person.kind === 'host' && { fileId }),
      })),
    };
    out.endsAt = shared ? shared.endsAt : P.created + MAX_AGE_MS; out.max = MAX_PEOPLE; out.queueMax = MAX_QUEUE;
    if (person.kind === 'host') { out.queueLast = P.queueLast; out.queueResume = !!P.queueResume; }
    return out;
  }
}

module.exports = { Party, cleanName, TOKEN_RE };
