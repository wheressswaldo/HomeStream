'use strict';
// Chapter-based skip detection (Skip Opening, Skip Recap, Next Episode / Credits) with zero runtime CPU overhead.
// Reads existing MKV/MP4 chapter markers from ffprobe (-show_chapters) and matches anime, TV, and Blu-ray conventions.
const { execFile } = require('child_process');

const RECAP_RE = /^(?:recap|previously(?:\s+on\b.*)?|summary|last\s+time)\b/i;
const OPENING_EXPLICIT_RE = /^(?:op(?:\s*(?:\d+|theme|song|credits|title))?|opening(?:\s*(?:theme|song|credits|sequence|title))?|theme\s*song|intro\s*song|title\s*sequence|main\s*titles?)\b/i;
const OPENING_INTRO_RE = /^(?:intro|introduction)$/i;
const ENDING_RE = /^(?:ed(?:\s*(?:\d+|theme|song|credits))?|ending(?:\s*(?:theme|song|credits))?|credits?(?:\s*start)?|end\s*credits|outro|closing|next\s*episode.*|preview|pv)\b/i;

function parseChapters(raw) {
  if (!Array.isArray(raw) || !raw.length) return [];
  const out = [];
  for (const c of raw) {
    const s = Math.round(Number(c && c.start_time) * 10) / 10;
    const e = Math.round(Number(c && c.end_time) * 10) / 10;
    const t = String((c && c.tags && (c.tags.title || c.tags.TITLE)) || '').trim();
    if (Number.isFinite(s) && Number.isFinite(e) && e > s && t) out.push({ s, e, t });
  }
  return out;
}

/** Fast, bounded ffprobe chapter read for existing files probed before chapter storage was added.
 *  Returns null on timeout/error (so callers don't permanently cache [] on transient HDD stalls) and deduplicates in-flight probes. */
const inflightChapters = new Map();
function probeChapters(filePath, ffprobePath = 'ffprobe') {
  if (inflightChapters.has(filePath)) return inflightChapters.get(filePath);
  const p = new Promise((resolve) => {
    execFile(ffprobePath, ['-v', 'quiet', '-print_format', 'json', '-show_chapters', filePath], { timeout: 3000, maxBuffer: 2 * 1024 * 1024, windowsHide: true }, (err, stdout) => {
      if (err || !stdout) return resolve(null);
      try { resolve(parseChapters(JSON.parse(stdout).chapters)); } catch { resolve(null); }
    });
  }).finally(() => { if (inflightChapters.get(filePath) === p) inflightChapters.delete(filePath); });
  inflightChapters.set(filePath, p);
  return p;
}

/**
 * Identify Skip Recap, Skip Opening, and Ending (Skip Ending, Next Episode) windows from normalized chapters [{ s, e, t }].
 * Tuned for real anime & TV chapter naming (including cold-open "Intro" before "OP", Episode 1 "OP" at end, etc.).
 */
function detectSkips(chapters, duration) {
  const dur = Number(duration) || 0;
  if (!Array.isArray(chapters) || !chapters.length || dur < 180) return [];
  const skips = [];

  // 1. Recap (first 40% of episode)
  const recap = chapters.find((c) => RECAP_RE.test(c.t) && c.s < dur * 0.4 && (c.e - c.s) >= 15 && (c.e - c.s) <= 240);
  if (recap) skips.push({ kind: 'recap', label: 'Skip Recap', start: recap.s, end: recap.e });

  // 2. Opening: prefer explicit OP/Opening in first 60%; fall back to "Intro" only when no explicit opening exists.
  let opening = chapters.find((c) => OPENING_EXPLICIT_RE.test(c.t) && c.s < dur * 0.6 && (c.e - c.s) >= 18 && (c.e - c.s) <= 185);
  if (!opening) {
    opening = chapters.find((c) => {
      if (!OPENING_INTRO_RE.test(c.t) || c.s >= dur * 0.45) return false;
      const len = c.e - c.s;
      return c.s >= 5 ? (len >= 20 && len <= 160) : (len >= 25 && len <= 125);
    });
  }
  if (opening) skips.push({ kind: 'opening', label: 'Skip Opening', start: opening.s, end: opening.e });

  // 3. Ending / Credits / Preview (final 45% of episode; also catches Episode 1s that put "OP"/"Opening" at the end)
  const ending = chapters.find((c) => {
    if (c.s < dur * 0.55) return false;
    if (ENDING_RE.test(c.t)) return true;
    return c.s >= dur * 0.65 && OPENING_EXPLICIT_RE.test(c.t);
  });
  if (ending) {
    // An epilogue (15 s or longer) after the song: skip the song only, and offer the next episode once the story is over.
    const story = chapters.filter((c) => c.s >= ending.e && c.e - c.s >= 15 && !ENDING_RE.test(c.t) && !/^cast\b/i.test(c.t));
    if (story.length) skips.push({ kind: 'credits', label: 'Skip Ending', start: ending.s, end: story[0].s });
    skips.push({ kind: 'ending', label: 'Next Episode', start: story.length ? story[story.length - 1].e : ending.s, end: dur });
  }

  return skips.sort((a, b) => a.start - b.start);
}

module.exports = { parseChapters, probeChapters, detectSkips };
