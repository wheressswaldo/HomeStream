/* Home Stream TV app: built from tools/tv/src/tv.js by tools/tv/build.js. Edit the source, not this file. */
"use strict";
(() => {
/*
 * Home Stream for Samsung TVs (Tizen 4.0+ / Chromium 56 web engine, played with Samsung's AVPlay).
 * The app installed on the TV (tools/tv/app) only loads this file and tv.css from the PC, so changes here reach the
 * TV the next time the app opens, without reinstalling. Built into public/tv/tv.js by tools/tv/build.js (esbuild,
 * target chrome56); public/tv/index.html runs the same screens in a desktop browser for testing.
 * Server side: lib/tv.js (what the TV is sent, converted streams), the playback rules in server.js playPlan.
 */

// ------------------------------------------------------------------ basics
// SERVER: where the app's requests go. At home that's the PC; outside it's https://<name>.duckdns.org:8443/t/<sign-in>,
// and video/subtitle addresses the server hands out (/m/<key>/...) belong to the bare outside address (ORIGIN).
const SERVER = String(window.HS_SERVER || '').replace(/\/$/, '');
const ORIGIN = String(window.HS_ORIGIN || SERVER).replace(/\/$/, '');
const abs = (u) => (u && u.charAt(0) === '/' ? (u.indexOf('/m/') === 0 ? ORIGIN : SERVER) + u : u);
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => Array.prototype.slice.call(el.querySelectorAll(s));
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const pad2 = (n) => (n < 10 ? '0' : '') + n;
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const TIZEN = typeof window.tizen !== 'undefined';
const HAS_AVPLAY = !!(window.webapis && window.webapis.avplay);

const store = {
  get(k, d) { try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch (e) { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) { /* full */ } },
};

let profile = '';
function scoped(path) {
  return profile && /^\/api\/(library|item|progress)\b/.test(path) ? path + '?profile=' + encodeURIComponent(profile) : path;
}
function api(path, options) {
  return fetch(SERVER + scoped(path), Object.assign({ cache: 'no-store' }, options)).then((r) => r.json().catch(() => ({})).then((b) => {
    // Outside the home: the sign-in ended (password changed or account removed). Back to the sign-in screen.
    if (r.status === 401 && b.login && window.HS_SIGN_IN_AGAIN) window.HS_SIGN_IN_AGAIN();
    if (!r.ok) throw new Error(b.error || `${r.status} ${r.statusText}`);
    return b;
  }));
}
// text/plain keeps these simple requests (no pre-flight); the server reads the JSON body either way.
function post(path, data) {
  return fetch(SERVER + scoped(path), { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: JSON.stringify(data) }).catch(() => {});
}
function clog(event, extra) {
  post('/api/clientlog', Object.assign({ event, app: 'tv', fileId: P.fileId || null }, extra || {}));
}

// What the TV plays as it is (Samsung 2018: HEVC Main10 incl. HDR10, MKV, AC-3/E-AC-3, Opus; no AV1, DTS, TrueHD).
// pick: AVPlay switches between a file's audio tracks itself. Override for tests: localStorage hs.tv.caps.
const CAPS = HAS_AVPLAY
  ? Object.assign({ tv: 1, hevc: 1, av1: 0, eac3: 1, ac3: 1, flac: 0, opus: 1, mkv: 1, pick: 1 }, store.get('hs.tv.caps', {}))
  : Object.assign({ hevc: 0, av1: 0, eac3: 0, ac3: 0, flac: 0 }, store.get('hs.tv.caps', {}));
const capsQuery = () => Object.keys(CAPS).map((k) => `${k}=${encodeURIComponent(CAPS[k])}`).join('&');

const fmtClock = (s) => {
  s = Math.max(0, Math.floor(s || 0));
  const h = Math.floor(s / 3600); const m = Math.floor((s % 3600) / 60); const x = s % 60;
  return h ? `${h}:${pad2(m)}:${pad2(x)}` : `${m}:${pad2(x)}`;
};
const fmtRuntime = (min) => (!min ? '' : min >= 60 ? `${Math.floor(min / 60)}h${min % 60 ? ` ${min % 60}m` : ''}` : `${min}m`);
const fmtLeft = (s) => { const m = Math.max(1, Math.round(s / 60)); return m >= 60 ? `${Math.floor(m / 60)}h ${m % 60}m left` : `${m}m left`; };

const ICON = {
  play: '<svg viewBox="0 0 24 24"><path d="M7 4.5v15l13-7.5z"/></svg>',
  pause: '<svg viewBox="0 0 24 24"><path d="M6 4h4.5v16H6zM13.5 4H18v16h-4.5z"/></svg>',
  back10: '<svg viewBox="0 0 24 24"><path d="M12 5V1.5L7 6l5 4.5V7a6 6 0 1 1-6 6H4a8 8 0 1 0 8-8z"/><text x="12" y="16.3" font-size="6.5" text-anchor="middle" font-family="sans-serif" font-weight="700">10</text></svg>',
  fwd10: '<svg viewBox="0 0 24 24"><path d="M12 5V1.5L17 6l-5 4.5V7a6 6 0 1 0 6 6h2a8 8 0 1 1-8-8z"/><text x="12" y="16.3" font-size="6.5" text-anchor="middle" font-family="sans-serif" font-weight="700">10</text></svg>',
  subs: '<svg viewBox="0 0 24 24"><path d="M3 5h18v14H3zm2 2v10h14V7zm2 6h4v2H7zm6 0h4v2h-4zm-6-3h10v2H7z"/></svg>',
  audio: '<svg viewBox="0 0 24 24"><path d="M3 9v6h4l5 5V4L7 9zm13.5 3A4.5 4.5 0 0 0 14 8v8a4.5 4.5 0 0 0 2.5-4zM14 3.2v2.1a7 7 0 0 1 0 13.4v2.1a9 9 0 0 0 0-17.6z"/></svg>',
  next: '<svg viewBox="0 0 24 24"><path d="M5 5v14l10-7zm11 0h3v14h-3z"/></svg>',
  restart: '<svg viewBox="0 0 24 24"><path d="M12 5V1.5L7 6l5 4.5V7a6 6 0 1 1-6 6H4a8 8 0 1 0 8-8z"/></svg>',
  search: '<svg viewBox="0 0 24 24"><path d="M10 3a7 7 0 0 1 5.6 11.2l5.1 5.1-1.4 1.4-5.1-5.1A7 7 0 1 1 10 3zm0 2a5 5 0 1 0 0 10 5 5 0 0 0 0-10z"/></svg>',
  check: '<svg viewBox="0 0 24 24"><path d="M9 16.2 4.8 12l-1.4 1.4L9 19 21 7l-1.4-1.4z"/></svg>',
  close: '<svg viewBox="0 0 24 24"><path d="M18.3 5.71 12 12l6.3 6.29-1.41 1.42L10.59 13.4 4.3 19.71 2.89 18.3 9.17 12 2.89 5.71 4.3 4.29 10.59 10.6l6.3-6.3z"/></svg>',
};


// ------------------------------------------------------------------ remote keys
const K = {
  LEFT: 37, UP: 38, RIGHT: 39, DOWN: 40, ENTER: 13, BACK: 10009, ESC: 27, BACKSPACE: 8,
  PLAYPAUSE: 10252, PLAY: 415, PAUSE: 19, STOP: 413, FF: 417, RW: 412, PREV: 10232, NEXT: 10233,
  RED: 403, GREEN: 404, YELLOW: 405, BLUE: 406, INFO: 457, CAPTION: 10221,
};
function registerKeys() {
  if (!TIZEN || !tizen.tvinputdevice) return;
  const names = ['MediaPlayPause', 'MediaPlay', 'MediaPause', 'MediaStop', 'MediaFastForward', 'MediaRewind',
    'MediaTrackPrevious', 'MediaTrackNext', 'ColorF0Red', 'ColorF1Green', 'ColorF2Yellow', 'ColorF3Blue', 'Info', 'Caption'];
  for (const n of names) { try { tizen.tvinputdevice.registerKey(n); } catch (e) { /* key not on this TV */ } }
}

// ------------------------------------------------------------------ app state
const state = { lib: null, byKey: {}, tab: 'home', screen: 'home', stack: [], item: null, season: null, stale: false };
const P = { fileId: null }; // the player (see "player" below)

// ------------------------------------------------------------------ focus and spatial navigation
// A screen is made of rows (.nav-row), each a list of focusable items (.fx). Up/Down moves between rows, Left/Right
// within a row. Rows marked data-keep remember their own position (like Netflix's rows); others go to the item
// nearest to the one left behind (grids, button rows).
let focused = null;
function visibleRows(root) {
  return $$('.nav-row', root).filter((r) => r.offsetParent !== null && $$('.fx', r).length);
}
function setFocus(el, opts) {
  if (!el) return;
  if (focused && focused !== el) focused.classList.remove('focused');
  focused = el;
  el.classList.add('focused');
  const row = el.closest('.nav-row');
  if (row) {
    const items = $$('.fx', row);
    row._idx = items.indexOf(el);
    scrollRowTo(row, el, opts);
    scrollPageTo(row, opts);
  }
  if (el._onFocus) el._onFocus(el);
}
function moveFocus(dir) {
  const root = currentRoot();
  if (!focused || !root.contains(focused) || focused.offsetParent === null) { focusFirst(root); return; }
  const row = focused.closest('.nav-row');
  const items = $$('.fx', row);
  const i = items.indexOf(focused);
  if (dir === 'left' || dir === 'right') {
    const j = i + (dir === 'left' ? -1 : 1);
    if (j >= 0 && j < items.length) setFocus(items[j]);
    else if (row._edge) row._edge(dir);
    return;
  }
  const rows = visibleRows(root);
  const r = rows.indexOf(row) + (dir === 'up' ? -1 : 1);
  if (r < 0 || r >= rows.length) return;
  const target = rows[r];
  const list = $$('.fx', target);
  let pick;
  if (target.hasAttribute('data-keep') && target._idx != null) pick = list[clamp(target._idx, 0, list.length - 1)];
  else {
    const a = focused.getBoundingClientRect(); const cx = a.left + a.width / 2;
    let best = Infinity;
    for (const el of list) {
      const b = el.getBoundingClientRect(); const d = Math.abs(b.left + b.width / 2 - cx);
      if (d < best) { best = d; pick = el; }
    }
  }
  setFocus(pick);
}
function focusFirst(root) {
  const rows = visibleRows(root);
  if (rows.length) setFocus($$('.fx', rows[0])[rows[0]._idx || 0] || $('.fx', rows[0]));
}
function currentRoot() {
  if (P.open) return P.panelOpen ? $('#panel') : P.upNext ? $('#upnext') : $('#osd');
  if (state.screen === 'search') {
    const right = $('#screen-search .sr-right');
    return focused && right && right.contains(focused) ? right : $('#screen-search .sr-left');
  }
  return $(`#screen-${state.screen}`);
}

// Horizontal rows scroll so the focused card stays near the left edge (Netflix style); vertical lists so the
// focused row sits at its anchor line.
function slide(el, prop, value) {
  el.style.transform = prop === 'x' ? `translate3d(${-value}px,0,0)` : `translate3d(0,${-value}px,0)`;
}
function scrollRowTo(row, el) {
  const track = $('.track', row);
  if (!track || !track.contains(el)) return;
  const view = track.parentNode.clientWidth;
  const max = Math.max(0, track.scrollWidth - view);
  const pad = Number(row.getAttribute('data-pad') || 0);
  const x = clamp(el.offsetLeft - pad, 0, max);
  if (track._x !== x) { track._x = x; slide(track, 'x', x); }
}
function scrollPageTo(row) {
  const inner = row.closest('.vinner');
  if (!inner) return;
  const view = inner.parentNode.clientHeight;
  const anchor = Number(inner.getAttribute('data-anchor') || 0);
  const top = row.offsetTop; // .vinner is the rows' offsetParent (position: relative)
  const max = Math.max(0, inner.scrollHeight - view);
  const y = clamp(top - anchor, 0, max);
  if (inner._y !== y) { inner._y = y; slide(inner, 'y', y); }
}

// ------------------------------------------------------------------ screens
function show(screen) {
  state.screen = screen;
  for (const el of $$('.screen')) el.classList.toggle('active', el.id === `screen-${screen}`);
}
function go(screen, render) {
  state.stack.push({ screen: state.screen, focus: focused, tab: state.tab, item: state.item });
  show(screen);
  render();
}
function back() {
  const prev = state.stack.pop();
  if (!prev) { exitApp(); return; }
  state.tab = prev.tab; state.item = prev.item;
  show(prev.screen);
  if (prev.screen === 'home' && state.stale) { refreshLibrary(true); return; }
  if (prev.focus && document.body.contains(prev.focus)) setFocus(prev.focus); else focusFirst(currentRoot());
}
function exitApp() {
  try { tizen.application.getCurrentApplication().exit(); } catch (e) { /* not on a TV */ }
}

function toast(msg, ms) {
  const t = $('#toast');
  t.textContent = msg; t.classList.add('on');
  clearTimeout(t._h); t._h = setTimeout(() => t.classList.remove('on'), ms || 3500);
}

// ------------------------------------------------------------------ library
// The installed part of the app (tools/tv/app/boot.js, v4+) tries these addresses first when it opens, so a new PC
// address or outside address reaches every TV that has opened the app once at home since. Nothing changes outside.
function learnAddresses(me) {
  try {
    if (!me || !me.home) return;
    const ok = (a) => /^https?:\/\/[A-Za-z0-9.-]+(:\d{1,5})?$/.test(a);
    if (ok(SERVER)) localStorage.setItem('hs.homes', JSON.stringify([SERVER]));
    const link = me.sharing && me.sharing.link;
    if (link && ok(link)) localStorage.setItem('hs.outsides', JSON.stringify([link]));
  } catch (e) { /* storage full or off */ }
}

function loadLibrary() {
  return Promise.all([api('/api/library'), api('/api/party/info').catch(() => ({}))]).then((res) => {
    const lib = res[0]; const pr = res[1];
    if (profile && (!lib.me || profile !== lib.me.profile)) {
      location.reload();
      throw new Error('Profile no longer available.');
    }
    learnAddresses(lib.me);
    PT.info = (pr && pr.party) || null;
    state.lib = lib; state.byKey = {};
    for (const it of lib.items) {
      const t = normText(it.title);
      it._s = { t, w: t ? t.split(' ') : [], sq: squash(t), g: (it.genres || []).map(normText) };
      state.byKey[it.key] = it;
    }
    state.stale = false;
    return lib;
  });
}
function refreshLibrary(keepFocus) {
  const before = focused && focused.getAttribute('data-id');
  const rowTitle = focused && focused.closest('.row') && focused.closest('.row').getAttribute('data-title');
  return loadLibrary().then(() => {
    renderHome();
    if (keepFocus && before) {
      const row = $$('#screen-home .row').filter((r) => r.getAttribute('data-title') === rowTitle)[0];
      const el = row && $$('.fx', row).filter((x) => x.getAttribute('data-id') === before)[0];
      if (el) { setFocus(el); return; }
    }
  }).catch((e) => { if (!state.lib) showFatal(e); });
}

const TABS = [['home', 'Home'], ['movie', 'Movies'], ['show', 'TV Shows'], ['anime', 'Anime']];
const progressBar = (pos, dur) => (pos > 0 && dur > 0 ? `<div class="bar"><i style="width:${clamp((pos / dur) * 100, 2, 100).toFixed(1)}%"></i></div>` : '');
const titleSort = (a, b) => String(a.title).replace(/^(the|a|an)\s+/i, '').localeCompare(String(b.title).replace(/^(the|a|an)\s+/i, ''));

// `entry` (MCU rows): one season of a series, with that season's poster and a "Season 2" label when it has several.
function posterCard(it, entry) {
  const e = entry || {};
  const poster = e.poster || it.poster;
  const img = poster ? `<img src="${esc(abs(poster))}" alt="">` : `<div class="noart"><span>${esc(it.title)}</span></div>`;
  const b = it.badges || {};
  const tag = b.res === '4K' || b.res === '8K' ? `<span class="tag">${esc(b.res)}${b.hdr ? ` ${esc(b.hdr === 'DV' ? 'HDR' : b.hdr)}` : ''}</span>` : '';
  const season = e.season != null ? ` data-season="${e.season}"` : '';
  const id = e.season != null ? `${it.key}#${e.season}` : it.key;
  return `<div class="card poster fx" data-key="${esc(it.key)}" data-id="${esc(id)}"${season}>${img}${tag}${e.label ? `<span class="season-tag">${esc(e.label)}</span>` : ''}</div>`;
}
function continueCard(it) {
  const r = it.resume;
  const art = it.backdrop ? `<img src="${esc(abs(it.backdrop))}" alt="">` : it.poster ? `<img class="contain" src="${esc(abs(it.poster))}" alt="">` : '';
  return `<div class="card wide fx" data-key="${esc(it.key)}" data-id="${esc(it.key)}" data-play="1">${art}
    <div class="wide-label"><b>${esc(it.title)}</b>${r.label ? `<span>${esc(r.label)}</span>` : ''}</div>${progressBar(r.position, r.duration)}</div>`;
}
// `entries` (MCU rows) stand in for `items`: [{ key, season, label, poster }]; `group` ("MCU") goes before the title.
function rowHtml(title, items, kind, entries, group) {
  const list = entries ? entries.filter((e) => state.byKey[e.key]) : items;
  if (!list.length) return '';
  const cards = entries ? list.map((e) => posterCard(state.byKey[e.key], e)).join('')
    : items.map((it) => (kind === 'continue' ? continueCard(it) : posterCard(it))).join('');
  return `<div class="row nav-row ${kind === 'continue' ? 'row-wide' : ''}" data-keep data-title="${esc(title)}">
    <div class="row-title">${group ? `<span class="row-group">${esc(group)}</span>` : ''}${esc(title)}</div><div class="track-view"><div class="track">${cards}</div></div></div>`;
}
function gridHtml(title, items) {
  const per = 7; let html = `<div class="grid-title">${esc(title)}</div>`;
  for (let i = 0; i < items.length; i += per) {
    html += `<div class="grid-row nav-row" data-title="${esc(title)} ${i}">${items.slice(i, i + per).map(posterCard).join('')}</div>`;
  }
  return html;
}

function preferenceSuffix() {
  const me = state.lib && state.lib.me;
  const id = profile || (me && me.remote && me.role !== 'owner' ? me.user : '');
  return id ? '.' + id : '';
}
function viewer() {
  const me = state.lib && state.lib.me;
  return ((me && me.profiles) || []).find(p => p.id === profile) || {};
}
function wireBrokenPosters(container) {
  const imgs = $$('.card.poster img', container);
  for (let i = 0; i < imgs.length; i++) {
    const img = imgs[i];
    const swap = () => {
      const card = img.parentNode;
      if (!card || !img.parentNode) return;
      const it = state.byKey[card.getAttribute('data-key')];
      const d = document.createElement('div');
      d.className = 'noart';
      const sp = document.createElement('span');
      sp.textContent = (it && it.title) || '';
      d.appendChild(sp);
      card.replaceChild(d, img);
    };
    if (img.complete && img.naturalWidth === 0) swap();
    else img.onerror = swap;
  }
}
function renderHome() {
  const lib = state.lib; if (!lib) return;
  const root = $('#screen-home');
  const people = (lib.me && lib.me.profiles) || [];
  const active = people.find(p => p.id === profile);
  const tabs = `<div class="tab tab-search fx" data-search="1">${ICON.search}<span>Search</span></div>` +
    TABS.map(([k, label]) => `<div class="tab fx${state.tab === k ? ' current' : ''}" data-tab="${k}">${label}</div>`).join('');
  let body = '';
  const items = lib.items;
  if (state.tab === 'home') {
    body += rowHtml('My List', (viewer().titles || []).map(k => state.byKey[k]).filter(Boolean), 'saved');
    body += partyRowHtml(); // right above Continue Watching
    for (const r of lib.rows) if (!r.group) body += rowHtml(r.title, r.keys.map((k) => state.byKey[k]).filter(Boolean), r.kind); // the MCU tab's own rows stay in that tab
  } else {
    const label = TABS.filter((t) => t[0] === state.tab)[0][1];
    const mine = items.filter((x) => x.category === state.tab);
    const cont = mine.filter((x) => x.resume).sort((a, b) => b.resume.updatedAt - a.resume.updatedAt);
    body += rowHtml('Continue Watching', cont, 'continue');
    for (const r of lib.rows) if ((r.kind === 'acclaimed' || r.kind === 'animated') && r.category === state.tab) body += rowHtml(r.title, r.keys.map((k) => state.byKey[k]).filter(Boolean), r.kind);
    body += gridHtml(`All ${label} A–Z`, mine.slice().sort(titleSort));
  }
  if (!items.length) body = '<div class="empty">Nothing here yet. Add movies and shows to the Media folder on your PC.</div>';
  root.innerHTML = `
    <div class="billboard"><div class="bb-img"></div><div class="bb-shade"></div>
      <div class="bb-info"><div class="bb-logo"></div><div class="bb-meta"></div><div class="bb-overview"></div></div></div>
    <div class="topbar"><div class="brand">HOME<b>STREAM</b></div><div class="tabs nav-row">${tabs}${active ? '<div class="tab tab-profile fx" data-people><img src="' + esc(abs('/' + (active.avatar || 'fox') + '.svg')) + '" alt="' + esc(active.name) + '"></div>' : ''}</div></div>
    <div class="vview home-rows"><div class="vinner" data-anchor="0">${body}</div></div>`;
  wireBrokenPosters(root);
  for (const t of $$('.tab', root)) {
    t._onFocus = () => setBillboard(null);
    if (t.hasAttribute('data-people')) {
      t._enter = () => location.reload();
      continue;
    }
    t._enter = t.hasAttribute('data-search') ? openSearch
      : () => { state.tab = t.getAttribute('data-tab'); renderHome(); focusFirstContent(); };
  }
  for (const c of $$('.card', root)) {
    if (c.hasAttribute('data-party')) { c._onFocus = () => setBillboard(null); c._enter = partyEnter; continue; }
    const it = state.byKey[c.getAttribute('data-key')];
    c._onFocus = () => setBillboard(it);
    const season = c.hasAttribute('data-season') ? Number(c.getAttribute('data-season')) : null;
    c._enter = () => (c.getAttribute('data-play') && it.resume ? playResume(it) : openDetails(it, season));
  }
  if (state.screen === 'home') focusFirstContent();
}
function focusFirstContent() {
  const rows = visibleRows($('#screen-home'));
  const first = rows[1] || rows[0];
  if (first) setFocus($$('.fx', first)[first._idx || 0]);
  else setBillboard(null);
}

let bbTimer = null;
function setBillboard(it) {
  clearTimeout(bbTimer);
  bbTimer = setTimeout(() => {
    const root = $('#screen-home');
    if (!it) {
      // nothing focused: the newest title with a picture
      it = (state.lib.items.filter((x) => x.backdrop).sort((a, b) => b.addedAt - a.addedAt))[0];
      if (!it) return;
    }
    const img = $('.bb-img', root); const src = it.backdrop ? abs(it.backdrop) : '';
    if (img._src !== src) {
      img._src = src;
      img.classList.remove('on');
      if (src) { const im = new Image(); im.onload = () => { if (img._src === src) { img.style.backgroundImage = `url("${src}")`; img.classList.add('on'); } }; im.src = src; }
    }
    $('.bb-logo', root).innerHTML = it.logo ? `<img src="${esc(abs(it.logo))}" alt="">` : `<div class="bb-title">${esc(it.title)}</div>`;
    $('.bb-meta', root).innerHTML = metaLine(it);
    $('.bb-overview', root).textContent = it.overview || '';
  }, 120);
}
function metaLine(it) {
  const parts = [];
  if (it.resume && it.resume.label) parts.push(`<span class="hl">${esc(it.resume.label)}</span>`);
  if (it.year) parts.push(esc(it.year));
  if (it.certification) parts.push(`<span class="cert">${esc(it.certification)}</span>`);
  if (it.type === 'movie' && it.runtime) parts.push(esc(fmtRuntime(it.runtime)));
  if (it.type === 'show' && it.seasonCount) parts.push(`${it.seasonCount} Season${it.seasonCount > 1 ? 's' : ''}`);
  if (it.score) parts.push(`★ ${esc(it.score)}`);
  const b = it.badges || {};
  const badges = [b.res && b.res !== 'SD' ? b.res : null, b.hdr ? (b.hdr === 'DV' ? 'Dolby Vision' : b.hdr) : null, b.atmos ? 'Atmos' : b.audio].filter(Boolean)
    .map((x) => `<span class="badge">${esc(x)}</span>`).join('');
  return parts.join('<i class="dot">·</i>') + (badges ? `<span class="badges">${badges}</span>` : '');
}

// ------------------------------------------------------------------ details
// `season`: the season to show first (a season card in the MCU rows), else the one you're watching, else the first.
function openDetails(it, season) {
  go('details', () => {
    const root = $('#screen-details');
    root.innerHTML = `<div class="dt-bg" style="${it.backdrop ? `background-image:url('${esc(abs(it.backdrop))}')` : ''}"></div><div class="dt-shade"></div><div class="dt-loading">Loading…</div>`;
    api(`/api/item/${encodeURIComponent(it.key)}`).then((full) => {
      if (state.screen !== 'details') return;
      state.item = full;
      renderDetails(full, season);
    }).catch((e) => { $('.dt-loading', root).textContent = `Couldn't load this title: ${e.message}`; });
  });
}
function allEpisodes(item) {
  const out = [];
  for (const s of item.seasons || []) for (const e of s.episodes) out.push(e);
  return out;
}
function renderDetails(item, keepSeason) {
  const root = $('#screen-details');
  const isShow = item.type === 'show';
  const r = item.resume;
  let playLabel = 'Play'; let playSub = '';
  if (r && r.position > 0) { playLabel = 'Resume'; playSub = r.label ? r.label : fmtLeft((r.duration || 0) - r.position); }
  else if (r && r.next) { playLabel = 'Play'; playSub = r.label.replace(/^Next: /, ''); }
  else if (isShow) { const first = firstEpisode(item); if (first) playSub = `S${first.season}:E${first.episode}`; }
  const buttons = [`<div class="btn primary fx" data-act="play">${ICON.play}<span>${playLabel}${playSub ? ` <small>${esc(playSub)}</small>` : ''}</span></div>`];
  if (r && r.position > 0) buttons.push(`<div class="btn fx" data-act="restart">${ICON.restart}<span>${isShow ? 'Play episode from start' : 'Start over'}</span></div>`);
  const saved = (viewer().titles || []).indexOf(item.key) >= 0;
  buttons.push('<div class="btn fx" data-act="save"><span>' + (saved ? 'Remove from My List' : '+ My List') + '</span></div>');
  if (r) buttons.push(`<div class="btn fx" data-act="clear-cw">${ICON.close}<span>Remove from Continue Watching</span></div>`);
  const movieSeen = !isShow && (item.files || []).some(epSeen);
  if (!isShow) buttons.push(`<div class="btn fx" data-act="watched">${ICON.check}<span>${movieSeen ? 'Mark not watched' : 'Mark watched'}</span></div>`);
  const file = !isShow && item.files && item.files[0];
  const audioNames = file && file.audio && file.audio.length > 1 ? uniq(file.audio.filter((a) => !a.extra).map((a) => a.name)).join(', ') : '';
  root.innerHTML = `
    <div class="dt-bg" style="${item.backdrop ? `background-image:url('${esc(abs(item.backdrop))}')` : ''}"></div><div class="dt-shade"></div>
    <div class="dt-info">
      <div class="dt-logo">${item.logo ? `<img src="${esc(abs(item.logo))}" alt="">` : `<div class="dt-title">${esc(item.title)}</div>`}</div>
      <div class="dt-meta">${metaLine(Object.assign({}, item, { resume: null }))}</div>
      ${item.genres && item.genres.length ? `<div class="dt-genres">${esc(item.genres.slice(0, 4).join(' · '))}</div>` : ''}
      <div class="dt-overview">${esc(item.overview || item.tagline || '')}</div>
      ${audioNames ? `<div class="dt-genres">Audio: ${esc(audioNames)}</div>` : ''}
      <div class="btn-row nav-row">${buttons.join('')}</div>
    </div>
    ${isShow ? `<div class="seasons nav-row" data-keep><div class="track-view"><div class="track">${(item.seasons || []).map((s) => `<div class="pill fx" data-season="${s.number}">${esc(s.name)}</div>`).join('')}</div></div></div>
      <div class="episodes nav-row" data-keep data-pad="0"><div class="track-view"><div class="track"></div></div></div>
      <div class="ep-info"><div class="ep-title"></div><div class="ep-overview"></div></div>
      <div class="marks nav-row" data-keep><div class="pill fx" data-mark="one"></div><div class="pill fx" data-mark="all"></div></div>` : ''}`;
  for (const b of $$('.btn', root)) {
    b._enter = () => {
      const act = b.getAttribute('data-act');
      if (act === 'play') playResume(item);
      if (act === 'restart') { const f = resumeFile(item); if (f) startPlayback(item, f, 0); }
      if (act === 'save') {
        api('/api/profiles', { method: 'POST', headers: { 'Content-Type': /\/t\//.test(SERVER) ? 'text/plain' : 'application/json' },
          body: JSON.stringify({ action: 'saveTitle', key: item.key, id: profile, saved: !saved }) }).then(result => {
          viewer().titles = result.titles;
          state.stale = true;
          renderDetails(item, state.season);
        }).catch(e => toast(e.message, 2500));
      }
      if (act === 'watched') {
        markWatched(item, item.files.map((f) => f.id), !movieSeen, () => setFocus($('[data-act="watched"]', root)));
      }
      if (act === 'clear-cw') {
        post('/api/progress', { clear: true, itemKey: item.key }).then(() => {
          state.stale = true;
          item.resume = null;
          if (state.byKey[item.key]) state.byKey[item.key].resume = null;
          toast('Removed from Continue Watching', 2000);
          renderDetails(item, state.season);
        });
      }
    };
  }
  if (isShow) {
    const seasons = item.seasons || [];
    const want = keepSeason != null ? keepSeason : (resumeFile(item) || firstEpisode(item) || {}).season;
    const pills = $$('.seasons .pill', root);
    for (const p of pills) {
      const n = Number(p.getAttribute('data-season'));
      p._onFocus = () => { if (state.season !== n) showSeason(item, n); };
      p._enter = () => { const row = $('.episodes', root); const first = $('.fx', row); if (first) setFocus(first); };
    }
    const si = Math.max(0, seasons.map((s) => s.number).indexOf(want));
    $('.seasons', root)._idx = si;
    showSeason(item, seasons[si] ? seasons[si].number : null);
  }
  setFocus($('.btn', root));
}
// Watched or not, without playing it. The pills under the episodes act on the episode you came from, or on its whole season.
const epSeen = (e) => !!(e.progress && e.progress.finished);
let marking = false;
function markWatched(item, fileIds, watched, then) {
  if (marking) return;
  marking = true;
  api('/api/progress', { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: JSON.stringify({ fileIds, watched }) })
    .then(() => api(`/api/item/${encodeURIComponent(item.key)}`)).then((full) => {
      marking = false;
      state.stale = true;
      if (state.screen !== 'details' || !state.item || state.item.key !== item.key || P.open) return;
      state.item = full;
      renderDetails(full, state.season);
      then();
      toast(watched ? 'Marked as watched' : 'Marked as not watched', 2000);
    }).catch((e) => { marking = false; toast(e.message, 2500); });
}
/** Set up the two pills for a season. Returns what names the first one after the episode in focus. */
function wireMarks(item, s) {
  const root = $('#screen-details');
  const row = $('.episodes', root);
  const one = $('[data-mark="one"]', root);
  const all = $('[data-mark="all"]', root);
  const allSeen = s.episodes.every(epSeen);
  // the page is drawn again with the new marks: stay on the same episode and the same pill
  const mark = (ids, watched, which) => {
    const at = row._idx || 0;
    markWatched(item, ids, watched, () => {
      const r = $('.episodes', root);
      const c = $$('.card', r)[at];
      if (c) { r._idx = at; scrollRowTo(r, c); c._onFocus(); }
      setFocus($(`[data-mark="${which}"]`, root));
    });
  };
  all.textContent = allSeen ? 'Mark season not watched' : 'Mark season watched';
  one._enter = () => { const e = s.episodes[row._idx || 0]; mark([e.id], !epSeen(e), 'one'); };
  all._enter = () => mark(s.episodes.map((e) => e.id), !allSeen, 'all');
  return (e) => { one.textContent = `Mark ${e.season === 0 ? 'special' : `E${e.episode}`} ${epSeen(e) ? 'not watched' : 'watched'}`; };
}
function uniq(a) { const s = []; for (const x of a) if (s.indexOf(x) < 0) s.push(x); return s; }
function firstEpisode(item) {
  const eps = allEpisodes(item);
  return eps.filter((e) => e.season > 0)[0] || eps[0];
}
function resumeFile(item) {
  if (item.type === 'movie') return item.files && item.files[0];
  const r = item.resume; const eps = allEpisodes(item);
  if (r) { const hit = eps.filter((e) => e.id === r.fileId)[0]; if (hit) return hit; }
  return firstEpisode(item);
}
function showSeason(item, n) {
  const root = $('#screen-details');
  state.season = n;
  for (const p of $$('.seasons .pill', root)) p.classList.toggle('current', Number(p.getAttribute('data-season')) === n);
  const s = (item.seasons || []).filter((x) => x.number === n)[0];
  const row = $('.episodes', root); const track = $('.track', row);
  if (!s) { track.innerHTML = ''; return; }
  track.innerHTML = s.episodes.map((e) => {
    const p = e.progress; const pos = p && !p.finished ? p.position : 0;
    return `<div class="card ep fx" data-id="${esc(e.id)}"><div class="ep-img">${e.still ? `<img src="${esc(abs(e.still))}" alt="">` : ''}${p && p.finished ? `<span class="seen">${ICON.check}</span>` : ''}${progressBar(pos, e.duration)}</div>
      <div class="ep-label"><b>${e.season === 0 ? 'Special' : e.episode}. </b>${esc(e.title || `Episode ${e.episode}`)}</div><div class="ep-dur">${esc(fmtRuntime(Math.round((e.duration || 0) / 60)))}</div></div>`;
  }).join('');
  track._x = 0; slide(track, 'x', 0);
  const cards = $$('.card', track);
  const nameMark = wireMarks(item, s);
  cards.forEach((c, i) => {
    const e = s.episodes[i];
    c._onFocus = () => {
      nameMark(e);
      $('.ep-title', root).textContent = `${e.season === 0 ? 'Special' : `S${e.season}:E${e.episode}`} · ${e.title || `Episode ${e.episode}`}`;
      $('.ep-overview', root).textContent = e.overview || '';
    };
    c._enter = () => { const p = e.progress; startPlayback(item, e, p && !p.finished && p.position > 30 ? p.position : 0); };
  });
  // start on the episode to resume, else the first
  const r = item.resume;
  const at = r ? s.episodes.map((e) => e.id).indexOf(r.fileId) : -1;
  row._idx = at >= 0 ? at : 0;
  if (cards[row._idx]) { const c = cards[row._idx]; scrollRowTo(row, c); c._onFocus(); }
}

function playResume(it) {
  const go2 = (item) => {
    const f = resumeFile(item);
    if (!f) { toast('Nothing to play.'); return; }
    const r = item.resume;
    startPlayback(item, f, r && r.fileId === f.id && r.position > 0 ? r.position : 0);
  };
  if (it.seasons || it.files) go2(it);
  else api(`/api/item/${encodeURIComponent(it.key)}`).then((full) => { state.item = full; go2(full); }).catch((e) => toast(`Couldn't play: ${e.message}`));
}

// ------------------------------------------------------------------ Watch Party
// "Active Watch Party" above Continue Watching (Kong, Dec 15 2026). OK on it joins: the TV then plays whatever the host
// plays, in sync, with no chat (a TV just gets the stream). The remote's play, pause and seek work for the whole party.
// Back from the picture leaves. Server: lib/party.js.
// Added to this file only: the installed TV app loads it from the PC, so no reinstall is needed.
const PT = { me: '', hold: 0, info: null, shown: undefined, token: '', following: false, joining: false, timer: null, es: null, esOpen: false, lastEsTry: 0, sync: null, lastSeek: 0, loading: false, lastTry: 0 };
function loadParty() {
  return api('/api/party/info').then((r) => {
    PT.info = r.party || null;
    if (state.lib && state.screen === 'home' && state.tab === 'home' && !P.open && partySig() !== PT.shown) rerenderKeep(); // the row on screen is out of date
  }).catch(() => {});
}
const partySig = () => { const i = PT.info; return JSON.stringify([i && i.id, i && i.title, i && i.hasContent, PT.following]); };
function rerenderKeep() {
  const before = focused && focused.getAttribute('data-id');
  const rowTitle = focused && focused.closest('.row') && focused.closest('.row').getAttribute('data-title');
  renderHome();
  if (before) {
    const row = $$('#screen-home .row').filter((r) => r.getAttribute('data-title') === rowTitle)[0];
    const el = row && $$('.fx', row).filter((x) => x.getAttribute('data-id') === before)[0];
    if (el) setFocus(el);
  }
}
function partyRowHtml() {
  const i = PT.info;
  PT.shown = partySig();
  if (!i) return '';
  const art = i.art ? `<img src="${esc(abs(i.art))}" alt="">` : '';
  const hint = PT.following ? 'Joined: press OK to leave' : 'Press OK to join';
  return `<div class="row nav-row row-wide" data-keep data-title="Active Watch Party"><div class="row-title">Active Watch Party</div><div class="track-view"><div class="track">
    <div class="card wide fx" data-party="1" data-id="party">${art}<div class="wide-label"><b>${esc(i.hasContent ? i.title : 'Waiting room')}</b><span>Hosted by ${esc(i.host)} · ${esc(hint)}</span></div></div></div></div></div>`;
}
function partyEnter() {
  if (PT.following) { partyLeave(); toast('Left the watch party.'); rerenderKeep(); return; }
  if (!PT.info || PT.joining) return;
  PT.joining = true;
  fetch(SERVER + '/api/party/enter', { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: JSON.stringify({ name: 'TV', app: 'tv' }) })
    .then((r) => r.json().catch(() => ({})).then((b) => { if (!r.ok) throw new Error(b.error || 'Could not join'); return b; }))
    .then((b) => {
      PT.joining = false;
      PT.token = b.token; PT.following = true; PT.sync = null; PT.hold = 0; PT.lastSeek = 0; PT.chatSeq = null;
      loadTvEmotes();
      toast('Joined the watch party. The TV plays what the host plays.', 5000);
      rerenderKeep();
      partyOpenEvents();
      clearInterval(PT.timer);
      PT.timer = setInterval(() => {
        if (!PT.following) return;
        if ((!PT.es || PT.es.readyState === 2) && Date.now() - PT.lastEsTry > 6000) partyOpenEvents();
        if (!PT.esOpen) partyTick(); else partyCheckDrift();
      }, 2000);
      partyTick();
    }).catch((e) => { PT.joining = false; toast(`Couldn't join: ${e.message}`, 5000); });
}
function partyCloseEvents() {
  if (PT.es) { try { PT.es.close(); } catch (e) { /* */ } PT.es = null; }
  PT.esOpen = false;
}
function partyOpenEvents() {
  partyCloseEvents();
  if (!PT.following || !PT.token || typeof EventSource === 'undefined') return;
  PT.lastEsTry = Date.now();
  try {
    const es = new EventSource(`${SERVER}/api/party/events?since=2000000000&pt=${encodeURIComponent(PT.token)}`);
    PT.es = es;
    es.onopen = () => { if (PT.es === es) PT.esOpen = true; };
    es.addEventListener('sync', (ev) => {
      if (PT.es !== es || !PT.following) return;
      try { PT.esOpen = true; partyApplySync(JSON.parse(ev.data), 0); } catch (e) { /* */ }
    });
    es.addEventListener('react', (ev) => {
      if (PT.es !== es || !PT.following) return;
      try { spawnTvReaction(JSON.parse(ev.data)); } catch (e) { /* */ }
    });
    es.addEventListener('act', (ev) => {
      if (PT.es !== es || !PT.following || !P.open) return;
      try {
        const d = JSON.parse(ev.data);
        if (d.by === PT.me || d.fileId !== P.fileId) return;
        toast(`${d.name} ${d.action === 'seek' ? `skipped to ${fmtClock(d.pos)}` : d.action === 'play' ? 'resumed' : 'paused'}`, 1500);
      } catch (e) { /* */ }
    });
    es.addEventListener('ended', (ev) => {
      if (PT.es !== es || !PT.following) return;
      let msg = '';
      try { const d = JSON.parse(ev.data); if (d && d.error) msg = d.error; } catch (e) { /* */ }
      partyEnded(msg);
    });
    es.onerror = () => {
      if (PT.es !== es) return;
      PT.esOpen = false;
      if (es.readyState === 2) { try { es.close(); } catch (e) { /* */ } PT.es = null; }
    };
  } catch (e) { PT.esOpen = false; }
}
function partyLeave() {
  if (!PT.following) return;
  PT.following = false; clearInterval(PT.timer); partyCloseEvents();
  post(`/api/party/leave?pt=${encodeURIComponent(PT.token)}`, {});
  PT.token = ''; PT.sync = null;
}
function partyEnded(msg) {
  PT.following = false; clearInterval(PT.timer); partyCloseEvents(); PT.token = ''; PT.sync = null;
  toast(msg || 'The watch party ended.', 5000);
  if (P.open) closePlayer(true);
  loadParty();
}
const partyWant = () => {
  const y = PT.sync; if (!y || !y.st) return 0;
  return y.base + (y.playing ? Math.max(0, (Date.now() - y.at) / 1000) : 0);
};
/** This TV played, paused or jumped: the host's player does the same. Until it has, the TV keeps to its own (PT.hold). */
function partyAct(action, pos) {
  if (!PT.following || !PT.sync || !PT.sync.st || PT.sync.st.fileId !== P.fileId) return;
  const now = Date.now(), token = PT.token;
  PT.sync = { st: PT.sync.st, playing: action === 'seek' ? PT.sync.playing : action === 'play', at: now, base: action === 'seek' ? pos : currentPos() };
  PT.hold = now + 4000; PT.lastSeek = now;
  setTimeout(() => { if (PT.hold && Date.now() >= PT.hold) partyTick(); }, 4100); // the host never followed: back to where they are
  const failed = (msg) => { if (PT.token === token) { PT.hold = 0; PT.lastSeek = 0; toast(msg, 3000); partyTick(); } };
  fetch(`${SERVER}/api/party/control?pt=${encodeURIComponent(token)}`, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: JSON.stringify({ action, pos, fileId: P.fileId }) })
    .then((r) => { if (!r.ok) return r.json().catch(() => ({})).then((b) => failed(b.error || 'Could not reach the host')); })
    .catch(() => failed('Could not reach the PC'));
}
function partyApplySync(b, halfRttMs) {
  if (!PT.following || !b) return;
  if (b.you) PT.me = b.you.id;
  const prev = PT.sync && PT.sync.st;
  const st = b.state;
  const playing = !!(st && st.playing && !b.hostAway);
  // Clear seek cooldown immediately when host jumps or toggles play/pause so TV snaps right away.
  if (prev && st && prev.fileId === st.fileId) {
    const prevExp = prev.pos + (prev.playing ? Math.max(0, (st.at - prev.at) / 1000) : 0);
    if (prev.playing !== st.playing || Math.abs(st.pos - prevExp) > 1.2) PT.lastSeek = 0;
  }
  const at = Date.now() - (halfRttMs || 0);
  const base = st ? st.pos + (playing ? Math.max(0, b.now - st.at) / 1000 : 0) : 0;
  const own = Date.now() < PT.hold && prev && st && prev.fileId === st.fileId
    && (playing !== PT.sync.playing || Math.abs(base + (playing ? (Date.now() - at) / 1000 : 0) - partyWant()) > 2);
  if (!own) { PT.hold = 0; PT.sync = { st, playing, at, base }; } // else the host's player hasn't done what this TV just did
  const wasSeq = PT.chatSeq;
  if (b.chatSeq != null) PT.chatSeq = Math.max(PT.chatSeq || 0, b.chatSeq);
  if (b.chat && b.chat.length) {
    for (let i = 0; i < b.chat.length; i++) {
      const m = b.chat[i];
      if (wasSeq != null && m.id <= wasSeq) continue;
      if (m.id > (PT.chatSeq || 0)) PT.chatSeq = m.id;
      spawnTvChatOverlay(m);
    }
  }
  if (!st) { if (P.open) closePlayer(true); return; } // the host stopped: back to the home screen, still joined
  const want = partyWant();
  if (!P.open || P.fileId !== st.fileId) { partyStart(st, want); return; }
  partyCheckDrift();
}
function partyCheckDrift() {
  if (!PT.following || !PT.sync || !P.ready || P.failed || seekState.target != null) return;
  const playing = PT.sync.playing;
  const want = partyWant();
  if (playing && ENGINE.paused()) { ENGINE.play(); renderControls(); }
  if (!playing && !ENGINE.paused()) { ENGINE.pause(); renderControls(); }
  const drift = currentPos() - want;
  const isFile = P.plan && P.plan.kind === 'file';
  const tol = playing ? (isFile ? 1.2 : 2.5) : 0.5;
  const cooldown = isFile ? 4500 : 8000;
  if (Math.abs(drift) > tol && Date.now() - PT.lastSeek > cooldown) {
    PT.lastSeek = Date.now();
    // Compensate for AVPlay seek (~0.45s) or MPEG-TS stream startup (~1.8s) so TV lands right on the host.
    const lead = playing ? (isFile ? 0.45 : 1.8) : 0;
    nudgeSeekTo(Math.max(0, want + lead), true);
  }
}
function partyTick() {
  if (!PT.following) return;
  const t0 = Date.now();
  const since = PT.chatSeq != null ? PT.chatSeq : 2000000000;
  fetch(`${SERVER}/api/party/state?since=${since}&pt=${encodeURIComponent(PT.token)}`, { cache: 'no-store' })
    .then((r) => r.json().catch(() => ({})).then((b) => ({ r, b })))
    .then(({ r, b }) => {
      if (!PT.following) return;
      if (!r.ok) { if (r.status === 401 || r.status === 404 || r.status === 410) partyEnded(b.error); return; }
      const halfRtt = Math.min(2000, Math.max(0, (Date.now() - t0) / 2));
      partyApplySync(b, halfRtt);
    }).catch(() => {});
}
function partyStart(st, want) {
  if (PT.loading || Date.now() - PT.lastTry < 6000) return;
  PT.loading = true; PT.lastTry = Date.now();
  const have = state.byKey[st.itemKey];
  (have && (have.seasons || have.files) ? Promise.resolve(have) : api(`/api/item/${encodeURIComponent(st.itemKey)}`)).then((item) => {
    const files = item.type === 'show' ? allEpisodes(item) : (item.files || []);
    const file = files.filter((f) => f.id === st.fileId)[0];
    if (!file) throw new Error('This title isn\'t on the PC');
    // Start slightly ahead if playing so prepareAsync/stream startup lands right on the host instead of 2-3s behind.
    const lead = PT.sync && PT.sync.playing ? 1.5 : 0;
    if (PT.following) startPlayback(item, file, Math.max(0, partyWant() + lead));
  }).catch((e) => toast(`Couldn't start the watch party's video: ${e.message}`, 5000)).then(() => { PT.loading = false; });
}
setInterval(() => { if (state.lib && state.screen === 'home' && !P.open && !PT.following) loadParty(); }, 20000);

// ------------------------------------------------------------------ video engines
// AVPlay on the TV. The picture is drawn on a video plane behind the web page, so the page is see-through while
// playing. In a desktop browser (testing) a <video> element stands in.
const AV = {
  name: 'avplay',
  el: null,
  init() {
    if (this.el) return;
    this.el = document.createElement('object');
    this.el.type = 'application/avplayer';
    this.el.id = 'av-player';
    $('#screen-player').insertBefore(this.el, $('#screen-player').firstChild);
  },
  open(url, cb) {
    this.init();
    const av = webapis.avplay;
    this.close();
    av.open(url);
    av.setListener({
      onbufferingstart: () => cb.buffering(true),
      onbufferingprogress: () => {},
      onbufferingcomplete: () => cb.buffering(false),
      oncurrentplaytime: (ms) => cb.time(ms / 1000),
      onstreamcompleted: () => cb.end(),
      onevent: (type, data) => {
        if (type === 'PLAYER_MSG_RESOLUTION_CHANGED') { layoutSubs(); return; }
        clog('avplay-event', { type: String(type), data: String(data).slice(0, 200) });
      },
      onerror: (e) => cb.error(String(e)),
      onsubtitlechange: () => {},
      ondrmevent: () => {},
    });
    const k = 1920 / (window.innerWidth || 1920);
    av.setDisplayRect(0, 0, Math.round(1920 / k), Math.round(1080 / k));
    try { av.setDisplayMethod('PLAYER_DISPLAY_MODE_LETTER_BOX'); } catch (e) { /* older firmware */ }
    av.prepareAsync(() => cb.ready(), (e) => cb.error(`prepare ${e}`));
  },
  play() { try { webapis.avplay.play(); } catch (e) { clog('avplay-play-failed', { e: String(e) }); } },
  pause() { try { webapis.avplay.pause(); } catch (e) { /* not playing */ } },
  state() { try { return webapis.avplay.getState(); } catch (e) { return 'NONE'; } },
  paused() { return this.state() === 'PAUSED'; },
  time() { try { return webapis.avplay.getCurrentTime() / 1000; } catch (e) { return 0; } },
  seek(sec, done) {
    try { webapis.avplay.seekTo(Math.max(0, Math.round(sec * 1000)), () => done && done(true), () => done && done(false)); } catch (e) { if (done) done(false); }
  },
  audioTracks() {
    try { return webapis.avplay.getTotalTrackInfo().filter((t) => t.type === 'AUDIO').map((t) => ({ index: t.index, info: parseJson(t.extra_info) })); } catch (e) { return []; }
  },
  currentAudio() {
    try { const s = webapis.avplay.getCurrentStreamInfo().filter((t) => t.type === 'AUDIO')[0]; return s ? s.index : null; } catch (e) { return null; }
  },
  selectAudio(index) { webapis.avplay.setSelectTrack('AUDIO', index); },
  videoSize() {
    try {
      const s = webapis.avplay.getCurrentStreamInfo().filter((t) => t.type === 'VIDEO')[0];
      const info = s ? parseJson(s.extra_info) : {};
      const w = Number(info.Width || info.width || 0);
      const h = Number(info.Height || info.height || 0);
      return w && h ? { w, h } : null;
    } catch (e) { return null; }
  },
  close() { try { webapis.avplay.stop(); } catch (e) { /* idle */ } try { webapis.avplay.close(); } catch (e) { /* none */ } },
};
function parseJson(s) { try { return typeof s === 'string' ? JSON.parse(s) : s || {}; } catch (e) { return {}; } }

const H5 = {
  name: 'html5',
  el: null, hls: null,
  init() {
    if (this.el) return;
    this.el = document.createElement('video');
    this.el.id = 'h5-player';
    $('#screen-player').insertBefore(this.el, $('#screen-player').firstChild);
  },
  open(url, cb, kind) {
    this.init();
    this.close();
    const v = this.el;
    const on = (ev, f) => { v.addEventListener(ev, f); this._off.push(() => v.removeEventListener(ev, f)); };
    this._off = [];
    on('waiting', () => cb.buffering(true));
    on('playing', () => cb.buffering(false));
    on('timeupdate', () => cb.time(v.currentTime));
    on('ended', () => cb.end());
    on('error', () => cb.error(v.error ? `media error ${v.error.code}` : 'error'));
    let readyOnce = false;
    on('loadedmetadata', () => { if (!readyOnce) { readyOnce = true; cb.ready(); } });
    if (kind === 'hls' && window.Hls && window.Hls.isSupported()) {
      this.hls = new window.Hls();
      this.hls.loadSource(url); this.hls.attachMedia(v);
    } else v.src = url;
  },
  play() { const p = this.el.play(); if (p && p.catch) p.catch(() => {}); },
  pause() { this.el.pause(); },
  paused() { return this.el.paused; },
  time() { return this.el.currentTime; },
  seek(sec, done) { this.el.currentTime = sec; if (done) done(true); },
  audioTracks() { return []; },
  currentAudio() { return null; },
  selectAudio() {},
  videoSize() {
    const v = this.el;
    return v && v.videoWidth && v.videoHeight ? { w: v.videoWidth, h: v.videoHeight } : null;
  },
  close() {
    if (!this.el) return;
    for (const f of this._off || []) f();
    if (this.hls) { this.hls.destroy(); this.hls = null; }
    this.el.removeAttribute('src'); try { this.el.load(); } catch (e) { /* */ }
  },
};
const ENGINE = HAS_AVPLAY ? AV : H5;

// ------------------------------------------------------------------ player
// P: item (show or movie), file (episode or movie file), plan (from /api/play), offset (where a converted stream
// starts in the file), cues (subtitles), and what's on screen.
function startPlayback(item, file, startSec, opts) {
  opts = opts || {};
  closePanel(); hideUpNext(); hideSkipBtn(); clearTvReactions();
  P.skipDismissed = {}; P.skipActive = null;
  clearTimeout(seekState.timer); seekState.target = null; seekState.presses = 0; // a jump still waiting belonged to the last video
  if (!P.open) {
    state.stack.push({ screen: state.screen, focus: focused, tab: state.tab, item: state.item });
    P.open = true;
    document.documentElement.classList.add('playing');
    document.body.classList.add('playing');
    show('player');
    screenSaver(false);
  }
  Object.assign(P, {
    item, file, fileId: file.id, plan: null, offset: 0, duration: file.duration || 0, pos: startSec || 0,
    ready: false, ended: false, retried: opts.retried || 0, nodirect: !!opts.nodirect, sid: null,
  });
  if (opts.audio == null) {
    const saved = savedAudio(file.audio);
    if (saved != null) opts.audio = saved;
  }
  P.audioWanted = opts.audio;
  $('#osd .osd-title').innerHTML = playerTitle(item, file);
  renderControls();
  showOsd(true);
  setSpinner(true);
  setSubText('');
  requestPlan(startSec || 0, opts.audio, !!opts.nodirect);
}
function playerTitle(item, file) {
  if (item.type === 'show') {
    return `<b>${esc(item.title)}</b><span>${file.season === 0 ? 'Special' : `S${file.season}:E${file.episode}`}${file.title ? ` · ${esc(file.title)}` : ''}</span>`;
  }
  return `<b>${esc(item.title)}</b>`;
}
function requestPlan(startSec, audioIdx, nodirect) {
  const token = (P.token = (P.token || 0) + 1);
  P.ready = false;
  clearInterval(ticker);
  stopStream();
  let qs = `${capsQuery()}&start=${Math.floor(startSec)}`;
  if (audioIdx != null) qs += `&audio=${audioIdx}`;
  if (nodirect) qs += '&nodirect=1';
  if (PT.following) qs += '&party=1'; // a watch party's picture is 1080p at most
  setSpinner(true);
  api(`/api/play/${encodeURIComponent(P.fileId)}?${qs}`).then((plan) => {
    if (token !== P.token || !P.open) return;
    P.plan = plan;
    P.offset = plan.kind === 'file' ? 0 : plan.offset || 0;
    P.duration = plan.duration || P.duration;
    P.audioIdx = plan.audioIdx;
    const m = /\/live\/([^/]+)\//.exec(plan.url || ''); // outside the home it starts with /m/<key>
    P.sid = m ? m[1] : null;
    P.seekAfterReady = plan.kind === 'file' && startSec > 1 ? startSec : 0;
    P.pos = Math.max(startSec, P.offset);
    clog('plan', { kind: plan.kind, mode: plan.mode, sent: plan.sent, start: Math.floor(startSec), engine: ENGINE.name });
    loadSubtitles(plan.subtitles || []);
    renderControls();
    openEngine(abs(plan.url), token);
  }).catch((e) => {
    if (token !== P.token) return;
    playerError(`Couldn't start this video.`, e.message);
  });
}
function openEngine(url, token) {
  P.ready = false;
  P.audioApplied = false;
  const finishReady = () => {
    if (token !== P.token) return;
    setSpinner(false);
    applyInbandAudio();
    layoutSubs();
    renderControls();
  };
  const cb = {
    ready: () => {
      if (token !== P.token) return;
      P.ready = true;
      ENGINE.play();
      if (PT.following && PT.sync && P.plan && P.plan.kind === 'file') {
        // Compute fresh live host time right when AVPlay finishes preparing so startup buffering adds 0s lag.
        const liveT = Math.max(0, partyWant() + (PT.sync.playing ? 0.45 : 0));
        P.seekAfterReady = 0;
        if (!PT.sync.playing) ENGINE.pause();
        if (liveT > 1) {
          ENGINE.seek(liveT, finishReady);
        } else finishReady();
      } else if (PT.following && PT.sync && !PT.sync.playing) {
        ENGINE.pause();
        finishReady();
      } else if (P.seekAfterReady) {
        const t = P.seekAfterReady; P.seekAfterReady = 0;
        ENGINE.seek(t, finishReady);
      } else finishReady();
      setTimeout(() => { if (token === P.token && P.ready) { applyInbandAudio(); layoutSubs(); renderControls(); } }, 800);
      layoutSubs();
      startTicker();
      showOsd(false, 3000);
    },
    buffering: (on) => {
      if (token !== P.token) return;
      setSpinner(on);
      if (!on && P.ready && !P.audioApplied) { applyInbandAudio(); layoutSubs(); renderControls(); }
    },
    time: (t) => { if (token === P.token && P.ready) { P.pos = P.offset + t; tickSubs(t); } },
    end: () => { if (token === P.token) onEnded(); },
    error: (e) => { if (token === P.token) onEngineError(e); },
  };
  try { ENGINE.open(url, cb, P.plan && P.plan.kind); } catch (e) { onEngineError(e && e.message ? e.message : String(e)); }
}
function onEngineError(e) {
  clog('engine-error', { e: String(e).slice(0, 200), kind: P.plan && P.plan.kind, mode: P.plan && P.plan.mode, retried: P.retried });
  if (P.plan && P.plan.directOnly) {
    playerError('This TV cannot play this file directly.', 'Direct-only mode is enabled on the server.');
    return;
  }
  // The TV refused the file as it is: ask for a converted stream instead, from where we were.
  if (P.plan && P.plan.kind === 'file' && P.retried < 1) {
    const at = P.ready ? currentPos() : P.pos;
    P.retried++;
    toast('Switching to a converted stream…');
    ENGINE.close();
    P.nodirect = true;
    requestPlan(at, P.audioWanted, true);
    return;
  }
  playerError('This video stopped playing.', String(e));
}
function playerError(title, detail) {
  P.ready = false;
  clearInterval(ticker);
  setSpinner(false);
  ENGINE.close();
  stopStream();
  const box = $('#player-msg');
  box.innerHTML = `<b>${esc(title)}</b><span>${esc(detail || '')}</span><em>Press Back to return</em>`;
  box.classList.add('on');
  P.failed = true;
}
function currentPos() { return P.offset + ENGINE.time(); }
function stopStream() {
  if (P.sid) { post('/api/stop', { sid: P.sid }); P.sid = null; }
}

function saveProgress(final) {
  if (!P.fileId || !P.ready || P.failed) return;
  const pos = currentPos();
  if (!(pos > 0)) return;
  post('/api/progress', { fileId: P.fileId, position: pos, duration: P.duration, final: !!final });
}
let ticker = null; let lastSave = 0;
function startTicker() {
  clearInterval(ticker);
  ticker = setInterval(() => {
    if (!P.open || !P.ready) return;
    const t = ENGINE.time();
    P.pos = P.offset + t;
    tickSubs(t);
    updateBar();
    updateSkipBtn();
    if (Date.now() - lastSave > 10e3 && !ENGINE.paused()) { lastSave = Date.now(); saveProgress(false); }
  }, 250);
}
function closePlayer(keepParty) {
  if (PT.following && keepParty !== true) { partyLeave(); toast('Left the watch party.'); }
  saveProgress(true);
  P.token = (P.token || 0) + 1;
  clearInterval(ticker);
  ENGINE.close();
  stopStream();
  closePanel(); hideUpNext(); hideSkipBtn(); clearTvReactions();
  $('#player-msg').classList.remove('on');
  P.open = false; P.ready = false; P.failed = false; P.fileId = null;
  document.documentElement.classList.remove('playing');
  document.body.classList.remove('playing');
  screenSaver(true);
  P.subScale = null;
  setSubText('');
  const item = P.item;
  back();
  // refresh what was watched
  state.stale = true;
  if (state.screen === 'details' && item) {
    api(`/api/item/${encodeURIComponent(item.key)}`).then((full) => { if (state.screen === 'details') { state.item = full; renderDetails(full, state.season); } }).catch(() => {});
  }
  if (state.screen === 'home') refreshLibrary(true);
}
function screenSaver(on) {
  try { webapis.appcommon.setScreenSaver(on ? webapis.appcommon.AppCommonScreenSaverState.SCREEN_SAVER_ON : webapis.appcommon.AppCommonScreenSaverState.SCREEN_SAVER_OFF); } catch (e) { /* not a TV */ }
}

// pause / seek
function togglePause() {
  if (!P.ready) return;
  if (ENGINE.paused()) { ENGINE.play(); partyAct('play'); showOsd(false, 2500); } else { ENGINE.pause(); partyAct('pause'); saveProgress(false); showOsd(true); }
  renderControls();
}
const seekState = { target: null, presses: 0, timer: null, seq: 0, shown: 0 };
function nudgeSeek(dir) {
  if (!P.ready) return;
  const base = seekState.target != null ? seekState.target : currentPos();
  seekState.presses++;
  const step = seekState.presses > 12 ? 120 : seekState.presses > 6 ? 60 : seekState.presses > 3 ? 30 : 10;
  seekState.target = clamp(base + dir * step, 0, Math.max(0, P.duration - 3));
  showOsd(true);
  setFocus($('#osd .bar-focus')); // so the next Left/Right keeps seeking instead of moving between the buttons
  updateBar();
  // The jump comes 0.9 s after the last press, or a little later when the picture of that spot is still being made.
  const pressed = Date.now();
  const commitIn = (ms) => { clearTimeout(seekState.timer); seekState.timer = setTimeout(commitSeek, Math.max(0, ms)); };
  const preview = $('#seek-preview');
  if (!preview || !(P.duration > 0)) { commitIn(900); return; }
  preview.style.left = clamp(100 * seekState.target / P.duration, 10, 90) + '%';
  const previewUrl = (t) => SERVER + '/api/preview/' + encodeURIComponent(P.file.id) + '?at=' + Math.floor(t / 5) * 5;
  const target = seekState.target;
  const seq = ++seekState.seq;
  const img = new Image();
  preview.style.opacity = '.45'; // the last picture stays, dimmed, until the one for this spot arrives
  img.onload = () => {
    if (seekState.target == null || seq <= seekState.shown) return;
    seekState.shown = seq;
    const old = $('#seek-preview');
    if (!old) return;
    img.id = 'seek-preview';
    img.alt = '';
    img.style.left = old.style.left;
    img.style.opacity = seq === seekState.seq ? '1' : '.45';
    img.style.display = 'block';
    old.parentNode.replaceChild(img, old);
    if (seq !== seekState.seq) return; // pressed again since: a newer picture is coming
    commitIn(900);
    const ahead = clamp(target + dir * step, 0, Math.max(0, P.duration - 3));
    if (ahead !== target) new Image().src = previewUrl(ahead); // have the next step ready on the PC
  };
  img.onerror = () => { if (seekState.target != null && seq === seekState.seq) commitIn(pressed + 900 - Date.now()); };
  commitIn(2000);
  img.src = previewUrl(target);
}
function seekBy(sec) { nudgeSeekTo(clamp(currentPos() + sec, 0, Math.max(0, P.duration - 3))); }
/** following: the TV only catches up with the party's host, nobody asked for a jump. */
function nudgeSeekTo(t, following) { seekState.target = t; seekState.presses = 0; commitSeek(following); }
function commitSeek(following) {
  clearTimeout(seekState.timer);
  const preview = $('#seek-preview');
  if (preview) preview.style.display = 'none';
  seekState.shown = seekState.seq; // pictures still on their way are not wanted any more
  const t = seekState.target; seekState.target = null; seekState.presses = 0;
  if (t == null || !P.ready) return;
  if (following !== true) partyAct('seek', t);
  if (P.plan.kind === 'file') {
    setSpinner(true);
    ENGINE.seek(t, () => setSpinner(false));
    P.pos = t;
    tickSubs(t, true);
  } else {
    // a converted stream only goes forward: ask for a new one from there
    saveProgress(false);
    ENGINE.close();
    requestPlan(t, P.audioIdx, P.nodirect);
  }
  showOsd(false, 2500);
}

// ------------------------------------------------------------------ on-screen controls
function renderControls() {
  const osd = $('#osd');
  const next = P.item && nextEpisode(P.item, P.file);
  const subsOn = P.subIdx != null && P.subIdx >= 0;
  const hasAudio = P.plan && P.plan.audio && P.plan.audio.tracks && P.plan.audio.tracks.length > 1;
  const paused = P.ready && ENGINE.paused();
  const btn = (act, icon, label, on) => `<div class="cbtn fx${on ? ' on' : ''}" data-act="${act}">${icon}<span>${label}</span></div>`;
  const keep = focused && osd.contains(focused) ? focused.getAttribute('data-act') : null;
  $('.controls', osd).innerHTML = (PT.following ? [
    btn('pause', paused ? ICON.play : ICON.pause, paused ? 'Play' : 'Pause'),
    btn('back10', ICON.back10, 'Back 10s'),
    btn('fwd10', ICON.fwd10, 'Forward 10s'),
    P.subs && P.subs.length ? btn('subs', ICON.subs, subsOn ? `Subtitles: ${esc(shortLang(P.subs[P.subIdx]))}` : 'Subtitles: Off', subsOn) : '',
    hasAudio ? btn('audio', ICON.audio, `Audio: ${esc(audioName(P.audioIdx))}`) : '',
    btn('leave-party', ICON.close, 'Leave watch party'),
  ] : [
    btn('pause', paused ? ICON.play : ICON.pause, paused ? 'Play' : 'Pause'),
    btn('back10', ICON.back10, 'Back 10s'),
    btn('fwd10', ICON.fwd10, 'Forward 10s'),
    P.subs && P.subs.length ? btn('subs', ICON.subs, subsOn ? `Subtitles: ${esc(shortLang(P.subs[P.subIdx]))}` : 'Subtitles: Off', subsOn) : '',
    hasAudio ? btn('audio', ICON.audio, `Audio: ${esc(audioName(P.audioIdx))}`) : '',
    next ? btn('next', ICON.next, 'Next episode') : '',
  ]).join('');
  for (const b of $$('.cbtn', osd)) {
    b._enter = () => {
      const act = b.getAttribute('data-act');
      if (act === 'pause') togglePause();
      if (act === 'back10') seekBy(-10);
      if (act === 'fwd10') seekBy(10);
      if (act === 'subs') openSubsPanel();
      if (act === 'audio') openAudioPanel();
      if (act === 'next') playNext();
      if (act === 'leave-party') closePlayer();
    };
  }
  const again = keep && $(`.cbtn[data-act="${keep}"]`, osd);
  if (P.open && $('#osd').classList.contains('on') && !P.panelOpen && !P.upNext) setFocus(again || $('.cbtn', osd));
}
function audioName(i) {
  const t = P.plan && P.plan.audio && P.plan.audio.tracks[i];
  return t ? t.name : '';
}
let osdTimer = null;
function showOsd(stay, ms) {
  const osd = $('#osd');
  const was = osd.classList.contains('on');
  osd.classList.add('on');
  document.body.classList.add('osd-on');
  updateBar();
  if (!was && !P.panelOpen && !P.upNext) setFocus($('.cbtn', osd));
  clearTimeout(osdTimer);
  if (!stay) osdTimer = setTimeout(hideOsd, ms || 5000);
}
function hideOsd() {
  if (P.panelOpen || seekState.target != null || (P.ready && ENGINE.paused()) || !P.ready) { if (P.open) { clearTimeout(osdTimer); osdTimer = setTimeout(hideOsd, 5000); } return; }
  $('#osd').classList.remove('on');
  document.body.classList.remove('osd-on');
}
const OSD_EL = {};
function updateBar() {
  const preview = $('#seek-preview');
  if (preview && seekState.target == null) preview.style.display = 'none';
  const osd = OSD_EL.osd || $('#osd');
  if (!osd.classList.contains('on')) return;
  const dur = P.duration || 1;
  const pos = P.ready ? currentPos() : P.pos;
  const t = seekState.target;
  OSD_EL.fill.style.width = `${clamp((pos / dur) * 100, 0, 100)}%`;
  const shown = t != null ? t : pos;
  OSD_EL.knob.style.left = `${clamp((shown / dur) * 100, 0, 100)}%`;
  OSD_EL.knob.classList.toggle('seeking', t != null);
  const nowStr = fmtClock(shown);
  if (OSD_EL.now._t !== nowStr) { OSD_EL.now._t = nowStr; OSD_EL.now.textContent = nowStr; }
  const leftStr = `-${fmtClock(dur - shown)}`;
  if (OSD_EL.left._t !== leftStr) { OSD_EL.left._t = leftStr; OSD_EL.left.textContent = leftStr; }
  const badge = P.plan ? planBadge(P.plan) : '';
  if (OSD_EL.badge._t !== badge) { OSD_EL.badge._t = badge; OSD_EL.badge.textContent = badge; }
}
function planBadge(plan) {
  const s = plan.sent || {};
  const v = s.video === 'hevc' ? 'HEVC' : s.video === 'h264' ? 'H.264' : String(s.video || '').toUpperCase();
  const how = plan.kind === 'file' ? 'Original file' : /^video/.test(plan.mode) ? 'Converted video' : /^audio/.test(plan.mode) ? 'Converted sound' : 'Re-wrapped';
  return [how, v].filter(Boolean).join(' · ');
}

// ------------------------------------------------------------------ side panels (subtitles, audio)
// opts.keepOpen: a pick leaves the panel open (tick boxes); opts.focus: the row to focus.
function openPanel(title, rows, onPick, opts) {
  opts = opts || {};
  const panel = $('#panel');
  panel.innerHTML = `<div class="panel-title">${esc(title)}</div><div class="vview panel-list"><div class="vinner" data-anchor="200">${rows.map((r, i) =>
    `<div class="nav-row"><div class="prow fx${r.on ? ' on' : ''}${r.dim ? ' dim' : ''}" data-i="${i}"><span class="tick">${r.on ? ICON.check : ''}</span><span class="pl">${esc(r.label)}${r.detail ? `<small>${esc(r.detail)}</small>` : ''}</span></div></div>`).join('')}</div></div>`;
  for (const el of $$('.prow', panel)) el._enter = () => { const i = Number(el.getAttribute('data-i')); if (!opts.keepOpen) closePanel(); onPick(i); };
  panel.classList.add('on');
  P.panelOpen = true;
  showOsd(true);
  const on = (opts.focus != null && $(`.prow[data-i="${opts.focus}"]`, panel)) || $('.prow.on', panel) || $('.prow', panel);
  setFocus(on);
}
function closePanel() {
  const panel = $('#panel');
  if (!panel.classList.contains('on')) { P.panelOpen = false; return; }
  panel.classList.remove('on');
  P.panelOpen = false;
  if (P.open) { renderControls(); showOsd(false); }
}

// ------------------------------------------------------------------ subtitles
// Every track is read as WebVTT from the server and drawn over the picture here (AVPlay doesn't show web
// subtitles). Default (same rule as the phone app): English, else Chinese, else none; a pick is remembered for the
// show or movie on this TV. Only English and Chinese are offered when the title has either.
const LANG_BASE = { eng: 'en', chi: 'zh', zho: 'zh', cmn: 'zh', yue: 'zh', chs: 'zh', cht: 'zh', jpn: 'ja', kor: 'ko', spa: 'es', fre: 'fr', fra: 'fr', ger: 'de', deu: 'de', ita: 'it', por: 'pt', rus: 'ru' };
function subInfo(t) {
  if (t.dual) return { base: t.dual.map((x) => subInfo(x).base).join('+'), script: null, label: t.label, forced: false, sdh: false };
  const lang = String(t.lang || '').toLowerCase(); const label = String(t.label || '');
  const p = lang.split(/[-_]/)[0];
  let base = p && p !== 'und' ? (LANG_BASE[p] || p) : '';
  let script = null;
  if (/^(zh|chi|zho|cmn|yue|chs|cht)/.test(lang) || /chinese|中文|简体|繁體|繁体/i.test(label)) {
    base = 'zh';
    script = /hant|tw|hk|mo|cht|big5|traditional|繁/i.test(`${lang} ${label}`) ? 'zh-Hant' : 'zh-Hans';
  }
  if (!base && /\benglish\b/i.test(label)) base = 'en';
  return { base, script, label, forced: /\b(forced|signs?|songs?)\b/i.test(label), sdh: /\b(sdh|cc)\b/i.test(label) };
}
function shortLang(t) {
  if (!t) return 'Off';
  if (t.dual) return t.label;
  const i = subInfo(t);
  return i.base === 'zh' ? (i.script === 'zh-Hant' ? 'Chinese (Trad.)' : 'Chinese') : i.base === 'en' ? 'English' : (t.label || '').split(' · ')[0];
}
const subsKey = () => (P.item && P.item.key) || P.fileId;
function pickSubs(list) {
  const infos = list.map((t, i) => Object.assign({ i }, subInfo(t)));
  const saved = (store.get('hs.tv.subs' + preferenceSuffix(), {})[subsKey()] || {}).pick;
  if (saved === 'off' || (!saved && viewer().subtitles === 'off')) return -1;
  const best = (match, script, label, forced) => {
    const score = (x) => (x.forced === !!forced ? 16 : 0) + (x.sdh ? 0 : 2) + (script && x.script === script ? 4 : 0) + (label && x.label === label ? 1 : 0);
    return infos.filter(match).reduce((a, b) => (!a || score(b) > score(a) ? b : a), null);
  };
  let x = saved && best((y) => (saved.base ? y.base === saved.base : y.label === saved.label), saved.script, saved.label, saved.forced);
  if (x) return x.i;
  if (!saved && viewer().subtitles) {
    x = best(y => y.base === viewer().subtitles);
    if (x) return x.i;
  }
  x = best((y) => y.base === 'en');
  return x ? x.i : -1;
}
function rememberSubs(i) {
  const all = store.get('hs.tv.subs' + preferenceSuffix(), {});
  const t = P.subs[i];
  all[subsKey()] = { pick: t ? (({ base, script, label, forced }) => ({ base, script, label, forced }))(subInfo(t)) : 'off', at: Date.now() };
  const keys = Object.keys(all);
  if (keys.length > 300) keys.sort((a, b) => all[a].at - all[b].at).slice(0, keys.length - 300).forEach((k) => delete all[k]);
  store.set('hs.tv.subs' + preferenceSuffix(), all);
}
// Kong (Dec 14 2026): two languages at once, "English on top"; two other languages A-Z (Chinese above Korean). The
// Subtitles panel ticks up to two languages ("for future scalability", not a list of every pair); two become one
// entry in P.subs ("English + Chinese", only the pair in use), drawn smaller (tv.css .subs .dual).
const SUB_MAX = 2;
function subLangs() {
  const seen = {}; const langs = [];
  (P.subs || []).forEach((t) => {
    if (t.dual) return;
    const i = subInfo(t);
    if (!i.base || seen[i.base] || i.forced) return;
    seen[i.base] = true;
    langs.push({ t: t, base: i.base, name: shortLang(t) });
  });
  return langs.sort((a, b) => (a.base === 'en' ? -1 : b.base === 'en' ? 1 : a.name.localeCompare(b.name)));
}
function subsOn() {
  const t = P.subs && P.subs[P.subIdx];
  const b = t ? subInfo(t).base : '';
  return b ? b.split('+') : [];
}
/** Shows these languages (0, 1 or 2 bases); a pair replaces the pair shown before. */
function showLangs(bases) {
  P.subs = P.subs.filter((t) => !t.dual);
  const langs = subLangs();
  const use = langs.filter((l) => bases.indexOf(l.base) >= 0);
  if (!use.length) P.subIdx = -1;
  else if (use.length === 1) P.subIdx = P.subs.indexOf(use[0].t);
  else {
    P.subs.push({ dual: [use[0].t, use[1].t], label: `${use[0].name} + ${use[1].name}`, lang: 'mul' });
    P.subIdx = P.subs.length - 1;
  }
}
function loadSubtitles(tracks) {
  P.subs = tracks.slice();
  P.cues = []; P.cueAt = 0; P.cueShown = null;
  P.subIdx = pickSubs(P.subs);
  // two languages picked for this show before
  const saved = (store.get('hs.tv.subs' + preferenceSuffix(), {})[subsKey()] || {}).pick;
  if (saved && saved.base && saved.base.indexOf('+') > 0) {
    const want = saved.base.split('+'); const langs = subLangs();
    if (want.every((b) => langs.some((l) => l.base === b))) showLangs(want);
  }
  clog('subtitles-default', { label: P.subIdx >= 0 ? P.subs[P.subIdx].label : null });
  fetchCues();
}
function fetchCues() {
  setSubText('');
  P.cues = []; P.cueShown = null;
  const t = P.subs[P.subIdx];
  if (!t) return;
  const want = t; const fileId = P.fileId;
  const parts = t.dual || [t];
  Promise.all(parts.map((x) => fetch(abs(x.src), { cache: 'no-store' }).then((r) => (r.ok ? r.text() : '')).catch(() => ''))).then((texts) => {
    if (P.fileId !== fileId || P.subs[P.subIdx] !== want) return;
    if (!texts.some(Boolean)) { clog('subtitles-failed', { e: 'empty', src: parts.map((x) => x.src).join(' ') }); return; }
    // Two languages: each cue knows which one it is (0 = the upper one), so tickSubs can stack them in order.
    let cues = [];
    texts.forEach((text, k) => { if (text) cues = cues.concat(parseVtt(text).map((c) => Object.assign(c, { li: k, cls: t.dual ? subLangClass(parts[k]) : '' }))); });
    cues.sort((a, b) => a.start - b.start);
    let maxEnd = 0;
    for (let i = 0; i < cues.length; i++) {
      if (cues[i].end > maxEnd) maxEnd = cues[i].end;
      cues[i].maxEnd = maxEnd;
    }
    P.cues = cues; P.cueAt = 0; P.lastSubT = -1;
    tickSubs(ENGINE.time(), true);
  }).catch((e) => clog('subtitles-failed', { e: String(e), src: parts.map((x) => x.src).join(' ') }));
}
function openSubsPanel(focus) {
  const langs = subLangs(); const on = subsOn(); const full = on.length >= SUB_MAX;
  const rows = [{ label: 'Off', on: !on.length }].concat(langs.map((l) => ({ label: l.name, on: on.indexOf(l.base) >= 0, dim: full && on.indexOf(l.base) < 0 })));
  openPanel(`Subtitles · up to ${SUB_MAX}`, rows, (i) => {
    let next = on.slice();
    if (i === 0) next = [];
    else {
      const b = langs[i - 1].base;
      if (next.indexOf(b) >= 0) next = next.filter((x) => x !== b);
      else if (next.length >= SUB_MAX) { toast(`Up to ${SUB_MAX} subtitles at once: untick one first`, 2200); return; }
      else next.push(b);
    }
    showLangs(next);
    rememberSubs(P.subIdx);
    clog('subtitles-chosen', { label: P.subIdx >= 0 ? P.subs[P.subIdx].label : 'off' });
    fetchCues();
    renderControls();
    if (i === 0) closePanel(); else openSubsPanel(i);
  }, { keepOpen: true, focus: focus });
}
function cycleSubs() {
  if (!P.subs || !P.subs.length) return;
  P.subIdx = P.subIdx + 1 >= P.subs.length ? -1 : P.subIdx + 1;
  rememberSubs(P.subIdx); fetchCues(); renderControls();
  toast(`Subtitles: ${P.subIdx >= 0 ? shortLang(P.subs[P.subIdx]) : 'Off'}`, 1800);
}

function vttTime(s) {
  const p = s.trim().split(':');
  const sec = parseFloat(p.pop().replace(',', '.'));
  const min = Number(p.pop() || 0); const h = Number(p.pop() || 0);
  return h * 3600 + min * 60 + sec;
}
function cueHtml(lines) {
  // keep italics/bold/underline, drop every other tag (voice, class, ruby...)
  return lines.map((l) => esc(l).replace(/&lt;(\/?)(i|b|u)&gt;/g, '<$1$2>').replace(/&lt;\/?[a-z][^&]*?&gt;/gi, '')).filter((l) => l.replace(/<[^>]*>/g, '').trim()).join('<br>');
}
function parseVtt(text) {
  const out = [];
  const blocks = String(text).replace(/\r/g, '').split(/\n\n+/);
  for (const b of blocks) {
    const lines = b.split('\n');
    const i = lines.findIndex((l) => l.indexOf('-->') >= 0);
    if (i < 0) continue;
    const m = /^\s*([\d:.,]+)\s*-->\s*([\d:.,]+)(.*)$/.exec(lines[i]);
    if (!m) continue;
    const html = cueHtml(lines.slice(i + 1));
    if (!html) continue;
    const settings = m[3] || '';
    const line = /line:(-?[\d.]+)(%?)/.exec(settings);
    const top = !!line && (line[2] === '%' ? Number(line[1]) < 50 : Number(line[1]) >= 0 && Number(line[1]) < 6);
    out.push({ start: vttTime(m[1]), end: vttTime(m[2]), html, top });
  }
  out.sort((a, b) => a.start - b.start);
  return out;
}
function tickSubs(t, force) {
  const cues = P.cues || [];
  if (!cues.length) { if (P.cueShown) setSubText(''); P.cueShown = null; return; }
  // cues are sorted by start and carry monotonic prefix maxEnd: O(1) amortized forward advance, O(log n) on backward seek.
  if (force || P.lastSubT == null || t < P.lastSubT) {
    let lo = 0; let hi = cues.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (cues[mid].maxEnd <= t) lo = mid + 1; else hi = mid; }
    P.cueAt = lo;
  } else {
    while (P.cueAt < cues.length && cues[P.cueAt].maxEnd <= t) P.cueAt++;
  }
  P.lastSubT = t;
  const on = [];
  for (let i = P.cueAt; i < cues.length; i++) {
    const c = cues[i];
    if (c.start > t) break;
    if (c.end > t) on.push(c);
  }
  const key = on.map((c) => c.start + c.html).join('|');
  if (!force && key === P.cueShown) return;
  P.cueShown = key;
  const cur = P.subs && P.subs[P.subIdx];
  if (cur && cur.dual) {
    const part = (list) => [0, 1].map((k) => list.filter((c) => c.li === k)).filter((cs) => cs.length)
      .map((cs) => `<span class="${cs[0].cls}">${cs.map((c) => c.html).join('<br>')}</span>`).join('<br>');
    const low = on.filter((c) => !c.top);
    let bottom = part(low);
    // Each language holds its place (Kong, Dec 14 2026): with only the upper language on screen, the lower one's line
    // stays, empty, so the upper one doesn't drop into it.
    if (low.some((c) => c.li === 0) && !low.some((c) => c.li === 1)) bottom += `<br><span class="${subLangClass(cur.dual[1])}">&nbsp;</span>`;
    setSubText(bottom, part(on.filter((c) => c.top)), true);
    return;
  }
  const bottom = on.filter((c) => !c.top).map((c) => c.html).join('<br>');
  const top = on.filter((c) => c.top).map((c) => c.html).join('<br>');
  setSubText(bottom, top);
}
function subLangClass(t) {
  const i = subInfo(t);
  return i.base === 'zh' || i.base === 'ja' || i.base === 'ko' ? `l-cjk l-${i.base}` : `l-${i.base || 'x'}`;
}
// Size and position TV subtitles proportionally to the painted film height (4.8% single / 3.7% dual),
// matching web & Watch Party (52px / 40px on 16:9 1080p, scaled cleanly inside 2.39:1 letterboxed films).
function layoutSubs() {
  const b = $('#subs-bottom'); const t = $('#subs-top');
  if (!b || !t) return;
  const dim = (P.ready && ENGINE.videoSize && ENGINE.videoSize()) || { w: 1920, h: 1080 };
  const s = Math.min(1920 / dim.w, 1080 / dim.h);
  const fw = dim.w * s; const fh = dim.h * s;
  const bars = (P.plan && P.plan.bars) || { top: 0, bottom: 0 };
  const ph = fh * Math.max(0.2, 1 - (bars.top || 0) - (bars.bottom || 0));
  const singlePx = Math.max(24, Math.round(ph * 0.0481));
  const dualPx = Math.max(20, Math.round(ph * 0.0370));
  const topBar = (1080 - fh) / 2 + fh * (bars.top || 0);
  const bottomBar = (1080 - fh) / 2 + fh * (bars.bottom || 0);
  const width = Math.round(fw * 0.84);
  const left = Math.round((1920 - width) / 2);
  P.subScale = { single: singlePx, dual: dualPx };
  b.style.left = `${left}px`; b.style.width = `${width}px`; b.style.bottom = `${Math.round(bottomBar + ph * 0.065)}px`;
  t.style.left = `${left}px`; t.style.width = `${width}px`; t.style.top = `${Math.round(topBar + ph * 0.055)}px`;
  if (P.cueShown) tickSubs(ENGINE.time(), true);
}
function setSubText(bottom, top, dual) {
  const b = $('#subs-bottom'); const t = $('#subs-top');
  const cls = dual ? ' class="dual"' : '';
  const sc = P.subScale;
  const st = sc ? ` style="font-size:${dual ? sc.dual : sc.single}px"` : '';
  b.innerHTML = bottom ? `<span${cls}${st}>${bottom}</span>` : '';
  t.innerHTML = top ? `<span${cls}${st}>${top}</span>` : '';
}

// ------------------------------------------------------------------ audio tracks
// The server picks the start track (the title's original language). In an original file AVPlay switches tracks
// itself; a converted stream holds one track, so switching asks for a new stream. A pick is remembered per title.
function savedAudio(list) {
  const saved = (store.get('hs.tv.audio' + preferenceSuffix(), {})[(P.item && P.item.key) || ''] || {}).pick;
  if (!saved && list && viewer().audio) {
    const idx = list.findIndex(a => !a.extra && a.lang === viewer().audio);
    return idx < 0 ? null : idx;
  }
  if (!saved || !list || list.length < 2) return null;
  const same = list.filter((a) => (saved.lang ? a.lang === saved.lang : a.name === saved.name) && !!a.extra === !!saved.extra);
  const hit = same.filter((a) => a.detail === saved.detail)[0] || same[0];
  return hit ? list.indexOf(hit) : null;
}
function rememberAudio(i) {
  const a = P.plan.audio.tracks[i]; if (!a || !P.item) return;
  const all = store.get('hs.tv.audio' + preferenceSuffix(), {});
  all[P.item.key] = { pick: { lang: a.lang || null, name: a.name, detail: a.detail, extra: !!a.extra }, at: Date.now() };
  const keys = Object.keys(all);
  if (keys.length > 300) keys.sort((x, y) => all[x].at - all[y].at).slice(0, keys.length - 300).forEach((k) => delete all[k]);
  store.set('hs.tv.audio' + preferenceSuffix(), all);
}
function avTrackFor(i) {
  const list = ENGINE.audioTracks();
  const want = P.plan.audio.tracks;
  if (!list.length) return null;
  if (list.length === want.length) return list[i];
  // languages as AVPlay reports them ("jpn", "ja")
  const lang = (want[i] && want[i].lang) || '';
  const hit = list.filter((t) => String(t.info.language || t.info.lang || '').toLowerCase().indexOf(lang) === 0);
  return hit.length === 1 ? hit[0] : list[i] || null;
}
function applyInbandAudio() {
  const a = P.plan && P.plan.audio;
  if (!a || !a.inband || ENGINE !== AV || P.audioApplied) return;
  if (AV.state() !== 'PLAYING') return; // AVPlay rejects setSelectTrack while seeking/buffering
  const t = avTrackFor(P.audioIdx);
  if (!t) { clog('audio-inband-missing', { want: P.audioIdx }); P.audioApplied = true; return; }
  if (ENGINE.currentAudio() === t.index) { P.audioApplied = true; return; }
  try { ENGINE.selectAudio(t.index); P.audioApplied = true; clog('audio-default', { idx: P.audioIdx, av: t.index }); } catch (e) { clog('audio-select-failed', { e: String(e) }); }
}
function openAudioPanel() {
  const a = P.plan.audio;
  const directOnly = !!(P.plan && P.plan.directOnly);
  const rows = a.tracks.map((t, i) => ({ label: t.name, detail: `${t.detail || ''}${t.ok ? '' : directOnly ? ' (unsupported in direct-only mode)' : ' (converted for this TV)'}`, on: i === P.audioIdx }));
  openPanel('Audio', rows, (i) => {
    if (i === P.audioIdx) return;
    rememberAudio(i);
    P.audioWanted = i;
    clog('audio-chosen', { label: a.tracks[i].label, how: 'menu' });
    if (a.inband && a.tracks[i].ok && ENGINE === AV) {
      const t = avTrackFor(i);
      if (t) {
        try { ENGINE.selectAudio(t.index); P.audioIdx = i; renderControls(); return; } catch (e) { clog('audio-select-failed', { e: String(e) }); }
      }
    }
    if (directOnly) { toast('Audio conversion is disabled in direct-only mode'); return; }
    // a new stream with that track (converted if the TV can't play it)
    const at = currentPos();
    saveProgress(false);
    ENGINE.close();
    requestPlan(at, i, P.nodirect);
  });
}

// ------------------------------------------------------------------ next episode
function nextEpisode(item, file) {
  if (!item || item.type !== 'show' || !file) return null;
  const eps = allEpisodes(item);
  const i = eps.map((e) => e.id).indexOf(file.id);
  const n = i >= 0 ? eps.slice(i + 1).filter((e) => e.season !== file.season || e.episode !== file.episode)[0] : null; // not another version
  return n && (n.season > 0 || file.season === 0) ? n : null;
}
function playNext() {
  const n = nextEpisode(P.item, P.file);
  if (!n) return;
  saveProgress(true);
  stopStream();
  ENGINE.close();
  startPlayback(P.item, n, 0);
}
function onEnded() {
  saveProgress(true);
  P.ended = true;
  if (PT.following) return; // the host's next title arrives with the next update
  const n = nextEpisode(P.item, P.file);
  if (!n) { closePlayer(); return; }
  const box = $('#upnext');
  let left = 10;
  box.innerHTML = `<div class="un-img">${n.still ? `<img src="${esc(abs(n.still))}" alt="">` : ''}</div><div class="un-text"><small>Next episode</small><b>${esc(`S${n.season}:E${n.episode}`)} · ${esc(n.title || '')}</b>
    <div class="nav-row"><div class="btn primary fx" data-act="go">${ICON.play}<span>Play now <small class="count">${left}</small></span></div><div class="btn fx" data-act="stop"><span>Back to episodes</span></div></div></div>`;
  box.classList.add('on');
  P.upNext = true;
  $('#osd').classList.remove('on');
  for (const b of $$('.btn', box)) b._enter = () => { hideUpNext(); if (b.getAttribute('data-act') === 'go') playNext(); else closePlayer(); };
  setFocus($('.btn', box));
  clearInterval(P.upTimer);
  P.upTimer = setInterval(() => {
    left--;
    const c = $('.count', box); if (c) c.textContent = left;
    if (left <= 0) { hideUpNext(); playNext(); }
  }, 1000);
}
function hideUpNext() {
  clearInterval(P.upTimer);
  P.upNext = false;
  $('#upnext').classList.remove('on');
}

// ------------------------------------------------------------------ Skip Opening / Next Episode & Party Reactions
function hideSkipBtn() {
  P.skipActive = null;
  const el = $('#skip-btn');
  if (el) { el.classList.remove('on', 'primary'); el.innerHTML = ''; }
}
function activeSkipAt(t) {
  if (!P.open || !P.ready || !P.plan || P.ended || P.upNext || PT.following) return null;
  const dis = P.skipDismissed || {};
  const skips = P.plan.skips || [];
  const dur = P.duration || 0;
  for (let i = 0; i < skips.length; i++) {
    const s = skips[i];
    if ((s.kind === 'recap' || s.kind === 'opening') && t >= s.start && t < s.end - 1.5) {
      const id = `${s.kind}:${s.start}`;
      if (!dis[id]) return { id, kind: s.kind, label: s.label, end: s.end };
    }
  }
  const next = nextEpisode(P.item, P.file);
  if (next && !dis.ending) {
    let ed = null;
    for (let i = 0; i < skips.length; i++) if (skips[i].kind === 'ending') { ed = skips[i]; break; }
    const start = ed ? ed.start : (dur >= 600 ? dur - 60 : Infinity);
    if (t >= start && t < dur - 1) {
      return { id: 'ending', kind: 'next', label: 'Next Episode', sub: `S${next.season}:E${next.episode}` };
    }
  }
  return null;
}
function updateSkipBtn() {
  const act = activeSkipAt(currentPos());
  const prev = P.skipActive && P.skipActive.id;
  if ((act && act.id) === prev) return;
  P.skipActive = act;
  const el = $('#skip-btn');
  if (!el) return;
  if (!act) { el.classList.remove('on', 'primary'); el.innerHTML = ''; return; }
  el.innerHTML = `<span>${esc(act.label)}</span>${act.sub ? `<small>${esc(act.sub)}</small>` : ''}<em>OK</em>`;
  el.classList.toggle('primary', act.kind === 'next');
  el.classList.add('on');
}
function triggerSkipBtn() {
  const act = P.skipActive;
  if (!act) return false;
  P.skipDismissed = P.skipDismissed || {};
  P.skipDismissed[act.id] = true;
  hideSkipBtn();
  if (act.kind === 'next') { playNext(); return true; }
  nudgeSeekTo(act.end);
  return true;
}
function clearTvReactions() {
  const l = $('#react-layer');
  if (l) l.textContent = '';
}
const TV_COLON_ONLY = { ok: 1, hi: 1, nt: 1, classic: 1, muted: 1, mhm: 1, kok: 1 };
const TV_EXACT_ONLY = { what: 1, hmm: 1, aware: 1, clueless: 1, huh: 1, vibe: 1, clap: 1, listening: 1, chatting: 1, flashbang: 1, nerd: 1, meow: 1, saved: 1, caught: 1, dance: 1, noooo: 1 };
const TV_EMOJI_RE = /([\uD83C-\uDBFF][\uDC00-\uDFFF](?:\uFE0F|\u200D[\uD83C-\uDBFF][\uDC00-\uDFFF])*|[\u2600-\u27BF]\uFE0F?)/g;
function loadTvEmotes() {
  if (PT.emLoaded) return;
  PT.emLoaded = true; PT.emExact = {}; PT.emLower = {};
  fetch(abs('/emotes/emotes.json')).then((r) => {
    if (!r.ok) throw new Error(String(r.status));
    return r.json();
  }).then((list) => {
    if (!Array.isArray(list)) return;
    for (let i = 0; i < list.length; i++) {
      const e = list[i]; if (!e || !e.n || !e.f) continue;
      const item = { n: e.n, src: abs(`/emotes/${e.f}`) };
      PT.emExact[e.n] = item;
      const lo = e.n.toLowerCase();
      if (!PT.emLower[lo]) PT.emLower[lo] = item;
    }
  }).catch(() => { PT.emLoaded = false; });
}
function tvMatchEmote(tok) {
  if (!tok || !PT.emExact) return null;
  if (tok.length > 2 && tok[0] === ':' && tok[tok.length - 1] === ':') return PT.emLower[tok.slice(1, -1).toLowerCase()] || null;
  const lo = tok.toLowerCase();
  if (TV_COLON_ONLY[lo]) return null;
  if (PT.emExact[tok]) return PT.emExact[tok];
  if (!TV_EXACT_ONLY[lo] && PT.emLower[lo]) return PT.emLower[lo];
  return null;
}
function tvHue(s) {
  const str = String(s || ''); let h = 7;
  for (let i = 0; i < str.length; i++) h = (h * 31 + str.charCodeAt(i)) >>> 0;
  return h % 360;
}
function spawnTvChatOverlay(m) {
  if (!m || !m.text || m.kind === 'system' || !P.open) return;
  const layer = $('#react-layer');
  if (!layer) return;
  const parts = String(m.text).split(/(\s+)/);
  const tokens = []; let emCount = 0; let hasText = false;
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]; if (!part) continue;
    if (/^\s+$/.test(part)) { tokens.push({ t: 's', v: part }); continue; }
    const em = tvMatchEmote(part);
    if (em) { tokens.push({ t: 'e', v: em }); emCount++; continue; }
    TV_EMOJI_RE.lastIndex = 0; let last = 0; let hit;
    while ((hit = TV_EMOJI_RE.exec(part)) !== null) {
      if (hit.index > last) { const tx = part.slice(last, hit.index); tokens.push({ t: 'x', v: tx }); if (tx.trim()) hasText = true; }
      tokens.push({ t: 'u', v: hit[0] }); emCount++; last = hit.index + hit[0].length;
    }
    if (last < part.length) { const tx = part.slice(last); tokens.push({ t: 'x', v: tx }); if (tx.trim()) hasText = true; }
  }
  if (!tokens.length) return;
  while (layer.children.length >= 10) layer.removeChild(layer.firstChild);
  const big = emCount > 0 && !hasText;
  const el = document.createElement('div');
  el.className = `react-pop ${big ? 'dm-big' : 'dm-mix'}${m.kind === 'host' ? ' host' : ''}`;
  el.style.left = `${(26 + Math.random() * 48).toFixed(1)}%`;
  if (big) {
    const box = document.createElement('div'); box.className = 'dm-media';
    let shown = 0;
    for (let i = 0; i < tokens.length && shown < 4; i++) {
      if (tokens[i].t === 'e') { const img = document.createElement('img'); img.className = 'dm-img'; img.src = tokens[i].v.src; img.alt = tokens[i].v.n; box.appendChild(img); shown++; }
      else if (tokens[i].t === 'u') { const sp = document.createElement('span'); sp.className = 're'; sp.textContent = tokens[i].v; box.appendChild(sp); shown++; }
    }
    el.appendChild(box);
    if (m.name) { const nm = document.createElement('span'); nm.className = 'rn'; nm.textContent = m.name; el.appendChild(nm); }
  } else {
    const pill = document.createElement('div'); pill.className = 'dm-pill';
    if (m.name) { const b = document.createElement('b'); b.textContent = `${m.name}:`; b.style.color = m.kind === 'host' ? '#ff7d66' : `hsl(${tvHue(m.name)}, 75%, 74%)`; pill.appendChild(b); }
    for (let i = 0; i < tokens.length; i++) {
      if (tokens[i].t === 'e') { const img = document.createElement('img'); img.className = 'dm-sm'; img.src = tokens[i].v.src; img.alt = tokens[i].v.n; pill.appendChild(img); }
      else pill.appendChild(document.createTextNode(tokens[i].v));
    }
    el.appendChild(pill);
  }
  const rm = () => { if (el.parentNode) el.parentNode.removeChild(el); };
  el.addEventListener('animationend', rm, false);
  setTimeout(rm, big ? 3300 : 3800);
  layer.appendChild(el);
}
function spawnTvReaction(r) {
  if (!r || !r.emoji || !P.open) return;
  const layer = $('#react-layer');
  if (!layer) return;
  while (layer.children.length >= 10) layer.removeChild(layer.firstChild);
  const el = document.createElement('div');
  el.className = `react-pop${r.kind === 'host' ? ' host' : ''}`;
  el.style.left = `${(26 + Math.random() * 48).toFixed(1)}%`;
  const emo = document.createElement('span'); emo.className = 're'; emo.textContent = r.emoji; el.appendChild(emo);
  if (r.name) { const nm = document.createElement('span'); nm.className = 'rn'; nm.textContent = r.name; el.appendChild(nm); }
  const rm = () => { if (el.parentNode) el.parentNode.removeChild(el); };
  el.addEventListener('animationend', rm, false);
  setTimeout(rm, 3300);
  layer.appendChild(el);
}

