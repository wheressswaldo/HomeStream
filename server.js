'use strict';
const http = require('http');
const net = require('net');
const fs = require('fs');
const path = require('path');
const os = require('os');
const zlib = require('zlib');
const crypto = require('crypto');
const config = require('./lib/config');
const ff = require('./lib/ffmpeg');
const tmdb = require('./lib/tmdb');
const { Library } = require('./lib/library');
const { Jobs, playlistInfo, isPicture } = require('./lib/jobs');
const { Replacer } = require('./lib/replace');
const { Styled, isStyled } = require('./lib/styled');
const parse = require('./lib/parse');
const audio = require('./lib/audio');
const { Remote } = require('./lib/remote');
const { streamRange } = require('./lib/range');
const { Clips, isLocal: onServerPC } = require('./lib/clips');
const tv = require('./lib/tv'); // the Samsung TV app
const { Party, TOKEN_RE: PARTY_TOKEN } = require('./lib/party'); // Watch Party
const { SubFetch } = require('./lib/subfetch');
const { Dropped } = require('./lib/dropped');
const { Timing } = require('./lib/timing');
const { Checks } = require('./lib/check');
const { init: initArriving, arriving, held } = require('./lib/arriving');
const { WebpCache } = require('./lib/webp');
const chapters = require('./lib/chapters');

const cfg = config.load();
initArriving(cfg);
const clips = new Clips(cfg);
const preview = require('./lib/previews').previews(cfg.ffmpegPath);
const control = new (require('./lib/control').Control)();
const countMedia = chunk => { control.bytes += chunk.length; };
const profiles = new (require('./lib/profiles').Profiles)(cfg.dataDir);
const watchKey = ctx => ctx.profile ? 'profile:' + ctx.profile : ctx.remote && ctx.role !== 'owner' ? ctx.user : null;
ff.init(cfg); tmdb.init(cfg);
const PUBLIC = path.join(__dirname, 'public');
const IMAGES = cfg.imagesDir || path.join(cfg.dataDir, 'images');
const LEGACY_IMAGES = path.join(cfg.dataDir, 'images');
const webp = new WebpCache(cfg);
let lib; let jobs; let replacer; let styled; let remote; let subfetch; let dropped; let timing; let party;
// Who is asking: the home network (no login), or a signed-in visitor from outside (lib/remote.js).
const HOME = { remote: false };

// ---------------------------------------------------------------- playback log (data/play.log)
// Every video request and the player's own events, so playback problems on a phone can be diagnosed.
const PLAY_LOG = path.join(cfg.dataDir, 'play.log');
let logWrites = 0;
function plog(line) {
  line = line.replace(/(\/(?:m|pm|t|clip|party)\/)[\w-]{43}/g, '$1***');
  if (++logWrites % 200 === 1) {
    try { if (fs.statSync(PLAY_LOG).size > 5e6) fs.renameSync(PLAY_LOG, `${PLAY_LOG}.old`); } catch { /* new log */ }
  }
  fs.appendFile(PLAY_LOG, `${new Date().toISOString()} ${line}\n`, () => {});
}

// ---------------------------------------------------------------- helpers
const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.ico': 'image/x-icon',
  '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.mov': 'video/quicktime', '.mkv': 'video/x-matroska', '.webm': 'video/webm',
  '.m3u8': 'application/vnd.apple.mpegurl', '.m4s': 'video/iso.segment', '.vtt': 'text/vtt; charset=utf-8',
  '.wasm': 'application/wasm', '.woff2': 'font/woff2', '.woff': 'font/woff', '.ttf': 'font/ttf', '.otf': 'font/otf', '.ttc': 'font/collection',
};
const typeOf = (p) => TYPES[path.extname(p).toLowerCase()] || 'application/octet-stream';
const SAFE_NAME = /^(?!\.{1,2}$)[\w.-]+$/;
const underDir = (root, file) => {
  let r = path.resolve(root);
  let f = path.resolve(file);
  if (process.platform === 'win32') { r = r.toLowerCase(); f = f.toLowerCase(); }
  return f.startsWith(r + path.sep);
};
const resClosed = (res) => !!(res.writableEnded || res.destroyed || res.closed || (res.stream && (res.stream.closed || res.stream.destroyed)));
const sseBackedUp = (res) => ((res.stream ? res.stream.writableLength : res.writableLength) || 0) > 256 * 1024;

// ---------------------------------------------------------------- faster loading on other devices (Dec 14)
// Kong saw titles and posters load slowly on computers other than the PC. Three causes, fixed here:
// 1. Nothing was compressed: the library list (~400 KB of JSON), app.js and style.css went over Wi-Fi as is. Text now
//    goes gzip/brotli-compressed (5-6x smaller). Static files are compressed once and kept in memory.
// 2. The app's files were re-sent in full on every visit: browsers asked "changed since?" and always got the whole
//    file. They now get "304 Not Modified" when nothing changed.
// 3. Every poster came off the E: drive, which is kept busy by downloads and conversions. Pictures are now kept in
//    memory once read (posters, logos and backdrops are read in ahead of time), and TMDB pictures, whose names
//    change when the picture does, are cached by browsers for a year instead of a week.
const COMPRESSIBLE = /^(text\/|application\/(json|javascript|manifest\+json|wasm|vnd\.apple\.mpegurl)|image\/svg)/;
function encodingFor(req, type, size) {
  if (!req || req.method === 'HEAD' || size < 1024 || !COMPRESSIBLE.test(type || '')) return null;
  const ae = String(req.headers['accept-encoding'] || '');
  return /\bbr\b/.test(ae) ? 'br' : /\bgzip\b/.test(ae) ? 'gzip' : null;
}
const compress = (buf, enc, fast) => (enc === 'br'
  ? zlib.brotliCompressSync(buf, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: fast ? 4 : 9, [zlib.constants.BROTLI_PARAM_SIZE_HINT]: buf.length } })
  : zlib.gzipSync(buf, { level: fast ? 5 : 9 }));
// The browser already has this version (If-None-Match / If-Modified-Since).
function isFresh(req, etag, mtime) {
  const inm = req.headers['if-none-match'];
  if (inm) return inm.split(',').some((t) => t.trim() === etag || t.trim() === '*');
  const ims = req.headers['if-modified-since'] && Date.parse(req.headers['if-modified-since']);
  return !!(ims && mtime && Math.floor(mtime / 1000) * 1000 <= ims);
}

function send(res, code, body, headers = {}) {
  if (resClosed(res)) return;
  const isObj = body !== null && typeof body === 'object' && !Buffer.isBuffer(body);
  const h = { 'Content-Type': isObj ? 'application/json' : 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', ...headers };
  let data = isObj ? JSON.stringify(body) : body;
  const req = res.req;
  if (req && code === 200 && h.ETag && isFresh(req, h.ETag)) {
    res.writeHead(304, { ETag: h.ETag, 'Cache-Control': h['Cache-Control'], Vary: 'Accept-Encoding' });
    return res.end();
  }
  const size = data == null ? 0 : Buffer.byteLength(data);
  const enc = code < 300 || code >= 400 ? encodingFor(req, h['Content-Type'], size) : null;
  if (enc) {
    data = compress(Buffer.isBuffer(data) ? data : Buffer.from(data), enc, true);
    h['Content-Encoding'] = enc; h.Vary = 'Accept-Encoding';
  }
  res.writeHead(code, h);
  res.end(req && req.method === 'HEAD' ? undefined : data);
}

// Pictures kept in memory (LRU), preferring compact WebP variants so all Home artwork + thousands of episode stills
// fit comfortably in ~48 MB of RAM instead of bloating Node memory with raw JPEGs/PNGs.
const MEM_LIMIT = (Number(cfg.imageCacheMB) || 48) * 1024 * 1024;
const memFiles = new Map(); // path -> { buf, etag, mtime }
let memBytes = 0;
function memGet(file) {
  const m = memFiles.get(file);
  if (m) { memFiles.delete(file); memFiles.set(file, m); } // most recently used last
  return m;
}
function memEvict(file) {
  const old = memFiles.get(file);
  if (old) { memBytes -= old.buf.length; memFiles.delete(file); }
}
function memPut(file, buf, st) {
  if (buf.length > 4 * 1024 * 1024) return null;
  const old = memFiles.get(file);
  if (old) { memBytes -= old.buf.length; memFiles.delete(file); }
  const m = { buf, etag: `W/"${st.size.toString(16)}-${Math.floor(st.mtimeMs).toString(16)}"`, mtime: st.mtimeMs };
  memFiles.set(file, m); memBytes += buf.length;
  for (const [k, v] of memFiles) { if (memBytes <= MEM_LIMIT) break; memFiles.delete(k); memBytes -= v.buf.length; }
  return m;
}
/** Read a picture into memory ahead of time (posters, logos, backdrops, episode previews), one at a time. */
async function memWarm(file) {
  if (memFiles.has(file)) return;
  try {
    const st = await fs.promises.stat(file);
    if (st.isFile() && st.size <= 4 * 1024 * 1024) memPut(file, await fs.promises.readFile(file), st);
  } catch { /* not there */ }
}
function sendMem(req, res, m, type, cache, vary = '') {
  const headers = { 'Content-Type': type, 'Cache-Control': cache, ETag: m.etag, 'Last-Modified': new Date(m.mtime).toUTCString(), 'Access-Control-Allow-Origin': '*' };
  if (vary) headers.Vary = vary;
  if (isFresh(req, m.etag, m.mtime)) { res.writeHead(304, headers); return res.end(); }
  headers['Content-Length'] = m.buf.length;
  res.writeHead(200, headers);
  res.end(req.method === 'HEAD' ? undefined : m.buf);
}

// Versioned static assets: stamp ?v=<hash> into index.html / party/room.html so browsers cache JS/CSS/hls.js
// immutably for a year (0 repeat-visit round trips over WAN) while picking up any edit immediately.
const assetVerCache = new Map(); // file -> { checked, mtime, size, v }
function assetVer(file) {
  const now = Date.now();
  const c = assetVerCache.get(file);
  if (c && now - c.checked < 5000) return c.v;
  try {
    const st = fs.statSync(file);
    if (c && c.mtime === st.mtimeMs && c.size === st.size) { c.checked = now; return c.v; }
    const v = crypto.createHash('sha1').update(`${st.size}:${Math.floor(st.mtimeMs)}`).digest('hex').slice(0, 8);
    assetVerCache.set(file, { checked: now, mtime: st.mtimeMs, size: st.size, v });
    return v;
  } catch { return ''; }
}
const htmlStampCache = new Map();
function stampedHtml(file, pairs, extra = null) {
  const sig = [assetVer(file), ...pairs.map(([, p]) => assetVer(p)), ...(extra ? extra.map(([, p]) => assetVer(p)) : [])].join(':');
  const c = htmlStampCache.get(file);
  if (c && c.sig === sig) return c;
  let html = fs.readFileSync(file, 'utf8');
  for (const [urlPath, diskPath] of pairs) {
    const v = assetVer(diskPath);
    if (v) html = html.replace(`"${urlPath}"`, `"${urlPath}?v=${v}"`);
  }
  if (extra) {
    const vars = extra.map(([k, p]) => `${k}=${JSON.stringify(assetVer(p))}`).join(';');
    html = html.replace('</head>', `<script>${vars}</script></head>`);
  }
  const buf = Buffer.from(html);
  const etag = `W/"${crypto.createHash('sha1').update(buf).digest('base64url').slice(0, 18)}"`;
  const out = { sig, buf, etag };
  htmlStampCache.set(file, out);
  return out;
}

// Static app files compressed once per version (path + size + time), asynchronously, bounded in memory.
const zipped = new Map();
const zipPending = new Map();
const ZIP_MAX_BYTES = 16 * 1024 * 1024;
const ZIP_MAX_ENTRIES = 64;
let zipBytes = 0;
function zipSet(key, val) {
  const prev = zipped.get(key);
  if (prev) { zipBytes -= prev.buf.length; zipped.delete(key); }
  while ((zipped.size >= ZIP_MAX_ENTRIES || zipBytes + val.buf.length > ZIP_MAX_BYTES) && zipped.size) {
    const [ok, ov] = zipped.entries().next().value;
    zipped.delete(ok);
    zipBytes -= ov.buf.length;
  }
  zipped.set(key, val);
  zipBytes += val.buf.length;
}
function compressAsync(buf, enc) {
  return new Promise((resolve, reject) => {
    if (enc === 'br') zlib.brotliCompress(buf, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 6, [zlib.constants.BROTLI_PARAM_SIZE_HINT]: buf.length } }, (e, out) => (e ? reject(e) : resolve(out)));
    else zlib.gzip(buf, { level: 6 }, (e, out) => (e ? reject(e) : resolve(out)));
  });
}
function zippedFile(file, st, enc) {
  const key = `${enc}:${file}`;
  const z = zipped.get(key);
  if (z && z.size === st.size && z.mtime === st.mtimeMs) {
    zipped.delete(key); zipped.set(key, z);
    return Promise.resolve(z.buf);
  }
  const pKey = `${key}:${st.size}:${st.mtimeMs}`;
  if (!zipPending.has(pKey)) {
    const p = fs.promises.readFile(file).then((raw) => compressAsync(raw, enc)).then((buf) => {
      zipSet(key, { size: st.size, mtime: st.mtimeMs, buf });
      return buf;
    }).finally(() => zipPending.delete(pKey));
    zipPending.set(pKey, p);
  }
  return zipPending.get(pKey);
}

/** Serve a file with HTTP range support (needed for video seeking).
 *  memo: keep it in memory (pictures); zip: compress text (the app's own files). */
function serveFile(req, res, file, { cache = 'no-cache', type, memo = false, zip = false, vary = '' } = {}) {
  if (resClosed(res)) return;
  type = type || typeOf(file);
  if (memo && !req.headers.range) {
    const m = memGet(file);
    if (m) return sendMem(req, res, m, type, cache, vary);
  }
  fs.stat(file, (err, st) => {
    if (resClosed(res)) return;
    if (err || !st.isFile()) return send(res, 404, 'Not found');
    const etag = `W/"${st.size.toString(16)}-${Math.floor(st.mtimeMs).toString(16)}"`;
    const mtimeUtc = st.mtime.toUTCString();
    const headers = {
      'Content-Type': type, 'Accept-Ranges': 'bytes', 'Cache-Control': cache,
      'Last-Modified': mtimeUtc, ETag: etag, 'Access-Control-Allow-Origin': '*',
    };
    if (vary) headers.Vary = vary;
    if (!req.headers.range && (req.method === 'GET' || req.method === 'HEAD') && isFresh(req, etag, st.mtimeMs)) {
      if (zip) headers.Vary = vary ? `${vary}, Accept-Encoding` : 'Accept-Encoding';
      res.writeHead(304, headers);
      return res.end();
    }
    if (memo && !req.headers.range && st.size <= 4 * 1024 * 1024) {
      return fs.readFile(file, (e2, buf) => {
        if (resClosed(res)) return;
        if (e2) return send(res, 404, 'Not found');
        const m = memPut(file, buf, st) || { buf, etag, mtime: st.mtimeMs };
        sendMem(req, res, m, type, cache, vary);
      });
    }
    const enc = zip && !req.headers.range && st.size <= 16 * 1024 * 1024 ? encodingFor(req, type, st.size) : null;
    if (enc) {
      zippedFile(file, st, enc).then((body) => {
        if (resClosed(res)) return;
        delete headers['Accept-Ranges'];
        Object.assign(headers, { 'Content-Encoding': enc, Vary: vary ? `${vary}, Accept-Encoding` : 'Accept-Encoding', 'Content-Length': body.length });
        res.writeHead(200, headers);
        res.end(req.method === 'HEAD' ? undefined : body);
      }).catch(() => { if (!res.headersSent && !resClosed(res)) send(res, 404, 'Not found'); });
      return;
    }
    streamRange(req, res, file, st, headers);
  });
}

