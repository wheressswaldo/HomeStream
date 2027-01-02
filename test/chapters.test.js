'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { detectSkips } = require('../lib/chapters');

const skipsOf = (...list) => detectSkips(list.map(([t, s], i) => ({ t, s, e: list[i + 1] ? list[i + 1][1] : 1560 })), 1560)
  .map((x) => [x.label, x.start, x.end]);

test('an epilogue after the ending is not skipped with it', () => {
  assert.deepEqual(skipsOf(['Part A', 0], ['Ending', 1195], ['Epilogue', 1285], ['Preview', 1510]),
    [['Skip Ending', 1195, 1285], ['Next Episode', 1510, 1560]]);
  assert.deepEqual(skipsOf(['Part A', 0], ['ED', 1195], ['Part C', 1285]),
    [['Skip Ending', 1195, 1285], ['Next Episode', 1560, 1560]]);
});

test('an ending followed only by credits or a preview still leads to the next episode', () => {
  for (const after of ['Preview', 'PV', 'Credits', 'Cast']) {
    assert.deepEqual(skipsOf(['Part A', 0], ['ED', 1440], [after, 1530]), [['Next Episode', 1440, 1560]]);
  }
  assert.deepEqual(skipsOf(['Part A', 0], ['ED', 1440], ['Scene 5', 1554]), [['Next Episode', 1440, 1560]]);
  assert.deepEqual(skipsOf(['Part A', 0], ['ED', 1440]), [['Next Episode', 1440, 1560]]);
});
