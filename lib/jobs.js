'use strict';
// Background "prepare" jobs: make an iPhone-ready HLS copy (lossless remux when possible)
// for files Safari can't play as-is, plus temporary live sessions for everything else.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const ff = require('./ffmpeg');
const audio = require('./audio');
const { isStyled } = require('./styled');
const assvtt = require('./assvtt');
const { arriving, quietMs } = require('./arriving');
const { keyframes } = require('./keyframes');
const { trackTimes, placeKeyframe } = require('./fmp4');

// ffmpeg runs inside the output folder and gets bare file names. (Its HLS muxer only understands "/"
// in paths when placing init.mp4, so Windows "D:\\..." paths would put init.mp4 in the wrong folder.)
const HLS_ARGS = [
  '-f', 'hls', '-hls_time', '6', '-hls_list_size', '0', '-hls_playlist_type', 'event',
  '-hls_segment_type', 'fmp4', '-hls_fmp4_init_filename', 'init.mp4',
  '-hls_flags', 'independent_segments+temp_file',
  '-hls_segment_filename', 'seg%05d.m4s', 'index.m3u8',
];

// A converted (re-encoded) live stream is offered as the whole title, in segments of VSEG seconds (see startVod).
const VSEG = 6;
const segName = (i) => `seg${String(i).padStart(5, '0')}.m4s`;
// A re-wrapped (copied) stream is offered whole too, in segments of about CSEG seconds that start on the file's own
// keyframes (lib/keyframes.js; see startCopyVod).
const CSEG = 6;
const near = (a, b) => Math.abs(a - b) < 0.003;
// Every run of a whole-title stream adds this to the title's times. A run from the very start would otherwise begin
// with negative decode times (B-frames), which ffmpeg shifts away, so its pieces sat ~0.08 s later than those of runs
// started further on. Players place the stream by its playlist, so the same shift everywhere changes nothing else.
const TS_LEAD = 1;
// A re-wrap makes COPY_BURST seconds of video at once, then COPY_RATE seconds per second (see copyStart).
const COPY_BURST = 60, COPY_RATE = 4;
/** A piece's moof/mdat boxes, for joining pieces into one segment: its styp only for the first piece, no sidx (each
 *  piece's index would describe that piece alone). */
function fragmentsOnly(buf, first) {
  const out = []; let i = 0;
  while (i + 8 <= buf.length) {
    let size = buf.readUInt32BE(i); const type = buf.toString('latin1', i + 4, i + 8);
    if (size === 1) size = Number(buf.readBigUInt64BE(i + 8)); else if (size === 0) size = buf.length - i;
    if (size < 8 || i + size > buf.length) return buf; // not what was expected: leave it as it is
    if (type !== 'sidx' && (first || type !== 'styp')) out.push(buf.subarray(i, i + size));
    i += size;
  }
  return Buffer.concat(out);
}
/** Segment starts for a copied stream: keyframes about CSEG seconds apart. null if the index is no use. */
function copySegments(kf, dur) {
  if (!kf || kf.length < 2 || !(dur > 0)) return null;
  const starts = [kf[0]]; // the first segment also covers the few ms before the first keyframe (shown from 0)
  for (let i = 1; i < kf.length; i++) {
    const t = kf[i];
    if (t - starts[starts.length - 1] < CSEG - 0.05 || dur - t < 1) continue;
    // ffmpeg is asked to start a little after a segment's keyframe (see copyStart), so the next one must not be that close
    if (i + 1 < kf.length && kf[i + 1] - t < 0.25) continue;
    starts.push(t);
  }
  const durs = starts.map((t, i) => (i + 1 < starts.length ? starts[i + 1] : dur) - (i ? t : 0));
  // A file that lists only a few of its keyframes gives long segments: the stream that grows as it is made is better then.
  if (Math.max(...durs) > 60 || durs[durs.length - 1] <= 0) return null;
  return { starts, durs };
}

const QUIET_MS = 90 * 1000; // background preparing waits this long after the last video request

function rmrf(p) { try { fs.rmSync(p, { recursive: true, force: true }); } catch { /* ignore */ } }
async function dirSizeAsync(p) {
  let n = 0;
  let names = [];
  try { names = await fs.promises.readdir(p); } catch { return 0; }
  for (const f of names) { try { n += (await fs.promises.stat(path.join(p, f))).size; } catch { /* */ } }
  return n;
}

/** End an ffmpeg by asking it to ("q" on its stdin, so it must not be started with -nostdin); killed only if it is still
 *  there after 2 s. Force-closing a program that is using the graphics card can make its driver reset (Dec 13 2026: a
 *  driver error in the same second as a jump in a converted film). Resolves once it is gone. */
function stopFfmpeg(proc) {
  if (!proc || !proc.pid || proc.exitCode !== null || proc.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    let done = false;
    const finish = () => { if (!done) { done = true; clearTimeout(limit); clearTimeout(hard); resolve(); } };
    const limit = setTimeout(() => { try { proc.kill('SIGKILL'); } catch { /* */ } }, 2000);
    const hard = setTimeout(finish, 5000);
    proc.once('close', finish);
    proc.once('exit', finish);
    if (proc.stdin && proc.stdin.writable && !proc.stdin.destroyed) {
      proc.stdin.on('error', () => { /* just ended by itself */ });
      try { proc.stdin.write('q'); } catch { /* */ }
    } else {
      try { proc.kill('SIGTERM'); } catch { /* */ }
    }
  });
}

