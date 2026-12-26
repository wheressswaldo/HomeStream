'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

global.window = {};
require('../public/subs-core.js');
const { episodesToQueue, versionIds, queueNext, queueStart, frameTime, readChoices, saveChoice, stepVolume, subsToRestore } = global.window.HSSubs;

test('volume keys move in 5% steps, stay within range, and only up unmutes', () => {
  const video = { volume: 0.98, muted: false };
  assert.equal(stepVolume(video, 1), 'Volume 100%');
  assert.equal(stepVolume(video, 1), 'Volume 100%');
  assert.equal(stepVolume(video, -1), 'Volume 95%');
  video.muted = true;
  assert.equal(stepVolume(video, -1), 'Volume 90% (muted)');
  assert.equal(stepVolume(video, 1), 'Volume 95%');
  video.volume = 0.02;
  assert.equal(stepVolume(video, -1), 'Volume 0%');
});

test('the subtitle key brings back what was on before', () => {
  const list = [{ t: 'en', base: 'en' }, { t: 'signs', base: 'ja', forced: true }, { t: 'ja', base: 'ja' }];
  const data = {};
  const store = { get: (k) => data[k], set: (k, v) => { data[k] = v; } };
  const choice = () => readChoices(store)['show:x'];

  saveChoice(store, 'show:x', { base: 'ja', forced: true });
  saveChoice(store, 'show:x', 'off');
  assert.equal(choice().pick, 'off');
  assert.deepEqual(subsToRestore(list, choice()), { track: 'signs' });

  saveChoice(store, 'show:x', { base: 'en+ja' });
  saveChoice(store, 'show:x', 'off');
  assert.deepEqual(subsToRestore(list, choice()), { bases: ['en', 'ja'] });
  assert.deepEqual(subsToRestore([list[2]], choice()), { track: 'ja' }); // the next episode lacks English
});

test('with nothing on before, the subtitle key uses the profile, then English, then the first track', () => {
  const list = [{ t: 'fr', base: 'fr' }, { t: 'en', base: 'en' }];
  assert.deepEqual(subsToRestore(list, undefined, { base: 'fr' }), { track: 'fr' });
  assert.deepEqual(subsToRestore(list, { pick: 'off' }), { track: 'en' });
  assert.deepEqual(subsToRestore([list[0]]), { track: 'fr' });
  assert.deepEqual(subsToRestore([]), { track: null });
});

test('frame keys move exactly one picture, also far into a 23.976 fps film', () => {
  const rate = 24000 / 1001;
  const frame = (t) => Math.floor(t * rate);
  let t = 7000 / rate; // right on the edge of picture 7000
  for (let i = 1; i <= 500; i++) { t = frameTime(t, 1, 23.98, 7200); assert.equal(frame(t), 7000 + i); }
  for (let i = 1; i <= 500; i++) { t = frameTime(t, -1, 23.98, 7200); assert.equal(frame(t), 7500 - i); }
  assert.equal(frame(frameTime(7000, 1, 23.98, 7200)), frame(7000) + 1);
});

test('frame keys stop at the first and before the last picture, and assume 24 fps when the rate is unknown', () => {
  assert.equal(frameTime(0, -1, 25, 10), 0.02);
  assert.equal(frameTime(9.9, 1, 25, 10), 9.94);
  assert.equal(frameTime(9.94, 1, 25, 10), 9.94);
  assert.equal(frameTime(10, -1, 25, 10), 9.94);
  assert.equal(frameTime(1, 1, null, NaN), 25.5 / 24);
});