/** Playlists are small: read them whole and compress for WAN (36 KB VOD playlist -> ~3 KB). */
function servePlaylist(req, res, file) {
  if (resClosed(res)) return;
  fs.readFile(file, 'utf8', (err, text) => {
    if (resClosed(res)) return;
    if (err) return send(res, 404, 'Not found');
    if (!text.includes('#EXT-X-ENDLIST')) {
      // Still growing: start at the beginning, and keep the target duration fixed between reloads,
      // because ffmpeg raises it as longer segments appear and Safari stalls when it changes.
      if (!text.includes('#EXT-X-START')) text = text.replace('#EXTM3U', '#EXTM3U\n#EXT-X-START:TIME-OFFSET=0,PRECISE=YES');
      text = text.replace(/#EXT-X-TARGETDURATION:(\d+)/, (_m, n) => `#EXT-X-TARGETDURATION:${Math.max(Number(n), 20)}`);
    }
    const headers = { 'Content-Type': 'application/vnd.apple.mpegurl', 'Cache-Control': 'no-cache', 'Access-Control-Allow-Origin': '*' };
    let body = Buffer.from(text);
    const enc = encodingFor(req, 'application/vnd.apple.mpegurl', body.length);
    if (enc) { body = compress(body, enc, true); headers['Content-Encoding'] = enc; headers.Vary = 'Accept-Encoding'; }
    headers['Content-Length'] = body.length;
    res.writeHead(200, headers);
    res.end(req.method === 'HEAD' ? undefined : body);
  });
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let bytes = 0;
    req.on('data', (c) => {
      const buf = Buffer.isBuffer(c) ? c : Buffer.from(c);
      bytes += buf.length;
      if (bytes > 1e5) { reject(new Error('too large')); req.destroy(); return; }
      chunks.push(buf);
    });
    req.on('end', () => { try { const data = Buffer.concat(chunks).toString('utf8'); resolve(data ? JSON.parse(data) : {}); } catch (e) { reject(e); } });
    req.on('error', reject);
  });
}

// Only answer devices on your own network (and Tailscale), since there is no login.
function isPrivate(addr) {
  const a = (addr || '').replace(/^::ffff:/, '');
  if (a === '::1' || /^(fe80|fc|fd)/i.test(a)) return true;
  const p = a.split('.').map(Number);
  if (p.length !== 4) return false;
  return p[0] === 10 || p[0] === 127 || (p[0] === 192 && p[1] === 168) || (p[0] === 172 && p[1] >= 16 && p[1] <= 31)
    || (p[0] === 100 && p[1] >= 64 && p[1] <= 127) || (p[0] === 169 && p[1] === 254);
}

const langNames = new Intl.DisplayNames(['en'], { type: 'language' });
// A track title that is only a web address ("https://pahe.in", "www.example.com") is a release group's advert.
function trackTitle(t) {
  const v = String(t || '').trim();
  return audio.isAdvertTitle(v) ? null : v;
}

// Subtitle file-name tags: ".chs"/".cht" and full names used in Subs/ folders (e.g. "2_English.srt", "Spanish.srt").
const LANG_ALIAS = {
  chs: 'zh-Hans', cht: 'zh-Hant', sc: 'zh-Hans', tc: 'zh-Hant', simplified: 'zh-Hans', traditional: 'zh-Hant',
  english: 'en', chinese: 'zh', korean: 'ko', japanese: 'ja', spanish: 'es', french: 'fr', german: 'de',
  italian: 'it', portuguese: 'pt', russian: 'ru', dutch: 'nl', polish: 'pl', swedish: 'sv', turkish: 'tr',
  arabic: 'ar', hindi: 'hi', thai: 'th', vietnamese: 'vi', indonesian: 'id', czech: 'cs', danish: 'da',
  finnish: 'fi', norwegian: 'no', greek: 'el', hebrew: 'he', hungarian: 'hu', romanian: 'ro', ukrainian: 'uk',
};
function isLangTag(t) {
  if (LANG_ALIAS[t]) return true;
  if (!/^[a-z]{2,3}(-[a-z0-9]{2,8})*$/.test(t) || ['sdh', 'cc', 'und'].includes(t)) return false;
  try { return langNames.of(t).toLowerCase() !== t; } catch { return false; } // "the", "big": not languages
}

function langName(code) {
  if (!code || code === 'und') return null;
  try { const n = langNames.of(code); return n && n !== code ? n : code.toUpperCase(); } catch { return code.toUpperCase(); }
}

// ---------------------------------------------------------------- library views
function fileBadges(f) {
  const v = f.probe.video; const a = f.probe.audio;
  const uhd = v.width >= 3200 || v.height >= 1800;
  const res = v.width >= 7000 ? '8K' : uhd ? '4K' : v.width >= 1800 || v.height >= 1000 ? 'HD' : v.height >= 700 ? '720p' : 'SD';
  const surround = a.find((x) => x.channels >= 6);
  return {
    res, uhd, hdr: v.hdr, atmos: a.some((x) => x.atmos),
    audio: surround ? (surround.channels >= 8 ? '7.1' : '5.1') : null,
  };
}
function img(name) { return name ? `/img/${encodeURIComponent(name)}` : null; }
function bestFile(files) {
  return files.slice().sort((a, b) => (b.probe.video.width * b.probe.video.height) - (a.probe.video.width * a.probe.video.height) || b.size - a.size)[0];
}
function progressOf(fileId) { return lib.sharedProgress(fileId, (id) => lib.progress[id]); }

// Specials (season 0) come after the regular seasons, like on Netflix.
const seasonOrder = (n) => (n === 0 ? 1e6 : n);
function episodesOf(item, files) {
  return files.filter((f) => f.parsed.type === 'episode')
    .sort((a, b) => seasonOrder(a.parsed.season) - seasonOrder(b.parsed.season) || a.parsed.episode - b.parsed.episode);
}

function resumeFromPrepared(type, best, eps, progressOf, movieFiles) {
  if (type === 'movie') {
    const list = movieFiles && movieFiles.length ? movieFiles : [best];
    let pick = null; let pickFile = null;
    for (const f of list) {
      const p = progressOf(f.id);
      if (p && !p.finished && p.position > 60 && (!pick || p.updatedAt > pick.updatedAt)) { pick = p; pickFile = f; }
    }
    if (pick && pickFile) return { fileId: pickFile.id, position: pick.position, duration: pick.duration, updatedAt: pick.updatedAt };
    return null;
  }
  let last = null; let lastIdx = -1;
  for (let i = 0; i < eps.length; i++) {
    const p = progressOf(eps[i].id);
    if (p && (!last || p.updatedAt > last.updatedAt)) { last = p; lastIdx = eps.findIndex((e) => e.id === p.fileId); }
  }
  if (!last) return null;
  const ep = eps[lastIdx];
  if (!last.finished && last.position > 30) {
    return { fileId: ep.id, position: last.position, duration: last.duration, updatedAt: last.updatedAt, label: `S${ep.parsed.season}:E${ep.parsed.episode}` };
  }
  const next = eps.slice(lastIdx + 1).find((e) => e.parsed.season !== ep.parsed.season || e.parsed.episode !== ep.parsed.episode); // not another version
  if (last.finished && next && !(progressOf(next.id) || {}).finished) {
    return { fileId: next.id, position: 0, duration: next.probe.duration, updatedAt: last.updatedAt, label: `Next: S${next.parsed.season}:E${next.parsed.episode}`, next: true };
  }
  return null;
}

/** The title shown. TMDB gives a remake and its original the same name: only when the library has both, each gets its year. */
let sameNames = null;
function shownTitle(item) {
  const name = (it) => (it.meta && it.meta.title) || it.title;
  if (item.type !== 'show') return name(item);
  if (!sameNames || sameNames.v !== lib.version) {
    const count = new Map();
    for (const it of Object.values(lib.db.items)) if (it.type === 'show') { const k = tmdb.norm(name(it)); count.set(k, (count.get(k) || 0) + 1); }
    sameNames = { v: lib.version, count };
  }
  const year = (item.meta && item.meta.year) || item.year;
  return year && sameNames.count.get(tmdb.norm(name(item))) > 1 ? `${name(item)} (${year})` : name(item);
}

function baseSummary(item, files) {
  if (!files.length) return null;
  const m = item.meta || {};
  const best = bestFile(files);
  const art = best.art || {};
  const anyBadges = files.map(fileBadges);
  return {
    key: item.key, type: item.type, category: item.type === 'show' && m.anime ? 'anime' : item.type,
    // Movies / TV Shows tabs' Animated row: TMDB genre Animation, excluding Japanese anime series (which have their own tab).
    animated: (m.genres || []).includes('Animation') && !m.anime,
    title: shownTitle(item),
    year: m.year || item.year,
    overview: m.overview || '', tagline: m.tagline || '', genres: m.genres || [],
    score: m.score ? Math.round(m.score * 10) / 10 : null, votes: m.votes || 0, certification: m.certification || null,
    runtime: m.runtime || (item.type === 'movie' ? Math.round(best.probe.duration / 60) : null),
    popularity: m.popularity || 0,
    poster: img(m.poster) || (art.poster ? `/localimg/${best.id}/poster` : null),
    backdrop: img(m.backdrop) || (art.backdrop ? `/localimg/${best.id}/backdrop` : null),
    logo: img(m.logo),
    matched: item.metaStatus === 'ok',
    addedAt: Math.max(...files.map((f) => f.addedAt)),
    badges: {
      res: anyBadges.some((b) => b.res === '8K') ? '8K' : anyBadges.some((b) => b.uhd) ? '4K' : anyBadges.some((b) => b.res === 'HD') ? 'HD' : anyBadges[0].res,
      hdr: anyBadges.find((b) => b.hdr === 'DV') ? 'DV' : (anyBadges.find((b) => b.hdr) || {}).hdr || null,
      atmos: anyBadges.some((b) => b.atmos), audio: anyBadges.map((b) => b.audio).filter(Boolean).sort().pop() || null,
    },
    episodeCount: item.type === 'show' ? files.length : undefined,
    seasonCount: item.type === 'show' ? (new Set(files.map((f) => f.parsed.season).filter((n) => n > 0)).size || 1) : undefined,
    movieFileId: item.type === 'movie' ? best.id : undefined,
    _best: best,
  };
}

function summary(item, P = progressOf) {
  const files = lib.filesFor(item.key);
  const b = baseSummary(item, files);
  if (!b) return null;
  const { _best, ...rest } = b;
  return { ...rest, resume: resumeFromPrepared(item.type, _best, item.type === 'movie' ? null : episodesOf(item, files), P, item.type === 'movie' ? files : null) };
}

// Home screen: Continue Watching, Critically Acclaimed, then Movies, TV Shows, and Anime sorted by TMDB rating.
// Category tabs also show their own Critically Acclaimed (8.5+ with >= 50 votes) and Animated rows.
const CATEGORIES = [['movie', 'Movies'], ['show', 'TV Shows'], ['anime', 'Anime']];
const ACCLAIMED_MIN = 8.5;
const ACCLAIMED_VOTES = 50;
function buildStaticRows(items) {
  const rows = [];
  const add = (title, list, extra) => { if (list.length) rows.push({ title, keys: list.map((x) => x.key), ...extra }); };
  const byRating = (a, b) => (b.score || 0) - (a.score || 0) || b.addedAt - a.addedAt;
  const acclaimed = (x) => x.score >= ACCLAIMED_MIN && x.votes >= ACCLAIMED_VOTES;
  add('Critically Acclaimed', items.filter(acclaimed).sort(byRating), { kind: 'acclaimed', category: 'all' });
  for (const [category, title] of CATEGORIES) {
    const mine = items.filter((x) => x.category === category).sort(byRating);
    add(title, mine, { category });
    add('Critically Acclaimed', mine.filter(acclaimed), { kind: 'acclaimed', category, group: title });
    if (category !== 'anime') add('Animated', mine.filter((x) => x.animated), { kind: 'animated', category, group: title });
  }
  return rows;
}

// Watch progress: default Home profile uses lib.progress; other household profiles and outside users use remote.progress
// (falling back through lib.movedFrom so progress survives MKV replacement or folder moves).
const progressFor = (ctx) => {
  const wk = watchKey(ctx);
  if (!wk) return progressOf;
  const own = (id) => {
    const cur = remote.progressOf(wk, id);
    if (cur) return cur;
    const olds = lib.movedFrom(id);
    if (olds) for (const old of olds) { const p = remote.progressOf(wk, old); if (p) return p; }
    return null;
  };
  return (id) => lib.sharedProgress(id, own);
};

// Cached library view: static item summaries and category/MCU rows rebuild only when lib.version changes;
// per-user items+rows JSON rebuilds only when that user's watch progress changes; full response + ETag + compressed
// buffers are reused across requests when nothing changed.
let libBaseCache = null;
const libIrCache = new Map();
const libRespCache = new Map();

function compactLibraryItem(pub) {
  const b = pub.badges || {};
  const badges = { res: b.res };
  if (b.hdr) badges.hdr = b.hdr;
  if (b.atmos) badges.atmos = true;
  if (b.audio) badges.audio = b.audio;
  const o = {
    key: pub.key, type: pub.type, category: pub.category, title: pub.title,
    genres: pub.genres, addedAt: pub.addedAt, badges,
  };
  if (pub.year) o.year = pub.year;
  if (pub.overview) o.overview = pub.overview;
  if (pub.score != null) o.score = pub.score;
  if (pub.certification) o.certification = pub.certification;
  if (pub.runtime) o.runtime = pub.runtime;
  if (pub.poster) o.poster = pub.poster;
  if (pub.backdrop) o.backdrop = pub.backdrop;
  if (pub.logo) o.logo = pub.logo;
  if (pub.episodeCount != null) o.episodeCount = pub.episodeCount;
  if (pub.seasonCount != null) o.seasonCount = pub.seasonCount;
  return o;
}

/** Other names search finds a title by, where they differ from the title shown: the release's own ("Shingeki no Kyojin" for
 *  Attack on Titan) and TMDB's original and romaji ones. */
function otherNames(it, title, files) {
  const key = (s) => tmdb.norm(s).replace(/ /g, '');
  const seen = new Set([key(title), '']);
  const aka = [it.title, ...lib.searchNames(it, files)].filter((n) => n && !seen.has(key(n)) && seen.add(key(n))).slice(0, 12);
  return aka.length ? { aka } : null;
}

