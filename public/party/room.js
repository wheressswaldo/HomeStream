'use strict';
// Watch Party room (guests with an invite link, and real Home Stream users who joined from the home screen).
// The host plays things in the normal app; this page follows the host's state (live SSE + polling fallback) and shows the chat.
// Server side: lib/party.js. Everything this page may ask for is limited by the token the server gave this browser.
(() => {
  const $ = (s) => document.querySelector(s);
  const video = $('#video');
  const store = {
    get: (k) => { try { return localStorage.getItem(k); } catch (e) { return null; } },
    set: (k, v) => { try { localStorage.setItem(k, v); } catch (e) { /* off */ } },
    sget: (k) => { try { return sessionStorage.getItem(k); } catch (e) { return null; } },
    sset: (k, v) => { try { sessionStorage.setItem(k, v); } catch (e) { /* off */ } },
  };
  const S = {
    token: store.sget('hs.party.tok') || '', // real users hold a token; guests hold a cookie
    since: 0, partyId: '', clockOff: 0, clockRtt: Infinity, data: null, fileId: null, plan: null, offset: 0, ready: false, loading: false, noDirect: new Set(), noWhole: new Set(), noPickAudio: new Set(),
    audio: null, audioFile: null, planGen: 0, pending: [], chatCid: 0, chatInited: false, localReacts: [],
    entered: false, ended: false, unread: 0, lastReload: 0, lastSeekAt: 0, failedFile: null, primed: false, retried: false, es: null, esOpen: false, esRetry: null, esBackoff: 0, planCtl: null, peopleSig: '', queueSig: '', lastBanner: '',
    clockTimer: null, syncTimer: null, idleTimer: null, toastTimer: null,
  };

  // Shared device playback capability detection (public/subs-core.js)
  const APPLE = HSSubs.APPLE_MEDIA;
  const CAPS = HSSubs.detectCaps();
  const capsQuery = () => HSSubs.capsQuery(CAPS);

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

  // ------------------------------------------------------------ the gate (name, tap to enter, ended)
  function gate({ title, text, name, button, home, onGo }) {
    $('#room').hidden = true; $('#gate').hidden = false;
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
    clearTimeout(S.idleTimer); S.idleTimer = null;
    S.pending = []; S.localReacts = []; S.chatInited = false;
    closeEvents();
    stopVideo();
  }

  function endScreen(text) {
    S.ended = true; stopRoom();
    gate({ title: 'Watch party over', text: text || 'The watch party has ended. Thanks for watching!', home: isReal() });
  }

  async function boot() {
    try {
      const d = await call('/api/party/state');
      S.data = d; S.since = 0;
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
    // iOS only lets a video start with sound if play() was called during a tap.
    if (!S.primed) { S.primed = true; try { video.load(); const p = video.play(); if (p) p.catch(() => {}); } catch (e) { /* */ } }
    S.entered = true;
    $('#gate').hidden = true; $('#room').hidden = false;
    syncSideA11y();
    scheduleVideoLayout();
    if (window.HSEmotes) HSEmotes.ensureLoaded(rehydrateChatEmotes);
    apply(S.data);
    calibrateClock();
    clearInterval(S.clockTimer); S.clockTimer = setInterval(calibrateClock, 60e3);
    openEvents();
    clearInterval(S.syncTimer); S.syncTimer = setInterval(reconcile, 500);
    wakeControls();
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
    const qs = new URLSearchParams({ since: String(S.since) });
    if (S.token) qs.set('pt', S.token);
    const es = new EventSource(`/api/party/events?${qs}`);
    S.es = es;
    es.onopen = () => {
      if (S.es !== es) return;
      S.esOpen = true; S.failures = 0; S.esBackoff = 0; banner('');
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
      try { onReactEvent(JSON.parse(ev.data)); } catch (e) { /* bad frame */ }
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
      const d = await call(`/api/party/state?since=${S.since}`);
      const rtt = performance.now() - t0;
      if (rtt <= S.clockRtt * 1.25 || !Number.isFinite(S.clockRtt)) { S.clockOff = d.now - (w0 + rtt / 2); S.clockRtt = Math.min(S.clockRtt, rtt); }
      S.failures = 0;
      apply(d);
      reconcile();
    } catch (e) {
      if (e.ended) return endScreen(e.message);
      if (e.status === 401 || e.status === 404 || e.status === 410) return endScreen('The watch party has ended.');
      S.failures = (S.failures || 0) + 1;
      banner(S.failures > 2 ? 'Lost the connection to the PC. Trying again…' : '');
    }
    schedulePoll(S.esOpen ? 15000 : 1000);
  }

  function apply(d) {
    if (!d) return;
    if (d.id && S.partyId && d.id !== S.partyId) {
      S.since = 0; S.pending = []; S.chatInited = false;
      const log = $('#log'); if (log) log.textContent = '';
    }
    if (d.id) S.partyId = d.id;
    const prev = S.data && S.data.state;
    S.data = d;
    // If host explicitly jumped or toggled play/pause, clear seek cooldown so we snap immediately.
    if (prev && d.state && prev.fileId === d.state.fileId && (prev.playing !== d.state.playing || Math.abs(d.state.pos - (prev.pos + (prev.playing ? Math.max(0, (d.state.at - prev.at) / 1000) : 0))) > 1.5)) {
      S.lastSeekAt = 0;
    }
    const bText = d.hostAway ? 'The host has stepped away. Waiting for them to come back…' : '';
    if (bText !== S.lastBanner) { S.lastBanner = bText; banner(bText); }
    const st = d.state;
    const nTitle = st ? st.title : 'Waiting room';
    const nSub = st ? st.sub : `${d.host} hasn't started anything yet`;
    if ($('#now-title').textContent !== nTitle) $('#now-title').textContent = nTitle;
    if ($('#now-sub').textContent !== nSub) $('#now-sub').textContent = nSub;
    const pSig = d.people.map((p) => `${p.id}:${p.name}:${p.kind}:${p.you ? 1 : 0}`).join('|');
    if (pSig !== S.peopleSig) {
      S.peopleSig = pSig;
      $('#people-n').textContent = d.people.length;
      const spn = $('#side-people-n'); if (spn) spn.textContent = d.people.length;
      renderPeople(d.people);
    }
    const qSig = JSON.stringify(d.queue);
    if (qSig !== S.queueSig) {
      S.queueSig = qSig;
      $('#queue').hidden = !d.queue.length;
      $('#queue-list').replaceChildren(...d.queue.map((q) => {
        const li = document.createElement('li'); li.textContent = `${q.title}${q.sub ? ` · ${q.sub}` : ''}${q.missing ? ' · File missing' : ''}${q.watched ? ' · ✓ Watched' : ''}${q.playing ? ' · Playing' : ''}`;
        li.className = ['missing', 'watched', 'playing'].filter((k) => q[k]).join(' '); return li;
      }));
    }
    const now = $('#queue-list .playing'); const nowId = now ? d.queue.find((q) => q.playing).id : null;
    if (!now) S.queueNow = null;
    else if ($('#queue').clientHeight && nowId !== S.queueNow) { // bring what plays into view, also when the chat is opened later
      S.queueNow = nowId;
      $('#queue').scrollTop += now.getBoundingClientRect().top - $('#queue').getBoundingClientRect().top - 40;
    }
    addChat(d.chat || []);
    if (!st) { $('#wait').hidden = false; $('#spin').hidden = true; $('#wait-text').textContent = `Waiting for ${d.host} to play something…`; if (S.fileId) stopVideo(); }
  }

  // ------------------------------------------------------------ chat (with Discord-style optimistic updates)
  const hue = (s) => { let h = 7; for (const c of String(s)) h = (h * 31 + c.charCodeAt(0)) >>> 0; return h % 360; };
  const cleanChatText = (s) => Array.from(String(s == null ? '' : s).normalize('NFC')
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, '')
    .replace(/[ \t]+/g, ' ').trim()).slice(0, 500).join('');
  const myChatId = () => ({
    name: (S.data && S.data.you && S.data.you.name) || 'You',
    kind: (S.data && S.data.you && S.data.you.kind) || 'guest',
  });
  function buildMsgRow(m) {
    const row = document.createElement('div');
    row.className = `msg ${m.kind}`;
    if (m.kind === 'system') row.textContent = m.text;
    else {
      if (m.t && window.HSEmotes) {
        const tm = document.createElement('time');
        tm.className = 'msg-time';
        tm.textContent = HSEmotes.formatTime(m.t);
        row.appendChild(tm);
      }
      if (m.kind === 'host') { const tag = document.createElement('em'); tag.textContent = 'HOST'; row.appendChild(tag); }
      const who = document.createElement('b');
      who.textContent = `${m.name}:`; who.style.color = `hsl(${hue(m.name)} 70% 72%)`;
      row.appendChild(who);
      row.appendChild(document.createTextNode(' '));
      const t = document.createElement('span');
      t.className = 'msg-txt';
      t.setAttribute('data-raw', m.text);
      if (window.HSEmotes) HSEmotes.renderText(t, m.text); else t.textContent = m.text;
      row.appendChild(t);
    }
    return row;
  }
  function rehydrateChatEmotes() {
    if (!window.HSEmotes) return;
    const log = $('#log');
    if (!log) return;
    for (const el of Array.from(log.querySelectorAll('.msg-txt[data-raw]'))) {
      HSEmotes.renderText(el, el.getAttribute('data-raw') || '');
    }
  }
  function syncPendingRows(log) {
    if (!log) return;
    const byCid = new Map();
    for (const el of Array.from(log.children)) {
      const cid = el.getAttribute && el.getAttribute('data-cid');
      if (cid) byCid.set(cid, el);
    }
    const alive = new Set();
    for (const p of S.pending) {
      const key = String(p.cid);
      alive.add(key);
      let row = byCid.get(key);
      if (!row) {
        row = buildMsgRow(p);
        row.setAttribute('data-cid', key);
        log.appendChild(row);
      }
      row.classList.toggle('pending', p.state === 'pending');
      row.classList.toggle('failed', p.state === 'failed');
      let err = row.querySelector('.msg-err');
      if (p.state === 'failed') {
        if (!err) {
          err = document.createElement('div'); err.className = 'msg-err';
          const badge = document.createElement('i'); badge.textContent = '!'; badge.setAttribute('aria-hidden', 'true'); err.appendChild(badge);
          const note = document.createElement('span'); note.className = 'msg-err-txt'; err.appendChild(note);
          const retry = document.createElement('button'); retry.type = 'button'; retry.textContent = 'Retry';
          retry.onclick = () => deliverChat(p);
          err.appendChild(retry);
          const del = document.createElement('button'); del.type = 'button'; del.textContent = 'Dismiss';
          del.onclick = () => { S.pending = S.pending.filter((x) => x !== p); syncPendingRows($('#log')); };
          err.appendChild(del);
          row.appendChild(err);
        }
        const nt = err.querySelector('.msg-err-txt');
        if (nt) nt.textContent = p.error || 'Failed to send';
      } else if (err) err.remove();
    }
    for (const [cid, el] of byCid) if (!alive.has(cid)) el.remove();
  }
  function firstPendingEl(log) {
    for (const el of log.children) if (el.getAttribute && el.getAttribute('data-cid')) return el;
    return null;
  }
  function addChat(msgs) {
    const log = $('#log');
    const near = log.scrollHeight - log.scrollTop - log.clientHeight < 80 || !log.children.length;
    const wasInited = S.chatInited;
    S.chatInited = true;
    const me = myChatId();
    for (const m of msgs) {
      if (m.id <= S.since) continue;
      S.since = m.id;
      let alreadyFloated = false;
      let pi = S.pending.findIndex((p) => p.serverId === m.id);
      if (pi < 0 && m.name === me.name && m.kind === me.kind) {
        pi = S.pending.findIndex((p) => !p.serverId && p.state === 'pending' && p.text === m.text);
      }
      if (pi >= 0) {
        alreadyFloated = !!S.pending[pi].floated;
        S.pending[pi].adopted = true;
        S.pending.splice(pi, 1);
      }
      const row = buildMsgRow(m);
      const anchor = firstPendingEl(log);
      if (anchor) log.insertBefore(row, anchor); else log.appendChild(row);
      if (wasInited && !alreadyFloated && !reactsOff() && S.entered && !S.ended && window.HSEmotes) {
        HSEmotes.spawnChatOverlay($('#react-layer'), m);
      }
      if (wasInited && !sideOpen() && m.kind !== 'system' && !(S.data && S.data.you && m.name === S.data.you.name)) { S.unread++; }
    }
    syncPendingRows(log);
    while (log.children.length > 300 && !(log.firstChild.getAttribute && log.firstChild.getAttribute('data-cid'))) log.removeChild(log.firstChild);
    if (near) log.scrollTop = log.scrollHeight;
    const u = $('#unread'); u.hidden = !S.unread;
  }
  async function deliverChat(p) {
    p.state = 'pending'; p.error = '';
    const log = $('#log');
    syncPendingRows(log);
    if (log) log.scrollTop = log.scrollHeight;
    try {
      const r = await postJson('/api/party/chat', { text: p.text });
      if (p.adopted || !S.pending.includes(p)) return;
      const id = r && r.id ? r.id : null;
      if (id && id <= S.since) {
        p.adopted = true;
        S.pending = S.pending.filter((x) => x !== p);
      } else {
        p.serverId = id;
        p.state = 'confirmed';
      }
      syncPendingRows($('#log'));
      if (!S.esOpen) schedulePoll(0);
    } catch (e) {
      if (p.adopted || !S.pending.includes(p)) return;
      if (e && (e.ended || e.status === 401 || e.status === 410)) {
        S.pending = S.pending.filter((x) => x !== p);
        syncPendingRows($('#log'));
        if (e.ended) endScreen(e.message);
        return;
      }
      p.state = 'failed';
      p.error = (e && e.message) || 'Failed to send';
      syncPendingRows($('#log'));
      const l = $('#log');
      if (l) l.scrollTop = l.scrollHeight;
    }
  }
  function renderPeople(people) {
    const w = $('#who');
    w.textContent = '';
    const head = document.createElement('div'); head.className = 'who-head';
    head.textContent = `Users in Chat · ${people.length}`;
    w.appendChild(head);
    const hosts = people.filter((p) => p.kind === 'host');
    const viewers = people.filter((p) => p.kind !== 'host');
    const addGroup = (label, list) => {
      if (!list.length) return;
      const g = document.createElement('div'); g.className = 'who-sec'; g.textContent = label; w.appendChild(g);
      for (const p of list) {
        const row = document.createElement('div'); row.className = 'who-row';
        if (p.kind === 'host') { const em = document.createElement('em'); em.textContent = 'HOST'; row.appendChild(em); }
        const nm = document.createElement('b'); nm.textContent = p.name; nm.style.color = `hsl(${hue(p.name)} 70% 72%)`; row.appendChild(nm);
        if (p.you) { const sm = document.createElement('small'); sm.textContent = 'you'; row.appendChild(sm); }
        w.appendChild(row);
      }
    };
    addGroup('Host', hosts);
    addGroup('Viewers', viewers);
  }
  const narrowMq = window.matchMedia('(max-width: 899px), (max-height: 500px) and (pointer: coarse)');
  const isNarrow = () => narrowMq.matches;
  const sideOpen = () => (isNarrow() ? document.body.classList.contains('chat-open') : !document.body.classList.contains('chat-collapsed'));
  function syncSideA11y() {
    const side = $('#side');
    if (!side) return;
    const open = sideOpen();
    side.setAttribute('aria-hidden', open ? 'false' : 'true');
    if ('inert' in side) side.inert = !open;
  }
  if (narrowMq.addEventListener) narrowMq.addEventListener('change', () => { syncSideA11y(); scheduleVideoLayout(); });
  else if (narrowMq.addListener) narrowMq.addListener(() => { syncSideA11y(); scheduleVideoLayout(); });
  function setSideOpen(open) {
    if (isNarrow()) document.body.classList.toggle('chat-open', !!open);
    else document.body.classList.toggle('chat-collapsed', !open);
    syncSideA11y();
    if (!open && inputPicker) inputPicker.close();
    scheduleVideoLayout();
    if (open) {
      S.unread = 0; $('#unread').hidden = true;
      const l = $('#log'); if (l && !l.hidden) l.scrollTop = l.scrollHeight;
    }
  }
  function togglePeoplePanel(forceOpen) {
    const w = $('#who'); const l = $('#log');
    const show = forceOpen !== undefined ? forceOpen : (!sideOpen() || w.hidden);
    w.hidden = !show;
    l.hidden = show;
    const sb = $('#side-people-btn'); if (sb) sb.classList.toggle('active', show);
    if (show) setSideOpen(true);
    else l.scrollTop = l.scrollHeight;
  }
  $('#chat-btn').onclick = () => setSideOpen(!sideOpen());
  $('#people-btn').onclick = () => togglePeoplePanel();
  const sidePbtn = $('#side-people-btn'); if (sidePbtn) sidePbtn.onclick = () => togglePeoplePanel();
  const sideClose = $('#side-close'); if (sideClose) sideClose.onclick = () => setSideOpen(false);
  const sideEl = $('#side'); if (sideEl) sideEl.addEventListener('transitionend', (e) => { if (e.target === sideEl) scheduleVideoLayout(); });
  function sendChatText(raw) {
    const text = cleanChatText(raw);
    if (!text) return;
    const w = $('#who');
    if (w && !w.hidden) togglePeoplePanel(false);
    const me = myChatId();
    const p = { cid: ++S.chatCid, t: Date.now(), name: me.name, kind: me.kind, text, state: 'pending', serverId: null, error: '', adopted: false, floated: false };
    if (window.HSEmotes) {
      HSEmotes.noteUsedFromText(text);
      if (!reactsOff() && S.entered && !S.ended) p.floated = HSEmotes.spawnChatOverlay($('#react-layer'), p);
    }
    S.pending.push(p);
    deliverChat(p);
  }
  $('#send').addEventListener('submit', (ev) => {
    ev.preventDefault();
    const input = $('#msg'); const text = cleanChatText(input.value);
    if (!text) return;
    if (inputPicker) { inputPicker.clear(); inputPicker.close(); } else input.value = '';
    sendChatText(text);
  });
  $('#leave').onclick = async () => {
    if (!confirm('Leave the watch party?')) return;
    const real = isReal();
    try { await postJson('/api/party/leave', {}); } catch (e) { /* already gone */ }
    store.sset('hs.party.tok', ''); S.token = ''; S.ended = true; stopRoom();
    gate({ title: 'You left the watch party', text: real ? '' : 'You can close this page. To come back, ask the host for the link.', home: real });
  };

  function banner(text) { const b = $('#banner'); b.textContent = text || ''; b.hidden = !text; }
  function showToast(text) {
    const el = $('#toast');
    if (!el) return;
    el.textContent = text; el.hidden = false;
    clearTimeout(S.toastTimer);
    S.toastTimer = setTimeout(() => { el.hidden = true; }, 2200);
  }

  // ------------------------------------------------------------ following the host
  const serverNow = () => Date.now() + S.clockOff;
  function expected() {
    const d = S.data; const st = d && d.state;
    if (!st) return 0;
    return st.pos + (st.playing && !d.hostAway ? Math.max(0, (serverNow() - st.at) / 1000) : 0);
  }
  const here = () => S.offset + (video.currentTime || 0);

  function stopVideo() {
    S.planGen++;
    if (S.planCtl) { S.planCtl.abort(); S.planCtl = null; }
    clearTimeout(S.watchdog); S.watchdog = null;
    // Remove tracks before resetting the video, or Chrome can leave the current subtitle line stuck on screen.
    for (const t of video.querySelectorAll('track')) t.remove();
    if (S.hls) { S.hls.destroy(); S.hls = null; }
    video.pause(); video.removeAttribute('src');
    try { video.load(); } catch (e) { /* */ }
    S.fileId = null; S.plan = null; S.ready = false; S.loading = false; S.audio = null; S.audioFile = null; resetSubs(); resetAudio();
    $('#cc-menu').hidden = true;
    $('#audio-menu').hidden = true;
    if (quickPicker) quickPicker.close();
    clearReactions();
    wakeControls();
  }

  async function loadFile(st, { start, nodirect, grow, audio, msg, force } = {}) {
    if (S.loading && !force) return;
    const gen = ++S.planGen;
    if (st.fileId !== S.audioFile) { S.audio = null; S.audioFile = st.fileId; AUD.fixed = ''; }
    if (audio != null) S.audio = audio;
    S.loading = true; S.fileId = st.fileId; S.ready = false;
    $('#wait').hidden = false; $('#spin').hidden = false; $('#wait-text').textContent = msg || 'Loading…';
    const at = start != null ? start : expected();
    const qs = new URLSearchParams({ ...capsQuery(), start: Math.floor(at) });
    if (CAN_PICK_AUDIO && !S.noPickAudio.has(st.fileId)) qs.set('pick', '1');
    if (S.audio != null) qs.set('audio', String(S.audio));
    if (nodirect || S.noDirect.has(st.fileId)) qs.set('nodirect', '1');
    if (grow || S.noWhole.has(st.fileId)) qs.set('grow', '1');
    let plan;
    try { plan = await call(`/api/party/plan?${qs}`); } catch (e) {
      if (S.planGen !== gen) return;
      S.loading = false; S.fileId = null;
      if (e.status === 401 || e.status === 410) return;
      $('#spin').hidden = true; $('#wait-text').textContent = `Couldn't play this: ${e.message}`;
      S.failedFile = st.fileId; setTimeout(() => { S.failedFile = null; }, 8000);
      return;
    }
    if (S.planGen !== gen) return;
    S.loading = false;
    if (!S.data || !S.data.state || S.data.state.fileId !== st.fileId) { S.fileId = null; return; } // the host moved on while this loaded
    attach(plan, at);
  }

  async function attach(plan, at) {
    if (S.planCtl) { S.planCtl.abort(); S.planCtl = null; }
    const ctl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    S.planCtl = ctl;
    const oncePlan = ctl ? { once: true, signal: ctl.signal } : { once: true };
    // Remove tracks before resetting the video, or Chrome can leave the current subtitle line stuck on screen.
    resetSubs();
    if (S.hls) { S.hls.destroy(); S.hls = null; }
    S.plan = plan; S.ready = false; S.gotMeta = false;
    S.offset = plan.kind === 'file' ? 0 : plan.offset || 0;
    video.removeAttribute('src');
    if (audioPlanLoaded(plan)) return; // saved audio language requires a stream with that track
    addSubtitles(plan, oncePlan);
    const seek = plan.kind === 'file' ? at : plan.seekTo || 0;
    video.addEventListener('loadedmetadata', () => {
      if (S.plan !== plan) return;
      S.gotMeta = true; S.ready = true;
      const want = expected() - S.offset;
      if (want > 1 && (!S.hls || Math.abs((video.currentTime || 0) - want) > 2)) { try { video.currentTime = want; } catch (e) { /* */ } }
      // Match app.js: settle default audio (Safari otherwise picks device OS language on direct MP4s) and subtitles.
      if (AUD.inband) {
        AUD.settleUntil = Date.now() + 1500;
        applyAudioPick();
        setTimeout(() => {
          if (S.plan !== plan || !AUD.inband || plan.directOnly || browserTrack(AUD.sel)) return;
          // Safari didn't expose this file's tracks as expected: fall back to a single-track stream.
          S.noPickAudio.add(S.fileId);
          if (S.data && S.data.state && S.data.state.fileId === S.fileId) {
            const wantTrack = AUD.tracks[AUD.sel];
            loadFile(S.data.state, { start: expected(), audio: wantTrack ? wantTrack.index : AUD.sel, force: true });
          }
        }, 1600);
      }
      SUBS.settleUntil = Date.now() + 1500;
      applyDefaultSubs();
      placeCues();
      setTimeout(() => { if (S.plan === plan) { applyAudioPick(); applyDefaultSubs(); placeCues(); } }, 700);
      $('#wait').hidden = true;
      reconcile();
    }, oncePlan);
    if (AUD.inband) video.addEventListener('playing', () => { if (S.plan === plan) applyAudioPick(); }, oncePlan);
    // Non-Apple browsers (Windows/Android Chrome) always use hls.js for HLS: Chrome's built-in HLS ignores startPosition
    // and always begins at segment 0 even when joining mid-movie.
    if (plan.kind === 'hls' && (!CAPS.nativeHls || !APPLE)) {
      try { await loadHlsJs(); } catch (e) { $('#wait-text').textContent = 'This browser needs a video helper that failed to load.'; return; }
      if (S.plan !== plan) return;
      S.hls = new window.Hls({ maxBufferLength: 60, startPosition: seek > 1 ? seek : -1 });
      S.hls.loadSource(plan.url); S.hls.attachMedia(video);
      S.hls.on(window.Hls.Events.ERROR, (_e, d) => { if (d.fatal && S.plan === plan) onError(); });
    } else { video.src = plan.url; video.load(); }
    play();
    clearTimeout(S.watchdog);
    S.watchdog = setTimeout(() => { if (S.plan === plan && video.readyState < 3 && !video.error) { $('#wait').hidden = false; $('#spin').hidden = false; $('#wait-text').textContent = 'Still loading. New downloads take a moment the first time.'; } }, 15000);
  }
  function loadHlsJs() {
    if (window.Hls) return Promise.resolve();
    return new Promise((ok, no) => { const s = document.createElement('script'); s.src = window.__hlsV ? `/party/hls.min.js?v=${window.__hlsV}` : '/party/hls.min.js'; s.onload = ok; s.onerror = () => { s.remove(); no(new Error('hls.js')); }; document.head.appendChild(s); });
  }

  function play() {
    const p = video.play();
    if (p && p.then) p.then(() => { $('#tap').hidden = true; }).catch((e) => { if (e && e.name === 'NotAllowedError') $('#tap').hidden = false; });
  }
  $('#tap').onclick = () => { $('#tap').hidden = true; video.muted = false; syncMute(); wakeControls(); play(); reconcile(); };

  function onError() {
    const st = S.data && S.data.state; const plan = S.plan;
    if (!st || !plan || S.fileId == null) return; // nothing playing, or a new stream is already being asked for
    if (plan.directOnly) {
      S.failedFile = st.fileId; $('#wait').hidden = false; $('#spin').hidden = true;
      $('#wait-text').textContent = 'This device can\'t play this file directly (direct-only mode is enabled).';
      return;
    }
    // Same fallbacks as the main app: a file the device refuses is played as a stream; a whole-title stream it refuses as a growing one.
    if (plan.kind === 'file' && !S.gotMeta && !S.noDirect.has(st.fileId)) { S.noDirect.add(st.fileId); S.fileId = null; return; }
    if (plan.whole && !S.noWhole.has(st.fileId)) { S.noWhole.add(st.fileId); S.fileId = null; return; }
    if (!S.retried) { S.retried = true; S.fileId = null; setTimeout(() => { S.retried = false; }, 20000); return; }
    S.failedFile = st.fileId; $('#wait').hidden = false; $('#spin').hidden = true; $('#wait-text').textContent = 'This device couldn\'t play the video.';
  }
  video.addEventListener('error', () => { if (video.getAttribute('src') || S.hls) onError(); });
  video.addEventListener('waiting', () => { if (S.ready) { $('#wait').hidden = false; $('#spin').hidden = false; $('#wait-text').textContent = ''; } });
  video.addEventListener('playing', () => { $('#wait').hidden = true; });
  video.addEventListener('canplay', () => { if (S.ready) $('#wait').hidden = true; });

  function seekAbs(t) {
    const rel = t - S.offset;
    const sk = video.seekable;
    const plan = S.plan;
    if (rel >= 0 && (plan.kind === 'file' || plan.whole || (sk.length && rel <= sk.end(sk.length - 1) + 1))) {
      S.lastSeekAt = Date.now();
      try { video.currentTime = rel; } catch (e) { /* */ }
      return;
    }
    // Before the start of a stream that only goes forward, or far past what it has made so far: ask for a new one from there.
    if (Date.now() - S.lastReload < 5000) return;
    S.lastReload = Date.now(); S.fileId = null; S.reloadAt = t;
  }

  function reconcile() {
    if (!S.entered || S.ended || !S.data) return;
    const st = S.data.state;
    if (!st) return;
    if (st.fileId !== S.fileId) {
      if (S.loading || S.failedFile === st.fileId) return;
      if (S.fileId) stopVideo();
      const start = S.reloadAt != null ? S.reloadAt : undefined; S.reloadAt = null;
      return void loadFile(st, { start });
    }
    if (!S.ready || S.loading || video.seeking) return;
    if (!$('#tap').hidden) return; // waiting for user tap to unlock browser autoplay with audio
    const playing = st.playing && !S.data.hostAway;
    const drift = here() - expected(); // positive: ahead of the host
    const now = Date.now();
    if (playing) {
      if (video.paused) play();
      if (Math.abs(drift) > 1.5 && now - S.lastSeekAt > 2000) {
        seekAbs(expected() + 0.15);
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
      if (Math.abs(drift) > 0.25 && now - S.lastSeekAt > 1000) seekAbs(expected());
    }
  }

  // ------------------------------------------------------------ subtitles
  // The same as the main player (public/app.js): the logic is public/subs-core.js and the looks are subs.css, shared by
  // both pages. Each viewer sets their own subtitles here (they are not part of what the host's state sends); two
  // languages at once (English on top), the same default (English, else Chinese), a pick remembered per show/movie.
  // Real users share the main app's memory (hs.subsChoice), since this page is on the same address as the app.
  const SUBS = { tracks: new Map(), scripts: new Map(), urls: [], texts: new Map(), settleUntil: 0, gen: 0, max: 2 };
  const subTracks = () => Array.from(video.textTracks).filter((t) => t.kind === 'subtitles' || t.kind === 'captions' || t.kind === 'forced');
  const subInfo = (t) => HSSubs.subInfo(t, SUBS.tracks.get(t), SUBS.scripts.get(t));
  const subsKey = () => (S.data && S.data.state && S.data.state.itemKey) || S.fileId || '';
  const subsChoices = () => HSSubs.readChoices(store);
  const planLangs = () => (S.plan ? HSSubs.subLangs((S.plan.subtitles || []).filter((s) => s.src)) : []);
  const subsList = () => subTracks().map((t) => ({ t, ...subInfo(t) }));
  const placeCues = () => HSSubs.layoutVideo(video, $('#stage'), S.plan && S.plan.bars);
  const scheduleVideoLayout = HSSubs.observeLayout(video, $('#stage'), () => S.plan && S.plan.bars);
  function liftCues(track) {
    if (!track || !track.cues) return;
    HSSubs.liftCues(track, !!(SUBS.tracks.get(track) || {}).dual, S.plan && S.plan.bars);
    placeCues();
  }
  function applyScript() {
    const showing = Array.from(video.textTracks).find((t) => t.mode === 'showing');
    HSSubs.applySubsScript(video, showing && SUBS.scripts.get(showing), showing && SUBS.tracks.get(showing));
  }
  function resetSubs() {
    for (const t of video.querySelectorAll('track')) t.remove();
    SUBS.urls.forEach((u) => URL.revokeObjectURL(u));
    SUBS.urls = []; SUBS.tracks = new Map(); SUBS.scripts = new Map(); SUBS.texts = new Map();
    SUBS.settleUntil = 0; HSSubs.applySubsScript(video, null, null);
  }
  function addTrack(s) {
    const t = document.createElement('track');
    const declared = s.dual ? null : HSSubs.scriptOfLang(s.lang, s.label);
    t.kind = 'subtitles'; t.src = s.src; t.label = s.label || s.lang || 'Subtitles'; t.srclang = declared || (s.lang || 'und').slice(0, 3);
    t.addEventListener('load', () => {
      liftCues(t.track);
      if (!s.dual) {
        const seen = HSSubs.scriptOfCues(t.track);
        if (seen) SUBS.scripts.set(t.track, seen);
        else if (SUBS.scripts.get(t.track) && !/[぀-ヿ㐀-鿿가-힯]/.test(Array.from(t.track.cues || []).slice(0, 50).map((c) => c.text).join(''))) SUBS.scripts.delete(t.track);
      }
      applyScript();
    });
    video.appendChild(t);
    SUBS.tracks.set(t.track, s);
    if (declared) SUBS.scripts.set(t.track, declared);
  }
  function applyDefaultSubs() {
    if (!S.plan) return;
    const { track } = HSSubs.pickSubs(subsList(), (subsChoices()[subsKey()] || {}).pick);
    for (const t of subTracks()) {
      if (t === track) { if (t.mode !== 'showing') t.mode = 'showing'; } else if (t.mode === 'showing') t.mode = 'disabled';
    }
  }
  function rememberSubs() {
    const key = subsKey(); const list = subTracks();
    if (!key || !S.plan || !list.length || Date.now() < SUBS.settleUntil) return;
    const on = list.find((t) => t.mode === 'showing');
    const pick = on ? (({ base, script, label, forced }) => ({ base, script, label, forced }))(subInfo(on)) : 'off';
    HSSubs.saveChoice(store, key, pick);
  }
  /** Adds the video's subtitle tracks and shows the default one (or the pick made before for this show). */
  function addSubtitles(plan, oncePlan) {
    SUBS.settleUntil = Date.now() + 60e3; // until the tracks are in (Safari may pick one itself meanwhile: see applyDefaultSubs)
    const embedded = (plan.subtitles || []).filter((s) => s.embedded);
    const sidecar = (plan.subtitles || []).filter((s) => !s.embedded);
    // The iPhone refuses a directly played file that has subtitle tracks before it has loaded.
    if (plan.kind === 'file' && APPLE && sidecar.length) {
      video.addEventListener('loadedmetadata', () => { if (S.plan === plan) sidecar.forEach(addTrack); }, oncePlan || { once: true });
    } else { sidecar.forEach(addTrack); applyDefaultSubs(); }
    renderCc();
    restoreDual(plan).catch(() => {});
    // Subtitles inside an MP4 that plays directly: Safari lists those itself, other browsers don't.
    if (embedded.length) {
      video.addEventListener('loadedmetadata', () => setTimeout(() => {
        if (S.plan !== plan) return;
        const ours = new Set(Array.from(video.querySelectorAll('track')).map((t) => t.track));
        const inband = Array.from(video.textTracks).filter((t) => !ours.has(t) && (t.kind === 'subtitles' || t.kind === 'captions')).length;
        if (inband < embedded.length) embedded.forEach(addTrack);
      }, 500), oncePlan || { once: true });
    }
  }
  ['change', 'addtrack', 'removetrack'].forEach((ev) => video.textTracks.addEventListener(ev, () => {
    if (Date.now() < SUBS.settleUntil) applyDefaultSubs(); else if (ev === 'change') rememberSubs();
    applyScript();
    const on = subTracks().find((t) => t.mode === 'showing');
    if (on && SUBS.tracks.has(on) && on.cues && on.cues.length) liftCues(on);
    renderCc();
  }));

  // two languages at once
  const subText = (src) => {
    if (!SUBS.texts.has(src)) SUBS.texts.set(src, fetch(src, { credentials: 'same-origin' }).then((r) => (r.ok ? r.text() : '')).catch(() => ''));
    return SUBS.texts.get(src);
  };
  const dualTrack = (key) => subTracks().find((t) => { const s = SUBS.tracks.get(t); return !!(s && s.dual && s.dual.join('+') === key); });
  async function ensureDual(plan, x, y) {
    const [a, b] = [x, y].sort(HSSubs.langOrder);
    const key = `${a.base}+${b.base}`;
    if (dualTrack(key)) return dualTrack(key);
    const [ta, tb] = await Promise.all([subText(a.s.src), subText(b.s.src)]);
    if (S.plan !== plan || !ta || !tb) return null;
    if (video.readyState < 1) await new Promise((ok) => video.addEventListener('loadedmetadata', ok, { once: true }));
    if (S.plan !== plan) return null;
    if (dualTrack(key)) return dualTrack(key);
    video.querySelectorAll('track').forEach((el) => {
      const s = SUBS.tracks.get(el.track);
      if (s && s.dual) {
        const oldSrc = el.getAttribute('src');
        el.track.mode = 'disabled';
        el.remove();
        if (oldSrc && oldSrc.startsWith('blob:')) {
          URL.revokeObjectURL(oldSrc);
          SUBS.urls = SUBS.urls.filter((u) => u !== oldSrc);
        }
      }
    });
    const url = HSSubs.dualUrl(a, b, ta, tb);
    SUBS.urls.push(url);
    addTrack({ src: url, lang: a.base, label: `${a.name} + ${b.name}`, dual: [a.base, b.base] });
    await new Promise((ok) => setTimeout(ok, 80)); // Chrome picks a track of its own just after one is added
    return dualTrack(key) || null;
  }
  async function restoreDual(plan) {
    const saved = (subsChoices()[subsKey()] || {}).pick;
    if (!saved || !saved.base || !saved.base.includes('+')) return;
    const langs = HSSubs.subLangs((plan.subtitles || []).filter((s) => s.src));
    const [x, y] = saved.base.split('+').map((b) => langs.find((l) => l.base === b));
    if (!x || !y) return;
    const gen = SUBS.gen;
    const t = await ensureDual(plan, x, y);
    if (!t || S.plan !== plan || SUBS.gen !== gen) return;
    showSubTrack(t);
  }
  const showSubTrack = (track) => HSSubs.showTrack(subTracks, track, () => SUBS.gen);
  const subsOn = () => { const on = subTracks().find((t) => t.mode === 'showing'); const base = on ? subInfo(on).base : ''; return base ? base.split('+') : []; };
  async function toggleSub(base) {
    if (!S.plan) return;
    let on = subsOn();
    if (base === 'off') on = [];
    else if (on.includes(base)) on = on.filter((b) => b !== base);
    else if (on.length >= SUBS.max) { S.ccNote = `Up to ${SUBS.max} subtitles at once: untick one first`; renderCc(); return; }
    else on = [...on, base];
    return setSubs(on);
  }
  /** Shows these languages (none, one or two), or one exact track. */
  async function setSubs(on, track = on.length === 1 ? HSSubs.singleOf(subsList(), on[0]) : null) {
    S.ccNote = '';
    SUBS.settleUntil = 0; const gen = ++SUBS.gen; // the viewer's own pick from here on
    if (on.length < 2) showSubTrack(track);
    else {
      const langs = planLangs(); const x = langs.find((l) => l.base === on[0]); const y = langs.find((l) => l.base === on[1]);
      const plan = S.plan;
      const t = x && y ? await ensureDual(plan, x, y) : null;
      if (S.plan !== plan || SUBS.gen !== gen) return;
      if (t) showSubTrack(t); else S.ccNote = 'Couldn’t load those subtitles';
    }
    rememberSubs();
    renderCc();
  }
  /** The C key: subtitles off, or back to what was on before. */
  async function flipSubs() {
    if (!planLangs().length) { if (S.plan) showToast('No subtitles for this video'); return; }
    if (subTracks().some((t) => t.mode === 'showing')) await setSubs([]);
    else {
      const { bases = [], track } = HSSubs.subsToRestore(subsList(), subsChoices()[subsKey()]);
      await setSubs(bases, track);
    }
    showToast(`Subtitles: ${$('#cc span').textContent}`);
  }

  // ------------------------------------------------------------ audio tracks
  // Each viewer picks their own audio track (Japanese, English, commentary, etc.). Safari switches in-band inside direct
  // MP4s (and must be told on loadedmetadata so iOS doesn't revert to the phone's OS language); Chrome/Edge/Android reload
  // a lossless single-track stream synced to the host. Real users share hs.audioChoice with the main app.
  const CAN_PICK_AUDIO = 'audioTracks' in HTMLMediaElement.prototype;
  const AUD = { tracks: [], sel: 0, inband: false, settleUntil: 0, fixed: '' };
  const amenu = $('#audio-menu');
  const audioChoices = () => HSSubs.readChoices(store, 'hs.audioChoice');
  const browserAudio = () => (CAN_PICK_AUDIO && video.audioTracks ? Array.from(video.audioTracks) : []);
  const baseLang = (code) => { try { return code ? new Intl.Locale(code).language : null; } catch (e) { return String(code).toLowerCase().split(/[-_]/)[0]; } };
  function savedAudio(list) {
    const saved = (audioChoices()[subsKey()] || {}).pick;
    if (!saved || !list || list.length < 2) return undefined;
    const same = list.filter((a) => (saved.lang ? a.lang === saved.lang : a.name === saved.name) && !!a.extra === !!saved.extra);
    const hit = same.find((a) => a.detail === saved.detail) || same[0];
    return hit ? list.indexOf(hit) : undefined;
  }
  function rememberAudio(i) {
    const a = AUD.tracks[i]; const key = subsKey();
    if (!a || !key) return;
    HSSubs.saveChoice(store, key, { lang: a.lang || null, name: a.name, detail: a.detail, extra: !!a.extra }, 'hs.audioChoice');
  }
  function browserTrack(i) {
    const list = browserAudio(); const want = AUD.tracks[i];
    if (!want || !list.length) return null;
    const agree = (t, a) => { const l = baseLang(t.language); return !l || l === 'und' || !a.lang || l === a.lang; };
    if (list.length === AUD.tracks.length && list.every((t, k) => agree(t, AUD.tracks[k]))) return list[i];
    if (!want.lang) return null;
    const nth = AUD.tracks.slice(0, i).filter((a) => a.lang === want.lang).length;
    return list.filter((t) => baseLang(t.language) === want.lang)[nth] || null;
  }
  function enableAudio(i) {
    const t = browserTrack(i);
    if (!t) return false;
    if (!t.enabled) t.enabled = true;
    for (const o of browserAudio()) if (o !== t && o.enabled) o.enabled = false;
    return true;
  }
  function applyAudioPick() {
    if (!AUD.inband || !S.plan) return;
    enableAudio(AUD.sel);
  }
  function resetAudio() {
    AUD.tracks = []; AUD.sel = 0; AUD.inband = false; AUD.settleUntil = 0; AUD.fixed = '';
    const b = $('#audio'); if (b) b.hidden = true;
    if (amenu) amenu.hidden = true;
  }
  function audioTrackText(a) {
    if (!a.detail || AUD.tracks.filter((x) => x.name === a.name).length < 2) return a.name;
    const t = `${a.name} · ${a.detail.replace(/\s*\([^)]*\)/g, '')}`;
    return t.length > 60 ? t.slice(0, 60).replace(/\s+\S*$/, '') : t;
  }
  function renderAudioBtn() {
    const b = $('#audio');
    if (!b) return;
    b.hidden = AUD.tracks.length < 2;
    const a = AUD.tracks[AUD.sel];
    const span = b.querySelector('span');
    if (span) span.textContent = a ? a.name : 'Audio';
    b.setAttribute('aria-label', a ? `Audio: ${a.name}` : 'Audio');
  }
  function renderAudioMenu() {
    amenu.textContent = '';
    const head = document.createElement('div'); head.className = 'mhead'; head.textContent = 'Audio'; amenu.appendChild(head);
    AUD.tracks.forEach((a, i) => {
      const b = document.createElement('button');
      b.type = 'button'; b.setAttribute('role', 'menuitemradio'); b.setAttribute('aria-checked', String(i === AUD.sel));
      if (a.label) b.title = a.label;
      const tick = document.createElement('span'); tick.className = 'tick'; tick.textContent = i === AUD.sel ? '\u2713' : ''; b.appendChild(tick);
      const wrap = document.createElement('span'); wrap.className = 'aname';
      wrap.appendChild(document.createTextNode(a.name));
      if (a.detail) { const sm = document.createElement('small'); sm.textContent = a.detail; wrap.appendChild(sm); }
      b.appendChild(wrap);
      b.onclick = (e) => { e.stopPropagation(); chooseAudio(i); };
      amenu.appendChild(b);
    });
  }
  function audioPlanLoaded(plan) {
    const a = plan.audio;
    AUD.tracks = a && Array.isArray(a.tracks) ? a.tracks : [];
    const selPos = a ? AUD.tracks.findIndex((t) => t.index === a.selected) : -1;
    AUD.sel = selPos >= 0 ? selPos : 0;
    AUD.inband = !!(a && a.inband) && CAN_PICK_AUDIO;
    AUD.settleUntil = Date.now() + 60e3;
    if (a) S.audio = a.selected;
    amenu.hidden = true;
    renderAudioBtn();
    if (!a || AUD.tracks.length < 2) return false;
    const want = savedAudio(AUD.tracks);
    if (want !== undefined && want !== AUD.sel && AUD.fixed !== S.fileId) {
      AUD.fixed = S.fileId;
      const track = AUD.tracks[want];
      if (AUD.inband && track && track.ok !== false) {
        AUD.sel = want; S.audio = track.index; renderAudioBtn();
      } else if (!plan.directOnly && track && S.data && S.data.state && S.data.state.fileId === S.fileId) {
        AUD.sel = want; S.audio = track.index; renderAudioBtn();
        setTimeout(() => { if (S.plan === plan && S.data && S.data.state && S.data.state.fileId === S.fileId) loadFile(S.data.state, { start: expected(), audio: track.index, force: true }); }, 0);
        return true;
      }
    }
    return false;
  }
  function chooseAudio(i) {
    amenu.hidden = true; wakeControls();
    const a = AUD.tracks[i];
    if (!a || !S.plan) return;
    rememberAudio(i);
    if (i === AUD.sel) return;
    if (AUD.inband && a.ok !== false && enableAudio(i)) {
      AUD.sel = i; S.audio = a.index; renderAudioBtn(); showToast(`Audio: ${audioTrackText(a)}`); return;
    }
    if (S.plan.directOnly) { showToast('Audio conversion is disabled in direct-only mode'); return; }
    if (!S.data || !S.data.state) return;
    AUD.sel = i; S.audio = a.index; AUD.fixed = S.fileId || ''; renderAudioBtn();
    loadFile(S.data.state, { start: expected(), audio: a.index, msg: `Switching to ${audioTrackText(a)}…`, force: true });
  }
  if (CAN_PICK_AUDIO && video.audioTracks) {
    video.audioTracks.addEventListener('addtrack', applyAudioPick);
    video.audioTracks.addEventListener('change', () => {
      if (!AUD.inband || !S.plan) return;
      if (Date.now() < AUD.settleUntil) { applyAudioPick(); return; }
      const on = browserAudio().filter((t) => t.enabled);
      if (on.length !== 1) return;
      const i = AUD.tracks.findIndex((_a, k) => browserTrack(k) === on[0]);
      if (i < 0 || i === AUD.sel) return;
      AUD.sel = i; S.audio = AUD.tracks[i].index;
      rememberAudio(i);
      renderAudioBtn();
      if (!amenu.hidden) renderAudioMenu();
    });
  }

  // ------------------------------------------------------------ floating reactions & 7TV emote picker
  const reactsOff = () => store.get('hs.party.reactOff') === '1';
  function clearReactions() { const l = $('#react-layer'); if (l) l.textContent = ''; }
  function spawnReaction(r) {
    if (!r || !r.emoji || reactsOff() || !S.entered || S.ended) return;
    const layer = $('#react-layer');
    if (!layer) return;
    while (layer.children.length >= 24) layer.removeChild(layer.firstChild);
    const el = document.createElement('div');
    el.className = `react-pop${r.kind === 'host' ? ' host' : ''}`;
    el.style.left = `${(26 + Math.random() * 48).toFixed(1)}%`;
    el.style.setProperty('--dx', `${Math.round((Math.random() - 0.5) * 76)}px`);
    const emo = document.createElement('span'); emo.className = 're'; emo.textContent = r.emoji; el.appendChild(emo);
    if (r.name) { const nm = document.createElement('span'); nm.className = 'rn'; nm.textContent = r.name; el.appendChild(nm); }
    const rm = () => { if (el.parentNode) el.remove(); };
    el.addEventListener('animationend', rm, { once: true });
    setTimeout(rm, 3500);
    layer.appendChild(el);
  }
  function onReactEvent(r) {
    if (!r || !r.emoji) return;
    const now = Date.now();
    S.localReacts = S.localReacts.filter((x) => now - x.at < 5000);
    const me = myChatId();
    if (r.name === me.name && r.kind === me.kind) {
      const i = S.localReacts.findIndex((x) => x.emoji === r.emoji);
      if (i >= 0) { S.localReacts.splice(i, 1); return; }
    }
    spawnReaction(r);
  }
  let inputPicker = null;
  let quickPicker = null;
  function syncOverlayToggles() {
    if (inputPicker) inputPicker.syncOv();
    if (quickPicker) quickPicker.syncOv();
  }
  function toggleReacts() {
    store.set('hs.party.reactOff', reactsOff() ? '' : '1');
    if (reactsOff()) clearReactions();
    syncOverlayToggles();
  }
  if (window.HSEmotes) {
    inputPicker = HSEmotes.attachInput({
      form: $('#send'), input: $('#msg'),
      isOverlayOff: reactsOff, onToggleOverlay: toggleReacts,
    });
    quickPicker = HSEmotes.attachQuickPicker({
      hostEl: $('#stage'),
      onSendEmote: (tok) => { sendChatText(tok); wakeControls(); },
      isOverlayOff: reactsOff, onToggleOverlay: toggleReacts, onClose: wakeControls,
    });
  }

  // ------------------------------------------------------------ controls (a viewer can't pause or seek: the host runs the show)
  const ICON_VOL = '<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true"><path fill="currentColor" d="M3 9.5v5h3.6l4.4 4.1V5.4L6.6 9.5z"/><path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" d="M14.5 9a4.2 4.2 0 0 1 0 6M17.2 6.4a8 8 0 0 1 0 11.2"/></svg>';
  const ICON_MUTE = '<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true"><path fill="currentColor" d="M3 9.5v5h3.6l4.4 4.1V5.4L6.6 9.5z"/><path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" d="M15 9l6 6M21 9l-6 6"/></svg>';
  const ICON_FS = '<svg viewBox="0 0 24 24" width="19" height="19" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" d="M4 9V5h4M20 9V5h-4M4 15v4h4M20 15v4h-4"/></svg>';
  const ICON_FS_EXIT = '<svg viewBox="0 0 24 24" width="19" height="19" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" d="M8 4v4H4M16 4v4h4M8 20v-4H4M16 20v-4h4"/></svg>';
  const menu = $('#cc-menu');
  const quickOpen = () => !!(quickPicker && quickPicker.isOpen());
  function wakeControls() {
    const stage = $('#stage');
    if (!stage) return;
    stage.classList.remove('idle');
    clearTimeout(S.idleTimer);
    S.idleTimer = setTimeout(() => {
      const focused = document.activeElement && document.activeElement.closest && document.activeElement.closest('#controls');
      if (!video.paused && $('#wait').hidden && $('#tap').hidden && menu.hidden && amenu.hidden && !quickOpen() && !focused) stage.classList.add('idle');
    }, 3000);
  }
  ['pointermove', 'touchstart', 'keydown', 'focusin'].forEach((ev) => $('#stage').addEventListener(ev, wakeControls, { passive: true }));
  ['play', 'pause', 'loadedmetadata'].forEach((ev) => video.addEventListener(ev, wakeControls));

  function renderCc() {
    const langs = planLangs(); const on = subsOn(); const full = on.length >= SUBS.max;
    const cc = $('#cc');
    cc.hidden = !langs.length;
    const names = on.map((x) => (langs.find((l) => l.base === x) || { name: x }).name);
    const label = names.length ? names.join(' + ') : 'Off';
    const span = cc.querySelector('span');
    if (span) span.textContent = label;
    cc.setAttribute('aria-label', `Subtitles: ${label}`);
    menu.textContent = '';
    const head = document.createElement('div'); head.className = 'mhead'; head.textContent = `Subtitles · up to ${SUBS.max}`; menu.appendChild(head);
    const add = (labelText, checked, base, dim, box) => {
      const b = document.createElement('button'); b.type = 'button'; b.setAttribute('role', box ? 'menuitemcheckbox' : 'menuitemradio'); b.setAttribute('aria-checked', String(checked));
      if (dim) b.setAttribute('aria-disabled', 'true');
      const k = document.createElement('span'); k.className = box ? `box${checked ? ' on' : ''}` : 'tick'; k.textContent = checked ? '\u2713' : ''; b.appendChild(k);
      const n = document.createElement('span'); n.textContent = labelText; b.appendChild(n);
      b.onclick = (e) => { e.stopPropagation(); toggleSub(base); };
      menu.appendChild(b);
    };
    add('Off', !on.length, 'off', false, false);
    for (const l of langs) { const c = on.includes(l.base); add(l.name, c, l.base, full && !c, true); }
    if (S.ccNote) { const n = document.createElement('div'); n.className = 'mnote'; n.textContent = S.ccNote; menu.appendChild(n); }
  }
  function syncMute() {
    const b = $('#mute');
    b.innerHTML = video.muted ? ICON_MUTE : ICON_VOL;
    b.setAttribute('aria-label', video.muted ? 'Unmute' : 'Mute');
    b.setAttribute('aria-pressed', String(video.muted));
  }
  function syncFs() {
    const fs = !!(document.fullscreenElement || document.webkitFullscreenElement);
    const b = $('#fs');
    b.innerHTML = fs ? ICON_FS_EXIT : ICON_FS;
    b.setAttribute('aria-label', fs ? 'Exit full screen' : 'Full screen');
  }
  function toggleFs() {
    const stage = $('#stage');
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    else if (stage.requestFullscreen) stage.requestFullscreen().catch(() => {});
    else if (video.webkitEnterFullscreen) video.webkitEnterFullscreen(); // iPhone: the video's own full screen (no chat there)
  }
  $('#react-btn').onclick = (e) => { e.stopPropagation(); menu.hidden = true; amenu.hidden = true; if (quickPicker) quickPicker.toggle(); wakeControls(); };
  $('#audio').onclick = (e) => { e.stopPropagation(); menu.hidden = true; if (quickPicker) quickPicker.close(); if (amenu.hidden) { renderAudioMenu(); amenu.hidden = false; } else amenu.hidden = true; wakeControls(); };
  $('#cc').onclick = (e) => { e.stopPropagation(); if (quickPicker) quickPicker.close(); amenu.hidden = true; S.ccNote = ''; renderCc(); menu.hidden = !menu.hidden; wakeControls(); };
  document.addEventListener('click', (e) => {
    if (!menu.hidden && !e.target.closest('#cc-menu,#cc')) { menu.hidden = true; wakeControls(); }
    if (!amenu.hidden && !e.target.closest('#audio-menu,#audio')) { amenu.hidden = true; wakeControls(); }
  });
  $('#mute').onclick = () => { video.muted = !video.muted; syncMute(); wakeControls(); };
  $('#fs').onclick = () => { toggleFs(); wakeControls(); };
  ['fullscreenchange', 'webkitfullscreenchange'].forEach((ev) => document.addEventListener(ev, () => { syncFs(); wakeControls(); }));
  document.addEventListener('keydown', (e) => {
    if (!S.entered || S.ended) return;
    if (e.key === 'Escape' && (!menu.hidden || !amenu.hidden || quickOpen())) { menu.hidden = true; amenu.hidden = true; if (quickPicker) quickPicker.close(); wakeControls(); return; }
    if (e.target && (/^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName) || e.target.isContentEditable)) return;
    if (e.ctrlKey || e.metaKey || e.altKey) return; // the browser's own shortcuts (Ctrl+F)
    const volume = { ArrowUp: 1, ArrowDown: -1 }[e.key];
    if (volume && !e.target.closest('#log')) { e.preventDefault(); showToast(HSSubs.stepVolume(video, volume)); syncMute(); wakeControls(); } // in the chat they scroll
    if (e.repeat) return; // held down: only volume repeats
    if (e.key === 'm' || e.key === 'M') { video.muted = !video.muted; syncMute(); wakeControls(); }
    else if (e.key === 'c' || e.key === 'C') { flipSubs(); wakeControls(); }
    else if (e.key === 'f' || e.key === 'F') { toggleFs(); wakeControls(); }
  });
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && S.entered && !S.ended) {
      if (!S.es || S.es.readyState === 2) openEvents();
      schedulePoll(0);
      reconcile();
    }
  });

  boot().catch((e) => gate({ title: 'Watch Party', text: e.message, home: true }));
})();
