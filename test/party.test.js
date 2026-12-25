'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Party } = require('../lib/party');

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
