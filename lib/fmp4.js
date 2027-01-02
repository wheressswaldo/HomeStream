'use strict';
// ffmpeg gives the first frame of every fMP4 piece (movflags frag_discont) the display delay of the run's very first
// frame. In open-GOP video some keyframes need a longer one: such a keyframe was shown before the frames that lead up
// to it, a visible stutter.

const INSIDE = new Set(['moov', 'trak', 'edts', 'mdia', 'moof', 'traf']);
/** Calls see(type, start of its contents) for every box, going into the ones that hold others. */
function boxes(b, from, to, see) {
  for (let i = from; i + 8 <= to;) {
    const size = b.readUInt32BE(i); const type = b.toString('latin1', i + 4, i + 8);
    if (size < 8 || i + size > to) return; // mdat with a 64-bit size too: nothing needed comes after it
    see(type, i + 8);
    if (INSIDE.has(type)) boxes(b, i + 8, i + size, see);
    i += size;
  }
}

/** Track number -> { scale: ticks per second, skip: ticks its edit list takes off every time }, from an init segment. */
function trackTimes(init) {
  const out = new Map(); let id = 0; let skip = 0;
  boxes(init, 0, init.length, (type, p) => {
    if (type === 'tkhd') { id = init.readUInt32BE(p + (init[p] ? 20 : 12)); skip = 0; }
    if (type === 'elst' && init.readUInt32BE(p + 4) === 1) skip = Math.max(0, init[p] ? Number(init.readBigInt64BE(p + 16)) : init.readInt32BE(p + 12));
    if (type === 'mdhd') out.set(id, { scale: init.readUInt32BE(p + (init[p] ? 20 : 12)), skip });
  });
  return out;
}

/** Shows the keyframe that starts a piece at `at` seconds. Changes `piece` in place, and only when that time is free. */
function placeKeyframe(piece, tracks, at) {
  let id = 0; let dur = 0; let dts = 0; let done = false;
  boxes(piece, 0, piece.length, (type, p) => {
    if (type === 'tfhd') {
      const flags = piece.readUIntBE(p + 1, 3);
      id = piece.readUInt32BE(p + 4);
      const q = p + 8 + (flags & 1 ? 8 : 0) + (flags & 2 ? 4 : 0);
      dur = flags & 8 ? piece.readUInt32BE(q) : 0;
    } else if (type === 'tfdt') dts = piece[p] ? Number(piece.readBigUInt64BE(p + 4)) : piece.readUInt32BE(p + 4);
    else if (type === 'trun' && !done) {
      const flags = piece.readUIntBE(p + 1, 3); const track = tracks.get(id);
      if (!(flags & 0x800) || !track) return; // no display delays: sound, or video without B-frames
      done = true;
      const { scale, skip } = track;
      let q = p + 8 + (flags & 1 ? 4 : 0) + (flags & 4 ? 4 : 0);
      const delayAt = (flags & 0x100 ? 4 : 0) + (flags & 0x200 ? 4 : 0) + (flags & 0x400 ? 4 : 0);
      const first = q + delayAt; const want = Math.round(at * scale) + skip - dts;
      const off = Math.abs(want - piece.readInt32BE(first)) / scale;
      if (want < 0 || off < 0.01 || off > 1) return;
      let t = dts;
      for (let n = piece.readUInt32BE(p + 4), i = 0; i < n; i++, q += delayAt + 4) {
        if (i && Math.abs(t + piece.readInt32BE(q + delayAt) - dts - want) < scale * 0.005) return;
        t += flags & 0x100 ? piece.readUInt32BE(q) : dur;
      }
      piece.writeInt32BE(want, first);
    }
  });
  return piece;
}

module.exports = { trackTimes, placeKeyframe };