function libraryBase() {
  if (libBaseCache && libBaseCache.v === lib.version) return libBaseCache;
  const entries = [];
  const staticItems = [];
  for (const it of Object.values(lib.db.items)) {
    const files = lib.filesFor(it.key);
    const b = baseSummary(it, files);
    if (!b) continue;
    const { _best, ...pub } = b;
    staticItems.push(pub);
    entries.push({ key: it.key, type: it.type, pub: { ...compactLibraryItem(pub), ...otherNames(it, pub.title, files) }, best: _best, files: it.type === 'movie' ? files : null, eps: it.type === 'movie' ? null : episodesOf(it, files) });
  }
  const staticRows = buildStaticRows(staticItems);
  libBaseCache = { v: lib.version, entries, staticRows };
  libIrCache.clear();
  libRespCache.clear();
  return libBaseCache;
}

function libraryItemsRows(ctx) {
  const base = libraryBase();
  const isGuest = !!watchKey(ctx);
  const scope = isGuest ? `u:${watchKey(ctx)}` : 'owner';
  const pVer = isGuest ? remote.progressVersionOf(watchKey(ctx)) : lib.progressVersion;
  const sig = `${base.v}:${pVer}`;
  const cached = libIrCache.get(scope);
  if (cached && cached.sig === sig) return cached;
  const P = progressFor(ctx);
  const activeKeys = isGuest ? remote.progressItemKeys(watchKey(ctx)) : lib.progressItemKeys();
  const items = new Array(base.entries.length);
  const cont = [];
  for (let i = 0; i < base.entries.length; i++) {
    const e = base.entries[i];
    const resume = activeKeys.has(e.key) ? resumeFromPrepared(e.type, e.best, e.eps, P, e.files) : null;
    const item = resume ? { ...e.pub, resume } : e.pub;
    items[i] = item;
    if (resume) cont.push(item);
  }
  let rows = base.staticRows;
  if (cont.length) {
    cont.sort((a, b) => b.resume.updatedAt - a.resume.updatedAt);
    rows = [{ title: 'Continue Watching', keys: cont.slice(0, 40).map((x) => x.key), kind: 'continue' }, ...base.staticRows];
  }
  const json = `"items":${JSON.stringify(items)},"rows":${JSON.stringify(rows)}`;
  const out = { sig, json };
  if (libIrCache.size >= 6) libIrCache.delete(libIrCache.keys().next().value);
  libIrCache.set(scope, out);
  return out;
}

function serveLibrary(req, res, ctx = HOME) {
  const ir = libraryItemsRows(ctx);
  const status = ctx.remote ? { tmdb: true } : { ...lib.status, jobs: jobs.overview({ brief: true }), tmdb: tmdb.enabled() };
  const me = ctx.remote ? { remote: true, user: ctx.user, role: ctx.role } : { home: true, sharing: remote.brief(), clips: onServerPC(req) };
  me.profiles = profiles.list(ctx).map(({ titles, ...person }) =>
    person.id === (ctx.profile || '') ? { ...person, titles } : person);
  me.profile = ctx.profile || '';
  const tail = `,"status":${JSON.stringify(status)},"me":${JSON.stringify(me)}`;
  const rKey = `${ctx.remote ? `r:${ctx.user}:${ctx.role}` : me.clips ? 'host-pc' : 'home'}:${ctx.profile || ''}`;
  let entry = libRespCache.get(rKey);
  if (!entry || entry.sig !== ir.sig || entry.tail !== tail) {
    const body = Buffer.from(`{${ir.json}${tail}}`);
    const etag = `W/"${crypto.createHash('sha1').update(body).digest('base64url').slice(0, 22)}"`;
    entry = { sig: ir.sig, tail, len: body.length, body, etag, br: null, gzip: null };
    if (libRespCache.size >= 6) libRespCache.delete(libRespCache.keys().next().value);
    libRespCache.set(rKey, entry);
  }
  if (isFresh(req, entry.etag)) {
    res.writeHead(304, { ETag: entry.etag, 'Cache-Control': 'private, no-cache', Vary: 'Accept-Encoding' });
    return res.end();
  }
  const h = { 'Content-Type': 'application/json', 'Cache-Control': 'private, no-cache', ETag: entry.etag, Vary: 'Accept-Encoding' };
  const enc = encodingFor(req, 'application/json', entry.len);
  let out;
  if (enc) {
    if (!entry[enc]) entry[enc] = compress(entry.body || Buffer.from(`{${ir.json}${tail}}`), enc, true);
    out = entry[enc];
    entry.body = null; // keep only compact compressed bytes in RAM
    h['Content-Encoding'] = enc;
  } else {
    out = entry.body || Buffer.from(`{${ir.json}${tail}}`);
  }
  h['Content-Length'] = out.length;
  res.writeHead(200, h);
  return res.end(req.method === 'HEAD' ? undefined : out);
}

function itemView(key, P = progressOf) {
  const item = lib.item(key);
  if (!item) return null;
  const s = summary(item, P);
  const files = lib.filesFor(key);
  const fileInfo = (f) => {
    const p = P(f.id);
    return {
      id: f.id, name: path.basename(f.path), size: f.size, duration: f.probe.duration,
      video: f.probe.video, badges: fileBadges(f),
      audio: audio.tracks(f.probe),
      defaultAudio: f.probe.defaultAudio, startAudio: jobs.copyAudio(f),
      progress: p ? { position: p.position, finished: p.finished } : null,
      prepared: jobs.prepStatus(f.id),
    };
  };
  if (item.type === 'movie') return { ...s, files: files.sort((a, b) => b.size - a.size).map(fileInfo) };
  const seasons = {};
  // TMDB lists many anime as one long season: a later season's episodes are found further on in it (lib/library.js)
  const plan = lib.seasonPlan(item, files);
  for (const f of episodesOf(item, files)) {
    const sn = f.parsed.season;
    // TMDB's name and description, or where it has only "Episode 8" the file's own title or TVmaze's (lib/library.js)
    const t = lib.episodeText(item, plan, f);
    // "Season 2" rather than TMDB's own names ("Solo Leveling", "... II"), which don't say which season it is
    seasons[sn] = seasons[sn] || { number: sn, name: sn === 0 ? 'Specials' : `Season ${sn}`, episodes: [] };
    seasons[sn].episodes.push({
      ...fileInfo(f), season: sn, episode: f.parsed.episode,
      title: t.title, overview: t.overview, still: img(t.still) || (cfg.directOnly && !fs.existsSync(thumbFileFor(f)) ? null : `/thumb/${f.id}.jpg`), airDate: t.airDate,
    });
  }
  return { ...s, seasons: Object.values(seasons).sort((a, b) => seasonOrder(a.number) - seasonOrder(b.number)) };
}

// Cached /api/item/<key> JSON + compressed responses: clicking a show opens all seasons/episodes in <1 ms.
const itemRespCache = new Map();
function serveItem(req, res, key, ctx = HOME) {
  const item = lib.item(key);
  if (!item) return send(res, 404, { error: 'not found' });
  const isGuest = !!watchKey(ctx);
  const scope = isGuest ? `u:${watchKey(ctx)}` : 'owner';
  const pVer = isGuest ? remote.progressVersionOf(watchKey(ctx)) : lib.progressVersion;
  const files = lib.filesFor(key);
  const busyPrep = jobs.running.size > 0 && files.some((f) => jobs.running.has(f.id));
  const cKey = `${scope}:${key}`;
  const sig = `${lib.version}:${pVer}:${jobs.prepVersion || 0}`;
  let entry = !busyPrep ? itemRespCache.get(cKey) : null;
  if (!entry || entry.sig !== sig) {
    const v = itemView(key, progressFor(ctx));
    if (!v) return send(res, 404, { error: 'not found' });
    const body = Buffer.from(JSON.stringify(v));
    const etag = `W/"${crypto.createHash('sha1').update(body).digest('base64url').slice(0, 22)}"`;
    entry = { sig, body, etag, br: null, gzip: null };
    if (!busyPrep) {
      if (itemRespCache.size >= 40) itemRespCache.delete(itemRespCache.keys().next().value);
      itemRespCache.set(cKey, entry);
    }
  } else if (entry) { itemRespCache.delete(cKey); itemRespCache.set(cKey, entry); }
  if (isFresh(req, entry.etag)) {
    res.writeHead(304, { ETag: entry.etag, 'Cache-Control': 'private, no-cache', Vary: 'Accept-Encoding' });
    return res.end();
  }
  const h = { 'Content-Type': 'application/json', 'Cache-Control': 'private, no-cache', ETag: entry.etag, Vary: 'Accept-Encoding' };
  const enc = encodingFor(req, 'application/json', entry.body.length);
  let out = entry.body;
  if (enc) {
    if (!entry[enc]) entry[enc] = compress(entry.body, enc, true);
    out = entry[enc];
    h['Content-Encoding'] = enc;
  }
  h['Content-Length'] = out.length;
  res.writeHead(200, h);
  return res.end(req.method === 'HEAD' ? undefined : out);
}

// ---------------------------------------------------------------- episode pictures
// An episode TMDB has no picture for shows a frame from the video itself (a third of the way in, past the opening),
// kept in <mediaRoot>\.homestream\thumbs (under a portable relative-path id so drive moves never re-extract it).
const THUMBS = cfg.thumbsDir || path.join(cfg.dataDir, 'thumbs');
const LEGACY_THUMBS = path.join(cfg.dataDir, 'thumbs');
const thumbJobs = new Map();
const thumbFails = new Map(); // file id -> when its picture couldn't be made: not tried again on every visit
const thumbQueue = [];
let thumbsRunning = 0;
function thumbNameFor(f) { return `${(lib && lib.relFileId(f)) || f.id}.jpg`; }
function thumbFileFor(f) { return path.join(THUMBS, thumbNameFor(f)); }
function migrateLegacyThumb(f, out) {
  for (const cand of [path.join(THUMBS, `${f.id}.jpg`), path.join(LEGACY_THUMBS, `${f.id}.jpg`)]) {
    if (cand !== out && fs.existsSync(cand)) {
      try { fs.mkdirSync(THUMBS, { recursive: true }); fs.copyFileSync(cand, out); return true; } catch { /* */ }
    }
  }
  return false;
}
function episodeThumb(f) {
  const out = thumbFileFor(f);
  if (memFiles.has(out) || fs.existsSync(out) || migrateLegacyThumb(f, out)) return Promise.resolve(out);
  if (thumbJobs.has(f.id)) return thumbJobs.get(f.id);
  if (Date.now() - (thumbFails.get(f.id) || 0) < 6 * 3600e3) return Promise.resolve(null);
  const job = new Promise((resolve) => {
    const run = async () => {
      thumbsRunning++;
      const tmp = out.replace(/\.jpg$/, '.part.jpg');
      let ok = false;
      try {
        fs.mkdirSync(THUMBS, { recursive: true });
        const at = Math.max(0, (f.probe.duration || 0) / 3);
        // the keyframe nearest that point, decoding nothing else: a fraction of a second even for 4K
        await ff.run(cfg.ffmpegPath, ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', '-noaccurate_seek', '-skip_frame', 'nokey', '-ss', at.toFixed(1), '-i', f.path,
          '-map', '0:V:0', '-frames:v', '1', '-vf', 'scale=480:-2:flags=bicubic,format=yuvj420p', '-f', 'image2', '-c:v', 'mjpeg', '-q:v', '4', tmp], { timeout: 60e3 });
        fs.renameSync(tmp, out);
        ok = true;
        webp.enqueue(out, thumbNameFor(f), 'thumb', true);
        memWarm(out).catch(() => {});
      } catch (e) {
        try { fs.unlinkSync(tmp); } catch { /* */ }
        thumbFails.set(f.id, Date.now());
        console.error(`[thumb] ${path.basename(f.path)}: ${(e.stderr || e.message || '').toString().trim().split('\n').pop()}`);
      }
      thumbsRunning--;
      thumbJobs.delete(f.id);
      resolve(ok ? out : null);
      const next = thumbQueue.shift();
      if (next) next();
    };
    if (thumbsRunning < 2) run(); else thumbQueue.push(run);
  });
  thumbJobs.set(f.id, job);
  return job;
}

/** Make the missing episode pictures ahead of time (Kong, Dec 7: DanMachi's lists loaded slowly while they were made),
 *  one at a time after the library changes, waiting while something plays. Pictures of files that are gone are removed. */
let warmTimer = null;
let warming = false;
function warmThumbs(delay = 60e3) {
  clearTimeout(warmTimer);
  warmTimer = setTimeout(async () => {
    if (warming) return warmThumbs(delay);
    warming = true;
    let made = 0;
    try {
      let existing = [];
      try { existing = await fs.promises.readdir(THUMBS); } catch { /* none yet */ }
      const have = new Set(existing);
      const keepNames = new Set();
      for (const f of Object.values(lib.db.files)) { keepNames.add(`${f.id}.jpg`); keepNames.add(thumbNameFor(f)); }
      for (const item of Object.values(lib.db.items)) {
        if (item.type !== 'show' || (tmdb.enabled() && !['ok', 'none'].includes(item.metaStatus))) continue; // wait for TMDB's own pictures
        const files = lib.filesFor(item.key);
        const plan = lib.seasonPlan(item, files);
        for (const f of files) {
          await new Promise(setImmediate); // let Home Stream answer between files (slow on a busy drive)
          const tname = thumbNameFor(f);
          if (!f.probe || !f.probe.video || f.parsed.type !== 'episode' || have.has(tname)) continue;
          const em = lib.episodeMeta(item, plan, f.parsed.season, f.parsed.episode);
          if (em && em.still) continue;
          while (jobs.streamingRecently()) await new Promise((r) => setTimeout(r, 30e3));
          if (lib.file(f.id) && await episodeThumb(f)) { have.add(tname); made++; }
        }
      }
      for (const n of existing) {
        if (!n.endsWith('.jpg') || keepNames.has(n)) continue;
        const p = path.join(THUMBS, n);
        try { await fs.promises.unlink(p); memEvict(p); webp.evictThumb(n); } catch { /* */ }
      }
    } catch (e) { console.error(`[thumb] ${e.message}`); }
    warming = false;
    if (made) console.log(`[thumb] made ${made} episode picture${made === 1 ? '' : 's'} ahead of time`);
  }, delay);
}