// ------------------------------------------------------------------ spinner / fatal
function setSpinner(on) { $('#spinner').classList.toggle('on', !!on); }
function showFatal(e) {
  document.removeEventListener('keydown', onKey, true);
  document.body.innerHTML = `<div class="fatal"><b>Home Stream isn't answering</b><span>${esc(e && e.message ? e.message : e)}</span><em>Check that the PC is on, then press OK to try again.</em></div>`;
  document.addEventListener('keydown', (ev) => { if (ev.keyCode === K.ENTER) location.reload(); if (ev.keyCode === K.BACK) exitApp(); });
}

// ------------------------------------------------------------------ search
// Netflix-style: an on-screen keyboard on the left (arrows + OK, remote number keys type digits), results on the
// right, updated with every letter. "TV keyboard" opens the TV's own keyboard (which can also take voice on some
// remotes). Matches titles by word starts ("spi man" finds Spider-Man), squashed titles ("spiderman"), then genres.
const SEARCH = { q: '', ime: false };
const KB_ROWS = ['abcdef', 'ghijkl', 'mnopqr', 'stuvwx', 'yz1234', '567890'];
const normText = (s) => String(s == null ? '' : s).toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
  .replace(/&/g, ' and ').replace(/[^a-z0-9\u3040-\u30ff\u4e00-\u9fff\uac00-\ud7af]+/g, ' ').trim();
