'use strict';
// The video player: loading and recovering streams, subtitles, audio tracks, the control bar, keys and full screen.
// It knows nothing about the library, watch progress or Watch Parties; the page that creates it supplies those.
//
//   const player = HSPlayer.create({
//     root,                   the empty .player element to build in (it may hold more, e.g. a docked chat)
//     store,                  { get, set } for choices remembered on this device
//     toast(text),
//     defaults(),             { audio, subtitles }: the viewer's preferred languages
//     request(fileId, query), a promise of how to play the file here (server.js playPlan)
//     discard(plan),          a plan that is no longer needed: its stream can stop
//     log(event, details),
//     canControl(),           may this viewer play, pause, seek and change the speed?
//     control,                { play(), pause(), seek(seconds) }: what those do. Every button, key and click ends up here,
//                             so a page can act on the video itself or ask someone else to.
//     speedLocked(),          true: the speed stays at 1x
//     syncsSpeed,             optional: the page itself changes the speed a little to keep up with someone else's player
//     settings(),             the page's own on/off entries in the settings menu: [{ label, on, toggle() }]
//     back(), skip(),         the back button, and the S key
//     pickerOpen(), closePicker(), closeSide(), closed(event)   see the key handler
//     needsTap(),             optional: the browser only starts the video in a tap, and the play button is not this viewer's
//     hlsUrl, jassubUrl       optional: where hls.js and the styled subtitle renderer are, for pages that can't load /vendor
//   });
window.HSPlayer = { create(page) {
  const { root, store, toast } = page;
  const $ = (s, el = root) => el.querySelector(s);
  const $$ = (s, el = root) => [...el.querySelectorAll(s)];
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const { APPLE_MEDIA, capsQuery, scriptOfLang, scriptOfCues, langOrder, subLangs } = window.HSSubs;
  const CAPS = HSSubs.detectCaps();
  // Android showed the styled-subtitle layer as a black sheet over the picture (see updateAss for what changed).
  // Android tablets often say "Linux" like a desktop, so a touch screen on Linux counts too.
  const ANDROID = /Android/i.test(navigator.userAgent)
    || (navigator.userAgentData && /android/i.test(navigator.userAgentData.platform || ''))
    || (/Linux/i.test(navigator.userAgent) && !/CrOS/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);
  // What a TV receiving AirPlay can decode (Samsung 2018 QLED: HEVC/HDR10 yes, AV1 no, ~80 Mbps max).
  const AIRPLAY_CAPS = { hevc: true, av1: false, eac3: true, ac3: true, flac: false, maxbr: 70e6 };

  const svg = (body) => `<svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true">${body}</svg>`;
  const line = (d) => `<path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" d="${d}"/>`;
  const SPEAKER = '<path fill="currentColor" d="M3 9.5v5h3.6l4.4 4.1V5.4L6.6 9.5z"/>';
  const ICON = {
    back: svg(line('M19 12H5M11 6l-6 6 6 6')),
    play: svg('<path fill="currentColor" d="M7 4.5v15a1 1 0 0 0 1.5.86l12.5-7.5a1 1 0 0 0 0-1.72L8.5 3.64A1 1 0 0 0 7 4.5z"/>'),
    pause: svg('<path fill="currentColor" d="M6.5 4.5h3.6v15H6.5zM13.9 4.5h3.6v15h-3.6z"/>'),
    loud: svg(SPEAKER + line('M14.5 9a4.2 4.2 0 0 1 0 6M17.2 6.4a8 8 0 0 1 0 11.2')),
    quiet: svg(SPEAKER + line('M14.5 9a4.2 4.2 0 0 1 0 6')),
    muted: svg(SPEAKER + line('M15 9.5l5 5M20 9.5l-5 5')),
    subs: svg(`<rect x="3" y="5" width="18" height="14" rx="2.5" fill="none" stroke="currentColor" stroke-width="2"/>${line('M7 13h4M13 13h4M7 16h7')}`),
    audio: svg(`${line('M4 14v-2a8 8 0 0 1 16 0v2')}<rect x="3" y="13" width="4" height="7" rx="1.5" fill="none" stroke="currentColor" stroke-width="2"/><rect x="17" y="13" width="4" height="7" rx="1.5" fill="none" stroke="currentColor" stroke-width="2"/>`),
    settings: svg('<path fill="currentColor" d="M19.14 12.94c.04-.3.06-.61.06-.94 0-.32-.02-.64-.07-.94l2.03-1.58c.18-.14.23-.41.12-.61l-1.92-3.32c-.12-.22-.37-.29-.59-.22l-2.39.96c-.5-.38-1.03-.7-1.62-.94l-.36-2.54c-.04-.24-.24-.41-.48-.41h-3.84c-.24 0-.43.17-.47.41l-.36 2.54c-.59.24-1.13.57-1.62.94l-2.39-.96c-.22-.08-.47 0-.59.22L2.74 8.87c-.12.21-.08.47.12.61l2.03 1.58c-.05.3-.09.63-.09.94s.02.64.07.94l-2.03 1.58c-.18.14-.23.41-.12.61l1.92 3.32c.12.22.37.29.59.22l2.39-.96c.5.38 1.03.7 1.62.94l.36 2.54c.05.24.24.41.48.41h3.84c.24 0 .44-.17.47-.41l.36-2.54c.59-.24 1.13-.56 1.62-.94l2.39.96c.22.08.47 0 .59-.22l1.92-3.32c.12-.22.07-.47-.12-.61l-2.01-1.58zM12 15.6A3.6 3.6 0 1 1 12 8.4a3.6 3.6 0 0 1 0 7.2z"/>'),
    full: svg(line('M4 9V5h4M20 9V5h-4M4 15v4h4M20 15v4h-4')),
    unfull: svg(line('M8 4v4H4M16 4v4h4M8 20v-4H4M16 20v-4h4')),
  };

  root.insertAdjacentHTML('afterbegin', `<div class="player-stage" id="player-stage">
    <video id="video" playsinline disablepictureinpicture x-webkit-airplay="allow" preload="auto"></video>
    <div class="player-top">
      <button type="button" class="icon-btn" id="player-close" aria-label="Back">${ICON.back}</button>
      <div class="player-title"><strong id="player-title"></strong><span id="player-sub"></span></div>
      <button type="button" class="audio-btn subs-btn" id="player-subs" aria-haspopup="menu" hidden>${ICON.subs}<span></span></button>
      <button type="button" class="audio-btn" id="player-audio" aria-haspopup="menu" hidden>${ICON.audio}<span></span></button>
    </div>
    <div class="audio-menu" id="audio-menu" role="menu" aria-label="Audio" hidden></div>
    <div class="audio-menu subs-menu" id="subs-menu" role="menu" aria-label="Subtitles" hidden></div>
    <div class="player-msg" id="player-msg" hidden></div>
    <div class="player-flash" id="player-flash" aria-hidden="true"></div>
    <div class="player-who" id="player-who" aria-hidden="true"></div>
    <span class="player-said" id="player-said" role="status"></span>
    <button type="button" class="subs-chip" id="subs-chip" hidden>Black screen? Tap for plain subtitles</button>
    <div class="react-layer" id="react-layer" aria-hidden="true"></div>
    <div class="player-bar" id="player-bar">
      <div class="seek" id="seek" hidden>
        <i class="seek-ahead"></i><i class="seek-done"></i><i class="seek-knob"></i>
        <input type="range" min="0" step="1" value="0" aria-label="Seek">
        <div id="scrub-tip" hidden><img alt="" hidden><output></output></div>
      </div>
      <div class="bar-row">
        <span class="pill"><button type="button" id="bar-play"></button></span>
        <span class="pill bar-volume"><button type="button" id="bar-mute"></button><span class="volume-slide"><input type="range" min="0" max="100" step="5" aria-label="Volume"></span></span>
        <span class="pill bar-time" id="bar-time"></span>
        <span class="bar-gap"></span>
        <span class="pill"><button type="button" id="bar-settings" aria-label="Settings" title="Settings" aria-haspopup="menu" aria-expanded="false">${ICON.settings}</button><button type="button" id="bar-full"></button></span>
      </div>
    </div>
    <div class="audio-menu settings-menu" id="settings-menu" role="menu" aria-label="Settings" hidden></div>
  </div>`);
  const video = $('#video'), stage = $('#player-stage'), bar = $('#player-bar');
  // key: what choices are remembered by (the show or movie); sub: the line under the title; fps: for single-picture steps
  const P = { fileId: null, planFile: null, key: '', sub: '', fps: 0, plan: null, planGen: 0, offset: 0, hls: null, airplay: false, retried: false, audio: undefined, noDirect: new Set(), noHlsJs: new Set(), noWhole: new Set(), gotMeta: false, start: 0 };

  function currentPosition() { return (P.offset || 0) + (video.currentTime || 0); }
  function clog(event, extra = {}) {
    page.log(event, { file: P.fileId, mode: P.plan && P.plan.mode, t: P.t0 ? Date.now() - P.t0 : null, pos: Math.round(video.currentTime || 0), rs: video.readyState, ns: video.networkState, ...extra });
  }
  /** Runs one of the page's play, pause and seek actions, if this viewer may. False: they may not. */
  function command(name, value) {
    if (!page.canControl()) return false;
    page.control[name](value);
    return true;
  }
  function togglePlay() { return command(video.paused ? 'play' : 'pause'); }

  function showMsg(html, spin) {
    const m = $('#player-msg');
    if (!html && !spin) { m.hidden = true; return; }
    m.classList.toggle('busy', !!spin);
    m.innerHTML = `${spin ? '<svg class="spinner" viewBox="0 0 64 64" aria-hidden="true"><circle cx="32" cy="32" r="28" pathLength="100"/></svg>' : ''}${html || ''}`;
    m.hidden = false;
  }

  // iOS only lets a video start with sound if play() was first called during a tap.
  // Call this synchronously from tap handlers, before any await.
  function primeVideo() {
    if (P.primed) return;
    P.primed = true;
    try { video.load(); const p = video.play(); if (p) p.catch(() => {}); } catch { /* */ }
  }

  /** Plays a file. audio: a track to use, else the one picked before (found in tracks), else the server's pick. */
  async function open(fileId, { start = 0, audio, tracks, key, title, sub, fps } = {}) {
    primeVideo();
    P.fileId = fileId; P.key = key || ''; P.sub = sub || ''; P.fps = fps || 0; P.retried = false;
    P.audio = audio !== undefined ? audio : savedAudio(tracks);
    $('#player-title').textContent = title || '';
    $('#player-sub').textContent = P.sub;
    wake();
    showMsg('Starting…', true);
    await loadPlan(start);
  }

  /** Stops playing and forgets the file. stayFull: full screen is kept, something else will play here. */
  function stop({ stayFull } = {}) {
    P.planGen++;
    if (P.plan) page.discard(P.plan);
    stopAss();
    if (P.planCtl) { P.planCtl.abort(); P.planCtl = null; }
    clearTimeout(P.watchdog);
    clearInterval(PIC.timer); hidePicChip();
    clearTimeout(idleTimer); clearTimeout(clickTimer); root.classList.remove('idle');
    // Remove tracks before resetting the video, or Chrome can leave the current subtitle line stuck on screen.
    $$('track', video).forEach((t) => t.remove());
    if (P.hls) { P.hls.destroy(); P.hls = null; }
    setSpeed(1);
    video.pause(); video.removeAttribute('src'); video.load();
    (P.dualUrls || []).forEach((u) => URL.revokeObjectURL(u));
    P.dualUrls = []; P.subTexts = null;
    if (!stayFull && fullscreenEl()) toggleFullscreen();
    hideMenus(); showMsg('');
    hidePreview(); seek.hidden = true;
    P.fileId = null; P.plan = null; P.planFile = null;
    renderBar();
  }

  async function loadPlan(start) {
    const gen = ++P.planGen;
    const caps = P.airplay ? AIRPLAY_CAPS : CAPS;
    const qs = new URLSearchParams({ ...capsQuery(caps), start: Math.floor(start || 0) });
    if (P.audio !== undefined) qs.set('audio', P.audio);
    if (CAN_PICK_AUDIO && !P.airplay && !AUD.noPick.has(P.fileId)) qs.set('pick', '1');
    if (P.noDirect.has(P.fileId)) qs.set('nodirect', '1');
    if (P.noWhole.has(P.fileId)) qs.set('grow', '1');
    // Sizes of HEVC/AV1 this device was found unable to show (see the picture check): the PC converts those for it.
    if (!P.airplay) {
      const lim = videoLimits();
      for (const k of ['hevc', 'av1']) if (lim[k] !== undefined) { qs.set(`${k}max`, lim[k]); qs.set('maxh', '1080'); }
    }
    P.start = start || 0;
    let plan;
    try { plan = await page.request(P.fileId, qs); } catch (e) {
      if (P.planGen !== gen || root.hidden) return;
      showMsg(`Couldn’t play this file.<br><small>${esc(e.message)}</small>`); return;
    }
    if (P.planGen !== gen || root.hidden) {
      page.discard(plan);
      return;
    }
    if (P.plan) page.discard(P.plan);
    P.plan = plan; P.planFile = P.fileId; // until these match, the plan and position are still the previous video's
    seek.hidden = !(plan.duration > 1);
    slider.max = Math.max(1, Math.ceil(plan.duration || 0) - 1);
    slider.value = Math.max(0, Math.min(+slider.max, Math.round(start || 0)));
    hidePreview();
    P.offset = plan.offset || 0;
    P.t0 = Date.now();
    clog('plan', { kind: plan.kind, caps: P.airplay ? 'airplay' : CAPS, ua: navigator.userAgent.slice(0, 120) });
    renderBar();
    attach(plan, plan.kind === 'file' ? start : (plan.seekTo || 0));
  }

  const MODE_TEXT = {
    direct: 'Direct play · original quality',
    remux: 'Original quality (re-wrapped to play here)',
    audio: 'Original video · sound converted to play here',
    video: 'Converted video',
  };
  function modeText(plan) {
    const [mode] = plan.mode.split('-');
    let t = MODE_TEXT[mode] || mode;
    if (P.airplay) t += ' · AirPlay';
    return t;
  }

  // Plain subtitles (raised one line, sized & placed proportionally inside the painted film): public/subs-core.js, shared with Watch Party.
  function liftCues(track) {
    if (!track || !track.cues) return;
    HSSubs.liftCues(track, !!(P.tracks && (P.tracks.get(track) || {}).dual), P.plan && P.plan.bars);
    placeCues();
  }
  function placeCues() { HSSubs.placeCues(video, P.plan && P.plan.bars); }

  // Chinese, Japanese and Korean subtitles need fonts made for their script (scriptOfLang, scriptOfCues: subs-core.js).
  function applySubsScript() {
    const showing = Array.from(video.textTracks).find((t) => t.mode === 'showing');
    HSSubs.applySubsScript(video, showing && P.scripts && P.scripts.get(showing), showing && P.tracks && P.tracks.get(showing));
  }

  // Languages, merging two tracks (HSSubs.mergeVtt, subLangs, langOrder ...): public/subs-core.js, shared with the Watch Party room.
  // Kong (Dec 14 2026): "select up to two subtitles to display at once ... English + Chinese or English + Korean
  // (English on top)", and with two other languages the one first in the alphabet on top (Chinese above Korean). Then
  // (same day): tick boxes instead of a list of every pair, "for future scalability". The Subtitles button's menu ticks
  // up to two languages; two make one track from both tracks' text (ensureDual), the only pair that exists, so the
  // iPhone's own full-screen menu lists it beside the single languages. Its lines are smaller and closer together
  // (style.css, video.subs-dual) so four lines don't cover the picture.
  /** A track's text, fetched once per video. */
  function subText(src) {
    if (!P.subTexts) P.subTexts = new Map();
    if (!P.subTexts.has(src)) P.subTexts.set(src, fetch(src, { credentials: 'same-origin' }).then((r) => (r.ok ? r.text() : '')).catch(() => ''));
    return P.subTexts.get(src);
  }
  const dualTrack = (key) => subTracks().find((t) => { const s = P.tracks && P.tracks.get(t); return !!(s && s.dual && s.dual.join('+') === key); });
  /** The track showing languages x and y together (made once both texts are in and the file has loaded: see attach,
   *  the iPhone refuses a file that has tracks before it loads). A pair made before is removed first. */
  async function ensureDual(plan, x, y) {
    const [a, b] = [x, y].sort(langOrder);
    const key = `${a.base}+${b.base}`;
    if (dualTrack(key)) return dualTrack(key);
    const [ta, tb] = await Promise.all([subText(a.s.src), subText(b.s.src)]);
    if (P.plan !== plan || !ta || !tb) return null;
    if (video.readyState < 1) await new Promise((ok) => video.addEventListener('loadedmetadata', ok, { once: true }));
    if (P.plan !== plan) return null;
    if (dualTrack(key)) return dualTrack(key);
    $$('track', video).forEach((el) => {
      const s = P.tracks.get(el.track);
      if (s && s.dual) {
        const oldSrc = el.getAttribute('src');
        el.track.mode = 'disabled';
        el.remove();
        if (oldSrc && oldSrc.startsWith('blob:')) {
          URL.revokeObjectURL(oldSrc);
          P.dualUrls = (P.dualUrls || []).filter((u) => u !== oldSrc);
        }
      }
    });
    const url = HSSubs.dualUrl(a, b, ta, tb);
    P.dualUrls.push(url);
    P.addTrack({ src: url, lang: a.base, label: `${a.name} + ${b.name}`, dual: [a.base, b.base] });
    clog('subtitles-dual', { label: `${a.name} + ${b.name}` });
    // Chrome runs its own pick of a track just after one is added; showing ours before that made it also show another
    // language (Korean beside "English + Chinese"). So it's shown after that.
    await new Promise((ok) => setTimeout(ok, 80));
    return dualTrack(key) || null;
  }
  /** Two languages picked for this show before: made again for this video (the single-language default shows until then). */
  async function restoreDual(plan) {
    const saved = (subsChoices()[subsKey()] || {}).pick;
    if (!saved || !saved.base || !saved.base.includes('+')) return;
    const langs = subLangs((plan.subtitles || []).filter((s) => s.src));
    const [x, y] = saved.base.split('+').map((b) => langs.find((l) => l.base === b));
    if (!x || !y) return;
    const gen = SUBS.gen;
    const t = await ensureDual(plan, x, y);
    if (!t || P.plan !== plan || SUBS.gen !== gen) return; // the viewer picked something else meanwhile
    showSubTrack(t);
    renderSubsButton();
  }

  async function attach(plan, startAt) {
    if (P.planCtl) { P.planCtl.abort(); P.planCtl = null; }
    const ctl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    P.planCtl = ctl;
    const oncePlan = ctl ? { once: true, signal: ctl.signal } : { once: true };
    stopAss();
    // Remove tracks before resetting the video, or Chrome can leave the current subtitle line stuck on screen.
    $$('track', video).forEach((t) => t.remove());
    if (P.hls) { P.hls.destroy(); P.hls = null; }
    P.gotMeta = false;
    (P.dualUrls || []).forEach((u) => URL.revokeObjectURL(u));
    P.dualUrls = [];
    video.removeAttribute('src');
    if (audioPlanLoaded(plan, oncePlan)) return;
    SUBS.settleUntil = Date.now() + 60e3; // until the tracks are in (see applyDefaultSubs)
    P.tracks = new Map(); // TextTrack -> subtitle entry (for styled tracks: their original script and fonts)
    P.scripts = new Map(); // TextTrack -> 'zh-Hans' | 'zh-Hant' | 'ja' | 'ko' for Chinese, Japanese and Korean subtitles
    const addTrack = (s) => {
      const t = document.createElement('track');
      const declared = s.dual ? null : scriptOfLang(s.lang, s.label);
      t.kind = 'subtitles'; t.src = s.src; t.label = s.label; t.srclang = declared || (s.lang || 'und').slice(0, 3);
      t.addEventListener('load', () => {
        liftCues(t.track);
        if (s.dual) return;
        const seen = scriptOfCues(t.track);
        if (seen) P.scripts.set(t.track, seen);
        else if (P.scripts.get(t.track) && !/[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/.test(Array.from(t.track.cues || []).slice(0, 50).map((c) => c.text).join(''))) P.scripts.delete(t.track);
        if (P.tracks.has(t.track)) updateAss();
      });
      video.appendChild(t);
      P.tracks.set(t.track, s);
      if (declared) P.scripts.set(t.track, declared);
    };
    // Subtitles inside an MP4 that plays directly: Safari lists those itself, other browsers don't.
    // Add our copies only when the browser didn't, so each track shows up exactly once.
    const embedded = (plan.subtitles || []).filter((s) => s.embedded);
    // Apple's player hands <track> elements that exist when a file starts loading to the file itself, and the
    // iPhone then refused every converted MP4 (code 4), while the same files played on a page without them.
    // So there, files played directly get their subtitle tracks once the file has loaded.
    const sidecar = (plan.subtitles || []).filter((s) => !s.embedded);
    if (plan.kind === 'file' && APPLE_MEDIA && sidecar.length) {
      video.addEventListener('loadedmetadata', () => { if (P.plan === plan) sidecar.forEach(addTrack); }, oncePlan);
    } else { sidecar.forEach(addTrack); if (!APPLE_MEDIA) applyDefaultSubs(); } // Apple: picked once the file has loaded
    P.addTrack = addTrack; P.subTexts = new Map();
    renderSubsButton();
    restoreDual(plan).catch((e) => clog('subtitles-dual-failed', { err: String((e && e.message) || e).slice(0, 160) }));
    if (embedded.length) {
      video.addEventListener('loadedmetadata', () => setTimeout(() => {
        if (P.plan !== plan) return;
        const ours = new Set(Array.from(video.querySelectorAll('track')).map((t) => t.track));
        const inband = Array.from(video.textTracks).filter((t) => !ours.has(t) && (t.kind === 'subtitles' || t.kind === 'captions')).length;
        clog('subtitles', { embedded: embedded.length, shownByBrowser: inband });
        if (inband < embedded.length) embedded.forEach(addTrack);
      }, 500), oncePlan);
    }
    $('#player-sub').textContent = [P.sub, modeText(plan)].filter(Boolean).join(' · ');
    video.addEventListener('loadedmetadata', () => {
      if (P.plan !== plan) return;
      if (startAt > 1) { try { video.currentTime = startAt; } catch { /* */ } }
      // Tracks the browser adds itself and our copies of them come within the next half second.
      SUBS.settleUntil = Date.now() + 1500; applyDefaultSubs();
      setTimeout(() => { if (P.plan === plan) applyDefaultSubs(); }, 700);
    }, oncePlan);
    if (plan.kind === 'hls' && (!CAPS.nativeHls || useHlsJs(plan))) {
      try { await loadHlsJs(); } catch { showMsg('This browser needs hls.js, which failed to load.'); return; }
      if (P.plan !== plan) return;
      P.hls = new window.Hls({ maxBufferLength: 60, startPosition: startAt > 1 ? startAt : -1 });
      P.hls.loadSource(plan.url);
      P.hls.attachMedia(video);
      P.hls.on(window.Hls.Events.ERROR, (_e, d) => {
        if (!d.fatal || P.plan !== plan) return;
        // hls.js couldn't play it here, but the browser's own player can (without a seek bar): use that for this file
        if (CAPS.nativeHls && !P.noHlsJs.has(P.fileId)) {
          P.noHlsJs.add(P.fileId);
          clog('hlsjs-failed', { type: d.type, details: d.details });
          loadPlan(currentPosition());
          return;
        }
        onVideoError();
      });
    } else {
      video.src = plan.url;
      video.load();
    }
    // Ask to play right away: iPhones don't start loading a video until play is requested.
    P.starting = true;
    const started = video.play();
    if (started) started.then(() => showMsg(null)).catch((e) => { clog('play-rejected', { name: e && e.name }); if (!e || e.name !== 'NotAllowedError') return; if (page.needsTap) page.needsTap(); else showMsg('Tap ▶ to start'); });
    clearTimeout(P.watchdog);
    P.watchdog = setTimeout(() => {
      if (P.plan === plan && video.readyState < 3 && !video.error) {
        clog('slow-start');
        showMsg('Still loading. New downloads take a moment the first time.' + (page.canControl() ? '<br><small>Tap ▶ if it doesn’t start.</small>' : ''), true);
      }
    }, 15000);
    startPicCheck(plan);
  }

  // A stream that is still being made (a new download re-wrapped as it plays, or a copy still being prepared) has no
  // end yet, and Chrome's own HLS player shows it as live, with no seek bar. hls.js shows one that grows as the stream
  // is made (a re-wrap runs many times faster than real time, so it soon covers the whole episode). Apple's player
  // keeps its own (AirPlay and the iPhone's full-screen player need it), and so does a stream hls.js can't decode here.
  const MSE_VIDEO = { h264: ['avc1.640028'], hevc: ['hvc1.2.4.L153.B0', 'hvc1.1.6.L150.90'], av1: ['av01.0.08M.10', 'av01.0.08M.08'] };
  const MSE_AUDIO = { aac: 'mp4a.40.2', eac3: 'ec-3', ac3: 'ac-3', flac: 'flac', opus: 'opus', mp3: 'mp4a.40.34' };
  function useHlsJs(plan) {
    if (APPLE_MEDIA || !/-live$/.test(plan.mode) || P.noHlsJs.has(P.fileId)) return false;
    const sent = plan.sent || {};
    const a = sent.audio ? MSE_AUDIO[sent.audio] : '';
    if (!window.MediaSource || !MediaSource.isTypeSupported || !MSE_VIDEO[sent.video] || a === undefined) return false;
    return MSE_VIDEO[sent.video].some((v) => MediaSource.isTypeSupported(`video/mp4; codecs="${v}${a ? `,${a}` : ''}"`));
  }

  function loadHlsJs() {
    if (window.Hls) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = (page.hlsUrl || '/vendor/hls.min.js') + (window.__hlsV ? `?v=${window.__hlsV}` : '');
      s.onload = resolve;
      s.onerror = () => { s.remove(); reject(new Error('hls.js did not load')); };
      document.head.appendChild(s);
    });
  }

  async function onVideoError() {
    if (!P.fileId) return;
    if (P.plan && P.plan.directOnly) {
      const err = video.error;
      showMsg(`This device can’t play this file directly${err ? ` (code ${err.code})` : ''}.<br><small>Direct-only mode is enabled on the server (no live conversion).</small>`);
      return;
    }
    // The device refused the file itself (e.g. an iPhone turning down a converted MP4): play it as a stream instead.
    if (P.plan && P.plan.kind === 'file' && !P.gotMeta && !P.noDirect.has(P.fileId)) {
      P.noDirect.add(P.fileId);
      clog('direct-refused', { code: video.error && video.error.code });
      showMsg('Starting…', true);
      await loadPlan(P.start);
      return;
    }
    // A whole-title re-wrap (Dec 14 2026) that this device won't play: ask for the kind that grows as it is made.
    if (P.plan && P.plan.whole && !P.noWhole.has(P.fileId)) {
      P.noWhole.add(P.fileId);
      clog('whole-refused', { code: video.error && video.error.code });
      showMsg('Starting…', true);
      await loadPlan(currentPosition());
      return;
    }
    if (!P.retried) { // e.g. a temporary stream expired while paused: pick up where we were
      P.retried = true;
      showMsg('Reconnecting…', true);
      await loadPlan(currentPosition());
      return;
    }
    const err = video.error;
    showMsg(`Playback failed${err ? ` (code ${err.code})` : ''}.${page.canControl() ? ' Try again, or pick another version.' : ''}`);
  }

  video.addEventListener('error', () => {
    if (!video.getAttribute('src')) return;
    clog('error', { code: video.error && video.error.code, msg: video.error && video.error.message });
    onVideoError();
  });
  video.addEventListener('waiting', () => { if (!video.paused) showMsg('', true); if (P.plan) clog('waiting'); });
  // Paused while it loaded: 'playing' never comes, so the spinner goes once the picture is ready. Messages without one stay.
  video.addEventListener('canplay', () => { if ($('#player-msg .spinner')) showMsg(null); });
  video.addEventListener('stalled', () => { if (P.plan) clog('stalled'); });
  video.addEventListener('loadedmetadata', () => { P.gotMeta = true; if (P.plan) clog('loadedmetadata', { dur: Math.round(video.duration || 0) }); });

  // Size the <video> box to the picture itself and keep subtitles proportional to the painted film height across
  // windowed playback, full screen, docked Watch Party chat, and letterboxed movies (shared helper in subs-core.js).
  async function resizeAss() { try { if (ASS.inst) await ASS.inst.resize(); } catch { /* still starting: it takes the size itself */ } }
  let picture = '';
  const scheduleVideoLayout = HSSubs.observeLayout(video, stage, () => P.plan && P.plan.bars, (d) => {
    const now = d ? [d.cw, d.ch, d.bw, d.bh].join() : '';
    if (now === picture) return;
    picture = now;
    // How far the control bar reaches into the picture: plain subtitles move up by that much while it shows (player.css).
    if (d) video.style.setProperty('--lift', `${-Math.round(Math.max(0, 78 - (d.ch - d.bh) / 2))}px`);
    resizeAss();
  });

  // Styled anime subtitles (ASS), drawn by libass (JASSUB) from the release's own script and fonts, so signs,
  // fonts, colours and placement look exactly as released. The track is still picked in the player's own
  // subtitle menu: its plain copy stays selected but hidden while the styled one is drawn, and shows instead
  // where drawing isn't possible (the iPhone's own fullscreen player, AirPlay) or if the renderer can't start.
  //
  // Android: the renderer used to draw on a low-latency canvas, which Android put on screen as a black sheet with
  // only the text visible. It now draws on a normal canvas (patched in vendor/jassub) and skips reading a video
  // frame there. In case a device still blacks out, Android shows a short-lived "Black screen?" button for the first
  // few times: a tap switches that device to the plain subtitles for good (?styled=1 in the address undoes it).
  const ASS = { inst: null, url: null, offset: 0, gen: 0, broken: false, bad: new Set(), chipTimer: null };

  if (/[?&]styled=1(&|$)/.test(location.search)) { store.set('hs.plainSubs', null); store.set('hs.subsChip', null); }
  const plainOnly = () => ANDROID && store.get('hs.plainSubs') === '1';
  function hideSubsChip() { clearTimeout(ASS.chipTimer); $('#subs-chip').hidden = true; }
  function offerPlainSubs() {
    const shown = Number(store.get('hs.subsChip') || 0);
    if (shown >= 5) return; // five times without a tap: the styled layer works on this device
    store.set('hs.subsChip', String(shown + 1));
    $('#subs-chip').hidden = false;
    clearTimeout(ASS.chipTimer);
    ASS.chipTimer = setTimeout(hideSubsChip, 15000);
  }
  $('#subs-chip').addEventListener('click', () => {
    store.set('hs.plainSubs', '1');
    clog('styled-subs-declined');
    stopAss();
    toast('Plain subtitles on this device from now on');
  });
  // ------------------------------------------------------------ picture check (Android)
  // Kong's Android tablet (Dec 2026) played X-Men DOFP (4K HEVC 10-bit) with sound over a black picture and no error:
  // its Chrome says yes to HEVC, but the tablet doesn't show that file. So on Android, a file whose video is HEVC or AV1
  // is checked once it plays: are pictures coming out (the browser's count of frames shown, and a tiny copy of the
  // picture that isn't all black)? If not, the device is remembered as unable to show that codec at that size
  // (localStorage hs.vmax, sent with every play as hevcmax/av1max) and the title restarts where it was as an H.264
  // stream made on the PC's graphics card, 1080p at most. A "Black screen?" button covers the cases the check can't
  // see (the first 5 HEVC/AV1 plays). ?pictest=1 in the address forgets what was learnt.
  const PIC = { timer: null, chip: null, chipTimer: null, fellBack: new Set() };
  if (/[?&]pictest=1(&|$)/.test(location.search)) { store.set('hs.vmax', null); store.set('hs.picChip', null); }
  function videoLimits() { try { return JSON.parse(store.get('hs.vmax') || '{}') || {}; } catch { return {}; } }
  function hidePicChip() { clearTimeout(PIC.chipTimer); if (PIC.chip) PIC.chip.hidden = true; }
  function offerPicChip(plan) {
    const shown = Number(store.get('hs.picChip') || 0);
    if (shown >= 5) return; // five plays without a tap: this device shows these files
    store.set('hs.picChip', String(shown + 1));
    if (!PIC.chip) {
      PIC.chip = document.createElement('button');
      PIC.chip.className = 'subs-chip';
      PIC.chip.style.top = 'calc(var(--safe-top) + 124px)'; // below the subtitles one, if both show
      PIC.chip.textContent = 'Black screen? Tap to fix';
      PIC.chip.addEventListener('click', () => picFallback('tapped'));
      stage.appendChild(PIC.chip);
    }
    PIC.chip.hidden = false;
    clearTimeout(PIC.chipTimer);
    PIC.chipTimer = setTimeout(hidePicChip, 20000);
  }
  function picFallback(why, info = {}) {
    const plan = P.plan;
    hidePicChip(); clearInterval(PIC.timer);
    if (!plan || !P.fileId) return;
    const codec = (plan.sent && plan.sent.video) || '';
    if (!['hevc', 'av1'].includes(codec)) return;
    const h = video.videoHeight || 2160;
    const lim = videoLimits();
    lim[codec] = [1440, 1080, 720, 480].find((x) => x < h) || 0; // the next size down still gets tried as is
    store.set('hs.vmax', JSON.stringify(lim));
    clog('picture-fallback', { why, codec, height: h, limit: lim[codec], ...info });
    if (PIC.fellBack.has(P.fileId)) { showMsg('This device can’t show this video. Try it on another device.'); return; }
    PIC.fellBack.add(P.fileId);
    showMsg('Converting this video so this device can show it…', true);
    loadPlan(currentPosition());
  }
  function startPicCheck(plan) {
    clearInterval(PIC.timer); hidePicChip();
    const codec = plan.sent && plan.sent.video;
    if (!ANDROID || P.airplay || plan.directOnly || !['hevc', 'av1'].includes(codec)) return;
    const cv = document.createElement('canvas'); cv.width = 32; cv.height = 18;
    let cx = null; try { cx = cv.getContext('2d', { willReadFrequently: true }); } catch { /* */ }
    let base = null; const lum = []; let seen = false;
    const finish = (bad, why, extra) => {
      clearInterval(PIC.timer);
      clog('picture-check', { codec, w: video.videoWidth, h: video.videoHeight, lum: lum.slice(-8), ...extra, result: bad ? why : 'ok' });
      if (bad) picFallback(why, extra);
    };
    PIC.timer = setInterval(() => {
      if (P.plan !== plan) { clearInterval(PIC.timer); return; }
      if (video.paused || video.seeking || video.readyState < 3) return;
      const q = video.getVideoPlaybackQuality ? video.getVideoPlaybackQuality() : null;
      const now = { t: video.currentTime, shown: q ? q.totalVideoFrames - q.droppedVideoFrames : null, dropped: q ? q.droppedVideoFrames : null };
      if (!base || now.t < base.t) { if (!base) offerPicChip(plan); base = now; return; }
      if (cx && video.videoWidth) {
        try {
          cx.drawImage(video, 0, 0, 32, 18);
          const d = cx.getImageData(0, 0, 32, 18).data;
          let max = 0;
          for (let i = 0; i < d.length; i += 4) max = Math.max(max, 0.2126 * d[i] + 0.7152 * d[i + 1] + 0.0722 * d[i + 2]);
          lum.push(Math.round(max)); if (max > 40) seen = true;
        } catch { /* the picture can't be read here */ }
      }
      const played = now.t - base.t;
      if (played < 5) return;
      const fps = now.shown === null ? null : (now.shown - base.shown) / played;
      const extra = { played: Math.round(played), fps: fps === null ? null : Math.round(fps * 10) / 10, dropped: now.dropped === null ? null : now.dropped - base.dropped };
      if (!video.videoWidth) return finish(true, 'no-size', extra);
      if (fps !== null && fps < 3 && !seen) return finish(true, 'no-frames', extra);
      if (seen) return finish(false, '', extra);
      // A picture that stays black: only judged after 20 s, away from the very start and end of the title.
      const pos = currentPosition(); const dur = (P.plan && P.plan.duration) || video.duration || 0;
      if (played >= 20 && lum.length >= 15 && pos > 60 && (!dur || pos < dur - 300)) return finish(true, 'black', extra);
      if (played >= 40) return finish(false, '', { ...extra, dark: true });
    }, 1000);
  }
  function stopAss() {
    ASS.gen += 1;
    hideSubsChip();
    video.classList.remove('ass-on');
    if (ASS.inst) { const inst = ASS.inst; ASS.inst = null; ASS.url = null; ASS.offset = 0; inst.destroy().catch(() => {}); }
  }
  async function updateAss() {
    applySubsScript();
    const showing = Array.from(video.textTracks).find((t) => t.mode === 'showing');
    const s = showing && P.tracks && P.tracks.get(showing);
    // Styled subtitles that bring no fonts are shown plain: the renderer drew nothing for them (SpongeBob's English is
    // plain captions stored as ASS: Kong, Dec 8 2026, "it appears for a splitsecond and just disappears"), and without
    // fonts there is no styling to keep anyway. Chinese, Japanese or Korean ones also get the device's own fonts that way.
    const noFonts = s && s.fontList && !s.fontList.length;
    const drawable = s && s.ass && !plainOnly() && !ASS.broken && !ASS.bad.has(s.ass) && !P.nativeFs && !P.airplay && !noFonts;
    if (!drawable) { stopAss(); return; }
    const off = P.offset || 0;
    if (ASS.inst && ASS.url === s.ass && ASS.offset === off) { video.classList.add('ass-on'); return; }
    stopAss();
    const gen = ASS.gen;
    let JASSUB;
    try { ({ default: JASSUB } = await import(page.jassubUrl || '/vendor/jassub/jassub.js')); } catch (e) {
      ASS.broken = true; clog('styled-subs-unavailable', { err: String((e && e.message) || e).slice(0, 160) }); return;
    }
    const fonts = await fetch(s.fonts).then((r) => (r.ok ? r.json() : [])).catch(() => []);
    if (gen !== ASS.gen) return;
    s.fontList = fonts;
    if (!fonts.length) { clog('styled-subs-plain', { reason: 'no fonts', script: (P.scripts && P.scripts.get(showing)) || undefined }); return; }
    try {
      // Fonts: only the file's own and this device's. The renderer could also ask Google for missing ones.
      const inst = new JASSUB({ video, subUrl: s.ass, fonts: fonts.map((x) => x.url), timeOffset: off, noColorCheck: ANDROID, queryFonts: 'local' });
      ASS.inst = inst; ASS.url = s.ass; ASS.offset = off;
      await inst.ready;
      if (gen !== ASS.gen) return;
      video.classList.add('ass-on');
      clog('styled-subs', { fonts: fonts.length, android: ANDROID || undefined });
      if (ANDROID) offerPlainSubs();
    } catch (e) {
      if (gen !== ASS.gen) return;
      ASS.bad.add(s.ass); stopAss();
      clog('styled-subs-failed', { err: String((e && e.message) || e).slice(0, 160) });
    }
  }

  // ------------------------------------------------------------ subtitles on by default
  // Kong's rule (Dec 8 2026): English if the video has it, otherwise Chinese, otherwise none. A choice made in the
  // subtitle menu is remembered on this device for that show or movie (Off included) and wins there: it is kept by
  // language, not by track, so choosing Chinese in one episode starts every episode of that show in Chinese, and an
  // episode without Chinese falls back to the rule. While a video's tracks are being
  // added, Safari may also pick one itself from the phone's caption settings, so the pick is applied again on every
  // track change for the first seconds; changes after that are the viewer's own.
  const SUBS = { settleUntil: 0, logged: '', gen: 0 }; // gen: counts picks in the Subtitles menu
  const subTracks = () => Array.from(video.textTracks).filter((t) => t.kind === 'subtitles' || t.kind === 'captions' || t.kind === 'forced');
  function subInfo(t) { return HSSubs.subInfo(t, P.tracks && P.tracks.get(t), P.scripts && P.scripts.get(t)); }
  const subsList = () => subTracks().map((t) => ({ t, ...subInfo(t) }));
  const subsKey = () => P.key || P.fileId || '';
  const subsChoices = () => HSSubs.readChoices(store);
  function pickSubs() {
    const lang = page.defaults().subtitles;
    const fallback = lang === 'off' ? 'off' : lang ? { base: lang } : null;
    return HSSubs.pickSubs(subsList(), subsChoices()[subsKey()]?.pick || fallback);
  }
  function applyDefaultSubs() {
    if (!P.plan) return;
    const { track, why } = pickSubs();
    for (const t of subTracks()) {
      if (t === track) { if (t.mode !== 'showing') t.mode = 'showing'; } else if (t.mode === 'showing') t.mode = 'disabled';
    }
    const note = `${P.fileId}|${track ? track.label : ''}`;
    if (subTracks().length && SUBS.logged !== note) { SUBS.logged = note; clog('subtitles-default', { why, label: track ? track.label : null }); }
  }
  function rememberSubs() {
    const key = subsKey(); const list = subTracks();
    if (!key || !P.plan || !list.length || Date.now() < SUBS.settleUntil) return;
    const on = list.find((t) => t.mode === 'showing');
    const pick = on ? (({ base, script, label, forced }) => ({ base, script, label, forced }))(subInfo(on)) : 'off';
    if (HSSubs.saveChoice(store, key, pick)) clog('subtitles-chosen', { label: on ? on.label : 'off' });
  }
  ['change', 'addtrack', 'removetrack'].forEach((ev) => video.textTracks.addEventListener(ev, () => {
    if (Date.now() < SUBS.settleUntil) applyDefaultSubs(); else if (ev === 'change') rememberSubs();
    updateAss();
    // A track's cues are raised when it loads; one that loaded before Chrome had its cues gets it here (seen with the
    // two-language track: it sat on the bottom edge, Kong, Dec 14 2026).
    const on = subTracks().find((t) => t.mode === 'showing');
    if (on && P.tracks && P.tracks.has(on) && on.cues && on.cues.length) liftCues(on);
    renderSubsButton();
    if (!$('#subs-menu').hidden) renderSubsMenu();
  }));
  video.addEventListener('webkitbeginfullscreen', () => { P.nativeFs = true; updateAss(); hideMenus(); });
  video.addEventListener('webkitendfullscreen', () => { P.nativeFs = false; updateAss(); });

  // ------------------------------------------------------------ Subtitles button
  // Top right, left of Audio: shows what's on ("English + Chinese", "Off"); its menu ticks up to two languages (Kong,
  // Dec 14 2026). With two ticked the others wait until one is unticked. The phone's own full-screen menu still works
  // and the button follows it.
  const SUB_MAX = 2;
  const planLangs = () => (P.plan ? subLangs((P.plan.subtitles || []).filter((s) => s.src)) : []);
  /** The languages on screen now, top first. */
  function subsOn() {
    const on = subTracks().find((t) => t.mode === 'showing');
    const base = on ? subInfo(on).base : '';
    return base ? base.split('+') : [];
  }
  const showSubTrack = (track) => HSSubs.showTrack(subTracks, track, () => SUBS.gen);
  /** The plain track of one language: full subtitles before forced-only, plain before SDH. */
  function singleTrack(base) { return HSSubs.singleOf(subsList(), base); }
  function renderSubsButton() {
    const b = $('#player-subs');
    const langs = planLangs();
    b.hidden = !langs.length;
    const names = subsOn().map((x) => (langs.find((l) => l.base === x) || { name: x }).name);
    const text = names.length ? names.join(' + ') : 'Off';
    b.querySelector('span').textContent = text;
    b.setAttribute('aria-label', `Subtitles: ${text}`);
  }
  function renderSubsMenu() {
    const langs = planLangs(); const on = subsOn(); const full = on.length >= SUB_MAX;
    const box = (checked) => `<span class="box${checked ? ' on' : ''}" aria-hidden="true">${checked ? '✓' : ''}</span>`;
    $('#subs-menu').innerHTML = `<div class="audio-head">Subtitles <span class="subs-hint">· up to ${SUB_MAX}</span></div>`
      + `<button type="button" role="menuitemradio" aria-checked="${!on.length}" data-sub="off"><span class="tick">${on.length ? '' : '✓'}</span><span class="audio-name">Off</span></button>`
      + langs.map((l) => { const c = on.includes(l.base); const dim = full && !c;
        return `<button type="button" role="menuitemcheckbox" aria-checked="${c}"${dim ? ' aria-disabled="true" title="Untick one first"' : ''} data-sub="${esc(l.base)}">${box(c)}<span class="audio-name">${esc(l.name)}</span></button>`; }).join('');
  }
  function hideSubsMenu() { $('#subs-menu').hidden = true; }
  async function toggleSub(base) {
    if (!P.plan) return;
    let on = subsOn();
    if (base === 'off') on = [];
    else if (on.includes(base)) on = on.filter((b) => b !== base);
    else if (on.length >= SUB_MAX) { toast(`Up to ${SUB_MAX} subtitles at once: untick one first`); return; }
    else on = [...on, base];
    return setSubs(on);
  }
  /** Shows these languages (none, one or two), or one exact track. */
  async function setSubs(on, track = on.length === 1 ? singleTrack(on[0]) : null) {
    SUBS.settleUntil = 0; const gen = ++SUBS.gen; // the viewer's own pick from here on
    if (on.length < 2) showSubTrack(track);
    else {
      const langs = planLangs(); const x = langs.find((l) => l.base === on[0]); const y = langs.find((l) => l.base === on[1]);
      const plan = P.plan;
      const t = x && y ? await ensureDual(plan, x, y) : null;
      if (P.plan !== plan || SUBS.gen !== gen) return;
      if (t) showSubTrack(t); else toast('Couldn’t load those subtitles');
    }
    renderSubsButton();
    if (!$('#subs-menu').hidden) renderSubsMenu();
  }
  /** The C key: subtitles off, or back to what was on before. */
  async function flipSubs() {
    if (!planLangs().length) { if (P.plan) toast('No subtitles for this video'); return; }
    if (subTracks().some((t) => t.mode === 'showing')) await setSubs([]);
    else {
      const lang = page.defaults().subtitles;
      const { bases = [], track } = HSSubs.subsToRestore(subsList(), subsChoices()[subsKey()], lang && lang !== 'off' ? { base: lang } : null);
      await setSubs(bases, track);
    }
    toast(`Subtitles: ${$('#player-subs span').textContent}`);
  }
  $('#player-subs').addEventListener('click', (e) => {
    e.stopPropagation();
    hideAudioMenu(); hideSettings(); page.closePicker();
    if ($('#subs-menu').hidden) { renderSubsMenu(); $('#subs-menu').hidden = false; } else hideSubsMenu();
    wake();
  });
  $('#subs-menu').addEventListener('click', (e) => {
    e.stopPropagation();
    const b = e.target.closest('[data-sub]');
    if (!b) return;
    if (b.getAttribute('aria-disabled') === 'true') { toast(`Up to ${SUB_MAX} subtitles at once: untick one first`); return; }
    toggleSub(b.dataset.sub);
  });
  document.addEventListener('click', (e) => { if (!$('#subs-menu').hidden && !e.target.closest('#subs-menu,#player-subs')) hideSubsMenu(); });

  // ------------------------------------------------------------ audio tracks
  // A video with several audio tracks (an anime with Japanese and English, a movie with a commentary) gets an Audio
  // button. It starts in the title's original language (the server picks it: Japanese for anime) unless a track was
  // picked before for that show or movie on this device; a pick here or in the iPhone's own audio menu is remembered.
  // Safari (iPhone, iPad, Mac) switches tracks inside the file it is playing, so direct play stays direct and its
  // full-screen player's audio menu works too. Left alone it would start in the phone's own language, so the pick is
  // applied once the file has loaded. Other browsers (Chrome on Android) only play a file's default track: another
  // track comes as a lossless stream holding just that one, and so does a track sent to an AirPlay TV.
  const CAN_PICK_AUDIO = 'audioTracks' in HTMLMediaElement.prototype;
  // inband: the stream is the whole file, with every track. Safari switches those itself, except while the video
  // plays on an AirPlay TV, which plays the file on its own.
  const AUD = { tracks: [], sel: 0, inband: false, settleUntil: 0, noPick: new Set(), logged: '', fixed: '' };
  const inbandNow = () => AUD.inband && !P.airplay;
  const audioKey = () => P.key || P.fileId || '';
  const audioChoices = () => HSSubs.readChoices(store, 'hs.audioChoice');

  // The track picked before for this show or movie, found again in this file by language (and name).
  function savedAudio(list) {
    const saved = audioChoices()[audioKey()]?.pick || (page.defaults().audio && { lang: page.defaults().audio });
    if (!saved || !list || list.length < 2) return undefined;
    const same = list.filter((a) => (saved.lang ? a.lang === saved.lang : a.name === saved.name) && !!a.extra === !!saved.extra);
    const hit = same.find((a) => a.detail === saved.detail) || same[0];
    return hit ? hit.index : undefined;
  }
  function rememberAudio(i, how) {
    const a = AUD.tracks[i]; const key = audioKey();
    if (!a || !key) return;
    HSSubs.saveChoice(store, key, { lang: a.lang || null, name: a.name, detail: a.detail, extra: !!a.extra }, 'hs.audioChoice');
    clog('audio-chosen', { label: a.label, how });
  }

  // Safari lists a file's audio tracks in file order. If the languages don't line up, match by language instead.
  const browserAudio = () => (CAN_PICK_AUDIO && video.audioTracks ? Array.from(video.audioTracks) : []);
  const baseLang = (code) => { try { return code ? new Intl.Locale(code).language : null; } catch { return String(code).toLowerCase().split(/[-_]/)[0]; } };
  function browserTrack(i) {
    const list = browserAudio(); const want = AUD.tracks[i];
    if (!want || !list.length) return null;
    const agree = (t, a) => { const l = baseLang(t.language); return !l || l === 'und' || !a.lang || l === a.lang; };
    if (list.length === AUD.tracks.length && list.every((t, k) => agree(t, AUD.tracks[k]))) return list[i];
    if (!want.lang) return null;
    const nth = AUD.tracks.slice(0, i).filter((a) => a.lang === want.lang).length;
    return list.filter((t) => baseLang(t.language) === want.lang)[nth] || null;
  }
  // Turn on file track i, then turn off any other (some files mark several tracks to play at once).
  function enableAudio(i) {
    const t = browserTrack(i);
    if (!t) return false;
    if (!t.enabled) t.enabled = true;
    for (const o of browserAudio()) if (o !== t && o.enabled) o.enabled = false;
    return true;
  }

  function audioPlanLoaded(plan, oncePlan) {
    const a = plan.audio;
    AUD.tracks = a ? a.tracks : []; AUD.sel = a ? a.selected : 0;
    AUD.inband = !!(a && a.inband) && CAN_PICK_AUDIO;
    AUD.settleUntil = Date.now() + 60e3; // until the file has loaded
    if (a) P.audio = a.selected; // a reconnect, seek or AirPlay switch keeps this track
    hideAudioMenu();
    $('#player-audio').hidden = AUD.tracks.length < 2;
    renderAudioButton();
    if (!a) return false;
    // The player opened without the show's details (quick resume): a track picked before is found here instead.
    const want = savedAudio(AUD.tracks);
    if (want !== undefined && want !== AUD.sel && AUD.fixed !== P.fileId) {
      AUD.fixed = P.fileId;
      if (inbandNow() && AUD.tracks[want].ok !== false) { AUD.sel = want; P.audio = want; renderAudioButton(); }
      else if (!plan.directOnly) { P.audio = want; setTimeout(() => { if (P.plan === plan) loadPlan(P.start); }, 0); return true; }
    }
    if (!inbandNow()) return false;
    video.addEventListener('loadedmetadata', () => {
      if (P.plan !== plan) return;
      AUD.settleUntil = Date.now() + 1500;
      applyAudioPick();
      setTimeout(() => {
        if (P.plan !== plan || !inbandNow() || plan.directOnly || browserTrack(AUD.sel)) return;
        // Safari didn't list this file's tracks as expected: play a stream holding only the chosen track instead.
        clog('audio-inband-missing', { listed: browserAudio().length, tracks: AUD.tracks.length });
        AUD.noPick.add(P.fileId);
        loadPlan(currentPosition());
      }, 1600);
    }, oncePlan || { once: true });
    return false;
  }
  function applyAudioPick() {
    if (!inbandNow() || !P.plan || !enableAudio(AUD.sel)) return;
    const note = `${P.fileId}|${AUD.sel}`;
    if (AUD.logged !== note) { AUD.logged = note; clog('audio-default', { label: (AUD.tracks[AUD.sel] || {}).label, listed: browserAudio().length }); }
  }
  if (CAN_PICK_AUDIO) {
    video.audioTracks.addEventListener('addtrack', applyAudioPick);
    video.audioTracks.addEventListener('change', () => {
      if (!inbandNow() || !P.plan) return;
      if (Date.now() < AUD.settleUntil) { applyAudioPick(); return; }
      // Picked in Safari's own audio menu (inline or full screen): remember it like a pick in ours.
      const on = browserAudio().filter((t) => t.enabled);
      if (on.length !== 1) return;
      const i = AUD.tracks.findIndex((_a, k) => browserTrack(k) === on[0]);
      if (i < 0 || i === AUD.sel) return;
      AUD.sel = i; P.audio = i;
      rememberAudio(i, 'native-menu');
      renderAudioButton();
      if (!$('#audio-menu').hidden) renderAudioMenu();
    });
  }

  function renderAudioMenu() {
    $('#audio-menu').innerHTML = `<div class="audio-head">Audio</div>${AUD.tracks.map((a, i) => `<button type="button" role="menuitemradio" aria-checked="${i === AUD.sel}" data-audio="${i}" title="${esc(a.label)}">`
      + `<span class="tick">${i === AUD.sel ? '✓' : ''}</span><span class="audio-name">${esc(a.name)}<small>${esc(a.detail)}</small></span></button>`).join('')}`;
  }
  function hideAudioMenu() { $('#audio-menu').hidden = true; }
  // A track's name, with its details when another track has the same language (six Japanese tracks on one Blu-ray).
  function trackText(a) {
    if (!a.detail || AUD.tracks.filter((x) => x.name === a.name).length < 2) return a.name;
    const t = `${a.name} · ${a.detail.replace(/\s*\([^)]*\)/g, '')}`; // without a commentary's cast list
    return t.length > 60 ? t.slice(0, 60).replace(/\s+\S*$/, '') : t;
  }
  function renderAudioButton() {
    const a = AUD.tracks[AUD.sel]; const b = $('#player-audio');
    b.querySelector('span').textContent = a ? a.name : 'Audio';
    b.setAttribute('aria-label', a ? `Audio: ${a.name}` : 'Audio');
  }
  async function chooseAudio(i) {
    hideAudioMenu();
    const a = AUD.tracks[i];
    if (!a || !P.plan) return;
    rememberAudio(i, 'menu');
    if (i === AUD.sel) return;
    if (inbandNow() && a.ok !== false && enableAudio(i)) { AUD.sel = i; P.audio = i; renderAudioButton(); toast(`Audio: ${trackText(a)}`); return; }
    if (P.plan.directOnly) { toast('Audio conversion is disabled in direct-only mode'); return; }
    // This stream holds one track: get one with the chosen track, from the same moment.
    P.audio = i;
    showMsg(`Switching to ${esc(trackText(a))}…`, true);
    await loadPlan(currentPosition());
  }
  $('#player-audio').addEventListener('click', (e) => {
    e.stopPropagation();
    hideSubsMenu(); hideSettings(); page.closePicker();
    if ($('#audio-menu').hidden) { renderAudioMenu(); $('#audio-menu').hidden = false; } else hideAudioMenu();
    wake();
  });
  $('#audio-menu').addEventListener('click', (e) => { const b = e.target.closest('[data-audio]'); if (b) chooseAudio(Number(b.dataset.audio)); });
  document.addEventListener('click', (e) => { if (!$('#audio-menu').hidden && !e.target.closest('#audio-menu,#player-audio')) hideAudioMenu(); });
  video.addEventListener('playing', () => { showMsg(null); P.retried = false; clearTimeout(P.watchdog); if (P.plan) clog('playing'); wake(); });
  video.addEventListener('play', wake);
  video.addEventListener('pause', wake);
  // Shows what just happened in the middle of the picture, whatever caused it (a click, a key, a media key, the party's
  // host). Not for a stream starting by itself, reaching its end or being closed.
  function flashState(e) {
    const itself = P.starting && e.type === 'play';
    P.starting = false;
    if (itself || !P.plan || video.ended || Date.now() - announcedAt < 2000) return; // announced already, with a name
    fade($('#player-flash'), ICON[e.type], 0.4, 700);
  }
  const fading = new Map(); // element -> its running animation
  function fade(el, html, hold, ms) {
    if (fading.has(el)) fading.get(el).cancel();
    el.innerHTML = html;
    if (html) fading.set(el, el.animate([{ opacity: 1 }, { opacity: 1, offset: hold }, { opacity: 0 }], ms));
  }
  /** Shows who played, paused or jumped ({ action, pos, name }), the icon and the name together. */
  let announcedAt = 0;
  function announce({ action, pos, name }) {
    if (!P.plan) return;
    announcedAt = Date.now();
    const seeked = action === 'seek';
    fade($('#player-flash'), seeked ? '' : ICON[action], 0.6, 1000);
    fade($('#player-who'), esc(seeked ? `${name} · ${clock(pos)}` : name), 0.6, 1000);
    $('#player-said').textContent = `${name} ${seeked ? `skipped to ${clock(pos)}` : action === 'play' ? 'resumed' : 'paused'}`;
  }
  video.addEventListener('play', flashState);
  video.addEventListener('pause', flashState);
  video.addEventListener('playing', () => { P.starting = false; });

  // AirPlay: if the TV can't decode what we're sending (AV1, very high bitrate), switch streams.
  if (window.WebKitPlaybackTargetAvailabilityEvent) {
    video.addEventListener('webkitcurrentplaybacktargetiswirelesschanged', async () => {
      const wireless = !!video.webkitCurrentPlaybackTargetIsWireless;
      if (wireless === P.airplay) return;
      P.airplay = wireless;
      updateAss(); // the TV gets the video alone: its plain subtitles take over
      if (!P.plan || P.plan.directOnly) return;
      const sent = P.plan.sent || {};
      const caps = wireless ? AIRPLAY_CAPS : CAPS;
      const fits = (sent.video === 'h264' || (sent.video === 'hevc' && caps.hevc) || (sent.video === 'av1' && caps.av1))
        && (!caps.maxbr || !sent.bitrate || sent.bitrate <= caps.maxbr);
      // The TV plays a file's default audio track: another track goes to it as a stream holding just that one.
      // Back on the phone, a stream that was only needed for that becomes the file itself again.
      const au = P.plan.audio;
      const audioForTv = wireless && au && au.inband && (AUD.sel !== au.fileDefault || !au.singleDefault);
      const audioBack = !wireless && au && au.directWithPick && CAN_PICK_AUDIO && !AUD.noPick.has(P.fileId);
      if (!fits || audioForTv || audioBack || (!wireless && P.plan.mode.startsWith('video'))) {
        toast(wireless ? 'Switching to a TV-friendly stream…' : 'Back to full quality on this device…');
        await loadPlan(currentPosition());
      }
    });
  }

  // ------------------------------------------------------------ control bar
  // The page's own, not the browser's (<video controls>): it looks the same everywhere, and a Watch Party guest can be
  // shown it without being able to play, pause or seek.
  const seek = $('#seek'), slider = $('input', seek), tip = $('#scrub-tip'), volume = $('.volume-slide input');
  const lockedNote = () => toast('Guests can’t control playback');
  const clock = (s) => {
    const t = Math.max(0, Math.floor(s || 0)), h = Math.floor(t / 3600), two = (n) => String(n).padStart(2, '0');
    return `${h ? `${h}:${two(Math.floor(t / 60) % 60)}` : Math.floor(t / 60)}:${two(t % 60)}`;
  };
  function setButton(b, icon, label) {
    b.innerHTML = icon; b.title = label; b.setAttribute('aria-label', label);
  }
  function renderBar() {
    const may = page.canControl();
    const play = $('#bar-play');
    setButton(play, video.paused ? ICON.play : ICON.pause, may ? (video.paused ? 'Play' : 'Pause') : 'Guests can’t control playback');
    play.setAttribute('aria-disabled', String(!may));
    seek.classList.toggle('locked', !may);
    slider.disabled = !may;
    renderTime();
  }
  function renderTime() {
    const total = (P.plan && P.plan.duration) || 0, at = dragging ? +slider.value : currentPosition();
    if (!dragging) slider.value = at;
    const share = (t) => `${(total ? Math.max(0, Math.min(1, t / total)) * 100 : 0).toFixed(3)}%`;
    seek.style.setProperty('--at', share(at));
    let ahead = at;
    for (let i = 0; i < video.buffered.length; i++) {
      if (video.buffered.start(i) <= video.currentTime + 0.5 && video.buffered.end(i) >= video.currentTime) ahead = Math.max(ahead, P.offset + video.buffered.end(i));
    }
    seek.style.setProperty('--ahead', share(ahead));
    slider.setAttribute('aria-valuetext', clock(at));
    const text = total ? `${clock(at)} / ${clock(total)}` : clock(at);
    if ($('#bar-time').textContent !== text) $('#bar-time').textContent = text;
  }
  function renderVolume() {
    const silent = video.muted || !video.volume;
    setButton($('#bar-mute'), silent ? ICON.muted : video.volume < 0.5 ? ICON.quiet : ICON.loud, video.muted ? 'Unmute' : 'Mute');
    volume.value = video.muted ? 0 : Math.round(video.volume * 100);
    volume.style.setProperty('--level', `${volume.value}%`);
  }
  ['play', 'pause', 'ended', 'emptied', 'loadedmetadata'].forEach((ev) => video.addEventListener(ev, renderBar));
  ['timeupdate', 'progress', 'seeked'].forEach((ev) => video.addEventListener(ev, renderTime));
  video.addEventListener('volumechange', renderVolume);
  $('#bar-play').onclick = () => { if (!togglePlay()) lockedNote(); wake(); };
  $('#bar-mute').onclick = () => { video.muted = !video.muted; wake(); };
  volume.oninput = () => { video.muted = false; video.volume = volume.value / 100; wake(); };

  // The seek bar. The pointer is followed on the whole strip, so a finger needn't find the small knob; the slider in it
  // is for keyboards and screen readers.
  let dragging = false, requested = '', previewSeq = 0, shownSeq = 0, previewTimer = null, releaseTimer;
  function hidePreview() {
    clearTimeout(previewTimer);
    clearTimeout(releaseTimer);
    previewTimer = null;
    shownSeq = previewSeq; // pictures still on their way are not wanted any more
    requested = '';
    dragging = false;
    tip.hidden = true;
    $('img', tip).hidden = true;
  }
  function previewAt(seconds) {
    if (!P.fileId || !Number.isFinite(seconds)) return;
    const max = Math.max(1, +slider.max || 1);
    const t = Math.max(0, Math.min(max, Math.round(seconds)));
    const width = seek.clientWidth;
    if (!width) return;
    tip.hidden = false;
    $('output', tip).textContent = clock(t);
    tip.style.left = Math.max(100, Math.min(width - 100, width * t / max)) + 'px';
    const url = '/api/preview/' + encodeURIComponent(P.fileId) + '?at=' + (t - t % 5);
    if (requested === url) return;
    requested = url;
    $('img', tip).classList.add('stale'); // the last picture stays, dimmed, until the one for this spot arrives
    if (previewTimer) return; // the timer already running asks for the newest spot
    previewTimer = setTimeout(() => {
      previewTimer = null;
      const want = requested, seq = ++previewSeq;
      const img = new Image();
      img.alt = '';
      img.onload = () => {
        if (seq <= shownSeq) return;
        shownSeq = seq;
        if (want !== requested) img.className = 'stale';
        $('img', tip).replaceWith(img);
      };
      img.onerror = () => { if (want === requested) requested = ''; }; // the next move asks again
      img.src = want;
    }, 100);
  }
  const pointerTime = (e) => {
    const box = seek.getBoundingClientRect();
    return box.width ? slider.max * Math.max(0, Math.min(1, (e.clientX - box.left) / box.width)) : 0;
  };
  const dragTo = (e) => { slider.value = pointerTime(e); previewAt(+slider.value); renderTime(); wake(); };
  seek.onpointerdown = (e) => {
    if (e.button) return;
    if (!page.canControl()) { lockedNote(); return; }
    clearTimeout(releaseTimer);
    dragging = true;
    seek.setPointerCapture(e.pointerId);
    dragTo(e);
  };
  seek.onpointermove = (e) => { if (dragging) dragTo(e); else if (page.canControl() && e.pointerType === 'mouse') previewAt(pointerTime(e)); };
  seek.onpointerup = () => {
    if (!dragging) return;
    const target = +slider.value;
    dragging = false;
    command('seek', target);
    clearTimeout(releaseTimer); releaseTimer = setTimeout(hidePreview, 120);
  };
  seek.onpointerleave = () => { if (!dragging) hidePreview(); };
  seek.onpointercancel = () => { hidePreview(); renderTime(); };
  slider.onchange = () => command('seek', +slider.value); // a screen reader moved it

  /** Moves this video to a moment of the title. False: that needed a new stream, which starts there. */
  function seekTo(target) {
    if (!P.plan) return false;
    const rel = target - (P.offset || 0);
    const sk = video.seekable;
    if (rel >= 0 && (P.plan.kind === 'file' || P.plan.whole || (sk.length && rel <= sk.end(sk.length - 1) + 1))) {
      try { video.currentTime = rel; } catch { /* */ }
      return true;
    }
    loadPlan(target);
    return false;
  }

  // ------------------------------------------------------------ settings menu
  const SPEEDS = [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2];
  let airplayNear = false; // an AirPlay device is available (Safari)
  if (video.webkitShowPlaybackTargetPicker) {
    video.addEventListener('webkitplaybacktargetavailabilitychanged', (e) => { airplayNear = e.availability === 'available'; });
  }
  function renderSettings() {
    const row = (role, on, data, mark, text) => `<button type="button" role="${role}"${on === null ? '' : ` aria-checked="${on}"`} ${data}>${mark}<span class="audio-name">${text}</span></button>`;
    const tick = (on) => `<span class="tick">${on ? '✓' : ''}</span>`;
    const box = (on) => `<span class="box${on ? ' on' : ''}" aria-hidden="true">${on ? '✓' : ''}</span>`;
    $('#settings-menu').innerHTML = page.settings().map((s, i) => row('menuitemcheckbox', s.on, `data-setting="${i}"`, box(s.on), esc(s.label))).join('')
      + (airplayNear ? row('menuitem', null, 'data-airplay', '<span class="tick"></span>', 'AirPlay…') : '')
      + (page.canControl() && !page.speedLocked() ? '<div class="audio-head">Speed</div>'
        + SPEEDS.map((x) => row('menuitemradio', x === video.playbackRate, `data-speed="${x}"`, tick(x === video.playbackRate), x === 1 ? 'Normal' : `${x}×`)).join('') : '')
      || '<div class="audio-head">Nothing to change here</div>';
  }
  function hideSettings() { $('#settings-menu').hidden = true; $('#bar-settings').setAttribute('aria-expanded', 'false'); }
  $('#bar-settings').addEventListener('click', (e) => {
    e.stopPropagation();
    const show = $('#settings-menu').hidden;
    hideMenus(); page.closePicker();
    if (show) { renderSettings(); $('#settings-menu').hidden = false; $('#bar-settings').setAttribute('aria-expanded', 'true'); }
    wake();
  });
  $('#settings-menu').addEventListener('click', (e) => {
    e.stopPropagation();
    const b = e.target.closest('button');
    if (!b) return;
    if (b.dataset.speed) { setSpeed(+b.dataset.speed); hideSettings(); }
    else if (b.dataset.setting) { page.settings()[b.dataset.setting].toggle(); renderSettings(); }
    else { hideSettings(); video.webkitShowPlaybackTargetPicker(); }
    wake();
  });
  document.addEventListener('click', (e) => { if (!$('#settings-menu').hidden && !e.target.closest('#settings-menu')) hideSettings(); });
  const menuOpen = () => $$('.audio-menu').some((m) => !m.hidden);
  function hideMenus() { hideAudioMenu(); hideSubsMenu(); hideSettings(); }

  // ------------------------------------------------------------ hiding the controls, and clicks on the picture
  let idleTimer = null;
  const HOVER = window.matchMedia('(hover: hover)');
  function canIdle() {
    return !video.paused && !dragging && !menuOpen() && !page.pickerOpen() && !$('.player-bar :focus-visible')
      && !(HOVER.matches && bar.matches(':hover'));
  }
  function wake() {
    root.classList.remove('idle');
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      if (canIdle()) root.classList.add('idle');
    }, 2500);
  }
  // A mouse click plays or pauses, a double click is full screen. A tap only shows or hides the controls.
  let press = {}, clickTimer = null;
  stage.addEventListener('pointerdown', (e) => {
    press = { mouse: e.pointerType === 'mouse', idle: root.classList.contains('idle'), open: menuOpen() || page.pickerOpen() };
  }, true);
  stage.addEventListener('click', (e) => { // a tap that brings the controls back mustn't also press one of them
    if (press.idle && !press.mouse && e.target.closest('.player-top, .player-bar')) { e.stopPropagation(); e.preventDefault(); }
  }, true);
  stage.addEventListener('click', (e) => {
    if (e.target !== video && e.target !== stage) return;
    if (press.open) return; // this click closes the menu
    if (!press.mouse) {
      if (press.idle || !canIdle()) wake(); else { clearTimeout(idleTimer); root.classList.add('idle'); }
      return;
    }
    clearTimeout(clickTimer);
    if (e.detail > 1) { if (e.detail === 2) toggleFullscreen(); return; }
    clickTimer = setTimeout(togglePlay, 220); // unless a second click follows: guests would see a pause and a start
  });
  ['pointermove', 'touchstart', 'keydown'].forEach((ev) => stage.addEventListener(ev, wake, { passive: true }));
  stage.addEventListener('pointerleave', (e) => {
    if (e.pointerType !== 'mouse') return;
    clearTimeout(idleTimer);
    if (canIdle()) root.classList.add('idle');
  });
  $('#player-close').onclick = () => page.back();

  // ------------------------------------------------------------ full screen
  // The whole player with its chat. The iPhone only has its own full-screen video player.
  const fullscreenEl = () => document.fullscreenElement || document.webkitFullscreenElement || null;
  function toggleFullscreen() {
    const quiet = (p) => { if (p && p.catch) p.catch(() => {}); };
    if (fullscreenEl()) quiet((document.exitFullscreen || document.webkitExitFullscreen).call(document));
    else if (root.requestFullscreen || root.webkitRequestFullscreen) quiet((root.requestFullscreen || root.webkitRequestFullscreen).call(root));
    else if (video.webkitEnterFullscreen) video.webkitEnterFullscreen();
  }
  function renderFull() { const on = !!fullscreenEl(); setButton($('#bar-full'), on ? ICON.unfull : ICON.full, on ? 'Exit full screen' : 'Full screen'); }
  $('#bar-full').onclick = () => { toggleFullscreen(); wake(); };
  ['fullscreenchange', 'webkitfullscreenchange'].forEach((ev) => document.addEventListener(ev, () => { renderFull(); wake(); }));

  // ------------------------------------------------------------ speed, single pictures and keys
  // A new stream starts at the default speed, so that follows along until the player closes. Watch Party guests expect
  // the host at 1x: hosting holds it there, also when a browser's own menu changes it.
  function setSpeed(rate) { video.defaultPlaybackRate = rate; video.playbackRate = rate; }
  const speedLocked = () => toast('Speed stays at 1× in a Watch Party');
  video.addEventListener('ratechange', () => {
    if (page.syncsSpeed) return;
    if (page.speedLocked() && video.playbackRate !== 1) { setSpeed(1); speedLocked(); } else video.defaultPlaybackRate = video.playbackRate;
  });
  function stepSpeed(dir) {
    if (!page.canControl()) return;
    if (page.speedLocked()) { speedLocked(); return; }
    setSpeed(Math.max(0.25, Math.min(2, Math.round(video.playbackRate * 4 + dir) / 4)));
    toast(`Speed ${video.playbackRate}×`);
  }
  /** One picture forward (1) or back (-1) while paused. A held key waits for each picture to show. */
  function stepFrame(dir) {
    if (!P.plan || !video.paused || video.seeking) return;
    const to = HSSubs.frameTime(video.currentTime, dir, P.fps, video.duration);
    if (to !== video.currentTime) command('seek', P.offset + to);
  }
  document.addEventListener('keydown', (e) => {
    const esc = e.key === 'Escape', open = !root.hidden;
    if (esc && open && page.closePicker()) { wake(); return; }
    if (e.target && e.target.closest && e.target.closest('.em-picker')) return; // Escape closes emote picker without collapsing chat
    if (esc && open && menuOpen()) { hideMenus(); wake(); return; }
    if (esc && open && page.closeSide()) { wake(); return; }
    if (e.target && e.target.closest && e.target.closest('.wp-send, .wp-linkbox')) return; // typing in Watch Party chat
    if (!open) { page.closed(e); return; }
    if (esc && !fullscreenEl()) { page.back(); return; }
    if (e.target && (e.target.matches('input:not([type="range"]), textarea, select') || e.target.isContentEditable)) return;
    if (e.ctrlKey || e.metaKey || e.altKey) return; // the browser's own shortcuts (Ctrl+F, Alt+Left)
    const key = e.key.toLowerCase();
    if (key === ' ' && e.target.matches('button, a')) return; // reached with Tab: Space presses it
    const volume = { arrowup: 1, arrowdown: -1 }[key];
    if (volume && e.target.closest('[role="log"]')) return; // these scroll the chat
    if (volume || [' ', 'arrowleft', 'arrowright'].includes(key)) e.preventDefault(); // the seek bar would move by a second itself
    if (key === 'arrowright' || key === 'l') { command('seek', currentPosition() + 10); wake(); }
    if (key === 'arrowleft' || key === 'j') { command('seek', Math.max(0, currentPosition() - 10)); wake(); }
    if (volume) { toast(HSSubs.stepVolume(video, volume)); wake(); }
    if (key === ',' || key === '.') { stepFrame(key === '.' ? 1 : -1); wake(); }
    if (e.repeat) return; // held down: only seeking, volume and single pictures repeat
    if (key === ' ' || key === 'k') togglePlay();
    if (key === 'm') { video.muted = !video.muted; toast(video.muted ? 'Muted' : 'Sound on'); wake(); }
    if (key === 'c') { flipSubs(); wake(); }
    if (key === '<' || key === '>') { stepSpeed(key === '>' ? 1 : -1); wake(); }
    if (key === 'f') toggleFullscreen();
    if (key === 's' && page.canControl()) page.skip();
  });

  /** Fits the picture again after the page changed the player's size. */
  function layout() {
    scheduleVideoLayout();
    resizeAss();
  }

  renderBar(); renderVolume(); renderFull();
  return { video, P, prime: primeVideo, open, stop, seekTo, setSpeed, currentPosition, showMsg, wake, hideMenus, renderBar, layout, announce };
} };
