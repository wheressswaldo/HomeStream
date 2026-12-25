'use strict';
// Watch Party room (guests with an invite link, and real Home Stream users who joined from the home screen).
// The video player and the chat are the host's own (player-core.js, party-chat.js). Here: joining, the connection to the
// party, and keeping this video where the host is (live SSE + polling fallback).
// Server side: lib/party.js. Everything this page may ask for is limited by the token the server gave this browser.
(() => {
  const $ = (s) => document.querySelector(s);
  const store = {
    get: (k) => { try { return localStorage.getItem(k); } catch (e) { return null; } },
    set: (k, v) => { try { if (v == null) localStorage.removeItem(k); else localStorage.setItem(k, v); } catch (e) { /* off */ } },
    sget: (k) => { try { return sessionStorage.getItem(k); } catch (e) { return null; } },
    sset: (k, v) => { try { sessionStorage.setItem(k, v); } catch (e) { /* off */ } },
  };
  const S = {
    token: store.sget('hs.party.tok') || '', // real users hold a token; guests hold a cookie
    data: null, entered: false, ended: false, clockOff: 0, clockRtt: Infinity, clockTimer: null, syncTimer: null,
    es: null, esOpen: false, esRetry: null, esBackoff: 0, failures: 0,
    fileSeq: 0, loading: false, retryAt: 0, lastSeekAt: 0, reloadUntil: 0, // following the host, see reconcile
    mine: null, // what this user just did, until the host's player has done it too, see wanted
  };

  // ------------------------------------------------------------ talking to the PC
  async function call(path, opts = {}) {
    const headers = { 'Content-Type': 'application/json' };
    if (S.token) headers['X-Party-Token'] = S.token;
    const r = await fetch(path, { credentials: 'same-origin', cache: 'no-store', ...opts, headers });
    const body = await r.json().catch(() => ({}));
    if (r.status === 401 && body.login) { location.href = '/login'; throw new Error('Please sign in again.'); }
    if (!r.ok) { const e = new Error(body.error || r.statusText); e.status = r.status; e.ended = !!body.ended; throw e; }
    return body;
  }
  const postJson = (path, data) => call(path, { method: 'POST', body: JSON.stringify(data || {}) });

  // ------------------------------------------------------------ the player and the chat
  let toastTimer = null;
  function toast(text) {
    $('#toast').textContent = text; $('#toast').hidden = false;
    clearTimeout(toastTimer); toastTimer = setTimeout(() => { $('#toast').hidden = true; }, 3500);
  }
  const player = HSPlayer.create({
    root: $('#player'), store, toast,
    defaults: () => ({}),
    request: requestPlan,
    discard() {}, log() {}, // the server ends a viewer's old stream itself, and its log is not for guests
    canControl: () => !!(S.data && HSPartyChat.may(S.data.you.kind).control),
    control: {
      play: () => { doMine('play'); play(); },
      pause: () => { doMine('pause'); video.pause(); },
      seek: (t) => { doMine('seek', t); S.lastSeekAt = Date.now(); S.reloadUntil = player.seekTo(t) ? 0 : Date.now() + 5000; },
    },
    speedLocked: () => true, syncsSpeed: true, // following the host changes the speed a little (reconcile)
    settings: () => chat.settings(),
    back: leave, skip() {}, closed() {},
    pickerOpen: () => chat.pickerOpen(), closePicker: () => chat.closePicker(), closeSide: () => chat.closeSide(),
    needsTap: () => { player.showMsg(null); $('#tap').hidden = false; },
    hlsUrl: '/party/hls.min.js', jassubUrl: '/party/jassub/jassub.js',
  });
  const { video, P } = player;
  const chat = HSPartyChat.create({
    root: $('#player'), player, store, toast,
    call: postJson,
    refresh: () => { if (!S.esOpen) schedulePoll(0); },
    refused: (e) => { S.mine = null; if (e.ended) return endScreen(e.message); toast(e.message); reconcile(); },
    gone: (e) => { if (e.ended) endScreen(e.message); return !!e.ended || e.status === 401 || e.status === 410; },
  });
  $('#react-layer').insertAdjacentHTML('afterend', '<div class="party-note" id="note" role="status" hidden></div><button class="tap" id="tap" type="button" hidden>Tap to start the picture</button>');
  $('#player-close').title = 'Leave the watch party';
  $('#player-close').setAttribute('aria-label', 'Leave the watch party');

  // ------------------------------------------------------------ the gate (name, tap to enter, ended)
  function gate({ title, text, name, button, home, onGo }) {
    $('#player').hidden = true; $('#gate').hidden = false;
    $('#gate-title').textContent = title; $('#gate-text').textContent = text || '';
    $('#gate-name').hidden = !name;
    if (name) $('#name').value = $('#name').value || store.get('hs.party.name') || '';
    const go = $('#gate-go'); go.hidden = !button; go.textContent = button || '';
    go.disabled = false;
    go.onclick = onGo || null;
    $('#gate-home').hidden = !home;
  }
  const isReal = () => !!S.token;

  function stopRoom() {
    clearInterval(S.clockTimer); S.clockTimer = null;
    clearInterval(S.syncTimer); S.syncTimer = null;
    closeEvents();
    player.stop();
    chat.clear(); chat.hide();
  }

  function endScreen(text) {
    S.ended = true; stopRoom();
    gate({ title: 'Watch party over', text: text || 'The watch party has ended. Thanks for watching!', home: isReal() });
  }

  async function boot() {
    try {
      const d = await call('/api/party/state');
      S.data = d;
      return lobby(d);
    } catch (e) {
      if (e.ended) return endScreen(e.message);
    }
    // Not holding a token or cookie the server knows: a real Home Stream user can join from here, a guest needs the link.
    S.token = '';
    let info = null;
    try { info = (await call('/api/party/info')).party; } catch (e) { /* a guest, or not signed in */ }
    if (!info) {
      return gate({ title: 'No watch party here', text: 'This watch party isn\'t available. The link may be out of date or the party may have ended: ask the host for the current link.', home: true });
    }
    gate({
      title: 'Watch Party', text: `${info.host} is hosting. Pick a name to join in.`, name: true, button: 'Join', home: true,
      onGo: async () => {
        const name = $('#name').value.trim();
        if (!name) { $('#name').focus(); return; }
        $('#gate-go').disabled = true;
        try {
          const r = await postJson('/api/party/enter', { name });
          store.set('hs.party.name', name);
          S.token = r.token; store.sset('hs.party.tok', r.token);
          boot();
        } catch (e) { gate({ title: 'Couldn\'t join', text: e.message, home: true }); }
      },
    });
  }

  function lobby(d) {
    const who = d.you.name;
    gate({
      title: d.state ? 'Watch Party' : 'Watch Party waiting room', text: `You're in as ${who}. ${d.host} is hosting. Tap Enter to join the room.`, button: 'Enter',
      home: false,
      onGo: () => enter(),
    });
    $('#gate-home').hidden = !isReal();
  }

  function enter() {
    player.prime(); // iOS only lets a video start with sound if play() was called during a tap
    S.entered = true;
    $('#gate').hidden = true; $('#player').hidden = false;
    chat.show();
    apply(S.data);
    player.renderBar(); // now it is known what this viewer may do
    calibrateClock();
    clearInterval(S.clockTimer); S.clockTimer = setInterval(calibrateClock, 60e3);
    openEvents();
    clearInterval(S.syncTimer); S.syncTimer = setInterval(reconcile, 500);
    player.wake();
  }

  async function leave() {
    if (!confirm('Leave the watch party?')) return;
    const real = isReal();
    try { await postJson('/api/party/leave', {}); } catch (e) { /* already gone */ }
    store.sset('hs.party.tok', ''); S.token = ''; S.ended = true; stopRoom();
    gate({ title: 'You left the watch party', text: real ? '' : 'You can close this page. To come back, ask the host for the link.', home: real });
  }

  // ------------------------------------------------------------ clock calibration & live SSE sync
  // Measure server clock offset using the lowest-RTT sample across 5 quick pings (NTP min-filter), giving ~10-30 ms accuracy.
  async function calibrateClock() {
    if (S.ended) return;
    let bestRtt = Infinity; let bestOff = null;
    for (let i = 0; i < 5; i++) {
      if (S.ended) return;
      const t0 = performance.now(); const w0 = Date.now();
      try {
        const d = await call('/api/party/ping');
        const rtt = performance.now() - t0;
        const mid = w0 + rtt / 2;
        if (rtt < bestRtt) { bestRtt = rtt; bestOff = d.t - mid; }
      } catch (e) { break; }
      if (i < 4) await new Promise((r) => setTimeout(r, 120));
    }
    if (bestOff !== null) {
      // Smoothly update if we already have an estimate, or jump immediately if this measurement has lower RTT.
      S.clockOff = !Number.isFinite(S.clockRtt) || bestRtt <= S.clockRtt * 1.5 ? bestOff : S.clockOff * 0.7 + bestOff * 0.3;
      S.clockRtt = Math.min(S.clockRtt, bestRtt);
    }
  }

  let pollTimer = null;
  function schedulePoll(ms) { clearTimeout(pollTimer); pollTimer = setTimeout(poll, ms); }
  function closeEvents() {
    clearTimeout(pollTimer);
    clearTimeout(S.esRetry); S.esRetry = null;
    if (S.es) { try { S.es.close(); } catch (e) { /* */ } S.es = null; }
    S.esOpen = false;
  }
  function openEvents() {
    closeEvents();
    if (S.ended) return;
    if (typeof EventSource === 'undefined') return schedulePoll(0);
    const qs = new URLSearchParams({ since: String(chat.since()) });
    if (S.token) qs.set('pt', S.token);
    const es = new EventSource(`/api/party/events?${qs}`);
    S.es = es;
    es.onopen = () => {
      if (S.es !== es) return;
      S.esOpen = true; S.failures = 0; S.esBackoff = 0; showNote();
      schedulePoll(15000); // lightweight safety-net heartbeat only while SSE is connected
    };
    es.addEventListener('sync', (ev) => {
      if (S.es !== es || S.ended) return;
      try {
        const d = JSON.parse(ev.data);
        S.esOpen = true; S.failures = 0; S.esBackoff = 0;
        if (!Number.isFinite(S.clockRtt)) S.clockOff = d.now - Date.now();
        apply(d);
        reconcile();
      } catch (e) { /* bad frame */ }
    });
    es.addEventListener('react', (ev) => {
      if (S.es !== es || S.ended) return;
      try { chat.react(JSON.parse(ev.data)); } catch (e) { /* bad frame */ }
    });
    es.addEventListener('act', (ev) => {
      if (S.es !== es || S.ended) return;
      try { chat.acted(JSON.parse(ev.data)); } catch (e) { /* bad frame */ }
    });
    es.addEventListener('ended', (ev) => {
      if (S.es !== es || S.ended) return;
      let msg = 'The watch party has ended.';
      try { const d = JSON.parse(ev.data); if (d && d.error) msg = d.error; } catch (e) { /* */ }
      endScreen(msg);
    });
    es.onerror = () => {
      if (S.es !== es || S.ended) return;
      S.esOpen = false;
      schedulePoll(1000); // fall back to HTTP polling immediately while EventSource reconnects
      if (es.readyState === 2) {
        try { es.close(); } catch (e) { /* */ }
        S.es = null;
        S.esBackoff = Math.min(15000, (S.esBackoff || 1500) * 2);
        clearTimeout(S.esRetry);
        S.esRetry = setTimeout(() => { if (S.entered && !S.ended && !S.es) openEvents(); }, S.esBackoff);
      }
    };
    // Initial fallback poll if SSE takes >2s to open
    schedulePoll(2000);
  }
  async function poll() {
    if (S.ended) return;
    const t0 = performance.now(); const w0 = Date.now();
    try {
      const d = await call(`/api/party/state?since=${chat.since()}`);
      const rtt = performance.now() - t0;
      if (rtt <= S.clockRtt * 1.25 || !Number.isFinite(S.clockRtt)) { S.clockOff = d.now - (w0 + rtt / 2); S.clockRtt = Math.min(S.clockRtt, rtt); }
      S.failures = 0;
      apply(d);
      reconcile();
    } catch (e) {
      if (e.ended) return endScreen(e.message);
      if (e.status === 401 || e.status === 404 || e.status === 410) return endScreen('The watch party has ended.');
      S.failures += 1;
      showNote();
    }
    schedulePoll(S.esOpen ? 15000 : 1000);
  }

  function apply(d) {
    if (!d) return;
    const was = S.data && S.data.state, st = d.state;
    S.data = d;
    if (d.you.kind === 'guest') delete document.documentElement.dataset.accent; // a profile used in this browser before isn't theirs
    if ((was && was.fileId) !== (st && st.fileId)) S.fileSeq += 1;
    // If host explicitly jumped or toggled play/pause, clear seek cooldown so we snap immediately.
    else if (st && (was.playing !== st.playing || Math.abs(st.pos - (was.pos + (was.playing ? Math.max(0, (st.at - was.at) / 1000) : 0))) > 1.5)) S.lastSeekAt = 0;
    chat.update(d);
    showNote();
    if (st) return;
    if (P.fileId) player.stop({ stayFull: true });
    video.pause(); // the tap on Enter started it, empty, for iOS
    $('#tap').hidden = true;
    $('#player-title').textContent = 'Waiting room';
    $('#player-sub').textContent = `${d.host} hasn't started anything yet`;
    player.showMsg('Waiting for the host to play something…');
  }
  function showNote() {
    const text = S.failures > 2 ? 'Lost the connection to the PC. Trying again…'
      : S.data && S.data.hostAway ? 'The host has stepped away. Waiting for them to come back…' : '';
    if ($('#note').textContent !== text) $('#note').textContent = text;
    $('#note').hidden = !text;
  }

  // ------------------------------------------------------------ following the host
  const serverNow = () => Date.now() + S.clockOff;
  const posOf = (st) => st.pos + (st.playing && !S.data.hostAway ? Math.max(0, (serverNow() - st.at) / 1000) : 0);
  /** What to follow: the host, or for a moment what this user just did, so it isn't undone before the host's player got it. */
  function wanted() {
    const st = S.data && S.data.state, m = S.mine;
    if (!st || !m) return st;
    const caughtUp = st.at > m.at && st.playing === m.playing && Math.abs(posOf(st) - posOf(m)) < 1.5;
    if (st.fileId === m.fileId && Date.now() < m.until && !caughtUp) return m;
    S.mine = null;
    return st;
  }
  function doMine(action, pos) {
    const st = wanted();
    if (!st || st.fileId !== P.fileId) return;
    S.mine = { ...st, playing: action === 'seek' ? st.playing : action === 'play', pos: action === 'seek' ? pos : player.currentPosition(), at: serverNow(), until: Date.now() + 3000 };
    chat.act(action, pos);
  }
  function expected() { const st = wanted(); return st ? posOf(st) : 0; }

  /** How to play what the host plays. The server only ever answers for the party's current file, whichever was asked for. */
  async function requestPlan(_fileId, query) {
    const seq = S.fileSeq;
    S.loading = true;
    try {
      const plan = await call(`/api/party/plan?${query}`);
      if (seq === S.fileSeq) return plan;
    } catch (e) {
      if (seq === S.fileSeq) { S.retryAt = Date.now() + (e.status === 429 ? 1500 : 8000); throw e; }
    } finally { S.loading = false; }
    S.retryAt = 1; // the host moved on meanwhile: reconcile opens the new file, and this answer is never used
    return new Promise(() => {});
  }

  function play() {
    const p = video.play();
    if (p) p.catch((e) => { if (e && e.name === 'NotAllowedError') { player.showMsg(null); $('#tap').hidden = false; } });
  }
  $('#tap').onclick = () => { $('#tap').hidden = true; video.muted = false; play(); reconcile(); player.wake(); };
  video.addEventListener('playing', () => { $('#tap').hidden = true; });
  // Loading took a moment, so the host is further on by now. After the player's own jump to where the file was asked for.
  video.addEventListener('loadedmetadata', () => setTimeout(() => {
    const want = expected() - P.offset;
    if (P.gotMeta && want > 1 && (!P.hls || Math.abs(video.currentTime - want) > 2)) { try { video.currentTime = want; } catch (e) { /* */ } }
    reconcile();
  }));

  function seekTo(t) {
    if (Date.now() < S.reloadUntil) return;
    S.lastSeekAt = Date.now();
    // Before the start of a stream that only goes forward, or far past what it has made so far: a new one, not too often.
    if (!player.seekTo(t)) S.reloadUntil = Date.now() + 5000;
  }

  function reconcile() {
    if (!S.entered || S.ended || !S.data || S.loading) return;
    const st = wanted();
    if (!st) return;
    if (st.fileId !== P.fileId || (S.retryAt && Date.now() > S.retryAt)) {
      S.retryAt = 0; S.reloadUntil = 0;
      $('#tap').hidden = true;
      return void player.open(st.fileId, { start: expected(), key: st.itemKey, title: st.title, sub: st.sub });
    }
    if (!P.gotMeta || video.seeking) return;
    if (!$('#tap').hidden) return; // waiting for user tap to unlock browser autoplay with audio
    const drift = player.currentPosition() - expected(); // positive: ahead of the host
    const now = Date.now();
    if (st.playing && !S.data.hostAway) {
      if (video.paused && !video.ended) play();
      if (Math.abs(drift) > 1.5 && now - S.lastSeekAt > 2000) {
        seekTo(expected() + 0.15);
        if (video.playbackRate !== 1) video.playbackRate = 1;
      } else if (Math.abs(drift) > 0.25) {
        // Hysteresis rate nudge (0.96x or 1.04x): avoids rapid playbackRate thrashing in Chrome's media pipeline.
        const rate = drift > 0 ? 0.96 : 1.04;
        if (video.playbackRate !== rate) video.playbackRate = rate;
      } else if (Math.abs(drift) < 0.08 && video.playbackRate !== 1) {
        video.playbackRate = 1;
      }
    } else {
      if (video.playbackRate !== 1) video.playbackRate = 1;
      if (!video.paused) video.pause();
      if (Math.abs(drift) > 0.25 && now - S.lastSeekAt > 1000) seekTo(expected());
    }
  }

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && S.entered && !S.ended) {
      if (!S.es || S.es.readyState === 2) openEvents();
      schedulePoll(0);
      reconcile();
    }
  });

  boot().catch((e) => gate({ title: 'Watch Party', text: e.message, home: true }));
})();