const squash = (s) => s.replace(/ /g, '');
function searchScore(it, q, toks, sq) {
  const s = it._s || { t: normText(it.title), w: normText(it.title).split(' '), sq: squash(normText(it.title)), g: (it.genres || []).map(normText) };
  if (!s.t) return 0;
  if (s.t.indexOf(q) === 0) return 4;
  if (toks.every((x) => s.w.some((w) => w.indexOf(x) === 0))) return 3;
  if (s.sq.indexOf(sq) >= 0) return 2;
  if ((it.aka || []).some((n) => squash(normText(n)).indexOf(sq) >= 0)) return 2; // the release's own name ("Shingeki no Kyojin")
  if (s.g.some((g) => g.indexOf(q) === 0)) return 1;
  return 0;
}
function searchResults(raw) {
  const q = normText(raw);
  const items = (state.lib && state.lib.items) || [];
  if (!q) return { title: 'Recently added', list: items.slice().sort((a, b) => (b.addedAt || 0) - (a.addedAt || 0)).slice(0, 15) };
  const toks = q.split(' ').filter(Boolean);
  const sq = squash(q);
  const hits = [];
  for (const it of items) { const sc = searchScore(it, q, toks, sq); if (sc) hits.push({ it, sc }); }
  hits.sort((a, b) => b.sc - a.sc || titleSort(a.it, b.it));
  return { title: hits.length ? `Results for “${raw.trim()}”` : `Nothing matches “${raw.trim()}”`, list: hits.slice(0, 60).map((h) => h.it) };
}
function openSearch() {
  go('search', renderSearch);
}
function renderSearch() {
  const root = $('#screen-search');
  const key = (label, cls, attr) => `<div class="key fx ${cls || ''}" ${attr || ''}>${label}</div>`;
  const rows = KB_ROWS.map((r) => `<div class="kb-row nav-row">${r.split('').map((c) => key(c.toUpperCase(), '', `data-ch="${c}"`)).join('')}</div>`).join('');
  const tools = `<div class="kb-row nav-row">${key('Space', 'k-wide', 'data-act="space"')}${key('Delete', 'k-wide', 'data-act="del"')}${key('Clear', 'k-wide', 'data-act="clear"')}</div>`;
  const ime = TIZEN ? `<div class="kb-row nav-row">${key('TV keyboard', 'k-full', 'data-act="ime"')}</div>` : '';
  root.innerHTML = `
    <div class="sr-left">
      <div class="sr-head">${ICON.search}<span>Search</span></div>
      <div class="sr-box"><span class="sr-q"></span><i class="sr-caret"></i></div>
      <div class="sr-kb">${rows}${tools}${ime}</div>
      <input class="sr-input" type="text" autocomplete="off">
    </div>
    <div class="vview sr-right"><div class="vinner" data-anchor="0"></div></div>`;
  for (const k of $$('.key', root)) {
    const ch = k.getAttribute('data-ch'); const act = k.getAttribute('data-act');
    k._enter = () => {
      if (ch) setQuery(SEARCH.q + ch);
      else if (act === 'space') { if (SEARCH.q && !/ $/.test(SEARCH.q)) setQuery(SEARCH.q + ' '); }
      else if (act === 'del') setQuery(SEARCH.q.slice(0, -1));
      else if (act === 'clear') setQuery('');
      else if (act === 'ime') openIme();
    };
  }
  for (const r of $$('.kb-row', root)) r._edge = (dir) => { if (dir === 'right') enterResults(r); };
  setQuery(SEARCH.q);
  setFocus($('.key', root));
}
function setQuery(q) {
  SEARCH.q = q.replace(/^ +/, '').slice(0, 60);
  const root = $('#screen-search');
  $('.sr-q', root).textContent = SEARCH.q;
  clearTimeout(SEARCH.t);
  SEARCH.t = setTimeout(renderResults, SEARCH.q ? 120 : 0);
}
function renderResults() {
  const inner = $('#screen-search .vinner');
  if (!inner) return;
  const { title, list } = searchResults(SEARCH.q);
  const per = 5; let html = `<div class="sr-title">${esc(title)}</div><div class="sr-sub"></div>`;
  for (let i = 0; i < list.length; i += per) html += `<div class="sr-row nav-row">${list.slice(i, i + per).map(posterCard).join('')}</div>`;
  inner.innerHTML = html;
  wireBrokenPosters(inner);
  inner._y = 0; slide(inner, 'y', 0);
  const CAT = { movie: 'Movie', show: 'TV show', anime: 'Anime' };
  for (const c of $$('.card', inner)) {
    const it = state.byKey[c.getAttribute('data-key')];
    c._enter = () => openDetails(it);
    c._onFocus = () => { $('.sr-sub', inner).textContent = [it.title, it.year, CAT[it.category]].filter(Boolean).join('  ·  '); };
  }
  for (const r of $$('.sr-row', inner)) r._edge = (dir) => { if (dir === 'left') leaveResults(r); };
}
function nearestRow(rows, from) {
  const a = from.getBoundingClientRect(); const cy = a.top + a.height / 2;
  let best = null; let d = Infinity;
  for (const r of rows) { const b = r.getBoundingClientRect(); const x = Math.abs(b.top + b.height / 2 - cy); if (x < d) { d = x; best = r; } }
  return best;
}
function enterResults(fromRow) {
  const rows = visibleRows($('#screen-search .sr-right'));
  if (!rows.length) return;
  const inner = $('#screen-search .vinner');
  const row = inner._y ? rows[0] : nearestRow(rows, fromRow);
  setFocus($('.fx', row));
}
function leaveResults(fromRow) {
  const rows = visibleRows($('#screen-search .sr-left'));
  const row = nearestRow(rows, fromRow);
  const keys = $$('.fx', row);
  setFocus(keys[keys.length - 1]);
}
function searchTypeKey(ev) {
  const k = ev.keyCode;
  if (k >= 48 && k <= 57) { setQuery(SEARCH.q + String.fromCharCode(k)); return true; } // remote number keys
  if (k >= 96 && k <= 105) { setQuery(SEARCH.q + String(k - 96)); return true; }
  if (k >= 65 && k <= 90 && !ev.ctrlKey && !ev.altKey && !ev.metaKey) { setQuery(SEARCH.q + String.fromCharCode(k + 32)); return true; }
  if (k === 32) { $('.key[data-act="space"]') && $('.key[data-act="space"]')._enter(); return true; }
  if (k === K.BACKSPACE) { setQuery(SEARCH.q.slice(0, -1)); return true; } // a keyboard's Backspace deletes; Back leaves
  return false;
}
// The TV's own keyboard: focusing a text box opens it. Done (65376) or Cancel (65385) closes it.
function openIme() {
  const input = $('#screen-search .sr-input');
  if (!input) return;
  SEARCH.ime = true; SEARCH.imeFocus = focused;
  input.value = SEARCH.q;
  input.oninput = () => setQuery(input.value || '');
  input.onblur = () => { if (SEARCH.ime) closeIme(); };
  document.body.classList.add('ime-open');
  input.focus();
}
function closeIme() {
  const input = $('#screen-search .sr-input');
  SEARCH.ime = false;
  document.body.classList.remove('ime-open');
  if (input) { setQuery(input.value || ''); input.oninput = null; input.onblur = null; input.blur(); }
  if (SEARCH.imeFocus && document.body.contains(SEARCH.imeFocus)) setFocus(SEARCH.imeFocus);
}
function imeKey(k) {
  if (k === 65376 || k === 65385 || k === K.BACK || k === K.ENTER) { closeIme(); return true; }
  return false; // everything else belongs to the TV keyboard
}


