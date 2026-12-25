'use strict';
const test = require('node:test');
const assert = require('node:assert');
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
