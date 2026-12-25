'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const state = require('../lib/state');
const { Library } = require('../lib/library');

function folder(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-state-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('a damaged state file is read from its last good copy and set aside', (t) => {
  const dir = folder(t);
  const file = path.join(dir, 'users.json');
  state.write(file, JSON.stringify({ kim: 1 }), { mode: 0o600 });
  for (const damage of ['', '{"kim":', '\0\0\0\0', 'null']) {
    fs.writeFileSync(file, damage);
    assert.deepEqual(state.read(file, {}), { kim: 1 });
  }
  assert.ok(fs.readdirSync(dir).some((n) => n.startsWith('users.json.bad-')));
  if (process.platform !== 'win32') assert.equal(fs.statSync(`${file}.bak`).mode & 0o777, 0o600);
  // deleted on purpose: starts empty, the copy does not come back
  fs.unlinkSync(file);
  assert.deepEqual(state.read(file, {}), {});
});

test('the copy follows every save of a small file, so nothing removed can return', async (t) => {
  const file = path.join(folder(t), 'users.json');
  state.write(file, '{"kim":1,"lee":1}');
  await state.writeAsync(file, '{"kim":1}');
  fs.writeFileSync(file, '');
  assert.deepEqual(state.read(file, {}), { kim: 1 });
});

test('a queued save never undoes a later synchronous one, and leaves no temporary files', async (t) => {
  const dir = folder(t);
  const file = path.join(dir, 'progress.json');
  const queued = [state.writeAsync(file, '{"n":1}'), state.writeAsync(file, '{"n":2}')];
  state.write(file, '{"n":3}');
  await Promise.all(queued);
  assert.deepEqual(state.read(file, {}), { n: 3 });
  await state.writeAsync(file, '{"n":4}');
  assert.deepEqual(state.read(file, {}), { n: 4 });
  assert.deepEqual(fs.readdirSync(dir).sort(), ['progress.json', 'progress.json.bak']);
});

test('marking watched, and a fixed title that later episodes follow', async (t) => {
  const dir = folder(t);
  const lib = new Library({ dataDir: dir, mediaDirs: [path.join(dir, 'Media')] });
  lib.fetchMetadata = async () => {};
  const add = (id, name, episode) => {
    const parsed = { type: 'episode', title: name, year: null, season: 1, episode };
    lib.db.files[id] = { id, path: path.join(dir, `${id}.mkv`), root: dir, probe: { duration: 1200 }, parsed, itemKey: lib.itemKeyFor(parsed), addedAt: 1 };
    lib.invalidateIndex(); lib.rebuildItems();
    return lib.db.files[id];
  };
  const files = [add('a', 'Wrong Name', 1), add('b', 'Wrong Name', 2)];
  lib.markWatched(files, true);
  assert.ok(lib.progress.a.finished && lib.progress.b.updatedAt > lib.progress.a.updatedAt);
  lib.markWatched([files[0]], false);
  assert.equal(lib.progress.a, undefined);

  const key = await lib.rematch('show:wrong name', 'Right Name', 2020, 'show', 42);
  assert.equal(key, 'show:right name:2020');
  assert.equal(lib.db.files.a.parsed.tmdbId, 42);
  assert.equal(add('c', 'Wrong Name', 3).itemKey, 'show:right name:2020');
  // and back again, without the two names pointing at each other
  assert.equal(await lib.rematch('show:right name:2020', 'Wrong Name', null, 'show'), 'show:wrong name');
  assert.equal(lib.itemKeyFor({ type: 'episode', title: 'Right Name', year: 2020 }), 'show:wrong name');
  assert.equal(lib.itemKeyFor({ type: 'episode', title: 'Wrong Name' }), 'show:wrong name');
  assert.ok(Object.values(lib.db.files).every((f) => f.itemKey === 'show:wrong name'));
  lib.flush(); // no save left waiting when the folder goes
});

test('versions of one episode share the latest place; other episodes, long double episodes and movies do not', (t) => {
  const dir = folder(t);
  const lib = new Library({ dataDir: dir, mediaDirs: [path.join(dir, 'Media')] });
  const add = (id, parsed, duration = 1200) => { lib.db.files[id] = { id, probe: { duration }, parsed, itemKey: 'x' }; };
  const ep = (season, episode) => ({ type: 'episode', season, episode });
  add('hd', ep(1, 1)); add('uhd', ep(1, 1), 1210); add('double', ep(1, 1), 2400); add('two', ep(1, 2)); add('s2', ep(2, 1));
  add('m1', { type: 'movie' }); add('m2', { type: 'movie' });
  const saved = { uhd: { position: 600, updatedAt: 1 }, m1: { position: 5, updatedAt: 1 } };
  const place = (id) => { const p = lib.sharedProgress(id, (x) => saved[x]); return p && [p.position, p.fileId]; };
  assert.deepEqual(place('hd'), [600, 'uhd']);
  saved.hd = { position: 700, updatedAt: 2 };
  assert.deepEqual(place('uhd'), [700, 'hd']);
  for (const id of ['double', 'two', 's2', 'm2', 'gone']) assert.equal(place(id), null);
  assert.deepEqual(lib.versionsOf(lib.file('hd')).map((f) => f.id), ['hd', 'uhd']); // marked not watched together
});