// The pages' own key handlers, cut out of their scripts (which export nothing) and run against a stand-in page. Moving
// the lines named here means updating these markers.
/** result: what to return from it. */
function run(file, parts, scope, result = 'null') {
  const code = fs.readFileSync(path.join(__dirname, '..', 'public', file), 'utf8').replace(/\r\n/g, '\n');
  const cut = parts.map(([from, to]) => {
    const start = code.indexOf(from), end = code.indexOf(to, start);
    assert.ok(start >= 0 && end > start, `${file}: "${from}" not found`);
    return code.slice(start, end);
  });
  return new Function(...Object.keys(scope), `${cut.join('\n')}\nreturn ${result};`)(...Object.values(scope));
}
function events() {
  const list = [];
  return {
    addEventListener: (type, fn) => list.push([type, fn]),
    fire: (type, e) => list.filter(([t]) => t === type).forEach(([, fn]) => fn(e)),
  };
}
function fakeVideo() {
  let rate = 1;
  const video = {
    ...events(), paused: true, seeking: false, muted: false, volume: 0.5, currentTime: 100, duration: 1000, defaultPlaybackRate: 1,
    play() { video.paused = false; }, pause() { video.paused = true; }, blur() {},
    get playbackRate() { return rate; },
    set playbackRate(r) { if (r !== rate) { rate = r; video.fire('ratechange'); } },
  };
  return video;
}
/** An element of this tag, inside something that matches the selector `inside`. */
const element = (tag, { type, inside } = {}) => ({
  tagName: tag.toUpperCase(), isContentEditable: false,
  matches: (sel) => sel.split(', ').some((x) => x === tag || (x === 'input:not([type="range"])' && tag === 'input' && type !== 'range')),
  closest: (sel) => (sel.split(', ').includes(inside) ? {} : null),
});
const presser = (target) => (key, more = {}) => {
  const e = { key, target: element('body'), prevented: false, preventDefault() { e.prevented = true; }, ...more };
  target.fire('keydown', e);
  return e;
};

function player(canControl = true) {
  const calls = [], video = fakeVideo(), document = { ...events(), fullscreenElement: null };
  const root = { hidden: false, classList: { contains: () => false, add() {} } }, open = { menu: false, picker: false, chat: false };
  const shown = {}, $ = (sel) => (shown[sel] = shown[sel] || {}); // the buttons, by selector
  const P = { plan: {}, fileId: 'f', offset: 0, fps: 25 };
  const note = (name) => (...args) => { calls.push([name, ...args].join(' ')); };
  const close = (what) => () => { const was = open[what]; open[what] = false; return was; };
  const page = {
    canControl: () => canControl, hosting: false, speedLocked: () => page.hosting,
    control: { play: () => video.play(), pause: () => video.pause(), seek: (t) => { calls.push(`seek ${t}`); video.currentTime = t; } },
    back: note('back'), skip: note('skip'), closed: note('closed'), pickerOpen: () => open.picker, closePicker: close('picker'), closeSide: close('chat'),
  };
  const seek = { getBoundingClientRect: () => ({ left: 0, width: 100 }), setPointerCapture() {} }, slider = { max: 1000, value: 0 }, stage = events();
  const scope = { video, document, root, page, P, $, seek, slider, stage, volume: {}, HSSubs: global.window.HSSubs, setTimeout: (fn, ms) => { if (ms === 220) fn(); return 0; }, clearTimeout() {},
    toast: note('toast'), flipSubs: note('flipSubs'), toggleFullscreen: note('toggleFullscreen'), lockedNote: note('locked'), fullscreenEl: () => document.fullscreenElement,
    menuOpen: () => open.menu, hideMenus: close('menu'), currentPosition: () => video.currentTime,
    wake() {}, canIdle: () => true, previewAt() {}, hidePreview() {}, renderTime() {}, dragging: false, releaseTimer: 0, idleTimer: 0 };
  run('player-core.js', [
    ["function command(name", "// iOS only lets"],
    ["$('#bar-play').onclick", "// The seek bar."],
    ['const pointerTime = ', '/** Moves this video'],
    ['let press = {}', "['pointermove', 'touchstart'"],
    ['function setSpeed(', '/** Fits the picture again'],
  ], scope);
  return { video, document, root, page, open, $, seek, slider, stage, press: presser(document), did: () => calls.splice(0) };
}

test('Space and K play and pause', () => {
  const { video, press } = player();
  for (const key of [' ', 'k', 'K']) {
    press(key); assert.equal(video.paused, false, key);
    press(key); assert.equal(video.paused, true, key);
  }
});

