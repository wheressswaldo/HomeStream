'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Jobs } = require('../lib/jobs');

/** A running party re-wrap that started at part 0 `ago` seconds ago and has made parts up to `next` (parts of 9 s). */
function session(next, ago) {
  const n = 100;
  const v = { copy: true, n, starts: Array.from({ length: n }, (_, i) => i * 9), f: { probe: { duration: n * 9 } }, runStart: 0, next, runList: [], lastSwitch: Date.now() - ago * 1000 };
  const s = { vod: v, dir: '.', sharedKey: 'party', proc: { exitCode: null, signalCode: null } };
  const jobs = Object.create(Jobs.prototype);
  const runs = [];
  Object.assign(jobs, { live: new Map([['x', s]]), copyReady: async () => null, vodRun: (_s, k) => { runs.push(k); v.runStart = k; v.next = k; v.lastSwitch = Date.now(); } });
  return { jobs, runs };
}

test('a party seek past what the throttled re-wrap has made starts it again there, once for all viewers', async () => {
  const { jobs, runs } = session(7, 2);
  await Promise.all([jobs.vodSegment('x', 16, 400), jobs.vodSegment('x', 16, 400)]);
  assert.deepEqual(runs, [16]);
});

test('the next parts, and parts the first burst covers, are waited for', async () => {
  for (const [next, ago, i] of [[7, 2, 8], [0, 1.6, 5]]) {
    const { jobs, runs } = session(next, ago);
    await jobs.vodSegment('x', i, 300);
    assert.deepEqual(runs, []);
  }
});

test('parts asked for together do not restart the re-wrap past the first of them', async () => {
  const { jobs, runs } = session(7, 2);
  await Promise.all([8, 9, 10, 11].map((i) => jobs.vodSegment('x', i, 300)));
  assert.deepEqual(runs, []);
});

test('the last piece is found when ffmpeg could not replace its list', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-list-'));
  try {
    const list = '#EXTM3U\n#EXTINF:6.0,\nr0-000000.m4s\n#EXTINF:6.0,\nr0-000001.m4s\n';
    fs.writeFileSync(path.join(dir, 'run-0.m3u8'), list);
    fs.writeFileSync(path.join(dir, 'run-0.m3u8.tmp'), `${list}#EXTINF:4.0,\nr0-000002.m4s\n#EXT-X-ENDLIST\n`);
    const run = { at: 0, list: 'run-0.m3u8', stopped: false, base: null, cacheSig: '', cacheVal: null, proc: { exitCode: null } };
    const s = { dir, vod: { kf: [0, 6, 12], f: { path: 'x.mkv' } } };
    const ends = () => { const p = Jobs.prototype.copyPieces(s, run); return [p.list.map((x) => x.end), p.ended]; };
    assert.deepEqual(ends(), [[6, 12], false]); // still running: the .tmp may be half written
    run.proc.exitCode = 0;
    assert.deepEqual(ends(), [[6, 12, 16], true]);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
