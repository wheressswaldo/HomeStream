'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { trackTimes, placeKeyframe } = require('../lib/fmp4');

const u32 = (...n) => { const b = Buffer.alloc(n.length * 4); n.forEach((x, i) => b.writeUInt32BE(x >>> 0, i * 4)); return b; };
const box = (type, ...parts) => { const body = Buffer.concat(parts); return Buffer.concat([u32(body.length + 8), Buffer.from(type), body]); };
// Like ffmpeg, every time is 80 ms late and the edit list takes that off again.
const init = box('moov', box('trak', box('tkhd', u32(0, 0, 0, 1)), box('edts', box('elst', u32(0, 1, 0, 80, 0x10000))), box('mdia', box('mdhd', u32(0, 0, 0, 1000)))));
/** A piece of track 1 that starts decoding at `dts`, 40 ms a frame, with these display delays. */
const piece = (dts, delays) => box('moof', box('traf', box('tfhd', u32(0x20008, 1, 40)), box('tfdt', u32(0, dts)),
  box('trun', u32(0x000a01, delays.length, 0), ...delays.map((d) => u32(100, d)))));
const shown = (b, dts) => { const n = b.readUInt32BE(b.indexOf('trun') + 8); return Array.from({ length: n }, (_, i) => dts + i * 40 + b.readInt32BE(b.indexOf('trun') + 20 + i * 8)); };

test('a keyframe that ffmpeg placed before its leading frames goes back to its own time', () => {
  const b = piece(10000, [80, 80, 0, 40, 240]); // the keyframe belongs at 10.12 s (10.2 before the edit list), after the frames at 10.08 to 10.16
  placeKeyframe(b, trackTimes(init), 10.12);
  assert.deepEqual(shown(b, 10000), [10200, 10120, 10080, 10160, 10400]);
});

test('a keyframe already in place, or whose time another frame has, is left alone', () => {
  for (const at of [10, 10.005, 10.04, 14]) {
    const b = piece(10000, [80, 80, 0, 40, 240]); const before = Buffer.from(b);
    placeKeyframe(b, trackTimes(init), at);
    assert.ok(b.equals(before), `at ${at}`);
  }
});
