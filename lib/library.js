'use strict';
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const parse = require('./parse');
const ff = require('./ffmpeg');
const tmdb = require('./tmdb');
const tvmaze = require('./tvmaze');
const { quietMs } = require('./arriving');
const state = require('./state');

const SETTLE_MS = 45 * 1000; // a file must be unchanged this long before we treat it as fully downloaded (5 s when qBittorrent uses .!qB)
const settleMs = () => Math.min(SETTLE_MS, quietMs());
// A file missing from a scan is forgotten only when it's still missing this much later: a folder being moved (Kong moving
// shows into Media\MCU) can be gone from its old place and not yet seen in its new one while a scan walks the folders,
// and forgetting the file then would delete its subtitles and lose its watch progress.
const GONE_GRACE_MS = 90 * 1000;
const MATCHER = 4; // bump when matching gets better, so titles that found nothing are looked up once more
// bump to undo merged shows once, so their releases are looked up again by a better matcher (3: DanMachi's seasons had
// all matched its spin-off Sword Oratoria and were merged into it; 4: same, with TMDB's real Japanese name for it)
const MERGE_GEN = 4;
const FILM_SECONDS = 60 * 60; // a "special" this long is a film released with the show
// bump to look up once more the titles that matched something longer than their own name (2: the Spider-Verse film
// had matched its making-of featurette "... - Creating the Ultimate Spider-Man Movie")
const RELOOK_GEN = 2;
const EXTRA_GEN = 1; // bump to ask TVmaze again for every show with gaps
// a name that says nothing: TMDB's "Episode 8" when it has no English name, or a release's "S01E08-Episode 8"
const GENERIC = /^(episode|special|ova|ep\.?)\s*\d+$/i;
const SKIP_DIRS = /^(\$recycle\.bin|system volume information|\.|@eadir|extras?|featurettes|behind the scenes|trailers?)/i;
const LOCAL_POSTERS = ['poster.jpg', 'poster.png', 'folder.jpg', 'folder.png', 'cover.jpg', 'cover.png'];
const LOCAL_BACKDROPS = ['fanart.jpg', 'backdrop.jpg', 'background.jpg', 'fanart.png'];

const norm = (s) => (s || '').toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const DAY = 864e5;

/** A special as long as a film, with a name of its own, is the show's film ("[Sokudo] DanMachi - S00E02 - Arrow of the
 *  Orion"): it goes under Movies and is looked up as a film, by its own name and with the show's name in front. */
function filmFromSpecial(parsed, probe, file, root) {
  if (file && root && parse.categoryDir(file, root) === 'show') return parsed;
  if (!parsed || parsed.type !== 'episode' || parsed.season !== 0 || !parsed.episodeTitle || !probe || !(probe.duration >= FILM_SECONDS)) return parsed;
  const title = parsed.episodeTitle;
  const alts = [parsed.title, ...(parsed.alts || [])].map((t) => `${t} ${title}`).slice(0, 3);
  return { type: 'movie', title, year: null, alts };
}
const COUR_GAP = 60 * DAY; // a break this long between two episodes of one TMDB season starts a new season of the show
const RECHECK = 3 * DAY; // TMDB season data that lacks some of the files' episodes is fetched again after this long

/** The TMDB seasons that are really there (a season listed with no episodes is only announced). */
function listedSeasons(item) {
  return new Set(((item.meta && item.meta.seasonsMeta) || []).filter((s) => s.episodes !== 0).map((s) => s.number));
}

/** Where a new run of episodes begins in a long TMDB season: the episode count before each episode that aired months
 *  after the one before it. Also the number of the last episode TMDB lists. */
function courStarts(episodes) {
  const nums = Object.keys(episodes || {}).map(Number).filter((n) => n > 0).sort((a, b) => a - b);
  const starts = [];
  for (let i = 1; i < nums.length; i++) {
    const a = Date.parse(episodes[nums[i - 1]].airDate); const b = Date.parse(episodes[nums[i]].airDate);
    if (a && b && b - a > COUR_GAP) starts.push(nums[i] - 1);
  }
  return { starts, last: nums.length ? nums[nums.length - 1] : 0 };
}

/** The episode number a file has in its season, reading a number counted from the show's start ("Dandadan - 13" in
 *  Season 2) from where the season starts. */
// an episode name for matching: "Mrs. Puff, You're Fired" = "Mrs Puff, You`re Fired"
const epNorm = (s) => (s || '').replace(/[♥♡❤]/g, ' heart ').toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f'`’.]/g, '').replace(/&/g, ' and ')
  .replace(/[^a-z0-9]+/g, ' ').trim();
// spaces and a leading "The" don't count: "Sponge Chovy" = "SpongeChovy", "Salty Sponge" = "The Salty Sponge"
const epKey = (s) => epNorm(s).replace(/^the /, '').replace(/ /g, '');
/** How alike two names are, 0..1 (shared letter pairs): "tea the threedome" and "tea at the treedome" are close. */
function similar(a, b) {
  if (a === b) return 1;
  const pairs = (s) => { const m = new Map(); const t = s.replace(/ /g, ''); for (let i = 0; i < t.length - 1; i++) { const p = t.slice(i, i + 2); m.set(p, (m.get(p) || 0) + 1); } return m; };
  const pa = pairs(a); const pb = pairs(b);
  let shared = 0; let na = 0; let nb = 0;
  for (const v of pa.values()) na += v;
  for (const v of pb.values()) nb += v;
  for (const [p, v] of pa) shared += Math.min(v, pb.get(p) || 0);
  return na + nb ? (2 * shared) / (na + nb) : 0;
}
const rawEpisode = (f) => f.parsed.absEpisode || f.parsed.episode;
function seasonSpan(files, start) {
  return Math.max(0, ...files.map((f) => (f.parsed.absolute && rawEpisode(f) > start ? rawEpisode(f) - start : f.parsed.episode)));
}

class Library extends EventEmitter {
  constructor(cfg) {
    super();
    this.cfg = cfg;
    this.clipsRoot = cfg.clipsDir && path.resolve(cfg.clipsDir).toLowerCase() + path.sep;
    this.ownDirs = new Set([cfg.dataDir, cfg.cacheDir, cfg.mediaMetaDir, path.resolve(__dirname, '..')].filter(Boolean).map((p) => path.resolve(p).toLowerCase()));
    this.titleIndexes = new Map(); // show key -> its TMDB episodes by name (episodesByTitle)
    this.dbPath = path.join(cfg.dataDir, 'library.json');
    this.progressPath = path.join(cfg.dataDir, 'progress.json');
    this.mediaMetaPath = cfg.mediaMetaFile || null;
    this.db = state.read(this.dbPath, null) || { version: 1, files: {}, items: {}, overrides: {} };
    // An older server may have scanned this folder. Do not wait for the missing-file grace period.
    if (this.clipsRoot) {
      for (const [id, file] of Object.entries(this.db.files)) {
        if (file.path && path.resolve(file.path).toLowerCase().startsWith(this.clipsRoot)) delete this.db.files[id];
      }
    }
    this.db.overrides = this.db.overrides || {};
    this.db.moved = this.db.moved || {}; // old file id -> new id, after an MKV was replaced by an MP4
    this.db.aliases = this.db.aliases || {}; // item key -> the key of the show it was merged into (same TMDB show)
    this.progress = state.read(this.progressPath, {});
    this._mediaMetaDirty = false;
    this._mediaMetaDeleted = new Set();
    this.mediaMetaTimer = null;
    this._syncMediaMetaOnLoad();
    this.hidden = new Set(); // paths the scanner must skip (an MKV waiting to be deleted after its MP4 took over)
    this.status = { scanning: false, lastScan: null, lastError: null, metadata: tmdb.enabled() ? 'tmdb' : 'off', watching: [] };
    this.scanning = false;
    this.pending = false;
    this.saveTimer = null;
    this.progressTimer = null;
    this._saveChain = Promise.resolve();
    this._flushed = false;
    this._metaPromise = null;
    this._metaAgain = false;
    this.version = 1;
    this.progressVersion = 1;
    this._filesByItem = null;
    this._movedFrom = null;
    this._progressItems = null;
    this.lastMetaCheck = 0;
  }

  invalidateIndex() {
    this._filesByItem = null;
    this._progressItems = null;
    this.version += 1;
  }