test('arrows, J and L skip 10 seconds, not before the start, and repeat while held', () => {
  const { video, press, did } = player();
  for (const key of ['ArrowRight', 'l']) { video.currentTime = 100; press(key); assert.deepEqual(did(), ['seek 110'], key); }
  for (const key of ['ArrowLeft', 'j']) { video.currentTime = 100; press(key); assert.deepEqual(did(), ['seek 90'], key); }
  video.currentTime = 100; press('l', { repeat: true }); assert.deepEqual(did(), ['seek 110']);
  video.currentTime = 4;
  press('ArrowLeft'); assert.deepEqual(did(), ['seek 0']);
});

test('M mutes, C flips subtitles and F toggles full screen, once per press', () => {
  const { video, press, did } = player();
  press('m'); assert.equal(video.muted, true); assert.deepEqual(did(), ['toast Muted']);
  press('m'); assert.equal(video.muted, false); assert.deepEqual(did(), ['toast Sound on']);
  press('c'); assert.deepEqual(did(), ['flipSubs']);
  press('f'); assert.deepEqual(did(), ['toggleFullscreen']);
  for (const key of [' ', 'm', 'c', 'f', '>']) press(key, { repeat: true });
  assert.deepEqual(did(), []);
  assert.deepEqual([video.paused, video.muted, video.playbackRate], [true, false, 1]);
});

test('the volume arrows repeat while held, and scroll a focused chat instead', () => {
  const { video, press } = player();
  assert.equal(press('ArrowUp').prevented, true);
  press('ArrowUp', { repeat: true });
  assert.equal(video.volume, 0.6);
  press('ArrowDown');
  assert.equal(video.volume, 0.55);
  assert.equal(press('ArrowUp', { target: element('div', { inside: '[role="log"]' }) }).prevented, false);
  assert.equal(video.volume, 0.55);
});

test('< and > change the speed within 0.25x to 2x, and new streams keep it', () => {
  const { video, press } = player();
  press('>'); assert.deepEqual([video.playbackRate, video.defaultPlaybackRate], [1.25, 1.25]);
  for (let i = 0; i < 9; i++) press('>');
  assert.equal(video.playbackRate, 2);
  for (let i = 0; i < 9; i++) press('<');
  assert.equal(video.playbackRate, 0.25);
  video.playbackRate = 1.75; // the browser's own menu
  assert.equal(video.defaultPlaybackRate, 1.75);
});

test('hosting a Watch Party holds the speed at 1x, for the keys and the browser menu', () => {
  const { video, page, press, did } = player();
  const locked = 'toast Speed stays at 1× in a Watch Party';
  page.hosting = true;
  press('>'); assert.equal(video.playbackRate, 1); assert.deepEqual(did(), [locked]);
  video.playbackRate = 1.5;
  assert.deepEqual([video.playbackRate, video.defaultPlaybackRate], [1, 1]);
  assert.deepEqual(did(), [locked]);
  page.hosting = false;
  press('>'); assert.equal(video.playbackRate, 1.25);
});

test(', and . step one frame, only while paused and once the last step is showing', () => {
  const { video, press } = player();
  press('.'); assert.equal(video.currentTime, 2501.5 / 25);
  press('.', { repeat: true }); assert.equal(video.currentTime, 2502.5 / 25);
  press(','); assert.equal(video.currentTime, 2501.5 / 25);
  video.seeking = true;
  press('.'); assert.equal(video.currentTime, 2501.5 / 25);
  video.seeking = false; video.paused = false;
  for (const key of ['.', ',']) { press(key); assert.equal(video.currentTime, 2501.5 / 25, key); }
});

