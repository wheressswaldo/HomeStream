'use strict';
(() => {
  const $ = (s, el = document) => el.querySelector(s);
  const $$ = (s, el = document) => [...el.querySelectorAll(s)];
  const { esc, portrait, ICON_CLOSE, sharingButton, profileButton, savedProfile, createSharing } = window.HSTopActions; // public/top-actions.js
  const hash = (s) => [...String(s)].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7);
  document.documentElement.classList.add('js');
  const { scriptOfLang, scriptOfCues, langOrder, subLangs } = window.HSSubs; // public/subs-core.js (shared with the Watch Party room)
  const { searchItems } = window.HSSearch; // public/search-core.js
  const state = { lib: null, byKey: new Map(), view: 'home', query: '', heroIdx: 0, known: null, detailsKey: null };

  async function apiRes(r) {
    const body = await r.json().catch(() => ({}));
    // Outside the home (lib/remote.js): signed out, or the sign-in expired
    if (r.status === 401 && body.login) { try { localStorage.removeItem('hs.libCache'); } catch {} location.href = '/login'; throw new Error('Please sign in again.'); }
    if (!r.ok) throw new Error(body.error || r.statusText);
    return body;
  }
  let profile = '';
  let remembered = savedProfile();
  const viewer = () => state.lib?.me?.profiles?.find(p => p.id === profile) || {};
  const listed = key => viewer().titles?.includes(key);
  function listButton(key) {
    return '<button class="btn btn-ghost" data-list="' + esc(key) + '" aria-pressed="' + !!listed(key) + '">' +
      (listed(key) ? '✓ My List' : '+ My List') + '</button>';
  }
  let savingTitle = false;
  async function saveTitle(key) {
    if (savingTitle) return;
    savingTitle = true;
    const saved = !listed(key);
    try {
      const result = await post('/api/profiles', { action: 'saveTitle', id: profile, key, saved });
      viewer().titles = result.titles;
      state.lastLibSig = '';
      render();
      for (const btn of $$('.sheet [data-list], #sheet [data-list]')) if (btn.dataset.list === key) btn.outerHTML = listButton(key);
      toast(saved ? 'Added to My List' : 'Removed from My List');
    } catch (e) { toast(e.message); }
    finally { savingTitle = false; }
  }
  const scoped = url => profile && /^\/api\/(library|item|progress)\b/.test(url) ? url + (url.includes('?') ? '&' : '?') + 'profile=' + encodeURIComponent(profile) : url;
  async function api(url, opts) { return apiRes(await fetch(scoped(url), opts)); }
  const isOutside = () => !!(state.lib && state.lib.me && state.lib.me.remote);
  const post = (url, data) => api(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) });

  // Shared device playback capability detection (public/subs-core.js)
  const APPLE_MEDIA = HSSubs.APPLE_MEDIA;
  const CAPS = HSSubs.detectCaps();
  // Android showed the styled-subtitle layer as a black sheet over the picture (see updateAss for what changed).
  // Android tablets often say "Linux" like a desktop, so a touch screen on Linux counts too.
  const ANDROID = /Android/i.test(navigator.userAgent)
    || (navigator.userAgentData && /android/i.test(navigator.userAgentData.platform || ''))
    || (/Linux/i.test(navigator.userAgent) && !/CrOS/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);
  // What a TV receiving AirPlay can decode (Samsung 2018 QLED: HEVC/HDR10 yes, AV1 no, ~80 Mbps max).
  const AIRPLAY_CAPS = { hevc: true, av1: false, eac3: true, ac3: true, flac: false, maxbr: 70e6 };
  const capsQuery = HSSubs.capsQuery;

  // ------------------------------------------------------------ formatting
  const fmtRuntime = (min) => (!min ? '' : min >= 60 ? `${Math.floor(min / 60)}h ${min % 60 ? `${min % 60}m` : ''}`.trim() : `${min}m`);
  const fmtTime = (s) => { s = Math.round(s); const h = Math.floor(s / 3600); const m = Math.floor((s % 3600) / 60); return h ? `${h}h ${m}m` : `${m}m`; };
  const fmtSize = (b) => (b > 1e9 ? `${(b / 1e9).toFixed(1)} GB` : `${Math.round(b / 1e6)} MB`);

  function badgesHtml(b) {
    if (!b) return '';
    const out = [];
    if (b.res) out.push(`<span class="badge ${['4K', '8K'].includes(b.res) ? 'k4' : ''}">${esc(b.res === 'HD' ? 'HD' : b.res)}</span>`);
    if (b.hdr === 'DV') out.push('<span class="badge dv">DOLBY VISION</span>');
    else if (b.hdr) out.push(`<span class="badge hdr">${esc(b.hdr)}</span>`);
    if (b.atmos) out.push('<span class="badge">ATMOS</span>');
    else if (b.audio) out.push(`<span class="badge">${esc(b.audio)}</span>`);
    return out.join('');
  }

  function metaLine(it) {
    const parts = [];
    if (it.score) parts.push(`<span class="match">★ ${it.score.toFixed(1)}</span>`);
    if (it.year) parts.push(`<span>${it.year}</span>`);
    if (it.certification) parts.push(`<span class="cert">${esc(it.certification)}</span>`);
    if (it.type === 'show') parts.push(`<span>${it.seasonCount > 1 ? `${it.seasonCount} Seasons` : `${it.episodeCount} Episode${it.episodeCount === 1 ? '' : 's'}`}</span>`);
    else if (it.runtime) parts.push(`<span>${fmtRuntime(it.runtime)}</span>`);
    parts.push(badgesHtml(it.badges));
    return parts.join('');
  }

  function fallbackArt(it, wide) {
    const h = hash(it.title) % 360;
    const sub = [it.year, it.type === 'show' ? 'Series' : null].filter(Boolean).join(' · ');
    return `<div class="fallback" style="background:linear-gradient(${wide ? 120 : 160}deg,hsl(${h} 45% 30%),hsl(${(h + 50) % 360} 55% 11%))">${wide ? '' : `${esc(it.title)}<small>${esc(sub)}</small>`}</div>`;
  }

  // Small card backdrops request the 480px WebP variant (~14 KB vs ~200-430 KB full backdrop, 12-30x smaller over WAN).
  const cardBackdrop = (u) => (u && u.startsWith('/img/backdrop-') ? `${u}?w=480` : u);

  // `entry` (MCU rows): one season of a series, with that season's poster and a "Season 2" label when it has several.
  function posterCard(it, entry, eager = false) {
    const e = entry || {};
    const flags = [];
    if (['4K', '8K'].includes(it.badges.res)) flags.push(`<span class="badge k4">${it.badges.res}</span>`);
    if (it.badges.hdr) flags.push(`<span class="badge ${it.badges.hdr === 'DV' ? 'dv' : 'hdr'}">${it.badges.hdr === 'DV' ? 'DV' : 'HDR'}</span>`);
    const poster = e.poster || it.poster;
    const art = poster ? `<img loading="${eager ? 'eager' : 'lazy'}" decoding="async" src="${esc(poster)}" alt="">` : fallbackArt(it);
    const name = e.label ? `${it.title}, ${e.label}` : it.title;
    return `<div class="card poster" data-key="${esc(it.key)}"><button class="poster-face" data-key="${esc(it.key)}"${e.season != null ? ` data-season="${e.season}"` : ''} aria-label="${esc(name)}">${art}<div class="flags">${flags.join('')}</div>`
      + `${e.label ? `<span class="season-tag">${esc(e.label)}</span>` : ''}</button></div>`;
  }

  // Icons as SVG instead of text glyphs (▶ ⓘ ↺ sit off-centre and change size from font to font).
  const ICON_PLAY = '<svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M7 4.5v15a1 1 0 0 0 1.5.86l12.5-7.5a1 1 0 0 0 0-1.72L8.5 3.64A1 1 0 0 0 7 4.5z"/></svg>';
  const ICON_INFO = '<svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9.2" fill="none" stroke="currentColor" stroke-width="2"/><path fill="currentColor" d="M11 10.5h2V17h-2zM12 6.6a1.3 1.3 0 1 1 0 2.6 1.3 1.3 0 0 1 0-2.6z"/></svg>';
  const ICON_RESTART = '<svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" d="M4.5 12a7.5 7.5 0 1 0 2.2-5.3M4.5 4v4h4"/></svg>';

  const ICON_CHECK = '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" d="M5 12.5l4.5 4.5L19 7.5"/></svg>';

  function wideCard(it, eager = false) {
    const r = it.resume;
    const pct = r.duration ? Math.min(100, Math.round((r.position / r.duration) * 100)) : 0;
    const art = it.backdrop ? `<img loading="${eager ? 'eager' : 'lazy'}" decoding="async" src="${esc(cardBackdrop(it.backdrop))}" alt="">` : fallbackArt(it, true);
    return `<div class="card wide" role="button" tabindex="0" data-key="${esc(it.key)}" data-resume="1" aria-label="Resume ${esc(it.title)}">${art}<span class="play-glyph"><span>${ICON_PLAY}</span></span>`
      + `<button class="cw-remove" type="button" data-clear-item="${esc(it.key)}" aria-label="Remove ${esc(it.title)} from Continue Watching" title="Remove from Continue Watching">${ICON_CLOSE}</button>`
      + `<span class="label">${esc(it.title)}${r.label ? `<small>${esc(r.label)}</small>` : ''}</span>${pct ? `<span class="bar"><i style="width:${pct}%"></i></span>` : ''}</div>`;
  }

  // ------------------------------------------------------------ row arrows (Kong, Dec 14)
  // Mouse users get an arrow on each edge of a row, invisible until the pointer is over that edge; a click scrolls a
  // page of cards. Touch screens swipe instead (CSS hides the arrows there). Wheel, trackpad and keyboard scrolling
  // are untouched: the arrows are extra buttons beside the row, left out of the Tab order and of screen readers
  // (Tab through the cards scrolls the row the same way).
  const chevron = (d) => `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="${d}" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
  const ARROW_PREV = `<button class="row-arrow prev" type="button" tabindex="-1" aria-hidden="true" data-dir="-1">${chevron('M15 5l-7 7 7 7')}</button>`;
  const ARROW_NEXT = `<button class="row-arrow next" type="button" tabindex="-1" aria-hidden="true" data-dir="1">${chevron('M9 5l7 7-7 7')}</button>`;
  const lessMotion = window.matchMedia('(prefers-reduced-motion: reduce)');

  // Which ends of a row have more to scroll to: no arrow where there's nothing more.
  function rowEnds(track) {
    const sc = track.querySelector('.scroller');
    const max = sc.scrollWidth - sc.clientWidth;
    track.classList.toggle('at-start', sc.scrollLeft <= 2);
    track.classList.toggle('at-end', sc.scrollLeft >= max - 2);
  }
  function updateAllRowEnds(root = document) {
    const rows = [];
    for (const track of root.querySelectorAll('.row-track')) {
      const sc = track.querySelector('.scroller');
      if (sc) rows.push({ track, left: sc.scrollLeft, max: sc.scrollWidth - sc.clientWidth });
    }
    for (const r of rows) {
      r.track.classList.toggle('at-start', r.left <= 2);
      r.track.classList.toggle('at-end', r.left >= r.max - 2);
    }
  }
  // Posters wait until they're in view to load; start the next page of a row early so it's there when it slides in.
  function warmRow(sc, dir = 1) {
    const from = dir > 0 ? sc.scrollLeft + sc.clientWidth : sc.scrollLeft - sc.clientWidth * 1.5;
    const to = dir > 0 ? sc.scrollLeft + sc.clientWidth * 2.5 : sc.scrollLeft;
    for (const img of sc.querySelectorAll('img[loading="lazy"]')) {
      const card = img.closest('.card') || img.parentElement;
      if (card.offsetLeft + card.offsetWidth > from && card.offsetLeft < to) img.loading = 'eager';
    }
  }
  function pageRow(sc, dir) {
    const cards = sc.querySelectorAll('.card');
    if (!cards.length) return;
    const pad = parseFloat(getComputedStyle(sc).paddingLeft) || 0;
    const step = cards.length > 1 ? cards[1].offsetLeft - cards[0].offsetLeft : cards[0].offsetWidth;
    // whole cards only, so the row lines up on a card's edge after each click (the row's snap points)
    const fit = Math.max(1, Math.floor((sc.clientWidth - pad * 2 + 8) / step));
    warmRow(sc, dir);
    sc.scrollBy({ left: dir * fit * step, behavior: lessMotion.matches ? 'auto' : 'smooth' });
  }
  function setupRows(root) {
    updateAllRowEnds(root);
    for (const track of root.querySelectorAll('.row-track')) {
      const sc = track.querySelector('.scroller');
      let raf = 0;
      sc.addEventListener('scroll', () => {
        if (raf) return;
        raf = requestAnimationFrame(() => { raf = 0; rowEnds(track); });
      }, { passive: true });
      sc.addEventListener('scrollend', () => warmRow(sc, 1), { passive: true });
      track.addEventListener('pointerenter', (e) => { if (e.pointerType === 'mouse') warmRow(sc, 1); });
      for (const b of track.querySelectorAll('.row-arrow')) {
        b.addEventListener('click', (e) => { e.stopPropagation(); pageRow(sc, Number(b.dataset.dir)); });
        b.addEventListener('pointerenter', () => warmRow(sc, Number(b.dataset.dir)));
      }
    }
  }
  let resizeRaf = 0;
  window.addEventListener('resize', () => {
    if (resizeRaf || !$('#player').hidden) return;
    resizeRaf = requestAnimationFrame(() => {
      resizeRaf = 0;
      if ($('#player').hidden) updateAllRowEnds();
    });
  }, { passive: true });

  // ------------------------------------------------------------ home screen
  const itemCache = new Map(); // prefetched /api/item/<key> -> { at, p }
  function prefetchItem(key) {
    if (!key) return null;
    const c = itemCache.get(key);
    if (c && Date.now() - c.at < 15000) return c.p;
    const p = api(`/api/item/${encodeURIComponent(key)}`).catch((e) => { itemCache.delete(key); throw e; });
    if (itemCache.size >= 12) itemCache.delete(itemCache.keys().next().value);
    itemCache.set(key, { at: Date.now(), p });
    return p;
  }
  function applyLibrary(lib, fromEvent) {
    const newOnes = state.known ? lib.items.filter((i) => !state.known.has(i.key)) : [];
    const sig = JSON.stringify([lib.items, lib.rows, lib.me?.profiles]);
    state.lib = lib;
    const { name, avatar, accent } = viewer();
    document.documentElement.dataset.accent = accent || 'coral';
    store.set('hs.viewer', JSON.stringify({ name, avatar, accent })); // for the host pages (accent.js, host-bar.js)
    if (sig !== state.lastLibSig) {
      state.lastLibSig = sig;
      itemCache.clear();
      state.byKey = new Map(lib.items.map((i) => [i.key, i]));
      state.known = new Set(lib.items.map((i) => i.key));
      render();
    } else {
      updateClipsButton();
      renderStatus();
    }
    topActions();
    if (fromEvent && newOnes.length) toast(`Just added: ${newOnes.slice(0, 2).map((i) => i.title).join(', ')}${newOnes.length > 2 ? ` +${newOnes.length - 2}` : ''}`);
  }
  async function loadLibrary(fromEvent) {
    const lib = await api('/api/library');
    if (profile && profile !== lib.me?.profile) {
      location.reload();
      return;
    }
    $('#app').hidden = $('#topbar').hidden = false;
    applyLibrary(lib, fromEvent);
  }

  // The tabs: Movies, TV Shows and Anime (anime series are under Anime; anime films are under Movies).
  const browse = $('.nav .browse');
  const CATEGORY_NAMES = Object.fromEntries($$('a', browse).map(a => [a.dataset.nav, a.textContent]));
  for (const event of ['click', 'focusin']) {
    document.addEventListener(event, e => {
      if (!browse.contains(e.target)) browse.open = false;
    });
  }
  browse.addEventListener('keydown', e => {
    if (e.key === 'Escape' && browse.open) {
      browse.open = false;
      $('summary', browse).focus();
    }
  });
  const categoryOf = (it) => it.category || it.type;
  const inView = (it) => state.view === 'list' ? !!it && listed(it.key) : !!it && (state.view === 'home' || categoryOf(it) === state.view);

  function heroCandidates() {
    const items = state.lib.items.filter(inView);
    const withArt = items.filter((i) => i.backdrop).sort((a, b) => b.addedAt - a.addedAt).slice(0, 8);
    return withArt.length ? withArt : items.slice().sort((a, b) => b.addedAt - a.addedAt).slice(0, 1);
  }

  function renderHero() {
    const hero = $('#hero');
    const list = state.query || state.view === 'list' ? [] : heroCandidates();
    const it = list.length ? list[state.heroIdx % list.length] : null;
    if (!it) { hero.innerHTML = ''; hero.classList.add('small'); return; }
    const old = hero.querySelector('.hero-bg:not(.retired)');
    const transition = old && it.backdrop && old.getAttribute('src') !== it.backdrop && !lessMotion.matches;
    hero.classList.toggle('small', !it.backdrop);
    hero.innerHTML = `${it.backdrop ? `<img class="hero-bg" fetchpriority="high" decoding="async" src="${esc(it.backdrop)}" alt="">` : ''}
      <div class="hero-content">
        ${it.logo ? `<img class="hero-logo" fetchpriority="high" decoding="async" src="${esc(it.logo)}" alt="${esc(it.title)}">` : `<h1 class="hero-title">${esc(it.title)}</h1>`}
        <div class="hero-meta">${metaLine(it)}</div>
        <p class="hero-overview">${esc(it.overview)}</p>
        <div class="hero-actions">
          <button class="btn btn-play" data-play="${esc(it.key)}">${ICON_PLAY}${it.resume ? (it.resume.next ? 'Play Next' : 'Resume') : 'Play'}</button>
          <button class="btn btn-ghost" data-info="${esc(it.key)}">${ICON_INFO}More Info</button>${listButton(it.key)}
        </div>
      </div>`;
    if (transition) {
      const next = hero.querySelector('.hero-bg');
      old.className = 'hero-bg retired';
      hero.prepend(old);
      next.classList.add('incoming');
      hero.querySelector('.hero-content').classList.add('arrive');
      const reveal = () => {
        next.classList.remove('incoming');
        old.classList.add('fade');
        setTimeout(() => old.remove(), 800);
      };
      if (next.complete) requestAnimationFrame(reveal);
      else next.onload = next.onerror = reveal;
    }
    if (list.length > 1) {
      const strip = document.createElement('div');
      strip.className = 'film-strip';
      for (const [i, candidate] of list.entries()) {
        const tab = document.createElement('button');
        tab.setAttribute('aria-label', 'Show ' + candidate.title);
        tab.setAttribute('aria-current', candidate === it);
        tab.title = candidate.title;
        tab.onclick = () => {
          state.heroIdx = i;
          renderHero();
          if (state.keyboard) hero.querySelector('[aria-current=true]')?.focus({ preventScroll: true });
        };
        strip.append(tab);
      }
      hero.append(strip);
    }
  }

  function rowsForView() {
    const { rows } = state.lib;
    if (state.view === 'home') return rows.filter((r) => !r.group);
    // A tab: its titles you're partway through, its Critically Acclaimed and Animated rows, then all of them A–Z (added in render).
    return rows.filter((r) => r.kind === 'continue' || ((r.kind === 'acclaimed' || r.kind === 'animated') && r.category === state.view))
      .map((r) => ({ ...r, group: null, keys: r.keys.filter((k) => inView(state.byKey.get(k))) }))
      .filter((r) => r.keys.length);
  }

  const controlButton = document.createElement('a');
  const clipsButton = document.createElement('a');
  function updateClipsButton() {
    controlButton.hidden = clipsButton.hidden = !state.lib?.me?.clips || state.view !== 'home' || !!state.query;
    if (clipsButton.hidden || clipsButton.isConnected) return;
    clipsButton.href = '/clips';
    clipsButton.className = 'clips-button';
    clipsButton.title = 'Game Clips';
    clipsButton.setAttribute('aria-label', 'Game Clips');
    clipsButton.innerHTML = `<svg aria-hidden="true" width="28" height="28" viewBox="0 0 28 28" fill="none">
      <path d="M9 5.5h10c3.2 0 4.5 2.3 5.3 5.8l1.5 7.2c.8 3.9-2.8 5.3-5.1 2.8L18 18.5h-8l-2.7 2.8C5 23.8 1.4 22.4 2.2 18.5l1.5-7.2C4.5 7.8 5.8 5.5 9 5.5Z" fill="#b5a0fa"/>
      <path d="M6.5 12h5m-2.5-2.5v5" stroke="#241c40" stroke-width="1.9" stroke-linecap="round"/>
      <circle cx="18" cy="13.3" r="1.35" fill="#392968"/>
      <circle cx="21" cy="10.4" r="1.35" fill="#392968"/>
    </svg>`;
    controlButton.href = '/control';
    controlButton.className = 'clips-button control-button';
    controlButton.title = 'Control Center';
    controlButton.setAttribute('aria-label', 'Control Center');
    controlButton.innerHTML = '<svg aria-hidden="true" viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="#89e0c4" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"><path d="M2 12h5l3-8 4 16 3-8h5"/></svg>';
    $('#app').append(controlButton, clipsButton);
  }
  function render() {
    if (!state.lib) return;
    updateClipsButton();
    renderHero();
    const rowsEl = $('#rows');
    const empty = $('#empty');
    const items = state.lib.items;
    if (!items.length) {
      rowsEl.innerHTML = '';
      const st = state.lib.status;
      empty.hidden = false;
      empty.innerHTML = `<h2>Your library is empty, for now</h2>
        <p>Home Stream is watching <code>${esc((st.watching || []).join(', ') || 'your media folder')}</code>. New movies and shows show up here on their own a minute after a download finishes.</p>
        ${st.lastError ? `<p>⚠️ ${esc(st.lastError)}</p>` : ''}
        ${st.scanning ? '<p>Scanning now…</p>' : ''}`;
      renderStatus();
      return;
    }
    empty.hidden = true;
    if (state.query) {
      const hits = searchItems(items, state.query);
      rowsEl.innerHTML = `<div class="row"><h2>${hits.length ? `Results for “${esc(state.query)}”` : `Nothing matches “${esc(state.query)}”`}</h2><div class="grid">${hits.map((it) => posterCard(it)).join('')}</div></div>`;
    } else {
      const rows = state.view === 'list' ? [] : rowsForView();
      const saved = (viewer().titles || []).filter(k => state.byKey.has(k));
      if (state.view === 'home' && saved.length) rows.splice(rows[0]?.kind === 'continue' ? 1 : 0, 0, { title: 'My List', keys: saved });
      let group = null;
      let html = rows.map((r, ri) => {
        let cards;
        const topRow = ri < 2;
        if (r.entries) cards = r.entries.filter((e) => state.byKey.has(e.key) && r.keys.includes(e.key)).map((e, idx) => posterCard(state.byKey.get(e.key), e, topRow && idx < 7));
        else {
          const its = r.keys.map((k) => state.byKey.get(k)).filter(Boolean);
          cards = r.kind === 'continue' ? its.map((it, idx) => wideCard(it, idx < 5)) : its.map((it, idx) => posterCard(it, null, topRow && idx < 7));
        }
        // a section heading over rows that belong together (MCU: Chronological Order, Release Order, All MCU A–Z)
        const head = r.group && r.group !== group ? `<h2 class="group-title">${esc(r.group)}</h2>` : '';
        group = r.group || null;
        const rowTitle = r.kind === 'continue'
          ? `<div class="row-head"><h2>${esc(r.title)}</h2><button class="row-clear" type="button" data-clear-cw="${state.view === 'home' ? 'all' : 'view'}" title="Clear Continue Watching">Clear all</button></div>`
          : `<h2>${esc(r.title)}</h2>`;
        return `${head}<section class="row${r.group ? ' in-group' : ''}">${rowTitle}`
          + `<div class="row-track at-start">${ARROW_PREV}<div class="scroller" data-row="${esc(`${r.kind || ''}|${r.category || ''}|${r.title}`)}">${cards.join('')}</div>${ARROW_NEXT}</div></section>`;
      }).join('');
      if (state.view === 'list') {
        html = '<section class="row"><h2>My List</h2>' + (saved.length
          ? '<div class="grid">' + saved.map(k => posterCard(state.byKey.get(k))).join('') + '</div>'
          : '<p>Choose + My List on a movie or show to save it here.</p>') + '</section>';
      } else if (state.view !== 'home') {
        const all = items.filter(inView).sort((a, b) => a.title.localeCompare(b.title));
        html += `<section class="row"><h2>All ${CATEGORY_NAMES[state.view] || ''} A–Z</h2><div class="grid">${all.map((it) => posterCard(it)).join('')}</div></section>`;
      }
      // A library update redraws the rows: each row stays scrolled where it was (Kong scrolls with the arrows).
      const kept = state.lastView === state.view ? new Map($$('.scroller[data-row]', rowsEl).map((el) => [el.dataset.row, el.scrollLeft])) : new Map();
      if (state.view === 'home') html = partyRowHtml() + html; // right above Continue Watching
      rowsEl.innerHTML = html;
      wirePartyRow();
      for (const el of $$('.scroller[data-row]', rowsEl)) if (kept.get(el.dataset.row)) el.scrollLeft = kept.get(el.dataset.row);
      state.lastView = state.view;
      setupRows(rowsEl);
    }
    for (const img of rowsEl.querySelectorAll('.card img')) {
      const replaceBroken = () => {
        img.classList.remove('waiting');
        const card = img.closest('.card');
        const it = card && state.byKey.get(card.dataset.key);
        if (!it || !img.parentNode) return;
        const tpl = document.createElement('template');
        tpl.innerHTML = fallbackArt(it, card.classList.contains('wide'));
        img.replaceWith(tpl.content.firstElementChild);
      };
      if (img.complete) {
        if (img.naturalWidth === 0) replaceBroken();
        continue;
      }
      if (img.loading !== 'lazy') img.classList.add('waiting');
      img.onload = () => img.classList.remove('waiting');
      img.onerror = replaceBroken;
    }
    renderStatus();
  }

  function renderStatus() {
    const st = state.lib.status;
    const bits = [];
    if (st.watching && st.watching.length) bits.push(`Watching ${st.watching.join(', ')} for new downloads`);
    if (st.scanning) bits.push('scanning…');
    const j = st.jobs || {};
    const KIND = { prepare: 'Preparing for iPhone', replace: 'Converting to MP4', subtitles: 'Extracting subtitles' };
    if (j.running && j.running.length) bits.push(j.running.map((r) => `${KIND[r.kind] || r.kind}: ${r.file} (${r.progress}%)`).join(' · '));
    if (j.checkingFile) bits.push(`Checking ${j.checkingFile}`);
    // Downloads with missing parts (lib/check.js), above the rows so they're seen.
    const bad = j.damaged || [];
    let note = $('#damaged');
    if (!bad.length) { if (note) note.remove(); } else {
      if (!note) { note = document.createElement('p'); note.id = 'damaged'; $('#rows').prepend(note); }
      note.textContent = `⚠️ ${bad.length === 1 ? 'A download has' : `${bad.length} downloads have`} missing or broken parts: ${bad.slice(0, 3).map((d) => d.file).join(', ')}${bad.length > 3 ? ` and ${bad.length - 3} more` : ''}. If the torrent app says ${bad.length === 1 ? 'it is' : 'they are'} finished, use Force recheck there.`;
    }
    if (j.queued) bits.push(`${j.queued} more queued`);
    if (!st.tmdb) bits.push('Add a TMDB key in config.json for posters and descriptions');
    if (st.lastError) bits.push(`⚠️ ${st.lastError}`);
    $('#status').textContent = bits.join(' · ');
  }

  // ------------------------------------------------------------ details sheet
  // `season`: the season to show first (a season card in the MCU rows), else the one you're watching, else the first.
  async function openDetails(key, season) {
    state.detailsKey = key; state.detailsSeason = season;
    let it;
    try { it = await prefetchItem(key); } catch (e) { toast(e.message); return false; }
    if (state.detailsKey !== key) return false;
    const sheet = $('#sheet');
    const playLabel = it.resume ? (it.resume.next ? `Play ${it.resume.label.replace('Next: ', '')}` : `Resume${it.resume.label ? ` ${it.resume.label}` : ''}`) : 'Play';
    const remaining = it.resume && it.resume.position && it.resume.duration ? ` <small>${fmtTime(it.resume.duration - it.resume.position)} left</small>` : '';
    const file = it.files && it.files[0];
    const tech = file ? fileTech(file) : '';
    sheet.innerHTML = `
      <button class="sheet-close" data-close aria-label="Close">${ICON_CLOSE}</button>
      <div class="sheet-hero ${it.backdrop ? '' : 'no-art'}" style="${it.backdrop ? `background-image:url('${esc(it.backdrop)}')` : `background:${fallbackBg(it)}`}">
        <div>
          ${it.logo ? `<img class="hero-logo" src="${esc(it.logo)}" alt="${esc(it.title)}">` : `<h1>${esc(it.title)}</h1>`}
          <div class="hero-actions"><button class="btn btn-play" id="d-play">${ICON_PLAY}${esc(playLabel)}${remaining}</button>${it.type === 'show' && hosting() ? `<button class="btn btn-ghost" id="d-queue">${ICON_QUEUE}Queue unwatched</button>` : ''}${listButton(it.key)}
          ${it.resume && it.resume.position ? `<button class="btn btn-ghost" id="d-restart">${ICON_RESTART}Start Over</button>` : ''}</div>
        </div>
      </div>
      <div class="sheet-body">
        <div class="sheet-cols">
          <div>
            <div class="meta">${metaLine(it)}</div>
            ${it.tagline ? `<p class="tagline">${esc(it.tagline)}</p>` : ''}
            <p>${esc(it.overview || (it.matched ? '' : 'No description yet.'))}</p>
          </div>
          <div class="side">
            ${it.type === 'movie' ? `<p><button class="linkish" id="d-watched">${movieWatched(it) ? 'Mark as not watched' : 'Mark as watched'}</button></p>` : ''}
            ${it.type === 'movie' && hosting() ? `<p><button class="linkish" data-queue="${it.resume ? it.resume.fileId : it.files[0].id}">Add to the Watch Party queue</button></p>` : ''}
            ${it.genres.length ? `<p><b>Genres:</b> ${esc(it.genres.join(', '))}</p>` : ''}
            ${tech}
            ${audioLine(it)}
            ${isOutside() ? '' : `<p><button class="linkish" id="d-fix">${it.matched ? 'Wrong title?' : 'Not recognized? Fix the title'}</button></p>`}
          </div>
        </div>
        <div id="d-fix-panel" hidden></div>
        ${it.type === 'movie' && it.files.length > 1 ? `<h3>Versions</h3><div class="versions">${it.files.map((f) => `<div class="version"><button class="btn btn-ghost btn-icon" data-version="${f.id}" aria-label="Play this version">${ICON_PLAY}</button>${badgesHtml(f.badges)} ${esc(f.name)} · ${fmtSize(f.size)}</div>`).join('')}</div>` : ''}
        ${it.type === 'show' ? seasonsHtml(it) : ''}
        ${prepNote(it)}
      </div>`;
    openModal(it.title);

    const playTarget = () => {
      if (it.type === 'movie') return { fileId: it.resume ? it.resume.fileId : it.files[0].id, start: it.resume ? it.resume.position : 0 };
      if (it.resume) return { fileId: it.resume.fileId, start: it.resume.position };
      const s = it.seasons.find((x) => x.number > 0) || it.seasons[0];
      return { fileId: s.episodes[0].id, start: 0 };
    };
    $('#d-play').onclick = () => { const t = playTarget(); playFile(t.fileId, { start: t.start, item: it }); };
    if ($('#d-restart')) $('#d-restart').onclick = () => { const t = playTarget(); playFile(t.fileId, { start: 0, item: it }); };
    $$('[data-version]', sheet).forEach((b) => { b.onclick = () => playFile(b.dataset.version, { start: 0, item: it }); });
    $$('[data-episode]', sheet).forEach((b) => {
      b.onclick = () => { const ep = findEpisode(it, b.dataset.episode); playFile(ep.id, { start: ep.progress && !ep.progress.finished ? ep.progress.position : 0, item: it }); };
    });
    const sel = $('#d-season');
    if (sel) sel.onchange = () => { $$('.episodes', sheet).forEach((el) => { el.hidden = el.dataset.season !== sel.value; }); };
    if ($('#d-fix')) $('#d-fix').onclick = () => fixMatch(it);
    if ($('#d-watched')) $('#d-watched').onclick = () => markWatched(it, it.files.map((f) => f.id), !movieWatched(it), '#d-watched');
    $$('[data-queue]', sheet).forEach((b) => { b.onclick = () => queueAdd(it, [b.dataset.queue]); });
    if ($('#d-queue')) $('#d-queue').onclick = () => queueUnwatched(it);
    $$('[data-mark]', sheet).forEach((b) => { b.onclick = () => markWatched(it, [b.dataset.mark], b.getAttribute('aria-pressed') !== 'true', `[data-mark="${b.dataset.mark}"]`); });
    $$('[data-mark-season]', sheet).forEach((b) => {
      const eps = it.seasons.find((s) => String(s.number) === b.dataset.markSeason).episodes;
      b.onclick = () => markWatched(it, eps.map((e) => e.id), !eps.every(epWatched), `[data-mark-season="${b.dataset.markSeason}"]`);
    });
    return true;
  }

  const epWatched = (e) => !!(e.progress && e.progress.finished);
  const movieWatched = (it) => it.files.some(epWatched);
  /** Watched or not, without playing it (seen elsewhere, or marked by mistake). The page is drawn again where it was. */
  async function markWatched(it, fileIds, watched, focus) {
    const sel = $('#d-season');
    const season = sel ? Number(sel.value) : undefined;
    const top = $('#modal').scrollTop;
    try { await post('/api/progress', { fileIds, watched }); } catch (e) { toast(e.message); return; }
    itemCache.clear();
    loadLibrary().catch(() => {});
    if (state.detailsKey !== it.key || !await openDetails(it.key, season)) return;
    $('#modal').scrollTop = top;
    const b = $(`#sheet ${focus}`);
    if (b && state.keyboard) b.focus({ preventScroll: true });
    toast(watched ? 'Marked as watched' : 'Marked as not watched');
  }

  // The languages a title can be heard in, when there's a choice (the player's Audio button switches between them).
  function audioLine(it) {
    const files = it.type === 'movie' ? it.files || [] : (it.seasons || []).flatMap((s) => s.episodes);
    if (!files.some((f) => f.audio && f.audio.length > 1)) return '';
    const first = (f) => (a, b) => (b.index === f.startAudio) - (a.index === f.startAudio); // the language it starts in
    const names = [...new Set(files.flatMap((f) => (f.audio || []).filter((a) => !a.extra).sort(first(f)).map((a) => a.name)))];
    const most = Math.max(...files.map((f) => (f.audio || []).length));
    return `<p><b>Audio:</b> ${esc(names.join(', '))}${names.length < 2 ? ` (${most} tracks)` : ''}</p>`;
  }
  function fallbackBg(it) { const h = hash(it.title) % 360; return `linear-gradient(120deg,hsl(${h} 45% 30%),hsl(${(h + 50) % 360} 55% 11%))`; }

  function fileTech(f) {
    const v = f.video;
    const parts = [`${v.width}×${v.height}`, (v.codec || '').toUpperCase(), v.hdr ? (v.hdr === 'DV' ? `Dolby Vision${v.dvProfile ? ` P${v.dvProfile}` : ''}` : v.hdr) : 'SDR', v.fps ? `${v.fps} fps` : null, fmtSize(f.size)];
    return `<p><b>Video:</b> ${esc(parts.filter(Boolean).join(' · '))}</p>`;
  }

  function seasonsHtml(it) {
    const seasons = it.seasons;
    const want = state.detailsKey === it.key && state.detailsSeason != null && seasons.some((s) => s.number === state.detailsSeason) ? state.detailsSeason : null;
    const current = want != null ? want : it.resume ? (findEpisode(it, it.resume.fileId) || {}).season : (seasons.find((s) => s.number > 0) || seasons[0]).number;
    const select = seasons.length > 1
      ? `<select id="d-season" aria-label="Season">${seasons.map((s) => `<option value="${s.number}" ${s.number === current ? 'selected' : ''}>${esc(s.name)}</option>`).join('')}</select>`
      : `<span style="font-size:15px;color:var(--muted)">${esc(seasons[0].name)}</span>`;
    return `<h3>Episodes ${select}</h3>${seasons.map((s) => `<div class="episodes" data-season="${s.number}" ${s.number === current ? '' : 'hidden'}><div class="season-tools"><button class="linkish" data-mark-season="${s.number}">${s.episodes.every(epWatched) ? 'Mark all as not watched' : 'Mark all as watched'}</button></div>${s.episodes.map((e) => {
      const pct = e.progress ? (e.progress.finished ? 100 : Math.round((e.progress.position / e.duration) * 100)) : 0;
      const seen = epWatched(e);
      return `<div class="ep-row"><button class="episode" data-episode="${e.id}">
        <span class="num">${e.episode}</span>
        <span class="thumb" style="background:${fallbackBg(it)}">${e.still ? `<img loading="lazy" decoding="async" src="${esc(e.still)}" alt="">` : ''}<span class="play-glyph">${ICON_PLAY}</span>${pct ? `<span class="bar"><i style="width:${pct}%"></i></span>` : ''}</span>
        <span><span class="ep-head">${esc(e.title)}<span>${fmtTime(e.duration)}</span></span><p>${esc(e.overview)}</p><span class="tech">${badgesHtml(e.badges)}</span></span>
      </button><button class="ep-mark" data-mark="${e.id}" aria-pressed="${seen}" aria-label="Episode ${e.episode} watched" title="${seen ? 'Mark as not watched' : 'Mark as watched'}">${ICON_CHECK}</button>${hosting() ? `<button class="ep-mark" data-queue="${e.id}" aria-label="Add episode ${e.episode} to the Watch Party queue" title="Add to the Watch Party queue">${ICON_QUEUE}</button>` : ''}</div>`;
    }).join('')}</div>`).join('')}`;
  }

  function findEpisode(it, fileId) {
    for (const s of it.seasons || []) for (const e of s.episodes) if (e.id === fileId) return e;
    return null;
  }

  function prepNote(it) {
    const files = it.type === 'movie' ? it.files : (it.seasons || []).flatMap((s) => s.episodes);
    const running = files.find((f) => f.prepared && f.prepared.status === 'running');
    if (running) return `<p class="prep-note">Getting this ready for iPhone without any quality loss (${Math.round(running.prepared.progress * 100)}%). You can start watching now.</p>`;
    return '';
  }

  /** "Wrong title?": TMDB's own list for a name, with posters, to pick the right one from. */
  function fixMatch(it) {
    const panel = $('#d-fix-panel');
    if (!panel.hidden) { panel.hidden = true; return; }
    panel.hidden = false;
    panel.innerHTML = `<form class="fix"><label class="fix-title">Title<input name="title" maxlength="200" required autocomplete="off" enterkeyhint="search"></label>
      <label class="fix-year">Year<input name="year" inputmode="numeric" maxlength="4" autocomplete="off"></label><button class="btn btn-ghost">Search</button></form>
      <p class="fix-status" role="status"></p><div class="fix-list"></div>`;
    const form = $('form', panel); const status = $('.fix-status', panel); const list = $('.fix-list', panel);
    form.elements.title.value = it.title;
    form.elements.year.value = it.year || '';
    const wanted = () => ({ title: form.elements.title.value.trim(), year: Number(form.elements.year.value) || null });
    let asked = 0; let saving = false;
    const choose = async (pick) => {
      if (saving) return;
      saving = true;
      $$('button', panel).forEach((b) => { b.disabled = true; });
      status.textContent = 'Changing it and getting the new artwork…';
      try {
        const r = await post(`/api/item/${encodeURIComponent(it.key)}/rematch`, { ...pick, type: it.type });
        itemCache.clear();
        await loadLibrary();
        if (state.detailsKey === it.key) openDetails(r.key);
      } catch (e) { saving = false; status.textContent = e.message; $$('button', panel).forEach((b) => { b.disabled = false; }); }
    };
    const search = async () => {
      const { title, year } = wanted();
      if (!title) return;
      const n = ++asked;
      status.textContent = 'Searching…'; list.innerHTML = '';
      let matches;
      try { matches = (await api(`/api/item/${encodeURIComponent(it.key)}/matches?title=${encodeURIComponent(title)}&year=${year || ''}`)).matches; }
      catch (e) { if (n === asked) status.textContent = e.message; return; }
      if (n !== asked || saving) return;
      status.textContent = matches.length ? 'Pick the right one:' : 'Nothing found for that name.';
      list.innerHTML = matches.map((m, i) => `<button type="button" class="fix-pick" data-pick="${i}"><span class="fix-art">${m.poster ? `<img loading="lazy" referrerpolicy="no-referrer" src="${esc(m.poster)}" alt="">` : ''}</span>
        <span><b>${esc(m.title)}${m.year ? ` (${m.year})` : ''}</b>${m.original && m.original !== m.title ? `<small>${esc(m.original)}</small>` : ''}<span class="fix-text">${esc(m.overview)}</span></span></button>`).join('')
        + `<button type="button" class="linkish" data-typed>None of these: use “${esc(title)}” as the title</button>`;
      $$('[data-pick]', list).forEach((b) => { b.onclick = () => { const m = matches[b.dataset.pick]; choose({ title: m.title, year: m.year, tmdbId: m.tmdbId }); }; });
      $('[data-typed]', list).onclick = () => choose({ title, year });
      $$('img', list).forEach((img) => { img.onerror = () => img.remove(); });
    };
    form.onsubmit = (e) => { e.preventDefault(); search(); };
    panel.scrollIntoView({ block: 'nearest' });
    search();
  }

  // Is the page being navigated by keyboard or remote rather than taps and clicks? Focus is only moved for those.
  // Player shortcuts and typing don't count: they need no focused button (public/focus.js).
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Tab' || document.activeElement?.matches('a, button, summary, [role="button"]')) state.keyboard = true;
  }, true);
  document.addEventListener('pointerdown', () => { state.keyboard = false; }, true);
  // Show the sheet, name it for screen readers and move keyboard focus into it; closing puts focus back where it was.
  function openModal(label) {
    const wasOpen = !$('#modal').hidden;
    if (!wasOpen) { state.lastFocus = document.activeElement; enterHistory('details'); }
    $('#sheet').setAttribute('aria-label', label || 'Details');
    $('#modal').hidden = false;
    document.documentElement.classList.add('locked');
    $('#modal').scrollTop = 0;
    const close = $('#sheet .sheet-close');
    if (close && state.keyboard) close.focus({ preventScroll: true });
  }
  function closeDetails(fromHistory) {
    if (!fromHistory) leaveHistory('details');
    sharing.stop();
    if (WP.modalPicker) { WP.modalPicker.destroy(); WP.modalPicker = null; }
    $('#modal').hidden = true; state.detailsKey = null; document.documentElement.classList.remove('locked');
    const back = state.lastFocus; state.lastFocus = null;
    if (back && back.isConnected && typeof back.focus === 'function') back.focus({ preventScroll: true });
  }

  // ------------------------------------------------------------ player
  const video = $('#video');
  const P = { fileId: null, plan: null, planGen: 0, offset: 0, item: null, hls: null, airplay: false, saveTimer: null, nextTimer: null, retried: false, audio: undefined, noDirect: new Set(), noHlsJs: new Set(), noWhole: new Set(), gotMeta: false, start: 0, skipDismissed: new Set(), skipActive: null };

  function currentPosition() { return (P.offset || 0) + (video.currentTime || 0); }

  // Report player events to the server's play.log (helps diagnose phones we can't see).
  function clog(event, extra = {}) {
    const body = JSON.stringify({ event, file: P.fileId, mode: P.plan && P.plan.mode, t: P.t0 ? Date.now() - P.t0 : null, pos: Math.round(video.currentTime || 0), rs: video.readyState, ns: video.networkState, ...extra });
    fetch('/api/clientlog', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body, keepalive: true }).catch(() => {});
  }

  function episodeContext(item, fileId) {
    if (!item || item.type !== 'show') return { title: item ? item.title : '', sub: '', next: null };
    const eps = item.seasons.flatMap((s) => s.episodes);
    const i = eps.findIndex((e) => e.id === fileId);
    const e = eps[i];
    return { title: item.title, sub: e ? `S${e.season}:E${e.episode} “${e.title}”` : '', next: (e && eps.slice(i + 1).find((x) => x.season !== e.season || x.episode !== e.episode)) || null }; // not another version
  }

  function showMsg(html, spin) {
    const m = $('#player-msg');
    if (!html && !spin) { m.hidden = true; return; }
    m.innerHTML = `${spin ? '<div class="spinner"></div>' : ''}${html || ''}`;
    m.hidden = false;
  }

  // iOS only lets a video start with sound if play() was first called during a tap.
  // Call this synchronously from tap handlers, before any await.
  function primeVideo() {
    if (P.primed) return;
    P.primed = true;
    try { video.load(); const p = video.play(); if (p) p.catch(() => {}); } catch { /* */ }
  }

  async function playFile(fileId, { start = 0, audio, item } = {}) {
    primeVideo();
    clearTimeout(P.nextTimer); $('#next-up').hidden = true;
    P.skipDismissed = new Set(); hideSkip();
    if (P.fileId && P.fileId !== fileId) saveProgress(true);
    P.fileId = fileId; P.item = item || P.item; P.retried = false;
    showPlayerChat();
    P.audio = audio !== undefined ? audio : savedAudio(fileAudioOf(fileId)); // undefined: the server's pick (original language)
    const ctx = episodeContext(P.item, fileId);
    $('#player-title').textContent = ctx.title;
    $('#player-sub').textContent = ctx.sub;
    $('#player').hidden = false;
    setBehindPlayer(true);
    enterHistory('player');
    document.documentElement.classList.add('locked');
    wake();
    showMsg('Starting…', true);
    await loadPlan(start);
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
    const hdrs = WP.token && WP.info && WP.info.mine ? { headers: { 'X-Party-Token': WP.token } } : undefined;
    let plan;
    try { plan = await api(`/api/play/${P.fileId}?${qs}`, hdrs); } catch (e) {
      if (P.planGen !== gen || $('#player').hidden) return;
      showMsg(`Couldn’t play this file.<br><small>${esc(e.message)}</small>`); return;
    }
    if (P.planGen !== gen || $('#player').hidden) {
      const m = plan && plan.url && plan.url.match(/\/live\/([^/]+)\//);
      if (m) post('/api/stop', { sid: m[1] }).catch(() => {});
      return;
    }
    stopLiveSession();
    P.plan = plan; P.planFile = P.fileId; // until these match, the plan and position are still the previous video's
    scrub.hidden = !(plan.duration > 1);
    slider.max = Math.max(1, Math.ceil(plan.duration || 0) - 1);
    slider.value = Math.max(0, Math.min(+slider.max, Math.round(start || 0)));
    hidePreview();
    P.offset = plan.offset || 0;
    P.t0 = Date.now();
    clog('plan', { kind: plan.kind, caps: P.airplay ? 'airplay' : CAPS, ua: navigator.userAgent.slice(0, 120) });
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

  async function attach(plan, seek) {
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
    const ctx = episodeContext(P.item, P.fileId);
    $('#player-sub').textContent = [ctx.sub, modeText(plan)].filter(Boolean).join(' · ');
    video.addEventListener('loadedmetadata', () => {
      if (P.plan !== plan) return;
      if (seek > 1) { try { video.currentTime = seek; } catch { /* */ } }
      // Tracks the browser adds itself and our copies of them come within the next half second.
      SUBS.settleUntil = Date.now() + 1500; applyDefaultSubs();
      setTimeout(() => { if (P.plan === plan) applyDefaultSubs(); }, 700);
    }, oncePlan);
    if (plan.kind === 'hls' && (!CAPS.nativeHls || useHlsJs(plan))) {
      try { await loadHlsJs(); } catch { showMsg('This browser needs hls.js, which failed to load.'); return; }
      if (P.plan !== plan) return;
      P.hls = new window.Hls({ maxBufferLength: 60, startPosition: seek > 1 ? seek : -1 });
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
    const started = video.play();
    if (started) started.then(() => showMsg(null)).catch((e) => { clog('play-rejected', { name: e && e.name }); if (e && e.name === 'NotAllowedError') showMsg('Tap ▶ to start'); });
    clearTimeout(P.watchdog);
    P.watchdog = setTimeout(() => {
      if (P.plan === plan && video.readyState < 3 && !video.error) {
        clog('slow-start');
        showMsg('Still loading. New downloads take a moment the first time.<br><small>Tap ▶ if it doesn’t start.</small>', true);
      }
    }, 15000);
    clearInterval(P.saveTimer);
    P.saveTimer = setInterval(() => { if (!video.paused) saveProgress(false); }, 10000);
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
      s.src = window.__hlsV ? `/vendor/hls.min.js?v=${window.__hlsV}` : '/vendor/hls.min.js';
      s.onload = resolve;
      s.onerror = () => { s.remove(); reject(new Error('hls.js did not load')); };
      document.head.appendChild(s);
    });
  }

  // `wait`: returns a promise that settles once the PC has it (closing the player shows the new Resume point right away).
  function saveProgress(final, wait) {
    if (!P.fileId || !P.plan || P.planFile !== P.fileId || !P.gotMeta) return Promise.resolve();
    const duration = P.plan.duration || video.duration || 0;
    const position = currentPosition();
    if (!position) return Promise.resolve();
    if (final) itemCache.clear();
    const body = JSON.stringify({ fileId: P.fileId, position, duration, final });
    if (final && !wait && navigator.sendBeacon) { navigator.sendBeacon(scoped('/api/progress'), new Blob([body], { type: 'application/json' })); return Promise.resolve(); }
    return fetch(scoped('/api/progress'), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body, keepalive: true }).catch(() => {});
  }

  function stopLiveSession() {
    const p = P.plan;
    const live = p && p.url && /^(?:\/m\/[\w-]+)?\/live\/([^/]+)\//.exec(p.url); // outside the home the address starts with /m/<key>
    if (live) post('/api/stop', { sid: live[1] }).catch(() => {});
  }

  /** Keep Tab inside the player: the page behind it can't take focus while it is open. */
  function setBehindPlayer(on) {
    for (const el of $$('#topbar, #app, #modal')) el.inert = on;
  }

  // Back from the player goes to the page of the show or movie that was playing (Kong, Dec 14 2026), also when it was
  // started from Continue Watching or the big Play button, which skip that page; it used to drop you on the home screen.
  // The player stays black until the page is ready, so the home screen doesn't flash in between, and the page shows
  // the new Resume point. Coming back to a page that was already open keeps it scrolled where it was (the episode list).
  async function closePlayer(fromHistory) {
    if ($('#player').hidden || P.closing) return;
    P.closing = true;
    P.planGen++;
    const key = (P.item && P.item.key) || state.detailsKey;
    const underneath = !$('#modal').hidden && state.detailsKey === key; // the page you started from is still open
    const keepScroll = underneath ? $('#modal').scrollTop : 0;
    if (!fromHistory && history.state && history.state.hs === 'player') {
      // take the player's step off the browser history: back to the page's own step, or the player's becomes the page's
      if (underneath || !key) leaveHistory('player');
      else history.replaceState({ hs: 'details' }, '');
    }
    const saved = saveProgress(true, true);
    stopLiveSession();
    stopAss();
    if (P.planCtl) { P.planCtl.abort(); P.planCtl = null; }
    clearInterval(P.saveTimer); clearTimeout(P.nextTimer); clearTimeout(P.watchdog);
    clearInterval(PIC.timer); hidePicChip();
    clearTimeout(idleTimer); $('#player').classList.remove('idle');
    // Remove tracks before resetting the video, or Chrome can leave the current subtitle line stuck on screen.
    $$('track', video).forEach((t) => t.remove());
    if (P.hls) { P.hls.destroy(); P.hls = null; }
    setSpeed(1);
    video.pause(); video.removeAttribute('src'); video.load();
    (P.dualUrls || []).forEach((u) => URL.revokeObjectURL(u));
    P.dualUrls = []; P.subTexts = null;
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    hideAudioMenu(); hideSubsMenu(); hideSkip(); clearReactions(); showMsg('');
    partyStopped(); hidePlayerChat();
    hidePreview(); scrub.hidden = true;
    P.fileId = null; P.plan = null;
    setBehindPlayer(false);
    if (key) {
      await Promise.race([saved, new Promise((r) => setTimeout(r, 1500))]);
      if (!P.fileId) {
        await openDetails(key, underneath ? state.detailsSeason : undefined);
        if (underneath && keepScroll) $('#modal').scrollTop = keepScroll;
      }
    }
    P.closing = false;
    if (P.fileId) return; // something else started playing meanwhile
    $('#player').hidden = true;
    if ($('#modal').hidden) document.documentElement.classList.remove('locked');
    state.dirty = false;
    loadLibrary().catch(() => {}); // Continue Watching etc. behind the page
  }

  // The browser's Back button and phone back gestures close the player, then the page, instead of leaving the app:
  // each opens a step in the browser history (state { hs: 'details' | 'player' }).
  const HIST = { skip: 0 };
  function enterHistory(layer) { if (!history.state || history.state.hs !== layer) history.pushState({ hs: layer }, ''); }
  function leaveHistory(layer) { if (history.state && history.state.hs === layer) { HIST.skip++; history.back(); } }
  window.addEventListener('popstate', () => {
    if (HIST.skip) { HIST.skip--; return; }
    if (!$('#player').hidden) closePlayer(true);
    else if (!$('#modal').hidden) closeDetails(true);
  });
  if (history.state && history.state.hs) history.replaceState(null, ''); // a reload starts on the home screen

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
    showMsg(`Playback failed${err ? ` (code ${err.code})` : ''}. Try again, or pick another version.`);
  }

  video.addEventListener('error', () => {
    if (!video.getAttribute('src')) return;
    clog('error', { code: video.error && video.error.code, msg: video.error && video.error.message });
    onVideoError();
  });
  video.addEventListener('waiting', () => { if (!video.paused) showMsg('', true); if (P.plan) clog('waiting'); });
  video.addEventListener('stalled', () => { if (P.plan) clog('stalled'); });
  video.addEventListener('loadedmetadata', () => { P.gotMeta = true; if (P.plan) clog('loadedmetadata', { dur: Math.round(video.duration || 0) }); });

  // Size the <video> box to the picture itself and keep subtitles proportional to the painted film height across
  // windowed playback, native fullscreen, docked Watch Party chat, and letterboxed movies (shared helper in subs-core.js).
  function placeVideoOverlays(dims) {
    const player = $('#player');
    const stage = $('#player-stage');
    if (!player || player.hidden || !stage) return;
    let vb; let vr;
    if (dims && dims.cw && dims.ch) {
      vb = Math.max(0, Math.round((dims.ch - dims.bh) / 2));
      vr = Math.max(0, Math.round((dims.cw - dims.bw) / 2));
    } else {
      const pr = stage.getBoundingClientRect();
      const box = video.getBoundingClientRect();
      vb = box.height > 0 ? Math.max(0, Math.round(pr.bottom - box.bottom)) : 0;
      vr = box.width > 0 ? Math.max(0, Math.round(pr.right - box.right)) : 0;
    }
    const changed = vb !== P.lastVBottom || vr !== P.lastVRight;
    if (vb !== P.lastVBottom) { P.lastVBottom = vb; stage.style.setProperty('--v-bottom', `${vb}px`); }
    if (vr !== P.lastVRight) { P.lastVRight = vr; stage.style.setProperty('--v-right', `${vr}px`); }
    if (changed && ASS.inst && typeof ASS.inst.resize === 'function') {
      try { ASS.inst.resize(); } catch { /* */ }
    }
  }
  const scheduleVideoLayout = HSSubs.observeLayout(video, $('#player-stage'), () => P.plan && P.plan.bars, placeVideoOverlays);
  // Full screen is the browser's own, from the button in the video's controls (Kong, Dec 7: one button, at the bottom).
  // Styled subtitles can't be drawn over it, so they show as plain text there, as in the iPhone's full-screen player.
  document.addEventListener('fullscreenchange', () => {
    P.nativeFs = !!document.fullscreenElement && document.fullscreenElement === video;
    if (P.nativeFs) { hideAudioMenu(); hideSubsMenu(); }
    updateAss(); scheduleVideoLayout();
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
  function storageKey(k) {
    if (!['hs.audioChoice', 'hs.subsChoice'].includes(k)) return k;
    const me = state.lib?.me;
    const key = profile || (me?.remote && me.role !== 'owner' ? me.user : '');
    return key ? k + '.' + key : k;
  }
  const store = {
    get: (k) => { try { return localStorage.getItem(storageKey(k)); } catch { return null; } },
    set: (k, v) => { try { if (v == null) localStorage.removeItem(storageKey(k)); else localStorage.setItem(storageKey(k), v); } catch { /* private mode */ } },
  };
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
      $('#player-stage').appendChild(PIC.chip);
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
    try { ({ default: JASSUB } = await import('/vendor/jassub/jassub.js')); } catch (e) {
      ASS.broken = true; clog('styled-subs-unavailable', { err: String((e && e.message) || e).slice(0, 160) }); return;
    }
    const fonts = await fetch(s.fonts).then((r) => (r.ok ? r.json() : [])).catch(() => []);
    if (gen !== ASS.gen) return;
    s.fontList = fonts;
    if (!fonts.length) { clog('styled-subs-plain', { reason: 'no fonts', script: (P.scripts && P.scripts.get(showing)) || undefined }); return; }
    try {
      const inst = new JASSUB({ video, subUrl: s.ass, fonts: fonts.map((x) => x.url), timeOffset: off, noColorCheck: ANDROID });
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
  const subsKey = () => (P.item && P.item.key) || P.fileId || '';
  const subsChoices = () => HSSubs.readChoices(store);
  function pickSubs() {
    const lang = viewer().subtitles;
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
  video.addEventListener('webkitbeginfullscreen', () => { P.nativeFs = true; updateAss(); hideAudioMenu(); hideSubsMenu(); });
  video.addEventListener('webkitendfullscreen', () => { P.nativeFs = false; updateAss(); });

  // ------------------------------------------------------------ Subtitles button
  // Top right, left of Audio: shows what's on ("English + Chinese", "Off"); its menu ticks up to two languages (Kong,
  // Dec 14 2026). With two ticked the others wait until one is unticked. The phone's own full-screen menu still works
  // and the button follows it.
  $('.player-top').insertAdjacentHTML('beforeend', '<button type="button" class="audio-btn subs-btn" id="player-subs" aria-haspopup="menu" hidden>'
    + '<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true"><rect x="3" y="5" width="18" height="14" rx="2.5" fill="none" stroke="currentColor" stroke-width="2"/>'
    + '<path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" d="M7 13h4M13 13h4M7 16h7"/></svg><span></span></button>');
  $('.player-top').insertAdjacentHTML('afterend', '<div class="audio-menu subs-menu" id="subs-menu" role="menu" aria-label="Subtitles" hidden></div>');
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
      const lang = viewer().subtitles;
      const { bases = [], track } = HSSubs.subsToRestore(subsList(), subsChoices()[subsKey()], lang && lang !== 'off' ? { base: lang } : null);
      await setSubs(bases, track);
    }
    toast(`Subtitles: ${$('#player-subs span').textContent}`);
  }
  $('#player-subs').addEventListener('click', (e) => {
    e.stopPropagation();
    hideAudioMenu();
    if (WP.quickPicker) WP.quickPicker.close();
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
  // The Audio button (top right, showing the language playing) and its menu below the top bar.
  $('.player-top').insertAdjacentHTML('beforeend', '<button type="button" class="audio-btn" id="player-audio" aria-haspopup="menu" hidden>'
    + '<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true"><path fill="currentColor" d="M3 9.5v5h3.6l4.4 4.1V5.4L6.6 9.5z"/>'
    + '<path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" d="M14.5 9a4.2 4.2 0 0 1 0 6M17.2 6.4a8 8 0 0 1 0 11.2"/></svg><span></span></button>');
  $('.player-top').insertAdjacentHTML('afterend', '<div class="audio-menu" id="audio-menu" role="menu" aria-label="Audio" hidden></div>');
  // inband: the stream is the whole file, with every track. Safari switches those itself, except while the video
  // plays on an AirPlay TV, which plays the file on its own.
  const AUD = { tracks: [], sel: 0, inband: false, settleUntil: 0, noPick: new Set(), logged: '', fixed: '' };
  const inbandNow = () => AUD.inband && !P.airplay;
  const audioKey = () => (P.item && P.item.key) || P.fileId || '';
  const audioChoices = () => HSSubs.readChoices(store, 'hs.audioChoice');
  function fileOf(fileId) {
    const it = P.item;
    const files = it ? it.files || (it.seasons || []).flatMap((s) => s.episodes) : [];
    return files.find((x) => x.id === fileId) || null;
  }
  function fileAudioOf(fileId) { const f = fileOf(fileId); return f ? f.audio : null; }
  // The track picked before for this show or movie, found again in this file by language (and name).
  function savedAudio(list) {
    const saved = audioChoices()[audioKey()]?.pick || (viewer().audio && { lang: viewer().audio });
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
    hideSubsMenu();
    if (WP.quickPicker) WP.quickPicker.close();
    if ($('#audio-menu').hidden) { renderAudioMenu(); $('#audio-menu').hidden = false; } else hideAudioMenu();
    wake();
  });
  $('#audio-menu').addEventListener('click', (e) => { const b = e.target.closest('[data-audio]'); if (b) chooseAudio(Number(b.dataset.audio)); });
  document.addEventListener('click', (e) => { if (!$('#audio-menu').hidden && !e.target.closest('#audio-menu,#player-audio')) hideAudioMenu(); });
  video.addEventListener('playing', () => { showMsg(null); P.retried = false; clearTimeout(P.watchdog); clearTimeout(P.nextTimer); $('#next-up').hidden = true; if (P.plan) clog('playing'); updateSkip(); wake(); });
  video.addEventListener('seeking', () => { clearTimeout(P.nextTimer); $('#next-up').hidden = true; });
  video.addEventListener('play', wake);
  video.addEventListener('pause', () => { saveProgress(false); wake(); });
  video.addEventListener('timeupdate', updateSkip);
  video.addEventListener('seeked', updateSkip);

  // ------------------------------------------------------------ Skip Opening / Skip Recap / Next Episode
  const ICON_SKIP = '<svg class="ico" viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path fill="currentColor" d="M5 5.5v13l9.5-6.5L5 5.5zm11.5 0h2.5v13h-2.5v-13z"/></svg>';
  function hideSkip() {
    P.skipActive = null;
    const w = $('#skip-wrap');
    if (w) { w.hidden = true; w.innerHTML = ''; }
  }
  function activeSkipAt(t) {
    if (!P.plan || !P.gotMeta || video.ended || !$('#next-up').hidden) return null;
    const dur = (P.plan && P.plan.duration) || video.duration || 0;
    const skips = P.plan.skips || [];
    for (const s of skips) {
      if ((s.kind === 'recap' || s.kind === 'opening') && t >= s.start && t < s.end - 1.5) {
        const id = `${s.kind}:${s.start}`;
        if (!P.skipDismissed.has(id)) return { id, kind: s.kind, label: s.label, end: s.end };
      }
    }
    const next = nextEpisode();
    const queued = queuedNext();
    if ((queued || next) && !P.skipDismissed.has('ending')) {
      const ed = skips.find((s) => s.kind === 'ending');
      const start = ed ? ed.start : (dur >= 600 ? dur - 60 : Infinity);
      if (t >= start && t < dur - 1) {
        if (queued) return { id: 'ending', kind: 'next', label: 'Next in Queue', sub: queueName(queued), queued };
        return { id: 'ending', kind: 'next', label: 'Next Episode', sub: `S${next.season}:E${next.episode}`, next };
      }
    }
    return null;
  }
  function doSkip(act) {
    if (!act) return;
    P.skipDismissed.add(act.id);
    hideSkip();
    if (act.queued) { playUpNext(); return; }
    if (act.kind === 'next' && act.next) {
      saveProgress(true);
      playFile(act.next.id, { item: P.item });
      return;
    }
    seekTo(act.end);
  }
  function seekTo(target) {
    if (!P.plan) return;
    const rel = target - (P.offset || 0);
    const sk = video.seekable;
    if (rel >= 0 && (P.plan.kind === 'file' || P.plan.whole || (sk.length && rel <= sk.end(sk.length - 1) + 1))) {
      try { video.currentTime = rel; } catch { /* */ }
      partyReport(true);
    } else {
      loadPlan(target);
    }
  }
  function updateSkip() {
    const act = activeSkipAt(currentPosition());
    const prev = P.skipActive;
    if ((act && act.id) === (prev && prev.id) && (act && act.sub) === (prev && prev.sub)) return; // sub: the queue can change
    P.skipActive = act;
    const w = $('#skip-wrap');
    if (!act) { w.hidden = true; w.innerHTML = ''; return; }
    w.innerHTML = `<button type="button" class="skip-btn${act.kind === 'next' ? ' primary' : ''}" id="skip-go">${act.kind === 'next' ? ICON_PLAY : ICON_SKIP}<span>${esc(act.label)}</span>${act.sub ? `<small>${esc(act.sub)}</small>` : ''}</button>`
      + `<button type="button" class="skip-dismiss" id="skip-x" aria-label="Dismiss">${ICON_CLOSE}</button>`;
    placeVideoOverlays();
    w.hidden = false;
    $('#skip-go').onclick = () => doSkip(act);
    $('#skip-x').onclick = () => { P.skipDismissed.add(act.id); hideSkip(); };
  }

  video.addEventListener('ended', () => {
    hideSkip();
    saveProgress(true);
    const next = nextEpisode();
    if (!queuedNext() && !next) return;
    const go = () => playUpNext(next);
    let n = 8;
    const box = $('#next-up');
    box.innerHTML = `${next && next.still ? `<img src="${esc(next.still)}" alt="">` : ''}<div><div class="next-in"></div><strong></strong><br><button class="btn btn-play" id="next-now">${ICON_PLAY}Play now</button></div>`;
    $('#next-now').onclick = go;
    const tick = () => {
      const q = queuedNext(); // looked up each time: the queue can change during the countdown
      if (!q && !next) { box.hidden = true; return; }
      if ($('img', box)) $('img', box).hidden = !!q;
      $('.next-in', box).textContent = `${q ? 'Next in the queue' : 'Next episode'} in ${n}`;
      $('strong', box).textContent = q ? queueName(q) : `S${next.season}:E${next.episode} ${next.title}`;
      if (n-- <= 0) go(); else P.nextTimer = setTimeout(tick, 1000);
    };
    box.hidden = false; tick();
  });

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

  // auto-hide the top bar while playing (docked Watch Party chat lives outside #player-stage so typing in chat won't wake it)
  let idleTimer = null;
  const scrub = $('#scrub'), slider = $('input', scrub), tip = $('#scrub-tip');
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
    const width = slider.clientWidth;
    if (!width) return;
    const stamp = new Date(t * 1000).toISOString().slice(t >= 3600 ? 11 : 14, 19);
    tip.hidden = false;
    $('output', tip).textContent = stamp;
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
  slider.onpointerdown = () => { clearTimeout(releaseTimer); dragging = true; previewAt(+slider.value); };
  slider.onpointermove = e => {
    if (dragging) return;
    const bounds = slider.getBoundingClientRect();
    if (!bounds.width) return;
    previewAt(slider.max * Math.max(0, Math.min(1, (e.clientX - bounds.left) / bounds.width)));
  };
  slider.oninput = () => { clearTimeout(releaseTimer); dragging = true; previewAt(+slider.value); };
  slider.onchange = () => { const target = +slider.value; hidePreview(); seekTo(target); };
  slider.onpointerleave = () => { if (!dragging) hidePreview(); };
  slider.onpointerup = () => {
    clearTimeout(releaseTimer); releaseTimer = setTimeout(hidePreview, 120);
    setTimeout(() => slider.blur()); // after the change event; a focused seek bar would never fade out
  };
  slider.onpointercancel = slider.onblur = hidePreview;
  video.addEventListener('timeupdate', () => { if (!dragging) slider.value = currentPosition(); });
  function canIdle() {
    return !video.paused && !dragging && $('#audio-menu').hidden && $('#subs-menu').hidden && !(WP.quickPicker && WP.quickPicker.isOpen());
  }
  function wake() {
    $('#player').classList.remove('idle');
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      if (canIdle()) $('#player').classList.add('idle');
    }, 2500);
  }
  ['pointermove', 'touchstart', 'keydown'].forEach((ev) => $('#player-stage').addEventListener(ev, wake, { passive: true }));
  $('#player-stage').addEventListener('pointerleave', () => {
    clearTimeout(idleTimer);
    if (canIdle()) $('#player').classList.add('idle');
  });
  $('#player-close').onclick = () => closePlayer();
  function toggleFullscreen() {
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    else if ($('#player-stage').requestFullscreen) $('#player-stage').requestFullscreen().catch(() => {});
    else if (video.webkitEnterFullscreen) video.webkitEnterFullscreen();
  }
  // Playback speed. A new stream starts at the default speed, so that follows along until the player closes. Watch Party
  // guests expect the host at 1x: hosting holds it there, also when a browser's own menu (Firefox, Safari) changes it.
  const hosting = () => !!(WP.token && WP.info && WP.info.mine);
  function setSpeed(rate) { video.defaultPlaybackRate = rate; video.playbackRate = rate; }
  const speedLocked = () => toast('Speed stays at 1× while you host a Watch Party');
  video.addEventListener('ratechange', () => {
    if (hosting() && video.playbackRate !== 1) { setSpeed(1); speedLocked(); } else video.defaultPlaybackRate = video.playbackRate;
  });
  function stepSpeed(dir) {
    if (hosting()) { speedLocked(); return; }
    setSpeed(Math.max(0.25, Math.min(2, Math.round(video.playbackRate * 4 + dir) / 4)));
    toast(`Speed ${video.playbackRate}×`);
  }
  /** One picture forward (1) or back (-1) while paused. A held key waits for each picture to show. */
  function stepFrame(dir) {
    if (!P.plan || !video.paused || video.seeking) return;
    const f = fileOf(P.fileId);
    const to = HSSubs.frameTime(video.currentTime, dir, f && f.video && f.video.fps, video.duration);
    if (to !== video.currentTime) video.currentTime = to;
  }
  // A focused <video controls> also acts on these keys itself; stop that so only the shortcuts below run.
  video.addEventListener('keydown', (e) => {
    if (![' ', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(e.key)) return;
    if (e.ctrlKey || e.metaKey || e.altKey) e.stopImmediatePropagation(); // not cancelled: the browser still needs Alt+Left
    else e.preventDefault();
  }, true);
  // While one of the video's own buttons (mute, full screen) has focus, Chrome keeps every key from the page. So once a
  // clicked one has done its job, drop its focus. Not at once: that would close the video's ⋮ menu.
  let tabbing = false, videoTabbed = false, dropTimer;
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Tab') { tabbing = true; setTimeout(() => { tabbing = false; }); }
  }, true);
  video.addEventListener('focusin', () => {
    videoTabbed = tabbing;
    hideAudioMenu(); hideSubsMenu(); // clicks on the video's own buttons don't reach the page either
  });
  const dropVideoFocus = () => {
    clearTimeout(dropTimer);
    dropTimer = setTimeout(() => { if (!videoTabbed) video.blur(); }, 300);
  };
  ['volumechange', 'play', 'pause', 'seeked', 'ratechange', 'enterpictureinpicture', 'leavepictureinpicture'].forEach((ev) => video.addEventListener(ev, dropVideoFocus));
  document.addEventListener('fullscreenchange', dropVideoFocus);
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !$('#player').hidden && WP.quickPicker && WP.quickPicker.isOpen()) { WP.quickPicker.close(); wake(); return; }
    if (e.target && e.target.closest && e.target.closest('.em-picker')) return; // Escape closes emote picker without collapsing chat
    if (!$('#player').hidden && e.key === 'Escape' && !$('#audio-menu').hidden) { hideAudioMenu(); wake(); return; }
    if (!$('#player').hidden && e.key === 'Escape' && !$('#subs-menu').hidden) { hideSubsMenu(); wake(); return; }
    if (e.key === 'Escape' && !$('#player').hidden && isPlayerChatOpen()) { WP.collapsed = true; setPlayerChatOpen(false); wake(); return; }
    if (e.target && e.target.closest && e.target.closest('.wp-send, .wp-linkbox')) return; // typing in Watch Party chat
    if ($('#player').hidden) { if (e.key === 'Escape' && !$('#modal').hidden) closeDetails(); return; }
    if (e.key === 'Escape' && !document.fullscreenElement) { closePlayer(); return; }
    if (e.target && (e.target.matches('input:not([type="range"]), textarea, select') || e.target.isContentEditable)) return;
    if (e.ctrlKey || e.metaKey || e.altKey) return; // the browser's own shortcuts (Ctrl+F, Alt+Left)
    const key = e.key.toLowerCase();
    if (key === ' ' && e.target.matches('button, a')) return; // reached with Tab: Space presses it
    const volume = { arrowup: 1, arrowdown: -1 }[key];
    if (volume && e.target.closest('[role="log"]')) return; // these scroll the chat
    if (volume || [' ', 'arrowleft', 'arrowright'].includes(key)) e.preventDefault(); // the seek bar would move by a second itself
    if (key === 'arrowright' || key === 'l') { seekTo(currentPosition() + 10); wake(); }
    if (key === 'arrowleft' || key === 'j') { seekTo(Math.max(0, currentPosition() - 10)); wake(); }
    if (volume) { toast(HSSubs.stepVolume(video, volume)); wake(); }
    if (key === ',' || key === '.') { stepFrame(key === '.' ? 1 : -1); wake(); }
    if (e.repeat) return; // held down: only seeking, volume and single pictures repeat
    if (key === ' ' || key === 'k') video.paused ? video.play() : video.pause();
    if (key === 'm') { video.muted = !video.muted; toast(video.muted ? 'Muted' : 'Sound on'); wake(); }
    if (key === 'c') { flipSubs(); wake(); }
    if (key === '<' || key === '>') { stepSpeed(key === '>' ? 1 : -1); wake(); }
    if (key === 'f') toggleFullscreen();
    if (key === 's' && P.skipActive && P.skipActive.kind !== 'next') doSkip(P.skipActive);
  });
  window.addEventListener('pagehide', () => saveProgress(true));

  // ------------------------------------------------------------ sharing outside the home
  // At home: a Sharing button opens the screen that turns it on and off and manages accounts (lib/remote.js).
  // Outside: the visitor's name and a Sign out button.
  function topActions() {
    const el = $('#top-actions');
    const me = (state.lib && state.lib.me) || {};
    if (me.remote) {
      el.innerHTML = `${partyBtn()}<span class="who">${esc(me.user)}</span><form method="post" action="/logout"><button class="top-btn" type="submit" aria-label="Sign out" title="Sign out">${ICON_EXIT}<span class="lbl">Sign out</span></button></form>`;
      const lo = $('form[action="/logout"]', el);
      if (lo) lo.addEventListener('submit', () => { store.set('hs.libCache', null); remembered.forget(); });
    } else if (me.home) {
      el.innerHTML = partyBtn();
      el.append(sharingButton(!!me.sharing?.on, sharing.open));
    } else el.innerHTML = '';
    if (me.profiles) el.append(profileButton(viewer(), () => { remembered.forget(); location.reload(); }));
    if ($('#party-btn')) $('#party-btn').onclick = openParty;
    $('#topbar').classList.toggle('has-actions', !!el.innerHTML);
  }
  async function openProfiles(ask) {
    const grid = $('#pick-grid'), form = $('#pick-form'), input = $('input', form);
    const status = $('#pick-status'), manage = $('#pick-manage'), retry = $('#pick-retry');
    const heading = $('#pick-title');
    let editing = false, target = null, busy = false, settings = {};
    let avatars = ['fox', 'bear', 'cat', 'panda', 'bunny', 'frog'];
    function options(person, index) {

      const accents = ['coral', 'mint', 'sky', 'gold', 'rose'];
      const langs = { en: 'English', ko: 'Korean', zh: 'Chinese', ja: 'Japanese', es: 'Spanish', fr: 'French', de: 'German' };
      settings = { avatar: person?.avatar || avatars[index % avatars.length], accent: person?.accent || 'coral',
        audio: person?.audio || '', subtitles: person?.subtitles || '' };
      const box = $('#pick-options');
      box.replaceChildren();
      for (const field of ['avatar', 'accent']) {
        const group = document.createElement('fieldset');
        const face = field === 'avatar';
        group.innerHTML = '<legend>' + (face ? 'Picture' : 'Accent color') + '</legend>';
        for (const value of face ? avatars : accents) {
          const button = document.createElement('button');
          button.type = 'button';
          button.title = value;
          button.setAttribute('aria-label', value);
          button.className = face ? 'choice' : 'choice swatch';
          if (face) button.innerHTML = portrait({ avatar: value });
          else button.style.background = 'var(--' + value + ')';
          button.setAttribute('aria-pressed', settings[field] === value);
          button.onclick = () => {
            settings[field] = value;
            for (const child of group.querySelectorAll('button')) child.setAttribute('aria-pressed', child === button);
          };
          group.append(button);
        }
        box.append(group);
      }
      const prefs = document.createElement('div');
      prefs.className = 'track-prefs';
      for (const field of ['audio', 'subtitles']) {
        const label = document.createElement('label');
        label.textContent = field === 'audio' ? 'Audio' : 'Subtitles';
        const select = document.createElement('select');
        select.add(new Option('Automatic', ''));
        if (field === 'subtitles') select.add(new Option('Off', 'off'));
        for (const [value, name] of Object.entries(langs)) select.add(new Option(name, value));
        select.value = settings[field];
        select.onchange = () => { settings[field] = select.value; };
        label.append(select);
        prefs.append(label);
      }
      box.append(prefs);
    }
    function draw(people) {
      heading.textContent = editing ? 'Manage profiles' : 'Who’s watching?';
      form.hidden = true;
      status.textContent = editing ? 'Choose a profile to edit.' : '';
      grid.hidden = manage.hidden = false;
      manage.textContent = editing ? 'Done' : 'Manage profiles';
      grid.replaceChildren();
      for (const person of people.concat(people.length < 8 ? [null] : [])) {
        const tile = document.createElement('button');
        tile.className = 'pick-tile';
        const icon = document.createElement('span');
        icon.setAttribute('aria-hidden', 'true');
        icon.innerHTML = person ? portrait(person) : '+';
        if (!person) tile.classList.add('pick-add');
        tile.append(icon, person ? person.name : 'Add profile');
        tile.onclick = () => {
          if (busy) return;
          if (person && !editing) return enter(person.id, true);
          target = person;
          heading.textContent = person ? 'Edit profile' : 'Add profile';
          grid.hidden = manage.hidden = true;
          form.hidden = false;
          $('#pick-remove').hidden = !person?.id;
          $('#pick-save').textContent = person ? 'Save changes' : 'Create profile';
          status.textContent = person ? '' : 'A fresh start with separate watch progress and track choices.';
          options(person, person ? 0 : people.length);
          input.value = person?.name || '';
          input.focus();
        };
        grid.append(tile);
      }
      manage.onclick = () => { if (!busy) { editing = !editing; draw(people); } };
      $('#pick-cancel').onclick = () => { if (!busy) draw(people); };
    }
    async function enter(id, picked) {
      busy = true;
      profile = id;
      const wait = setTimeout(() => { $('#library-wait').hidden = false; }, 140);
      status.textContent = 'Loading your library…';
      try {
        await loadLibrary();
        if (!state.lib) return;
        remembered.set(id, picked);
        $('#picker').hidden = true;
        loadParty().catch(() => {});
        connectEvents();
      } catch (e) {
        busy = false;
        status.textContent = e.message;
        retry.hidden = false;
      } finally {
        clearTimeout(wait);
        $('#library-wait').hidden = true;
      }
    }
    async function change(action) {
      if (busy) return;
      busy = true;
      let result;
      try { result = await post('/api/profiles', { action, id: target?.id, name: input.value, ...settings }); }
      catch (e) { busy = false; status.textContent = e.message; return; }
      if (action === 'add') return enter(result.id, true);
      openProfiles(true);
    }
    form.onsubmit = e => { e.preventDefault(); change(target ? 'rename' : 'add'); };
    $('#pick-remove').onclick = () => {
      if (target?.id && confirm('Remove ' + target.name + ' and their progress on every device?')) change('remove');
    };
    retry.onclick = () => location.reload();
    try {
      const data = await api('/api/profiles');
      $('#pick-logout').hidden = !data.remote;
      remembered = savedProfile(data.user);
      $('#pick-logout').onsubmit = remembered.forget;
      const resume = ask ? null : remembered.get();
      if (data.profiles.some(p => p.id === resume)) return enter(resume);
      if (resume !== null) remembered.forget(); // that profile was removed
      avatars = data.avatars || avatars;
      draw(data.profiles);
    } catch (e) { status.textContent = e.message; retry.hidden = false; }
  }
  const ICON_EXIT = '<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4M16 17l5-5-5-5M21 12H9"/></svg>';

  const sharing = createSharing({
    api, post, toast,
    openModal: (label) => { state.detailsKey = null; openModal(label); },
    onChange: () => api('/api/library').then((lib) => { state.lib.me = lib.me; topActions(); }).catch(() => {}),
  });

  async function clearContinueWatching(itemKeys) {
    const clearAll = itemKeys == null;
    const body = clearAll ? { clear: true } : { clear: true, itemKeys };
    const want = clearAll ? null : new Set(itemKeys);
    // Update the Continue Watching row immediately for zero-lag feel, then sync with server.
    if (state.lib) {
      for (const it of state.lib.items) { if (clearAll || want.has(it.key)) it.resume = null; }
      for (const r of state.lib.rows) {
        if (r.kind === 'continue') r.keys = clearAll ? [] : r.keys.filter((k) => !want.has(k));
      }
      state.lib.rows = state.lib.rows.filter((r) => r.kind !== 'continue' || r.keys.length);
      state.lastLibSig = '';
      render();
    }
    try {
      await post('/api/progress', body);
      toast(clearAll || itemKeys.length > 1 ? 'Continue Watching cleared' : 'Removed from Continue Watching');
      loadLibrary().catch(() => {});
    } catch (e) {
      toast(`Couldn't clear Continue Watching: ${e.message}`);
      loadLibrary().catch(() => {});
    }
  }

  // ------------------------------------------------------------ wiring
  document.addEventListener('click', (e) => {
    const clrOne = e.target.closest('[data-clear-item]');
    if (clrOne) {
      e.preventDefault(); e.stopPropagation();
      clearContinueWatching([clrOne.dataset.clearItem]);
      return;
    }
    const clrAll = e.target.closest('[data-clear-cw]');
    if (clrAll) {
      e.preventDefault(); e.stopPropagation();
      const all = clrAll.dataset.clearCw === 'all';
      const label = all ? 'all items' : `${CATEGORY_NAMES[state.view] || 'these'} items`;
      if (!confirm(`Clear ${label} from Continue Watching?`)) return;
      if (all) clearContinueWatching(null);
      else {
        const cw = rowsForView().find((r) => r.kind === 'continue');
        if (cw && cw.keys.length) clearContinueWatching(cw.keys);
      }
      return;
    }
    const save = e.target.closest('[data-list]');
    if (save) return saveTitle(save.dataset.list);
    const t = e.target.closest('[data-key],[data-play],[data-info],[data-close],[data-nav]');
    if (!t) return;
    if (t.dataset.nav) {
      e.preventDefault();
      state.view = t.dataset.nav; state.heroIdx = 0; state.query = ''; $('#search').value = ''; $('.search').classList.remove('has-q');
      $$('.nav a').forEach(a => {
        const active = a.dataset.nav === state.view;
        a.classList.toggle('active', active);
        if (active) a.setAttribute('aria-current', 'page');
        else a.removeAttribute('aria-current');
      });
      const summary = $('summary', browse);
      summary.classList.toggle('active', !!CATEGORY_NAMES[state.view]);
      if (browse.contains(t) && state.keyboard) summary.focus({ preventScroll: true });
      browse.open = false;
      render(); window.scrollTo({ top: 0, behavior: 'smooth' });
      return;
    }
    if (t.dataset.close !== undefined) return closeDetails();
    if (t.dataset.play) {
      primeVideo();
      const it = state.byKey.get(t.dataset.play);
      if (it && it.resume && t.dataset.season == null) return quickResume(it);
      return openDetails(t.dataset.play, t.dataset.season != null ? Number(t.dataset.season) : undefined).then((ok) => { if (ok && $('#d-play')) $('#d-play').click(); });
    }
    if (t.dataset.info) return openDetails(t.dataset.info, t.dataset.season != null ? Number(t.dataset.season) : undefined);
    if (t.dataset.key) {
      const it = state.byKey.get(t.dataset.key);
      if (t.dataset.resume && it && it.resume) { primeVideo(); return quickResume(it); }
      return openDetails(t.dataset.key, t.dataset.season != null ? Number(t.dataset.season) : undefined);
    }
  });
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    if (e.target && e.target.matches && e.target.matches('.card.wide[role="button"]')) {
      e.preventDefault();
      e.target.click();
    }
  });

  async function quickResume(it) {
    const full = await api(`/api/item/${encodeURIComponent(it.key)}`).catch(() => null);
    playFile(it.resume.fileId, { start: it.resume.position, item: full || it });
  }

  let searchTimer = null;
  $('#search').addEventListener('input', (e) => {
    clearTimeout(searchTimer);
    $('.search').classList.toggle('has-q', !!e.target.value);
    searchTimer = setTimeout(() => { state.query = e.target.value.trim(); render(); }, 150);
  });
  window.addEventListener('scroll', () => $('#topbar').classList.toggle('solid', window.scrollY > 40), { passive: true });
  // No hint text in the search box (Kong, Dec 8): the magnifier says what it is; screen readers get its aria-label.

  // ------------------------------------------------------------ watch party
  // One shared viewing at a time (Kong, Dec 15 2026). Whoever starts it (any real user) is the host: they play things
  // here as usual and everyone follows. "Active Watch Party" shows above Continue Watching; people with an account join
  // with one tap (the room page, public/party/), friends without one use an invite link. Server: lib/party.js.
  const WP = { req: 0, info: null, token: store.get('hs.party.host') || '', partyId: '', chat: [], pending: [], chatCid: 0, chatInited: false, localReacts: [], since: 0, state: null, timer: null, lastSig: '', lastReport: 0, unread: 0, link: null, modalPicker: null, playerPicker: null, quickPicker: null };
  const ICON_PARTY = '<svg viewBox="0 0 24 24" width="17" height="17" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2M9 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8M22 21v-2a4 4 0 0 0-3-3.9M16 3.1a4 4 0 0 1 0 7.8"/></svg>';

  async function pApi(path, data) {
    const headers = { 'Content-Type': 'application/json' };
    if (WP.token) headers['X-Party-Token'] = WP.token;
    const r = await fetch(path, { method: data === undefined ? 'GET' : 'POST', headers, body: data === undefined ? undefined : JSON.stringify(data), cache: 'no-store' });
    const body = await r.json().catch(() => ({}));
    if (r.status === 401 && body.login) { location.href = '/login'; throw new Error('Please sign in again.'); }
    if (!r.ok) { const e = new Error(body.error || r.statusText); e.status = r.status; e.body = body; throw e; }
    return body;
  }
  const partyName = () => ((state.lib && state.lib.me && state.lib.me.user) || store.get('hs.party.name') || '').trim();

  async function loadParty() {
    let info = null;
    const mine = ++WP.req;
    try { info = (await pApi('/api/party/info')).party; } catch { return; }
    if (mine !== WP.req) return; // a newer answer is on its way (e.g. the party was started while this one was asked)
    const was = WP.info;
    if (!info || !info.mine) { if (WP.token) { WP.token = ''; store.set('hs.party.host', ''); } }
    WP.info = info;
    if (hosting()) { setSpeed(1); video.setAttribute('controlslist', 'noplaybackrate'); } // hides the speed in Chrome's and Edge's menu
    else video.removeAttribute('controlslist');
    const sig = JSON.stringify([info && info.id, info && info.title, info && info.sub, info && info.mine, info && info.hasContent]);
    if (sig !== WP.lastSig) {
      WP.lastSig = sig;
      topActions();
      if (state.view === 'home' && !state.query && state.lib) render();
      if (!$('#modal').hidden && $('#sheet .party')) renderParty();
    } else if (info) { const n = $('#party-count'); if (n) n.textContent = `${info.watching} watching`; }
    if (info && info.mine) {
      startHostPoll();
      if (!$('#player').hidden) { showPlayerChat(); partyReport(true); }
    } else stopHostPoll();
    if (!info && was) { hidePlayerChat(); }
  }
  setInterval(() => { if (!document.hidden && state.lib) loadParty().catch(() => {}); }, 20000);

  function partyBtn() {
    const i = WP.info;
    return `<button class="top-btn${i ? ' on' : ''}" id="party-btn" aria-label="Watch Party" title="Watch Party">${ICON_PARTY}<span class="lbl">${i ? (i.mine ? 'Hosting' : 'Watch Party live') : 'Watch Party'}</span></button>`;
  }

  // The row above Continue Watching
  function partyRowHtml() {
    const i = WP.info;
    if (!i) return '';
    const art = i.art ? ` style="background-image:url('${esc(cardBackdrop(i.art))}')"` : '';
    const what = i.hasContent ? `${esc(i.title)}${i.sub ? ` <small>${esc(i.sub)}</small>` : ''}` : 'Waiting room: nothing playing yet';
    return `<section class="row party-row"><h2>Active Watch Party</h2><div class="party-card"><div class="pc-art${i.art ? '' : ' no-art'}"${art}></div>
      <div class="pc-info"><b>${what}</b><span>${i.mine ? 'You are hosting' : `Hosted by ${esc(i.host)}`} · <span id="party-count">${i.watching} watching</span></span></div>
      <button class="btn btn-play" id="party-join">${i.mine ? 'Manage' : 'Join'}</button></div></section>`;
  }
  function wirePartyRow() {
    const b = $('#party-join');
    if (b) b.onclick = () => (WP.info && WP.info.mine ? openParty() : joinParty());
  }
  function joinParty() { location.href = '/party'; }

  // ----- the host's side: live SSE updates (with polling fallback), reporting what plays
  function applyHostState(d) {
    if (!d) return;
    if (window.HSEmotes && !WP.emotesHooked) { WP.emotesHooked = true; HSEmotes.ensureLoaded(rehydrateHostEmotes); }
    if (d.id && WP.partyId && d.id !== WP.partyId) {
      WP.chat = []; WP.pending = []; WP.since = 0; WP.chatInited = false; WP.unread = 0;
    }
    if (d.id) WP.partyId = d.id;
    WP.state = d; WP.since = Math.max(WP.since || 0, d.chatSeq || 0);
    const wasInited = WP.chatInited;
    WP.chatInited = true;
    for (const m of d.chat || []) {
      let alreadyFloated = false;
      let pi = WP.pending.findIndex((p) => p.serverId === m.id);
      if (pi < 0 && m.kind === 'host') pi = WP.pending.findIndex((p) => !p.serverId && p.state === 'pending' && p.text === m.text);
      if (pi >= 0) {
        alreadyFloated = !!WP.pending[pi].floated;
        WP.pending[pi].adopted = true;
        WP.pending.splice(pi, 1);
      }
      if (WP.chat.some((x) => x.id === m.id)) continue;
      WP.chat.push(m);
      if (wasInited && !alreadyFloated && !reactsOff() && !$('#player').hidden && window.HSEmotes) {
        HSEmotes.spawnChatOverlay($('#react-layer'), m);
      }
      if (wasInited && m.kind !== 'system' && m.kind !== 'host' && !chatVisible()) WP.unread++;
    }
    if (WP.chat.length > 200) WP.chat.splice(0, WP.chat.length - 200);
    updateParty();
  }
  function startHostPoll() {
    if (!WP.token) return;
    clearTimeout(WP.esRetry); WP.esRetry = null;
    if (WP.es && WP.es.readyState === 2) { try { WP.es.close(); } catch { /* */ } WP.es = null; }
    if (!WP.es && typeof EventSource !== 'undefined') {
      const es = new EventSource(`/api/party/events?since=${WP.since || 0}&pt=${encodeURIComponent(WP.token)}`);
      WP.es = es;
      es.onopen = () => { if (WP.es === es) { WP.esOpen = true; WP.esBackoff = 0; } };
      es.addEventListener('sync', (ev) => {
        if (WP.es !== es) return;
        WP.esOpen = true; WP.esBackoff = 0;
        try { applyHostState(JSON.parse(ev.data)); } catch { /* */ }
      });
      es.addEventListener('react', (ev) => {
        if (WP.es !== es) return;
        try { onHostReactEvent(JSON.parse(ev.data)); } catch { /* */ }
      });
      es.addEventListener('ended', () => {
        if (WP.es !== es) return;
        WP.token = ''; store.set('hs.party.host', ''); stopHostPoll(); loadParty().catch(() => {});
      });
      es.onerror = () => {
        if (WP.es !== es) return;
        WP.esOpen = false;
        if (es.readyState === 2) {
          try { es.close(); } catch { /* */ }
          WP.es = null;
          WP.esBackoff = Math.min(15000, (WP.esBackoff || 1500) * 2);
          clearTimeout(WP.esRetry);
          WP.esRetry = setTimeout(() => { if (WP.token && WP.info && WP.info.mine) startHostPoll(); }, WP.esBackoff);
        }
      };
    }
    if (!WP.timer) { WP.timer = setInterval(() => { if (!WP.esOpen) pollHost(); }, 3000); if (!WP.es) pollHost(); }
  }
  function stopHostPoll() {
    clearInterval(WP.timer); WP.timer = null;
    clearTimeout(WP.esRetry); WP.esRetry = null; WP.esBackoff = 0;
    if (WP.es) { try { WP.es.close(); } catch { /* */ } WP.es = null; }
    WP.esOpen = false; WP.state = null; WP.partyId = ''; WP.since = 0; WP.chat = []; WP.pending = []; WP.chatInited = false; WP.unread = 0; WP.localReacts = []; WP.collapsed = false;
    const plog = $('#wp-plog');
    if (plog) { plog.textContent = ''; plog._seen = 0; plog._partyId = ''; }
    const pu = $('#wp-pusers');
    if (pu) { pu.hidden = true; pu.textContent = ''; pu._sig = ''; }
    const mp = $('#wp-people');
    if (mp) mp._sig = '';
    const pub = $('#wp-pusers-btn');
    if (pub) pub.classList.remove('active');
    if (plog) plog.hidden = false;
    hidePlayerChat();
  }
  async function pollHost() {
    if (!WP.token) return;
    try {
      applyHostState(await pApi(`/api/party/state?since=${WP.since}`));
    } catch (e) {
      if (e.status === 401 || e.status === 410 || e.status === 404) { WP.token = ''; store.set('hs.party.host', ''); stopHostPoll(); loadParty().catch(() => {}); }
    }
  }
  function chatVisible() { return (!$('#modal').hidden && !!$('#wp-log')) || isPlayerChatOpen(); }

  function partyReport(force) {
    if (!WP.token || !WP.info || !WP.info.mine || !P.fileId || !P.plan || P.planFile !== P.fileId) return;
    const now = Date.now();
    if (!force && now - WP.lastReport < 900) return;
    WP.lastReport = now;
    const ctx = episodeContext(P.item, P.fileId);
    // Until the video has loaded, currentTime can still be the previous one's. While the host's initial resume seek hasn't
    // settled yet, send P.start (paused) so guests don't start at 0s and jump.
    const cur = currentPosition();
    const pos = !P.gotMeta || (video.paused && cur < 1 && P.start > 1) ? P.start : cur;
    const body = {
      fileId: P.fileId, itemKey: (P.item && P.item.key) || '', title: ctx.title, sub: ctx.sub,
      art: (P.item && (P.item.backdrop || P.item.poster)) || '', pos, duration: P.plan.duration || video.duration || 0,
      playing: !video.paused && !video.ended && P.gotMeta && !video.seeking,
    };
    pApi('/api/party/host', body).catch(() => {});
  }
  function partyStopped() { if (WP.token && WP.info && WP.info.mine) pApi('/api/party/host', { idle: true }).catch(() => {}); }
  ['play', 'pause', 'seeked', 'playing', 'ratechange', 'loadedmetadata', 'ended'].forEach((ev) => video.addEventListener(ev, () => partyReport(true)));
  setInterval(() => { if (WP.token && WP.info && WP.info.mine && !$('#player').hidden) partyReport(false); }, 2000);

  // ----- the queue: kept by the server, started by this player
  const ICON_QUEUE = '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" d="M4 6h16M4 12h9M4 18h9M18 12v8M14 16h8"/></svg>';
  const partyQueue = () => (hosting() && WP.state && WP.state.queue) || [];
  const queuedNext = () => HSSubs.queueNext(partyQueue());
  /** The show's own next episode, unless the queue already played it: the two could take turns forever. */
  function nextEpisode() {
    const { next } = episodeContext(P.item, P.fileId);
    const played = partyQueue().filter((q) => q.watched).map((q) => q.fileId);
    return next && !HSSubs.versionIds(P.item.seasons.flatMap((s) => s.episodes), next.id).some((id) => played.includes(id)) ? next : null;
  }
  const ICON_GRIP = '<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" d="M5 8h14M5 12h14M5 16h14"/></svg>';
  const queueName = (q) => (q.sub ? `${q.title} · ${q.sub}` : q.title);
  const queuedIds = () => new Set(WP.state ? WP.state.queue.filter((q) => !q.watched).map((q) => q.fileId) : []); // watched ones can be queued again
  /** Queue these files, in this order. Queued ones are sent too, so the server can put them in line with the new ones. */
  async function queueAdd(it, ids) {
    if (!WP.state) await pollHost(); // just after a reload: what plays and what is queued isn't known yet
    const { state: now, queue = [], queueMax = 20 } = WP.state || {};
    const queued = queuedIds();
    // One entry per episode or movie, whichever version: all of a movie's files are the same movie.
    const versions = (id) => (it.type === 'movie' ? it.files.map((f) => f.id) : HSSubs.versionIds(it.seasons.flatMap((s) => s.episodes), id));
    const isPlaying = (same) => !!now && same.includes(now.fileId);
    const fresh = ids.filter((id) => {
      const same = versions(id);
      return !same.some((v) => queued.has(v)) && (!isPlaying(same) || queue.some((q) => q.watched && same.includes(q.fileId)));
    });
    const send = new Set(fresh.slice(0, queueMax));
    const files = ids.filter((id) => queued.has(id) || send.has(id)).map((id) => ({ fileId: id, sub: episodeContext(it, id).sub }));
    if (!files.length) { toast(isPlaying(versions(ids[0])) ? 'Already playing' : 'Already in the Watch Party queue'); return; }
    try {
      const { added } = await pApi('/api/party/queue', { title: it.title, files });
      const left = fresh.length - added;
      toast(!fresh.length ? 'Already in the Watch Party queue' : !left ? 'Added to the Watch Party queue'
        : added ? `Added ${added}. The queue holds ${queueMax}, so ${left} didn’t fit.` : `The queue is full (${queueMax} titles). Remove some to add more.`);
    } catch (e) { toast(e.message); }
    if (!WP.esOpen) pollHost();
  }
  async function queueUnwatched(it) {
    if (!WP.state) await pollHost();
    const eps = it.seasons.flatMap((s) => s.episodes); // by season and episode, specials last
    const now = WP.state && WP.state.state;
    const ids = HSSubs.episodesToQueue(eps, queuedIds(), now && now.fileId);
    if (ids.length) queueAdd(it, ids); else toast('No other unwatched episodes');
  }
  async function queueDrop(change) {
    const r = await pApi('/api/party/queue', change);
    if (!WP.esOpen) pollHost();
    return r;
  }
  /** Play the next queued title whose file is there, else this episode. */
  async function playUpNext(next) {
    for (let q = queuedNext(); q; q = queuedNext()) if (await playQueued(q)) return;
    if (next) playFile(next.id, { item: P.item }); else $('#next-up').hidden = true;
  }
  /** @returns {boolean} false when its file is missing: it stays in the queue, marked */
  async function playQueued(q) {
    primeVideo();
    clearTimeout(P.nextTimer); $('#next-up').hidden = true; // or the countdown could start something too while this one loads
    try {
      const { fileId, itemKey } = await queueDrop({ take: q.id });
      if (!fileId) {
        if (WP.state) WP.state.queue = WP.state.queue.map((x) => (x.id === q.id ? { ...x, missing: true } : x)); // the server's update may come later
        toast(`“${queueName(q)}” is missing its file`);
        return false;
      }
      const item = await prefetchItem(itemKey);
      const { progress: p } = findEpisode(item, fileId) || (item.files || []).find((f) => f.id === fileId) || {};
      await playFile(fileId, { start: p && !p.finished ? p.position : 0, item });
    } catch (e) { toast(e.message); }
    return true;
  }
  function renderQueue(box, queue) {
    if (!box || box._dragging) return;
    drawQueue(box, queue);
    const now = $('.wp-qplaying', box);
    if (!now) box._now = null;
    else if (box.clientHeight && box._now !== now.dataset.qid) { // bring what plays into view, also when the chat is opened later
      box._now = now.dataset.qid;
      box.scrollTop += now.getBoundingClientRect().top - box.getBoundingClientRect().top - 40;
    }
  }
  function drawQueue(box, queue) {
    const sig = JSON.stringify(queue);
    if (box._sig === sig) return;
    box._sig = sig;
    const held = document.activeElement && box.contains(document.activeElement) && document.activeElement.dataset.qgrip;
    box.innerHTML = queue.length ? `<h3>Queue <button class="linkish" data-qclear>Clear queue</button></h3>${queue.map((q) => `<div class="wp-person${q.missing ? ' wp-qmissing' : ''}${q.watched ? ' wp-qwatched' : ''}${q.playing ? ' wp-qplaying' : ''}" data-qid="${q.id}"${q.playing ? ' aria-current="true"' : ''}><button class="wp-qgrip" data-qgrip="${q.id}" title="Drag to reorder" aria-label="Move ${esc(queueName(q))}: drag, or press the up and down arrow keys">${ICON_GRIP}</button><span class="wp-qname">${esc(q.title)} <small>${esc(q.sub)}${q.missing ? ' File missing' : ''}${q.watched ? ' ✓ Watched' : ''}${q.playing ? ' Playing' : ''}</small></span>${q.missing || (q.playing && !$('#player').hidden) ? '' : `<button class="linkish" data-qplay="${q.id}" aria-label="Play ${esc(queueName(q))}">Play</button>`}<button class="linkish" data-qdrop="${q.id}" aria-label="Remove ${esc(queueName(q))}">Remove</button></div>`).join('')}`
      : '<h3>Queue</h3><p class="hint">Nothing queued. While you host, the pages of movies and shows have buttons to add to the queue.</p>';
    const of = (id) => queue.find((q) => q.id === Number(id));
    $$('[data-qplay]', box).forEach((b) => { b.onclick = () => playQueued(of(b.dataset.qplay)); });
    $$('[data-qdrop]', box).forEach((b) => { b.onclick = () => queueDrop({ remove: Number(b.dataset.qdrop) }).catch((e) => toast(e.message)); });
    if ($('[data-qclear]', box)) $('[data-qclear]', box).onclick = () => queueDrop({ clear: true }).catch((e) => toast(e.message));
    $$('[data-qgrip]', box).forEach((b) => {
      b.onpointerdown = (e) => { if (e.button === 0) dragQueued(box, b.closest('[data-qid]'), e); };
      b.onkeydown = (e) => {
        const step = { ArrowUp: -1, ArrowDown: 1 }[e.key];
        if (!step) return;
        e.preventDefault(); e.stopPropagation(); // not the volume
        const i = queue.findIndex((q) => q.id === Number(b.dataset.qgrip));
        if (queue[i + step]) moveQueued(box, queue[i].id, queue[step < 0 ? i - 1 : i + 2]);
      };
    });
    if (held && $(`[data-qgrip="${held}"]`, box)) $(`[data-qgrip="${held}"]`, box).focus();
  }
  const redrawQueue = (box) => { box._sig = ''; renderQueue(box, WP.state ? WP.state.queue : []); };
  /** @param next the entry it goes above; none: to the end */
  function moveQueued(box, id, next) {
    queueDrop({ move: id, before: next ? next.id : 0 }).catch((e) => { toast(e.message); redrawQueue(box); });
  }
  function dragQueued(box, row, e) {
    let { clientY: y } = e;
    const after = row.nextElementSibling;
    box._dragging = true; // updates wait until it is dropped
    box.setPointerCapture(e.pointerId); // the box, since moving the row would end its own capture
    row.classList.add('wp-qdragged');
    const follow = () => {
      const { top, bottom } = box.getBoundingClientRect();
      if (y < top + 45) box.scrollTop -= 8; else if (y > bottom - 20) box.scrollTop += 8;
      const next = $$('[data-qid]', box).find((r) => { const b = r.getBoundingClientRect(); return r !== row && b.top + b.height / 2 > y; }) || null;
      if (row.nextElementSibling !== next) box.insertBefore(row, next);
    };
    // A timer, so that the list keeps scrolling while the pointer rests at its edge.
    const timer = setInterval(() => { if (box.isConnected) follow(); else clearInterval(timer); }, 30);
    box.onpointermove = (ev) => { y = ev.clientY; };
    box.onpointerup = box.onpointercancel = (ev) => {
      clearInterval(timer);
      follow(); // a quick drag can end before the timer runs
      box._dragging = false;
      box.onpointermove = box.onpointerup = box.onpointercancel = null;
      row.classList.remove('wp-qdragged');
      const next = row.nextElementSibling;
      if (ev.type === 'pointercancel' || next === after) redrawQueue(box);
      else moveQueued(box, Number(row.dataset.qid), next && { id: Number(next.dataset.qid) });
    };
  }

  // ----- the panel (top-right button)
  function openParty() {
    state.detailsKey = null;
    $('#sheet').innerHTML = `<button class="sheet-close" data-close aria-label="Close">${ICON_CLOSE}</button><div class="sheet-body party"></div>`;
    openModal('Watch Party');
    renderParty();
    loadParty().catch(() => {});
  }
  function renderParty() {
    const box = $('#sheet .party');
    if (!box) return;
    if (WP.modalPicker) { WP.modalPicker.destroy(); WP.modalPicker = null; }
    const i = WP.info;
    WP.link = null;
    if (!i) {
      const outside = isOutside();
      box.innerHTML = `<h2>Watch Party</h2>
        <p class="hint">Watch the same thing at the same time as your friends, with a chat. You pick what to play, everyone else follows you. Only one watch party can run at a time.</p>
        ${outside ? '' : `<label class="wp-field">Your name in the chat <input id="wp-name" maxlength="24" value="${esc(store.get('hs.party.name') || '')}" autocomplete="nickname" spellcheck="false"></label>`}
        <button class="btn btn-play" id="wp-start">Start a Watch Party</button>`;
      $('#wp-start').onclick = async () => {
        const nameEl = $('#wp-name');
        const name = outside ? partyName() : (nameEl ? nameEl.value.trim() : '');
        if (!name) { if (nameEl) nameEl.focus(); return; }
        if (!outside) store.set('hs.party.name', name);
        $('#wp-start').disabled = true;
        try {
          const r = await pApi('/api/party/start', { name });
          WP.token = r.token; store.set('hs.party.host', r.token); WP.since = 0; WP.chat = []; WP.req++;
        } catch (e) { toast(e.message); }
        await loadParty().catch(() => {});
        if (WP.info && WP.info.mine) { WP.lastSig = ''; renderParty(); }
        else { const b = $('#wp-start'); if (b) b.disabled = false; }
      };
    } else if (!i.mine) {
      box.innerHTML = `<h2>Active Watch Party</h2><p class="hint">${esc(i.host)} is hosting${i.hasContent ? `: ${esc(i.title)}${i.sub ? ` · ${esc(i.sub)}` : ''}` : ' (waiting room)'}. ${i.watching} watching.</p>
        <button class="btn btn-play" id="wp-join">Join the Watch Party</button>`;
      $('#wp-join').onclick = joinParty;
    } else {
      box.innerHTML = `<h2>Your Watch Party</h2>
        <p class="hint">Close this and play something: it plays for everyone, in sync. Pausing and seeking carry over too.</p>
        <div id="wp-queue"></div>
        <h3>Invite friends</h3>
        <div id="wp-link"><p class="hint">Loading the link…</p></div>
        <p class="hint">Everyone uses this same link (up to 10 people). It stops working when the party ends, which is 12 hours after it started at the latest. Nobody without the link can find or join. If it leaks, make a new one: the old link stops working, and people already inside stay.</p>
        <p class="hint" id="wp-ends"></p>
        <h3>Who's here <span id="wp-count" class="hint"></span></h3><div id="wp-people" class="wp-people"></div>
        <h3>Chat</h3><div class="wp-log" id="wp-log" role="log" aria-live="polite"></div>
        <form class="wp-send" id="wp-send" autocomplete="off"><input id="wp-msg" maxlength="500" placeholder="Say something" aria-label="Message"><button class="btn btn-ghost small" type="submit">Send</button></form>
        <div class="wp-end"><button class="btn btn-ghost" id="wp-end">End the Watch Party</button></div>`;
      showLink(false);
      $('#wp-send').onsubmit = (ev) => { ev.preventDefault(); sendChat($('#wp-msg')); };
      WP.modalPicker = window.HSEmotes ? HSEmotes.attachInput({
        form: $('#wp-send'), input: $('#wp-msg'),
        isOverlayOff: reactsOff, onToggleOverlay: toggleReacts,
      }) : null;
      $('#wp-end').onclick = async () => {
        if (!confirm('End the Watch Party for everyone?')) return;
        try { await pApi('/api/party/end', {}); } catch (e) { toast(e.message); }
        WP.token = ''; store.set('hs.party.host', ''); stopHostPoll(); hidePlayerChat();
        await loadParty().catch(() => {});
        renderParty();
      };
      WP.unread = 0;
      updateParty();
    }
  }
  async function showLink(renew) {
    try {
      const r = await pApi('/api/party/invite', renew ? { renew: true } : {});
      WP.link = r; paintLink();
      if (renew) toast('New link made. The old one no longer works.');
    } catch (e) { toast(e.message); }
  }
  function paintLink() {
    const box = $('#wp-link'); const r = WP.link;
    if (!box) return;
    if (!r) { box.innerHTML = ''; return; }
    box.innerHTML = `<div class="wp-linkbox"><input id="wp-url" readonly value="${esc(r.url)}" aria-label="Invite link"><button class="btn btn-ghost small" id="wp-copy">Copy</button></div>
      <div class="wp-row"><button class="linkish" id="wp-renew">Make a new link</button></div>
      ${r.outside ? '' : '<p class="share-alert">Sharing is off, so this link only works on your home Wi-Fi. Turn on Sharing (the button at the top) so friends elsewhere can use it, then it will work.</p>'}`;
    $('#wp-copy').onclick = async () => {
      const input = $('#wp-url');
      try { await navigator.clipboard.writeText(r.url); } catch { input.select(); try { document.execCommand('copy'); } catch { /* select it for them */ } }
      toast('Link copied');
    };
    $('#wp-url').onfocus = (e) => e.target.select();
    $('#wp-renew').onclick = () => { if (confirm('Make a new link? The current one will stop working.')) showLink(true); };
  }
  const cleanChatText = (s) => Array.from(String(s == null ? '' : s).normalize('NFC')
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, '')
    .replace(/[ \t]+/g, ' ').trim()).slice(0, 500).join('');
  const hostChatName = () => (WP.state && WP.state.you && WP.state.you.name) || (WP.info && WP.info.host) || partyName() || 'Host';
  function buildHostMsgRow(m) {
    const row = document.createElement('div');
    row.className = `wp-msg ${m.kind}`;
    if (m.kind === 'system') row.textContent = m.text;
    else {
      if (m.t && window.HSEmotes) {
        const tm = document.createElement('time');
        tm.className = 'msg-time';
        tm.textContent = HSEmotes.formatTime(m.t);
        row.appendChild(tm);
      }
      if (m.kind === 'host') { const t = document.createElement('em'); t.textContent = 'HOST'; row.appendChild(t); }
      const b = document.createElement('b'); b.textContent = `${m.name}:`; b.style.color = `hsl(${hash(m.name) % 360} 70% 72%)`; row.appendChild(b);
      row.appendChild(document.createTextNode(' '));
      const s = document.createElement('span');
      s.className = 'msg-txt';
      s.setAttribute('data-raw', m.text);
      if (window.HSEmotes) HSEmotes.renderText(s, m.text); else s.textContent = m.text;
      row.appendChild(s);
    }
    return row;
  }
  function rehydrateHostEmotes() {
    if (!window.HSEmotes) return;
    for (const el of [$('#wp-log'), WP.pchat ? $('#wp-plog') : null]) {
      if (!el) continue;
      for (const s of Array.from(el.querySelectorAll('.msg-txt[data-raw]'))) {
        HSEmotes.renderText(s, s.getAttribute('data-raw') || '');
      }
    }
  }
  function syncHostPendingInto(el) {
    if (!el) return;
    const byCid = new Map();
    for (const child of Array.from(el.children)) {
      const cid = child.getAttribute && child.getAttribute('data-cid');
      if (cid) byCid.set(cid, child);
    }
    const alive = new Set();
    for (const p of WP.pending) {
      const key = String(p.cid);
      alive.add(key);
      let row = byCid.get(key);
      if (!row) {
        row = buildHostMsgRow(p);
        row.setAttribute('data-cid', key);
        el.appendChild(row);
      }
      row.classList.toggle('pending', p.state === 'pending');
      row.classList.toggle('failed', p.state === 'failed');
      let err = row.querySelector('.wp-msg-err');
      if (p.state === 'failed') {
        if (!err) {
          err = document.createElement('div'); err.className = 'wp-msg-err';
          const badge = document.createElement('i'); badge.textContent = '!'; badge.setAttribute('aria-hidden', 'true'); err.appendChild(badge);
          const note = document.createElement('span'); note.className = 'wp-msg-err-txt'; err.appendChild(note);
          const retry = document.createElement('button'); retry.type = 'button'; retry.textContent = 'Retry';
          retry.onclick = () => deliverHostChat(p);
          err.appendChild(retry);
          const del = document.createElement('button'); del.type = 'button'; del.textContent = 'Dismiss';
          del.onclick = () => { WP.pending = WP.pending.filter((x) => x !== p); syncHostChats(false); };
          err.appendChild(del);
          row.appendChild(err);
        }
        const nt = err.querySelector('.wp-msg-err-txt');
        if (nt) nt.textContent = p.error || 'Failed to send';
      } else if (err) err.remove();
    }
    for (const [cid, node] of byCid) if (!alive.has(cid)) node.remove();
  }
  function syncHostChats(scroll) {
    for (const el of [$('#wp-log'), WP.pchat ? $('#wp-plog') : null]) {
      if (!el) continue;
      syncHostPendingInto(el);
      if (scroll) el.scrollTop = el.scrollHeight;
    }
  }
  function chatInto(el) {
    if (!el) return;
    const pid = (WP.state && WP.state.id) || WP.partyId || '';
    if (pid && el._partyId && el._partyId !== pid) { el.textContent = ''; el._seen = 0; }
    if (pid) el._partyId = pid;
    const near = el.scrollHeight - el.scrollTop - el.clientHeight < 80 || !el._seen;
    let anchor = null;
    for (const c of el.children) { if (c.getAttribute && c.getAttribute('data-cid')) { anchor = c; break; } }
    for (const m of WP.chat) {
      if (m.id <= (el._seen || 0)) continue;
      el._seen = m.id;
      const row = buildHostMsgRow(m);
      if (anchor) el.insertBefore(row, anchor); else el.appendChild(row);
    }
    syncHostPendingInto(el);
    while (el.children.length > 300 && !(el.firstChild.getAttribute && el.firstChild.getAttribute('data-cid'))) el.removeChild(el.firstChild);
    if (near) el.scrollTop = el.scrollHeight;
  }
  function renderPlayerUsers(d, pSig) {
    const cnt = $('#wp-pcount');
    if (cnt) cnt.textContent = String((d.people || []).length);
    const box = $('#wp-pusers');
    if (!box || box._sig === pSig) return;
    box._sig = pSig;
    box.textContent = '';
    const head = document.createElement('div'); head.className = 'wp-pu-head';
    head.textContent = `Users in Chat · ${(d.people || []).length}`;
    box.appendChild(head);
    const hosts = (d.people || []).filter((p) => p.kind === 'host');
    const viewers = (d.people || []).filter((p) => p.kind !== 'host');
    const addGroup = (label, list) => {
      if (!list.length) return;
      const g = document.createElement('div'); g.className = 'wp-pu-sec'; g.textContent = label; box.appendChild(g);
      for (const p of list) {
        const row = document.createElement('div'); row.className = 'wp-pu-row';
        if (p.kind === 'host') { const em = document.createElement('em'); em.textContent = 'HOST'; row.appendChild(em); }
        const nm = document.createElement('b'); nm.textContent = p.name; nm.style.color = `hsl(${hash(p.name) % 360} 70% 72%)`; row.appendChild(nm);
        const tag = p.kind === 'host' ? 'you' : p.kind === 'guest' ? 'invite' : 'Home Stream';
        const sm = document.createElement('small'); sm.textContent = tag; row.appendChild(sm);
        if (p.kind !== 'host') {
          const k = document.createElement('button'); k.type = 'button'; k.className = 'wp-pu-kick'; k.textContent = 'Remove';
          k.onclick = async () => { try { await pApi('/api/party/kick', { id: p.id }); if (!WP.esOpen) pollHost(); } catch (e) { toast(e.message); } };
          row.appendChild(k);
        }
        box.appendChild(row);
      }
    };
    addGroup('Host', hosts);
    addGroup('Viewers', viewers);
  }
  function updateParty() {
    const d = WP.state;
    if (!d) return;
    const pSig = (d.people || []).map((p) => `${p.id}:${p.name}:${p.kind}`).join('|');
    const people = $('#wp-people');
    if (people && people._sig !== pSig) {
      people._sig = pSig;
      people.textContent = '';
      for (const p of d.people) {
        const row = document.createElement('div'); row.className = 'wp-person';
        const n = document.createElement('span'); n.textContent = `${p.name}${p.kind === 'host' ? ' (you, host)' : ''}`; row.appendChild(n);
        const t = document.createElement('small'); t.textContent = p.kind === 'guest' ? 'invite link' : p.kind === 'member' ? 'Home Stream' : ''; row.appendChild(t);
        if (p.kind !== 'host') {
          const k = document.createElement('button'); k.className = 'linkish'; k.textContent = 'Remove';
          k.onclick = async () => { try { await pApi('/api/party/kick', { id: p.id }); if (!WP.esOpen) pollHost(); } catch (e) { toast(e.message); } };
          row.appendChild(k);
        }
        people.appendChild(row);
      }
      const c = $('#wp-count'); if (c) c.textContent = `· ${d.people.length} of ${d.max || 10} here`;
      const en = $('#wp-ends'); if (en && d.endsAt) en.textContent = `The party ends at ${new Date(d.endsAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}.`;
    }
    renderQueue($('#wp-queue'), d.queue);
    chatInto($('#wp-log'));
    if (WP.pchat) { $('#wp-pqueue').hidden = !d.queue.length; renderQueue($('#wp-pqueue'), d.queue); chatInto($('#wp-plog')); renderPlayerUsers(d, pSig); }
    const dot = $('#wp-chat-dot'); if (dot) dot.hidden = !WP.unread;
  }
  async function deliverHostChat(p) {
    p.state = 'pending'; p.error = '';
    syncHostChats(true);
    try {
      const r = await pApi('/api/party/chat', { text: p.text });
      if (p.adopted || !WP.pending.includes(p)) return;
      const id = r && r.id ? r.id : null;
      if (id && WP.chat.some((x) => x.id === id)) {
        p.adopted = true;
        WP.pending = WP.pending.filter((x) => x !== p);
      } else {
        p.serverId = id;
        p.state = 'confirmed';
      }
      syncHostChats(false);
      if (!WP.esOpen) pollHost();
    } catch (e) {
      if (p.adopted || !WP.pending.includes(p)) return;
      p.state = 'failed';
      p.error = (e && e.message) || 'Failed to send';
      syncHostChats(true);
    }
  }
  function sendChat(inputOrText) {
    const isStr = typeof inputOrText === 'string';
    const text = cleanChatText(isStr ? inputOrText : inputOrText.value);
    if (!text) return;
    if (!isStr) {
      inputOrText.value = '';
      if (WP.modalPicker && inputOrText.id === 'wp-msg') WP.modalPicker.clear();
      if (WP.playerPicker && inputOrText.id === 'wp-pmsg') {
        WP.playerPicker.clear();
        const pu = $('#wp-pusers'); const pl = $('#wp-plog'); const pub = $('#wp-pusers-btn');
        if (pu && !pu.hidden) { pu.hidden = true; if (pl) pl.hidden = false; if (pub) pub.classList.remove('active'); }
      }
    }
    if (WP.modalPicker) WP.modalPicker.close();
    if (WP.playerPicker) WP.playerPicker.close();
    const p = { cid: ++WP.chatCid, t: Date.now(), name: hostChatName(), kind: 'host', text, state: 'pending', serverId: null, error: '', adopted: false, floated: false };
    if (window.HSEmotes) {
      HSEmotes.noteUsedFromText(text);
      if (!reactsOff() && !$('#player').hidden) p.floated = HSEmotes.spawnChatOverlay($('#react-layer'), p);
    }
    WP.pending.push(p);
    deliverHostChat(p);
  }

  // ----- the host's chat and floating reactions / 7TV emotes while the video is on screen
  const ICON_CHAT = '<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round" d="M4 5.5A2.5 2.5 0 0 1 6.5 3h11A2.5 2.5 0 0 1 20 5.5v8A2.5 2.5 0 0 1 17.5 16H9l-5 4v-4.5z"/></svg>';
  const ICON_REACT = '<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true"><circle cx="12" cy="12" r="9" fill="none" stroke="currentColor" stroke-width="2"/><circle cx="9" cy="10" r="1.2" fill="currentColor"/><circle cx="15" cy="10" r="1.2" fill="currentColor"/><path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" d="M8.5 14.5a4.5 4.5 0 0 0 7 0"/></svg>';
  const ICON_COLLAPSE = '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" d="M5 12h11M12 7l5 5-5 5M19 5v14"/></svg>';
  const ICON_USERS = '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" d="M16 20v-1.5a3.5 3.5 0 0 0-3.5-3.5h-5A3.5 3.5 0 0 0 4 18.5V20M10 11a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7M20 20v-1.5a3.5 3.5 0 0 0-2.5-3.35M15.5 4.15a3.5 3.5 0 0 1 0 6.7"/></svg>';
  const reactsOff = () => store.get('hs.party.reactOff') === '1';
  function clearReactions() { const l = $('#react-layer'); if (l) l.textContent = ''; }
  function spawnReaction(r) {
    if (!r || !r.emoji || reactsOff() || $('#player').hidden) return;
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
    setTimeout(rm, 3100);
    layer.appendChild(el);
  }
  function syncOverlayToggles() {
    if (WP.modalPicker) WP.modalPicker.syncOv();
    if (WP.playerPicker) WP.playerPicker.syncOv();
    if (WP.quickPicker) WP.quickPicker.syncOv();
  }
  function toggleReacts() {
    store.set('hs.party.reactOff', reactsOff() ? null : '1');
    if (reactsOff()) clearReactions();
    syncOverlayToggles();
  }
  function onHostReactEvent(r) {
    if (!r || !r.emoji) return;
    const now = Date.now();
    WP.localReacts = WP.localReacts.filter((x) => now - x.at < 5000);
    if (r.kind === 'host') {
      const i = WP.localReacts.findIndex((x) => x.emoji === r.emoji);
      if (i >= 0) { WP.localReacts.splice(i, 1); return; }
    }
    spawnReaction(r);
  }
  const isPlayerChatOpen = () => !!(WP.pchat && !WP.pchat.hidden && !WP.pchat.classList.contains('collapsed'));
  function setPlayerChatOpen(open, { focus } = {}) {
    if (!WP.pchat || WP.pchat.hidden) return;
    WP.pchat.classList.toggle('collapsed', !open);
    WP.pchat.setAttribute('aria-hidden', open ? 'false' : 'true');
    $('#player').classList.toggle('chat-open', !!open);
    if (!open && WP.playerPicker) WP.playerPicker.close();
    if (open && WP.quickPicker) WP.quickPicker.close();
    scheduleVideoLayout();
    if (open) {
      WP.unread = 0; updateParty();
      const dot = $('#wp-chat-dot'); if (dot) dot.hidden = true;
      const pl = $('#wp-plog'); if (pl && !pl.hidden) pl.scrollTop = pl.scrollHeight;
      if (focus) {
        if (WP.playerPicker) WP.playerPicker.focus(); else { const inp = $('#wp-pmsg'); if (inp) inp.focus({ preventScroll: true }); }
      }
    }
  }
  function ensurePlayerChat() {
    if (WP.pchat) return;
    const box = document.createElement('aside');
    box.className = 'wp-pchat collapsed'; box.hidden = true; box.setAttribute('aria-hidden', 'true');
    box.innerHTML = `<div class="wp-pchat-in">
      <div class="wp-phead">
        <button type="button" class="wp-phbtn" id="wp-pcollapse" aria-label="Collapse chat" title="Collapse chat">${ICON_COLLAPSE}</button>
        <span class="wp-ptitle">Stream Chat</span>
        <button type="button" class="wp-phbtn wp-pusers-btn" id="wp-pusers-btn" aria-label="Users in chat" title="Users in chat">${ICON_USERS}<span id="wp-pcount">1</span></button>
      </div>
      <div class="wp-pqueue" id="wp-pqueue" hidden></div>
      <div class="wp-pusers" id="wp-pusers" hidden></div>
      <div class="wp-log" id="wp-plog" role="log" aria-live="polite"></div>
      <form class="wp-send" id="wp-psend" autocomplete="off"><input id="wp-pmsg" maxlength="500" placeholder="Say something" aria-label="Message"><button class="btn btn-ghost small" type="submit">Send</button></form>
    </div>`;
    $('#player').appendChild(box);
    WP.pchat = box;
    box.addEventListener('transitionend', (e) => {
      if (e.target !== box) return;
      scheduleVideoLayout();
      if (ASS.inst && typeof ASS.inst.resize === 'function') { try { ASS.inst.resize(); } catch { /* */ } }
    });
    $('#wp-pcollapse').onclick = () => {
      WP.collapsed = true;
      setPlayerChatOpen(false);
      wake();
    };
    $('#wp-pusers-btn').onclick = () => {
      const pu = $('#wp-pusers'); const pl = $('#wp-plog');
      const show = pu.hidden;
      pu.hidden = !show; pl.hidden = show;
      $('#wp-pusers-btn').classList.toggle('active', show);
      if (!show) pl.scrollTop = pl.scrollHeight;
    };
    $('#wp-psend').onsubmit = (ev) => { ev.preventDefault(); sendChat($('#wp-pmsg')); };
    if (window.HSEmotes) {
      WP.playerPicker = HSEmotes.attachInput({
        form: $('#wp-psend'), input: $('#wp-pmsg'),
        isOverlayOff: reactsOff, onToggleOverlay: toggleReacts,
      });
      WP.quickPicker = HSEmotes.attachQuickPicker({
        hostEl: $('#player-stage'),
        onSendEmote: (tok) => { sendChat(tok); wake(); },
        isOverlayOff: reactsOff, onToggleOverlay: toggleReacts, onClose: wake,
      });
    }
    const rbtn = document.createElement('button');
    rbtn.className = 'icon-btn'; rbtn.id = 'wp-rbtn'; rbtn.type = 'button'; rbtn.setAttribute('aria-label', 'Watch Party emotes'); rbtn.hidden = true;
    rbtn.innerHTML = ICON_REACT;
    rbtn.onclick = (e) => { e.stopPropagation(); hideAudioMenu(); hideSubsMenu(); if (WP.quickPicker) WP.quickPicker.toggle(); wake(); };
    const btn = document.createElement('button');
    btn.className = 'audio-btn wp-pbtn'; btn.id = 'wp-pbtn'; btn.type = 'button'; btn.setAttribute('aria-label', 'Watch Party chat'); btn.hidden = true;
    btn.innerHTML = `${ICON_CHAT}<span>Chat</span><i id="wp-chat-dot" hidden></i>`;
    btn.onclick = () => {
      WP.collapsed = false;
      const touch = !!(window.matchMedia && window.matchMedia('(hover: none)').matches);
      setPlayerChatOpen(true, { focus: !touch });
    };
    $('.player-top').appendChild(rbtn);
    $('.player-top').appendChild(btn);
    syncOverlayToggles();
  }
  function hidePlayerChat() {
    if (WP.pchat) {
      WP.pchat.classList.add('collapsed');
      WP.pchat.setAttribute('aria-hidden', 'true');
      WP.pchat.hidden = true;
      $('#player').classList.remove('chat-open');
      $('#wp-pbtn').hidden = true;
    }
    if (WP.playerPicker) WP.playerPicker.close();
    if (WP.quickPicker) WP.quickPicker.close();
    const rb = $('#wp-rbtn'); if (rb) rb.hidden = true;
    scheduleVideoLayout();
  }
  function showPlayerChat() {
    if (!WP.info || !WP.info.mine) { hidePlayerChat(); return; }
    ensurePlayerChat();
    WP.pchat.hidden = false;
    $('#wp-pbtn').hidden = false;
    $('#wp-rbtn').hidden = false;
    const narrow = !!(window.matchMedia && window.matchMedia('(max-width: 899px), (max-height: 500px) and (pointer: coarse)').matches);
    const open = !narrow && !WP.collapsed;
    setPlayerChatOpen(open);
    updateParty();
  }

  let toastTimer = null;
  function toast(msg) {
    const t = $('#toast'); t.textContent = msg; t.hidden = false;
    const top = document.fullscreenElement || document.body; // only what is inside the full-screen element shows
    if (t.parentNode !== top) top.append(t);
    clearTimeout(toastTimer); toastTimer = setTimeout(() => { t.hidden = true; }, 3500);
  }

  // rotate the hero every 12 seconds on the home screen (paused while tab is hidden)
  setInterval(() => {
    if (document.hidden || !state.lib || state.query || !$('#player').hidden || !$('#modal').hidden || window.scrollY > 300) return;
    if (lessMotion.matches || state.view === 'list' || $('#hero').matches(':focus-within') || (matchMedia('(hover: hover)').matches && $('#hero').matches(':hover'))) return;
    state.heroIdx++; renderHero();
  }, 12000);

  // live updates when downloads finish (deferred while playing or in a background tab)
  let libEs = null;
  let libEsRetry = null;
  let libEsBackoff = 0;
  function connectEvents() {
    if (typeof EventSource === 'undefined') return;
    clearTimeout(libEsRetry); libEsRetry = null;
    if (libEs && libEs.readyState !== 2) return;
    if (libEs) { try { libEs.close(); } catch { /* */ } libEs = null; }
    const es = new EventSource('/api/events');
    libEs = es;
    es.onopen = () => { if (libEs === es) libEsBackoff = 0; };
    es.addEventListener('party', () => { loadParty().catch(() => {}); });
    es.addEventListener('library', () => {
      if ($('#player').hidden && !document.hidden) loadLibrary(true).catch(() => {});
      else state.dirty = true;
    });
    es.onerror = () => {
      if (libEs !== es) return;
      if (es.readyState === 2) {
        try { es.close(); } catch { /* */ }
        libEs = null;
        libEsBackoff = Math.min(30000, (libEsBackoff || 2000) * 2);
        libEsRetry = setTimeout(connectEvents, libEsBackoff);
      }
    };
  }
  document.addEventListener('visibilitychange', () => {
    if (document.hidden || !state.lib) return;
    if (!libEs || libEs.readyState === 2) connectEvents();
    if (WP.token && WP.info && WP.info.mine && (!WP.es || WP.es.readyState === 2)) startHostPoll();
    if (state.dirty && $('#player').hidden) { state.dirty = false; loadLibrary(true).catch(() => {}); }
  });
  setInterval(() => {
    if (document.hidden || !state.lib || !$('#player').hidden || isOutside()) return;
    api('/api/status?brief=1').then((s) => { state.lib.status = { ...state.lib.status, ...s }; renderStatus(); }).catch(() => {});
  }, 15000);

  // Prefetch /api/item/<key> when hovering or focusing a card so clicking opens Details + Episodes in 0 ms
  let hoverTimer = null;
  const armPrefetch = (ev) => {
    const card = ev.target && ev.target.closest && ev.target.closest('.card[data-key]');
    if (!card || !card.dataset.key) return;
    if (card.classList.contains('poster') && !card.querySelector('.poster-actions') &&
        (ev.type === 'focusin' || ev.pointerType === 'mouse')) {
      const key = card.dataset.key;
      const title = state.byKey.get(key)?.title || '';
      const season = card.querySelector('.poster-face').dataset.season;
      const seasonAttr = season == null ? '' : ' data-season="' + Number(season) + '"';
      card.insertAdjacentHTML('beforeend', '<div class="poster-actions"><strong>' + esc(title) +
        '</strong><button class="btn btn-play" data-play="' + esc(key) + '"' + seasonAttr + '>Play</button>' +
        '<button class="btn btn-ghost" data-info="' + esc(key) + '"' + seasonAttr + '>Details</button>' + listButton(key) + '</div>');
    }
    clearTimeout(hoverTimer);
    hoverTimer = setTimeout(() => { prefetchItem(card.dataset.key).catch(() => {}); }, 100);
  };
  $('#rows').addEventListener('pointerover', armPrefetch, { passive: true });
  $('#rows').addEventListener('focusin', armPrefetch, { passive: true });

  store.set('hs.libCache', null);
  openProfiles();
})();
