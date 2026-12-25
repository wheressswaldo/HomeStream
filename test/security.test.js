'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Remote } = require('../lib/remote');
const { Party } = require('../lib/party');
const { Clips } = require('../lib/clips');
const { Profiles } = require('../lib/profiles');

test('Remote blocks host/LAN-only routes outside and guards prototype user keys', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-sec-'));
  try {
    const r = new Remote({ dataDir: tmp, port: 8420 }, { handle: () => {}, lib: { version: 1, file: () => null } });
    // Host/LAN-only boundaries must stay blocked from outside HTTPS
    for (const [p, m] of [['/control', 'GET'], ['/control/status', 'GET'], ['/clips', 'GET'], ['/clips/list', 'GET'], ['/api/admin/sharing', 'GET'], ['/api/rescan', 'POST'], ['/api/item/abc/rematch', 'POST'], ['/diag.html', 'GET']]) {
      assert.equal(Remote.allowed(p, m), false, `expected ${m} ${p} blocked remotely`);
    }
    // Prototype keys like "constructor" must not resolve as existing users or mutate Object
    await assert.rejects(() => r.resetPassword('constructor'), /No such account/);
    assert.throws(() => r.removeUser('constructor'), /No such account/);
    assert.equal(Object.hasOwn(Object, 'hash'), false);
    // Progress migration moves saved positions across MKV replacement / moves
    r.progress['profile:p1'] = { old1: { position: 120, duration: 600, finished: false, updatedAt: 1000 } };
    r.migrateProgress('old1', 'new1');
    assert.equal(r.progressOf('profile:p1', 'old1'), null);
    assert.equal(r.progressOf('profile:p1', 'new1').position, 120);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Watch Party guests reach the subtitle renderer and the fonts, and still nothing else', () => {
  const address = (p, method = 'GET') => Remote.prototype.partyAddress(p, method, p.split('/').filter(Boolean));
  for (const p of ['jassub.js', 'worker/worker.js', 'wasm/jassub-worker.wasm']) assert.equal(address(`/party/jassub/${p}`), 'page', p);
  assert.equal(address('/party/jassub/jassub.js', 'POST'), null);
  const key = 'k'.repeat(43);
  assert.equal(address(`/pm/${key}/fonts/${'a'.repeat(32)}.ttf`), 'media');
  for (const p of ['/party/other/x.js', '/party/jassub/other/x.js', '/party/jassub/wasm/x/y.js', '/party/jassub/../x.js', '/vendor/jassub/jassub.js', '/vendor/hls.min.js', '/fonts/a.ttf', '/api/library', '/api/preview/f', '/api/admin/sharing', '/control', '/clips', `/pm/${key}/api/library`, `/pm/${key}/vendor/hls.min.js`]) assert.equal(address(p), null, p);

  const person = { hash: 'h', planFile: 'now' };
  const party = { party: { state: { fileId: 'now' } }, byToken: new Map([['h', person]]) };
  const allowed = (...parts) => Party.prototype.mediaAllowed.call(party, person, parts);
  assert.ok(allowed('subs', 'now', 'fonts.json') && allowed('subs', 'now', '0.ass') && allowed('fonts', 'a.ttf'));
  for (const parts of [['subs', 'other', 'fonts.json'], ['subs', 'other', '0.ass'], ['media', 'other'], ['api', 'library'], ['api', 'preview', 'now'], ['vendor', 'hls.min.js']]) assert.equal(allowed(...parts), false, parts.join('/'));
  party.byToken.clear(); // removed from the party
  assert.equal(allowed('fonts', 'a.ttf'), false);
});

test('Party.sameSite handles default ports and rejects bare Origin: null', () => {
  const p = new Party({ lib: { file: () => null }, plan: async () => ({ code: 404, body: {} }), stopLive: () => {}, log: () => {} });
  assert.equal(p.sameSite({ headers: { origin: 'https://example.org', host: 'example.org:443' }, socket: { encrypted: true } }, { remote: true }), true);
  assert.equal(p.sameSite({ headers: { origin: 'http://192.168.1.5', host: '192.168.1.5:80' }, socket: { encrypted: false } }, { remote: false }), true);
  assert.equal(p.sameSite({ headers: { origin: 'null', host: 'example.org' }, socket: { encrypted: true } }, { remote: true }), false);
  assert.equal(p.sameSite({ headers: { origin: 'https://evil.test', host: 'example.org' }, socket: { encrypted: true } }, { remote: true }), false);
});

test('Clips.scan returns empty list when clipsDir does not exist yet and Profiles survives corrupt JSON', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-clips-empty-'));
  try {
    const c = new Clips({ clipsDir: path.join(tmp, 'Game Clips'), dataDir: tmp, ffmpegPath: 'ffmpeg' });
    assert.deepEqual(await c.scan(), []);
    fs.writeFileSync(path.join(tmp, 'profiles.json'), '{not-valid-json');
    const prof = new Profiles(tmp);
    assert.deepEqual(prof.groups, {});
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Home page check accepts home-network names only', () => {
  const ok = (host, headers = {}) => Remote.homePage({ headers: { host, ...headers } });
  for (const h of ['192.168.1.5:8420', 'localhost:8420', 'my-pc:8420', 'my-pc.local:8420', 'my-pc.lan:8420']) assert.equal(ok(h), true, h);
  for (const h of ['example.com:8420', 'my-pc.lan.example.com:8420', 'a.b.lan:8420', 'my-pcxlan.com']) assert.equal(ok(h), false, h);
  assert.equal(ok('my-pc.lan:8420', { origin: 'http://my-pc.lan:8420', 'sec-fetch-site': 'same-origin' }), true);
  assert.equal(ok('my-pc.lan:8420', { origin: 'http://example.com' }), false);
});