test('Esc closes what is open first, then the player, and leaves full screen to the browser', () => {
  const { open, root, document, press, did } = player();
  Object.assign(open, { menu: true, picker: true, chat: true });
  press('Escape'); assert.deepEqual(open, { menu: true, picker: false, chat: true });
  press('Escape'); assert.deepEqual(open, { menu: false, picker: false, chat: true });
  press('Escape'); assert.deepEqual(open, { menu: false, picker: false, chat: false }); assert.deepEqual(did(), []);
  document.fullscreenElement = {};
  press('Escape'); assert.deepEqual(did(), []);
  document.fullscreenElement = null;
  press('Escape'); assert.deepEqual(did(), ['back']);
  root.hidden = true;
  press('Escape'); assert.equal(did().length, 1); // the page's own (closed)
});

test('player keys work from buttons and the seek bar, but not while typing, with Ctrl, or with the player closed', () => {
  const { video, root, page, press, did } = player();
  const range = element('input', { type: 'range' }), button = element('button');
  press('c', { target: range }); press('c', { target: button }); assert.deepEqual(did(), ['flipSubs', 'flipSubs']);
  assert.equal(press('ArrowRight', { target: range }).prevented, true); assert.deepEqual(did(), ['seek 110']);
  press(' ', { target: range }); assert.equal(video.paused, false);
  assert.equal(press(' ', { target: button }).prevented, false); assert.equal(video.paused, false); // Space presses the button

  const keys = [' ', 'k', 'j', 'l', 'm', 'c', 'f', 's', '<', '>', ',', '.', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'];
  const quiet = (more, why) => {
    for (const key of keys) assert.equal(press(key, more).prevented, false, `${why}: ${key}`);
    assert.deepEqual(did(), [], why);
    assert.deepEqual([video.paused, video.muted, video.volume, video.playbackRate], [false, false, 0.5, 1], why);
  };
  quiet({ target: element('input', { type: 'text' }) }, 'text box');
  quiet({ target: { ...element('div'), isContentEditable: true } }, 'editor');
  quiet({ target: element('div', { inside: '.wp-send' }) }, 'chat');
  for (const mod of ['ctrlKey', 'metaKey', 'altKey']) quiet({ [mod]: true }, mod);
  root.hidden = true; page.closed = () => {};
  quiet({}, 'closed');
});

// Every way to play, pause or seek: the keys, the play button, the seek bar with a pointer or a screen reader, the picture.
function useEverything({ $, seek, slider, stage, video, press }) {
  for (const key of [' ', 'k', 'j', 'l', 'ArrowLeft', 'ArrowRight', ',', '.', '<', '>', 's']) press(key);
  $('#bar-play').onclick();
  seek.onpointerdown({ button: 0, clientX: 50 }); seek.onpointermove({ clientX: 60, pointerType: 'mouse' }); seek.onpointerup({});
  slider.value = 700; slider.onchange();
  stage.fire('pointerdown', { pointerType: 'mouse' }); stage.fire('click', { target: video, detail: 1 });
}

test('a viewer without control can not play, pause, seek or change the speed in any way', () => {
  for (const paused of [true, false]) {
    const it = player(false);
    it.video.paused = paused;
    useEverything(it);
    assert.deepEqual([it.video.paused, it.video.currentTime, it.video.playbackRate], [paused, 100, 1]);
    assert.deepEqual(it.did(), ['locked', 'locked']); // the play button and the seek bar say why
    it.press('m'); it.press('c'); it.press('f'); it.press('ArrowUp'); // these are theirs
    assert.deepEqual(it.did(), ['toast Muted', 'flipSubs', 'toggleFullscreen', 'toast Volume 55%']);
  }
});

test('the seek bar goes where it is let go, once, and the slider in it works on its own', () => {
  const { seek, slider, did } = player();
  seek.onpointerdown({ button: 0, clientX: 50 }); seek.onpointermove({ clientX: 60 }); assert.deepEqual(did(), []);
  seek.onpointerup({}); seek.onpointerup({}); assert.deepEqual(did(), ['seek 600']);
  slider.value = 700; slider.onchange(); assert.deepEqual(did(), ['seek 700']);
});

test('a mouse click on the picture plays and pauses; a tap does not', () => {
  const { stage, video } = player();
  const click = (pointerType, target = video) => { stage.fire('pointerdown', { pointerType }); stage.fire('click', { target, detail: 1 }); };
  video.closest = () => null;
  click('mouse'); assert.equal(video.paused, false);
  click('mouse', element('button')); assert.equal(video.paused, false);
  click('touch'); assert.equal(video.paused, false);
  click('mouse'); assert.equal(video.paused, true);
});

test('the host and users may control the video, and only the host may remove people', () => {
  require('../public/party-chat.js');
  const { may } = global.window.HSPartyChat;
  assert.deepEqual(may('host'), { control: true, remove: true });
  assert.deepEqual(may('member'), { control: true, remove: false });
  for (const kind of ['guest', undefined]) assert.deepEqual(may(kind), { control: false, remove: false }, kind);
});

test('what a user did is followed until the host has done it too, or did not in time', () => {
  const S = { clockOff: 0, mine: null, data: { hostAway: false, state: { fileId: 'f', playing: true, pos: 100, at: Date.now() } } };
  const did = [];
  const { doMine, wanted, expected } = run('party/room.js', [['const serverNow = ', '/** How to play what the host plays.']], {
    S, P: { fileId: 'f' }, player: { currentPosition: () => 100 }, chat: { act: (...a) => did.push(a) },
  }, '{ doMine, wanted, expected }');
  const host = (more) => { S.data.state = { fileId: 'f', playing: true, pos: 100, at: S.mine.at + 1, ...more }; };

  doMine('pause'); assert.equal(wanted().playing, false);
  host({}); assert.equal(wanted().playing, false); // the host's report from before the pause reached them
  host({ playing: false }); assert.equal(wanted(), S.data.state); assert.equal(S.mine, null);

  doMine('seek', 500); assert.equal(expected(), 500);
  host({ playing: false }); assert.equal(expected(), 500);
  host({ playing: false, pos: 500 }); expected(); assert.equal(S.mine, null);

  doMine('play'); S.mine.until = 0; assert.equal(wanted().playing, false); // never happened: back to the host
  doMine('seek', 5); S.data.state = { ...S.data.state, fileId: 'g' }; assert.equal(wanted().fileId, 'g');
  assert.deepEqual(did.map((a) => a[0]), ['pause', 'seek', 'play', 'seek']);
});

test('the server hands guests every file the Watch Party room loads', () => {
  const read = (...file) => fs.readFileSync(path.join(__dirname, '..', ...file), 'utf8');
  const server = read('server.js'), list = server.slice(server.indexOf('function serveParty('), server.indexOf('if (name && Object.hasOwn(FILES'));
  const files = [...read('public', 'party', 'room.html').matchAll(/"\/party\/([\w.-]+)"/g)].map((m) => m[1]);
  assert.ok(files.length > 5);
  for (const file of files) assert.ok(list.includes(`'${file}'`), file);
});

test('the server hands guests the styled subtitle renderer and nothing else from vendor', () => {
  const pub = path.join(__dirname, '..', 'public'), vendor = path.join(pub, 'vendor');
  const serve = run('../server.js', [['function serveParty(', '/** For outside visitors: video']], {
    path, fs, PUBLIC: pub, assetVer: () => '1', PARTY_TOKEN: /^[A-Za-z0-9_-]{43}$/,
    serveFile: (_req, _res, file) => file, send: (_res, code) => code, stampedHtml() {},
  }, 'serveParty');
  const files = fs.readdirSync(path.join(vendor, 'jassub'), { recursive: true, withFileTypes: true }).filter((e) => e.isFile())
    .map((e) => path.relative(vendor, path.join(e.parentPath || e.path, e.name)).replace(/\\/g, '/')).filter((n) => !n.includes('LICENSE'));
  assert.equal(files.length, 7);
  for (const file of files) assert.equal(serve({}, {}, file), path.join(vendor, file));
  for (const name of ['jassub', 'jassub/LICENSE.txt', 'jassub/wasm', 'jassub/../hls.js-LICENSE', 'jassub/worker/../../../app.js', 'vendor/hls.min.js', 'app.js', 'style.css']) assert.equal(serve({}, {}, name), 404, name);
});

test('a plan that arrives after the host moved on is dropped and asked for again', async () => {
  const S = { fileSeq: 1, loading: false, retryAt: 0 };
  let answer;
  const request = run('party/room.js', [['async function requestPlan(', 'function play()']], {
    S, call: () => new Promise((ok, no) => { answer = { ok, no }; }),
  }, 'requestPlan');
  const settled = (p) => Promise.race([p.then(() => 'used', () => 'failed'), new Promise((r) => setTimeout(r, 5, 'dropped'))]);

  let asked = request('f', ''); assert.equal(S.loading, true);
  answer.ok({}); assert.equal(await settled(asked), 'used'); assert.deepEqual([S.loading, S.retryAt], [false, 0]);
  for (const how of ['ok', 'no']) {
    asked = request('f', ''); S.fileSeq += 1; answer[how]({});
    assert.equal(await settled(asked), 'dropped', how); assert.deepEqual([S.loading, S.retryAt], [false, 1], how);
  }
  asked = request('f', ''); answer.no(new Error('no'));
  assert.equal(await settled(asked), 'failed'); assert.ok(S.retryAt > Date.now()); // the page tries again later
});

test('Queue unwatched takes one version of each episode, and none of one that is watched, queued or playing', () => {
  const ep = (id, episode, progress) => ({ id, season: 1, episode, progress });
  const eps = [ep('1hd', 1), ep('1uhd', 1), ep('2hd', 2), ep('2uhd', 2, { finished: true }), ep('3', 3, { position: 60, finished: false })];
  assert.deepEqual(episodesToQueue(eps, new Set(), null), ['1hd', '3']);
  for (const playing of ['1hd', '1uhd']) assert.deepEqual(episodesToQueue(eps, new Set(), playing), ['3']);
  assert.deepEqual(episodesToQueue(eps, new Set(['1uhd']), null), ['1uhd', '3']);
  assert.deepEqual(episodesToQueue(eps.slice(0, 2), new Set(), '1uhd'), []);
});

test('the queue plays the entry below, watched or not, and passes over missing files', () => {
  const [playing, watched, missing] = [{ playing: true }, { watched: true }, { missing: true }];
  assert.equal(queueNext([{}, playing, missing, watched, {}]), watched);
  assert.equal(queueNext([{}, playing]), null);
  const next = {};
  assert.equal(queueNext([watched, missing, next]), next); // the playing entry was removed
  assert.equal(queueNext([watched]), null);
});

test('Start Party picks the first entry, resumes where stopped, or advances past finished ones', () => {
  const q = (id, more = {}) => ({ id, ...more });
  assert.equal(queueStart([], 0, false), null);
  const [a, b, c] = [q(1), q(2), q(3)];
  assert.equal(queueStart([a, b], 0, false), a);
  assert.equal(queueStart([q(1, { missing: true }), b], 0, false), b);
  assert.equal(queueStart([a, b, c], 2, true), b); // stopped midway on #2 even though #1 is unwatched
  assert.equal(queueStart([q(1, { watched: true }), q(2, { watched: true }), c], 2, false), c); // finished #2, added #3
  assert.equal(queueStart([q(1, { watched: true }), q(2, { watched: true })], 2, false), null); // finished all
  assert.equal(queueStart([a, q(2, { watched: true }), c], 2, false), c); // finished #2 with #1 unwatched: continues to #3
  assert.equal(queueStart([q(1, { watched: true }), b], 1, true).id, 1); // stopped midway while rewatching #1
  assert.equal(queueStart([a, q(2, { playing: true })], 0, false), null); // already playing
});

test('versions of an episode have its number and about its length', () => {
  const ep = (id, season, episode, duration) => ({ id, season, episode, duration });
  const eps = [ep('hd', 1, 1, 1400), ep('uhd', 1, 1, 1420), ep('double', 1, 1, 2800), ep('2', 1, 2, 1400), ep('s2', 2, 1, 1400)];
  assert.deepEqual(versionIds(eps, 'uhd'), ['hd', 'uhd']);
  assert.deepEqual(versionIds(eps, 'double'), ['double']);
});
