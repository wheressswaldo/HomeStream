'use strict';
// The Watch Party chat beside the video: messages, who is here, floating emotes, and who played, paused or jumped. The host's page (app.js) and the
// viewers' room (party/room.js) both use it; each keeps its own connection to the party and passes on what arrives.
//
//   const chat = HSPartyChat.create({
//     root, player,        the .player element and the player in it (player-core.js)
//     store, toast,
//     call(path, data),    POST to the party API: a promise of the answer
//     refresh(),           called after sending or removing: ask for the party's state if no live connection is open
//     gone(error),         optional: did sending fail because this viewer is no longer in the party?
//     refused(error),      optional: a play, pause or seek did not reach the host
//     renderQueue(box, q, open), optional: host's interactive queue renderer; without it, viewers see a read-only list
//   });
window.HSPartyChat = (() => {
  /** What each kind of participant may do. The server decides (lib/party.js); this only shapes the page. */
  const may = (kind) => ({ control: kind === 'host' || kind === 'member', remove: kind === 'host' });

  const svg = (size, body) => `<svg viewBox="0 0 24 24" width="${size}" height="${size}" aria-hidden="true">${body}</svg>`;
  const line = (d) => `<path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" d="${d}"/>`;
  const ICON = {
    chat: svg(20, line('M4 5.5A2.5 2.5 0 0 1 6.5 3h11A2.5 2.5 0 0 1 20 5.5v8A2.5 2.5 0 0 1 17.5 16H9l-5 4v-4.5z')),
    react: svg(20, `<circle cx="12" cy="12" r="9" fill="none" stroke="currentColor" stroke-width="2"/><circle cx="9" cy="10" r="1.2" fill="currentColor"/><circle cx="15" cy="10" r="1.2" fill="currentColor"/>${line('M8.5 14.5a4.5 4.5 0 0 0 7 0')}`),
    collapse: svg(18, line('M5 12h11M12 7l5 5-5 5M19 5v14')),
    people: svg(18, line('M16 20v-1.5a3.5 3.5 0 0 0-3.5-3.5h-5A3.5 3.5 0 0 0 4 18.5V20M10 11a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7M20 20v-1.5a3.5 3.5 0 0 0-2.5-3.35M15.5 4.15a3.5 3.5 0 0 1 0 6.7')),
  };
  const cleanText = (s) => Array.from(String(s == null ? '' : s).normalize('NFC')
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, '')
    .replace(/[ \t]+/g, ' ').trim()).slice(0, 500).join('');
  const el = (tag, cls, text) => {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  };
  const nameTag = (name, text = name) => { const b = el('b', '', text); b.style.color = `hsl(${HSEmotes.hue(name)} 70% 72%)`; return b; };

  function create({ root, player, store, toast, call, refresh, gone, refused, renderQueue }) {
    const $ = (s) => root.querySelector(s);
    // since: the newest message seen. pending: sent, and not back from the server yet. sheet: a second chat, in the host's
    // Watch Party screen. Either can show without the other.
    const C = { party: '', you: {}, people: [], queue: [], messages: [], pending: [], since: 0, cid: 0, joined: false, unread: 0, collapsed: false,
      panel: null, input: null, quick: null, sheet: null };
    const logs = () => [C.panel && $('#wp-plog'), C.sheet && C.sheet.log].filter(Boolean);
    const isOpen = () => !!(C.panel && !C.panel.hidden && !C.panel.classList.contains('collapsed'));
    const mine = (m) => m.name === C.you.name && m.kind === C.you.kind;

    // ------------------------------------------------------------ messages
    function buildRow(m) {
      const row = el('div', `wp-msg ${m.kind}`, m.kind === 'system' ? m.text : null);
      if (m.kind === 'system') return row;
      if (m.t) row.append(el('time', 'msg-time', HSEmotes.formatTime(m.t)));
      if (m.kind === 'host') row.append(el('em', '', 'HOST'));
      const text = el('span', 'msg-txt');
      text.dataset.raw = m.text;
      HSEmotes.renderText(text, m.text);
      row.append(nameTag(m.name, `${m.name}:`), ' ', text);
      return row;
    }
    /** The messages shown before the emotes had loaded, drawn again with them. */
    function redrawEmotes() {
      for (const log of logs()) for (const s of log.querySelectorAll('.msg-txt')) HSEmotes.renderText(s, s.dataset.raw);
    }
    const pendingRows = (log) => [...log.children].filter((x) => x.dataset.cid);
    function fillPending(log) {
      const rows = new Map(pendingRows(log).map((x) => [x.dataset.cid, x]));
      for (const p of C.pending) {
        let row = rows.get(String(p.cid));
        rows.delete(String(p.cid));
        if (!row) { row = buildRow(p); row.dataset.cid = p.cid; log.append(row); }
        row.classList.toggle('pending', p.state === 'pending');
        row.classList.toggle('failed', p.state === 'failed');
        let err = row.querySelector('.wp-msg-err');
        if (p.state !== 'failed') { if (err) err.remove(); continue; }
        if (!err) {
          err = el('div', 'wp-msg-err');
          const badge = el('i', '', '!'); badge.setAttribute('aria-hidden', 'true');
          const retry = el('button', '', 'Retry'), dismiss = el('button', '', 'Dismiss');
          retry.type = dismiss.type = 'button';
          retry.onclick = () => deliver(p);
          dismiss.onclick = () => { forget(p); render(); };
          err.append(badge, el('span'), retry, dismiss);
          row.append(err);
        }
        err.querySelector('span').textContent = p.error;
      }
      for (const row of rows.values()) row.remove();
    }
    function fill(log, toEnd) {
      const near = toEnd || !log._seen || log.scrollHeight - log.scrollTop - log.clientHeight < 80;
      const firstPending = pendingRows(log)[0] || null;
      for (const m of C.messages) {
        if (m.id <= (log._seen || 0)) continue;
        log._seen = m.id;
        log.insertBefore(buildRow(m), firstPending);
      }
      fillPending(log);
      while (log.children.length > 300 && !log.firstChild.dataset.cid) log.firstChild.remove();
      if (near) log.scrollTop = log.scrollHeight;
    }
    function renderViewerQueue(box, queue) {
      const sig = JSON.stringify(queue);
      if (box._sig !== sig) {
        box._sig = sig;
        if (!queue.length) { box.textContent = ''; box._now = null; return; }
        const ol = el('ol');
        for (const q of queue) {
          const li = el('li', ['missing', 'watched', 'playing'].filter((k) => q[k]).join(' '),
            `${q.title}${q.sub ? ` · ${q.sub}` : ''}${q.missing ? ' · File missing' : ''}${q.watched ? ' · ✓ Watched' : ''}${q.playing ? ' · Playing' : ''}`);
          if (q.playing) li.dataset.qid = String(q.id);
          ol.append(li);
        }
        box.replaceChildren(el('b', '', 'Queue'), ol);
      }
      const now = box.querySelector('.playing');
      if (!now) box._now = null;
      else if (box.clientHeight && isOpen() && box._now !== now.dataset.qid) { // bring what plays into view, also when the chat is opened later
        box._now = now.dataset.qid;
        box.scrollTop += now.getBoundingClientRect().top - box.getBoundingClientRect().top - 40;
      }
    }
    function render(toEnd) {
      for (const log of logs()) fill(log, toEnd);
      if (!C.panel) return;
      const qbox = $('#wp-pqueue');
      qbox.hidden = !C.queue.length;
      if (renderQueue) renderQueue(qbox, C.queue, isOpen());
      else renderViewerQueue(qbox, C.queue);
      renderPeople();
      $('#wp-chat-dot').hidden = !C.unread;
    }

    const forget = (p) => { C.pending = C.pending.filter((x) => x !== p); };
    async function deliver(p) {
      p.state = 'pending'; p.error = '';
      render(true);
      try {
        const { id } = await call('/api/party/chat', { text: p.text });
        if (!C.pending.includes(p)) return; // it came back through the live connection first
        if (id <= C.since) forget(p); else { p.serverId = id; p.state = 'sent'; }
        render();
        refresh();
      } catch (e) {
        if (!C.pending.includes(p)) return;
        if (gone && gone(e)) forget(p);
        p.state = 'failed'; p.error = e.message || 'Failed to send';
        render(true);
      }
    }
    function send(raw) {
      const text = cleanText(raw);
      if (!text) return;
      if (C.panel) showPeople(false);
      const p = { cid: ++C.cid, t: Date.now(), name: C.you.name || 'You', kind: C.you.kind || 'guest', text, state: 'pending' };
      HSEmotes.noteUsedFromText(text);
      p.floated = float(p);
      C.pending.push(p);
      deliver(p);
    }

    // ------------------------------------------------------------ floating emotes and messages
    const floatOff = () => store.get('hs.party.reactOff') === '1';
    const layer = () => $('#react-layer');
    const float = (m) => !floatOff() && !root.hidden && HSEmotes.spawnChatOverlay(layer(), m);
    function toggleFloat() {
      store.set('hs.party.reactOff', floatOff() ? null : '1');
      if (floatOff()) layer().textContent = '';
      for (const picker of [C.input, C.quick, C.sheet && C.sheet.input]) if (picker) picker.syncOv();
    }
    /** A reaction sent from the TV app: one emoji, floating up over the video. */
    function react(r) {
      if (!r || !r.emoji || floatOff() || root.hidden) return;
      while (layer().children.length >= 24) layer().firstChild.remove();
      const pop = el('div', `react-pop${r.kind === 'host' ? ' host' : ''}`);
      pop.style.left = `${(26 + Math.random() * 48).toFixed(1)}%`;
      pop.style.setProperty('--dx', `${Math.round((Math.random() - 0.5) * 76)}px`);
      pop.append(el('span', 're', r.emoji));
      if (r.name) pop.append(el('span', 'rn', r.name));
      pop.addEventListener('animationend', () => pop.remove(), { once: true });
      setTimeout(() => pop.remove(), 3500);
      layer().append(pop);
    }

    // ------------------------------------------------------------ play, pause and seek
    let seekTimer = null, seekWaiting = null, sending = Promise.resolve();
    /** This viewer played, paused or jumped: shows it here at once and tells the party. */
    function act(action, pos) {
      player.announce({ action, pos, name: C.you.name || 'You' });
      const body = { action, pos, fileId: player.P.fileId };
      flushSeek(action === 'seek'); // a newer jump replaces the waiting one
      if (action !== 'seek') return sendAct(body);
      seekWaiting = body; // a held key jumps many times a second: only where it ends up is sent
      seekTimer = setTimeout(flushSeek, 200);
    }
    function flushSeek(drop) {
      const body = seekWaiting;
      clearTimeout(seekTimer); seekWaiting = null;
      if (body && !drop) sendAct(body);
    }
    function sendAct(body) { // one after the other, so they arrive in order
      sending = sending.then(() => call('/api/party/control', body)).catch((e) => { if (refused) refused(e); });
    }
    /** An `act` event from the server. False: it was this viewer's own, shown already. */
    function acted(d) {
      if (d.by === C.you.id || d.fileId !== player.P.fileId) return false;
      player.announce(d);
      return true;
    }

    // ------------------------------------------------------------ who is here
    function renderPeople() {
      const box = $('#wp-pusers'), sig = JSON.stringify([C.people, C.you.kind]);
      if (box._sig === sig) return;
      box._sig = sig;
      $('#wp-pcount').textContent = C.people.length;
      box.replaceChildren(el('div', 'wp-pu-head', `Users in Chat · ${C.people.length}`));
      for (const [label, kind] of [['Host', 'host'], ['Users', 'member'], ['Guests', 'guest']]) {
        const isHost = kind === 'host', list = C.people.filter((p) => p.kind === kind);
        if (list.length) box.append(el('div', 'wp-pu-sec', label));
        for (const p of list) {
          const row = el('div', 'wp-pu-row');
          if (isHost) row.append(el('em', '', 'HOST'));
          row.append(nameTag(p.name), el('small', '', p.you ? 'you' : ''));
          if (may(C.you.kind).remove && !isHost) {
            const kick = el('button', 'wp-pu-kick', 'Remove');
            kick.type = 'button';
            kick.onclick = () => remove(p.id);
            row.append(kick);
          }
          box.append(row);
        }
      }
    }
    async function remove(id) {
      try { await call('/api/party/kick', { id }); refresh(); } catch (e) { toast(e.message); }
    }
    function showPeople(show) {
      const log = $('#wp-plog');
      $('#wp-pusers').hidden = !show; log.hidden = show;
      $('#wp-pusers-btn').classList.toggle('active', show);
      if (!show) log.scrollTop = log.scrollHeight;
    }

    // ------------------------------------------------------------ the panel beside the video
    function attachForm(form) {
      const input = HSEmotes.attachInput({ form, input: form.querySelector('input'), isOverlayOff: floatOff, onToggleOverlay: toggleFloat });
      form.onsubmit = (e) => {
        e.preventDefault();
        const text = form.querySelector('input').value;
        input.clear(); input.close();
        send(text);
      };
      return input;
    }
    function build() {
      const box = C.panel = el('aside', 'wp-pchat collapsed');
      box.hidden = true;
      box.innerHTML = `<div class="wp-pchat-in">
        <div class="wp-phead">
          <button type="button" class="wp-phbtn" id="wp-pcollapse" aria-label="Collapse chat" title="Collapse chat">${ICON.collapse}</button>
          <span class="wp-ptitle">Stream Chat</span>
          <button type="button" class="wp-phbtn" id="wp-pusers-btn" aria-label="Users in chat" title="Users in chat">${ICON.people}<span id="wp-pcount">1</span></button>
        </div>
        <div class="wp-pqueue" id="wp-pqueue" hidden></div>
        <div class="wp-pusers" id="wp-pusers" hidden></div>
        <div class="wp-log" id="wp-plog" role="log" aria-live="polite" aria-label="Chat"></div>
        <form class="wp-send" id="wp-psend" autocomplete="off"><input id="wp-pmsg" maxlength="500" placeholder="Say something" aria-label="Message"><button type="submit">Send</button></form>
      </div>`;
      root.append(box);
      box.addEventListener('transitionend', (e) => { if (e.target === box) player.layout(); });
      $('#wp-pcollapse').onclick = () => closeSide();
      $('#wp-pusers-btn').onclick = () => showPeople($('#wp-pusers').hidden);
      C.input = attachForm($('#wp-psend'));
      C.quick = HSEmotes.attachQuickPicker({
        hostEl: $('#player-stage'), onSendEmote: (emote) => { send(emote); player.wake(); },
        isOverlayOff: floatOff, onToggleOverlay: toggleFloat, onClose: player.wake,
      });
      $('.player-top').insertAdjacentHTML('beforeend', `<button type="button" class="icon-btn" id="wp-rbtn" aria-label="Watch Party emotes">${ICON.react}</button>
        <button type="button" class="audio-btn wp-pbtn" id="wp-pbtn" aria-label="Watch Party chat">${ICON.chat}<span>Chat</span><i id="wp-chat-dot" hidden></i></button>`);
      $('#wp-rbtn').onclick = (e) => { e.stopPropagation(); player.hideMenus(); C.quick.toggle(); player.wake(); };
      $('#wp-pbtn').onclick = () => {
        C.collapsed = false;
        setOpen(true);
        if (!window.matchMedia('(hover: none)').matches) C.input.focus(); // on a phone the keyboard would cover the chat
      };
    }
    function setOpen(open) {
      C.panel.classList.toggle('collapsed', !open);
      C.panel.inert = !open;
      root.classList.toggle('chat-open', open);
      if (open) { C.unread = 0; C.quick.close(); } else C.input.close();
      render(open);
      player.layout();
    }
    function setShown(shown) {
      C.panel.hidden = $('#wp-pbtn').hidden = $('#wp-rbtn').hidden = !shown;
    }
    /** Puts the chat beside the video: open where there is room for it, unless it was closed before. */
    function show() {
      if (C.panel && !C.panel.hidden) return;
      if (!C.panel) build();
      setShown(true);
      setOpen(!C.collapsed && !window.matchMedia('(max-width: 899px), (max-height: 500px) and (pointer: coarse)').matches);
    }
    function hide() {
      layer().textContent = '';
      if (!C.panel || C.panel.hidden) return;
      closePicker();
      setOpen(false);
      setShown(false);
    }
    /** These two answer whether there was something to close (the player's Escape key). */
    function closeSide() {
      if (!isOpen()) return false;
      C.collapsed = true;
      setOpen(false);
      player.wake();
      return true;
    }
    const pickerOpen = () => !!(C.quick && C.quick.isOpen());
    function closePicker() { const open = pickerOpen(); if (open) C.quick.close(); return open; }

    // ------------------------------------------------------------ the page's side
    /** The party's state as the server sends it (stateFor in lib/party.js), with the messages since the last one. */
    function update(d) {
      if (d.id !== C.party) { clear(); C.party = d.id; HSEmotes.ensureLoaded(redrawEmotes); }
      C.you = d.you; C.people = d.people; C.queue = Array.isArray(d.queue) ? d.queue : [];
      for (const m of d.chat) {
        if (m.id <= C.since) continue;
        C.since = m.id;
        let own = C.pending.find((p) => p.serverId === m.id);
        if (!own && mine(m)) own = C.pending.find((p) => !p.serverId && p.state === 'pending' && p.text === m.text);
        if (own) forget(own);
        C.messages.push(m);
        if (!C.joined) continue; // what was said before is not news
        if (!own || !own.floated) float(m);
        if (m.kind !== 'system' && !mine(m) && !isOpen() && !C.sheet) C.unread++;
      }
      C.messages.splice(0, C.messages.length - 200);
      C.joined = true;
      render();
    }
    function clear() {
      Object.assign(C, { party: '', you: {}, people: [], queue: [], messages: [], pending: [], since: 0, joined: false, unread: 0, collapsed: false });
      for (const log of logs()) { log.textContent = ''; log._seen = 0; }
      if (C.panel) {
        const qbox = $('#wp-pqueue');
        qbox.hidden = true; qbox.textContent = ''; qbox._sig = ''; qbox._now = null;
        showPeople(false);
      }
    }
    /** A second chat in the page's own log and form, until closeSheet. */
    function openSheet(log, form) {
      closeSheet();
      C.sheet = { log, input: attachForm(form) };
      C.unread = 0;
      render(true);
    }
    function closeSheet() {
      if (!C.sheet) return;
      C.sheet.input.destroy();
      C.sheet = null;
    }
    const settings = () => [{ label: 'Emote overlay', on: !floatOff(), toggle: toggleFloat }];

    return { update, clear, react, act, acted, remove, show, hide, closeSide, pickerOpen, closePicker, openSheet, closeSheet, settings, since: () => C.since };
  }
  return { may, create };
})();
