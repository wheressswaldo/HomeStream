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

test('removing people, the link, what plays, the queue and ending the party stay with the host', async (t) => {
  const { party, call, join } = await start(t);
  const user = await join(HOME), guest = await join(STRANGER);
  const id = (await call('state', null, guest.token, STRANGER)).body.you.id;
  for (const [route, body] of [['kick', { id }], ['invite', {}], ['host', { idle: true }], ['queue', { clear: true }], ['end', {}]]) assert.equal((await call(route, body, user.token)).code, 404, route);
  assert.equal(party.party.people.size, 3);
  assert.equal(party.party.state.fileId, 'f');
});

function setup(t) {
  // Files 100 apart are versions of the same movie.
  const party = new Party({ lib: { file: (id) => (/^f\d+$/.test(id) ? { id, path: __filename, itemKey: `m${id.slice(1) % 100}`, parsed: { type: 'movie' } } : null) }, plan: async () => ({ code: 200, body: {} }) });
  t.after(() => { party.end(); clearInterval(party.timer); });
  const host = party.start('Host').token;
  const call = async (token, route, body) => {
    let out;
    const req = { method: body ? 'POST' : 'GET', headers: { 'x-party-token': token } };
    await party.api(req, {}, [route], {}, {}, { readBody: async () => body, send: (res, code, b) => { out = { code, body: b }; } });
    return out;
  };
  const add = (title, ...ids) => call(host, 'queue', { title, files: ids.map((id) => ({ fileId: id, sub: `sub ${id}` })) });
  const queue = async () => (await call(host, 'state')).body.queue;
  const ids = async () => (await queue()).map((q) => q.fileId);
  return { party, host, call, add, queue, ids };
}
const range = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => `f${from + i}`);

test('the host queues, removes and clears titles; guests only see their names', async (t) => {
  const { party, host, call, add, queue, ids } = setup(t);
  const guest = 'g'.repeat(43);
  party.addPerson(guest, 'guest', 'Guest');
  assert.deepEqual((await add('A', 'f1')).body, { added: 1 });
  await add('B', 'f2');
  assert.deepEqual((await queue())[0], { id: 1, title: 'A', sub: 'sub f1', missing: false, watched: false, playing: false, fileId: 'f1' });
  assert.deepEqual((await call(guest, 'state')).body.queue, (await queue()).map(({ fileId, ...rest }) => rest));
  for (const body of [{ files: [{ fileId: 'f3' }] }, { remove: 1 }, { move: 2, before: 1 }, { clear: true }]) assert.equal((await call(guest, 'queue', body)).code, 404);

  assert.equal((await call(host, 'queue', { remove: 1 })).code, 200);
  assert.equal((await call(host, 'queue', { remove: 1 })).code, 404);
  assert.deepEqual(await ids(), ['f2']);
  assert.equal((await call(host, 'queue', { clear: true })).code, 200);
  assert.deepEqual(await ids(), []);
});

test('a series joins its queued episodes in order, without duplicates or moving other titles', async (t) => {
  const { add, ids } = setup(t);
  await add('Movie', 'f90'); await add('Show', 'f3'); await add('Other', 'f91'); await add('Show', 'f1');
  assert.deepEqual((await add('Show', 'f1', 'f2', 'f3', 'f4', 'f4')).body, { added: 2 });
  assert.deepEqual(await ids(), ['f90', 'f1', 'f2', 'f3', 'f4', 'f91']);
  assert.deepEqual((await add('Show', 'f1', 'f2', 'f3', 'f4')).body, { added: 0 });
  assert.deepEqual(await ids(), ['f90', 'f1', 'f2', 'f3', 'f4', 'f91']);
});

test('the queue holds 20: the earliest episodes that fit, and never drops a queued one', async (t) => {
  const { add, ids } = setup(t);
  await add('Show', 'f30');
  assert.deepEqual((await add('Show', ...range(1, 30))).body, { added: 19 });
  assert.deepEqual(await ids(), [...range(1, 19), 'f30']);
  assert.deepEqual((await add('Movie', 'f90')).body, { added: 0 });
});

test('unknown files are refused', async (t) => {
  const { host, call, add, ids } = setup(t);
  assert.equal((await add('X', 'nope')).code, 404);
  for (const files of [undefined, [], [null], 'f1']) assert.equal((await call(host, 'queue', { files })).code, 404);
  await add('Show', 'f1', 'nope', 'f2');
  assert.deepEqual(await ids(), ['f1', 'f2']);
});

