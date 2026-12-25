'use strict';
// Shared Watch Party emote catalog, parser, Discord/7TV-style picker, timestamps, and danmaku overlay.
// Loaded by both the main app (host chat) and the Watch Party room (viewer chat).
// All 100 7TV emotes (static & animated WebP) are served locally from HomeStream's RAM (/emotes/*) — zero external calls.
(() => {
  const ICON_SMILE = '<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true"><circle cx="12" cy="12" r="9" fill="none" stroke="currentColor" stroke-width="2"/><circle cx="9" cy="10" r="1.2" fill="currentColor"/><circle cx="15" cy="10" r="1.2" fill="currentColor"/><path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" d="M8.5 14.5a4.5 4.5 0 0 0 7 0"/></svg>';
  const ICON_SEARCH = '<svg viewBox="0 0 24 24" width="15" height="15" aria-hidden="true"><circle cx="11" cy="11" r="7" fill="none" stroke="currentColor" stroke-width="2"/><path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" d="M16.5 16.5L21 21"/></svg>';

  // Lowercase everyday words that exist as 7TV emote names: require :colon: syntax (:ok:, :hi:, :classic:)
  // so typing normal chat like "ok" or "hi" never gets hijacked (clicking them in the picker inserts :name:).
  const COLON_ONLY = new Set(['ok', 'hi', 'nt', 'classic', 'muted', 'mhm', 'kok']);
  // Capitalized everyday words: require exact case (WHAT, Aware, CAUGHT, Listening) or :colon: syntax.
  const EXACT_ONLY = new Set([
    'what', 'hmm', 'aware', 'clueless', 'huh', 'vibe', 'clap', 'listening',
    'chatting', 'flashbang', 'nerd', 'meow', 'saved', 'caught', 'dance', 'noooo',
  ]);
  const insertTokenFor = (em) => (COLON_ONLY.has(em.n.toLowerCase()) ? `:${em.n}:` : em.n);

  // Classic quick Unicode emojis (always available instantly alongside the 100 local 7TV emotes)
  const BASE_EMOJIS = [
    { e: '😂', n: 'joy', kw: 'laugh lol haha tears' },
    { e: '😱', n: 'scream', kw: 'shock omg gasp' },
    { e: '🔥', n: 'fire', kw: 'lit hot flame' },
    { e: '😭', n: 'sob', kw: 'cry sad tears' },
    { e: '❤️', n: 'heart', kw: 'love red' },
    { e: '👏', n: 'clap', kw: 'applause bravo' },
    { e: '💀', n: 'skull', kw: 'dead ded bruh' },
    { e: '👀', n: 'eyes', kw: 'look sus' },
    { e: '🫡', n: 'salute', kw: 'o7 respect' },
    { e: '🗿', n: 'moai', kw: 'bruh stone' },
    { e: '🤡', n: 'clown', kw: 'joke' },
    { e: '🎉', n: 'party', kw: 'tada hype celebrate' },
  ];

  // Detect Unicode emoji sequences (incl. ZWJ, variation selectors, skin tones)
  let EMOJI_RE;
  try {
    EMOJI_RE = new RegExp('(\\p{Extended_Pictographic}(?:\\uFE0F|\\u200D\\p{Extended_Pictographic}|[\\u{1F3FB}-\\u{1F3FF}])*|\\p{Regional_Indicator}{2})', 'gu');
  } catch (e) {
    EMOJI_RE = /([\uD83C-\uDBFF][\uDC00-\uDFFF](?:\uFE0F|\u200D[\uD83C-\uDBFF][\uDC00-\uDFFF])*|[\u2600-\u27BF]\uFE0F?)/g;
  }

  let catalog = [];
  let byExact = new Map();
  let byLower = new Map();
  let loaded = false;
  let loadPromise = null;
  const readyCbs = [];

  const store = {
    get: (k) => { try { return localStorage.getItem(k); } catch (e) { return null; } },
    set: (k, v) => { try { localStorage.setItem(k, v); } catch (e) { /* off */ } },
  };

  function indexCatalog(list) {
    catalog = Array.isArray(list) ? list.filter((x) => x && x.n && x.f) : [];
    byExact = new Map();
    byLower = new Map();
    for (const e of catalog) {
      e.src = `/emotes/${e.f}`;
      byExact.set(e.n, e);
      const lo = e.n.toLowerCase();
      if (!byLower.has(lo)) byLower.set(lo, e);
    }
    loaded = true;
    while (readyCbs.length) {
      const fn = readyCbs.shift();
      try { fn(catalog); } catch (err) { /* ignore */ }
    }
  }

  function ensureLoaded(cb) {
    if (cb) {
      if (loaded) { try { cb(catalog); } catch (e) { /* */ } }
      else if (!readyCbs.includes(cb)) readyCbs.push(cb);
    }
    if (loadPromise) return loadPromise;
    loadPromise = fetch('/emotes/emotes.json', { credentials: 'same-origin' })
      .then((r) => {
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return r.json();
      })
      .then((list) => { indexCatalog(list); return catalog; })
      .catch(() => { loadPromise = null; return catalog; });
    return loadPromise;
  }

  function matchEmoteToken(tok) {
    if (!tok || !catalog.length) return null;
    if (tok.length > 2 && tok[0] === ':' && tok[tok.length - 1] === ':') {
      return byLower.get(tok.slice(1, -1).toLowerCase()) || null;
    }
    const lo = tok.toLowerCase();
    if (COLON_ONLY.has(lo)) return null;
    const exact = byExact.get(tok);
    if (exact) return exact;
    if (!EXACT_ONLY.has(lo)) return byLower.get(lo) || null;
    return null;
  }

  function splitEmojis(chunk, out) {
    EMOJI_RE.lastIndex = 0;
    let last = 0;
    let m;
    while ((m = EMOJI_RE.exec(chunk)) !== null) {
      if (m.index > last) out.push({ type: 'text', text: chunk.slice(last, m.index) });
      out.push({ type: 'emoji', text: m[0] });
      last = m.index + m[0].length;
    }
    if (last < chunk.length) out.push({ type: 'text', text: chunk.slice(last) });
  }

  /** Parse chat text into text / 7TV emote / Unicode emoji tokens. */
  function parse(text) {
    const raw = String(text == null ? '' : text);
    const parts = raw.split(/(\s+)/);
    const tokens = [];
    let emoteCount = 0;
    let hasText = false;
    for (const part of parts) {
      if (!part) continue;
      if (/^\s+$/.test(part)) {
        tokens.push({ type: 'space', text: part });
        continue;
      }
      const em = matchEmoteToken(part);
      if (em) {
        tokens.push({ type: 'emote', emote: em });
        emoteCount++;
      } else {
        const sub = [];
        splitEmojis(part, sub);
        for (const t of sub) {
          tokens.push(t);
          if (t.type === 'emoji') emoteCount++;
          else if (t.text.trim()) hasText = true;
        }
      }
    }
    return {
      tokens,
      emoteCount,
      hasEmote: emoteCount > 0,
      emoteOnly: emoteCount > 0 && !hasText,
    };
  }

  function makeEmoteImg(em, cls) {
    const img = document.createElement('img');
    img.className = cls || 'em-img';
    img.src = em.src;
    img.alt = em.n;
    img.title = em.n;
    img.draggable = false;
    if (em.w && em.h) { img.width = em.w; img.height = em.h; }
    img.decoding = 'async';
    img.loading = 'lazy';
    return img;
  }

  /** Render message text (with uniform crisp animated/static 7TV emotes) into `el`. */
  function renderText(el, text) {
    const p = parse(text);
    el.textContent = '';
    for (const t of p.tokens) {
      if (t.type === 'emote') el.appendChild(makeEmoteImg(t.emote, 'em-img'));
      else if (t.type === 'emoji') {
        const s = document.createElement('span');
        s.className = 'em-uni';
        s.textContent = t.text;
        el.appendChild(s);
      } else el.appendChild(document.createTextNode(t.text));
    }
    return p;
  }

  /** Format a timestamp (ms) in the user's local timezone, e.g. "3:13 PM". */
  function formatTime(ts) {
    const d = ts ? new Date(ts) : new Date();
    if (Number.isNaN(d.getTime())) return '';
    try {
      return d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
    } catch (e) {
      const h = d.getHours(); const m = String(d.getMinutes()).padStart(2, '0');
      return `${h % 12 || 12}:${m} ${h >= 12 ? 'PM' : 'AM'}`;
    }
  }

  function hue(s) {
    let h = 7;
    for (const c of String(s || '')) h = (h * 31 + c.charCodeAt(0)) >>> 0;
    return h % 360;
  }

  /**
   * Spawn a floating danmaku overlay for any user/host chat message:
   * - Emote-only: crisp standard-size floating animated emotes + compact sender tag.
   * - Text-only OR Text + emote: sleek dark danmaku pill with sender name, text, and inline emotes.
   */
  function spawnChatOverlay(layer, msg, opts = {}) {
    if (!layer || !msg || !msg.text || msg.kind === 'system') return false;
    const p = parse(msg.text);
    if (!p.tokens.length) return false;
    while (layer.children.length >= 24) layer.removeChild(layer.firstChild);

    const el = document.createElement('div');
    const isHost = msg.kind === 'host';
    const big = p.emoteOnly;
    el.className = `react-pop ${big ? 'dm-big' : 'dm-mix'}${isHost ? ' host' : ''}`;
    el.style.left = `${(big ? 24 + Math.random() * 52 : 28 + Math.random() * 44).toFixed(1)}%`;
    el.style.setProperty('--dx', `${Math.round((Math.random() - 0.5) * (big ? 84 : 44))}px`);

    if (big) {
      const media = document.createElement('div');
      media.className = 'dm-media';
      let shown = 0;
      for (const t of p.tokens) {
        if (shown >= 4) break;
        if (t.type === 'emote') {
          const img = makeEmoteImg(t.emote, 'dm-img');
          img.loading = 'eager';
          media.appendChild(img);
          shown++;
        } else if (t.type === 'emoji') {
          const sp = document.createElement('span');
          sp.className = 're';
          sp.textContent = t.text;
          media.appendChild(sp);
          shown++;
        }
      }
      el.appendChild(media);
      if (msg.name) {
        const nm = document.createElement('span');
        nm.className = 'rn';
        nm.textContent = msg.name;
        el.appendChild(nm);
      }
    } else {
      const pill = document.createElement('div');
      pill.className = 'dm-pill';
      if (msg.name) {
        const who = document.createElement('b');
        who.textContent = `${msg.name}:`;
        who.style.color = isHost ? '#ff7d66' : `hsl(${hue(msg.name)} 75% 74%)`;
        pill.appendChild(who);
        pill.appendChild(document.createTextNode(' '));
      }
      const body = document.createElement('span');
      body.className = 'dm-body';
      let emShown = 0;
      for (const t of p.tokens) {
        if (t.type === 'emote' && emShown < 6) {
          const img = makeEmoteImg(t.emote, 'dm-sm');
          img.loading = 'eager';
          body.appendChild(img);
          emShown++;
        } else if (t.type === 'emote') {
          body.appendChild(document.createTextNode(t.emote.n));
        } else if (t.type === 'emoji') {
          const sp = document.createElement('span');
          sp.className = 'dm-uni';
          sp.textContent = t.text;
          body.appendChild(sp);
        } else {
          body.appendChild(document.createTextNode(t.text));
        }
      }
      pill.appendChild(body);
      el.appendChild(pill);
    }

    const rm = () => { if (el.parentNode) el.remove(); };
    el.addEventListener('animationend', rm, { once: true });
    setTimeout(rm, big ? 3500 : 3900);
    layer.appendChild(el);
    if (opts.onSpawn) opts.onSpawn();
    return true;
  }

  // ------------------------------------------------------------ Recent emotes memory
  function readRecent() {
    try {
      const arr = JSON.parse(store.get('hs.emoteRecent') || '[]');
      return Array.isArray(arr) ? arr.slice(0, 12) : [];
    } catch (e) { return []; }
  }
  function noteRecent(token) {
    if (!token) return;
    const list = [token, ...readRecent().filter((x) => x !== token)].slice(0, 12);
    store.set('hs.emoteRecent', JSON.stringify(list));
  }
  function noteUsedFromText(text) {
    const p = parse(text);
    for (const t of p.tokens) {
      if (t.type === 'emote') noteRecent(t.emote.n);
      else if (t.type === 'emoji' && BASE_EMOJIS.some((b) => b.e === t.text)) noteRecent(t.text);
    }
  }

  // ------------------------------------------------------------ Shared Discord / 7TV Emote Picker
  const openPickers = new Set();
  function closeAllPickers(except) {
    let closed = false;
    for (const fn of openPickers) if (fn !== except && fn()) closed = true;
    return closed;
  }
  document.addEventListener('click', (e) => {
    if (e.target && e.target.closest && e.target.closest('.em-picker,.em-trigger,.em-ac,#wp-rbtn')) return;
    closeAllPickers(null);
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && closeAllPickers(null)) {
      e.preventDefault();
      e.stopImmediatePropagation();
    }
  });

  function createPicker({ hostEl, placement = 'above', onPick, isOverlayOff, onToggleOverlay, onClose }) {
    const pop = document.createElement('div');
    pop.className = `em-picker em-${placement}`;
    pop.hidden = true;
    pop.setAttribute('role', 'dialog');
    pop.setAttribute('aria-label', 'Emotes');

    // Header: Search + Overlay toggle
    const head = document.createElement('div'); head.className = 'em-head';
    const sWrap = document.createElement('div'); sWrap.className = 'em-search-wrap';
    sWrap.innerHTML = ICON_SEARCH;
    const search = document.createElement('input');
    search.type = 'search'; search.className = 'em-search'; search.placeholder = 'Search emotes…';
    search.setAttribute('aria-label', 'Search emotes'); search.autocomplete = 'off'; search.spellcheck = false;
    sWrap.appendChild(search);
    head.appendChild(sWrap);

    let ovBtn = null;
    if (onToggleOverlay) {
      ovBtn = document.createElement('button');
      ovBtn.type = 'button'; ovBtn.className = 'em-ov';
      ovBtn.onclick = (e) => { e.stopPropagation(); onToggleOverlay(); syncOv(); };
      head.appendChild(ovBtn);
    }
    pop.appendChild(head);

    const body = document.createElement('div'); body.className = 'em-body';
    pop.appendChild(body);

    const foot = document.createElement('div'); foot.className = 'em-foot';
    const footPrev = document.createElement('div'); footPrev.className = 'em-fprev';
    const footInfo = document.createElement('div'); footInfo.className = 'em-finfo';
    footInfo.innerHTML = '<b>7TV Top 100</b><small>Click to insert · Shift+click to keep open</small>';
    foot.appendChild(footPrev); foot.appendChild(footInfo);
    pop.appendChild(foot);

    hostEl.appendChild(pop);

    function syncOv() {
      if (!ovBtn || !isOverlayOff) return;
      const off = !!isOverlayOff();
      ovBtn.textContent = off ? 'Screen: Off' : 'Screen: On';
      ovBtn.classList.toggle('off', off);
      ovBtn.title = off ? 'Show floating emotes on screen' : 'Hide floating emotes on screen';
    }

    function setPreview(item) {
      footPrev.textContent = '';
      footInfo.textContent = '';
      if (!item) {
        footInfo.innerHTML = `<b>7TV Top ${catalog.length || 100}</b><small>${placement === 'top' ? 'Tap an emote to send' : 'Click to insert · Shift+click to keep open'}</small>`;
        return;
      }
      if (item.src) {
        const img = makeEmoteImg(item, 'em-fimg');
        img.loading = 'eager';
        footPrev.appendChild(img);
        const b = document.createElement('b'); b.textContent = item.n; footInfo.appendChild(b);
        const sm = document.createElement('small'); sm.textContent = item.a ? '7TV · Animated' : '7TV'; footInfo.appendChild(sm);
      } else {
        const sp = document.createElement('span'); sp.className = 'em-funi'; sp.textContent = item.e; footPrev.appendChild(sp);
        const b = document.createElement('b'); b.textContent = `:${item.n}:`; footInfo.appendChild(b);
        const sm = document.createElement('small'); sm.textContent = 'Emoji'; footInfo.appendChild(sm);
      }
    }

    function makeTile(item) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = `em-tile${item.src ? '' : ' em-tile-uni'}`;
      b.title = item.src ? item.n : `:${item.n}:`;
      b.setAttribute('aria-label', item.src ? item.n : item.n);
      if (item.src) b.appendChild(makeEmoteImg(item, 'em-timg'));
      else b.textContent = item.e;
      b.onmouseenter = () => setPreview(item);
      b.onfocus = () => setPreview(item);
      b.onclick = (e) => {
        e.stopPropagation();
        const recentKey = item.src ? item.n : item.e;
        const tok = item.src ? insertTokenFor(item) : item.e;
        noteRecent(recentKey);
        onPick(tok, { keepOpen: e.shiftKey, item });
        if (!e.shiftKey) close();
      };
      return b;
    }

    function renderGrid() {
      const q = search.value.trim().toLowerCase().replace(/^:+|:+$/g, '');
      body.textContent = '';
      const addSection = (title, items) => {
        if (!items.length) return;
        const h = document.createElement('div'); h.className = 'em-sec'; h.textContent = title; body.appendChild(h);
        const g = document.createElement('div'); g.className = 'em-grid';
        for (const it of items) g.appendChild(makeTile(it));
        body.appendChild(g);
      };

      if (!q) {
        const rec = readRecent().map((tok) => byExact.get(tok) || BASE_EMOJIS.find((b) => b.e === tok)).filter(Boolean);
        addSection('Recently Used', rec);
        addSection(`7TV Top ${catalog.length || 100}`, catalog);
        addSection('Emoji', BASE_EMOJIS);
      } else {
        const starts = [];
        const contains = [];
        for (const em of catalog) {
          const lo = em.n.toLowerCase();
          if (lo.startsWith(q)) starts.push(em);
          else if (lo.includes(q)) contains.push(em);
        }
        const eHits = BASE_EMOJIS.filter((b) => b.n.includes(q) || b.kw.includes(q) || b.e === q);
        const all = [...starts, ...contains];
        addSection('7TV Emotes', all);
        addSection('Emoji', eHits);
        if (!all.length && !eHits.length) {
          const empty = document.createElement('div');
          empty.className = 'em-empty';
          empty.textContent = `No emotes match “${search.value.trim()}”`;
          body.appendChild(empty);
        }
      }
      setPreview(null);
    }

    search.addEventListener('input', renderGrid);
    search.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') { e.stopPropagation(); close(); }
      else if (e.key === 'Enter') {
        const first = body.querySelector('.em-tile');
        if (first) { e.preventDefault(); first.click(); }
      }
    });
    pop.addEventListener('click', (e) => e.stopPropagation());

    function close() {
      if (pop.hidden) return false;
      pop.hidden = true;
      if (onClose) onClose();
      return true;
    }
    openPickers.add(close);

    function open() {
      closeAllPickers(close);
      ensureLoaded(() => { if (!pop.hidden) renderGrid(); });
      syncOv();
      search.value = '';
      renderGrid();
      if (placement === 'above') {
        const rect = hostEl.getBoundingClientRect();
        const clip = hostEl.closest('.wp-pchat');
        const topBound = clip ? Math.max(8, clip.getBoundingClientRect().top + 8) : 8;
        const avail = Math.floor(rect.top - topBound - 12);
        pop.style.maxHeight = `${Math.max(160, Math.min(360, avail > 0 ? avail : 360))}px`;
      }
      pop.hidden = false;
      const touch = window.matchMedia && window.matchMedia('(hover: none)').matches;
      if (!touch) setTimeout(() => search.focus({ preventScroll: true }), 0);
    }

    function toggle() { if (pop.hidden) open(); else close(); }
    function destroy() {
      close();
      openPickers.delete(close);
      if (pop.parentNode) pop.remove();
    }
    return { el: pop, open, close, toggle, destroy, isOpen: () => !pop.hidden, syncOv };
  }

  /** Serialize a rich contenteditable chat composer back into plain chat text with emote tokens. */
  function serializeEditor(ed) {
    let out = '';
    const walk = (node) => {
      if (node.nodeType === 3) {
        out += (node.nodeValue || '').replace(/\u00A0/g, ' ');
      } else if (node.nodeType === 1) {
        if (node.tagName === 'IMG' && node.dataset && node.dataset.tok) {
          if (out && !/\s$/.test(out)) out += ' ';
          out += node.dataset.tok + ' ';
        } else if (node.tagName === 'BR') {
          if (out && !/\s$/.test(out)) out += ' ';
        } else {
          const block = node.tagName === 'DIV' || node.tagName === 'P' || node.tagName === 'LI';
          if (block && out && !/\s$/.test(out)) out += ' ';
          for (const c of node.childNodes) walk(c);
          if (block && out && !/\s$/.test(out)) out += ' ';
        }
      }
    };
    for (const c of ed.childNodes) walk(c);
    return out.replace(/[ \t]+/g, ' ').trim();
  }

  /**
   * Attach a Discord/Twitch-style rich emote composer (renders real inline animated emotes right inside the text box!)
   * plus embedded picker button + `:autocomplete`, seamlessly synced to the backing form `<input>`.
   */
  function attachInput({ form, input, isOverlayOff, onToggleOverlay, onActivity }) {
    if (!form || !input) return null;
    ensureLoaded();
    form.classList.add('em-form');

    // Wrap backing <input> (hidden) + rich inline-emote contenteditable box + smiley button inside .em-field
    const wrap = document.createElement('div');
    wrap.className = 'em-field';
    input.parentNode.insertBefore(wrap, input);
    input.hidden = true;
    input.tabIndex = -1;
    wrap.appendChild(input);

    const ed = document.createElement('div');
    ed.className = 'em-ed';
    ed.contentEditable = 'true';
    ed.setAttribute('role', 'textbox');
    ed.setAttribute('aria-multiline', 'false');
    ed.setAttribute('aria-label', input.getAttribute('aria-label') || 'Message');
    ed.setAttribute('data-placeholder', input.getAttribute('placeholder') || 'Say something');
    ed.setAttribute('spellcheck', 'true');
    wrap.appendChild(ed);

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'em-trigger';
    btn.setAttribute('aria-label', 'Emotes');
    btn.setAttribute('aria-haspopup', 'dialog');
    btn.title = 'Emotes (7TV & Emoji)';
    btn.innerHTML = ICON_SMILE;
    wrap.appendChild(btn);

    let savedRange = null;
    const maxLen = input.maxLength > 0 ? input.maxLength : 500;

    function syncInput() {
      // Remove stray empty <br> left behind by browsers so :empty placeholder shows cleanly
      if (!ed.querySelector('img') && !(ed.textContent || '').replace(/\u00A0/g, '').trim() && !ed.textContent) {
        ed.innerHTML = '';
      }
      input.value = serializeEditor(ed).slice(0, maxLen);
    }

    function saveSel() {
      const sel = window.getSelection && window.getSelection();
      if (!sel || !sel.rangeCount) return;
      const r = sel.getRangeAt(0);
      if (ed.contains(r.startContainer) && ed.contains(r.endContainer)) savedRange = r.cloneRange();
    }

    function placeCaretEnd() {
      ed.focus({ preventScroll: true });
      const sel = window.getSelection && window.getSelection();
      if (!sel) return;
      const r = document.createRange();
      r.selectNodeContents(ed);
      r.collapse(false);
      sel.removeAllRanges();
      sel.addRange(r);
      savedRange = r.cloneRange();
    }

    function getInsertRange() {
      ed.focus({ preventScroll: true });
      const sel = window.getSelection && window.getSelection();
      if (!sel) return null;
      if (savedRange && ed.contains(savedRange.startContainer) && ed.contains(savedRange.endContainer)) {
        sel.removeAllRanges();
        sel.addRange(savedRange);
        return savedRange.cloneRange();
      }
      if (sel.rangeCount) {
        const cur = sel.getRangeAt(0);
        if (ed.contains(cur.startContainer) && ed.contains(cur.endContainer)) return cur.cloneRange();
      }
      const r = document.createRange();
      r.selectNodeContents(ed);
      r.collapse(false);
      sel.removeAllRanges();
      sel.addRange(r);
      return r;
    }

    function makeInlineEmote(em) {
      const img = document.createElement('img');
      img.className = 'em-in';
      img.src = em.src;
      img.alt = em.n;
      img.title = em.n;
      img.dataset.tok = insertTokenFor(em);
      if (em.w && em.h) { img.width = em.w; img.height = em.h; }
      img.draggable = false;
      return img;
    }

    function insertEmoteOrText(tok, item, replace) {
      if (serializeEditor(ed).length + tok.length + 1 > maxLen) return;
      const sel = window.getSelection && window.getSelection();
      let range;
      if (replace && replace.node && ed.contains(replace.node)) {
        range = document.createRange();
        range.setStart(replace.node, replace.start);
        range.setEnd(replace.node, replace.end);
      } else {
        range = getInsertRange();
      }
      if (!range) return;
      range.deleteContents();
      const em = item && item.src ? item : null;
      const frag = document.createDocumentFragment();
      let afterNode;
      if (em) {
        frag.appendChild(makeInlineEmote(em));
        afterNode = document.createTextNode('\u00A0');
        frag.appendChild(afterNode);
      } else {
        afterNode = document.createTextNode(`${tok} `);
        frag.appendChild(afterNode);
      }
      range.insertNode(frag);
      const nextR = document.createRange();
      nextR.setStartAfter(afterNode);
      nextR.collapse(true);
      if (sel) { sel.removeAllRanges(); sel.addRange(nextR); }
      savedRange = nextR.cloneRange();
      ed.scrollTop = ed.scrollHeight;
      syncInput();
    }

    const picker = createPicker({
      hostEl: form,
      placement: 'above',
      onPick: (tok, meta) => {
        insertEmoteOrText(tok, meta && meta.item);
        if (onActivity) onActivity();
      },
      isOverlayOff,
      onToggleOverlay,
      onClose: () => { if (onActivity) onActivity(); },
    });

    btn.onmousedown = (e) => { e.preventDefault(); saveSel(); };
    btn.onclick = (e) => {
      e.stopPropagation();
      hideAc();
      picker.toggle();
      if (onActivity) onActivity();
    };

    // Twitch/Discord-style inline :autocomplete (typing ":kek" pops matching 7TV emotes; selecting inserts real <img>!)
    const ac = document.createElement('div');
    ac.className = 'em-ac';
    ac.hidden = true;
    form.appendChild(ac);
    let acItems = [];
    let acIdx = 0;
    let acMatch = null;

    function hideAc() {
      if (ac.hidden) return false;
      ac.hidden = true; acItems = []; acIdx = 0; acMatch = null;
      return true;
    }
    openPickers.add(hideAc);

    function renderAc() {
      ac.textContent = '';
      acItems.forEach((em, i) => {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = `em-ac-row${i === acIdx ? ' on' : ''}`;
        b.appendChild(makeEmoteImg(em, 'em-ac-img'));
        const nm = document.createElement('span'); nm.textContent = em.n; b.appendChild(nm);
        if (em.a) { const tag = document.createElement('small'); tag.textContent = 'GIF'; b.appendChild(tag); }
        b.onmousedown = (e) => { e.preventDefault(); applyAc(i); };
        ac.appendChild(b);
      });
      ac.hidden = !acItems.length;
    }

    function applyAc(i) {
      const em = acItems[i];
      const rep = acMatch;
      if (!em) return;
      hideAc();
      noteRecent(em.n);
      insertEmoteOrText(insertTokenFor(em), em, rep);
    }

    ed.addEventListener('input', (e) => {
      syncInput();
      saveSel();
      if (e && e.isComposing) return;
      const sel = window.getSelection && window.getSelection();
      if (!sel || !sel.rangeCount || !sel.isCollapsed || !catalog.length) { hideAc(); return; }
      const r = sel.getRangeAt(0);
      if (!r.startContainer || r.startContainer.nodeType !== 3) { hideAc(); return; }
      const node = r.startContainer;
      const left = (node.nodeValue || '').slice(0, r.startOffset);
      // Auto-convert completed :emoteName: right inside the input box into the real image
      const closed = /(?:^|[\s\u00A0]):([a-zA-Z0-9_!-]{2,24}):$/.exec(left);
      if (closed) {
        const hit = byLower.get(closed[1].toLowerCase());
        if (hit) {
          hideAc();
          noteRecent(hit.n);
          insertEmoteOrText(insertTokenFor(hit), hit, { node, start: r.startOffset - closed[1].length - 2, end: r.startOffset });
          return;
        }
      }
      const m = /(?:^|[\s\u00A0]):([a-zA-Z0-9_!-]{1,24})$/.exec(left);
      if (!m) { hideAc(); return; }
      const q = m[1].toLowerCase();
      acMatch = { node, start: r.startOffset - m[1].length - 1, end: r.startOffset };
      const starts = catalog.filter((e) => e.n.toLowerCase().startsWith(q));
      const contains = catalog.filter((e) => !e.n.toLowerCase().startsWith(q) && e.n.toLowerCase().includes(q));
      acItems = [...starts, ...contains].slice(0, 6);
      acIdx = 0;
      renderAc();
    });

    ed.addEventListener('drop', (e) => e.preventDefault());
    ed.addEventListener('paste', (e) => {
      e.preventDefault();
      const raw = ((e.clipboardData && e.clipboardData.getData('text/plain')) || '').replace(/[\r\n]+/g, ' ');
      if (!raw) return;
      const room = Math.max(0, maxLen - serializeEditor(ed).length);
      if (!room) return;
      const clip = raw.slice(0, room);
      const r = getInsertRange();
      if (!r) return;
      r.deleteContents();
      const tn = document.createTextNode(clip);
      r.insertNode(tn);
      const nextR = document.createRange();
      nextR.setStartAfter(tn);
      nextR.collapse(true);
      const sel = window.getSelection && window.getSelection();
      if (sel) { sel.removeAllRanges(); sel.addRange(nextR); }
      savedRange = nextR.cloneRange();
      syncInput();
    });

    ed.addEventListener('keydown', (e) => {
      if (!ac.hidden && acItems.length) {
        if (e.key === 'ArrowDown') { e.preventDefault(); acIdx = (acIdx + 1) % acItems.length; renderAc(); return; }
        if (e.key === 'ArrowUp') { e.preventDefault(); acIdx = (acIdx - 1 + acItems.length) % acItems.length; renderAc(); return; }
        if (e.key === 'Tab' || e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); applyAc(acIdx); return; }
        if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); hideAc(); return; }
      }
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
        e.preventDefault();
        syncInput();
        if (form.requestSubmit) form.requestSubmit();
        else form.dispatchEvent(new Event('submit', { cancelable: true, bubbles: true }));
      }
    });
    ed.addEventListener('keyup', saveSel);
    ed.addEventListener('mouseup', saveSel);
    ed.addEventListener('blur', () => { saveSel(); setTimeout(hideAc, 120); });

    // Capture-phase submit sync ensures clicking the Send button always delivers the latest rich editor contents
    form.addEventListener('submit', () => { syncInput(); }, true);

    function clear() {
      ed.innerHTML = '';
      input.value = '';
      savedRange = null;
      hideAc();
    }

    function destroy() {
      picker.destroy();
      openPickers.delete(hideAc);
      if (ac.parentNode) ac.remove();
    }

    return {
      picker, ed,
      syncOv: () => picker.syncOv(),
      close: () => { picker.close(); hideAc(); },
      clear,
      destroy,
      focus: () => placeCaretEnd(),
    };
  }

  /** Attach a top-right fullscreen quick-emote picker (clicking an emote sends it immediately to chat + screen). */
  function attachQuickPicker({ hostEl, onSendEmote, isOverlayOff, onToggleOverlay, onClose }) {
    ensureLoaded();
    return createPicker({
      hostEl,
      placement: 'top',
      onPick: (tok) => { if (onSendEmote) onSendEmote(tok); },
      isOverlayOff,
      onToggleOverlay,
      onClose,
    });
  }

  window.HSEmotes = {
    BASE_EMOJIS,
    ensureLoaded,
    isLoaded: () => loaded,
    list: () => catalog,
    parse,
    renderText,
    formatTime,
    hue,
    spawnChatOverlay,
    noteUsedFromText,
    attachInput,
    attachQuickPicker,
    closeAllPickers,
  };
})();