// ------------------------------------------------------------------ keys
function onKey(ev) {
  let k = ev.keyCode;
  const input = $('#screen-home input');
  if (input && document.activeElement === input) {
    if (k === 65376 || k === 65385 || k === K.BACK || k === K.ENTER || k === K.ESC || k === K.DOWN) {
      ev.preventDefault(); ev.stopPropagation(); input.blur();
    }
    return;
  }
  if (input && (k === K.BACK || k === K.ESC)) {
    ev.preventDefault(); $('#cancel-person')._enter(); return;
  }
  if (SEARCH.ime) { if (imeKey(k)) { ev.preventDefault(); ev.stopPropagation(); } return; }
  if (!P.open && state.screen === 'search' && searchTypeKey(ev)) { ev.preventDefault(); ev.stopPropagation(); return; }
  if (k === K.ESC || k === K.BACKSPACE) k = K.BACK;
  if (k === 32) k = K.PLAYPAUSE; // space, for testing on a PC
  const handled = P.open ? playerKey(k) : browseKey(k);
  if (handled !== false) { ev.preventDefault(); ev.stopPropagation(); }
}
function browseKey(k) {
  switch (k) {
    case K.LEFT: moveFocus('left'); break;
    case K.RIGHT: moveFocus('right'); break;
    case K.UP: moveFocus('up'); break;
    case K.DOWN: moveFocus('down'); break;
    case K.ENTER: if (focused && focused._enter) focused._enter(); break;
    case K.PLAY: case K.PLAYPAUSE:
      if (focused && state.byKey[focused.getAttribute('data-key')]) playResume(state.byKey[focused.getAttribute('data-key')]);
      else if (focused && focused._enter) focused._enter();
      break;
    case K.BACK:
      if (state.screen === 'home' && state.tab !== 'home') { state.tab = 'home'; renderHome(); }
      else if (state.screen === 'home') {
        const rows = visibleRows($('#screen-home'));
        const row = focused && focused.closest('.nav-row');
        if (row && rows.indexOf(row) > 1) focusFirstContent(); else exitApp();
      } else back();
      break;
    default: return false;
  }
  return true;
}
function playerKey(k) {
  if (P.failed) { if (k === K.BACK || k === K.ENTER || k === K.STOP) closePlayer(); return true; }
  if (P.upNext) {
    if (k === K.LEFT) moveFocus('left'); else if (k === K.RIGHT) moveFocus('right');
    else if (k === K.ENTER && focused && focused._enter) focused._enter();
    else if (k === K.BACK || k === K.STOP) { hideUpNext(); closePlayer(); }
    return true;
  }
  if (P.panelOpen) {
    if (k === K.UP) moveFocus('up'); else if (k === K.DOWN) moveFocus('down');
    else if (k === K.ENTER && focused && focused._enter) focused._enter();
    else if (k === K.BACK || k === K.LEFT) closePanel();
    return true;
  }
  const osdOn = $('#osd').classList.contains('on');
  const partyHostOnly = () => { toast('Watch Party: the host picks what plays', 2000); return true; };
  switch (k) {
    case K.BACK:
      if (seekState.target != null) { clearTimeout(seekState.timer); seekState.target = null; seekState.presses = 0; updateBar(); return true; }
      if (!osdOn && P.skipActive) { P.skipDismissed = P.skipDismissed || {}; P.skipDismissed[P.skipActive.id] = true; hideSkipBtn(); return true; }
      closePlayer(); return true;
    case K.STOP: closePlayer(); return true;
    case K.PLAYPAUSE: togglePause(); return true;
    case K.PLAY: if (ENGINE.paused()) togglePause(); return true;
    case K.PAUSE: if (!ENGINE.paused()) togglePause(); return true;
    case K.FF: seekBy(30); return true;
    case K.RW: seekBy(-30); return true;
    case K.NEXT: return PT.following ? partyHostOnly() : (playNext(), true);
    case K.PREV: nudgeSeekTo(0); return true;
    case K.RED: case K.CAPTION: cycleSubs(); return true;
    case K.INFO: showOsd(false, 6000); return true;
    case K.LEFT: case K.RIGHT:
      // Left/Right seek, unless the on-screen buttons are showing (then they move between buttons; Up seeks there)
      if (!osdOn || (focused && focused.classList.contains('bar-focus'))) { nudgeSeek(k === K.LEFT ? -1 : 1); return true; }
      moveFocus(k === K.LEFT ? 'left' : 'right'); showOsd(false); return true;
    case K.UP:
      if (!osdOn) { showOsd(false); return true; }
      setFocus($('#osd .bar-focus'));
      showOsd(false); return true;
    case K.DOWN:
      if (!osdOn) { showOsd(false); return true; }
      if (focused && focused.classList.contains('bar-focus')) { setFocus($('#osd .cbtn')); showOsd(false); return true; }
      hideOsdNow(); return true;
    case K.ENTER:
      if (!osdOn && P.skipActive) { triggerSkipBtn(); return true; }
      if (!osdOn) { togglePause(); return true; }
      if (focused && focused.classList.contains('bar-focus')) { togglePause(); return true; }
      if (focused && focused._enter) focused._enter();
      showOsd(false);
      return true;
    default: return false;
  }
}
function hideOsdNow() {
  if (ENGINE.paused()) return;
  $('#osd').classList.remove('on');
  document.body.classList.remove('osd-on');
}