/** The queue in short: * is playing, + is watched. */
const brief = (queue) => queue.map((q) => q.fileId + (q.playing ? '*' : '') + (q.watched ? '+' : '')).join(' ');

test('played titles stay in the queue: highlighted while playing, watched once near the end', async (t) => {
  const { host, call, add, queue } = setup(t);
  const play = (fileId, pos) => call(host, 'host', { fileId, pos, duration: 3000, playing: true });
  await add('Show', 'f1', 'f2', 'f3');
  await play('f8', 2980);
  await call(host, 'queue', { take: 1 });
  await play('f8', 2990); // the previous video's last report can come after the click
  await play('f1', 0);
  assert.equal(brief(await queue()), 'f8+ f1* f2 f3');
  await play('f1', 2900);
  assert.equal(brief(await queue()), 'f8+ f1*+ f2 f3');
  await add('Show', 'f1'); // again, at the end; the first stays watched
  await play('f1', 2950);
  assert.equal(brief(await queue()), 'f8+ f1*+ f2 f3 f1');
  await call(host, 'queue', { take: 2 });
  await play('f2', 100); // skipped before its end
  await play('f3', 0); // from its own page
  assert.equal(brief(await queue()), 'f8+ f1+ f2 f3* f1');
  await play('f3', 2900);
  assert.equal(brief(await queue()), 'f8+ f1+ f2 f3*+ f1');
  await call(host, 'queue', { take: 4 });
  await play('f1', 0);
  await call(host, 'host', { idle: true });
  assert.equal(brief(await queue()), 'f8+ f1+ f2 f3+ f1');
});

test('what the host plays is highlighted, in any version, or joins at the top even when the queue is full', async (t) => {
  const { host, call, add, queue } = setup(t);
  const play = async (fileId) => (await call(host, 'host', { fileId, title: 'X', sub: 'Y', pos: 0, duration: 3000 }));
  await add('Show', ...range(1, 18));
  await play('f102');
  assert.match(brief(await queue()), /^f1 f102\* f3 /);
  await play('f50');
  assert.match(brief(await queue()), /^f50\* f1 f102 f3 /);
  assert.deepEqual([(await queue())[0].title, (await queue())[0].sub], ['X', 'Y']);
  await add('Movie', 'f60');
  await play('f70');
  await play('f70');
  assert.match(brief(await queue()), /^f70\* f50 f1 /);
  assert.equal((await queue()).length, 21);
  assert.deepEqual((await add('Movie', 'f80')).body, { added: 0 });
});

test('the host moves entries, and later additions keep that order', async (t) => {
  const { host, call, add, ids } = setup(t);
  await add('Show', 'f1', 'f2', 'f3'); await add('Movie', 'f90');
  const move = async (id, before) => (await call(host, 'queue', { move: id, before })).code;
  assert.equal(await move(3, 1), 200);
  assert.equal(await move(1, 0), 200);
  assert.deepEqual(await ids(), ['f3', 'f2', 'f90', 'f1']);
  assert.deepEqual([await move(9, 1), await move(1, 9), await move(1, 1)], [404, 404, 404]);
  await add('Other', 'f91');
  await add('Show', 'f1', 'f2', 'f3', 'f4');
  assert.deepEqual(await ids(), ['f3', 'f2', 'f90', 'f1', 'f4', 'f91']);
});

test('a series never joins above the entry that is playing, and watched entries count toward the 20', async (t) => {
  const { host, call, add, queue } = setup(t);
  await add('Show', 'f3'); await add('Movie', 'f90');
  await call(host, 'queue', { take: 1 });
  await call(host, 'host', { fileId: 'f3', pos: 0, duration: 3000 });
  await add('Show', 'f1', 'f2', 'f3', 'f4');
  assert.equal(brief(await queue()), 'f3* f1 f2 f4 f90');
  await call(host, 'host', { fileId: 'f3', pos: 2990, duration: 3000 });
  assert.deepEqual((await add('Other', ...range(10, 40))).body, { added: 15 });
  assert.deepEqual((await add('Other', 'f50')).body, { added: 0 });
});

test('a show that goes on after the end of the queue joins below, not at the top', async (t) => {
  const { host, call, add, queue } = setup(t);
  const play = (fileId, itemKey) => call(host, 'host', { fileId, itemKey, pos: 0, duration: 3000 });
  await add('Show', 'f1', 'f2');
  await play('f1', 'show'); await play('f2', 'show'); await play('f3', 'show'); await play('f4', 'show');
  assert.equal(brief(await queue()), 'f1 f2 f3 f4*');
  await play('f9', 'movie');
  assert.equal(brief(await queue()), 'f9* f1 f2 f3 f4');
  await play('f5', 'show');
  assert.equal(brief(await queue()), 'f5* f9 f1 f2 f3 f4');
  await call(host, 'host', { idle: true });
  await play('f6', 'show'); // picked from its page
  assert.match(brief(await queue()), /^f6\* f5 /);
});

