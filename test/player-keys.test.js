'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

global.window = {};
require('../public/subs-core.js');
const { episodesToQueue, versionIds, queueNext, frameTime, readChoices, saveChoice, stepVolume, subsToRestore } = global.window.HSSubs;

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
function run(file, from, to, scope) {
  const code = fs.readFileSync(path.join(__dirname, '..', 'public', file), 'utf8').replace(/\r\n/g, '\n');
  const start = code.indexOf(from), end = code.indexOf(to, start);
  assert.ok(start >= 0 && end > start, `${file}: key handler not found`);
  new Function(...Object.keys(scope), code.slice(start, end))(...Object.values(scope));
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

function player() {
  const calls = [], video = fakeVideo(), document = { ...events(), fullscreenElement: null };
  const shown = { '#player': { hidden: false } };
  const $ = (sel) => (shown[sel] = shown[sel] || { hidden: true });
  const P = { plan: {}, fileId: 'f', skipActive: null }, WP = { token: '', info: null };
  const note = (name) => (...args) => { calls.push([name, ...args].join(' ')); };
  const scope = { video, document, $, P, WP, HSSubs: global.window.HSSubs, setTimeout: () => 0, clearTimeout() {}, wake() {},
    fileOf: () => ({ video: { fps: 25 } }), currentPosition: () => video.currentTime, isPlayerChatOpen: () => !!WP.chatOpen,
    setPlayerChatOpen: (on) => { WP.chatOpen = on; }, doSkip: (x) => calls.push(`skip ${x.kind}`) };
  for (const name of ['toast', 'seekTo', 'flipSubs', 'toggleFullscreen', 'closePlayer', 'closeDetails']) scope[name] = note(name);
  scope.hideAudioMenu = () => { $('#audio-menu').hidden = true; };
  scope.hideSubsMenu = () => { $('#subs-menu').hidden = true; };
  run('app.js', '// Playback speed. A new stream', "window.addEventListener('pagehide'", scope);
  return { video, document, $, P, WP, press: presser(document), did: () => calls.splice(0) };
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
  for (const key of ['ArrowRight', 'l']) { press(key); assert.deepEqual(did(), ['seekTo 110'], key); }
  for (const key of ['ArrowLeft', 'j']) { press(key); assert.deepEqual(did(), ['seekTo 90'], key); }
  press('l', { repeat: true }); assert.deepEqual(did(), ['seekTo 110']);
  video.currentTime = 4;
  press('ArrowLeft'); assert.deepEqual(did(), ['seekTo 0']);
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
  const { video, WP, press, did } = player();
  const locked = 'toast Speed stays at 1× while you host a Watch Party';
  WP.token = 't'; WP.info = { mine: true };
  press('>'); assert.equal(video.playbackRate, 1); assert.deepEqual(did(), [locked]);
  video.playbackRate = 1.5;
  assert.deepEqual([video.playbackRate, video.defaultPlaybackRate], [1, 1]);
  assert.deepEqual(did(), [locked]);
  WP.info = { mine: false }; // someone else's party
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

test('S skips an intro, but not to the next episode', () => {
  const { P, press, did } = player();
  press('s'); assert.deepEqual(did(), []);
  P.skipActive = { kind: 'next' }; press('s'); assert.deepEqual(did(), []);
  P.skipActive = { kind: 'intro' }; press('s'); assert.deepEqual(did(), ['skip intro']);
});

test('Esc closes what is open first, then the player, and leaves full screen to the browser', () => {
  const { $, WP, document, press, did } = player();
  $('#audio-menu').hidden = false; $('#subs-menu').hidden = false; WP.chatOpen = true;
  let picker = true;
  WP.quickPicker = { isOpen: () => picker, close: () => { picker = false; } };
  press('Escape'); assert.equal(picker, false); assert.equal($('#audio-menu').hidden, false);
  press('Escape'); assert.equal($('#audio-menu').hidden, true); assert.equal($('#subs-menu').hidden, false);
  press('Escape'); assert.equal($('#subs-menu').hidden, true); assert.equal(WP.chatOpen, true);
  press('Escape'); assert.equal(WP.chatOpen, false); assert.deepEqual(did(), []);
  document.fullscreenElement = {};
  press('Escape'); assert.deepEqual(did(), []);
  document.fullscreenElement = null;
  press('Escape'); assert.deepEqual(did(), ['closePlayer']);
  $('#player').hidden = true; $('#modal').hidden = false;
  press('Escape'); assert.deepEqual(did(), ['closeDetails']);
});

test('player keys work from buttons and the seek bar, but not while typing, with Ctrl, or with the player closed', () => {
  const { video, $, press, did } = player();
  const range = element('input', { type: 'range' }), button = element('button');
  press('c', { target: range }); press('c', { target: button }); assert.deepEqual(did(), ['flipSubs', 'flipSubs']);
  assert.equal(press('ArrowRight', { target: range }).prevented, true); assert.deepEqual(did(), ['seekTo 110']);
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
  $('#player').hidden = true;
  quiet({}, 'closed');
});

test('a focused video leaves Space and the arrows to the page', () => {
  const { video } = player();
  const press = (key, more = {}) => {
    const e = { key, prevented: false, stopped: false, preventDefault() { e.prevented = true; }, stopImmediatePropagation() { e.stopped = true; }, ...more };
    video.fire('keydown', e);
    return [e.prevented, e.stopped];
  };
  for (const key of [' ', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown']) {
    assert.deepEqual(press(key), [true, false], key);
    assert.deepEqual(press(key, { ctrlKey: true }), [false, true], `Ctrl ${key}`);
  }
  assert.deepEqual(press('Tab'), [false, false]);
});

test('Watch Party guests have volume, mute, subtitle, full screen and Esc keys', () => {
  const calls = [], video = fakeVideo(), document = events();
  const menu = { hidden: true }, amenu = { hidden: true }, S = { entered: true, ended: false };
  const note = (name) => (...args) => { calls.push([name, ...args].join(' ')); };
  run('party/room.js', "document.addEventListener('keydown', (e) => {\n    if (!S.entered", "document.addEventListener('visibilitychange'", {
    document, video, S, menu, amenu, quickPicker: null, quickOpen: () => false, HSSubs: global.window.HSSubs,
    wakeControls() {}, syncMute: note('syncMute'), showToast: note('toast'), flipSubs: note('flipSubs'), toggleFs: note('toggleFs'),
  });
  const press = presser(document), did = () => calls.splice(0);

  assert.equal(press('ArrowUp').prevented, true); assert.deepEqual(did(), ['toast Volume 55%', 'syncMute']);
  press('ArrowDown', { repeat: true }); assert.deepEqual(did(), ['toast Volume 50%', 'syncMute']);
  press('m'); assert.equal(video.muted, true); assert.deepEqual(did(), ['syncMute']);
  press('c'); press('F'); assert.deepEqual(did(), ['flipSubs', 'toggleFs']);
  amenu.hidden = false; press('Escape'); assert.equal(amenu.hidden, true);

  for (const key of ['m', 'c', 'f']) press(key, { repeat: true });
  for (const key of ['m', 'c', 'f', 'ArrowUp']) { press(key, { ctrlKey: true }); press(key, { target: element('input') }); }
  assert.equal(press('ArrowUp', { target: element('div', { inside: '#log' }) }).prevented, false);
  for (const key of [' ', 'k', 'ArrowRight', '>', '.']) press(key); // the host decides these
  S.entered = false; press('c');
  assert.deepEqual(did(), []);
  assert.deepEqual([video.paused, video.muted, video.volume, video.playbackRate, video.currentTime], [true, true, 0.5, 1, 100]);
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

test('versions of an episode have its number and about its length', () => {
  const ep = (id, season, episode, duration) => ({ id, season, episode, duration });
  const eps = [ep('hd', 1, 1, 1400), ep('uhd', 1, 1, 1420), ep('double', 1, 1, 2800), ep('2', 1, 2, 1400), ep('s2', 2, 1, 1400)];
  assert.deepEqual(versionIds(eps, 'uhd'), ['hd', 'uhd']);
  assert.deepEqual(versionIds(eps, 'double'), ['double']);
});