/** Seconds of media listed in a playlist so far, and whether it is complete. */
function playlistInfo(file) {
  try {
    const t = fs.readFileSync(file, 'utf8');
    let dur = 0; let segs = 0;
    for (const m of t.matchAll(/#EXTINF:([\d.]+)/g)) { dur += Number(m[1]); segs++; }
    return { duration: dur, segments: segs, ended: t.includes('#EXT-X-ENDLIST') };
  } catch { return { duration: 0, segments: 0, ended: false }; }
}

// Text subtitles of a file: its own tracks, plus those in "<name>.mks" beside it (kept there when an MKV was replaced).
function textSubs(probe) { return (probe.subtitles || []).filter((s) => s.text); }
function sidecarSubs(f) { return f.sidecar ? (f.sidecar.subtitles || []).filter((s) => s.text) : []; }
function hasTextSubs(f) { return textSubs(f.probe).length + sidecarSubs(f).length > 0; }
function hasStyledSubs(f) { return [...textSubs(f.probe), ...sidecarSubs(f)].some(isStyled); }
// Picture-based subtitles (Blu-ray PGS) are read into text by lib/ocr-worker.js, in the languages it has models for.
const isPicture = (s) => s.codec === 'hdmv_pgs_subtitle';
const OCR_ORDER = ['eng', 'chi_sim', 'chi', 'chi_tra', 'kor', 'jpn'];
// Readings made by an older reader are made again (the old text stays in the menu until the new one is ready).
// 2 (Dec 7 2026): letters drawn with palette entry 0, line by line, Simplified/Traditional found by the reader.
const OCR_VERSION = 2;
/** Has this picture track been read into text by the current reader? */
function readDone(dir, name) {
  try { return JSON.parse(fs.readFileSync(path.join(dir, `${name}.ocr.json`), 'utf8')).v >= OCR_VERSION; } catch { return false; }
}
const OCR_NAMES = { chi: 'Chinese', chi_sim: 'Chinese (Simplified)', chi_tra: 'Chinese (Traditional)', eng: 'English', kor: 'Korean', jpn: 'Japanese' };
/** The recognition model for a subtitle track (null: a language it can't read). */
function ocrLang(s) {
  const lang = String(s.language || '').toLowerCase();
  const title = String(s.title || '');
  const chinese = /^(zh|chi|zho|cmn|yue|chs|cht)\b/.test(lang) || /chinese|中文|简体|簡體|繁體|繁体|国语|國語|粤语|粵語/i.test(title);
  if (chinese) {
    const hint = `${lang} ${title}`;
    if (/\b(hant|tw|hk|mo|cht|big5)\b|traditional|taiwan|hong ?kong|macau|繁|正體/i.test(hint)) return 'chi_tra';
    if (/\b(hans|cn|sg|chs|gb)\b|simplified|简|簡/i.test(hint)) return 'chi_sim';
    return 'chi'; // not marked: the reader tells Simplified from Traditional itself
  }
  if (/^(en|eng)\b/.test(lang) || ((!lang || lang === 'und') && /english/i.test(title))) return 'eng';
  if (/^(ja|jpn)\b/.test(lang) || ((!lang || lang === 'und') && /japanese|日本語/i.test(title))) return 'jpn';
  // Korean (Kong, Dec 15 2026: "yes, download the Korean reading file"; 18 videos had Korean only as pictures)
  if (/^(ko|kor)\b/.test(lang) || ((!lang || lang === 'und') && /korean|한국어/i.test(title))) return 'kor';
  return null;
}

/** ffmpeg outputs for every text subtitle track: WebVTT, or for a styled ASS track its original script, which
 *  assVtt() then turns into WebVTT itself (ffmpeg's converter keeps vector drawings as text and fails on one over
 *  1 MB, as in [Trix] Demon Slayer S03E03). sideInput: ffmpeg input number of the .mks (-1: none). */
function subsArgs(f, subsDir, sideInput) {
  const args = [];
  const out = (input, s, name) => {
    if (isStyled(s)) args.push('-map', `${input}:s:${s.index}`, '-c:s', 'copy', '-f', 'ass', path.join(subsDir, `${name}.ass`));
    else args.push('-map', `${input}:s:${s.index}`, '-c:s', 'webvtt', '-f', 'webvtt', path.join(subsDir, `${name}.vtt`));
  };
  if (sideInput !== 0) for (const s of textSubs(f.probe)) out(0, s, `${s.index}`);
  if (sideInput >= 0) for (const s of sidecarSubs(f)) out(sideInput, s, `m${s.index}`);
  return args;
}

/** The WebVTT of each styled track subsArgs() extracted (see lib/assvtt.js). */
function assVtt(f, subsDir, sideInput) {
  const names = [];
  if (sideInput !== 0) for (const s of textSubs(f.probe)) if (isStyled(s)) names.push(`${s.index}`);
  if (sideInput >= 0) for (const s of sidecarSubs(f)) if (isStyled(s)) names.push(`m${s.index}`);
  for (const n of names) assvtt.convertFile(path.join(subsDir, `${n}.ass`), path.join(subsDir, `${n}.vtt`));
}
/** Text tracks whose WebVTT came out with no lines at all. */
function emptyTracks(f, subsDir, sideInput) {
  const names = [];
  if (sideInput !== 0) for (const s of textSubs(f.probe)) names.push(`${s.index}`);
  if (sideInput >= 0) for (const s of sidecarSubs(f)) names.push(`m${s.index}`);
  return names.filter((n) => { try { return !fs.readFileSync(path.join(subsDir, `${n}.vtt`), 'utf8').includes('-->'); } catch { return true; } });
}
/** Tracks corrected before (tools/subs-own-timing.js; kept as <sha1 of the track as read out>.vtt): the corrected copy again,
 *  which the server sends instead of the track. */
function putCorrected(dir, from) {
  if (!fs.existsSync(from)) return;
  for (const n of fs.readdirSync(dir)) {
    if (!/^m?\d+\.vtt$/.test(n)) continue;
    const file = path.join(from, `${crypto.createHash('sha1').update(fs.readFileSync(path.join(dir, n))).digest('hex')}.vtt`);
    if (fs.existsSync(file)) fs.writeFileSync(path.join(dir, n.replace(/\.vtt$/, '.cased.vtt')), fs.readFileSync(file));
  }
}
// bump to make every track's WebVTT again from its ASS script (refreshVtt); 2: lib/assvtt.js instead of ffmpeg's; 3: sing-along syllables left out
const VTT_GEN = 3;

class Jobs {
  constructor(cfg, lib) {
    this.cfg = cfg; this.lib = lib;
    this.prepRoot = cfg.cacheDir;
    this.liveRoot = path.join(cfg.dataDir, 'hls');
    this.subsRoot = path.join(cfg.dataDir, 'subs');
    this.queue = [];           // file ids waiting
    this.forSubs = new Set();  // the ones of them whose subtitles aren't out yet (they go first, see enqueue())
    this.onSubs = null;        // told when a video's subtitles are out (lib/subfetch.js searches for what it lacks)
    this.running = new Map();  // file id -> { proc, progress, kind }
    this.emptyTries = new Map(); // file id -> times its subtitles came out empty (see start())
    this.notBefore = new Set(); // file ids put off for a while (see later())
    this.checking = null;      // the file being checked for a finished download
    this.state = {};           // file id -> 'done' | 'failed' | 'skipped'
    this.prepVersion = 0;      // bumped whenever prepared state changes (invalidates /api/item/<key> cache)
    this.prepMeta = new Map(); // file id -> { audioIdx, output, at, bytes }
    this.subsDone = new Set(); // file ids whose text .vtt subtitles have finished extracting
    this.picChecked = new Set(); // file ids with no pending picture subtitles to extract/OCR
    this.loaded = false;
    this.live = new Map();     // session id -> { proc, dir, fileId, lastAccess, offset }
    rmrf(this.liveRoot); fs.mkdirSync(this.liveRoot, { recursive: true });
    // Subtitles being read out when the server stopped: started over (see start()). Populate subsDone only for folders
    // that actually hold extracted text subtitles (vtt.gen or *.vtt) — not dirs created early by startPictures/styled.
    try {
      for (const n of fs.readdirSync(this.subsRoot)) {
        if (n.endsWith('.part')) rmrf(path.join(this.subsRoot, n));
        else if (!n.startsWith('.')) {
          try {
            const subFiles = fs.readdirSync(path.join(this.subsRoot, n));
            if (subFiles.includes('vtt.gen') || subFiles.some((x) => x.endsWith('.vtt'))) this.subsDone.add(n);
          } catch { /* */ }
        }
      }
    } catch { /* none */ }
    this.ready = this.loadState().catch((e) => console.error(`[jobs] loadState: ${e.message}`)).finally(() => { this.loaded = true; });
    setTimeout(() => this.refreshVtt().catch((e) => console.error(`[subs] ${e.message}`)), 2 * 60e3).unref();
    lib.on('file-ready', (f) => this.consider(f));
    this.ocrQueue = [];        // picture subtitle tracks waiting to be read into text
    this.ocrJob = null;        // the one being read
    lib.on('file-changed', (f) => { this.invalidate(f.id); this.cancelOcr(f.id); this.subsDone.delete(f.id); this.picChecked.delete(f.id); rmrf(path.join(this.subsRoot, f.id)); });
    lib.on('file-removed', (f) => { this.invalidate(f.id); this.cancelOcr(f.id); this.subsDone.delete(f.id); this.picChecked.delete(f.id); rmrf(path.join(this.subsRoot, f.id)); });
    lib.on('file-moved', (old, f) => { // same file in a new place: its subtitles and copy move with it
      if (this.running.has(old.id)) return;
      this.cancelOcr(old.id); // carries on in the new place (queued again when the moved file is looked at)
      for (const [from, to] of [[this.subsDir(old.id), this.subsDir(f.id)], [this.prepDir(old.id), this.prepDir(f.id)]]) {
        try { if (fs.existsSync(from) && !fs.existsSync(to)) fs.renameSync(from, to); } catch { /* made again if needed */ }
      }
      if (this.subsDone.delete(old.id)) this.subsDone.add(f.id);
      this.picChecked.delete(old.id); this.picChecked.delete(f.id);
      if (this.state[old.id]) { this.state[f.id] = this.state[old.id]; delete this.state[old.id]; }
      if (this.prepMeta.has(old.id)) { this.prepMeta.set(f.id, this.prepMeta.get(old.id)); this.prepMeta.delete(old.id); }
    });
    setInterval(() => this.reapLive(), 30e3).unref();
  }

  /** Once per VTT_GEN: the WebVTT of every styled track made again from its ASS script, now made by lib/assvtt.js
   *  (no vector drawings, override tags or repeated signs as text). One folder at a time, between other work. */
  async refreshVtt() {
    const marker = path.join(this.subsRoot, '.vtt.gen');
    try { if ((await fs.promises.readFile(marker, 'utf8')).trim() === String(VTT_GEN)) return; } catch { /* needs sweep */ }
    let ids = []; try { ids = await fs.promises.readdir(this.subsRoot); } catch { return; }
    let made = 0; let skipped = false;
    for (const id of ids) {
      await new Promise(setImmediate); // let Home Stream answer between folders (slow on a busy drive)
      if (id.endsWith('.part') || id.startsWith('.')) continue;
      if (this.running.has(id) || this.state[id] === 'failed') { skipped = true; continue; }
      const dir = this.subsDir(id);
      let gen = ''; try { gen = (await fs.promises.readFile(path.join(dir, 'vtt.gen'), 'utf8')).trim(); } catch { /* older */ }
      if (gen === String(VTT_GEN)) continue;
      let names = []; try { names = await fs.promises.readdir(dir); } catch { continue; }
      try {
        for (const n of names) {
          const m = /^(m?\d+)\.ass$/.exec(n);
          if (!m || !names.includes(`${m[1]}.vtt`)) continue;
          assvtt.convertFile(path.join(dir, n), path.join(dir, `${m[1]}.vtt`));
          made++;
        }
        await fs.promises.writeFile(path.join(dir, 'vtt.gen'), String(VTT_GEN));
      } catch (e) { console.error(`[subs] ${id}: ${e.message}`); skipped = true; }
      await new Promise((r) => setTimeout(r, 50));
    }
    if (!skipped) { try { await fs.promises.writeFile(marker, String(VTT_GEN)); } catch { /* */ } }
    if (made) console.log(`[subs] made ${made} styled subtitle track${made === 1 ? '' : 's'} into cleaner plain text`);
  }

  prepDir(id) { return path.join(this.prepRoot, id); }
  subsDir(id) { return path.join(this.subsRoot, id); }

  async loadState() {
    let ids = [];
    try { ids = await fs.promises.readdir(this.prepRoot); } catch { return; }
    let i = 0;
    const worker = async () => {
      while (i < ids.length) {
        const id = ids[i++];
        const dir = path.join(this.prepRoot, id);
        let m = null;
        try { m = JSON.parse(await fs.promises.readFile(path.join(dir, 'meta.json'), 'utf8')); } catch { /* */ }
        let complete = false;
        if (m && m.done) {
          try {
            await fs.promises.access(path.join(dir, 'init.mp4'));
            const pl = await fs.promises.readFile(path.join(dir, 'index.m3u8'), 'utf8');
            complete = pl.includes('#EXT-X-ENDLIST');
          } catch { complete = false; }
        }
        if (complete) {
          this.state[id] = 'done';
          const bytes = Number.isFinite(m.bytes) ? m.bytes : await dirSizeAsync(dir);
          this.prepMeta.set(id, { audioIdx: m.audioIdx, output: m.output, at: m.at || 0, bytes });
          if (!Number.isFinite(m.bytes)) {
            m.bytes = bytes;
            fs.promises.writeFile(path.join(dir, 'meta.json'), JSON.stringify(m)).catch(() => {});
          }
        } else {
          rmrf(dir); // half-finished or broken: start over
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(16, Math.max(1, ids.length)) }, worker));
  }

  /** The audio track a title starts with (its original language; see audio.js). An iPhone copy carries that one. */
  copyAudio(f) { return audio.preferred(f.probe, audio.originOf(this.lib, f)); }

  /** The audio track in this file's iPhone copy: the finished one (copies made before this was recorded carry the
   *  file's default track), the one being made, or the one a new copy would get. */
  preparedAudio(f) {
    const m = this.prepMeta.get(f.id);
    if (m) return Number.isInteger(m.audioIdx) ? m.audioIdx : f.probe.defaultAudio;
    const r = this.running.get(f.id);
    return r && r.audioIdx !== undefined ? r.audioIdx : this.copyAudio(f);
  }

  /** What an iPhone needs for this file (null = plays as-is). */
  iphonePlan(f) {
    const d = ff.decide(f.probe, f.path, ff.IPHONE_CAPS, this.copyAudio(f));
    return d.mode === 'direct' ? null : d;
  }

  /** Codecs the prepared copy contains (from saved meta.json when available, else computed for a new copy). */
  prepOutput(f) {
    const saved = this.prepMeta.get(f.id);
    if (saved && saved.output && saved.output.video) return saved.output;
    const d = this.iphonePlan(f);
    const p = f.probe; const a = p.audio[this.copyAudio(f)];
    let video = p.video.codec;
    if (d && d.mode === 'video') video = (ff.getEncoder() || 'libx264').startsWith('hevc') ? 'hevc' : 'h264';
    let audio = a ? a.codec : null;
    let channels = a ? (a.channels || 2) : 0;
    if (a && d && (d.mode === 'audio' || (d.mode === 'video' && !d.audioCopy))) { audio = 'aac'; channels = Math.min(channels, 6); }
    return { video, audio, channels };
  }

  /** Should this file get an iPhone-ready copy? ("replace" mode swaps most MKVs for MP4s instead.) */
  wantsCopy(f) {
    if (this.cfg.optimize === 'cache') return true;
    if (this.cfg.optimize === 'replace') return !(this.replacer && this.replacer.willReplace(f));
    return false;
  }

  consider(f) {
    let needPic = false;
    if (!this.picChecked.has(f.id)) {
      const queuedOcr = this.queueOcr(f);
      needPic = this.state[f.id] !== 'failed' && this.picturesToExtract(f).length > 0;
      if (!needPic && !queuedOcr && (!this.replacer || !this.replacer.willReplace(f))) this.picChecked.add(f.id);
    }
    const needsSubs = () => hasTextSubs(f) && !this.subsDone.has(f.id);
    if (!this.wantsCopy(f)) {
      if ((needsSubs() && this.state[f.id] !== 'failed') || needPic) this.enqueue(f.id);
      return;
    }
    if (this.running.has(f.id) || this.queue.includes(f.id)) return;
    if (this.state[f.id] && this.state[f.id] !== 'nospace') { if (needPic) this.enqueue(f.id); return; }
    const d = this.iphonePlan(f);
    if (!d) { if (needsSubs() || needPic) this.enqueue(f.id); return; }
    if (d.mode === 'video' && !ff.getEncoder()) { this.state[f.id] = 'skipped'; if (needPic) this.enqueue(f.id); return; }
    this.enqueue(f.id);
  }

  /** Picture subtitle tracks worth reading into text: [{ side, index, name, lang, forced }]. Skipped: languages the
   *  recogniser can't read, and ones that already have a text track (same script, same forced-only kind). */
  pictureTracks(f) {
    if (this.cfg.directOnly || !f || !f.probe) return [];
    const all = [...(f.probe.subtitles || []).map((s) => ({ s, side: false })), ...((f.sidecar && f.sidecar.subtitles) || []).map((s) => ({ s, side: true }))];
    const text = new Set(all.filter((x) => x.s.text).map((x) => `${ocrLang(x.s)}|${!!x.s.forced}`));
    return all.filter((x) => isPicture(x.s))
      .map((x) => ({ side: x.side, index: x.s.index, name: `${x.side ? 'm' : ''}${x.s.index}`, lang: ocrLang(x.s), forced: !!x.s.forced }))
      .filter((t) => t.lang && !text.has(`${t.lang}|${t.forced}`));
  }

  /** Picture tracks not copied out of the file yet (nor read, nor given up on). */
  picturesToExtract(f) {
    const dir = this.subsDir(f.id);
    return this.pictureTracks(f).filter((t) => !readDone(dir, t.name) && !['.sup', '.ocr-failed'].some((x) => fs.existsSync(path.join(dir, t.name + x))));
  }

  /** Subtitles of this file still to be taken out of it (text tracks, or pictures to be read). */
  subsLeft(f) {
    if (!f || !f.probe || this.state[f.id] === 'failed') return false;
    return (hasTextSubs(f) && !this.subsDone.has(f.id)) || this.picturesToExtract(f).length > 0;
  }
  /** The same, or being read into text right now. An MKV isn't converted before that (lib/replace.js). */
  subsPending(f) { return this.subsLeft(f) || !!(this.ocrJob && this.ocrJob.id === f.id) || this.ocrQueue.some((q) => q.id === f.id); }
  /** Kong (Dec 15 2026): "process the subtitles first before the conversion. Otherwise people will be waiting forever for
   *  subtitles if I add like an anime episode". True while any video's subtitles wait to be taken out. */
  subtitlesWaiting() { return this.forSubs.size > 0; }

  enqueue(id) {
    if (this.queue.includes(id) || this.running.has(id) || this.notBefore.has(id) || this.checking === id) return;
    this.queue.push(id);
    if (this.subsLeft(this.lib.file(id))) this.forSubs.add(id);
    // subtitles before iPhone copies, then newest downloads first: that's what you'll most likely watch next
    this.queue.sort((a, b) => this.forSubs.has(b) - this.forSubs.has(a) || ((this.lib.file(b) || {}).addedAt || 0) - ((this.lib.file(a) || {}).addedAt || 0));
    this.pump();
  }

  /** Not now: queue it again after a while. Every scan of the library offers the file again, so that has to wait too. */
  later(id, ms) {
    if (this.notBefore.has(id)) return;
    this.notBefore.add(id);
    setTimeout(() => { this.notBefore.delete(id); this.enqueue(id); }, ms).unref();
  }

  /** Someone is streaming: keep the disk free for them. */
  noteStreaming(fileId) {
    this.lastStreamAt = Date.now();
    if (fileId) (this.lastServed = this.lastServed || {})[fileId] = Date.now();
  }
  lastServedAt(fileId) { return (this.lastServed || {})[fileId] || 0; }
  backgroundBusy() { return [...this.running.values()].some((r) => !r.urgent); }

  freeBytes() {
    try { const st = fs.statfsSync(this.prepRoot); return Number(st.bavail) * Number(st.bsize); } catch { return Infinity; }
  }
  /** Is there room for a copy of this file without dropping below minFreeGB? Frees old copies if needed. */
  roomFor(f) {
    const need = f.size * 1.05;
    const minFree = (Number(this.cfg.minFreeGB) || 0) * 1024 ** 3;
    if (this.freeBytes() - need >= minFree) return true;
    this.enforceLimit(need);
    return this.freeBytes() - need >= minFree;
  }
  streamingRecently() { return Date.now() - (this.lastStreamAt || 0) < QUIET_MS; }

  /** Pause background preparing (it restarts later) so the title being played gets the whole disk. */
  yieldForPlayback(exceptId) {
    this.noteStreaming();
    if (this.replacer) this.replacer.pause(exceptId);
    for (const [id, r] of this.running) {
      if (id === exceptId || r.urgent || r.cancelled) continue;
      r.cancelled = true;
      stopFfmpeg(r.proc).then(() => { if (r.kind === 'prepare' && !this.running.has(id)) rmrf(this.prepDir(id)); });
      if (!this.queue.includes(id)) { this.queue.unshift(id); if (r.kind !== 'prepare') this.forSubs.add(id); }
      console.log(`[jobs] paused preparing ${path.basename((this.lib.file(id) || {}).path || id)} while you watch`);
    }
  }

  pump() {
    if (this.manualPause) return;
    if (this.streamingRecently()) { // resume background work once playback has been quiet for a while
      clearTimeout(this.pumpTimer);
      this.pumpTimer = setTimeout(() => this.pump(), QUIET_MS + 1000);
      return;
    }
    if (this.checking || this.backgroundBusy() || (this.replacer && this.replacer.running)) return; // one disk-heavy job at a time
    const id = this.queue.shift();
    if (!id) { this.forSubs.clear(); return; }
    const first = this.forSubs.delete(id);
    const f = this.lib.file(id);
    if (!f || !f.probe) return this.pump();
    this.checking = id;
    arriving(f, this.subsLeft(f)).then((yes) => {
      this.checking = null;
      // Still downloading. One last written to just now is looked at again as soon as it has been quiet long enough.
      const left = f.mtimeMs + quietMs() - Date.now();
      if (yes) this.later(id, left > 0 ? left + 2e3 : 60e3);
      else if (this.lib.file(id) !== f) { if (this.lib.file(id)) this.enqueue(id); } // changed meanwhile
      else if (this.running.has(id)) { /* someone pressed play on it meanwhile */ }
      else if (this.manualPause || this.streamingRecently() || this.backgroundBusy() || (this.replacer && this.replacer.running)) { this.queue.unshift(id); if (first) this.forSubs.add(id); }
      else { this.start(f, false); return; }
      this.pump();
    }).catch((e) => {
      this.checking = null;
      console.error(`[jobs] ${path.basename(f.path)}: ${e.message}`);
      this.pump();
    });
  }

  start(f, urgent) {
    // A background copy only for files that have none and haven't failed (a file can be queued just for its subtitles).
    const fresh = urgent || !this.state[f.id] || this.state[f.id] === 'nospace';
    const plan = fresh && this.state[f.id] !== 'done' && this.wantsCopy(f) ? this.iphonePlan(f) : null;
    let prep = !!(plan && !(plan.mode === 'video' && !ff.getEncoder()));
    if (prep && !this.roomFor(f)) {
      prep = false;
      if (this.state[f.id] !== 'nospace') console.log(`[jobs] not enough free space for an iPhone copy of ${path.basename(f.path)}; it will be converted while you watch instead`);
      this.state[f.id] = 'nospace';
    }
    // Its subtitles come out first, in a read of their own (minutes; a copy can take an hour). The copy is queued after that.
    if (prep && !urgent && this.subsLeft(f)) {
      prep = false;
      if (!hasTextSubs(f) || this.subsDone.has(f.id)) { this.startPictures(f); return false; }
    }
    if (!prep && (!hasTextSubs(f) || this.subsDone.has(f.id))) {
      if (!urgent && this.state[f.id] !== 'failed' && this.picturesToExtract(f).length) this.startPictures(f);
      else if (!urgent) this.pump();
      return false;
    }
    const dir = this.prepDir(f.id);
    const doSubs = hasTextSubs(f) && !this.subsDone.has(f.id);
    // The folder data/subs/<id> means "its subtitles have been read", so it only gets that name once they all are.
    const done = this.subsDir(f.id); const sdir = `${done}.part`;
    if (doSubs) { rmrf(sdir); fs.mkdirSync(sdir, { recursive: true }); }
    const args = ['-hide_banner', '-loglevel', 'error', '-nostats', '-progress', 'pipe:1', '-y'];
    // Subtitles kept in a .mks are read from it alone, without reading through the whole video file.
    const useMain = prep || (doSubs && textSubs(f.probe).length > 0);
    const sideInput = doSubs && sidecarSubs(f).length ? (useMain ? 1 : 0) : -1;
    // A .mks read on its own keeps its timestamps: they are already on the MP4's timeline, and ffmpeg would otherwise
    // move the first subtitle to the start (a .mks holding picture subtitles has a start time of its own).
    if (!useMain && sideInput === 0) args.push('-copyts');
    if (useMain) args.push('-i', f.path);
    if (sideInput >= 0) args.push('-i', f.sidecar.path);
    const audioIdx = this.copyAudio(f);
    if (prep) {
      rmrf(dir); fs.mkdirSync(dir, { recursive: true });
      args.push(...ff.codecArgs(f.probe, plan, { hevcOk: true, surroundAac: true, audioIdx, live: false }), ...HLS_ARGS);
    }
    if (doSubs) args.push(...subsArgs(f, sdir, sideInput));
    const proc = spawn(this.cfg.ffmpegPath, args, { windowsHide: true, cwd: prep ? dir : sdir });
    const job = { proc, progress: 0, urgent, kind: prep ? 'prepare' : 'subtitles', started: Date.now(), audioIdx: prep ? audioIdx : undefined };
    this.running.set(f.id, job);
    console.log(`[jobs] ${job.kind}: ${path.basename(f.path)}${urgent ? ' (playing now)' : ''}`);
    let err = '';
    proc.on('error', (e) => {
      err = (err + ' ' + ((e && e.message) || e)).slice(-4000);
      if (this.running.get(f.id) === job) {
        this.running.delete(f.id);
        this.state[f.id] = 'failed';
        this.prepVersion++;
        if (prep) rmrf(dir);
        rmrf(sdir);
        console.error(`[jobs] spawn error ${path.basename(f.path)}: ${err.trim()}`);
        this.pump();
      }
    });
    proc.stderr.on('data', (d) => { err = (err + d).slice(-4000); });
    proc.stdout.on('data', (d) => {
      const m = String(d).match(/out_time_us=(\d+)/g);
      if (m && f.probe.duration) job.progress = Math.min(1, Number(m[m.length - 1].split('=')[1]) / 1e6 / f.probe.duration);
    });
    proc.on('close', (code) => {
      if (this.running.get(f.id) !== job) return;
      this.running.delete(f.id);
      if (job.cancelled) { if (doSubs) rmrf(sdir); return this.pump(); }
      if (code === 0 && doSubs) {
        try {
          assVtt(f, sdir, sideInput);
          // A track that came out with no lines: the file was most likely still downloading. Read it again later.
          const empty = emptyTracks(f, sdir, sideInput);
          const tries = this.emptyTries.get(f.id) || 0;
          if (empty.length && tries < 3) {
            this.emptyTries.set(f.id, tries + 1); job.emptyRetry = true;
            rmrf(sdir);
            console.log(`[jobs] subtitles of ${path.basename(f.path)} came out empty (${empty.join(', ')}); reading them again in 10 minutes`);
            this.later(f.id, 10 * 60e3);
          } else {
            fs.writeFileSync(path.join(sdir, 'vtt.gen'), String(VTT_GEN));
            putCorrected(sdir, path.join(this.cfg.dataDir, 'subs-corrected'));
            if (fs.existsSync(done)) { for (const n of fs.readdirSync(sdir)) fs.renameSync(path.join(sdir, n), path.join(done, n)); rmrf(sdir); } else fs.renameSync(sdir, done);
            this.subsDone.add(f.id);
          }
        } catch (e) { code = 1; err = `subtitles: ${e.message}`; }
      }
      if (code === 0) {
        if (prep) {
          const pl = path.join(dir, 'index.m3u8');
          try { fs.writeFileSync(pl, fs.readFileSync(pl, 'utf8').replace('#EXT-X-PLAYLIST-TYPE:EVENT', '#EXT-X-PLAYLIST-TYPE:VOD')); } catch { /* */ }
          this.prepMeta.delete(f.id);
          const output = this.prepOutput(f); const at = Date.now();
          const estBytes = Math.round(f.size || 0);
          this.state[f.id] = 'done';
          this.prepVersion++;
          this.prepMeta.set(f.id, { audioIdx, output, at, bytes: estBytes });
          fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({ done: true, v: 2, source: f.path, size: f.size, mtimeMs: f.mtimeMs, output, audioIdx, at, bytes: estBytes }));
          dirSizeAsync(dir).then((bytes) => {
            const cur = this.prepMeta.get(f.id);
            if (!cur || cur.at !== at) return;
            cur.bytes = bytes;
            fs.promises.writeFile(path.join(dir, 'meta.json'), JSON.stringify({ done: true, v: 2, source: f.path, size: f.size, mtimeMs: f.mtimeMs, output, audioIdx, at, bytes })).catch(() => {});
            this.enforceLimit();
          }).catch(() => {});
        }
        console.log(`[jobs] finished ${job.kind}: ${path.basename(f.path)} in ${Math.round((Date.now() - job.started) / 1000)}s`);
        // The fonts that came with styled subtitles, ready before anyone turns them on.
        if (doSubs && this.styled && hasStyledSubs(f) && !job.emptyRetry) this.styled.fonts(f, done).catch((e) => console.error(`[jobs] fonts of ${path.basename(f.path)}: ${e.message}`));
        if (!job.emptyRetry && this.picturesToExtract(f).length) this.enqueue(f.id); // picture subtitles next
        else if (!prep && !urgent && !job.emptyRetry && this.lib.file(f.id) === f) this.consider(f); // then its iPhone copy
        if (doSubs && !job.emptyRetry && this.onSubs) this.onSubs(f.id);
      } else {
        this.state[f.id] = 'failed';
        this.prepVersion++;
        if (prep) rmrf(dir);
        if (doSubs) rmrf(sdir); // a failed copy reads them again on their own, else after the next restart
        console.error(`[jobs] failed (${code}) ${path.basename(f.path)}: ${err.trim().split('\n').slice(-3).join(' | ')}`);
        if (prep && hasTextSubs(f)) this.enqueue(f.id);
      }
      this.pump();
    });
    return prep;
  }

  /** Copy picture subtitle tracks out of the file (or the .mks beside it) as .sup files, to be read into text. */
  startPictures(f) {
    const all = this.picturesToExtract(f);
    // One file per pass. A .mks keeps its own timestamps (-copyts): they are already on the MP4's timeline.
    const fromSide = all.some((t) => t.side);
    const tracks = fromSide ? all.filter((t) => t.side) : all;
    const sdir = this.subsDir(f.id);
    fs.mkdirSync(sdir, { recursive: true });
    const part = (t) => path.join(sdir, `${t.name}.sup.part`);
    const args = ['-hide_banner', '-loglevel', 'error', '-nostats', '-progress', 'pipe:1', '-y'];
    if (fromSide) args.push('-copyts', '-i', f.sidecar.path); else args.push('-i', f.path);
    for (const t of tracks) args.push('-map', `0:s:${t.index}`, '-c:s', 'copy', '-f', 'sup', part(t));
    const proc = spawn(this.cfg.ffmpegPath, args, { windowsHide: true, cwd: sdir });
    const job = { proc, progress: 0, urgent: false, kind: 'pictures', started: Date.now() };
    this.running.set(f.id, job);
    console.log(`[jobs] picture subtitles: ${path.basename(f.path)} (${tracks.map((t) => OCR_NAMES[t.lang]).join(', ')})`);
    let err = '';
    proc.stderr.on('data', (d) => { err = (err + d).slice(-4000); });
    proc.stdout.on('data', (d) => {
      const m = String(d).match(/out_time_us=(\d+)/g);
      if (m && f.probe.duration) job.progress = Math.min(1, Number(m[m.length - 1].split('=')[1]) / 1e6 / f.probe.duration);
    });
    proc.on('error', (e) => {
      err += e.message;
      if (this.running.get(f.id) !== job) return;
      this.running.delete(f.id);
      for (const t of tracks) { try { rmrf(part(t)); } catch { /* */ } }
      console.error(`[jobs] picture subtitles spawn error ${path.basename(f.path)}: ${err.trim()}`);
      this.pump();
    });
    proc.on('close', (code) => {
      if (this.running.get(f.id) !== job) return;
      this.running.delete(f.id);
      const ok = !job.cancelled && code === 0;
      const why = `could not copy the track out (ffmpeg ${code}): ${err.trim().split('\n').slice(-3).join(' | ')}`;
      for (const t of tracks) {
        try {
          if (ok) fs.renameSync(part(t), path.join(sdir, `${t.name}.sup`));
          else { rmrf(part(t)); if (!job.cancelled) fs.writeFileSync(path.join(sdir, `${t.name}.ocr-failed`), `${why}\n`); }
        } catch { /* the file changed or went away meanwhile */ }
      }
      if (ok) {
        console.log(`[jobs] finished picture subtitles: ${path.basename(f.path)} in ${Math.round((Date.now() - job.started) / 1000)}s`);
        this.picChecked.delete(f.id);
        this.queueOcr(f);
        if (fromSide && all.length > tracks.length) this.enqueue(f.id); // the video file's own picture tracks next
        else if (this.lib.file(f.id) === f) this.consider(f); // then its iPhone copy
      }
      else if (!job.cancelled) console.error(`[jobs] picture subtitles of ${path.basename(f.path)}: ${why}`);
      this.pump();
    });
  }

  /** Queue copied-out picture tracks for reading into text: Chinese and English first, newest downloads first. */
  queueOcr(f) {
    const dir = this.subsDir(f.id);
    let queued = false;
    for (const t of this.pictureTracks(f)) {
      const base = path.join(dir, t.name);
      if (!fs.existsSync(`${base}.sup`) || readDone(dir, t.name) || fs.existsSync(`${base}.ocr-failed`)) continue;
      queued = true;
      if ((this.ocrJob && this.ocrJob.base === base) || this.ocrQueue.some((q) => q.base === base)) continue;
      this.ocrQueue.push({ id: f.id, base, lang: t.lang, file: path.basename(f.path), addedAt: f.addedAt || 0 });
    }
    const rank = (q) => OCR_ORDER.indexOf(q.lang);
    this.ocrQueue.sort((a, b) => rank(a) - rank(b) || b.addedAt - a.addedAt);
    this.pumpOcr();
    return queued;
  }

  /** Read one track at a time, in its own process at below-normal priority (playback and copies come first). */
  pumpOcr() {
    if (this.ocrJob) return;
    const q = this.ocrQueue.shift();
    if (!q) return;
    if (!fs.existsSync(`${q.base}.sup`) || readDone(path.dirname(q.base), path.basename(q.base))) { this.pumpOcr(); return; }
    const proc = spawn(process.execPath, [path.join(__dirname, 'ocr-worker.js'), `${q.base}.sup`, q.lang, `${q.base}.vtt`], { windowsHide: true });
    try { os.setPriority(proc.pid, os.constants.priority.PRIORITY_BELOW_NORMAL); } catch { /* runs at normal priority */ }
    const job = { ...q, proc, started: Date.now() };
    this.ocrJob = job;
    const what = `${OCR_NAMES[q.lang]} picture subtitles of ${q.file}`;
    console.log(`[ocr] reading the ${what}`);
    let out = ''; let err = ''; let ended = false;
    proc.stdout.on('data', (d) => { out = (out + d).slice(-4000); });
    proc.stderr.on('data', (d) => { err = (err + d).slice(-4000); });
    const end = (code) => {
      if (ended) return;
      ended = true;
      if (this.ocrJob === job) this.ocrJob = null;
      if (!job.cancelled && code === 0) {
        let r = {}; try { r = JSON.parse(out); } catch { /* */ }
        console.log(`[ocr] read the ${what}: ${r.lines} lines in ${r.seconds}s (${OCR_NAMES[r.model] || r.model}, confidence ${r.confidence}%)`);
        try { fs.writeFileSync(`${q.base}.ocr.json`, JSON.stringify({ ...r, v: OCR_VERSION })); } catch { /* read again next time */ }
        rmrf(`${q.base}.sup`); // the text is all that's needed now
        if (this.onSubs) this.onSubs(q.id);
      } else if (!job.cancelled) {
        const why = err.trim().split('\n').pop() || `stopped (${code})`;
        try { fs.writeFileSync(`${q.base}.ocr-failed`, `${why}\n`); } catch { /* the file went away */ }
        console.error(`[ocr] could not read the ${what}: ${why}`);
      }
      this.pumpOcr();
    };
    proc.on('error', (e) => { err += e.message; end(-1); });
    proc.on('close', end);
  }

  cancelOcr(id) {
    this.ocrQueue = this.ocrQueue.filter((q) => q.id !== id);
    if (this.ocrJob && this.ocrJob.id === id) { this.ocrJob.cancelled = true; try { this.ocrJob.proc.kill(); } catch { /* */ } }
  }

  invalidate(id) {
    const r = this.running.get(id);
    if (r) { r.cancelled = true; stopFfmpeg(r.proc).then(() => { if (!this.running.has(id) && this.state[id] !== 'done') rmrf(this.prepDir(id)); }); }
    this.queue = this.queue.filter((x) => x !== id); this.forSubs.delete(id);
    delete this.state[id];
    this.prepMeta.delete(id);
    this.prepVersion++;
    setTimeout(() => { if (!this.running.has(id) && this.state[id] !== 'done') rmrf(this.prepDir(id)); }, 1000).unref();
  }

  /** Drop the least recently used copies when over cacheLimitGB, or when the drive is low on space. */
  enforceLimit(extraNeeded = 0, clearIdle = false) {
    const limit = (Number(this.cfg.cacheLimitGB) || 0) * 1024 ** 3;
    const minFree = (Number(this.cfg.minFreeGB) || 0) * 1024 ** 3;
    const lastUsed = (id) => {
      const m = this.prepMeta.get(id);
      return Math.max((m && m.at) || 0, (this.lib.progress[id] || {}).updatedAt || 0);
    };
    const done = Object.keys(this.state).filter((id) => this.state[id] === 'done')
      .map((id) => ({ id, size: (this.prepMeta.get(id) || {}).bytes || 0, last: lastUsed(id) }));
    let total = done.reduce((s, x) => s + x.size, 0);
    for (const x of done.sort((a, b) => a.last - b.last)) {
      const overCap = limit && total > limit;
      const lowSpace = minFree && this.freeBytes() - extraNeeded < minFree;
      if (!clearIdle && !overCap && !lowSpace) break;
      if (clearIdle && (this.running.has(x.id) || x.last > Date.now() - 86400000)) continue;
      const inUse = [...this.live.values()].some((s) => s.fileId === x.id) || ((this.lastServed || {})[x.id] || 0) > Date.now() - 10 * 60e3;
      if (inUse) continue;
      rmrf(this.prepDir(x.id)); this.state[x.id] = 'evicted'; this.prepMeta.delete(x.id); this.prepVersion++; total -= x.size;
      console.log(`[jobs] ${clearIdle ? 'clearing idle cache' : overCap ? 'over cacheLimitGB' : 'low disk space'}: removed the iPhone copy of ${path.basename((this.lib.file(x.id) || {}).path || x.id)}`);
    }
  }

  prepStatus(id) {
    if (this.state[id] === 'done') return { status: 'done', progress: 1 };
    const r = this.running.get(id);
    if (r && r.kind === 'prepare') return { status: 'running', progress: r.progress };
    if (this.queue.includes(id)) return { status: 'queued', progress: 0 };
    return { status: this.state[id] || 'none', progress: 0 };
  }

  overview({ brief = false } = {}) {
    const name = (id) => path.basename((this.lib.file(id) || {}).path || id);
    const rep = this.replacer ? this.replacer.overview({ brief }) : null;
    return {
      running: [...this.running.entries()].map(([id, r]) => ({ file: name(id), kind: r.kind, progress: Math.round(r.progress * 100) }))
        .concat(rep && rep.running ? [{ file: rep.running.file, kind: 'replace', progress: rep.running.progress }] : []),
      reading: this.ocrJob ? (brief ? { file: this.ocrJob.file, language: OCR_NAMES[this.ocrJob.lang], started: this.ocrJob.started }
        : { file: this.ocrJob.file, language: OCR_NAMES[this.ocrJob.lang], seconds: Math.round((Date.now() - this.ocrJob.started) / 1000) }) : null,
      readingQueued: this.ocrQueue.length,
      queued: this.queue.length + (rep ? rep.queued : 0),
      replace: rep,
      checkingFile: this.checks ? this.checks.now : null, damaged: this.checks ? this.checks.damaged(this.lib) : [],
      prepared: Object.values(this.state).filter((s) => s === 'done').length,
      liveSessions: this.live.size,
      encoder: this.cfg.directOnly ? 'disabled (directOnly mode)' : (ff.getEncoder() || 'none (no GPU encoder found)'),
    };
  }

  // ---------- live sessions (temporary, any device) ----------
  /**
   * Make room for a new live session of file `fileId` for `client` (the device's address): its earlier session of the
   * same file goes (a seek or a change of sound track asks for a new one). Another device's session of the same file
   * stays (Dec 14 2026: Planet Earth started on the PC stopped the stream another computer was loading).
   */
  makeRoomFor(fileId, client, caps = {}, sharedKey = null) {
    for (const [sid, s] of this.live) {
      if (s.sharedKey) continue; // shared Watch Party streams are managed by lib/party.js
      if (s.fileId === fileId && (s.client || '') === (client || '')) this.stopLive(sid);
    }
    // While a Watch Party runs, more converted streams are allowed. A viewer is never let
    // in at the cost of someone else's stream: they are asked to try again instead (caps.noEvict).
    const max = Number(this.cfg.maxLive) || (this.partyActive && this.partyActive() ? 8 : 4);
    if (caps.noEvict && this.live.size >= max) throw new Error('The PC is busy converting for others right now. Please try again in a moment.');
    while (this.live.size >= max) {
      const cand = [...this.live.entries()].filter(([, s]) => !s.sharedKey || s.sharedKey !== sharedKey).sort((a, b) => (!!a[1].sharedKey - !!b[1].sharedKey) || a[1].lastAccess - b[1].lastAccess)[0];
      if (!cand) break;
      this.stopLive(cand[0]);
    }
  }

  async startLive(f, caps, { audioIdx, start, client, grow, partyKey }) {
    const d = ff.decide(f.probe, f.path, caps, audioIdx);
    if (d.mode === 'direct') d.mode = ff.streamAudioOk(f.probe.audio[audioIdx]) ? 'remux' : 'audio';
    // The device asked for a smaller picture when converting (caps.maxh, see server.js playPlan).
    if (d.mode === 'video' && caps.maxh && f.probe.video && f.probe.video.height > caps.maxh) { d.maxHeight = caps.maxh; d.downscaled = true; }
    // When re-encoding video with input-seeking (-ss before -i), copied audio cannot be trimmed at the exact seek point
    // and starts up to ~2.5 s early (out of sync with video & subtitles). Re-encode audio cleanly in sync instead.
    if (d.mode === 'video' && f.probe.duration > VSEG) d.audioCopy = false;

    // Software encoding can't do 4K in real time: cap to 1080p BEFORE codecArgs so scale runs ahead of HDR tonemapping.
    if (d.mode === 'video' && (!ff.getEncoder() || ff.getEncoder() === 'libx264') && f.probe.video && f.probe.video.height > 1080) {
      d.maxHeight = Math.min(d.maxHeight || 2160, 1080);
      d.downscaled = true;
    }
    // Watch Party viewers with the same output profile share one live VOD session (1 ffmpeg / 1 GPU slot for up to 10 people).
    const enc = ff.getEncoder() || 'libx264';
    const outV = d.mode === 'video' ? (caps.hevc && enc.startsWith('hevc') ? 'hevc' : 'h264') : f.probe.video.codec;
    const srcA = f.probe.audio[audioIdx];
    const outA = !srcA ? 'none' : (d.mode !== 'audio' && (d.mode !== 'video' || d.audioCopy) && ff.audioOk(srcA, caps)) ? srcA.codec : ((srcA.channels || 2) > 2 && caps.eac3 ? 'eac3' : 'aac');
    const sharedKey = partyKey && !grow ? `${partyKey}:${d.mode}:${outV}:${outA}:${d.maxHeight || 0}:${d.maxBitrate || 0}` : null;
    if (sharedKey) {
      if (!this.sharedPending) this.sharedPending = new Map();
      while (this.sharedPending.has(sharedKey)) {
        try { await this.sharedPending.get(sharedKey); } catch { /* will start fresh below */ }
      }
      for (const [esid, s] of this.live) {
        if (s.sharedKey === sharedKey && s.vod && s.fileId === f.id) {
          s.lastAccess = Date.now();
          let k = 0;
          if (s.vod.copy) { while (k + 1 < s.vod.n && s.vod.starts[k + 1] <= start + 0.5) k++; }
          else k = Math.min(s.vod.n - 1, Math.floor(start / VSEG));
          if (await this.vodSegment(esid, k, 60e3)) {
            return { sid: esid, mode: s.mode, decision: s.decision || d, offset: 0, vod: true, whole: true, shared: true };
          }
          break;
        }
      }
    }

    const create = async () => {
      this.makeRoomFor(f.id, client, caps, sharedKey);
      let sid = crypto.randomBytes(8).toString('hex');
      let dir = path.join(this.liveRoot, sid);
      fs.mkdirSync(dir, { recursive: true });
      const args = ['-hide_banner', '-loglevel', 'error', '-y'];
      if (start > 0) args.push('-ss', String(start));
      const codec = ff.codecArgs(f.probe, d, { hevcOk: !!caps.hevc, eac3Ok: !!caps.eac3, audioIdx, live: true });
      if (d.mode === 'video' && f.probe.duration > VSEG) return this.startVod(f, d, codec, { start, sid, dir, client, sharedKey });
      if (d.mode !== 'video' && f.probe.duration > 60 && !grow && !this.cfg.noCopyVod) {
        const kf = await Promise.race([keyframes(f).catch(() => null), new Promise((r) => setTimeout(() => r(null), 10e3))]);
        const segs = copySegments(kf, f.probe.duration);
        if (segs) {
          try { return await this.startCopyVod(f, d, codec, segs, kf, { start, sid, dir, client, sharedKey }); } catch (e) {
            console.error(`[live] whole-title stream of ${path.basename(f.path)} failed (${e.message}); using a growing one`);
            // Fresh sid/dir so cleanup of the failed whole-title attempt can never race the fallback growing stream.
            sid = crypto.randomBytes(8).toString('hex');
            dir = path.join(this.liveRoot, sid);
            fs.mkdirSync(dir, { recursive: true });
          }
        }
      }
      args.push('-i', f.path, ...codec, ...HLS_ARGS);
      const proc = spawn(this.cfg.ffmpegPath, args, { windowsHide: true, cwd: dir });
      let err = '';
      let spawnFailed = false;
      proc.on('error', (e) => { spawnFailed = true; err = (err + ' ' + ((e && e.message) || e)).slice(-2000); });
      proc.stderr.on('data', (x) => { err = (err + x).slice(-2000); });
      proc.on('close', (code) => { if (code && this.live.has(sid)) console.error(`[live] ffmpeg exited ${code}: ${err.trim().split('\n').pop()}`); });
      const sess = { proc, dir, fileId: f.id, lastAccess: Date.now(), offset: start, mode: d.mode, decision: d, client };
      this.live.set(sid, sess);
      // A lossless (copy) stream really starts at the keyframe before `start`; know exactly where.
      let offset = start;
      if (start > 0 && d.mode !== 'video') offset = await ff.keyframeAt(f.path, start, f.probe.startTime).catch(() => start);
      sess.offset = offset;
      console.log(`[live] ${d.mode} ${path.basename(f.path)} from ${Math.round(start)}s`);
      const ok = await this.waitForPlaylist(path.join(dir, 'index.m3u8'), d.mode === 'video' ? 60e3 : 20e3, () => spawnFailed || proc.exitCode !== null || proc.signalCode !== null, d.mode === 'video' ? 0 : 30);
      if (!ok) { await this.stopLive(sid); throw new Error(`Could not start stream: ${err.trim().split('\n').pop() || 'timeout'}`); }
      return { sid, mode: d.mode, decision: d, offset };
    };

    if (!sharedKey) return create();
    const p = create();
    this.sharedPending.set(sharedKey, p);
    try { return await p; } finally { if (this.sharedPending.get(sharedKey) === p) this.sharedPending.delete(sharedKey); }
  }

  /**
   * A converted stream as a full-length on-demand playlist, so the seek bar shows the whole title at its real times
   * (Kong, Dec 13: X-Men converted for the Android tablet showed a bar of "10 seconds, then 1:23, then it keeps
   * changing", counted from where it resumed). Segment i is always [i*VSEG, (i+1)*VSEG) of the title: each ffmpeg run
   * starts on a segment boundary, forces a keyframe every VSEG seconds and keeps the title's own timestamps, so
   * segments of different runs line up. Asking for a segment that isn't made and isn't coming soon restarts the
   * conversion there (vodSegment). Only the first run's init.mp4 is offered; later runs use the same settings.
   */
  async startVod(f, d, codec, { start, sid, dir, client, sharedKey = null }) {
    const dur = f.probe.duration;
    const n = Math.ceil(dur / VSEG);
    let pl = `#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-TARGETDURATION:${VSEG + 1}\n#EXT-X-PLAYLIST-TYPE:VOD\n#EXT-X-MEDIA-SEQUENCE:0\n#EXT-X-INDEPENDENT-SEGMENTS\n#EXT-X-MAP:URI="init.mp4"\n`;
    for (let i = 0; i < n; i++) pl += `#EXTINF:${(i === n - 1 ? dur - i * VSEG : VSEG).toFixed(3)},\n${segName(i)}\n`;
    fs.writeFileSync(path.join(dir, 'index.m3u8'), `${pl}#EXT-X-ENDLIST\n`);
    const s = { proc: null, dir, fileId: f.id, lastAccess: Date.now(), offset: 0, mode: d.mode, decision: d, client, sharedKey, vod: { f, codec, n, runStart: -1, next: 0, runs: 0, lastSwitch: 0, copyJobs: new Map() } };
    this.live.set(sid, s);
    const k = Math.min(n - 1, Math.floor(start / VSEG));
    console.log(`[live] video ${path.basename(f.path)} from ${Math.round(start)}s (whole title${sharedKey ? ', shared party' : ''})`);
    if (!(await this.vodSegment(sid, k, 60e3))) { const err = s.vod.err; await this.stopLive(sid); throw new Error(`Could not start stream: ${err || 'timeout'}`); }
    return { sid, mode: d.mode, decision: d, offset: 0, vod: true, whole: true, shared: !!sharedKey };
  }

  /**
   * A re-wrapped (copied) stream as a full-length on-demand playlist, like startVod. Copied video can only be cut at
   * its keyframes, so segment i starts at keyframe starts[i] (lib/keyframes.js reads them from the file's index).
   * ffmpeg cuts its output at every keyframe (-hls_time 0) into pieces named r<run>-<n>.m4s; segment i is the pieces
   * of one run that start within it, joined (copyReady). A jump far ahead restarts the re-wrap there (vodSegment).
   * The player's clock is the title's own (offset 0), so subtitles need no shifting.
   */
  async startCopyVod(f, d, codec, segs, kf, { start, sid, dir, client, sharedKey = null }) {
    const { starts, durs } = segs;
    const n = starts.length;
    let pl = `#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-TARGETDURATION:${Math.ceil(Math.max(...durs))}\n#EXT-X-PLAYLIST-TYPE:VOD\n#EXT-X-MEDIA-SEQUENCE:0\n#EXT-X-INDEPENDENT-SEGMENTS\n#EXT-X-MAP:URI="init.mp4"\n`;
    for (let i = 0; i < n; i++) pl += `#EXTINF:${durs[i].toFixed(6)},\n${segName(i)}\n`;
    fs.writeFileSync(path.join(dir, 'index.m3u8'), `${pl}#EXT-X-ENDLIST\n`);
    const s = { proc: null, dir, fileId: f.id, lastAccess: Date.now(), offset: 0, mode: d.mode, decision: d, client, sharedKey,
      vod: { f, codec, n, starts, kf, copy: true, runStart: -1, next: 0, runs: 0, runList: [], lastSwitch: 0, copyJobs: new Map() } };
    this.live.set(sid, s);
    let k = 0; while (k + 1 < n && starts[k + 1] <= start + 0.5) k++;
    console.log(`[live] ${d.mode} ${path.basename(f.path)} from ${Math.round(start)}s (whole title, ${n} parts${sharedKey ? ', shared party' : ''})`);
    if (!(await this.vodSegment(sid, k, 60e3))) { const err = s.vod.err; await this.stopLive(sid); throw new Error(err ? err.trim().split('\n').pop() : 'timeout'); }
    return { sid, mode: d.mode, decision: d, offset: 0, vod: true, whole: true, shared: !!sharedKey };
  }

  copyStart(s, k) {
    const v = s.vod;
    const init = v.runs ? `init-${v.runs}.mp4` : 'init.mp4';
    const run = { n: v.runs, k, init, at: v.starts[k], list: `run-${v.runs}.m3u8`, stopped: false, base: null, cacheSig: '', cacheVal: null };
    // ffmpeg seeks to the keyframe before the time it is given (and, for files with B-frames, 0.13 s before that): a
    // time just after the segment's keyframe lands on it. -output_ts_offset puts the title's own times back.
    const x = k > 0 ? v.starts[k] + 0.15 : 0;
    // -noaccurate_seek: converted sound starts with the picture, not 0.13 s after it (a gap where two runs meet)
    // -readrate: a minute of video at once, then 4x real time, so a busy drive isn't read flat out for the whole title
    // (the player never buffers more than a minute ahead, and a jump further on starts a new run there).
    const args = ['-hide_banner', '-loglevel', 'error', '-y', '-readrate', String(COPY_RATE), '-readrate_initial_burst', String(COPY_BURST),
      ...(x ? ['-noaccurate_seek', '-ss', x.toFixed(6)] : []), '-i', v.f.path, ...v.codec, '-output_ts_offset', (x + TS_LEAD).toFixed(6),
      '-f', 'hls', '-hls_time', '0', '-hls_list_size', '0', '-hls_segment_type', 'fmp4',
      '-hls_segment_options', 'movflags=+frag_discont', '-hls_fmp4_init_filename', init,
      '-hls_flags', 'independent_segments+temp_file', '-start_number', '0', '-hls_segment_filename', `r${v.runs}-%06d.m4s`, run.list];
    v.runs += 1; v.runStart = k; v.next = k; v.err = ''; v.spawnFailed = false; v.lastSwitch = Date.now();
    v.runList.push(run);
    const proc = spawn(this.cfg.ffmpegPath, args, { windowsHide: true, cwd: s.dir });
    proc.on('error', (e) => { v.spawnFailed = true; v.err = (v.err + ' ' + ((e && e.message) || e)).slice(-2000); });
    proc.stderr.on('data', (b) => { v.err = (v.err + b).slice(-2000); });
    proc.on('close', (code) => { if (code && !proc.vodOld && this.live.has(s.sid)) console.error(`[live] ffmpeg exited ${code}: ${v.err.trim().split('\n').pop()}`); });
    run.proc = proc;
    s.proc = proc;
    if (k > 0) console.log(`[live] re-wrapping from ${Math.round(v.starts[k])}s`);
  }

  /** The pieces a copy run has made so far: [{ name, start, end }], placed on the title's clock (cached by mtime+size). */
  copyPieces(s, run) {
    const v = s.vod;
    let listPath = path.join(s.dir, run.list);
    // Windows won't let ffmpeg replace the list while it is being read here. When that happens to its last version, the one
    // with the final piece, ffmpeg leaves it beside the old one.
    if (run.proc && run.proc.exitCode === 0 && fs.existsSync(`${listPath}.tmp`)) listPath += '.tmp';
    let st;
    try { st = fs.statSync(listPath); } catch { return { list: [], ended: false }; }
    const sig = `${st.size}:${Math.floor(st.mtimeMs)}:${run.stopped ? 1 : 0}`;
    if (run.cacheSig === sig && run.cacheVal) return run.cacheVal;
    let t = ''; try { t = fs.readFileSync(listPath, 'utf8'); } catch { return { list: [], ended: false }; }
    const raw = [...t.matchAll(/#EXTINF:([\d.]+),\s*\n(r\d+-\d+\.m4s)/g)].map((m) => ({ d: Number(m[1]), name: m[2] }));
    const ended = t.includes('#EXT-X-ENDLIST');
    // A stopped run's last piece may be cut short.
    if (run.stopped && !ended) raw.pop();
    if (run.base === null && raw.length) {
      // Where the run really started: the keyframe asked for, or one shortly before it if ffmpeg's seek fell short.
      const isKey = (x) => { let lo = 0; let hi = v.kf.length - 1; while (lo < hi) { const m = (lo + hi) >> 1; if (v.kf[m] < x - 0.003) lo = m + 1; else hi = m; } return near(v.kf[lo], x); };
      const idx = v.kf.findIndex((x) => near(x, run.at));
      const cands = [run.at, ...v.kf.slice(Math.max(0, idx - 8), Math.max(0, idx)).reverse()];
      const need = Math.min(3, raw.length - (ended ? 1 : 0));
      if (need <= 0 && ended) run.base = run.at;
      for (const c of cands) {
        if (run.base !== null || need <= 0) break;
        let x = c; let hits = 0;
        for (let j = 0; j < need; j++) { x += raw[j].d; if (isKey(x)) hits++; }
        if (hits > 0) run.base = c;
      }
      if (run.base === null && need >= 3) { run.base = NaN; console.error(`[live] re-wrap pieces don't line up with the keyframes of ${path.basename(v.f.path)}`); }
    }
    let out;
    if (run.base === null || Number.isNaN(run.base)) out = { list: [], ended, bad: Number.isNaN(run.base) };
    else {
      let x = run.base;
      const list = raw.map((r) => { const p = { name: r.name, start: x, end: x + r.d }; x += r.d; return p; });
      out = { list, ended };
    }
    run.cacheSig = sig;
    run.cacheVal = out;
    return out;
  }

  /** Segment i of a copied stream, joined asynchronously from the pieces of the newest run that has all of it. */
  async copyReady(s, i) {
    const v = s.vod;
    const file = path.join(s.dir, segName(i));
    if (fs.existsSync(file)) return file;
    if (v.copyJobs.has(i)) return v.copyJobs.get(i);
    const from = v.starts[i]; const to = i + 1 < v.n ? v.starts[i + 1] : Infinity;
    let chosen = null;
    for (const run of [...v.runList].reverse()) {
      if (run.k > i) continue;
      const { list, ended } = this.copyPieces(s, run);
      const parts = list.filter((p) => p.start > from - 0.003 && p.start < to - 0.003);
      if (!parts.length || !near(parts[0].start, from)) continue;
      const last = list[list.length - 1];
      const whole = to === Infinity ? ended : last.end > to - 0.003;
      if (!whole) continue;
      chosen = { run, parts };
      break;
    }
    if (!chosen) return null;
    const job = (async () => {
      const tmp = `${file}.${chosen.run.n}.tmp`;
      try {
        const tracks = trackTimes(await fs.promises.readFile(path.join(s.dir, chosen.run.init)));
        const bufs = await Promise.all(chosen.parts.map((p, j) => fs.promises.readFile(path.join(s.dir, p.name)).then((b) => fragmentsOnly(placeKeyframe(b, tracks, p.start + TS_LEAD), j === 0))));
        await fs.promises.writeFile(tmp, Buffer.concat(bufs));
        await fs.promises.rename(tmp, file);
        for (const p of chosen.parts) fs.promises.unlink(path.join(s.dir, p.name)).catch(() => {});
        return file;
      } catch {
        fs.promises.unlink(tmp).catch(() => {});
        return fs.existsSync(file) ? file : null;
      }
    })().finally(() => { if (v.copyJobs.get(i) === job) v.copyJobs.delete(i); });
    v.copyJobs.set(i, job);
    return job;
  }

  vodRun(s, k) {
    const v = s.vod;
    // Serialize concurrent switch requests so two coroutines never spawn duplicate ffmpeg processes.
    if (v.switching) { v.pendingK = k; return; }
    v.pendingK = null;
    const old = s.proc;
    if (old && old.exitCode === null && old.signalCode === null) {
      old.vodOld = true;
      const list = path.join(s.dir, `run-${v.runs - 1}.m3u8`);
      if (v.copy) {
        const run = v.runList.find((r) => r.proc === old); if (run) run.stopped = true;
        v.switching = stopFfmpeg(old).then(() => {
          const target = v.pendingK !== null ? v.pendingK : k;
          v.pendingK = null;
          v.switching = null;
          if (this.live.get(s.sid) === s) this.copyStart(s, target);
        });
        return;
      }
      v.switching = stopFfmpeg(old).then(() => {
        const target = v.pendingK !== null ? v.pendingK : k;
        v.pendingK = null;
        v.switching = null;
        // Asked to end, ffmpeg still writes the segment it was at, cut short: that one has to be made again.
        let t = ''; try { t = fs.readFileSync(list, 'utf8'); } catch { /* none written yet */ }
        const last = [...t.matchAll(/#EXTINF:([\d.]+),\s*\n(seg(\d+)\.m4s)/g)].pop();
        if (last && Number(last[1]) < VSEG - 0.1 && Number(last[3]) < v.n - 1) rmrf(path.join(s.dir, last[2]));
        if (this.live.get(s.sid) === s) this.vodStart(s, target);
      });
      return;
    }
    if (v.copy) this.copyStart(s, k); else this.vodStart(s, k);
  }

  vodStart(s, k) {
    const v = s.vod;
    const enc = ff.getEncoder() || 'libx264';
    const args = ['-hide_banner', '-loglevel', 'error', '-y'];
    if (k > 0) args.push('-ss', String(k * VSEG));
    args.push('-i', v.f.path, ...v.codec,
      '-force_key_frames', `expr:gte(t,n_forced*${VSEG})`, ...(enc.endsWith('nvenc') ? ['-forced-idr', '1'] : []),
      // Align segment timestamps exactly to k * VSEG (no +1 s TS_LEAD shift): iOS AVFoundation rejects segK when its
      // video starts 1 s past the playlist boundary (e.g. 2191 s for a seek to 2190 s) and loops aborting it.
      '-output_ts_offset', String(k * VSEG),
      // frag_discont: each segment carries the title's own time (tfdt). Without it ffmpeg 9 starts every run's
      // segments at 0 and puts the offset in that run's init.mp4 only, so after a jump hls.js placed the new run's
      // segments at the wrong time and kept asking for the one before (Kong, Dec 13: X-Men "loads forever" on Android).
      '-f', 'hls', '-hls_time', String(VSEG), '-hls_list_size', '0', '-hls_segment_type', 'fmp4',
      '-hls_segment_options', 'movflags=+frag_discont', '-hls_fmp4_init_filename', v.runs ? `init-${v.runs}.mp4` : 'init.mp4', '-hls_flags', 'independent_segments+temp_file',
      '-start_number', String(k), '-hls_segment_filename', 'seg%05d.m4s', `run-${v.runs}.m3u8`);
    v.runs += 1; v.runStart = k; v.next = k; v.err = ''; v.spawnFailed = false; v.lastSwitch = Date.now();
    const proc = spawn(this.cfg.ffmpegPath, args, { windowsHide: true, cwd: s.dir });
    proc.on('error', (e) => { v.spawnFailed = true; v.err = (v.err + ' ' + ((e && e.message) || e)).slice(-2000); });
    proc.stderr.on('data', (x) => { v.err = (v.err + x).slice(-2000); });
    proc.on('close', (code) => { if (code && !proc.vodOld && this.live.has(s.sid)) console.error(`[live] ffmpeg exited ${code}: ${v.err.trim().split('\n').pop()}`); });
    s.proc = proc;
    if (k > 0) console.log(`[live] converting from ${k * VSEG}s`);
  }

  /** The file of segment i of a converted stream, once it is made (null if it can't be). */
  async vodSegment(sid, i, waitMs = 45e3, aborted = () => false) {
    const s = this.live.get(sid);
    if (!s || !s.vod || !(i >= 0 && i < s.vod.n)) return null;
    s.sid = sid;
    const waiting = s.vod.waiting || (s.vod.waiting = new Set());
    const me = { i };
    waiting.add(me);
    try { return await this.waitForSegment(s, i, waitMs, aborted); } finally { waiting.delete(me); }
  }

  /** A jump the re-wrap's limited speed would take over 3 s to reach: starting again there takes about 1.5 s. Not while
   *  an earlier part is still asked for (Safari asks for several at once): that would restart it back and forth. */
  slowToReach(v, i) {
    if (!v.copy || i <= v.next + 1) return false;
    if ([...v.waiting].some((w) => w.i < i)) return false;
    const end = i + 1 < v.n ? v.starts[i + 1] : v.f.probe.duration;
    return (end - v.starts[v.runStart] - COPY_BURST) / COPY_RATE - (Date.now() - v.lastSwitch) / 1000 > 3;
  }

  async waitForSegment(s, i, waitMs, aborted) {
    const sid = s.sid;
    const v = s.vod;
    const file = path.join(s.dir, segName(i));
    const ready = async () => (v.copy ? await this.copyReady(s, i) : (fs.existsSync(file) ? file : null));
    const made = () => {
      if (!v.copy) { while (fs.existsSync(path.join(s.dir, segName(v.next)))) v.next += 1; return; }
      const run = v.runList[v.runList.length - 1];
      const { list, bad } = run ? this.copyPieces(s, run) : { list: [], bad: false };
      if (bad) { v.err = 'keyframe mismatch'; return true; }
      const end = list.length ? list[list.length - 1].end : -1;
      while (v.next + 1 < v.n && v.starts[v.next + 1] <= end + 0.003) v.next += 1;
      return false;
    };
    const until = Date.now() + waitMs;
    while (Date.now() < until && this.live.get(sid) === s && !aborted()) {
      if (v.switching) { await v.switching; continue; }
      if (await ready()) return file;
      if (made()) return null;
      const running = s.proc && !v.spawnFailed && s.proc.exitCode === null && s.proc.signalCode === null;
      // Shared Watch Party sessions use a wider forward window (+10 vs +3) and a short switch cooldown so Safari's
      // prefetch doesn't ping-pong restart ffmpeg, while still honoring every explicit rewind or jump (e.g. back to 0:00).
      const fwd = s.sharedKey ? 10 : 3;
      const cooldownOk = !s.sharedKey || (Date.now() - (v.lastSwitch || 0) >= 1500);
      if (!running) {
        if (v.spawnFailed) return null;
        if (s.proc && (s.proc.exitCode !== null || s.proc.signalCode !== null)) {
          const failed = s.proc.exitCode !== 0 || s.proc.signalCode !== null;
          if (failed || (i >= v.runStart && i <= v.next + 1)) {
            if (await ready()) return file; // it ended just after the look above
            if (v.copy && !v.err) v.err = 'the re-wrap ended without this part';
            return null;
          }
        }
        this.vodRun(s, i);
      } else if (cooldownOk && (i < v.runStart || i > v.next + fwd || this.slowToReach(v, i))) {
        this.vodRun(s, i);
      }
      await new Promise((r) => setTimeout(r, 150));
    }
    return !aborted() && (await ready()) ? file : null;
  }

  /** Wait until a playlist has at least one segment, and ideally `minSeconds` of video (Safari starts faster with a buffer). */
  async waitForPlaylist(file, timeoutMs, failed = () => false, minSeconds = 0) {
    const until = Date.now() + timeoutMs;
    let info = playlistInfo(file);
    while (Date.now() < until) {
      info = playlistInfo(file);
      if (info.segments >= 1 && (info.ended || info.duration >= minSeconds)) return true;
      if (failed()) return info.segments >= 1;
      await new Promise((r) => setTimeout(r, 250));
    }
    return info.segments >= 1;
  }

  touchLive(sid) { const s = this.live.get(sid); if (s) s.lastAccess = Date.now(); return s; }
  stopLive(sid) {
    const s = this.live.get(sid);
    if (!s) return undefined;
    this.live.delete(sid);
    return stopFfmpeg(s.proc).then(() => rmrf(s.dir));
  }
  reapLive() {
    for (const [sid, s] of this.live) if (Date.now() - s.lastAccess > 15 * 60e3) this.stopLive(sid);
  }
  /** Resolves once the ffmpegs have ended (2 s at most). */
  stopAll() {
    if (this.replacer) this.replacer.stop();
    const ends = [...this.live.keys()].map((sid) => this.stopLive(sid));
    for (const r of this.running.values()) { r.cancelled = true; ends.push(stopFfmpeg(r.proc)); }
    if (this.ocrJob) { this.ocrJob.cancelled = true; try { this.ocrJob.proc.kill('SIGKILL'); } catch { /* */ } }
    return Promise.all(ends);
  }
}

module.exports = { Jobs, playlistInfo, isPicture };