// ---------------------------------------------------------------- subtitles
const extDirCache = new Map(); // dir -> { at, names, subEntries, subDir, videos }
function readExtDir(dir) {
  const now = Date.now();
  const c = extDirCache.get(dir);
  if (c && now - c.at < 10e3) return c;
  let names = [];
  try { names = fs.readdirSync(dir); } catch { /* */ }
  const subDir = names.find((n) => /^(subs|subtitles)$/i.test(n)) || null;
  const videos = names.filter((n) => parse.isVideo(n) && !parse.isPartialOutput(n)).length;
  let subEntries = [];
  if (subDir) { try { subEntries = fs.readdirSync(path.join(dir, subDir), { withFileTypes: true }); } catch { /* */ } }
  const rec = { at: now, names, subDir, videos, subEntries, epDirs: new Map() };
  if (extDirCache.size >= 64) extDirCache.delete(extDirCache.keys().next().value);
  extDirCache.set(dir, rec);
  return rec;
}
function externalSubs(f) {
  const dir = path.dirname(f.path);
  const base = path.basename(f.path, path.extname(f.path)).toLowerCase();
  let list = [];
  try {
    const rec = readExtDir(dir);
    const { names, subDir, videos, subEntries } = rec;
    list = names.filter((n) => {
      const low = n.toLowerCase();
      return /\.(srt|vtt)$/i.test(low) && low.startsWith(base) && low[base.length] === '.';
    }).sort();
    // A "Subs" folder belongs to the video when it's the only video in its folder, or via "Subs/<video name>/" in TV season packs.
    if (subDir) {
      const subRoot = path.join(dir, subDir);
      if (videos === 1) list.push(...subEntries.filter((e) => !e.isDirectory() && /\.(srt|vtt)$/i.test(e.name)).map((e) => e.name).sort().map((n) => path.join(subDir, n)));
      const epDir = subEntries.find((e) => e.isDirectory() && e.name.toLowerCase() === base);
      if (epDir) {
        let epFiles = rec.epDirs.get(epDir.name);
        if (!epFiles) {
          try { epFiles = fs.readdirSync(path.join(subRoot, epDir.name)).filter((n) => /\.(srt|vtt)$/i.test(n)).sort(); } catch { epFiles = []; }
          rec.epDirs.set(epDir.name, epFiles);
        }
        list.push(...epFiles.map((n) => path.join(subDir, epDir.name, n)));
      }
    }
  } catch { /* */ }
  const found = list.map((n) => {
    const inSubDir = n.includes(path.sep) || n.includes('/');
    const name = path.basename(n).slice(0, -4);
    // Tags are what follows the video's own name ("Movie.en.forced.srt" beside "Movie.mkv"), so a release name such as
    // "...x264-Pahe.in" can't pass for a language. Files in a Subs folder read tags from their whole name ("kor.srt", "2_English.srt").
    const own = name.toLowerCase().startsWith(base) ? name.slice(base.length) : inSubDir ? name : name.slice(name.indexOf('.') + 1 || name.length);
    const tags = own.split(inSubDir ? /[._\s()-]+/ : /\./).filter(Boolean).map((x) => x.toLowerCase());
    const langTags = tags.filter(isLangTag);
    const tag = langTags.length > 1 && langTags[langTags.length - 1] === 'hi' ? langTags[langTags.length - 2] : langTags[langTags.length - 1];
    const lang = tag ? (LANG_ALIAS[tag] || tag) : null;
    const isSdh = tags.includes('sdh') || (langTags.length > 1 && langTags[langTags.length - 1] === 'hi');
    return { path: path.join(dir, n), lang, label: [langName(lang) || (tags.length ? path.basename(n, path.extname(n)) : 'Subtitles'), tags.includes('forced') ? 'Forced' : null, isSdh ? 'SDH' : null].filter(Boolean).join(' ') };
  });
  if (!dropped) return found;
  // Subtitle files you added yourself (lib/dropped.js): the checked copy is listed, not the file as it is. The others keep their places.
  for (const s of found) if (dropped.isYours(s.path)) s.hidden = true;
  return [...found, ...dropped.tracks(f).map((t) => ({ path: t.path, lang: t.lang, label: langName(t.lang), yours: true }))];
}

function subtitleTracks(f, directMp4, offset = 0) {
  const q = offset > 0 ? `?offset=${offset.toFixed(3)}` : '';
  return subtitleList(f, directMp4).map((t) => ({ ...t, src: t.src + (q && t.src.includes('?') ? `&${q.slice(1)}` : q) }));
}

