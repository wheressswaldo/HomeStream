'use strict';
(() => {
  const $ = (s, el = document) => el.querySelector(s);
  const $$ = (s, el = document) => [...el.querySelectorAll(s)];
  const { esc, portrait, ICON_CLOSE, sharingButton, profileButton, savedProfile, createSharing } = window.HSTopActions; // public/top-actions.js
  const hash = (s) => [...String(s)].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7);
  document.documentElement.classList.add('js');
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
    chat.closeSheet();
    $('#modal').hidden = true; state.detailsKey = null; document.documentElement.classList.remove('locked');
    const back = state.lastFocus; state.lastFocus = null;
    if (back && back.isConnected && typeof back.focus === 'function') back.focus({ preventScroll: true });
  }

  // ------------------------------------------------------------ player
  // The player itself is public/player-core.js. Here: what this app adds to it (watch progress, history, skipping, the
  // next episode, reporting to a Watch Party).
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
  const hosting = () => !!(WP.token && WP.info && WP.info.mine);
  const player = HSPlayer.create({
    root: $('#player'), store, toast,
    defaults: viewer,
    request: (fileId, query) => api(`/api/play/${fileId}?${query}`, hosting() ? { headers: { 'X-Party-Token': WP.token } } : undefined),
    discard: stopLiveSession,
    // Reports player events to the server's play.log (helps diagnose phones we can't see).
    log: (event, details) => {
      fetch('/api/clientlog', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ event, ...details }), keepalive: true }).catch(() => {});
    },
    canControl: () => true,
    control: {
      play: () => { if (hosting()) chat.act('play'); video.play().catch(() => {}); },
      pause: () => { if (hosting()) chat.act('pause'); video.pause(); },
      seek: (t) => { if (hosting()) chat.act('seek', t); if (player.seekTo(t)) partyReport(true); },
    },
    speedLocked: hosting,
    settings: () => (hosting() ? chat.settings() : []),
    back: () => closePlayer(),
    skip: () => { if (P.skipActive && P.skipActive.kind !== 'next') doSkip(P.skipActive); },
    pickerOpen: () => chat.pickerOpen(), closePicker: () => chat.closePicker(), closeSide: () => chat.closeSide(),
    closed: (e) => { if (e.key === 'Escape' && !$('#modal').hidden) closeDetails(); },
  });
  const { video, P, currentPosition, wake } = player;
  Object.assign(P, { item: null, nextTimer: null, skipDismissed: new Set(), skipActive: null });
  $('#react-layer').insertAdjacentHTML('afterend', '<div class="skip-wrap" id="skip-wrap" hidden></div><div class="next-up" id="next-up" hidden></div>');

  function episodeContext(item, fileId) {
    if (!item || item.type !== 'show') return { title: item ? item.title : '', sub: '', next: null };
    const eps = item.seasons.flatMap((s) => s.episodes);
    const i = eps.findIndex((e) => e.id === fileId);
    const e = eps[i];
    return { title: item.title, sub: e ? `S${e.season}:E${e.episode} “${e.title}”` : '', next: (e && eps.slice(i + 1).find((x) => x.season !== e.season || x.episode !== e.episode)) || null }; // not another version
  }

  function fileOf(fileId) {
    const it = P.item;
    const files = it ? it.files || (it.seasons || []).flatMap((s) => s.episodes) : [];
    return files.find((x) => x.id === fileId) || null;
  }

  async function playFile(fileId, { start = 0, audio, item } = {}) {
    player.prime(); // before anything else: iOS wants it during the tap
    clearTimeout(P.nextTimer); $('#next-up').hidden = true;
    P.skipDismissed = new Set(); hideSkip();
    if (P.fileId && P.fileId !== fileId) saveProgress(true);
    P.item = item || P.item;
    if (hosting()) chat.show(); else chat.hide();
    $('#player').hidden = false;
    setBehindPlayer(true);
    enterHistory('player');
    document.documentElement.classList.add('locked');
    const { title, sub } = episodeContext(P.item, fileId);
    const f = fileOf(fileId);
    await player.open(fileId, { start, audio, tracks: f && f.audio, fps: f && f.video && f.video.fps, key: P.item && P.item.key, title, sub });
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

  function stopLiveSession(plan) {
    const live = plan && plan.url && /^(?:\/m\/[\w-]+)?\/live\/([^/]+)\//.exec(plan.url); // outside the home the address starts with /m/<key>
    if (live) post('/api/stop', { sid: live[1] }).catch(() => {});
  }
  setInterval(() => { if (!video.paused) saveProgress(false); }, 10000);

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
    const key = (P.item && P.item.key) || state.detailsKey;
    const underneath = !$('#modal').hidden && state.detailsKey === key; // the page you started from is still open
    const keepScroll = underneath ? $('#modal').scrollTop : 0;
    if (!fromHistory && history.state && history.state.hs === 'player') {
      // take the player's step off the browser history: back to the page's own step, or the player's becomes the page's
      if (underneath || !key) leaveHistory('player');
      else history.replaceState({ hs: 'details' }, '');
    }
    const saved = saveProgress(true, true);
    player.stop();
    clearTimeout(P.nextTimer);
    hideSkip();
    partyStopped(); chat.hide();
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

  video.addEventListener('playing', () => { clearTimeout(P.nextTimer); $('#next-up').hidden = true; updateSkip(); });
  video.addEventListener('seeking', () => { clearTimeout(P.nextTimer); $('#next-up').hidden = true; });
  video.addEventListener('pause', () => saveProgress(false));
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
      if (s.kind !== 'ending' && t >= s.start && t < s.end - 1.5) {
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
    if (player.seekTo(act.end)) partyReport(true);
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
      player.prime();
      const it = state.byKey.get(t.dataset.play);
      if (it && it.resume && t.dataset.season == null) return quickResume(it);
      return openDetails(t.dataset.play, t.dataset.season != null ? Number(t.dataset.season) : undefined).then((ok) => { if (ok && $('#d-play')) $('#d-play').click(); });
    }
    if (t.dataset.info) return openDetails(t.dataset.info, t.dataset.season != null ? Number(t.dataset.season) : undefined);
    if (t.dataset.key) {
      const it = state.byKey.get(t.dataset.key);
      if (t.dataset.resume && it && it.resume) { player.prime(); return quickResume(it); }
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
  const WP = { req: 0, info: null, token: store.get('hs.party.host') || '', state: null, timer: null, lastSig: '', lastReport: 0, link: null };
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
  const chat = HSPartyChat.create({
    root: $('#player'), player, store, toast,
    call: pApi,
    refresh: () => { if (!WP.esOpen) pollHost(); },
    renderQueue,
  });
  const partyName = () => ((state.lib && state.lib.me && state.lib.me.user) || store.get('hs.party.name') || '').trim();

  async function loadParty() {
    let info = null;
    const mine = ++WP.req;
    try { info = (await pApi('/api/party/info')).party; } catch { return; }
    if (mine !== WP.req) return; // a newer answer is on its way (e.g. the party was started while this one was asked)
    const was = WP.info;
    if (!info || !info.mine) { if (WP.token) { WP.token = ''; store.set('hs.party.host', ''); } }
    WP.info = info;
    if (hosting()) player.setSpeed(1);
    const sig = JSON.stringify([info && info.id, info && info.title, info && info.sub, info && info.mine, info && info.hasContent]);
    if (sig !== WP.lastSig) {
      WP.lastSig = sig;
      topActions();
      if (state.view === 'home' && !state.query && state.lib) render();
      if (!$('#modal').hidden && $('#sheet .party')) renderParty();
    } else if (info) { const n = $('#party-count'); if (n) n.textContent = `${info.watching} watching`; }
    if (info && info.mine) {
      startHostPoll();
      if (!$('#player').hidden) { chat.show(); partyReport(true); }
    } else stopHostPoll();
    if (!info && was) chat.hide();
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
    const ready = i.mine && !!queueStartTarget();
    const actions = i.mine
      ? `<div class="pc-actions"><button class="btn btn-play" id="party-start"${ready ? '' : ' disabled'} title="${ready ? 'Start playing the Watch Party queue' : 'Add titles to the queue first'}">${ICON_PLAY}Start Party</button><button class="btn btn-ghost" id="party-join">Manage</button></div>`
      : '<button class="btn btn-play" id="party-join">Join</button>';
    return `<section class="row party-row"><h2>Active Watch Party</h2><div class="party-card"><div class="pc-art${i.art ? '' : ' no-art'}"${art}></div>
      <div class="pc-info"><b>${what}</b><span>${i.mine ? 'You are hosting' : `Hosted by ${esc(i.host)}`} · <span id="party-count">${i.watching} watching</span></span></div>
      ${actions}</div></section>`;
  }
  function wirePartyRow() {
    const s = $('#party-start');
    if (s) s.onclick = () => startPartyQueue();
    const b = $('#party-join');
    if (b) b.onclick = openParty;
    updatePartyStart();
  }
  /** Join under this name, then open the room, which skips its own name screen. */
  async function joinParty(name) {
    let old = '';
    try { old = sessionStorage.getItem('hs.party.tok'); } catch { /* off */ }
    // This tab may still be in the party from before: leave first, or the same person would be listed twice.
    if (old) await fetch('/api/party/leave', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Party-Token': old }, body: '{}' }).catch(() => {});
    const r = await pApi('/api/party/enter', { name });
    store.set('hs.party.name', name);
    try { sessionStorage.setItem('hs.party.tok', r.token); sessionStorage.setItem('hs.party.in', '1'); } catch { /* off: the room asks for the name again */ }
    location.href = '/party';
  }

  // ----- the host's side: live SSE updates (with polling fallback), reporting what plays
  function applyHostState(d) {
    WP.state = d;
    chat.update(d);
    updateParty();
  }
  /** A user in the party played, paused or jumped: this player does it, and everyone follows it as always. */
  function userActed(d) {
    if (!P.plan || P.planFile !== P.fileId || !chat.acted(d)) return;
    if (d.action === 'play') video.play().catch(() => {});
    if (d.action === 'pause') video.pause();
    if (d.action === 'seek' && player.seekTo(d.pos)) partyReport(true);
  }
  function startHostPoll() {
    if (!WP.token) return;
    clearTimeout(WP.esRetry); WP.esRetry = null;
    if (WP.es && WP.es.readyState === 2) { try { WP.es.close(); } catch { /* */ } WP.es = null; }
    if (!WP.es && typeof EventSource !== 'undefined') {
      const es = new EventSource(`/api/party/events?since=${chat.since()}&pt=${encodeURIComponent(WP.token)}`);
      WP.es = es;
      es.onopen = () => { if (WP.es === es) { WP.esOpen = true; WP.esBackoff = 0; } };
      es.addEventListener('sync', (ev) => {
        if (WP.es !== es) return;
        WP.esOpen = true; WP.esBackoff = 0;
        try { applyHostState(JSON.parse(ev.data)); } catch { /* */ }
      });
      es.addEventListener('react', (ev) => {
        if (WP.es !== es) return;
        try { chat.react(JSON.parse(ev.data)); } catch { /* */ }
      });
      es.addEventListener('act', (ev) => {
        if (WP.es !== es) return;
        try { userActed(JSON.parse(ev.data)); } catch { /* */ }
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
    WP.esOpen = false; WP.state = null;
    chat.clear(); chat.hide();
    updatePartyStart();
  }
  async function pollHost() {
    if (!WP.token) return;
    try {
      applyHostState(await pApi(`/api/party/state?since=${chat.since()}`));
    } catch (e) {
      if (e.status === 401 || e.status === 410 || e.status === 404) { WP.token = ''; store.set('hs.party.host', ''); stopHostPoll(); loadParty().catch(() => {}); }
    }
  }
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
  const queueStartTarget = () => HSSubs.queueStart(partyQueue(), WP.state && WP.state.queueLast, WP.state && WP.state.queueResume);
  function updatePartyStart() {
    const b = $('#party-start');
    if (!b) return;
    const ready = !!queueStartTarget();
    b.disabled = !ready;
    b.title = ready ? 'Start playing the Watch Party queue' : 'Add titles to the queue first';
  }
  let startingParty = false;
  async function startPartyQueue() {
    if (startingParty) return;
    player.prime();
    startingParty = true;
    try {
      for (let q = queueStartTarget(); q; q = queueStartTarget()) if (await playQueued(q)) return;
    } finally {
      startingParty = false;
      updatePartyStart();
    }
  }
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
    player.prime();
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
  function renderQueue(box, queue, open = true) {
    if (!box || box._dragging) return;
    drawQueue(box, queue);
    const now = $('.wp-qplaying', box);
    if (!now) box._now = null;
    else if (box.clientHeight && open && box._now !== now.dataset.qid) { // bring what plays into view, also when the chat is opened later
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
    chat.closeSheet();
    const i = WP.info;
    const typed = $('#wp-name') && $('#wp-name').value; // a redraw while typing (the host started something else) keeps the name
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
          WP.token = r.token; store.set('hs.party.host', r.token); WP.req++;
        } catch (e) { toast(e.message); }
        await loadParty().catch(() => {});
        if (WP.info && WP.info.mine) { WP.lastSig = ''; renderParty(); }
        else { const b = $('#wp-start'); if (b) b.disabled = false; }
      };
    } else if (!i.mine) {
      box.innerHTML = `<h2>Active Watch Party</h2><p class="hint">${esc(i.host)} is hosting${i.hasContent ? `: ${esc(i.title)}${i.sub ? ` · ${esc(i.sub)}` : ''}` : ' (waiting room)'}. ${i.watching} watching.</p>
        <form id="wp-form" autocomplete="off"><label class="wp-field">Your name in the chat <input id="wp-name" maxlength="24" value="${esc(typed || store.get('hs.party.name') || partyName())}" autocomplete="nickname" spellcheck="false"></label>
        <button class="btn btn-play" id="wp-join">Join the Watch Party</button></form>`;
      $('#wp-form').onsubmit = async (e) => {
        e.preventDefault();
        const name = $('#wp-name').value.trim();
        if (!name) { $('#wp-name').focus(); return; }
        $('#wp-join').disabled = true;
        try { await joinParty(name); } catch (err) {
          toast(err.message);
          const b = $('#wp-join'); if (b) b.disabled = false;
          loadParty().catch(() => {});
        }
      };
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
        <form class="wp-send" id="wp-send" autocomplete="off"><input id="wp-msg" maxlength="500" placeholder="Say something" aria-label="Message"><button type="submit">Send</button></form>
        <div class="wp-end"><button class="btn btn-ghost" id="wp-end">End the Watch Party</button></div>`;
      showLink(false);
      chat.openSheet($('#wp-log'), $('#wp-send'));
      $('#wp-end').onclick = async () => {
        if (!confirm('End the Watch Party for everyone?')) return;
        try { await pApi('/api/party/end', {}); } catch (e) { toast(e.message); }
        WP.token = ''; store.set('hs.party.host', ''); stopHostPoll();
        await loadParty().catch(() => {});
        renderParty();
      };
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
  /** Who is here and what is queued, in the Watch Party screen. */
  function updateParty() {
    const d = WP.state;
    updatePartyStart();
    if (!d) return;
    renderQueue($('#wp-queue'), d.queue);
    const people = $('#wp-people');
    if (!people) return;
    const sig = JSON.stringify(d.people);
    if (people._sig === sig) return;
    people._sig = sig;
    people.textContent = '';
    for (const p of d.people) {
      const row = document.createElement('div'); row.className = 'wp-person';
      const n = document.createElement('span'); n.textContent = `${p.name}${p.kind === 'host' ? ' (you, host)' : ''}`; row.appendChild(n);
      const t = document.createElement('small'); t.textContent = { member: 'User', guest: 'Guest' }[p.kind] || ''; row.appendChild(t);
      if (p.kind !== 'host') {
        const k = document.createElement('button'); k.className = 'linkish'; k.textContent = 'Remove';
        k.onclick = () => chat.remove(p.id);
        row.appendChild(k);
      }
      people.appendChild(row);
    }
    $('#wp-count').textContent = `· ${d.people.length} of ${d.max || 10} here`;
    $('#wp-ends').textContent = `The party ends at ${new Date(d.endsAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}.`;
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
