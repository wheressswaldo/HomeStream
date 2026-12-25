'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { Party } = require('../lib/party');

const HOME = {}; const OUTSIDE = { remote: true, user: 'Ann', sid: 'ann-session' }; const STRANGER = { remote: true, open: true };

/** A party with its host connected and playing. */
async function start(t) {
  const party = new Party({ lib: { file: (id) => ({ id }) }, plan: async () => ({ code: 200, body: {} }), links: () => ({ outside: null, lan: 'http://pc' }) });
  t.after(() => { party.end(); clearInterval(party.timer); });
  async function call(route, body, token, ctx = HOME) {
    const req = { method: body ? 'POST' : 'GET', headers: { host: 'pc', 'content-type': 'application/json', ...(token && { 'x-party-token': token }) }, socket: {} };
    const out = { cookie: null };
    const res = { setHeader: (k, v) => { out.cookie = v; } };
    await party.api(req, res, [route], ctx, {}, { readBody: async () => body, send: (_res, code, answer) => Object.assign(out, { code, body: answer }), ip: '1.1.1.1' });
    return out;
  }
  /** Opens a live connection for this token: the `act` events it receives. */
  function listen(token) {
    const acts = [];
    const res = Object.assign(new EventEmitter(), { writeHead() {}, end() { res.writableEnded = true; }, write: (s) => { const m = /^event: act\ndata: (.*)/.exec(s); if (m) acts.push(JSON.parse(m[1])); return true; } });
    party.openEvents(Object.assign(new EventEmitter(), { httpVersionMajor: 2 }), res, party.identify({ headers: { 'x-party-token': token } }).person, 0);
    return { acts, close: () => res.emit('close') };
  }
  const host = (await call('start', { name: 'Host' })).body.token;
  await call('host', { fileId: 'f', title: 'Low Tide', pos: 10, duration: 600, playing: true }, host);
  const join = async (ctx) => {
    const r = await call('join', { name: 'Someone', token: party.party.link }, null, ctx);
    assert.equal(r.code, 200);
    return { ...r, token: r.body.token || /hsp=([^;]+)/.exec(r.cookie)[1] };
  };
  return { party, call, listen, host, join, hostLive: listen(host) };
}

test('an invite link makes a user of someone at home or signed in, and a guest of anyone else', async (t) => {
  const { party, call, join } = await start(t);
  const kind = async (who, ctx) => (await call('state', null, who.token, ctx)).body.you.kind;
  const home = await join(HOME), ann = await join(OUTSIDE), stranger = await join(STRANGER);
  assert.deepEqual([await kind(home, HOME), await kind(ann, OUTSIDE), await kind(stranger, STRANGER)], ['member', 'member', 'guest']);
  assert.deepEqual([home.cookie, ann.cookie, stranger.body.token], [null, null, undefined]);
  party.revokeSession('ann-session');
  assert.equal((await call('state', null, ann.token, OUTSIDE)).code, 410);
});

test('a user plays, pauses and seeks through the host, and everyone hears who it was', async (t) => {
  const { call, listen, join, host, hostLive } = await start(t);
  const user = await join(HOME), live = listen(user.token);
  for (const body of [{ action: 'pause' }, { action: 'play' }, { action: 'seek', pos: 90 }, { action: 'seek', pos: 1e9 }, { action: 'seek', pos: -5 }]) {
    assert.equal((await call('control', { ...body, fileId: 'f' }, user.token)).code, 200);
  }
  assert.deepEqual(hostLive.acts.map((a) => [a.action, a.pos, a.name]), [['pause', null, 'Someone'], ['play', null, 'Someone'], ['seek', 90, 'Someone'], ['seek', 600, 'Someone'], ['seek', 0, 'Someone']]);
  assert.deepEqual(live.acts, hostLive.acts);
  await call('control', { action: 'pause', fileId: 'f' }, host);
  assert.equal(live.acts.at(-1).name, 'Host');
});

test('guests, unknown commands, an old title and a flood are refused', async (t) => {
  const { call, join, hostLive } = await start(t);
  const guest = await join(STRANGER), user = await join(HOME);
  for (const action of ['play', 'pause', 'seek']) assert.equal((await call('control', { action, pos: 1, fileId: 'f' }, guest.token, STRANGER)).code, 403);
  assert.equal((await call('control', { action: 'pause', fileId: 'f' })).code, 401);
  for (const body of [{ action: 'stop' }, { action: 'seek' }, { action: 'seek', pos: '9' }, { action: 'seek', pos: NaN }]) assert.equal((await call('control', { ...body, fileId: 'f' }, user.token)).code, 400);
  assert.equal((await call('control', { action: 'pause', fileId: 'g' }, user.token)).code, 409);
  assert.deepEqual(hostLive.acts, []);
  const codes = [];
  for (let i = 0; i < 21; i++) codes.push((await call('control', { action: 'pause', fileId: 'f' }, user.token)).code);
  assert.deepEqual([codes[19], codes[20]], [200, 429]);
});

test('without the host connected, a user is told so', async (t) => {
  const { call, join, hostLive } = await start(t);
  const user = await join(HOME);
  hostLive.close();
  assert.equal((await call('control', { action: 'pause', fileId: 'f' }, user.token)).code, 409);
});

test('removing people, the link, what plays and ending the party stay with the host', async (t) => {
  const { party, call, join } = await start(t);
  const user = await join(HOME), guest = await join(STRANGER);
  const id = (await call('state', null, guest.token, STRANGER)).body.you.id;
  for (const [route, body] of [['kick', { id }], ['invite', {}], ['host', { idle: true }], ['end', {}]]) assert.equal((await call(route, body, user.token)).code, 404, route);
  assert.equal(party.party.people.size, 3);
  assert.equal(party.party.state.fileId, 'f');
});