/** Shift subtitle cues earlier by `offset` seconds (for streams that start mid-file). */
function shiftVtt(text, offset) {
  if (!(offset > 0)) return text;
  const parse = (t) => { const p = t.split(':').map(Number); return p.length === 3 ? p[0] * 3600 + p[1] * 60 + p[2] : p[0] * 60 + p[1]; };
  const fmt = (x) => {
    const totalMs = Math.max(0, Math.round(x * 1000));
    const h = Math.floor(totalMs / 3600000);
    const m = Math.floor((totalMs % 3600000) / 60000);
    const s = Math.floor((totalMs % 60000) / 1000);
    const ms = totalMs % 1000;
    return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(ms).padStart(3, '0')}`;
  };
  return text.replace(/\r/g, '').split(/\n\n+/).map((block) => {
    const lines = block.split('\n');
    const i = lines.findIndex((l) => l.includes('-->'));
    if (i < 0) return block;
    const m = lines[i].match(/^\s*([\d:.]+)\s*-->\s*([\d:.]+)(.*)$/);
    if (!m) return block;
    const a = parse(m[1]) - offset; const b = parse(m[2]) - offset;
    if (b <= 0) return null;
    lines[i] = `${fmt(Math.max(0, a))} --> ${fmt(b)}${m[3]}`;
    return lines.join('\n');
  }).filter(Boolean).join('\n\n') + '\n';
}

/** The language a subtitle track is in, as a 2-letter ISO code ('en', 'zh', 'es', ...), or '' when unknown. */
function subBase(t) {
  const l = String(t.lang || '').toLowerCase().split(/[-_]/)[0];
  if (/^(zh|chi|zho|cmn|yue|chs|cht)$/.test(l) || /chinese|中文|简体|繁體|繁体/i.test(t.label || '')) return 'zh';
  if (/^(en|eng|enm)$/.test(l) || ((!l || l === 'und') && /\benglish\b/i.test(t.label || ''))) return 'en';
  if (/^(ko|kor)$/.test(l)) return 'ko';
  if (!l || l === 'und' || l === 'zxx') return '';
  return audio.langCode(l) || l;
}
/** Filter the subtitle menu to the languages in config "subtitleLanguages" (default "all" shows every track).
 *  A video that has none of the configured languages still shows whatever tracks it has. */
function shownLanguagesOnly(list) {
  const want = Array.isArray(cfg.subtitleLanguages) && cfg.subtitleLanguages.length ? cfg.subtitleLanguages : null;
  if (!want || !list.some((t) => want.includes(subBase(t)))) return list;
  for (let i = list.length - 1; i >= 0; i--) if (!want.includes(subBase(list[i]))) list.splice(i, 1);
  return list;
}

/** Kong (Dec 8 2026): "can you make sure theres only one english track and it functions fine" (X-Men listed English
 *  Forced, English SDH and English Commentary). The menu keeps one track per language, the best of them: full subtitles
 *  before forced-only or signs-only ones, never a commentary track while there's another, Simplified Chinese before
 *  Traditional, text from the release before a subtitle file beside the video before text read from pictures, plain
 *  before SDH. A forced track's lines (the foreign-language parts) are added to the chosen track where it has nothing at
 *  that time. data/subs-choice.json ({ "<fileId>": { "en": "m1.vtt" | "ext:0", ... } }) can name the track for a video,
 *  for one whose own track is known to be off (tools/subs-library-check.js). The other tracks stay in the files. */
/** Black bars kept inside the video (a wide film in a 16:9 frame), measured by tools/crop-detect.js: { top, bottom } as
 *  fractions of the height, or undefined. The player puts subtitles inside the film instead of in the bottom bar. */
let cropData = { checked: 0, at: 0, v: {}, empty: true };
/** A file's entry in a table kept by file id, also under an id it had before it was moved or replaced (lib.db.moved). */
function byFile(table, f, empty = false) {
  if (empty) return undefined;
  if (Object.hasOwn(table, f.id)) return table[f.id];
  const olds = lib.movedFrom(f.id);
  if (olds) for (const old of olds) if (Object.hasOwn(table, old)) return table[old];
  return undefined;
}
function loadTimedJson(cache, file) {
  const now = Date.now();
  if (now - cache.checked < 5000) return cache;
  cache.checked = now;
  try {
    const m = fs.statSync(file).mtimeMs;
    if (m !== cache.at) { const v = JSON.parse(fs.readFileSync(file, 'utf8')); cache.at = m; cache.v = v; cache.empty = !Object.keys(v).length; }
  } catch { cache.at = 0; cache.v = {}; cache.empty = true; }
  return cache;
}
function barsOf(f) {
  loadTimedJson(cropData, path.join(cfg.dataDir, 'crop.json'));
  const b = byFile(cropData.v, f, cropData.empty);
  return b && b.bottom > 0 ? { top: b.top, bottom: b.bottom } : undefined;
}
/** Kong (Dec 8 2026), X-Men on his iPhone: the subtitles sat in the black bar under the film. The iPhone's full-screen
 *  player and AirPlay don't run the page's placement (player-core.js placeCues), so for a video with bars inside the picture each
 *  cue that the file doesn't place itself gets its place written into the WebVTT: centred, its last line just above the
 *  film's bottom edge (about 6% of the height per line, as placeCues does). */
function placeInFilm(text, bars) {
  if (!bars) return text;
  const film = (1 - bars.top - bars.bottom) * 100;
  const at = (1 - bars.bottom) * 100 - film * 0.05;
  return text.replace(/\r/g, '').split(/\n\n+/).map((block) => {
    const lines = block.split('\n');
    const i = lines.findIndex((l) => l.includes('-->'));
    if (i < 0 || !/-->\s*[\d:.]+\s*$/.test(lines[i])) return block;
    const n = Math.max(1, lines.slice(i + 1).filter((l) => l.trim()).length);
    lines[i] = `${lines[i].trimEnd()} line:${Math.max(0, at - 6 * n).toFixed(1)}% position:50% align:center`;
    return lines.join('\n');
  }).join('\n\n');
}
function oneTrackPerLanguage(list) {
  const groups = new Map();
  for (const t of list) { const b = subBase(t); if (b) { if (!groups.has(b)) groups.set(b, []); groups.get(b).push(t); } }
  const keep = new Set(list.filter((t) => !subBase(t)));
  for (const [b, ts] of groups) {
    const k = (t) => t.kind || {};
    const score = (t) => (k(t).forced ? -100 : 0) + (k(t).extra ? -50 : 0) + (b === 'zh' && /hant|traditional|繁/i.test(`${t.lang} ${t.label}`) ? -20 : 0)
      + (k(t).picture ? -10 : k(t).ext != null ? 0 : 5) + (k(t).sdh ? -2 : 0);
    const best = ts.find((t) => k(t).yours) || ts.reduce((a, t) => (score(t) > score(a) ? t : a));
    keep.add(best);
    const forced = ts.find((t) => t !== best && k(t).forced && k(t).name && k(best).name && !k(best).forced);
    if (forced) best.src += `?with=${encodeURIComponent(k(forced).name)}`;
  }
  for (let i = list.length - 1; i >= 0; i--) if (!keep.has(list[i])) list.splice(i, 1);
  return list;
}
/** A forced track's cues added to a full track where the full one shows nothing at that time. */
function withForced(text, forcedText) {
  const blocks = (t) => t.replace(/\r/g, '').split(/\n\n+/).map((b) => { const m = b.match(/(\d+:)?\d+:\d+[.,]\d+\s*-->\s*((\d+:)?\d+:\d+[.,]\d+)/); return m ? { b, a: sec(m[0].split('-->')[0]), z: sec(m[2]) } : null; }).filter(Boolean);
  const sec = (s) => { const p = s.trim().replace(',', '.').split(':').map(Number); return p.length === 3 ? p[0] * 3600 + p[1] * 60 + p[2] : p[0] * 60 + p[1]; };
  const main = blocks(text); const extra = blocks(forcedText).filter((x) => !main.some((y) => y.a < x.z && x.a < y.z));
  if (!extra.length) return text;
  return `WEBVTT\n\n${[...main, ...extra].sort((p, q) => p.a - q.a).map((x) => x.b.replace(/^WEBVTT[^\n]*\n*/, '')).filter((b) => b.includes('-->')).join('\n\n')}\n`;
}

function subtitleList(f, directMp4) {
  const out = [];
  const extracting = jobs.running.has(f.id) && jobs.running.get(f.id).kind === 'subtitles';
  const add = (s, name, embedded) => {
    // Picture-based (Blu-ray) tracks show once their text has been read (lib/ocr-worker.js); the .vtt appears whole.
    const picture = isPicture(s);
    if ((!s.text && !picture) || (extracting && !picture) || !fs.existsSync(path.join(jobs.subsDir(f.id), name))) return;
    // "embedded": inside an MP4 played directly. Safari shows those itself; the player only adds these if the browser doesn't.
    // Styled (ASS) tracks also offer their original script and fonts, which the player draws as released.
    // Chinese read from pictures: the reader found whether the characters are Simplified or Traditional.
    let lang = s.language; let language = langName(s.language);
    if (picture) {
      let r = null; try { r = JSON.parse(fs.readFileSync(path.join(jobs.subsDir(f.id), name.replace(/\.vtt$/, '.ocr.json')), 'utf8')); } catch { /* older reading */ }
      if (r && r.model === 'chi_tra') { lang = 'zh-Hant'; language = 'Chinese (Traditional)'; }
      if (r && r.model === 'chi_sim') { lang = 'zh-Hans'; language = 'Chinese (Simplified)'; }
    }
    const styledTrack = isStyled(s) ? { ass: `/subs/${f.id}/${name.replace(/\.vtt$/, '.ass')}`, fonts: `/subs/${f.id}/fonts.json` } : {};
    const title = String(s.title || '');
    out.push({ src: `/subs/${f.id}/${name}`, lang: lang || 'und', embedded: embedded || undefined, ...styledTrack,
      label: [language || `Track ${s.index + 1}`, trackTitle(s.title), s.forced ? 'Forced' : null, picture ? 'read from pictures' : null].filter(Boolean).join(' · '),
      kind: { name, forced: !!s.forced || /forced|signs?\b|songs?\b/i.test(title), extra: /comment/i.test(title), sdh: /sdh|\bcc\b|hearing/i.test(title), picture } });
  };
  for (const s of f.probe.subtitles) add(s, `${s.index}.vtt`, directMp4 && s.codec === 'mov_text');
  if (f.sidecar) for (const s of f.sidecar.subtitles || []) add(s, `m${s.index}.vtt`, false);
  externalSubs(f).forEach((s, i) => {
    if (s.hidden) return;
    let v = '';
    if (s.yours) { try { v = `?v=${Math.floor(fs.statSync(s.path).mtimeMs)}`; } catch { return; } }
    out.push({ src: `/extsubs/${f.id}/${i}.vtt${v}`, lang: s.lang || 'und', label: s.label,
      kind: { ext: i, yours: s.yours, forced: /forced/i.test(s.label), sdh: /sdh/i.test(s.label) } });
  });
  shownLanguagesOnly(out);
  oneTrackPerLanguage(out);
  for (const t of out) delete t.kind;
  // One track per language, named cleanly by its language.
  for (const t of out) { const b = subBase(t); const n = b && langName(b); if (n) t.label = n; }
  // Tracks named alike (a Blu-ray's two "Chinese" tracks) get numbers, so the menu tells them apart.
  const named = {}; const nth = {};
  for (const t of out) named[t.label] = (named[t.label] || 0) + 1;
  for (const t of out) if (named[t.label] > 1) { const n = (nth[t.label] = (nth[t.label] || 0) + 1); t.label = `${t.label} · ${n}`; }
  return out;
}

/** Drop vector drawings from styled (ASS) anime subtitles: converted to text they show up as "m 0 0 l 100 0 ...". */
function cleanVtt(text) {
  if (!/\bm\s+-?\d/.test(text)) return text;
  const isDrawing = (line) => { const t = line.replace(/<[^>]*>/g, '').trim(); return /^m\s+-?\d/i.test(t) && /^[mnlbspc\d\s.-]+$/i.test(t); };
  return text.replace(/\r/g, '').split(/\n\n+/).map((block) => {
    const lines = block.split('\n');
    const i = lines.findIndex((l) => l.includes('-->'));
    if (i < 0) return block;
    const body = lines.slice(i + 1).filter((l) => !isDrawing(l));
    return body.some((l) => l.replace(/<[^>]*>/g, '').trim()) ? [...lines.slice(0, i + 1), ...body].join('\n') : null;
  }).filter((b) => b !== null).join('\n\n') + '\n';
}

function srtToVtt(text) {
  return 'WEBVTT\n\n' + text.replace(/^﻿/, '').replace(/\r/g, '')
    .replace(/(\d{2}:\d{2}:\d{2}),(\d{3})/g, '$1.$2').replace(/^\d+\n(?=\d{2}:\d{2})/gm, '');
}

// ---------------------------------------------------------------- playback plan
const flag = (v) => v === '1' || v === 'true';
function videoCodecOk(codec, caps) { return codec === 'h264' || (codec === 'hevc' && caps.hevc) || (codec === 'av1' && caps.av1); }

async function playPlan(f, q, ctx = HOME, client = '') {
  if (!jobs.loaded) await jobs.ready;
  // Clamp/quantize client-supplied maxbr & maxh so untrusted queries can't pass negative values or bypass shared-session dedup.
  const rawBr = Number(q.maxbr);
  const safeMaxBr = !ctx.guest && Number.isFinite(rawBr) && rawBr >= 500e3 ? Math.min(200e6, Math.round(rawBr / 1e6) * 1e6) : 0;
  // pick: the browser switches between the file's audio tracks itself (Safari, when not playing on an AirPlay TV).
  const caps = { hevc: flag(q.hevc), av1: flag(q.av1), eac3: flag(q.eac3), ac3: flag(q.ac3), flac: flag(q.flac), opus: flag(q.opus), maxbr: safeMaxBr, pick: flag(q.pick) };
  // The Samsung TV app (lib/tv.js) also plays MKVs as they are.
  if (flag(q.tv)) { caps.tv = true; caps.mkv = flag(q.mkv); }
  // A device whose player found it can't show HEVC/AV1 above some height (public/player-core.js, picture check; an Android
  // tablet showed X-Men DOFP's 4K HEVC black) gets such files converted, to H.264 no taller than maxh.
  for (const k of ['hevc', 'av1']) {
    const lim = q[`${k}max`];
    if (lim !== undefined && lim !== '' && f.probe.video && f.probe.video.codec === k && (f.probe.video.height || 0) > Number(lim)) caps[k] = false;
  }
  const rawH = Number(q.maxh);
  if (!ctx.guest && Number.isFinite(rawH) && rawH > 0) caps.maxh = [360, 480, 720, 1080, 1440, 2160].find((h) => h >= rawH) || 2160;
  // Watch Party bandwidth protection: files at or below partyMaxMbps (default 12 Mbps — covers ~80% of 4K HEVC files)
  // play untouched with zero transcoding; high-bitrate remuxes (>12 Mbps, e.g. 55 Mbps Blu-rays) convert down to 1080p
  // @ 8 Mbps in ONE shared live session for the whole party.
  const partyCapBr = (Number(cfg.partyMaxMbps) || 12) * 1e6;
  const activePartyFile = !!(party && party.party && party.party.state && party.party.state.fileId === f.id);
  const inParty = !!(ctx.guest || ctx.party || (flag(q.party) && activePartyFile));
  const outsideHost = !inParty && !!(party && party.isOutsideHost(ctx));
  const isPartyHost = outsideHost || !!(ctx.person && ctx.person.kind === 'host');
  if (inParty) caps.noEvict = true;
  if ((inParty || outsideHost) && !caps.tv && partyCapBr > 0 && (f.probe.bitrate || 0) > partyCapBr) {
    caps.maxbr = caps.maxbr ? Math.min(caps.maxbr, 8e6) : 8e6;
    caps.maxh = Math.min(caps.maxh || 1080, 1080);
  }
  // Outside viewers: the home's upload speed may be the limit. With a quality limit set in Sharing (and a GPU), bigger
  // files are converted down to it on the graphics card; otherwise they get the original, like at home.
  const outsideCap = ctx.remote ? remote.maxBitrate() : 0;
  if (outsideCap) caps.maxbr = caps.maxbr ? Math.min(caps.maxbr, outsideCap) : outsideCap;
  // The audio track asked for, else the one the title starts with: its original language (lib/audio.js).
  const wantAudio = q.audio !== undefined && q.audio !== '' && f.probe.audio[Number(q.audio)] ? Number(q.audio) : jobs.copyAudio(f);
  const audioIdx = cfg.directOnly && !caps.pick && !caps.tv ? f.probe.defaultAudio : wantAudio;
  const start = Math.max(0, Number(q.start) || 0);
  if (cfg.directOnly && flag(q.nodirect)) {
    const err = new Error('This device cannot play this file directly (directOnly mode is enabled — live conversion is off).');
    err.status = 415;
    err.public = true;
    throw err;
  }
  const d = cfg.directOnly ? { mode: 'direct' } : ff.decide(f.probe, f.path, caps, audioIdx);
  // The player asks for a stream instead when the device refused the file itself (some iPhones do with converted MP4s).
  if (d.mode === 'direct' && flag(q.nodirect)) d.mode = 'remux';
  // Chapter-based Skip Opening / Skip Recap / Next Episode markers (probed once on demand for older files & cached).
  let skips;
  if (f.parsed && f.parsed.type === 'episode') {
    if (f.probe.chapters === undefined) {
      const ch = await chapters.probeChapters(f.path, cfg.ffprobePath);
      if (ch !== null) { f.probe.chapters = ch; lib.save(); }
    }
    const found = chapters.detectSkips(f.probe.chapters || [], f.probe.duration);
    if (found.length) skips = found;
  }
  const base = { fileId: f.id, duration: f.probe.duration, audioIdx, bars: barsOf(f), ...(skips ? { skips } : {}) };
  // For the player's Audio menu. inband: the stream holds every track and the browser switches itself; otherwise it
  // holds the chosen track only and the player asks for a new stream to switch. directWithPick: a browser that can
  // switch tracks itself would get the file as it is (Safari asks again for it after AirPlay ends).
  const audioInfo = (inband) => (f.probe.audio.length > 1 ? {
    // ok: this device plays the track's sound as it is, so Safari can switch to it inside the file being played.
    tracks: audio.tracks(f.probe).map((t, i) => ({ ...t, ok: ff.audioOk(f.probe.audio[i], caps) })), selected: audioIdx, fileDefault: f.probe.defaultAudio, inband,
    singleDefault: f.probe.audio.filter((a) => a.default).length <= 1, // else a TV may play several tracks at once
    directWithPick: !cfg.directOnly && !inband && !flag(q.nodirect) && ff.decide(f.probe, f.path, { ...caps, pick: true }, audioIdx).mode === 'direct',
  } : null);
  f.lastPlayed = Date.now();
  jobs.yieldForPlayback(f.id);

  const srcAudio = f.probe.audio[audioIdx];
  if (d.mode === 'direct') {
    const audioOut = cfg.directOnly && !caps.pick && !caps.tv ? null : audioInfo(true);
    return { ...base, kind: 'file', mode: 'direct', ...(cfg.directOnly ? { directOnly: true } : {}), url: `/media/${f.id}/${encodeURIComponent(path.basename(f.path))}`, offset: 0, subtitles: subtitleTracks(f, true), audio: audioOut,
      sent: { video: f.probe.video.codec, audio: srcAudio ? srcAudio.codec : null, bitrate: f.probe.bitrate } };
  }
  // The Samsung TV app can't read the HLS streams below: what it can't play as is comes as one MPEG-TS stream.
  if (caps.tv) {
    const s = await tv.startStream(jobs, cfg, f, caps, { audioIdx, start, client });
    return { ...base, kind: 'stream', mode: `${s.mode}-stream`, url: `/live/${s.sid}/stream.ts`, offset: s.offset, seekTo: 0,
      subtitles: subtitleTracks(f, false, s.offset), audio: audioInfo(false), downscaled: s.downscaled, sent: s.sent };
  }
  // A prepared (or preparing) iPhone-ready copy, if this device can play it.
  const needsPrep = jobs.iphonePlan(f);
  if (jobs.wantsCopy(f) && needsPrep && !(caps.maxbr && d.maxBitrate) && audioIdx === jobs.preparedAudio(f) && !(needsPrep.mode === 'video' && !ff.getEncoder())) {
    const out = jobs.prepOutput(f);
    // Only a finished copy. One still being made grew as it played, so the seek bar showed only the part made so far
    // (Kong, Dec 14 2026: Planet Earth's bar was 30 seconds long); the live stream below is the whole title at once.
    // The copy is made in the background later, while nothing plays.
    const st = jobs.prepStatus(f.id);
    if (st.status === 'done' && videoCodecOk(out.video, caps) && ff.audioOk({ codec: out.audio, channels: out.channels }, caps) && ff.streamAudioOk({ codec: out.audio, channels: out.channels })) {
      const info = playlistInfo(path.join(jobs.prepDir(f.id), 'index.m3u8'));
      if (info.segments) {
        return { ...base, kind: 'hls', mode: needsPrep.mode, url: `/prep/${f.id}/index.m3u8`, offset: 0, seekTo: start, prepared: st, subtitles: subtitleTracks(f, false), audio: audioInfo(false),
          sent: { ...out, bitrate: needsPrep.mode === 'video' ? null : f.probe.bitrate } };
      }
    }
  }
  // grow: the device failed to play the whole-title re-wrap before; it gets the one that grows as it is made
  const partyKey = (inParty || isPartyHost) && party && party.party ? `p:${party.party.id}:${f.id}:${audioIdx}` : null;
  const live = await jobs.startLive(f, caps, { audioIdx, start, client, grow: flag(q.grow), partyKey });
  const liveOffset = live.offset;
  const enc = ff.getEncoder() || 'libx264';
  const sentVideo = live.mode === 'video' ? (caps.hevc && enc.startsWith('hevc') ? 'hevc' : 'h264') : f.probe.video.codec;
  const audioCopied = srcAudio && ff.audioOk(srcAudio, caps) && live.mode !== 'audio' && (live.mode !== 'video' || live.decision.audioCopy);
  const sentAudio = !srcAudio ? null : audioCopied ? srcAudio.codec : srcAudio.channels > 2 && caps.eac3 ? 'eac3' : 'aac';
  // A converted stream covers the whole title (lib/jobs.js startVod): the player seeks to `start` in it.
  return { ...base, kind: 'hls', mode: `${live.mode}-live`, url: `/live/${live.sid}/index.m3u8`, offset: liveOffset, seekTo: live.vod ? start : 0, whole: !!live.whole, subtitles: subtitleTracks(f, false, liveOffset), audio: audioInfo(false),
    downscaled: !!live.decision.downscaled,
    sent: { video: sentVideo, audio: sentAudio, bitrate: live.mode === 'video' ? live.decision.maxBitrate || null : f.probe.bitrate } };
}

/**
 * "How to play this file here" for /api/play/<id> and the Watch Party's /api/party/plan: { code, body }.
 * Outside visitors are limited and logged (lib/remote.js); a party guest is neither (the party is the host's own invitation).
 */
async function planResponse(fileId, q, ctx, ip) {
  const f = lib.file(fileId);
  if (!f || !f.probe) return { code: 404, body: { error: 'not found' } };
  const outsider = ctx.remote && !ctx.guest;
  const activePartyFile = !!(party && party.party && party.party.state && party.party.state.fileId === f.id);
  const isPartyViewer = !!(ctx.guest || ctx.party || (flag(q.party) && activePartyFile));
  if (outsider) {
    // Watch Party viewers share the host's party session and shouldn't be refused by the standalone maxStreams cap.
    if (!isPartyViewer) {
      const busy = remote.busyFor(ctx);
      if (busy) return { code: 429, body: { error: busy } };
    }
    remote.notePlay(ctx, path.basename(f.path));
  }
  try {
    // client: a device's earlier stream of the same file is replaced, another device's is left alone
    const plan = await playPlan(f, q, ctx, ctx.remote ? `${ctx.user || ''}@${ip}` : ip);
    const live = /^\/live\/([^/]+)\//.exec(plan.url || '');
    if (live && outsider) remote.noteLive(ctx, live[1], (sid) => { if (!(party && party.liveInUse(sid))) jobs.stopLive(sid); });
    if (live && party) {
      if (ctx.person) {
        if (party.isActiveMember(ctx.person, ctx.person.kind === 'host' ? null : f.id)) party.noteLive(ctx.person, live[1], f.id);
        else if (!party.liveInUse(live[1])) jobs.stopLive(live[1]);
      } else if (party.party && party.isOutsideHost(ctx) && party.host()) {
        party.noteLive(party.host(), live[1], f.id);
      }
    }
    return { code: 200, body: withPrefix(plan, ctx.mediaPrefix || (ctx.guest ? `/pm/${ctx.person.mediaKey}` : '')) };
  } catch (e) {
    if (e && e.public) return { code: e.status || 415, body: { error: e.message } };
    if (!ctx.remote) return { code: 500, body: { error: e.message } };
    console.error(`[sharing] play ${path.basename(f.path)}: ${e.message}`);
    return { code: 500, body: { error: 'Could not play this right now. Please try again.' } }; // no details for outside visitors
  }
}

/** The Watch Party's pages (public/party/): the room, an invite link's page, and the files the room uses. */
function serveParty(req, res, name, q = {}) {
  // Besides the emotes and icons, these are all an invite guest can load from public/.
  const FILES = { 'room.js': 'room.js', 'room.css': 'room.css', 'hls.min.js': path.join('..', 'vendor', 'hls.min.js') };
  for (const f of ['tokens.css', 'accent.js', 'player-core.js', 'player.css', 'party-chat.js', 'party-chat.css', 'focus.js', 'subs-core.js', 'subs.css', 'emotes.js', 'emotes.css']) FILES[f] = path.join('..', f);
  // The styled subtitle renderer, which finds its other files by their place next to jassub.js.
  for (const f of ['jassub.js', 'default.woff2', 'worker/worker.js', 'wasm/jassub-worker.js', 'wasm/jassub-worker.wasm', 'wasm/jassub-worker-modern.js', 'wasm/jassub-worker-modern.wasm']) FILES[`jassub/${f}`] = path.join('..', 'vendor', 'jassub', f);
  if (name && Object.hasOwn(FILES, name)) {
    const file = path.join(PUBLIC, 'party', FILES[name]);
    const cache = q.v && q.v === assetVer(file) ? 'public, max-age=31536000, immutable' : 'no-cache';
    return serveFile(req, res, file, { cache, zip: true });
  }
  const page = !name ? 'room.html' : PARTY_TOKEN.test(name) ? 'join.html' : null; // an invite link looks the same whether or not it still works
  if (!page) return send(res, 404, 'Not found');
  const full = path.join(PUBLIC, 'party', page);
  try {
    if (page === 'room.html') {
      const s = stampedHtml(full, Object.entries(FILES).map(([f, rel]) => [`/party/${f}`, path.join(PUBLIC, 'party', rel)]), [['window.__hlsV', path.join(PUBLIC, 'vendor', 'hls.min.js')]]);
      return send(res, 200, s.buf, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache', ETag: s.etag, 'Referrer-Policy': 'no-referrer', 'X-Robots-Tag': 'noindex, nofollow' });
    }
    const html = fs.readFileSync(full, 'utf8');
    return send(res, 200, html, { 'Content-Type': 'text/html; charset=utf-8', 'Referrer-Policy': 'no-referrer', 'X-Robots-Tag': 'noindex, nofollow' });
  } catch { return send(res, 404, 'Not found'); }
}

/** For outside visitors: video and subtitle addresses carry their sign-in's key (see lib/remote.js). */
function withPrefix(plan, prefix) {
  if (!prefix) return plan;
  const fix = (u) => (typeof u === 'string' && u.startsWith('/') ? prefix + u : u);
  return { ...plan, url: fix(plan.url), subtitles: (plan.subtitles || []).map((t) => ({ ...t, src: fix(t.src), ass: fix(t.ass), fonts: fix(t.fonts) })) };
}

// ---------------------------------------------------------------- events (live library & party updates)
const clients = new Map(); // res -> { ping, sid, key }
let pushTimer = null;
function dropEventClient(res) {
  const c = clients.get(res);
  if (!c) return;
  clients.delete(res);
  clearInterval(c.ping);
  if (!resClosed(res)) try { res.end(); } catch { /* */ }
}
function dropEventSession(sid) {
  for (const [res, c] of [...clients]) if (c.sid === sid) dropEventClient(res);
}
function emitEvent(name) {
  const msg = `event: ${name}\ndata: {}\n\n`;
  for (const [res] of [...clients]) {
    if (resClosed(res) || sseBackedUp(res)) { dropEventClient(res); continue; }
    try { res.write(msg); if (sseBackedUp(res)) dropEventClient(res); } catch { dropEventClient(res); }
  }
}
function pushLibrary() {
  clearTimeout(pushTimer);
  pushTimer = setTimeout(() => emitEvent('library'), 800);
}

// Reject cross-site browser POSTs on LAN endpoints that still allow TV text/plain requests (Samsung Tizen sends no Sec-Fetch-Site and non-http Origin).
function lanPostAllowed(req) {
  if (req.headers['sec-fetch-site'] === 'cross-site') return false;
  const origin = req.headers.origin;
  if (origin && /^https?:/i.test(origin)) {
    try {
      const u = new URL(origin);
      const host = String(req.headers.host || '').toLowerCase();
      return u.protocol === 'http:' && u.host.toLowerCase() === host;
    } catch { return false; }
  }
  return true;
}

// A web page elsewhere can point its own domain name at this PC's home address and then read Home Stream as if it were that
// page's own site (DNS rebinding). The home listener therefore answers only to names a home network uses. "allowedHosts" in
// config.json adds others, for example a name of your own that points at this PC.
const HOME_NAME = /^[a-z0-9_-]+$|\.(local|lan|home|internal|localdomain|home\.arpa|fritz\.box|ts\.net)$/;
const refusedHosts = new Set();
function homeHost(req) {
  const name = String(req.headers.host || '').toLowerCase().replace(/:\d+$/, '').replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (!name || net.isIP(name) || HOME_NAME.test(name) || cfg.allowRemote) return true;
  if ((cfg.allowedHosts || []).some((h) => String(h).toLowerCase() === name) || (remote && remote.hasAddress() && name === remote.fqdn())) return true;
  if (!refusedHosts.has(name) && refusedHosts.size < 50) { refusedHosts.add(name); console.log(`[security] refused a visit to "${name.slice(0, 100)}". If that is your own name for this PC, add it to "allowedHosts" in config.json.`); }
  return false;
}

// ---------------------------------------------------------------- router
// ctx: HOME for the home listener; for the outside (HTTPS) listener, lib/remote.js has already checked the sign-in
// and that the address is one an outside visitor may use, and passes { remote: true, user, role, sid, mediaPrefix }.
async function handle(req, res, ctx = HOME) { // eslint-disable-line complexity
  if (ctx.clip) res.countMedia = countMedia;
  if (ctx.clip) return clips.shared(req, res, ctx.clip, { send, streamRange });
  if (!ctx.remote && !isPrivate(req.socket.remoteAddress) && !cfg.allowRemote) return send(res, 403, 'Home Stream only answers devices on your home network.');
  if (!ctx.remote) {
    if (!homeHost(req)) return send(res, 403, 'Home Stream does not know this address. Open it by its home network address, or add this name to "allowedHosts" in config.json.');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'same-origin');
  }
  // A Watch Party guest's video and subtitle addresses: /pm/<key>/<media|prep|live|subs|extsubs|fonts|img>/... (lib/party.js).
  // The key is taken out of the address first, so it never reaches the log.
  let guest = null;
  const pm = /^\/pm\/([A-Za-z0-9_-]{43})(\/[^?]*)(\?.*)?$/.exec(req.url || '');
  if (pm) {
    guest = party.byMediaKey(pm[1]);
    req.url = pm[2] + (pm[3] || '');
    if (!guest) return send(res, 404, 'Not found');
  }
  let url;
  let parts;
  try {
    url = new URL(req.url, 'http://x');
    parts = url.pathname.split('/').filter(Boolean).map(decodeURIComponent);
  } catch { return send(res, 400, 'Bad request'); }
  const q = Object.fromEntries(url.searchParams);
  const [a, b, c] = parts;
  if (a === 'control') {
    if (ctx.remote || guest || !Remote.homePage(req) || !onServerPC(req)) return send(res, 404, 'Not found');
    return control.handle(req, res, url.pathname, { jobs, clips, remote, lib, cfg, party, timing, subfetch }, { send, readBody });
  }
  if (a === 'clips') {
    if (ctx.remote || guest || !Remote.homePage(req)) return send(res, 404, 'Not found');
    return clips.host(req, res, url.pathname, remote.brief().link, { readBody, send, streamRange });
  }
  if (guest) {
    if (!party.mediaAllowed(guest, parts)) return send(res, 404, 'Not found');
    ctx = { remote: true, guest: true, person: guest, user: guest.name, sid: `g:${guest.id}`, ip: (req.socket.remoteAddress || '').replace(/^::ffff:/, '') };
  }
  // Visitors with no sign-in (lib/remote.js passes them on only for Watch Party addresses & self-hosted 7TV emotes) reach nothing else.
  if (ctx.open && !((a === 'api' && b === 'party') || a === 'party' || (a === 'emotes' && parts.length === 2 && SAFE_NAME.test(b || '')) || (parts.length === 1 && /^(icon\.svg|icon-180\.png|icon-512\.png|manifest\.webmanifest)$/.test(a || '')))) return send(res, 404, 'Not found');
  if (!ctx.remote && tv.cors(req, res, a, b)) return; // the Samsung TV app's requests (lib/tv.js)
  const ip = (req.socket.remoteAddress || '').replace(/^::ffff:/, '');
  if (['media', 'prep', 'live'].includes(a) || (a === 'api' && b === 'play')) {
    const t0 = Date.now();
    const ua = /AppleCoreMedia|iPhone|iPad/.test(req.headers['user-agent'] || '') ? 'apple' : (req.headers['user-agent'] || '').slice(0, 40);
    const safeQs = url.search.replace(/([?&]pt)=[^&]*/gi, '$1=***').slice(0, 80);
    res.on('close', () => plog(`${ip} ${req.method} ${url.pathname.slice(0, 80)}${safeQs} ${res.statusCode} ${Date.now() - t0}ms${res.writableFinished ? '' : ' cut-off'}${req.headers.range ? ` ${req.headers.range}` : ''} ${ua}`));
  }

  // Watch Party pages: /party (the room), /party/<token> (an invite link's page), and the room's own files. No secrets in them:
  // what a visitor may do is decided by their token in the API below.
  if (a === 'party' && (!c || b === 'jassub') && ['GET', 'HEAD'].includes(req.method)) return serveParty(req, res, parts.slice(1).join('/'), q);
  if (a === 'api' && b === 'party') return party.api(req, res, parts.slice(2), ctx, q, { readBody, send, ip });

  if (a === 'api') {
    // Sharing outside the home: its settings and accounts, from the home network only (lib/remote.js checks more).
    if (b === 'admin' && c === 'sharing') return ctx.remote ? send(res, 404, { error: 'unknown api' }) : remote.admin(req, res, parts.slice(3), { readBody, send });
    if (['library', 'item', 'progress'].includes(b) && q.profile) {
      const selected = profiles.resolve(ctx, q.profile);
      if (!selected && b !== 'library') return send(res, 409, { error: 'Profile unavailable. Reload HomeStream.' });
      if (selected) ctx = selected;
    }
    if (b === 'preview') {
      if (req.method !== 'GET' || parts.length !== 3 || ctx.guest || ctx.open || ctx.party ||
          (!ctx.remote && !Remote.homePage(req) && !res.hasHeader('Access-Control-Allow-Origin')))
        return send(res, 404, 'Not found');
      if (cfg.directOnly) return send(res, 204, '');
      const frame = await preview(lib.file(c), q.at);
      if (!frame) return send(res, 204, '');
      return send(res, 200, frame, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'private, no-store' });
    }
    if (b === 'profiles') {
      const tvClient = ctx.tv || (!ctx.remote && res.hasHeader('Access-Control-Allow-Origin') &&
        lanPostAllowed(req) && !/^https?:/i.test(req.headers.origin || ''));
      if (ctx.guest || ctx.open || (!ctx.remote && !Remote.homePage(req) && !tvClient))
        return send(res, 403, { error: 'Not allowed' });
      if (req.method === 'GET') return send(res, 200, { avatars: profiles.avatars, profiles: profiles.list(ctx).map(({ titles, ...person }) => person), remote: ctx.remote, user: ctx.remote ? ctx.user : undefined });
      const type = req.headers['content-type'] || '';
      if (req.method !== 'POST' || !(/^application\/json\b/i.test(type) || (ctx.tv && /^text\/plain\b/i.test(type))))
        return send(res, 403, { error: 'Not allowed' });
      const body = await readBody(req).catch(() => null);
      if (!body || (ctx.remote && !remote.sessions[ctx.sid])) return send(res, 400, { error: 'Invalid request' });
      if (tvClient && !['add', 'saveTitle'].includes(body.action)) return send(res, 403, { error: 'Not allowed' });
      const result = profiles.change(ctx, body, remote, lib);
      return send(res, result.error ? 400 : 200, result);
    }
    if (b === 'library') return serveLibrary(req, res, ctx);
    if (b === 'status') return send(res, 200, ctx.remote ? { tmdb: true } : { ...lib.status, tmdb: tmdb.enabled(), directOnly: !!cfg.directOnly, ...(cfg.directOnlyReason ? { directOnlyReason: cfg.directOnlyReason } : {}), jobs: jobs.overview({ brief: flag(q.brief) }), files: Object.keys(lib.db.files).length, items: Object.keys(lib.db.items).length });
    if (b === 'item' && c && parts[3] === 'matches' && req.method === 'GET') {
      // What TMDB offers for a name: the list under "Wrong title?"
      if (ctx.remote || !Remote.homePage(req)) return send(res, 403, { error: 'Not allowed' });
      const item = lib.item(c);
      if (!item) return send(res, 404, { error: 'Title not found' });
      const { title, year } = parse.titleYear(String(q.title || '').trim().slice(0, 200), Number(q.year) || null);
      if (!tmdb.enabled() || !title) return send(res, 200, { matches: [] });
      try { return send(res, 200, { matches: await tmdb.candidates(item.type, title, year) }); }
      catch (e) { console.error(`[metadata] search: ${e.message}`); return send(res, 502, { error: 'TMDB did not answer. Try again in a moment.' }); }
    }
    if (b === 'item' && c && req.method === 'GET') return serveItem(req, res, c, ctx);
    if (ctx.remote && !['play', 'progress', 'clientlog', 'stop', 'events'].includes(b)) return send(res, 404, { error: 'unknown api' });
    if (ctx.guest) return send(res, 404, { error: 'unknown api' });
    if (b === 'item' && c && parts[3] === 'rematch' && req.method === 'POST') {
      if (!Remote.homePage(req) || !/^application\/json\b/i.test(req.headers['content-type'] || '')) return send(res, 403, { error: 'Not allowed' });
      const body = await readBody(req).catch(() => null);
      if (!body || !body.title) return send(res, 400, { error: 'title required' });
      const key = await lib.rematch(c, String(body.title), Number(body.year) || null, body.type, Number.isSafeInteger(body.tmdbId) && body.tmdbId > 0 ? body.tmdbId : null);
      return send(res, 200, { key });
    }
    if (b === 'play' && c) {
      const { person } = party ? party.identify(req, q) : {};
      const pctx = person && person.kind === 'host' ? { ...ctx, person } : ctx;
      const r = await planResponse(c, q, pctx, ip);
      return send(res, r.code, r.body);
    }
    if (b === 'progress' && req.method === 'POST') {
      if (!ctx.remote && !lanPostAllowed(req)) return send(res, 403, { error: 'Not allowed' });
      const body = await readBody(req).catch(() => null);
      if (!body) return send(res, 400, { error: 'Invalid request' });
      if (!profiles.resolve(ctx, q.profile)) return send(res, 409, { error: 'Profile removed' });
      const isGuestUser = !!watchKey(ctx);
      if (body.clear) {
        const keys = Array.isArray(body.itemKeys) ? body.itemKeys.map(String) : body.itemKey ? [String(body.itemKey)] : null;
        if (isGuestUser) remote.clearProgress(watchKey(ctx), keys);
        else lib.clearProgress(keys);
        if (!isGuestUser) pushLibrary();
        return send(res, 200, { ok: true });
      }
      if (typeof body.watched === 'boolean') {
        const asked = (Array.isArray(body.fileIds) ? body.fileIds : []).slice(0, 5000).map((id) => lib.file(String(id))).filter((f) => f && f.probe);
        const files = [...new Set(asked.flatMap((f) => lib.versionsOf(f)))]; // an episode's versions share one place
        if (!files.length) return send(res, 404, { error: 'Title not found' });
        if (isGuestUser) remote.markWatched(watchKey(ctx), files, body.watched);
        else { lib.markWatched(files, body.watched); pushLibrary(); }
        return send(res, 200, { ok: true });
      }
      if (isGuestUser) remote.setProgress(watchKey(ctx), String(body.fileId), Number(body.position) || 0, Number(body.duration) || 0);
      else lib.setProgress(String(body.fileId), Number(body.position) || 0, Number(body.duration) || 0);
      if (body.final) pushLibrary();
      return send(res, 200, { ok: true });
    }
    if (b === 'clientlog' && req.method === 'POST') {
      if (!ctx.remote && !lanPostAllowed(req)) return send(res, 403, { error: 'Not allowed' });
      const body = await readBody(req).catch(() => ({}));
      plog(`${ip}${ctx.remote ? ` OUTSIDE:${ctx.user}` : ''} PLAYER ${JSON.stringify(body).slice(0, 600)}`);
      return send(res, 200, { ok: true });
    }
    if (b === 'stop' && req.method === 'POST') {
      if (!ctx.remote && !lanPostAllowed(req)) return send(res, 403, { error: 'Not allowed' });
      const body = await readBody(req).catch(() => null);
      if (!body) return send(res, 400, { error: 'Invalid request' });
      const sid = body.sid ? String(body.sid) : '';
      if (sid && (!ctx.remote || remote.ownsLive(ctx, sid)) && !(party && party.liveInUse(sid))) jobs.stopLive(sid);
      return send(res, 200, { ok: true });
    }
    if (b === 'rescan' && req.method === 'POST') {
      if (!Remote.homePage(req)) return send(res, 403, { error: 'Not allowed' });
      lib.scan('manual');
      return send(res, 202, { ok: true });
    }
    if (b === 'events') {
      if (resClosed(res)) return;
      const evKey = ctx.sid || `ip:${ip}`;
      const sameKey = [];
      for (const [r, c] of clients) if (c.key === evKey) sameKey.push(r);
      while (sameKey.length >= 4) dropEventClient(sameKey.shift());
      const h = { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' };
      if (req.httpVersionMajor < 2) h.Connection = 'keep-alive';
      res.writeHead(200, h);
      res.write('retry: 5000\n\n');
      const ping = setInterval(() => {
        if (resClosed(res) || sseBackedUp(res)) return dropEventClient(res);
        try { res.write(': ping\n\n'); if (sseBackedUp(res)) dropEventClient(res); } catch { dropEventClient(res); }
      }, 25e3);
      if (ping.unref) ping.unref();
      clients.set(res, { ping, sid: ctx.sid || null, key: evKey });
      const drop = () => dropEventClient(res);
      req.on('close', drop);
      res.on('close', drop);
      return;
    }
    return send(res, 404, { error: 'unknown api' });
  }

  if (['media', 'prep', 'live'].includes(a)) {
    const live = a === 'live' ? jobs.live.get(b) : null;
    const id = a === 'live' ? live?.fileId : b;
    jobs.noteStreaming(id);
    const f = lib.file(id);
    if (f && req.method === 'GET') {
      res.countMedia = countMedia;
      control.track(res, (ctx.sid || ip) + ':' + id, ctx.user || ip, path.basename(f.path),
        live?.mode || (a === 'prep' ? 'Prepared' : 'Direct'), ctx.sid);
    }
  }
  if (ctx.remote && !ctx.guest && ['media', 'prep', 'live'].includes(a)) remote.noteStream(ctx, res);
  if (a === 'media' && b) {
    const f = lib.file(b);
    return f ? serveFile(req, res, f.path) : send(res, 404, 'Not found');
  }
  if (a === 'prep') {
    if (!b || !c || !SAFE_NAME.test(b) || !/^(index\.m3u8|init\.mp4|seg\d+\.m4s)$/.test(c)) return send(res, 404, 'Not found');
    const file = path.join(jobs.prepDir(b), c);
    if (!underDir(jobs.prepRoot, file)) return send(res, 404, 'Not found');
    if (c.endsWith('.m3u8')) return servePlaylist(req, res, file);
    return serveFile(req, res, file, { cache: 'max-age=86400' });
  }
  if (a === 'live' && b && c === 'stream.ts') return tv.serveStream(req, res, jobs, b);
  if (a === 'live' && b && c && SAFE_NAME.test(c)) {
    const s = jobs.touchLive(b);
    if (!s) return send(res, 404, 'Stream ended');
    // A converted stream's segments are made on demand (lib/jobs.js startVod): wait for the one asked for.
    const seg = s.vod && /^seg(\d+)\.m4s$/.exec(c);
    if (seg) {
      const made = await jobs.vodSegment(b, Number(seg[1]), 45e3, () => resClosed(res));
      if (resClosed(res)) return;
      return made ? serveFile(req, res, made, { cache: 'max-age=3600' }) : send(res, 404, 'Not found');
    }
    const file = path.join(s.dir, c);
    if (!underDir(s.dir, file)) return send(res, 404, 'Not found');
    if (c.endsWith('.m3u8')) return servePlaylist(req, res, file);
    return serveFile(req, res, file, { cache: 'no-cache' });
  }
  if (a === 'subs' && b && c && SAFE_NAME.test(b) && (c === 'fonts.json' || /^m?\d+\.ass$/.test(c))) {
    // Styled subtitles as released: the ASS script of a track, and the fonts that came with the file.
    const f = lib.file(b);
    if (!f || !f.probe) return send(res, 404, 'Not found');
    // A player opened before its MKV became an MP4 asks for the old file's tracks: they're in the .mks now.
    const name = f.id !== b && f.sidecar && !c.startsWith('m') && c !== 'fonts.json' ? `m${c}` : c;
    try {
      if (name === 'fonts.json') {
        const fonts = await styled.fonts(f, jobs.subsDir(f.id));
        // A Watch Party guest has no other way to /fonts than their own key.
        return send(res, 200, ctx.guest ? fonts.map((x) => ({ ...x, url: `/pm/${ctx.person.mediaKey}${x.url}` })) : fonts, { 'Cache-Control': 'no-cache' });
      }
      const file = await styled.ass(f, jobs.subsDir(f.id), name);
      if (!file) return send(res, 404, 'Not found');
      return serveFile(req, res, file, { cache: 'max-age=600', type: 'text/plain; charset=utf-8', zip: true });
    } catch (e) {
      console.error(`[subs] ${c} for ${path.basename(f.path)}: ${(e.stderr || e.message || '').toString().trim().split('\n').pop()}`);
      return send(res, 500, 'Could not read subtitles');
    }
  }
  if (a === 'fonts' && b) {
    const file = styled.fontPath(b);
    return file ? serveFile(req, res, file, { cache: 'public, max-age=31536000, immutable' }) : send(res, 404, 'Not found');
  }
  if (a === 'subs' && b && c && SAFE_NAME.test(b) && /^m?\d+\.vtt$/.test(c)) {
    let file = path.join(jobs.subsDir(b), c);
    if (!underDir(jobs.subsRoot, file)) return send(res, 404, 'Not found');
    // A player opened before its MKV was replaced by an MP4 asks for the old file's subtitles: they moved.
    const moved = lib.db.moved && lib.db.moved[b] && lib.file(b);
    if (moved && !fs.existsSync(file)) file = path.join(jobs.subsDir(moved.id), moved.sidecar && !c.startsWith('m') ? `m${c}` : c);
    if (!underDir(jobs.subsRoot, file)) return send(res, 404, 'Not found');
    // A timing-corrected or cleaned copy, while it is newer than the track it came from.
    const cased = file.replace(/\.vtt$/, '.cased.vtt');
    let st;
    try { st = await fs.promises.stat(file); } catch { return send(res, 404, 'Not found'); }
    try { const cst = await fs.promises.stat(cased); if (cst.mtimeMs >= st.mtimeMs) { file = cased; st = cst; } } catch { /* none */ }
    const owner = lib.file(b) || moved;
    const bars = owner && barsOf(owner);
    const etag = `W/"s-${st.size.toString(16)}-${Math.floor(st.mtimeMs).toString(16)}-${q.with || ''}-${q.offset || ''}-${bars ? bars.bottom : 0}"`;
    if (isFresh(req, etag, st.mtimeMs)) { res.writeHead(304, { ETag: etag, 'Cache-Control': 'max-age=600', Vary: 'Accept-Encoding' }); return res.end(); }
    let text; try { text = await fs.promises.readFile(file, 'utf8'); } catch { return send(res, 404, 'Not found'); }
    if (q.with && /^m?\d+\.vtt$/.test(String(q.with))) { try { text = withForced(text, await fs.promises.readFile(path.join(path.dirname(file), String(q.with)), 'utf8')); } catch { /* no forced track */ } }
    return send(res, 200, shiftVtt(placeInFilm(cleanVtt(text), bars), Number(q.offset) || 0), { 'Content-Type': 'text/vtt; charset=utf-8', 'Cache-Control': 'max-age=600', ETag: etag });
  }
  if (a === 'subs') return send(res, 404, 'Not found');
  if (a === 'extsubs' && b && c) {
    const f = lib.file(b); const s = f && externalSubs(f)[parseInt(c, 10)];
    if (!s) return send(res, 404, 'Not found');
    let st; try { st = await fs.promises.stat(s.path); } catch { return send(res, 404, 'Not found'); }
    const bars = barsOf(f);
    const etag = `W/"e-${st.size.toString(16)}-${Math.floor(st.mtimeMs).toString(16)}-${q.offset || ''}-${bars ? bars.bottom : 0}"`;
    if (isFresh(req, etag, st.mtimeMs)) { res.writeHead(304, { ETag: etag, 'Cache-Control': 'max-age=600', Vary: 'Accept-Encoding' }); return res.end(); }
    let text; try { text = await fs.promises.readFile(s.path, 'utf8'); } catch { return send(res, 404, 'Not found'); }
    return send(res, 200, shiftVtt(placeInFilm(/\.vtt$/i.test(s.path) ? text : srtToVtt(text), bars), Number(q.offset) || 0), { 'Content-Type': 'text/vtt; charset=utf-8', 'Cache-Control': 'max-age=600', ETag: etag });
  }
  // TMDB pictures ("poster-w500-<TMDB's file name>"): stored in <mediaRoot>/.homestream/images with compact WebP variants
  // in .homestream/webp (2x-30x smaller over WAN & in RAM). A changed picture gets a new name, so browsers cache a year.
  if (a === 'img' && b && SAFE_NAME.test(b)) {
    const p = path.join(IMAGES, b);
    if (!underDir(IMAGES, p)) return send(res, 404, 'Not found');
    const cache = /^(poster|backdrop|logo|still)-w\d+-/.test(b) ? 'public, max-age=31536000, immutable' : 'max-age=604800';
    const wantsWebp = /\bimage\/webp\b/i.test(req.headers.accept || '');
    const variant = q.w === '480' && b.startsWith('backdrop-') ? 'card' : '';
    const wp = webp.resolve(b, variant);
    if (wantsWebp && wp) {
      const hit = !req.headers.range && memGet(wp);
      if (hit) return sendMem(req, res, hit, 'image/webp', cache, 'Accept');
      return serveFile(req, res, wp, { memo: true, cache, type: 'image/webp', vary: 'Accept' });
    }
    // Use short cache on raw JPEG fallback for WebP-capable browsers so they upgrade to compact WebP once ready.
    const rawCache = wantsWebp && !wp ? 'public, max-age=300' : cache;
    const hit = !req.headers.range && memGet(p);
    if (hit) {
      if (wantsWebp && !wp) webp.enqueue(p, b, variant, true);
      return sendMem(req, res, hit, typeOf(p), rawCache, 'Accept');
    }
    if (LEGACY_IMAGES !== IMAGES && !fs.existsSync(p)) {
      const leg = path.join(LEGACY_IMAGES, b);
      if (underDir(LEGACY_IMAGES, leg) && fs.existsSync(leg)) { try { fs.mkdirSync(IMAGES, { recursive: true }); fs.copyFileSync(leg, p); } catch { /* */ } }
    }
    if (!wp) webp.enqueue(p, b, variant, wantsWebp);
    return serveFile(req, res, p, { memo: !wp, cache: rawCache, vary: 'Accept' });
  }
  if (a === 'thumb' && b && /^[\w-]+\.jpg$/.test(b)) {
    const f = lib.file(b.slice(0, -4));
    if (!f || !f.probe || !f.probe.video) return send(res, 404, 'Not found');
    const tname = thumbNameFor(f);
    const tp = thumbFileFor(f);
    const wantsWebp = /\bimage\/webp\b/i.test(req.headers.accept || '');
    const wp = webp.resolve(tname, 'thumb');
    if (wantsWebp && wp) {
      const hit = !req.headers.range && memGet(wp);
      if (hit) return sendMem(req, res, hit, 'image/webp', 'max-age=604800', 'Accept');
      return serveFile(req, res, wp, { cache: 'max-age=604800', memo: true, type: 'image/webp', vary: 'Accept' });
    }
    const rawCache = wantsWebp && !wp ? 'public, max-age=300' : 'max-age=604800';
    const hit = !req.headers.range && memGet(tp);
    if (hit) {
      if (wantsWebp && !wp) webp.enqueue(tp, tname, 'thumb', true);
      return sendMem(req, res, hit, 'image/jpeg', rawCache, 'Accept');
    }
    if (cfg.directOnly) {
      return fs.existsSync(tp) ? serveFile(req, res, tp, { cache: 'max-age=604800', memo: true, vary: 'Accept' }) : send(res, 404, 'Not found');
    }
    const file = await episodeThumb(f);
    if (!file) return send(res, 404, 'Not found');
    if (!wp) webp.enqueue(file, tname, 'thumb', wantsWebp);
    return serveFile(req, res, file, { cache: rawCache, memo: !wp, vary: 'Accept' });
  }
  if (a === 'emotes' && b && SAFE_NAME.test(b)) {
    const hit = emoteMem.get(b);
    if (hit) {
      const cache = b.endsWith('.json') ? 'public, max-age=3600' : 'public, max-age=31536000, immutable';
      return sendMem(req, res, hit, hit.type, cache);
    }
    const file = path.join(EMOTES, b);
    if (!underDir(EMOTES, file) || !fs.existsSync(file)) return send(res, 404, 'Not found');
    return serveFile(req, res, file, { cache: b.endsWith('.json') ? 'public, max-age=3600' : 'public, max-age=31536000, immutable', zip: b.endsWith('.json') });
  }
  if (a === 'localimg' && b && c) {
    const f = lib.file(b); const p = f && f.art && Object.hasOwn(f.art, c) ? f.art[c] : null;
    return typeof p === 'string' ? serveFile(req, res, p, { cache: 'max-age=86400' }) : send(res, 404, 'Not found');
  }

  // static app
  let rel = parts.length ? parts.join('/') : 'index.html';
  let file = path.join(PUBLIC, rel);
  if (ctx.remote && rel.toLowerCase() === 'diag.html') file = PUBLIC; // the test page is for home use (case-insensitive on Windows)
  if (!underDir(PUBLIC, file) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) file = path.join(PUBLIC, 'index.html');
  if (file.toLowerCase() === path.join(PUBLIC, 'index.html').toLowerCase()) {
    const s = stampedHtml(file, [
      ['/tokens.css', path.join(PUBLIC, 'tokens.css')],
      ['/player.css', path.join(PUBLIC, 'player.css')],
      ['/party-chat.css', path.join(PUBLIC, 'party-chat.css')],
      ['/style.css', path.join(PUBLIC, 'style.css')],
      ['/subs.css', path.join(PUBLIC, 'subs.css')],
      ['/emotes.css', path.join(PUBLIC, 'emotes.css')],
      ['/focus.js', path.join(PUBLIC, 'focus.js')],
      ['/subs-core.js', path.join(PUBLIC, 'subs-core.js')],
      ['/emotes.js', path.join(PUBLIC, 'emotes.js')],
      ['/search-core.js', path.join(PUBLIC, 'search-core.js')],
      ['/top-actions.js', path.join(PUBLIC, 'top-actions.js')],
      ['/player-core.js', path.join(PUBLIC, 'player-core.js')],
      ['/party-chat.js', path.join(PUBLIC, 'party-chat.js')],
      ['/app.js', path.join(PUBLIC, 'app.js')],
    ], [['window.__hlsV', path.join(PUBLIC, 'vendor', 'hls.min.js')]]);
    return send(res, 200, s.buf, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache', ETag: s.etag });
  }
  const cache = q.v && q.v === assetVer(file) ? 'public, max-age=31536000, immutable' : 'no-cache';
  return serveFile(req, res, file, { cache, zip: true });
}

// Read library artwork into bounded RAM (default 48 MB, preferring compact WebP variants so ALL Home posters/logos/
// card backdrops + thousands of episode previews stay instant in RAM at ~1/3 the memory of raw JPEGs/PNGs).
let warmImgTimer = null;
let warmImgRunning = false;
let warmImgAgain = false;
let warmImgLogged = false;
function warmImages(delay = 20e3) {
  clearTimeout(warmImgTimer);
  warmImgTimer = setTimeout(async () => {
    if (warmImgRunning) { warmImgAgain = true; return; }
    warmImgRunning = true;
    try {
      const cap = Math.floor(MEM_LIMIT * 0.92);
      const before = memFiles.size;
      const items = Object.values(lib.db.items);
      const seen = new Set();
      const homeFiles = [];
      const pickImg = (name, variant = '') => {
        if (!name || !SAFE_NAME.test(name)) return null;
        const wp = webp.resolve(name, variant);
        const orig = path.join(IMAGES, name);
        if (wp) { memEvict(orig); return wp; } // drop raw JPEG/PNG from RAM once compact WebP exists
        return variant ? null : orig;
      };
      const addFile = (arr, p) => { if (!p || seen.has(p)) return; seen.add(p); arr.push(p); };
      // Phase 1a: posters, logos, 480px card backdrops, and season posters (used by every Home & tab view)
      for (const it of items) {
        const m = it.meta || {};
        addFile(homeFiles, pickImg(m.poster));
        addFile(homeFiles, pickImg(m.logo));
        addFile(homeFiles, pickImg(m.backdrop, 'card'));
        for (const s of Object.values(it.seasons || {})) if (s && s.poster) addFile(homeFiles, pickImg(s.poster));
      }
      // Phase 1b: full 1280px hero backdrops (newest / hero candidates first, then the rest)
      const byRecent = items.slice().sort((a, b) => (b.metaAt || 0) - (a.metaAt || 0));
      for (const it of byRecent) {
        const m = it.meta || {};
        addFile(homeFiles, pickImg(m.backdrop));
        for (const fl of Object.values(it.films || {})) if (fl && fl.meta && fl.meta.backdrop) addFile(homeFiles, pickImg(fl.meta.backdrop));
      }
      for (let i = 0; i < homeFiles.length; i += 4) {
        if (memBytes >= cap) break;
        const batch = homeFiles.slice(i, i + 4).filter((p) => !memFiles.has(p));
        if (batch.length) {
          await Promise.all(batch.map(memWarm));
          await new Promise((r) => setTimeout(r, 15));
        }
      }
      // Phase 2: episode preview stills & extracted thumbs (most recently watched shows first, within remaining RAM cap)
      const epFiles = [];
      const recentAt = (it) => {
        let best = 0;
        for (const f of lib.filesFor(it.key)) {
          const pr = lib.progress[f.id];
          best = Math.max(best, f.lastPlayed || 0, (pr && pr.updatedAt) || 0, f.addedAt || 0);
        }
        return best;
      };
      let thumbSet = new Set();
      try { thumbSet = new Set(await fs.promises.readdir(THUMBS)); } catch { /* none */ }
      const pickThumb = (tn) => {
        const wp = webp.resolve(tn, 'thumb');
        const orig = path.join(THUMBS, tn);
        if (wp) { memEvict(orig); return wp; }
        return orig;
      };
      const shows = items.filter((it) => it.type === 'show').sort((a, b) => recentAt(b) - recentAt(a));
      for (const it of shows) {
        for (const s of Object.values(it.seasons || {})) {
          for (const ep of Object.values((s && s.episodes) || {})) {
            if (ep && ep.still) addFile(epFiles, pickImg(ep.still));
          }
        }
        for (const f of lib.filesFor(it.key)) {
          const tn = thumbNameFor(f);
          if (thumbSet.has(tn)) addFile(epFiles, pickThumb(tn));
        }
      }
      for (const tn of thumbSet) {
        if (tn.endsWith('.jpg') && !tn.endsWith('.part.jpg')) addFile(epFiles, pickThumb(tn));
      }
      let epWarmed = 0;
      for (let i = 0; i < epFiles.length; i += 4) {
        if (memBytes >= cap) break;
        const batch = epFiles.slice(i, i + 4);
        const todo = batch.filter((p) => !memFiles.has(p));
        if (todo.length) {
          while (jobs && jobs.streamingRecently()) await new Promise((r) => setTimeout(r, 15e3));
          await Promise.all(todo.map(memWarm));
          await new Promise((r) => setTimeout(r, 15));
        }
        for (const p of batch) if (memFiles.has(p)) epWarmed++;
      }
      if (!warmImgLogged || memFiles.size !== before) {
        warmImgLogged = true;
        console.log(`[images] ${memFiles.size} pictures in memory (${Math.round(memBytes / 1048576)} MB / ${Math.round(MEM_LIMIT / 1048576)} MB cap, incl. ${epWarmed} episode previews)`);
      }
    } finally {
      warmImgRunning = false;
      if (warmImgAgain) { warmImgAgain = false; warmImages(5e3); }
    }
  }, delay);
}

const EMOTES = path.join(PUBLIC, 'emotes');
const emoteMem = new Map();
function warmEmotes() {
  if (!fs.existsSync(EMOTES)) return;
  let bytes = 0;
  try {
    for (const name of fs.readdirSync(EMOTES)) {
      if (!SAFE_NAME.test(name)) continue;
      const full = path.join(EMOTES, name);
      const st = fs.statSync(full);
      if (!st.isFile() || st.size > 4 * 1024 * 1024) continue;
      const buf = fs.readFileSync(full);
      const etag = `W/"em-${st.size.toString(16)}-${Math.floor(st.mtimeMs).toString(16)}"`;
      emoteMem.set(name, { buf, etag, mtime: st.mtimeMs, type: typeOf(full) });
      bytes += buf.length;
    }
    if (emoteMem.size) console.log(`[emotes] ${emoteMem.size} local 7TV emotes in memory (${(bytes / 1048576).toFixed(1)} MB)`);
  } catch (e) { console.error(`[emotes] warm failed: ${e.message}`); }
}

// ---------------------------------------------------------------- start
async function main() {
  if (!(await ff.checkTools())) {
    console.error('\nffmpeg/ffprobe not found. Install it (in PowerShell):  winget install Gyan.FFmpeg\nthen close and reopen this window.\n');
    process.exit(1);
  }
  if (cfg.directOnly) {
    const override = cfg.directOnlyReason && cfg.directOnlyReason.startsWith('auto')
      ? ' (set "directOnly": false in config.json or pass --no-direct-only to override)'
      : '';
    console.log(`[mode] directOnly: on [${cfg.directOnlyReason || 'enabled'}]${override} — direct file playback and text subtitle processing only`);
  } else {
    const enc = await ff.detectEncoder();
    await ff.detectFilters();
    console.log(`[ffmpeg] video encoder for rare formats: ${enc || 'none found (rare formats will play at 1080p)'}`);
  }
  lib = new Library(cfg);
  jobs = new Jobs(cfg, lib);
  jobs.partyActive = () => !!(party && party.party);
  replacer = new Replacer(cfg, lib, jobs);
  jobs.replacer = replacer;
  if (!cfg.directOnly) {
    // Every new file is checked for damage before anything else uses it (lib/check.js)
    jobs.checks = new Checks(cfg, () => jobs.streamingRecently());
    arriving.checks = jobs.checks;
    jobs.checks.watch(lib, jobs, held);
  }
  styled = new Styled(cfg);
  jobs.styled = styled;
  dropped = new Dropped(cfg, lib, jobs);
  jobs.dropped = dropped;
  timing = new Timing(cfg, lib, jobs); // every subtitle compared with the voices, in the background
  replacer.recover();
  remote = new Remote(cfg, {
    handle, lib, profiles, encoder: () => ff.getEncoder(),
    hasPartyMediaKey: (k) => !!(party && party.byMediaKey(k)),
    onDropSession: (sid, liveSid) => {
      control.drop(sid);
      dropEventSession(sid);
      if (party) party.revokeSession(sid);
      if (liveSid && !(party && party.liveInUse(liveSid))) jobs.stopLive(liveSid);
    },
  });
  if (replacer.enabled) console.log(`[replace] on: MKVs that only need re-wrapping become MP4s (subtitles kept in a .mks beside them) and the MKV is deleted, once its subtitles are out`);
  party = new Party({
    lib, plan: planResponse, stopLive: (sid) => jobs.stopLive(sid), log: (line) => plog(`PARTY ${line}`),
    // apps on the home screen refresh their "Active Watch Party" row when one starts or ends
    onChange: () => emitEvent('party'),
    // invite links: the outside address when sharing is on, else this PC's home-network address
    links: (req) => {
      const host = String(req.headers.host || req.headers[':authority'] || '');
      const lanIp = (require('./lib/upnp').lanAddresses().find((x) => !x.virtual) || {}).address;
      const local = /^(localhost|127\.0\.0\.1|\[::1\])(:|$)/i.test(host);
      const b = remote.brief();
      return { outside: b.on && b.phase === 'on' ? b.link : null, lan: !local ? `http://${host}` : lanIp ? `http://${lanIp}:${cfg.port}` : host ? `http://${host}` : null };
    },
  });
  webp.streaming = () => jobs.streamingRecently();
  const triggerWebp = (delay = 60e3) => webp.warmLibrary(lib, {
    imagesDir: IMAGES, thumbsDir: THUMBS, thumbNameFor, delay,
    onPhase1Done: () => warmImages(500),
    onDone: () => warmImages(500),
  });
  lib.on('id-migrated', (oldId, newId) => { if (remote) remote.migrateProgress(oldId, newId); });
  lib.on('changed', pushLibrary);
  if (!cfg.directOnly) {
    lib.on('changed', () => warmThumbs());
    warmThumbs(3 * 60e3);
    lib.on('changed', () => { warmImages(60e3); triggerWebp(45e3); });
  } else {
    lib.on('changed', () => warmImages(60e3));
  }

  const server = http.createServer((req, res) => handle(req, res).catch((e) => { console.error(e); if (!res.headersSent) send(res, 500, { error: e.message }); }));
  server.on('connection', (sock) => sock.setNoDelay(true));
  server.keepAliveTimeout = 65e3;
  server.on('error', (e) => {
    if (e.code === 'EADDRINUSE') console.error(`\nPort ${cfg.port} is busy. Home Stream is probably already running (check the taskbar), or change "port" in config.json.\n`);
    else console.error(e);
    process.exit(1);
  });
  const pidFile = path.join(cfg.dataDir, 'server.pid');
  fs.writeFileSync(pidFile, String(process.pid));
  process.on('exit', () => { try { fs.unlinkSync(pidFile); } catch { /* */ } });
  server.listen(cfg.port, '0.0.0.0', () => {
    const ips = Object.values(os.networkInterfaces()).flat().filter((i) => i && i.family === 'IPv4' && !i.internal).map((i) => i.address);
    console.log(`\n  Home Stream is running. Open one of these on your iPhone (same Wi-Fi):`);
    for (const ip of ips) console.log(`    http://${ip}:${cfg.port}`);
    console.log(`  On this PC: http://localhost:${cfg.port}\n`);
    if (!tmdb.enabled()) console.log('  Tip: add a free TMDB API key to config.json to get posters and descriptions.\n');
  });
  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    console.log('\nStopping...');
    clips.stop();
    try { lib.flush(); } catch { /* */ }
    try { if (remote) remote.flush(); } catch { /* */ }
    const ended = jobs.stopAll();
    if (subfetch) subfetch.stop();
    if (dropped) dropped.stop();
    if (timing) timing.stop();
    ended.finally(() => process.exit(0));
  };
  process.on('SIGINT', stop); process.on('SIGTERM', stop);
  // Started by the Windows tray app (tools/tray): it asks for a clean stop on stdin, and if the tray app goes away
  // (its pipe closes) the server stops with it instead of running on with nothing to control it.
  if (process.env.HOMESTREAM_TRAY === '1') {
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (d) => { if (/\bstop\b/.test(d)) stop(); });
    process.stdin.on('end', stop);
    process.stdin.resume();
  }
  for (const d of cfg.mediaDirs) if (!fs.existsSync(d)) console.error(`  Media folder not found: ${d} (edit config.json)`);
  await jobs.ready;
  await lib.scan('startup');
  lib.watch();
  clips.start();
  warmEmotes();
  warmImages(2e3);
  triggerWebp(5e3);
  // Pre-warm Brotli static bundles asynchronously so the very first outside visitor never pays compression latency
  for (const rel of ['app.js', 'player-core.js', 'party-chat.js', 'top-actions.js', 'player.css', 'party-chat.css', 'style.css', 'focus.js', 'subs-core.js', 'subs.css', 'search-core.js', 'emotes.js', 'emotes.css', 'vendor/hls.min.js', 'party/room.js', 'party/room.css']) {
    const f = path.join(PUBLIC, rel);
    fs.promises.stat(f).then((st) => zippedFile(f, st, 'br')).catch(() => {});
  }
  // Sharing outside the home (off unless switched on in the Sharing screen)
  remote.start().catch((e) => console.error(`[sharing] ${e.message}`));
  // Optional online subtitle search (off by default unless fetchSubtitles: true in config.json)
  subfetch = new SubFetch(cfg, lib, jobs);
  subfetch.start();
  dropped.start(subfetch); // subtitle files you put beside a video yourself
  timing.start();
  setInterval(() => control.sample(jobs, ff.getEncoder()), 10000).unref();
}

main();
