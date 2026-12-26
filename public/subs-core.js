'use strict';
// Subtitle logic for the video player (public/player-core.js), which the main app and the Watch Party room share, so the two
// can't drift apart (Kong, Dec 15 2026: "make sure it's shared with the regular playback, the multi subtitles and the
// formatting"). Pure functions: the pages keep their own state. The look of the lines is in subs.css, also shared.
//   - languages and scripts of tracks (scriptOfLang, scriptOfCues, trackLangOf, subLangs, langOrder, subInfo)
//   - the default pick (pickSubs): English, else Chinese, else none; a pick made before for the show wins
//   - two languages at once (mergeVtt, dualUrl): English on top, else A-Z, each language holds its place
//   - where the lines sit (liftCues, placeCues): one line up from the bottom edge, inside a letterboxed film
(() => {
  const LANG_BASE = { eng: 'en', chi: 'zh', zho: 'zh', cmn: 'zh', yue: 'zh', chs: 'zh', cht: 'zh', jpn: 'ja', kor: 'ko',
    spa: 'es', fre: 'fr', fra: 'fr', ger: 'de', deu: 'de', ita: 'it', por: 'pt', rus: 'ru', ara: 'ar', hin: 'hi', tha: 'th',
    vie: 'vi', ind: 'id', may: 'ms', msa: 'ms', dut: 'nl', nld: 'nl', swe: 'sv', nor: 'no', nob: 'no', dan: 'da', fin: 'fi',
    pol: 'pl', tur: 'tr', heb: 'he', gre: 'el', ell: 'el', cze: 'cs', ces: 'cs', hun: 'hu', rum: 'ro', ron: 'ro', ukr: 'uk',
    fil: 'tl', tgl: 'tl', per: 'fa', fas: 'fa' };

  const HANS = /[这们说为个么来时会对没过还经发头问样认语话请现实应该让觉当开体员关机从热爱谢东车门间]/g;
  const HANT = /[這們說為個麼來時會對沒過還經發頭問樣認語話請現實應該讓覺當開體員關機從熱愛謝東車門間]/g;
  function scriptOfLang(lang, label) {
    const l = String(lang || '').toLowerCase(); const t = String(label || '');
    if (/^(zh|chi|zho|cmn|yue|chs|cht)/.test(l) || /chinese|中文|简体|繁體|繁体/i.test(t)) {
      return /hant|tw|hk|mo|cht|big5|traditional|繁/i.test(`${l} ${t}`) ? 'zh-Hant' : 'zh-Hans';
    }
    if (/^(ja|jpn)/.test(l)) return 'ja';
    if (/^(ko|kor)/.test(l)) return 'ko';
    return null;
  }
  function scriptOfCues(track) {
    const cues = track && track.cues;
    if (!cues || !cues.length) return null;
    let text = '';
    for (let i = 0; i < cues.length && i < 300; i++) text += `${cues[i].text || ''}\n`;
    const n = (re) => (text.match(re) || []).length;
    const hangul = n(/[\uac00-\ud7af]/g); const kana = n(/[\u3040-\u30ff]/g); const han = n(/[\u3400-\u9fff]/g);
    if (hangul > 20 && hangul >= kana) return 'ko';
    if (kana > 20) return 'ja';
    if (han > 20) return n(HANT) > n(HANS) ? 'zh-Hant' : 'zh-Hans';
    return null;
  }

  function trackLangOf(s) {
    const script = scriptOfLang(s.lang, s.label);
    if (script) return { base: script.startsWith('zh') ? 'zh' : script, script };
    const p = String(s.lang || '').toLowerCase().split(/[-_]/)[0];
    const base = p && p !== 'und' ? (LANG_BASE[p] || p) : (/\benglish\b/i.test(s.label || '') ? 'en' : '');
    return { base, script: null };
  }
  /** English first, then by name A-Z: the order of the menu and of two languages on screen (top first). */
  const langOrder = (a, b) => (a.base === 'en' ? -1 : b.base === 'en' ? 1 : a.name.localeCompare(b.name));
  /** The video's subtitle languages, one per language (no forced/signs-only tracks), in langOrder. */
  function subLangs(list) {
    const seen = new Set(); const langs = [];
    for (const s of list) {
      const { base, script } = trackLangOf(s);
      if (!base || seen.has(base) || /\b(forced|signs?|songs?)\b/i.test(s.label || '')) continue;
      seen.add(base);
      langs.push({ s, base, script, name: String(s.label || base).split(' · ')[0] });
    }
    return langs.sort(langOrder);
  }
  const vttSec = (x) => { const p = x.trim().replace(',', '.').split(':').map(Number); return p.length === 3 ? p[0] * 3600 + p[1] * 60 + p[2] : p[0] * 60 + p[1]; };
  const vttStamp = (x) => { const h = Math.floor(x / 3600); const m = Math.floor((x % 3600) / 60); return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${(x % 60).toFixed(3).padStart(6, '0')}`; };
  function vttCues(text) {
    const out = [];
    for (const block of String(text).replace(/\r/g, '').split(/\n\n+/)) {
      const lines = block.split('\n');
      const i = lines.findIndex((l) => l.includes('-->'));
      if (i < 0) continue;
      const m = /^\s*([\d:.,]+)\s*-->\s*([\d:.,]+)(.*)$/.exec(lines[i]);
      if (!m) continue;
      const body = lines.slice(i + 1).filter((l) => l.replace(/<[^>]*>/g, '').trim());
      if (!body.length) continue;
      const settings = (m[3] || '').trim();
      const line = /(?:^|\s)line:(-?[\d.]+)(%?)/.exec(settings);
      // Placed by the file near the top (signs, a second speaker): kept as its own cue, where the file put it.
      const top = !!line && (line[2] === '%' ? Number(line[1]) < 50 : Number(line[1]) >= 0 && Number(line[1]) < 6);
      // Placed by the server inside a letterboxed film (server.js placeInFilm): where the last line ends, in %.
      const anchor = line && line[2] === '%' && !top ? Number(line[1]) + 6 * body.length : null;
      out.push({ a: vttSec(m[1]), z: vttSec(m[2]), body, settings, top, anchor });
    }
    return out.filter((c) => c.z > c.a);
  }
  /** One WebVTT made of two: at every moment the first language's lines, then the second's, each line marked with
   *  its language (<c.en>, <c.zh>) for the fonts. Cue edges less than 0.12 s apart are taken as one, so a line in one
   *  language doesn't blink while the other changes a moment earlier or later. */
  function mergeVtt(texts, bases) {
    const tag = (body, k) => body.map((l) => `<c.${bases[k]}.l${k + 1}>${l}</c>`);
    const all = texts.map((t) => vttCues(t));
    const out = [];
    for (let k = 0; k < all.length; k++) for (const c of all[k]) if (c.top) out.push({ a: c.a, z: c.z, settings: c.settings, text: tag(c.body, k).join('\n') });
    const bottom = all.map((cs) => cs.filter((c) => !c.top));
    const edges = [];
    for (const cs of bottom) for (const c of cs) edges.push(c.a, c.z);
    edges.sort((x, y) => x - y);
    const snap = new Map(); let rep = null;
    for (const e of edges) { if (rep === null || e - rep >= 0.12) rep = e; snap.set(e, rep); }
    const cues = bottom.map((cs) => cs.map((c) => ({ ...c, a: snap.get(c.a), z: snap.get(c.z) })).filter((c) => c.z > c.a).sort((x, y) => x.a - y.a));
    const times = [...new Set(snap.values())].sort((x, y) => x - y);
    const head = cues.map(() => 0);
    let last = null;
    for (let i = 0; i + 1 < times.length; i++) {
      const t0 = times[i]; const t1 = times[i + 1]; const mid = (t0 + t1) / 2;
      const lines = []; let anchor = null; const had = [];
      for (let k = 0; k < cues.length; k++) {
        const cs = cues[k];
        let h = head[k];
        while (h < cs.length && cs[h].z <= mid) h++;
        head[k] = h;
        const before = lines.length;
        for (let j = h; j < cs.length; j++) {
          const c = cs[j];
          if (c.a > mid) break;
          if (c.z > mid) { lines.push(...tag(c.body, k)); if (c.anchor !== null) anchor = anchor === null ? c.anchor : Math.max(anchor, c.anchor); }
        }
        had[k] = lines.length > before;
      }
      if (!lines.length) { last = null; continue; }
      // Each language holds its place (Kong, Dec 14 2026: English jumped down whenever the Chinese line was gone): the
      // lower language's line stays, empty, so the upper one doesn't drop into it.
      if (had[0] && !had[1]) lines.push(...tag(['\u00a0'], 1));
      const text = lines.join('\n');
      const settings = anchor === null ? '' : `line:${Math.max(0, anchor - 4.6 * lines.length).toFixed(1)}% position:50% align:center`;
      if (last && last.text === text && last.z === t0 && last.settings === settings) { last.z = t1; continue; }
      last = { a: t0, z: t1, settings, text };
      out.push(last);
    }
    out.sort((x, y) => x.a - y.a);
    return `WEBVTT\n\n${out.map((c) => `${vttStamp(c.a)} --> ${vttStamp(c.z)}${c.settings ? ` ${c.settings}` : ''}\n${c.text}`).join('\n\n')}\n`;
  }

  /** A track's language, script and kind. s: the page's entry for the track ({lang, label, dual}), seen: the script read
   *  from its text (or null), t: the TextTrack. */
  function subInfo(t, s, seen) {
    if (s && s.dual) return { base: s.dual.join('+'), script: null, label: s.label, forced: false, sdh: false };
    const lang = String((s && s.lang) || t.language || '').toLowerCase();
    const label = (s && s.label) || t.label || '';
    const script = seen || scriptOfLang(lang, label);
    const p = lang.split(/[-_]/)[0];
    let base = p && p !== 'und' ? (LANG_BASE[p] || p) : '';
    if (script) base = script.startsWith('zh') ? 'zh' : script;
    else if (!base && /\benglish\b/i.test(label)) base = 'en';
    // Anime releases carry a "Signs & Songs" track beside the full one: it counts like a forced track, never the default.
    return { base, script: script || null, label, forced: t.kind === 'forced' || /\b(forced|signs?|songs?)\b/i.test(label), sdh: /\b(sdh|cc)\b/i.test(label) };
  }
  /** The track to show by default. list: [{t, ...subInfo}], saved: what this show remembered ('off', or {base, script, label, forced}). */
  function pickSubs(list, saved) {
    if (!list.length) return { why: 'no tracks' };
    if (saved === 'off') return { why: 'off, chosen before' };
    // Within a language: full subtitles before forced-only, plain before SDH, then the script and track asked for.
    // A pick carried over from another episode also keeps its kind (a signs-only pick stays signs-only).
    const best = (match, script, label, forced = false) => {
      const score = (x) => (x.forced === forced ? 16 : 0) + (x.sdh ? 0 : 2) + (script && x.script === script ? 4 : 0) + (label && x.label === label ? 1 : 0);
      return list.filter(match).reduce((a, b) => (!a || score(b) > score(a) ? b : a), null);
    };
    let x = saved && best((y) => (saved.base ? y.base === saved.base : y.label === saved.label), saved.script, saved.label, !!saved.forced);
    if (x) return { track: x.t, why: 'chosen before' };
    x = best((y) => y.base === 'en');
    if (x) return { track: x.t, why: 'English' };
    return { why: 'no default track' };
  }
  /** What the C key turns back on: the languages last on for this title (choice: its saved entry), else `fallback`, else
   *  English, else the first track. { bases } for two languages at once, { track } for one. */
  function subsToRestore(list, choice, fallback) {
    let want = (choice && choice.last) || fallback;
    const pair = want && want.base ? want.base.split('+') : [];
    if (pair.length === 2) {
      const here = pair.filter((b) => list.some((x) => x.base === b));
      if (here.length === 2) return { bases: here };
      want = here.length ? { base: here[0] } : null;
    }
    return { track: pickSubs(list, want).track || (list[0] && list[0].t) || null };
  }
  /** The plain track of one language: full subtitles before forced-only, plain before SDH. list: [{t, ...subInfo}]. */
  function singleOf(list, base) {
    const l = list.filter((x) => x.base === base);
    return (l.find((x) => !x.forced && !x.sdh) || l.find((x) => !x.forced) || l[0] || {}).t || null;
  }
  /** A blob address for the WebVTT of two languages (a before b: see langOrder). */
  function dualUrl(a, b, ta, tb) {
    return URL.createObjectURL(new Blob([mergeVtt([ta, tb], [a.base, b.base])], { type: 'text/vtt' }));
  }

  // Plain subtitles: browsers put the last line right on the bottom edge of the picture. Raise each cue one line, the
  // way streaming services do. A cue of N lines goes on line -(N+1) from the bottom, so 1- and 2-line cues get the same
  // gap. Cues that the subtitle file places itself are left where they are. The iPhone's full-screen player shows the same cues.
  // small: a two-language track (its lines are smaller, see subs.css). bars: baked-in black bars ({ top, bottom }), if any.
  function liftCues(track, small, bars) {
    const cues = track && track.cues;
    if (!cues) return;
    const hasBars = !!(bars && bars.bottom > 0);
    for (let i = 0; i < cues.length; i++) {
      const c = cues[i];
      if (c.hsLine !== undefined) continue;
      // For files with baked-in black bars, server.js placeInFilm writes line:XX% position:50% align:center for iPhone
      // native fullscreen/AirPlay; adopt those bottom cues here so desktop/Android/Watch Party size and position them
      // accurately inside the film too, while leaving top signs/speaker cues untouched.
      const serverPlaced = hasBars && !c.snapToLines && typeof c.line === 'number' && c.line >= 50 && c.position === 50 && c.align === 'center';
      if ((c.line !== 'auto' || !c.snapToLines) && !serverPlaced) continue;
      const lines = String(c.text || '').replace(/\n+$/, '').split('\n').length;
      // Centred across the picture, spelled out: Kong (Dec 8 2026) saw X-Men's lines "in the bottom right corner" on his iPhone.
      try {
        if (!serverPlaced) c.line = -(lines + 1);
        c.hsLine = -(lines + 1); c.hsLines = lines; c.hsSmall = !!small;
        c.align = 'center'; c.position = 50; c.positionAlign = 'center';
      } catch { /* not a VTTCue */ }
    }
  }

  // Consistent proportional subtitle sizing across every screen, window shape, Watch Party, and letterboxed movie:
  // browsers default ::cue to 5% of the <video> element's CSS box height (including black bars), which blew subtitles up
  // 2-3x on tall/letterboxed viewports. Size directly as a fixed share of the actual painted film height (ph):
  //   - single language: 4.8% of ph (~52px at 1080p, matching Samsung TV & streaming services)
  //   - dual languages:  3.7% of ph (~40px at 1080p, matching Samsung TV & local 16:9 playback)
  const SINGLE_RATIO = 0.048;
  const DUAL_RATIO = 0.037;
  const SINGLE_LH = 1.24;
  const DUAL_LH = 1.18;
  let cueStyleEl = null;
  let lastCueCss = '';
  function applyCueFontSize(singlePx, dualPx) {
    const s = singlePx.toFixed(2);
    const d = dualPx.toFixed(2);
    const css = `video::cue,video::-webkit-media-text-track-display{font-size:${s}px!important;line-height:${SINGLE_LH}!important;}`
      + `video.subs-dual::cue,video.subs-dual::-webkit-media-text-track-display{font-size:${d}px!important;line-height:${DUAL_LH}!important;}`;
    if (css === lastCueCss && cueStyleEl && cueStyleEl.isConnected) return;
    lastCueCss = css;
    if (!cueStyleEl || !cueStyleEl.isConnected) {
      cueStyleEl = document.getElementById('hs-cue-size') || document.createElement('style');
      cueStyleEl.id = 'hs-cue-size';
      (document.head || document.documentElement).appendChild(cueStyleEl);
    }
    cueStyleEl.textContent = css;
  }

  function estimateVisualLines(text, maxWidthPx, fontPx) {
    const raw = String(text || '').replace(/\n+$/, '').split('\n');
    if (!maxWidthPx || !fontPx) return raw.length;
    const maxEm = Math.max(8, (maxWidthPx * 0.90) / fontPx);
    let total = 0;
    for (const line of raw) {
      const clean = line.replace(/<[^>]*>/g, '').trim();
      if (!clean) { total += 1; continue; }
      let em = 0;
      for (let i = 0; i < clean.length; i++) {
        const ch = clean.charCodeAt(i);
        em += (ch >= 0x2e80 && ch <= 0x9fff) || (ch >= 0xac00 && ch <= 0xd7af) || (ch >= 0xff00 && ch <= 0xffef) ? 1.02 : 0.56;
      }
      total += Math.max(1, Math.ceil(em / maxEm));
    }
    return total;
  }

  // Size the <video> box to the painted picture inside its container (so subtitles sit inside the image instead of in
  // letterbox/pillarbox bars), while letting native <video> fullscreen expand freely.
  // Returns { cw, ch, bw, bh } so callers (placeCues, overlay anchoring) avoid a redundant forced reflow.
  function fitVideo(video, container) {
    const w = video.videoWidth; const h = video.videoHeight;
    const fs = document.fullscreenElement || document.webkitFullscreenElement;
    if (!w || !h || !container || container.hidden || fs === video) {
      if (video.style.width) video.style.width = '';
      if (video.style.height) video.style.height = '';
      return null;
    }
    const cw = container.clientWidth; const ch = container.clientHeight;
    if (!cw || !ch) return null;
    const s = Math.min(cw / w, ch / h);
    const bw = Math.floor(w * s);
    const bh = Math.floor(h * s);
    const nw = `${bw}px`;
    const nh = `${bh}px`;
    if (video.style.width !== nw) video.style.width = nw;
    if (video.style.height !== nh) video.style.height = nh;
    return { cw, ch, bw, bh };
  }

  // Per-track placement cache & rapid-resize debounce timers so smooth chat slide-out / window drags never walk
  // thousands of VTT cues on every animation frame.
  const trackSig = new WeakMap();
  const fullTimers = new WeakMap();

  function applyCueList(cues, pw, bh, singlePx, dualPx, at, widthPct) {
    for (let i = 0; i < cues.length; i++) {
      const c = cues[i];
      if (c.hsLine === undefined) continue; // cues placed by the file itself stay where they are
      const small = !!c.hsSmall;
      const fontPx = small ? dualPx : singlePx;
      const lh = small ? DUAL_LH : SINGLE_LH;
      try {
        if (c.size !== widthPct) c.size = widthPct;
        // line = the cue's top edge, in % of the <video> box height (Chrome ignores lineAlign);
        // step each visual line by its real fraction of bh, not a fixed % of bh.
        if (at !== null) {
          const lines = estimateVisualLines(c.text, pw, fontPx);
          const lineStepPct = ((fontPx * lh) / bh) * 100;
          const nextLine = Math.max(0, at - lineStepPct * lines);
          if (c.snapToLines) c.snapToLines = false;
          if (c.line !== nextLine) c.line = nextLine;
        } else {
          if (!c.snapToLines) c.snapToLines = true;
          if (c.line !== c.hsLine) c.line = c.hsLine;
        }
      } catch { /* */ }
    }
  }

  // In the browser's own full screen the video box is the whole screen, so below a wide movie the subtitles would sit
  // in the black bar: there they are placed just above the bottom of the picture instead, and put back afterwards.
  // Some files keep a wide film's black bars inside the video itself (X-Men DOFP: 2.39:1 inside 16:9; plan.bars, from
  // tools/crop-detect.js): there the cues always go above the bottom bar, in the film. The iPhone's full-screen player
  // reads the same placement, as a share of the video's height.
  function placeCues(video, bars0, dims, opts) {
    const w = video.videoWidth; const h = video.videoHeight;
    const bw = dims && dims.bw ? dims.bw : video.clientWidth;
    const bh = dims && dims.bh ? dims.bh : video.clientHeight;
    if (!w || !h || !bw || !bh) return;
    const bars = bars0 || { top: 0, bottom: 0 };
    const scale = Math.min(bw / w, bh / h);
    const pw = w * scale; // painted video width on screen
    const fh = h * scale; // painted video frame height on screen
    const ph = fh * Math.max(0.2, 1 - (bars.top || 0) - (bars.bottom || 0)); // actual film height excl. black bars
    const singlePx = Math.max(12, ph * SINGLE_RATIO);
    const dualPx = Math.max(10, ph * DUAL_RATIO);
    applyCueFontSize(singlePx, dualPx);

    const bottom = (((bh - fh) / 2 + fh * (1 - (bars.bottom || 0))) / bh) * 100;
    const at = bottom < 97 ? bottom - (ph / bh) * 100 * 0.05 : null;
    // Keep cue width inside the painted picture when pillarboxed (e.g. 16:9 video in ultrawide fullscreen).
    const widthPct = pw < bw * 0.98 ? Math.max(20, Math.min(96, Math.round((pw / bw) * 92))) : 100;
    const rapid = !!(opts && opts.rapid);
    const baseSig = `${Math.round(pw)}|${Math.round(ph)}|${bh}|${at === null ? '' : at.toFixed(2)}|${widthPct}`;

    let deferred = false;
    for (const t of Array.from(video.textTracks)) {
      if (t.mode === 'disabled') continue;
      const allCues = t.cues;
      if (!allCues || !allCues.length) continue;
      const sig = `${baseSig}|${allCues.length}`;
      if (trackSig.get(t) === sig) continue;
      if (rapid && allCues.length > 60) {
        if (t.activeCues && t.activeCues.length) applyCueList(t.activeCues, pw, bh, singlePx, dualPx, at, widthPct);
        deferred = true;
      } else {
        applyCueList(allCues, pw, bh, singlePx, dualPx, at, widthPct);
        trackSig.set(t, sig);
      }
    }
    if (deferred) {
      clearTimeout(fullTimers.get(video));
      fullTimers.set(video, setTimeout(() => {
        fullTimers.delete(video);
        placeCues(video, bars0, null, { rapid: false });
      }, 150));
    }
  }

  function layoutVideo(video, container, bars0, opts) {
    const dims = fitVideo(video, container);
    placeCues(video, bars0, dims, opts);
    return dims;
  }

  function observeLayout(video, container, getBars, onLayout) {
    let raf = 0;
    let lastAt = 0;
    const schedule = () => {
      if (raf) return;
      raf = requestAnimationFrame(() => {
        raf = 0;
        const now = performance.now();
        const rapid = lastAt > 0 && now - lastAt < 180;
        lastAt = now;
        const dims = layoutVideo(video, container, getBars && getBars(), { rapid });
        if (onLayout) onLayout(dims);
      });
    };
    ['loadedmetadata', 'resize'].forEach((ev) => video.addEventListener(ev, schedule));
    ['fullscreenchange', 'webkitfullscreenchange'].forEach((ev) => document.addEventListener(ev, schedule));
    window.addEventListener('resize', schedule, { passive: true });
    if (typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver(schedule);
      if (container) ro.observe(container);
      ro.observe(video);
    }
    return schedule;
  }

  const SCRIPT_CLASSES = ['subs-zh-hans', 'subs-zh-hant', 'subs-ja', 'subs-ko', 'subs-cjk', 'subs-dual'];
  /** Puts the fonts' class on the video for the track showing (see subs.css): script: its script or null, entry: its page entry. */
  function applySubsScript(video, script, entry) {
    video.classList.remove(...SCRIPT_CLASSES);
    if (script) video.classList.add(`subs-${script.toLowerCase()}`, 'subs-cjk');
    if (entry && entry.dual) video.classList.add('subs-dual');
  }

  // Shared device media capability detection and subtitle choice helpers (used by public/player-core.js).
  const ua = typeof navigator !== 'undefined' ? (navigator.userAgent || '') : '';
  const APPLE_MEDIA = /iPhone|iPad|iPod/.test(ua)
    || (/Macintosh/.test(ua) && ((typeof navigator !== 'undefined' && navigator.maxTouchPoints > 1) || (/Safari\//.test(ua) && !/Chrome\/|Chromium|Edg\/|Firefox\//.test(ua))));
  function detectCaps() {
    const v = document.createElement('video');
    const can = (t) => { try { return v.canPlayType(t) !== ''; } catch { return false; } };
    const nativeHls = can('application/vnd.apple.mpegurl');
    const mse = (t) => !!(window.MediaSource && window.MediaSource.isTypeSupported && window.MediaSource.isTypeSupported(t));
    const ok = (t) => can(t) && (nativeHls || mse(t));
    return {
      nativeHls,
      hevc: ok('video/mp4; codecs="hvc1.2.4.L153.B0"') || ok('video/mp4; codecs="hvc1.1.6.L150.90"'),
      av1: ok('video/mp4; codecs="av01.0.13M.10"') || ok('video/mp4; codecs="av01.0.08M.08"'),
      eac3: ok('audio/mp4; codecs="ec-3"'),
      ac3: ok('audio/mp4; codecs="ac-3"'),
      flac: ok('audio/mp4; codecs="flac"'),
      opus: !APPLE_MEDIA && ok('audio/mp4; codecs="opus"'),
    };
  }
  const capsQuery = (c) => ({ hevc: c.hevc ? 1 : 0, av1: c.av1 ? 1 : 0, eac3: c.eac3 ? 1 : 0, ac3: c.ac3 ? 1 : 0, flac: c.flac ? 1 : 0, ...(c.opus ? { opus: 1 } : {}), ...(c.maxbr ? { maxbr: c.maxbr } : {}) });

  function readChoices(store, storageKey = 'hs.subsChoice') {
    try { return JSON.parse(store.get(storageKey) || '{}') || {}; } catch { return {}; }
  }
  function saveChoice(store, key, pick, storageKey = 'hs.subsChoice') {
    const all = readChoices(store, storageKey);
    if (JSON.stringify((all[key] || {}).pick) === JSON.stringify(pick)) return false;
    const { pick: before, last } = all[key] || {};
    all[key] = { pick, at: Date.now() };
    if (pick === 'off') all[key].last = before === 'off' ? last : before; // what the C key turns back on
    const keys = Object.keys(all);
    if (keys.length > 300) keys.sort((a, b) => all[a].at - all[b].at).slice(0, keys.length - 300).forEach((k) => delete all[k]);
    store.set(storageKey, JSON.stringify(all));
    return true;
  }
  function showTrack(getTracks, track, getGen) {
    const apply = () => {
      for (const t of getTracks()) {
        if (t === track) { if (t.mode !== 'showing') t.mode = 'showing'; } else if (t.mode === 'showing') t.mode = 'disabled';
      }
    };
    apply();
    const gen = getGen(); // and once more in a moment, in case the browser turned on another track meanwhile
    setTimeout(() => { if (getGen() === gen && getTracks().filter((t) => t.mode === 'showing').length > 1) apply(); }, 300);
  }

  /** One press of the up (1) or down (-1) arrow: 5% of volume. Up also turns the sound back on. Returns what to tell the viewer. */
  function stepVolume(video, dir) {
    video.volume = Math.max(0, Math.min(1, Math.round(video.volume * 20 + dir) / 20));
    if (dir > 0) video.muted = false;
    return `Volume ${Math.round(video.volume * 100)}%${video.muted ? ' (muted)' : ''}`;
  }
  /** Where to seek for the picture after (1) or before (-1) the one at `now`: its middle, as its edge could show either
   *  neighbour. Stops before the last picture: Chrome ends the video there, which brings up the next episode. */
  // shortcut: one average rate for the whole file, use requestVideoFrameCallback if variable-rate files step unevenly.
  function frameTime(now, dir, fps, duration) {
    let rate = fps || 24;
    const ntsc = Math.round(rate) / 1.001; // the server rounds 23.976 to 23.98, a whole picture off within a few minutes
    if (Math.abs(rate - ntsc) < 0.006) rate = ntsc;
    const next = Math.floor(now * rate + 1e-3) + dir;
    const last = Math.ceil(duration * rate - 1e-3) - 2; // NaN while the length is unknown: no limit
    if (dir > 0 && next > last) return now;
    return (Math.max(0, next > last ? last : next) + 0.5) / rate;
  }
  /** What "Queue unwatched" sends, in order: queued files, to stay in line, and one file of each other episode. An episode can
   *  have several files (versions): none is added if any of them was watched, is queued or is playing. */
  function episodesToQueue(eps, queued, playing) {
    return eps.filter((e, i) => queued.has(e.id) || !eps.some((x, j) => x.season === e.season && x.episode === e.episode
      && ((x.progress && x.progress.finished) || queued.has(x.id) || x.id === playing || j < i))).map((e) => e.id);
  }
  /** The files of the same episode as this one, itself included; the server's rule (versionsOf in lib/library.js). */
  function versionIds(eps, id) {
    const e = eps.find((x) => x.id === id);
    return eps.filter((x) => x === e || (x.season === e.season && x.episode === e.episode
      && Math.abs(x.duration - e.duration) <= Math.max(x.duration, e.duration) * 0.05)).map((x) => x.id);
  }
  /** The queue entry to play next: the one below what plays, watched or not. With no playing entry (it was removed), the first
   *  unwatched one, so that the list doesn't start over. */
  function queueNext(queue) {
    const at = queue.findIndex((q) => q.playing);
    return (at < 0 ? queue.filter((q) => !q.watched) : queue.slice(at + 1)).find((q) => !q.missing) || null;
  }
  /** The entry "Start Party" opens: where the host stopped (or the next one if that finished or is missing), else the first
   *  unwatched entry. Null when nothing can play or something is already playing. */
  function queueStart(queue, lastId, resume) {
    if (!queue || !queue.length || queue.some((q) => q.playing)) return null;
    const at = lastId ? queue.findIndex((q) => q.id === lastId) : -1;
    if (at >= 0) {
      const cur = queue[at];
      if ((resume || !cur.watched) && !cur.missing) return cur;
      const after = queue.slice(at + 1).find((q) => !q.missing);
      if (after) return after;
    }
    return queueNext(queue);
  }
  window.HSSubs = { episodesToQueue, versionIds, queueNext, queueStart, LANG_BASE, scriptOfLang, scriptOfCues, trackLangOf, langOrder, subLangs, vttCues, mergeVtt, subInfo, pickSubs, subsToRestore, singleOf, dualUrl, liftCues, fitVideo, placeCues, layoutVideo, observeLayout, applySubsScript, SCRIPT_CLASSES, APPLE_MEDIA, detectCaps, capsQuery, readChoices, saveChoice, showTrack, stepVolume, frameTime };
})();