// leaving the app (Home button, another app): stop and remember the spot; carry on when it's back
document.addEventListener('visibilitychange', () => {
  if (!P.open) {
    if (!document.hidden && PT.following) {
      if (!PT.es || PT.es.readyState === 2) partyOpenEvents();
      partyTick();
    }
    return;
  }
  if (document.hidden) {
    if (P.ready) { P.resumeAt = currentPos(); saveProgress(false); }
    P.ready = false;
    clearInterval(ticker);
    P.token = (P.token || 0) + 1;
    ENGINE.close(); stopStream();
    P.suspended = true;
  } else if (P.suspended) {
    P.suspended = false;
    if (PT.following) {
      P.fileId = null; // let live host state drive fresh resume position
      if (!PT.es || PT.es.readyState === 2) partyOpenEvents();
      partyTick();
    } else {
      startPlayback(P.item, P.file, P.resumeAt || P.pos || 0, { audio: P.audioIdx, nodirect: P.nodirect });
    }
  }
});

// ------------------------------------------------------------------ start
function shell() {
  document.body.innerHTML = `
    <div id="screen-home" class="screen active"></div>
    <div id="screen-details" class="screen"></div>
    <div id="screen-search" class="screen"></div>
    <div id="screen-player" class="screen">
      <div id="subs-top" class="subs top"></div><div id="subs-bottom" class="subs bottom"></div>
      <div id="react-layer"></div>
      <div id="skip-btn"></div>
      <div id="spinner"><i></i></div>
      <div id="player-msg"></div>
      <div id="osd">
        <div class="osd-top"><div class="osd-title"></div><div class="osd-badge"></div></div>
        <div class="osd-bottom">
          <div class="nav-row"><div class="bar-wrap fx bar-focus"><div class="bar-bg"><img id="seek-preview" alt=""><div class="bar-fill"></div><div class="bar-knob"></div></div></div></div>
          <div class="times"><span class="t-now"></span><span class="t-left"></span></div>
          <div class="controls nav-row"></div>
        </div>
      </div>
      <div id="panel"></div>
      <div id="upnext"></div>
    </div>
    <div id="toast"></div>`;
  const osd = $('#osd');
  OSD_EL.osd = osd;
  OSD_EL.fill = $('.bar-fill', osd);
  OSD_EL.knob = $('.bar-knob', osd);
  OSD_EL.now = $('.t-now', osd);
  OSD_EL.left = $('.t-left', osd);
  OSD_EL.badge = $('.osd-badge', osd);
  $('#osd .bar-focus')._onFocus = () => {};
}
// The PC may be restarting Home Stream (or busy scanning) just as the TV app opens: wait up to 20 s per try and
// try again for about a minute before showing the error screen.
function withTimeout(p, ms) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('Home Stream took too long to answer')), ms);
    p.then((v) => { clearTimeout(t); resolve(v); }, (e) => { clearTimeout(t); reject(e); });
  });
}
const LOADING_HTML = (note) => `<div class="loading"><div class="brand">HOME<b>STREAM</b></div><i class="spin"></i>
  <b>Loading your library…</b>${note ? `<span>${esc(note)}</span>` : ''}</div>`;