  // ---------- persistence ----------
  _loadMediaMeta() {
    const out = { version: 1, items: {}, aliases: {} };
    const seen = new Set();
    const files = [this.mediaMetaPath, ...this.cfg.mediaDirs.map((d) => path.join(d, '.homestream', 'metadata.json'))].filter(Boolean);
    for (const f of files) {
      const k = this.pathKey(f);
      if (seen.has(k)) continue;
      seen.add(k);
      let data = null;
      try { data = JSON.parse(fs.readFileSync(f, 'utf8')); } catch { /* */ }
      if (!data || typeof data !== 'object') continue;
      if (data.items && typeof data.items === 'object') Object.assign(out.items, data.items);
      if (data.aliases && typeof data.aliases === 'object') Object.assign(out.aliases, data.aliases);
    }
    return out;
  }
  _packItemMeta(it) {
    return {
      key: it.key, type: it.type, title: it.title, year: it.year || null,
      meta: it.meta || null, metaStatus: it.metaStatus || 'pending', metaAt: it.metaAt || 0,
      matcher: it.matcher || undefined, seasons: it.seasons || {}, seasonsAt: it.seasonsAt || undefined,
      films: it.films || undefined, extra: it.extra || undefined,
    };
  }
  _syncMediaMetaOnLoad() {
    // Load portable metadata.json transiently on startup, then let GC reclaim it (avoiding a permanent duplicate in RAM).
    const meta = this._loadMediaMeta();
    if (!Object.keys(this.db.aliases).length && Object.keys(meta.aliases).length) {
      Object.assign(this.db.aliases, meta.aliases);
    }
    for (const [k, it] of Object.entries(this.db.items)) {
      if (it && it.metaStatus !== 'ok' && Object.hasOwn(meta.items, k) && meta.items[k].metaStatus === 'ok') {
        Object.assign(it, this._packItemMeta(meta.items[k]));
      }
    }
    // Ensure existing library metadata is persisted inside the media folder (.homestream/metadata.json).
    let needsWrite = !!(this.mediaMetaPath && Object.keys(this.db.items).length && !fs.existsSync(this.mediaMetaPath));
    for (const [k, it] of Object.entries(this.db.items)) {
      if (!it || it.metaStatus !== 'ok') continue;
      const saved = meta.items[k];
      if (!saved || (it.metaAt || 0) > (saved.metaAt || 0) || Object.keys(it.seasons || {}).length > Object.keys(saved.seasons || {}).length) {
        needsWrite = true;
        break;
      }
    }
    if (needsWrite) this.saveMediaMeta();
  }
  async _loadMediaMetaAsync() {
    const out = { version: 1, items: {}, aliases: {} };
    const seen = new Set();
    const files = [this.mediaMetaPath, ...this.cfg.mediaDirs.map((d) => path.join(d, '.homestream', 'metadata.json'))].filter(Boolean);
    for (const f of files) {
      const k = this.pathKey(f);
      if (seen.has(k)) continue;
      seen.add(k);
      let data = null;
      try { data = JSON.parse(await fsp.readFile(f, 'utf8')); } catch { /* */ }
      if (!data || typeof data !== 'object') continue;
      if (data.items && typeof data.items === 'object') Object.assign(out.items, data.items);
      if (data.aliases && typeof data.aliases === 'object') Object.assign(out.aliases, data.aliases);
    }
    return out;
  }
  _buildMediaMetaSnapshot(base = null) {
    const out = base || this._loadMediaMeta();
    for (const k of this._mediaMetaDeleted) delete out.items[k];
    this._mediaMetaDeleted.clear();
    for (const [k, it] of Object.entries(this.db.items)) {
      if (it && (it.metaStatus === 'ok' || it.metaStatus === 'none')) out.items[k] = this._packItemMeta(it);
    }
    Object.assign(out.aliases, this.db.aliases);
    return out;
  }
  saveMediaMeta() {
    if (!this.mediaMetaPath) return;
    this._mediaMetaDirty = true;
    clearTimeout(this.mediaMetaTimer);
    this.mediaMetaTimer = setTimeout(() => {
      if (!this._mediaMetaDirty || this._flushed) return;
      this._mediaMetaDirty = false;
      this._saveChain = this._saveChain.then(async () => {
        if (this._flushed) return;
        await fsp.mkdir(path.dirname(this.mediaMetaPath), { recursive: true }).catch(() => {});
        const base = await this._loadMediaMetaAsync();
        if (this._flushed) return;
        await state.writeAsync(this.mediaMetaPath, JSON.stringify(this._buildMediaMetaSnapshot(base)), { copy: false, cancelled: () => this._flushed });
      }).catch((e) => console.error(`[library] save ${path.basename(this.mediaMetaPath)}: ${e.message}`));
    }, 1000);
  }
  _queueWrite(file, data) {
    this._saveChain = this._saveChain.then(() => {
      if (this._flushed) return;
      return state.writeAsync(file, JSON.stringify(data), { cancelled: () => this._flushed });
    }).catch((e) => console.error(`[library] save ${path.basename(file)}: ${e.message}`));
  }
  save() {
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => this._queueWrite(this.dbPath, this.db), 1000);
  }
  saveProgress() {
    clearTimeout(this.progressTimer);
    this.progressTimer = setTimeout(() => this._queueWrite(this.progressPath, this.progress), 1000);
  }
  flush() {
    this._flushed = true;
    clearTimeout(this.saveTimer); clearTimeout(this.progressTimer); clearTimeout(this.mediaMetaTimer);
    try { state.write(this.dbPath, JSON.stringify(this.db)); } catch (e) { console.error(`[library] flush db: ${e.message}`); }
    try { state.write(this.progressPath, JSON.stringify(this.progress)); } catch (e) { console.error(`[library] flush progress: ${e.message}`); }
    if (this.mediaMetaPath && this._mediaMetaDirty) {
      try { fs.mkdirSync(path.dirname(this.mediaMetaPath), { recursive: true }); state.write(this.mediaMetaPath, JSON.stringify(this._buildMediaMetaSnapshot()), { copy: false }); this._mediaMetaDirty = false; } catch (e) { console.error(`[library] flush mediaMeta: ${e.message}`); }
    }
  }

  fileId(full) {
    const key = process.platform === 'win32' ? full.toLowerCase() : full;
    return crypto.createHash('sha1').update(key).digest('hex').slice(0, 16);
  }
  /** Portable file key relative to its media root, so thumbnails in <mediaRoot>/.homestream/thumbs survive drive moves. */
  relFileId(f) {
    if (!f || !f.path) return null;
    const rel = f.root ? path.relative(f.root, f.path) : f.path;
    const key = (process.platform === 'win32' ? rel.toLowerCase() : rel).replace(/\\/g, '/');
    return crypto.createHash('sha1').update(key).digest('hex').slice(0, 16);
  }
  pathKey(p) { return process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p); }
  hide(p) { this.hidden.add(this.pathKey(p)); }
  unhide(p) { this.hidden.delete(this.pathKey(p)); }

  itemKeyFor(parsed, plain = false) {
    const show = parsed.type === 'episode';
    const base = `${show ? 'show' : 'movie'}:${norm(parsed.title)}`;
    const key = show ? (parsed.year ? `${base}:${parsed.year}` : base) : `${base}:${parsed.year || ''}`;
    if (plain) return key;
    if (this.db.aliases[key]) return this.db.aliases[key];
    // "The Office (2005)" joins the show already in the library as plain "The Office" when that is the 2005 one. Only a
    // different year (a remake) starts a show of its own.
    if (show && parsed.year) {
      const known = this.db.aliases[base] || base;
      const item = (this.db.items || {})[known];
      if (item && item.meta && item.meta.year && Math.abs(item.meta.year - parsed.year) <= 1) return known;
    }
    return key;
  }

  /** What a file is, from its name and folders, with any fixed match applied. */
  parsedFor(id, file, root, probe) {
    const parsed = filmFromSpecial(parse.parseMediaPath(file, root), probe, file, root);
    const ov = this.db.overrides[id];
    return ov ? { ...parsed, fileTitle: parsed.title, ...ov } : parsed; // fileTitle: search still finds the file's own name
  }

  /** Read an unchanged file's name again, so improvements to name reading reach files added before them. */
  refreshParse(rec) {
    const parsed = this.parsedFor(rec.id, rec.path, rec.root, rec.probe);
    const old = rec.parsed || {};
    // keep an episode number renumber() moved while the file's own number is the same
    if (old.absEpisode && parsed.absolute && parsed.season === old.season && parsed.episode === old.absEpisode) {
      parsed.episode = old.episode; parsed.absEpisode = old.absEpisode;
    }
    const key = this.itemKeyFor(parsed);
    if (key === rec.itemKey && JSON.stringify(parsed) === JSON.stringify(old)) return false;
    rec.parsed = parsed; rec.itemKey = key;
    return true;
  }

  // ---------- scanning ----------
  async walk(dir, out, depth = 0) {
    if (this.clipsRoot && (path.resolve(dir).toLowerCase() + path.sep).startsWith(this.clipsRoot)) return;
    // never index Home Stream's own folders (its copies end in .mp4), even if they sit inside a media folder
    if (this.ownDirs.has(path.resolve(dir).toLowerCase())) return;
    let entries;
    try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch { return; }
    const names = new Set(entries.map((e) => e.name.toLowerCase()));
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (depth > 8 || SKIP_DIRS.test(e.name)) continue;
        await this.walk(full, out, depth + 1);
      } else if (e.isFile() && parse.isVideo(e.name) && !parse.isPartialOutput(e.name) && !this.hidden.has(this.pathKey(full))) {
        try {
          const st = await fsp.stat(full);
          // "<name>.mks" beside a video holds its subtitles (kept there when an MKV was replaced by an MP4)
          const mksName = `${path.basename(e.name, path.extname(e.name))}.mks`;
          let mks = null;
          if (names.has(mksName.toLowerCase())) { try { const ms = await fsp.stat(path.join(dir, mksName)); mks = { path: path.join(dir, mksName), mtimeMs: Math.floor(ms.mtimeMs) }; } catch { /* */ } }
          out.push({ path: full, size: st.size, mtimeMs: Math.floor(st.mtimeMs), mks });
        } catch { /* vanished */ }
      }
    }
  }

  localArt(file) {
    const dir = path.dirname(file);
    const same = (a, b) => (process.platform === 'win32' ? path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase() : path.resolve(a) === path.resolve(b));
    const isRoot = (d) => this.cfg.mediaDirs.some((r) => same(r, d));
    const isCat = (d) => parse.CATEGORY_DIR.test(path.basename(d).trim());
    // Filename-specific art beside the video works in both root and subfolders.
    const base = path.join(dir, path.basename(file, path.extname(file)));
    const findStem = (suffixes) => suffixes.map((s) => base + s).find((p) => fs.existsSync(p)) || null;
    const stemPoster = findStem(['-poster.jpg', '-poster.png', '.jpg']);
    const stemBackdrop = findStem(['-fanart.jpg', '-backdrop.jpg']);
    if (isRoot(dir) || isCat(dir)) return { poster: stemPoster, backdrop: stemBackdrop };
    const parent = path.dirname(dir);
    const dirs = [dir];
    if (!same(parent, dir) && !isRoot(parent) && !isCat(parent)) dirs.push(parent);
    const find = (names) => {
      for (const d of dirs) for (const n of names) { const p = path.join(d, n); if (fs.existsSync(p)) return p; }
      return null;
    };
    return { poster: stemPoster || find(LOCAL_POSTERS), backdrop: stemBackdrop || find(LOCAL_BACKDROPS) };
  }

  async scan(reason = 'manual') {
    if (this.scanning) { this.pending = true; return; }
    this.scanning = true; this.status.scanning = true;
    let changed = false; let unsettled = false; let recheck = false;
    const fullPass = reason === 'startup' || reason === 'manual';
    const touchedIds = new Set();
    try {
      const seen = new Set();
      const okRoots = [];
      const toProbe = [];
      const settle = settleMs();
      for (const root of this.cfg.mediaDirs) {
        if (!fs.existsSync(root)) { this.status.lastError = `Media folder not found: ${root}`; continue; }
        okRoots.push(path.resolve(root));
        const files = [];
        await this.walk(root, files);
        for (const f of files) {
          const id = this.fileId(f.path);
          if (parse.isSample(f.path, f.size)) continue;
          seen.add(id);
          const prev = this.db.files[id];
          if (prev && prev.missingSince) { delete prev.missingSince; changed = true; }
          const sameSidecar = ((prev && prev.sidecar && prev.sidecar.mtimeMs) || null) === ((f.mks && f.mks.mtimeMs) || null);
          if (prev && prev.size === f.size && prev.mtimeMs === f.mtimeMs && sameSidecar && (prev.probe || prev.failures >= 3)) {
            if (fullPass && prev.probe && this.refreshParse(prev)) changed = true;
            continue;
          }
          if (Date.now() - f.mtimeMs < settle) { unsettled = true; continue; }
          toProbe.push({ ...f, id, root, prev });
        }
      }

      // A folder that's still in the settings but can't be reached (unplugged drive): keep its files.
      const offline = (f) => this.cfg.mediaDirs.some((d) => this.pathKey(d) === this.pathKey(f.root)) && !okRoots.some((d) => this.pathKey(d) === this.pathKey(f.root));
      // Files that were moved or had their folder renamed (same name, size and date as a file that's gone)
      // keep their place: progress, fixed match, "added" date, subtitles and iPhone copy.
      const moveKey = (p, size, mtimeMs) => `${path.basename(p).toLowerCase()}|${size}|${mtimeMs}`;
      // Only check disk for existing files whose basename+size+mtime actually matches a newly discovered file.
      const wantMoveKeys = new Set();
      for (const j of toProbe) if (!j.prev) wantMoveKeys.add(moveKey(j.path, j.size, j.mtimeMs));
      const gone = new Map();
      if (wantMoveKeys.size) {
        for (const f of Object.values(this.db.files)) {
          if (!f.probe || offline(f)) continue;
          const mk = moveKey(f.path, f.size, f.mtimeMs);
          if (!wantMoveKeys.has(mk)) continue;
          if (!seen.has(f.id) || !fs.existsSync(f.path)) gone.set(mk, f);
        }
      }
      for (const job of toProbe) {
        const old = !job.prev && gone.get(moveKey(job.path, job.size, job.mtimeMs));
        if (old && !fs.existsSync(old.path)) { job.movedFrom = old; gone.delete(moveKey(job.path, job.size, job.mtimeMs)); }
      }

      // Probe new/changed files, two at a time.
      const worker = async () => {
        for (let job = toProbe.shift(); job; job = toProbe.shift()) {
          const old = job.movedFrom;
          let probe = old ? old.probe : null; let failures = old ? 0 : (job.prev && job.prev.failures) || 0;
          if (!old) {
            try {
              probe = await ff.probe(job.path);
              if (!probe.video) { probe = null; failures = 99; }
            } catch (e) {
              if (!fs.existsSync(job.path)) continue; // deleted or replaced while we were looking
              failures += 1;
              if (failures < 3) unsettled = true; // maybe still being written; try again later
            }
          }
          let sidecar = null;
          if (probe && job.mks) {
            try { sidecar = { path: job.mks.path, mtimeMs: job.mks.mtimeMs, subtitles: await ff.probeSubs(job.mks.path) }; }
            catch (e) { console.error(`[library] can't read subtitles in ${path.basename(job.mks.path)}: ${e.message}`); }
          }
          const before = job.prev || old;
          const parsed = filmFromSpecial(parse.parseMediaPath(job.path, job.root), probe, job.path, job.root);
          const ov = this.db.overrides[job.id] || (old && this.db.overrides[old.id]);
          const rec = {
            id: job.id, path: job.path, root: job.root, size: job.size, mtimeMs: job.mtimeMs,
            addedAt: (before && before.addedAt) || Date.now(), lastPlayed: (before && before.lastPlayed) || undefined,
            parsed: ov ? { ...parsed, fileTitle: parsed.title, ...ov } : parsed, probe, failures, art: this.localArt(job.path), sidecar,
            replacedFrom: (before && before.replacedFrom) || undefined,
          };
          rec.itemKey = this.itemKeyFor(rec.parsed);
          if (job.prev && probe) this.emit('file-changed', rec);
          this.db.files[job.id] = rec;
          if (probe) touchedIds.add(job.id);
          changed = true;
          if (old) {
            delete this.db.files[old.id];
            this.migrateIds(old.id, job.id);
            this.emit('file-moved', old, rec);
            this.emit('file-removed', old);
            console.log(`[library] moved: ${path.basename(job.path)}`);
          } else if (probe) console.log(`[library] ${job.prev ? 'updated' : 'added'}: ${path.basename(job.path)}`);
        }
      };
      await Promise.all([worker(), worker()]);

      // Forget files that disappeared, and files in folders no longer in the settings
      // (but not when their whole drive/folder is just offline).
      for (const [id, f] of Object.entries(this.db.files)) {
        if (seen.has(id) || offline(f)) continue;
        if (!f.missingSince) { f.missingSince = Date.now(); changed = true; }
        if (Date.now() - f.missingSince < GONE_GRACE_MS) { recheck = true; continue; } // see GONE_GRACE_MS
        delete this.db.files[id];
        changed = true;
        this.emit('file-removed', f);
        console.log(`[library] removed: ${path.basename(f.path)}`);
      }

      if (changed) this.rebuildItems();
      this.status.lastScan = Date.now();
      if (okRoots.length) this.status.lastError = null;
    } catch (e) {
      this.status.lastError = e.message;
      console.error('[library] scan failed:', e);
    } finally {
      this.scanning = false; this.status.scanning = false;
    }
    if (changed) { this.invalidateIndex(); this.save(); this.saveMediaMeta(); this.emit('changed'); }
    if (changed || fullPass || reason === 'timer' || Date.now() - this.lastMetaCheck > 10 * 60e3) {
      this.lastMetaCheck = Date.now();
      await this.fetchMetadata();
    }
    const readyList = (fullPass || reason === 'timer') ? Object.values(this.db.files) : [...touchedIds].map((id) => this.db.files[id]).filter(Boolean);
    for (const f of readyList) {
      if (!f.probe || this.db.files[f.id] !== f) continue; // replaced or removed while we paused
      this.emit('file-ready', f);
      await new Promise(setImmediate); // let Home Stream answer between files (slow on a busy drive)
    }
    if (unsettled) { clearTimeout(this.settleTimer); this.settleTimer = setTimeout(() => this.scan('settle'), settleMs() + Math.min(5000, settleMs())); }
    if (recheck) { clearTimeout(this.goneTimer); this.goneTimer = setTimeout(() => this.scan('missing'), GONE_GRACE_MS + 5000); }
    if (this.pending) { this.pending = false; setImmediate(() => this.scan('pending')); }
  }

  rebuildItems() {
    const keys = new Set();
    let diskMeta = null;
    for (const f of Object.values(this.db.files)) {
      if (!f.probe) continue;
      keys.add(f.itemKey);
      if (!this.db.items[f.itemKey]) {
        if (!diskMeta) diskMeta = this._loadMediaMeta();
        const cached = Object.hasOwn(diskMeta.items, f.itemKey) && !this._mediaMetaDeleted.has(f.itemKey) ? diskMeta.items[f.itemKey] : null;
        this.db.items[f.itemKey] = cached ? this._packItemMeta(cached) : {
          key: f.itemKey, type: f.parsed.type === 'episode' ? 'show' : 'movie',
          title: f.parsed.title, year: f.parsed.year || null, meta: null, metaStatus: 'pending', seasons: {},
        };
      }
    }
    for (const k of Object.keys(this.db.items)) if (!keys.has(k)) delete this.db.items[k];
    this.invalidateIndex();
  }

  async fetchMetadata() {
    if (!tmdb.enabled()) return;
    if (this._metaPromise) { this._metaAgain = true; return this._metaPromise; }
    const run = async () => {
      do {
        this._metaAgain = false;
        let changed = this.unmergeOld();
        if (this.relookLonger()) changed = true;
        await this.fetchItems();
        if (this.mergeShows()) { changed = true; this.invalidateIndex(); await this.fetchItems(); } // the merged show may need a season it didn't have
        if (this.renumber()) changed = true;
        if (changed) { this.invalidateIndex(); this.save(); this.saveMediaMeta(); this.emit('changed'); }
      } while (this._metaAgain);
    };
    this._metaPromise = run().finally(() => { this._metaPromise = null; });
    return this._metaPromise;
  }

  /** An anime release: saved under an "Anime" folder, or named the fansub way ("[Judas] Koe no Katachi ..."). */
  looksAnime(key) {
    return this.filesFor(key).some((f) => {
      const parts = f.path.split(/[\\/]/);
      return parts.slice(0, -1).some((d) => /^anime\b/i.test(d)) || /^\[[^\]]+\]/.test(parts[parts.length - 1]);
    });
  }

  /** Every name search finds an item by besides the one shown: its files' own titles, their folders', and TMDB's. */
  searchNames(item, files = this.filesFor(item.key)) {
    const m = item.meta || {};
    const names = files.flatMap((f) => [f.parsed.fileTitle || f.parsed.title, ...(f.parsed.alts || [])]);
    return [...new Set([...names, ...(m.names || [])])].filter((n) => n && n !== (m.title || item.title));
  }

  /** Other names for an item from its files' folders ("My Dress-Up Darling" for "KiseKoi"). */
  altsFor(key) {
    return [...new Set(this.filesFor(key).flatMap((f) => f.parsed.alts || []))].slice(0, 3);
  }

  async fetchItems() {
    let changed = false;
    for (const item of Object.values(this.db.items)) {
      try {
        const newest = Math.max(0, ...this.filesFor(item.key).map((f) => f.addedAt || 0));
        const retry = item.metaStatus === 'none' && (item.matcher !== MATCHER || newest > (item.metaAt || 0));
        if (item.metaStatus === 'pending' || retry || (item.metaStatus === 'error' && Date.now() - (item.metaAt || 0) > 3600e3)) {
          const alts = this.altsFor(item.key);
          const picked = this.filesFor(item.key).map((f) => f.parsed.tmdbId).find(Boolean); // chosen by hand ("Wrong title?")
          item.meta = picked ? await tmdb.byId(item.type, picked, item.year) : await tmdb.lookup(item.type, item.title, item.year, alts, this.looksAnime(item.key));
          item.metaStatus = item.meta ? 'ok' : 'none';
          item.metaAt = Date.now();
          item.matcher = MATCHER;
          item.seasons = {};
          item.extra = null;
          changed = true;
          console.log(`[metadata] ${item.title}${item.year ? ` (${item.year})` : ''}${alts.length ? ` (also tried ${alts.map((a) => `"${a}"`).join(', ')})` : ''}: ${item.meta ? `matched "${item.meta.title}"` : 'no match'}`);
        }
        if (item.meta && item.meta.tmdbId && (item.meta.anime === undefined || item.meta.originalLanguage === undefined || item.meta.names === undefined)) {
          try { Object.assign(item.meta, await tmdb.fetchOrigin(item.type, item.meta.tmdbId)); changed = true; }
          catch (e) { console.error(`[metadata] ${item.title}: ${e.message}`); if (/401/.test(e.message)) break; } // else asked again after the next scan
        }
        // Bounded periodic retry for missing posters by existing TMDB ID without touching metadata.
        if (item.meta && item.meta.tmdbId) {
          const posterPath = item.meta.poster ? path.join(this.cfg.imagesDir || path.join(this.cfg.dataDir, 'images'), item.meta.poster) : null;
          const hasPoster = !!(posterPath && fs.existsSync(posterPath));
          const hasLocalPoster = this.filesFor(item.key).some((f) => f.art && f.art.poster);
          if (!hasPoster && !hasLocalPoster) {
            if (newest > (item.artRetryAt || 0)) item.artRetryCount = 0;
            const tries = item.artRetryCount || 0;
            const delays = [3600e3, 6 * 3600e3, DAY, 3 * DAY, 7 * DAY];
            const wait = tries === 0 ? 0 : delays[Math.min(tries - 1, delays.length - 1)];
            if (tries < delays.length && Date.now() - (item.artRetryAt || 0) >= wait) {
              item.artRetryAt = Date.now();
              item.artRetryCount = tries + 1;
              try {
                const art = await tmdb.fetchArtwork(item.type, item.meta.tmdbId);
                if (art.poster) { item.meta.poster = art.poster; item.artRetryCount = 0; }
                if (!item.meta.backdrop && art.backdrop) item.meta.backdrop = art.backdrop;
                if (!item.meta.logo && art.logo) item.meta.logo = art.logo;
                changed = true;
              } catch (e) {
                console.error(`[metadata] artwork retry ${item.title}: ${e.message}`);
                if (/401/.test(e.message)) break;
              }
            }
          }
        }
        if (item.type === 'show' && item.meta) {
          const files = this.filesFor(item.key);
          const have = new Set(files.map((f) => f.parsed.season));
          // TMDB's seasons and their episode counts: to place absolute episode numbers (see renumber), and asked again
          // now and then while the files have a season TMDB doesn't list (it may have been added since)
          const listed = listedSeasons(item);
          const counts = item.meta.seasonsMeta && !item.meta.seasonsMeta.some((x) => x.episodes === undefined);
          const unlisted = [...have].some((s) => s > 0 && !listed.has(s));
          const wantCounts = !counts && (unlisted || files.some((f) => f.parsed.absolute && f.parsed.season > 1));
          const hasNewFiles = newest > (item.seasonsAt || 0);
          const needsCounts = wantCounts || (unlisted && (!item.seasonsAt || hasNewFiles));
          if (needsCounts && Date.now() - (item.seasonsAt || 0) > (wantCounts ? 3600e3 : RECHECK)) {
            item.seasonsAt = Date.now();
            try { item.meta.seasonsMeta = await tmdb.seasonCounts(item.meta.tmdbId); changed = true; }
            catch (e) { console.error(`[metadata] ${item.title}: ${e.message}`); }
          }
          for (const s of this.seasonsToFetch(item, files)) {
            const cached = item.seasons[s];
            if (cached) {
              if (!this.lacksEpisodes(item, files, s)) continue;
              // Never re-call TMDB for already-checked media unless new files arrived (or a recently airing episode <14d old).
              const recentlyAdded = Date.now() - newest < 14 * DAY;
              if (!cached.failed && newest <= (cached.at || 0) && !recentlyAdded) continue;
              if (Date.now() - (cached.at || 0) < (cached.failed ? 3600e3 : RECHECK)) continue;
            }
            try { item.seasons[s] = { ...(await tmdb.season(item.meta.tmdbId, s)), at: Date.now() }; }
            catch (e) {
              item.seasons[s] = { ...(cached || { name: s === 0 ? 'Specials' : `Season ${s}`, episodes: {} }), at: Date.now() };
              // TMDB doesn't have this season (404): that is its answer. No answer (internet down, TMDB busy): asked again in an hour.
              if (/^TMDB 404/.test(e.message)) delete item.seasons[s].failed; else item.seasons[s].failed = true;
            }
            changed = true;
          }
          if (await this.restoreSeasonPictures(item, files)) changed = true;
          if (await this.fillGaps(item, files)) changed = true;
        }
      } catch (e) {
        item.metaStatus = 'error'; item.metaAt = Date.now();
        this.status.lastError = e.message;
        console.error(`[metadata] ${item.title}: ${e.message}`);
        if (/401/.test(e.message)) break;
      }
      if (changed) { this.version += 1; this.save(); this.saveMediaMeta(); this.emit('changed'); changed = false; }
    }
  }

  /** Download season posters and episode stills again when their files are gone (the media folder was moved without its
   *  .homestream folder). A picture TMDB doesn't have is asked for again after a day; no answer, after an hour. */
  async restoreSeasonPictures(item, files) {
    if (Date.now() < (this.picturesRetryAt || 0)) return false;
    const dir = this.cfg.imagesDir || path.join(this.cfg.dataDir, 'images');
    const tried = this.picturesTried || (this.picturesTried = new Map());
    const names = Object.values(item.seasons || {}).flatMap((s) => [s.poster, ...Object.values(s.episodes || {}).map((e) => e.still)]);
    const missing = names.filter((n) => n && Date.now() - (tried.get(n) || 0) > DAY && !fs.existsSync(path.join(dir, n)));
    // An unplugged media drive takes its pictures along: leave them be until it's back.
    if (!missing.length || !files.some((f) => fs.existsSync(f.path))) return false;
    let restored = 0;
    try {
      for (const n of missing) {
        if (await tmdb.restoreImage(n)) restored++; else tried.set(n, Date.now());
      }
    } catch (e) {
      this.picturesRetryAt = Date.now() + 3600e3;
      console.error(`[metadata] ${item.title}: could not restore pictures: ${e.message}`);
    }
    if (restored) console.log(`[metadata] ${item.meta.title}: restored ${restored} missing season picture${restored === 1 ? '' : 's'}`);
    return restored > 0;
  }

  /** What an episode shows: TMDB's name, description, picture and date, with gaps filled from the file's own title
   *  and from TVmaze (see fillGaps). `still` is null when only a frame of the video can stand in. */
  episodeText(item, plan, f) {
    const sn = f.parsed.season;
    const named = this.episodesByTitle(item, plan, f);
    if (named) {
      const [first] = named;
      const overview = named.map((e) => e.overview).filter(Boolean).join('\n\n');
      return {
        title: named.map((e) => e.name).join(' / '),
        overview: overview || (named.length === 1 && (this.extraEpisode(item, f, first) || {}).summary) || '',
        still: first.still || null, airDate: first.airDate || null, em: first,
      };
    }
    const em = this.episodeMeta(item, plan, sn, f.parsed.episode) || {};
    const xe = this.extraEpisode(item, f, em) || {};
    const title = [em.name, f.parsed.episodeTitle, xe.name].find((t) => t && !GENERIC.test(t.trim()))
      || em.name || `${sn === 0 ? 'Special' : 'Episode'} ${f.parsed.episode}`;
    return { title, overview: em.overview || xe.summary || '', still: em.still || null, airDate: em.airDate || xe.airdate || null, em };
  }

  /** TMDB's episodes named in a file's own title, from any season: releases that number episodes their own way
   *  (SpongeBob from Amazon: "S10E02 Squirrel Record" is TMDB's S8E42) or hold two or three segments in one file
   *  ("S02E11E12 Wormy - Patty Hype", "S14E04.Blood Is Thicker Than Grease-Don't Make Me Laugh"). Null when the file
   *  has no title or any part of it isn't a TMDB episode name (the numbers are used then). */
  episodesByTitle(item, plan, f) {
    let title = f.parsed.episodeTitle;
    if (!title || f.parsed.season === 0 || !item.seasons || GENERIC.test(title.trim())) return null;
    title = title.replace(/^(?:e\d+\s*)+/i, '').trim(); // "S01E01-E02-E03 Help Wanted - ..." leaves "E03 " in front
    const all = this.titleIndex(item);
    if (!all.length || !title) return null;
    const home = (plan[f.parsed.season] || { season: f.parsed.season }).season;
    const near = (a, b) => Math.abs(a.season - home) - Math.abs(b.season - home);
    const exact = (text) => {
      for (const t of [text, text.replace(/\s*\(?\b(?:part|pt)\.?\s*\d+\)?\s*$/i, '')]) { // "Kreepaway Kamp Part 1"
        const k = epKey(t);
        const hit = k.length >= 2 && all.filter((e) => e.k === k).sort(near)[0];
        if (hit) return hit;
      }
      return null;
    };
    // a close spelling ("Tea The Threedome" for "Tea at the Treedome"), of about the same length
    const close = (text) => {
      const n = epNorm(text);
      if (n.length < 6) return null;
      let best = null; let bestScore = 0; let second = 0;
      for (const e of all) {
        if (Math.min(n.length, e.n.length) / Math.max(n.length, e.n.length) < 0.8) continue;
        const sc = similar(n, e.n);
        if (sc > bestScore || (sc === bestScore && best && near(e, best) < 0)) { second = Math.max(second, bestScore); best = e; bestScore = sc; }
        else if (sc > second) second = sc;
      }
      return bestScore >= 0.82 && bestScore - second >= 0.05 ? best : null;
    };
    const find = (text) => exact(text) || close(text);
    const whole = exact(title);
    if (whole) return [whole];
    const parts = this.titleParts(title, find);
    if (parts) return parts;
    const near1 = close(title);
    return near1 ? [near1] : null;
  }

  /** A file title split into TMDB episode names ("Wormy - Patty Hype", "Mooned-Hysterical History"), or null. */
  titleParts(title, find) {
    const found = [];
    for (const part of title.split(/\s+-\s+|\s*\/\s*/)) {
      const one = find(part);
      if (one) { found.push(one); continue; }
      // two names joined by a bare hyphen ("Reef Blower-Tea The Threedome"), though names have hyphens too ("Mid-Life")
      let pair = null;
      for (const m of part.matchAll(/-/g)) {
        const a = find(part.slice(0, m.index)); const b = a && find(part.slice(m.index + 1));
        if (a && b) { pair = [a, b]; break; }
      }
      if (!pair) return null;
      found.push(...pair);
    }
    return found.length > 1 ? found : null;
  }

  /** Every regular TMDB episode of a show with its name for matching, kept until the show's seasons change. */
  titleIndex(item) {
    const seasons = item.seasons || {};
    const sig = Object.entries(seasons).map(([k, v]) => `${k}:${v.at || 0}`).join(',');
    const cached = this.titleIndexes.get(item.key);
    if (cached && cached.sig === sig) return cached.list;
    const list = [];
    for (const [k, v] of Object.entries(seasons)) {
      const season = Number(k);
      if (!(season > 0)) continue;
      for (const [num, e] of Object.entries((v && v.episodes) || {})) {
        if (e && e.name && !GENERIC.test(e.name.trim())) list.push({ ...e, season, number: Number(num), n: epNorm(e.name), k: epKey(e.name) });
      }
    }
    this.titleIndexes.set(item.key, { sig, list });
    return list;
  }

  /** Episodes of a show that would show only "Episode 8" or no description. */
  gapsOf(item, files, useExtra = true) {
    const plan = this.seasonPlan(item, files);
    const saved = item.extra;
    if (!useExtra) item.extra = null;
    try {
      return files.filter((f) => f.parsed.type === 'episode').filter((f) => {
        const t = this.episodeText(item, plan, f);
        return GENERIC.test(t.title) || !t.overview;
      });
    } finally { item.extra = saved; }
  }

  /** TMDB sometimes has no English name or description for an episode (Violet Evergarden 8 and 12, an OVA it doesn't
   *  list, a special): look the show up on TVmaze and keep its episode list in item.extra. Only for shows with gaps,
   *  then again weekly while gaps remain. */
  async fillGaps(item, files) {
    if (!item.meta || !item.meta.tmdbId || !files.length) return false;
    const newest = Math.max(0, ...files.map((f) => f.addedAt || 0));
    const alreadyChecked = item.extra && item.extra.gen === EXTRA_GEN && !item.extra.error && newest <= (item.extra.at || 0);
    const freshError = item.extra && item.extra.error && Date.now() - (item.extra.at || 0) < 3600e3;
    if (alreadyChecked || freshError || !this.gapsOf(item, files, false).length) return false;
    const extra = { source: 'tvmaze', gen: EXTRA_GEN, at: Date.now(), id: null, episodes: [] };
    try {
      if (!item.meta.externalIds) item.meta.externalIds = await tmdb.externalIds(item.meta.tmdbId);
      extra.id = await tvmaze.findShow({ ...item.meta.externalIds, title: item.meta.title, year: item.meta.year });
      if (extra.id) extra.episodes = await tvmaze.episodes(extra.id);
    } catch (e) {
      console.error(`[metadata] ${item.title}: ${e.message}`);
      extra.error = true;
    }
    item.extra = extra;
    const left = this.gapsOf(item, files).length;
    const filled = this.gapsOf(item, files, false).length - left;
    console.log(`[metadata] ${item.meta.title}: ${extra.id ? `TVmaze filled in ${filled} episode${filled === 1 ? '' : 's'}` : 'not found on TVmaze'}${left ? `, ${left} still without a name or description` : ''}`);
    return true;
  }

  /** The TVmaze episode for a file: the one aired the same day as TMDB's (a day off is fine: time zones), else by its
   *  own title (an OVA), else the n-th special for a special TMDB doesn't have, else by season and number. */
  extraEpisode(item, f, em = {}) {
    const eps = item.extra && item.extra.episodes;
    if (!eps || !eps.length) return null;
    const { season, episode, episodeTitle } = f.parsed;
    const pool = eps.filter((e) => (season === 0 ? e.special : !e.special));
    if (em.airDate) {
      const day = (d) => Math.round(Date.parse(d) / 864e5);
      for (const off of [0, 1]) {
        const near = pool.filter((e) => e.airdate && Math.abs(day(e.airdate) - day(em.airDate)) === off);
        if (near.length === 1) return near[0];
        const same = near.find((e) => e.number === episode);
        if (same) return same;
      }
    }
    // by name: the file's own title (an OVA TMDB doesn't list), or TMDB's name where it has no description
    // ("Fate/strange Fake -Whispers of Dawn-" is TVmaze's "Whispers of Dawn")
    for (const name of [episodeTitle, em.name]) {
      const own = tvmaze.norm(name);
      if (own.length < 8 || GENERIC.test(name)) continue;
      const hit = eps.find((e) => { const n = tvmaze.norm(e.name); return n.length >= 8 && (n.includes(own) || own.includes(n)); });
      if (hit) return hit;
    }
    if (em.name || em.overview) return null; // TMDB has this one: don't guess
    if (season === 0) {
      const specials = eps.filter((e) => e.special && e.name).sort((a, b) => String(a.airdate).localeCompare(String(b.airdate)));
      return specials[episode - 1] || null;
    }
    return pool.find((e) => e.season === season && e.number === episode) || null;
  }

  /** The TMDB seasons a show's files need: each season's own, or for a season TMDB doesn't list, the one it continues
   *  (see seasonPlan). Also the specials when a season has an episode 0 (a recap aired before it). */
  seasonsToFetch(item, files) {
    const listed = listedSeasons(item);
    const want = new Set();
    for (const f of files) {
      const s = f.parsed.season;
      if (s === 0 || listed.has(s) || !listed.size) { want.add(s); continue; }
      let t = s - 1;
      while (t >= 1 && !listed.has(t)) t--;
      want.add(t >= 1 ? t : s);
    }
    if (files.some((f) => f.parsed.season > 0 && (f.parsed.episode === 0 || f.parsed.episode % 1)) && listed.has(0)) want.add(0);
    return want;
  }

  /** Does the TMDB season we have lack episodes that the files are? (TMDB adds episodes as they air.) */
  lacksEpisodes(item, files, tmdbSeason) {
    const eps = (item.seasons[tmdbSeason] || {}).episodes || {};
    const plan = this.seasonPlan(item, files);
    const listed = listedSeasons(item);
    return files.some((f) => {
      const s = f.parsed.season;
      if ((f.parsed.episode === 0 || f.parsed.episode % 1) && s > 0) return false;
      const where = plan[s] || (listed.has(s) || s === 0 ? { season: s, offset: 0 } : null);
      if (!where) { // a season TMDB doesn't list that couldn't be placed yet: maybe its episodes aren't in TMDB's data yet
        let t = s - 1;
        while (t >= 1 && !listed.has(t)) t--;
        return t === tmdbSeason;
      }
      // (a number counted from the show's start that renumber() hasn't moved yet: "Dandadan - 13" in Season 2)
      const e = f.parsed.absolute && !f.parsed.absEpisode && where.offset && f.parsed.episode > where.offset ? f.parsed.episode - where.offset : f.parsed.episode;
      return where.season === tmdbSeason && !eps[where.offset + e];
    });
  }

  /** TMDB lists many anime as one long season: Solo Leveling's "Season 1" has 25 episodes, the first 12 aired in 2024
   *  and the rest in 2025, which releases (and the show itself) call Season 2. For a season of the files that TMDB
   *  doesn't list, find where it starts in the TMDB season before it, at the months-long break in air dates.
   *  Returns { [season]: { season, offset, size } }: the files' episode e is TMDB episode offset + e of that season,
   *  and the run has `size` episodes. Seasons TMDB lists, or that can't be placed, aren't in it. */
  seasonPlan(item, files = this.filesFor(item.key)) {
    const plan = {};
    if (!item || item.type !== 'show' || !item.meta) return plan;
    const listed = listedSeasons(item);
    const bySeason = new Map();
    for (const f of files) {
      if (!f.parsed || !(f.parsed.season > 0)) continue;
      if (!bySeason.has(f.parsed.season)) bySeason.set(f.parsed.season, []);
      bySeason.get(f.parsed.season).push(f);
    }
    for (const s of [...bySeason.keys()].sort((a, b) => a - b)) {
      if (listed.has(s) || plan[s]) continue;
      let t = s - 1;
      while (t >= 1 && !listed.has(t)) t--;
      const season = t >= 1 && item.seasons && item.seasons[t];
      if (!season) continue;
      const { starts, last } = courStarts(season.episodes);
      let at = 0; // where season m - 1 starts in TMDB season t
      for (let m = t + 1; m <= s; m++) {
        const prev = bySeason.get(m - 1);
        const end = at + (prev ? seasonSpan(prev, at) : 1); // just after its last episode
        // the next run that starts after it (one episode of slack: a release may count a recap or an extra)
        const next = starts.find((b) => b > at && b >= end - 1);
        if (next === undefined) break;
        at = next;
        plan[m] = { season: t, offset: at, size: (starts.find((b) => b > at) || last) - at };
      }
    }
    return plan;
  }

  /** TMDB's details of a file's episode (name, overview, still), following seasonPlan. */
  episodeMeta(item, plan, season, episode) {
    const where = plan[season] || { season, offset: 0 };
    const tmdbSeason = item.seasons && item.seasons[where.season];
    const eps = (tmdbSeason && tmdbSeason.episodes) || {};
    if (season === 0 || (episode > 0 && !(episode % 1))) return eps[where.offset + episode] || null;
    // Episode 0 of a season is usually a recap aired just before it, which TMDB lists among the specials. Episode 6.5 is
    // one aired between 6 and 7.
    const first = eps[where.offset + Math.floor(episode) + 1];
    const before = episode > 0 && eps[where.offset + Math.floor(episode)];
    const after = before ? Date.parse(before.airDate) || 0 : 0;
    const specials = item.seasons && item.seasons[0] && item.seasons[0].episodes;
    const start = first && Date.parse(first.airDate);
    if (!start || !specials) return null;
    let best = null; let bestAt = 0;
    for (const x of Object.values(specials)) {
      const d = Date.parse(x.airDate);
      if (d && d <= start && start - d <= COUR_GAP && d >= after && d > bestAt) { best = x; bestAt = d; }
    }
    return best;
  }

  /** Once per RELOOK_GEN: a title that matched a longer name starting with its own ("Spider-Man Across The
   *  Spider-Verse" -> "... - Creating the Ultimate Spider-Man Movie") is looked up again by the newer matcher. */
  relookLonger() {
    if (this.db.relookGen === RELOOK_GEN) return false;
    this.db.relookGen = RELOOK_GEN;
    const n = (t) => (t || '').toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, ' ').trim();
    let count = 0;
    for (const item of Object.values(this.db.items)) {
      if (item.metaStatus !== 'ok' || !item.meta || !n(item.title) || !n(item.meta.title).startsWith(`${n(item.title)} `)) continue;
      item.metaStatus = 'pending';
      count++;
    }
    if (count) console.log(`[metadata] looking up ${count} title${count === 1 ? '' : 's'} again with the newer matcher`);
    return true;
  }

  /** Undo the merges an older matcher made: each release becomes its own show again and is looked up anew, and
   *  mergeShows() joins the ones that really are one show. Done once per MERGE_GEN. */
  unmergeOld() {
    if (this.db.mergeGen === MERGE_GEN) return false;
    this.db.mergeGen = MERGE_GEN;
    if (!Object.keys(this.db.aliases).length) return true;
    console.log(`[metadata] looking up ${Object.keys(this.db.aliases).length} merged releases again with the newer matcher`);
    // the shows they were merged into would keep their old match and name: start those afresh too
    for (const k of new Set(Object.values(this.db.aliases))) delete this.db.items[k];
    this.db.aliases = {};
    for (const f of Object.values(this.db.files)) if (f.parsed) f.itemKey = this.itemKeyFor(f.parsed);
    this.rebuildItems();
    return true;
  }

  /** One show under different names (a nickname in one release, the Japanese or English title in another, a folder per
   *  season) becomes one show with all its seasons once TMDB says they are the same series. */
  mergeShows() {
    const byId = new Map();
    for (const item of Object.values(this.db.items)) {
      if (item.type !== 'show' || item.metaStatus !== 'ok' || !item.meta || !item.meta.tmdbId) continue;
      if (!byId.has(item.meta.tmdbId)) byId.set(item.meta.tmdbId, []);
      byId.get(item.meta.tmdbId).push(item);
    }
    let merged = false;
    for (const list of byId.values()) {
      if (list.length < 2) continue;
      const count = (it) => this.filesFor(it.key).length;
      list.sort((a, b) => count(b) - count(a) || a.key.localeCompare(b.key));
      const keep = list[0];
      for (const dup of list.slice(1)) {
        for (const f of Object.values(this.db.files)) if (f.itemKey === dup.key) f.itemKey = keep.key;
        for (const [from, to] of Object.entries(this.db.aliases)) if (to === dup.key) this.db.aliases[from] = keep.key;
        this.db.aliases[dup.key] = keep.key;
        keep.seasons = keep.seasons || {};
        for (const [n, season] of Object.entries(dup.seasons || {})) if (!keep.seasons[n]) keep.seasons[n] = season;
        delete this.db.items[dup.key];
        merged = true;
        console.log(`[metadata] "${dup.title}" and "${keep.title}" are both "${keep.meta.title}": shown as one show`);
      }
      delete this.db.aliases[keep.key];
    }
    return merged;
  }

  /** Absolute episode numbers in a later season's folder ("Dandadan S02\Dandadan - 13.mkv") count from that season's
   *  first episode, using TMDB's episode counts: 13 becomes Season 2 Episode 1 when Season 1 has 12 episodes. Only when
   *  every such file of the season fits; otherwise the numbers are left as they are. */
  renumber() {
    const groups = new Map();
    for (const f of Object.values(this.db.files)) {
      if (!f.probe || !f.parsed || f.parsed.type !== 'episode' || !f.parsed.absolute || !(f.parsed.season > 1)) continue;
      const k = `${f.itemKey}|${f.parsed.season}`;
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k).push(f);
    }
    let changed = false;
    for (const files of groups.values()) {
      const item = this.db.items[files[0].itemKey];
      const ok = item && item.metaStatus === 'ok' && item.meta;
      const counts = (ok && item.meta.seasonsMeta) || [];
      const count = (n) => { const x = counts.find((c) => c.number === n); return (x && x.episodes) || 0; };
      const season = files[0].parsed.season;
      // where the season starts, counted from the show's first episode, and how many episodes it has: from TMDB's
      // seasons, or for a season TMDB folds into an earlier one, from where it starts in that one (seasonPlan)
      const placed = ok ? this.seasonPlan(item)[season] : null;
      const before = placed ? placed.season : season;
      let offset = 0;
      for (let n = 1; n < before && offset >= 0; n++) offset = count(n) ? offset + count(n) : -1;
      if (placed && offset >= 0) offset += placed.offset;
      const size = placed ? placed.size : count(season);
      const raw = rawEpisode;
      const fits = offset > 0 && size > 0 && files.every((f) => raw(f) > offset && raw(f) - offset <= size);
      let moved = 0;
      for (const f of files) {
        const episode = fits ? raw(f) - offset : raw(f);
        if (episode === f.parsed.episode && (fits ? f.parsed.absEpisode === raw(f) : !f.parsed.absEpisode)) continue;
        const p = { ...f.parsed, episode };
        if (fits) p.absEpisode = raw(f); else delete p.absEpisode;
        f.parsed = p;
        moved += 1;
      }
      if (moved) {
        changed = true;
        console.log(`[metadata] ${item ? item.title : files[0].parsed.title} season ${season}: ${fits ? `episodes ${offset + 1} and up numbered from 1` : 'numbers kept as in the file names'} (${moved} files)`);
      }
    }
    return changed;
  }

  /** Fix a wrong guess: re-match every file of an item using a new title/year, or the very TMDB entry picked from a list. */
  async rematch(itemKey, title, year, type, tmdbId = null) {
    const files = this.filesFor(itemKey);
    if (!files.length) throw new Error('Unknown item');
    ({ title, year } = parse.titleYear(title, year)); // the page shows a remake as "Show (2024)"
    const show = files[0].parsed.type === 'episode';
    // named back to what it was before
    const back = !show ? [] : [...new Set([year, null].map((y) => this.itemKeyFor({ ...files[0].parsed, title, year: y }, true)))].filter((k) => this.db.aliases[k] === itemKey);
    for (const k of back) delete this.db.aliases[k];
    for (const f of files) {
      const ov = { title, year: year || null, tmdbId: tmdbId || undefined };
      if (type === 'movie') ov.type = 'movie';
      this.db.overrides[f.id] = { ...(this.db.overrides[f.id] || {}), ...ov };
      f.parsed = { ...f.parsed, fileTitle: f.parsed.fileTitle || f.parsed.title, ...ov };
      f.itemKey = this.itemKeyFor(f.parsed);
    }
    const newKey = files[0].itemKey;
    if (show && newKey !== itemKey) { // next week's episode carries the old name in its file name: it belongs here too
      for (const [from, to] of Object.entries(this.db.aliases)) if (to === itemKey) this.db.aliases[from] = newKey;
      for (const k of [itemKey, ...back]) this.db.aliases[k] = newKey;
      delete this.db.aliases[newKey];
    }
    delete this.db.items[newKey];
    this._mediaMetaDeleted.add(itemKey);
    this._mediaMetaDeleted.add(newKey);
    this.rebuildItems();
    this.save(); this.saveMediaMeta(); this.emit('changed');
    await this.fetchMetadata();
    return files[0].itemKey;
  }

  // ---------- watching ----------
  watch() {
    const trigger = () => { clearTimeout(this.watchTimer); this.watchTimer = setTimeout(() => this.scan('watch'), 4000); };
    for (const root of this.cfg.mediaDirs) {
      try {
        const w = fs.watch(root, { recursive: true }, (_ev, name) => {
          if (name && this.clipsRoot && (path.resolve(root, name).toLowerCase() + path.sep).startsWith(this.clipsRoot)) return;
          if (name && /(^|[\\/])\.homestream([\\/]|$)/i.test(name)) return;
          if (!name || parse.isVideo(name) || !path.extname(name)) trigger();
          else if (this.onSubtitle && /\.(srt|ass|ssa|vtt|smi|sami)(\.part)?$/i.test(name)) this.onSubtitle(path.join(root, name)); // lib/dropped.js
        });
        w.on('error', (e) => console.error(`[watch] ${root}: ${e.message}`));
        this.status.watching.push(root);
        console.log(`[watch] watching ${root}`);
      } catch (e) {
        console.error(`[watch] cannot watch ${root} (${e.message}); relying on periodic re-scan`);
      }
    }
    const every = Math.max(1, Number(this.cfg.rescanMinutes) || 10) * 60e3;
    setInterval(() => this.scan('timer'), every).unref();
  }

  // ---------- queries ----------
  _ensureFileIndex() {
    if (this._filesByItem) return this._filesByItem;
    const m = new Map();
    for (const f of Object.values(this.db.files)) {
      if (!f.probe) continue;
      let a = m.get(f.itemKey);
      if (!a) m.set(f.itemKey, (a = []));
      a.push(f);
    }
    this._filesByItem = m;
    return m;
  }
  filesFor(itemKey) {
    const a = this._ensureFileIndex().get(itemKey);
    return a ? a.slice() : [];
  }
  /** Every file of the same episode (1080p, 4K...), itself included. One much longer or shorter holds something else, such as
   *  "S01E01E02", and a place in it means nothing here. */
  versionsOf(f) {
    if (!f.probe || f.parsed.type !== 'episode') return [f];
    const d = f.probe.duration;
    return (this._ensureFileIndex().get(f.itemKey) || [f]).filter((x) => x === f || (x.parsed.type === 'episode'
      && x.parsed.season === f.parsed.season && x.parsed.episode === f.parsed.episode && Math.abs(x.probe.duration - d) <= Math.max(x.probe.duration, d) * 0.05));
  }
  /** An episode's place, shared by its versions: the latest one saved. `own(id)` gives one file's; fileId says whose it was. */
  sharedProgress(id, own) {
    const f = this.file(id);
    let last = null;
    for (const v of f ? this.versionsOf(f) : []) {
      const p = own(v.id);
      if (p && (!last || p.updatedAt > last.updatedAt)) last = { ...p, fileId: v.id };
    }
    return last;
  }
  /** Reverse lookup of db.moved: old file ids that became `id`. */
  movedFrom(id) {
    if (!this._movedFrom) {
      const m = new Map();
      for (const [oldId, newId] of Object.entries(this.db.moved || {})) {
        let a = m.get(newId);
        if (!a) m.set(newId, (a = []));
        a.push(oldId);
      }
      this._movedFrom = m;
    }
    return this._movedFrom.get(id) || null;
  }
  /** Item keys that currently have saved watch progress for at least one file. */
  progressItemKeys() {
    if (!this._progressItems) {
      const s = new Set();
      for (const id of Object.keys(this.progress)) {
        const f = this.file(id);
        if (f && f.itemKey) s.add(f.itemKey);
      }
      this._progressItems = s;
    }
    return this._progressItems;
  }
  file(id) {
    const own = (o, k) => (o && typeof k === 'string' && Object.hasOwn(o, k) ? o[k] : undefined); // not "constructor" etc.
    return own(this.db.files, id) || own(this.db.files, own(this.db.moved, id));
  }

  /** Move watch progress and fixed matches from an old file id to a new one. */
  migrateIds(oldId, newId) {
    if (!oldId || oldId === newId) return;
    if (this.progress[oldId]) {
      if (!this.progress[newId]) this.progress[newId] = this.progress[oldId];
      delete this.progress[oldId];
      this.progressVersion += 1;
      this._progressItems = null;
      this.saveProgress();
    }
    if (this.db.overrides[oldId]) {
      if (!this.db.overrides[newId]) this.db.overrides[newId] = this.db.overrides[oldId];
      delete this.db.overrides[oldId];
    }
    for (const k of Object.keys(this.db.moved)) if (this.db.moved[k] === oldId) this.db.moved[k] = newId;
    this.db.moved[oldId] = newId;
    this._movedFrom = null;
    this.save();
    this.emit('id-migrated', oldId, newId);
  }

  /** An MKV was replaced by an MP4: the MP4 takes over its place, progress and fixed match. */
  adoptReplacement(old, newPath, probe, sidecar) {
    const st = fs.statSync(newPath);
    const id = this.fileId(newPath);
    const rec = {
      ...old, id, path: newPath, size: st.size, mtimeMs: Math.floor(st.mtimeMs), probe, failures: 0,
      art: this.localArt(newPath), sidecar, replacedFrom: path.basename(old.path),
    };
    delete this.db.files[old.id];
    this.db.files[id] = rec;
    this.invalidateIndex();
    this.migrateIds(old.id, id);
    this.save();
    this.emit('file-removed', old);
    this.emit('file-ready', rec);
    this.emit('changed');
    return rec;
  }
  item(key) { return typeof key === 'string' && Object.hasOwn(this.db.items, key) ? this.db.items[key] : undefined; }

  setProgress(fileId, position, duration) {
    const f = this.file(fileId); // (an old id still works after its MKV was replaced by an MP4)
    if (!f) return;
    fileId = f.id;
    const finished = isFinished(position, duration);
    this.progress[fileId] = { position: finished ? 0 : position, duration, finished, updatedAt: Date.now() };
    this.db.files[fileId].lastPlayed = Date.now();
    this.progressVersion += 1;
    if (this._progressItems && f.itemKey) this._progressItems.add(f.itemKey);
    this.saveProgress();
  }

  /** Mark files watched, or not watched at all, without playing them. Later files count as watched later, so that a whole
   *  season marked at once continues after its last episode. */
  markWatched(files, watched) {
    const now = Date.now();
    files.forEach((f, i) => {
      if (watched) this.progress[f.id] = { position: 0, duration: f.probe.duration, finished: true, updatedAt: now + i };
      else delete this.progress[f.id];
    });
    this.progressVersion += 1;
    this._progressItems = null;
    this.saveProgress();
  }

  /** Clear saved watch progress for one or more item keys (or all items if itemKeys is null/omitted). */
  clearProgress(itemKeys = null) {
    let removed = 0;
    if (Array.isArray(itemKeys) && itemKeys.length) {
      const want = new Set(itemKeys);
      for (const id of Object.keys(this.progress)) {
        const f = this.file(id);
        if (f && want.has(f.itemKey)) { delete this.progress[id]; removed++; }
      }
    } else if (itemKeys == null) {
      removed = Object.keys(this.progress).length;
      this.progress = {};
    }
    if (removed) {
      this.progressVersion += 1;
      this._progressItems = null;
      this.saveProgress();
    }
    return removed;
  }
}

/** Whether a video counts as watched when left at this place. */
function isFinished(position, duration) { return duration > 0 && (position / duration > 0.92 || duration - position < 120); }

module.exports = { Library, norm, isFinished };