test('a show also goes on below the watched entries after the playing one was removed', async (t) => {
  const { host, call, add, queue } = setup(t);
  const play = (fileId, pos) => call(host, 'host', { fileId, itemKey: 'show', pos, duration: 3000 });
  await add('Show', 'f1', 'f2');
  await play('f1', 2990); await play('f2', 0);
  await call(host, 'queue', { remove: 2 });
  await play('f3', 0);
  assert.equal(brief(await queue()), 'f1+ f3*');
});

test('the title already playing is not queued, unless its entry was watched', async (t) => {
  const { host, call, add, queue } = setup(t);
  const play = (pos) => call(host, 'host', { fileId: 'f1', pos, duration: 3000 });
  await play(0);
  assert.deepEqual((await add('Show', 'f1')).body, { added: 0 });
  assert.deepEqual((await add('Show', 'f1', 'f2')).body, { added: 1 });
  assert.equal(brief(await queue()), 'f1* f2');
  await call(host, 'queue', { remove: 1 });
  assert.deepEqual((await add('Show', 'f1')).body, { added: 0 });
  await call(host, 'host', { idle: true });
  await add('Show', 'f1');
  await play(2990);
  assert.deepEqual((await add('Show', 'f1')).body, { added: 1 });
  assert.equal(brief(await queue()), 'f2 f1*+ f1');
});

test('a queued title whose file is missing is marked and kept, and can play once the file is back', async (t) => {
  const { party, host, call, add, queue, ids } = setup(t);
  await add('Show', 'f1', 'f2', 'f3');
  const now = { f1: { id: 'f9', itemKey: 'show:renamed', path: __filename }, f2: { id: 'f2', itemKey: 'x', path: `${__filename}.gone` } };
  party.lib.file = (id) => now[id] || null; // converted and renamed; deleted a moment ago; forgotten by the library
  const marks = async () => (await queue()).map((q) => !!q.missing);
  await party.checkQueue();
  assert.deepEqual(await marks(), [false, true, true]);
  assert.deepEqual((await call(host, 'queue', { take: 1 })).body, { fileId: 'f9', itemKey: 'show:renamed' });
  assert.deepEqual((await call(host, 'queue', { take: 2 })).body, { missing: true });
  assert.deepEqual(await ids(), ['f9', 'f2', 'f3']);
  now.f9 = now.f1;
  now.f2.path = __filename;
  await party.checkQueue();
  assert.deepEqual(await marks(), [false, false, true]);
  assert.equal((await call(host, 'queue', { take: 2 })).body.fileId, 'f2');
});

test('stopping remembers the stopped queue entry for the host, and clears on play, remove or clear', async (t) => {
  const { party, host, call, add } = setup(t);
  const guest = 'g'.repeat(43);
  party.addPerson(guest, 'guest', 'Guest');
  await add('Show', 'f1', 'f2', 'f3');
  const hostState = async () => (await call(host, 'state')).body;
  assert.deepEqual([(await hostState()).queueLast, (await hostState()).queueResume], [0, false]);

  await call(host, 'host', { fileId: 'f2', pos: 600, duration: 3000, playing: true });
  await call(host, 'host', { idle: true });
  assert.deepEqual([(await hostState()).queueLast, (await hostState()).queueResume], [2, true]);
  assert.equal((await call(guest, 'state')).body.queueLast, undefined);

  await call(host, 'host', { fileId: 'f2', pos: 2950, duration: 3000, playing: true });
  assert.deepEqual([(await hostState()).queueLast, (await hostState()).queueResume], [0, false]);
  await call(host, 'host', { idle: true });
  assert.deepEqual([(await hostState()).queueLast, (await hostState()).queueResume], [2, false]);

  await call(host, 'queue', { remove: 2 });
  assert.deepEqual([(await hostState()).queueLast, (await hostState()).queueResume], [0, false]);

  await call(host, 'host', { fileId: 'f3', pos: 100, duration: 3000, playing: true });
  await call(host, 'host', { idle: true });
  assert.equal((await hostState()).queueLast, 3);
  await call(host, 'queue', { clear: true });
  assert.deepEqual([(await hostState()).queueLast, (await hostState()).queueResume], [0, false]);
});