function loadLibraryRetrying(n, picking) {
  return withTimeout(picking ? api('/api/profiles') : loadLibrary(), 20000).catch((e) => {
    if (n >= 5) throw e;
    const home = $('#screen-home');
    if (home) home.innerHTML = LOADING_HTML('Waiting for Home Stream on your PC');
    return new Promise((r) => setTimeout(r, 5000)).then(() => loadLibraryRetrying(n + 1, picking));
  });
}
window.addEventListener('error', (e) => {
  clog('js-error', { msg: String(e.message).slice(0, 300), at: `${e.filename || ''}:${e.lineno || 0}:${e.colno || 0}` });
});
window.addEventListener('unhandledrejection', (e) => {
  clog('js-rejection', { msg: String(e.reason && (e.reason.stack || e.reason.message) || e.reason).slice(0, 300) });
});
let libEs = null;
let libEsRetry = null;
let libEsBackoff = 0;
function connectLibEvents() {
  if (typeof EventSource === 'undefined') return;
  clearTimeout(libEsRetry); libEsRetry = null;
  if (libEs && libEs.readyState !== 2) return;
  if (libEs) { try { libEs.close(); } catch (e) { /* */ } libEs = null; }
  try {
    const es = new EventSource(`${SERVER}/api/events`);
    libEs = es;
    es.onopen = () => { if (libEs === es) libEsBackoff = 0; };
    es.addEventListener('party', () => { if (!PT.following) loadParty(); });
    es.addEventListener('library', () => {
      state.stale = true;
      if (state.screen === 'home' && !P.open) { clearTimeout(state.refreshT); state.refreshT = setTimeout(() => refreshLibrary(true), 1500); }
    });
    es.onerror = () => {
      if (libEs !== es) return;
      if (es.readyState === 2) {
        try { es.close(); } catch (e) { /* */ }
        libEs = null;
        libEsBackoff = Math.min(30000, (libEsBackoff || 2000) * 2);
        libEsRetry = setTimeout(connectLibEvents, libEsBackoff);
      }
    };
  } catch (e) { /* no live updates */ }
}
function pickProfiles(data) {
  const root = $('#screen-home');
  const people = data.profiles.slice();
  if (people.length < 8) people.push(null);
  const rows = [];
  for (let i = 0; i < people.length; i += 4) {
    const cards = people.slice(i, i + 4).map(p =>
      '<div class="fx tv-person' + (p ? '' : ' tv-add') + '"><b>' +
      (p ? '<img width="188" height="188" alt="" src="' + esc(abs('/' + (p.avatar || 'fox') + '.svg')) + '">' : '+') + '</b>' +
      esc(p ? p.name : 'Add profile') + '</div>').join('');
    rows.push('<div class="nav-row">' + cards + '</div>');
  }
  root.innerHTML = '<div class="tv-pick"><div class="brand">HOME<b>STREAM</b></div>' +
    '<h1>Who’s watching?</h1>' + rows.join('') + '</div>';
  $$('.tv-person', root).forEach((card, i) => {
    card._enter = () => people[i] ? enterProfile(people[i].id) : newProfile(data);
  });
  focusFirst(root);
}
function newProfile(data) {
  const root = $('#screen-home');
  root.innerHTML = '<div class="tv-pick"><h1>Add profile</h1>' +
    '<div class="nav-row"><input class="fx" maxlength="24" placeholder="Profile name" aria-label="Profile name"></div>' +
    '<div class="nav-row"><div class="tab fx" id="create-person">Create profile</div><div class="tab fx" id="cancel-person">Cancel</div></div>' +
    '<p id="profile-status">Enter a name for a fresh watch history.</p></div>';
  const input = $('input', root), create = $('#create-person');
  let saving = false;
  input._enter = () => input.focus();
  input.onblur = () => setFocus(create);
  $('#cancel-person')._enter = () => { if (!saving) pickProfiles(data); };
  create._enter = () => {
    if (saving) return;
    const name = input.value.trim();
    if (!name) { setFocus(input); input.focus(); return; }
    saving = true;
    $('#profile-status').textContent = 'Creating profile…';
    api('/api/profiles', { method: 'POST', headers: { 'Content-Type': /\/t\//.test(SERVER) ? 'text/plain' : 'application/json' },
      body: JSON.stringify({ action: 'add', name }) }).then(result => enterProfile(result.id)).catch(e => {
      saving = false;
      $('#profile-status').textContent = e.message;
    });
  };
  setFocus(input);
  input.focus();
}
function enterProfile(id) {
  profile = id;
  focused = null;
  $('#screen-home').innerHTML = LOADING_HTML('');
  loadLibraryRetrying(0).then(() => {
    renderHome();
    clog('home-shown', { items: state.lib.items.length, ua: navigator.userAgent.slice(0, 160) });
    connectLibEvents();
  }).catch(showFatal);
}
function start() {
  window.HS_TV_LOADED = true;
  document.body.classList.add(HAS_AVPLAY ? 'tizen' : 'desktop');
  registerKeys();
  shell();
  document.addEventListener('keydown', onKey, true);
  clog('tv-start', { boot: window.HS_BOOT || 1, ms: window.performance ? Math.round(performance.now()) : null });
  $('#screen-home').innerHTML = LOADING_HTML('');
  loadLibraryRetrying(0, true).then(pickProfiles).catch(showFatal);
}
start();

})();
