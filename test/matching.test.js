'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const parse = require('../lib/parse');
const tmdb = require('../lib/tmdb');
const ff = require('../lib/ffmpeg');
const { Library } = require('../lib/library');

test('parseMediaPath strips redundant same-season suffix and handles numbered season files', () => {
  const root = path.join('E:', 'Media');
  const dup = parse.parseMediaPath(path.join(root, 'TV Shows', 'Lantern', 'Season 02', 'Lantern Season 2 S02E01 - Pilot.mkv'), root);
  assert.equal(dup.type, 'episode');
  assert.equal(dup.title, 'Lantern');
  assert.equal(dup.season, 2);
  assert.equal(dup.episode, 1);

  const num = parse.parseMediaPath(path.join(root, 'TV Shows', 'Lantern', 'Season 02', '01 - Pilot.mkv'), root);
  assert.equal(num.type, 'episode');
  assert.equal(num.title, 'Lantern');
  assert.equal(num.season, 2);
  assert.equal(num.episode, 1);
  assert.equal(num.episodeTitle, 'Pilot');

  const movie = parse.parseMediaPath(path.join(root, 'Movies', '2001 A Space Odyssey (1968).mkv'), root);
  assert.equal(movie.type, 'movie');
  assert.equal(movie.title, '2001 A Space Odyssey');
  assert.equal(movie.year, 1968);

  const sequel = parse.parseMediaPath(path.join(root, 'Movies', 'Dune - 2 (2024).mkv'), root);
  assert.equal(sequel.type, 'movie');
  assert.equal(sequel.year, 2024);

  const sw = parse.parseMediaPath(path.join(root, 'Movies', 'Star Wars - Episode 4 (1977).mkv'), root);
  assert.equal(sw.type, 'movie');
  assert.equal(sw.year, 1977);
});

test('a numbered set of films in an anime folder is films, and numbered episodes stay episodes', () => {
  const root = path.join('E:', 'Media');
  const at = (...p) => parse.parseMediaPath(path.join(root, ...p), root);
  const film = at('Anime', 'Low Tide', 'Low Tide Movies', '[DB]Low Tide Movie - 02 - Hourou no Umi_-_(Dual Audio_10bit_BD1080p_x265).mp4');
  assert.equal(film.type, 'movie');
  assert.equal(film.title, 'Low Tide: Hourou no Umi');
  assert.deepEqual(film.alts, ['Hourou no Umi', 'Low Tide Movie 2']);
  const ova = at('Anime', '[Grp] Low Tide (Seasons 1-2 + Movies + OVAs)', '[Grp] Low Tide OVAs', '[Grp] Low Tide OVA04 - The Exiled - 02.mkv');
  assert.equal(ova.type, 'episode');
  assert.equal(ova.episode, 2);
  assert.equal(at('Anime', 'Low Tide', '[Grp] Low Tide - 02 - Hourou.mkv').type, 'episode');
  assert.equal(at('TV Shows', 'Scary Movie - 02 - Pilot.mkv').type, 'episode');
});

test('a year before the episode number names the show, a year at the end names a film', () => {
  const root = path.join('E:', 'Media');
  const at = (...p) => parse.parseMediaPath(path.join(root, ...p), root);
  const key = (...p) => Library.prototype.itemKeyFor.call({ db: { aliases: {} } }, at(...p));
  const remake = 'show:ranma 1 2:2024';

  for (const f of ['[A] Ranma ½ (2024) - S01E11 [1080p].mkv', '[B] Ranma 1_2 (2024) - 01.mkv', 'Ranma ½ (2024) - 02v2 [1080p].mkv',
    'Ranma ½ (2024) Episode 5.mkv', 'Ranma ½ (2024) - S03E01.mkv', 'Ranma ½ (2024) 2nd Season - 05.mkv', 'Ranma ½ (2024) - OVA 02.mkv']) assert.equal(key(f), remake, f);
  assert.equal(key('Ranma ½ (2024)', 'Season 01', '01 - Pilot.mkv'), remake); // the title and year are on the folder only
  assert.equal(at('Ranma ½ (2024)', '[B] Ranma 1_2 (2024) - 01.mkv').title, 'Ranma ½');
  assert.equal(at('Ranma ½ (2024) - 01.mkv').episode, 1);
  assert.equal(key('Ranma ½ - S01E01.mkv'), 'show:ranma 1 2');

  // a season's or an episode's own year does not split a show
  for (const f of ['Lantern S02 (2021) - 05.mkv', 'Lantern - S02E01 (2021) [1080p].mkv']) assert.equal(key(f), 'show:lantern', f);

  const film = at('Dune - 2 (2024).mkv');
  assert.deepEqual([film.type, film.title, film.year], ['movie', 'Dune - 2', 2024]);
  for (const f of ['Dune (2021) - 1080p.mkv', 'Dune (2021) - 720.mkv', 'Dune (2021) - 1.mkv', 'Avatar (2009) - 3 Disc Edition.mkv']) assert.equal(at(f).type, 'movie', f);
  assert.equal(at('Movies', 'Dune (2021) - 02.mkv').type, 'movie');
});

test('tmdb.pickResult guards unrelated hits (even same year) and respects years on remakes', () => {
  const unrelatedSameYear = [
    { id: 1, title: 'Completely Different Film', original_title: 'Completely Different Film', release_date: '2024-05-01', vote_count: 5000 },
  ];
  assert.equal(tmdb.pickResult(unrelatedSameYear, 'Obscure Indie Short', 2024, 'release_date', false), null);
  assert.equal(tmdb.pickResult(unrelatedSameYear, 'Obscure Indie Short', 2019, 'release_date', false), null);

  const remakes = [
    { id: 10, title: 'Dune', original_title: 'Dune', release_date: '2021-10-22', vote_count: 12000 },
    { id: 20, title: 'Dune', original_title: 'Dune', release_date: '1984-12-14', vote_count: 3000 },
  ];
  assert.equal(tmdb.pickResult(remakes, 'Dune', 1984, 'release_date', false).id, 20);
  assert.equal(tmdb.pickResult(remakes, 'Dune', 2021, 'release_date', false).id, 10);

  assert.equal(tmdb.norm('千と千尋の神隠し'), '千と千尋の神隠し');
  assert.equal(tmdb.norm('Breaking Bad'), 'breaking bad');
});

test('localArt uses filename-specific art in subfolders and ignores parent category art', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-art-'));
  try {
    const movies = path.join(tmp, 'Movies');
    const filmDir = path.join(movies, 'Example (2024)');
    fs.mkdirSync(filmDir, { recursive: true });
    fs.writeFileSync(path.join(movies, 'poster.jpg'), 'bad-category-art');
    const video = path.join(filmDir, 'Example.2024.mkv');
    fs.writeFileSync(video, '');
    const dataDir = path.join(tmp, 'data');
    fs.mkdirSync(dataDir, { recursive: true });
    const lib = new Library({ mediaDirs: [tmp], dataDir, cacheDir: path.join(dataDir, 'cache') });

    // Parent category folder poster.jpg must NOT bleed into Movies/Example (2024)/
    assert.equal(lib.localArt(video).poster, null);

    // Filename-specific poster in subfolder MUST be picked up
    const specific = path.join(filmDir, 'Example.2024-poster.jpg');
    fs.writeFileSync(specific, 'good-art');
    assert.equal(lib.localArt(video).poster, specific);

    // Non-Latin titles keep distinct item keys
    assert.equal(lib.itemKeyFor({ type: 'movie', title: '千と千尋の神隠し', year: 2001 }), 'movie:千と千尋の神隠し:2001');
    assert.equal(lib.itemKeyFor({ type: 'episode', title: 'Breaking Bad' }), 'show:breaking bad');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('ffmpeg codecArgs adds HEVC extradata extraction only when hvcC is empty or unknown', () => {
  const emptyHvcC = { video: { codec: 'hevc', extradataSize: 23, dvProfile: null }, audio: [{ codec: 'eac3', channels: 6 }] };
  const argsEmpty = ff.codecArgs(emptyHvcC, { mode: 'audio' }, { hevcOk: true, eac3Ok: false, audioIdx: 0, live: true });
  assert.ok(argsEmpty.includes('-bsf:v'));
  assert.ok(argsEmpty.includes('hevc_mp4toannexb,extract_extradata'));

  const fullHvcC = { video: { codec: 'hevc', extradataSize: 180, dvProfile: null }, audio: [{ codec: 'eac3', channels: 6 }] };
  const argsFull = ff.codecArgs(fullHvcC, { mode: 'audio' }, { hevcOk: true, eac3Ok: false, audioIdx: 0, live: true });
  assert.ok(!argsFull.includes('-bsf:v'));
});

test('a year in new file names keeps a show already in the library, and only a remake becomes its own', () => {
  const db = { aliases: { 'show:sheet harbor': 'show:harbor' }, items: { 'show:harbor': { meta: { year: 2005 } }, 'show:unmatched': { meta: null } } };
  const key = (title, year) => Library.prototype.itemKeyFor.call({ db }, { type: 'episode', title, year });
  assert.equal(key('Harbor', 2005), 'show:harbor');
  assert.equal(key('Harbor', 2006), 'show:harbor'); // a release a year off
  assert.equal(key('Sheet Harbor', 2005), 'show:harbor');
  assert.equal(key('Harbor', 2024), 'show:harbor:2024');
  assert.equal(key('Harbor', null), 'show:harbor');
  assert.equal(key('Unmatched', 2005), 'show:unmatched:2005');
});

test('fixing a title and naming it back keeps later episodes with it', async () => {
  const file = { id: 'a', probe: {}, parsed: { type: 'episode', title: 'Harbor', season: 1, episode: 1 }, itemKey: 'show:harbor' };
  const t = {
    db: { files: { a: file }, aliases: {}, overrides: {}, items: { 'show:harbor': { meta: { year: 1990 } } } }, _mediaMetaDeleted: new Set(),
    filesFor(k) { return Object.values(this.db.files).filter((f) => f.itemKey === k); },
    itemKeyFor: Library.prototype.itemKeyFor,
    rebuildItems() { for (const f of Object.values(this.db.files)) this.db.items = { [f.itemKey]: { meta: { year: f.parsed.year } } }; },
    save() {}, saveMediaMeta() {}, emit() {}, invalidateIndex() {}, fetchMetadata: async () => {},
  };
  const next = () => t.itemKeyFor({ type: 'episode', title: 'Harbor', year: null });
  const fix = async (title, year) => { await Library.prototype.rematch.call(t, file.itemKey, title, year, 'show'); assert.equal(next(), file.itemKey, title); };
  await fix('Harbor (2024)', null);
  assert.deepEqual([file.parsed.title, file.parsed.year], ['Harbor', 2024]);
  await fix('Lantern', 2020);
  await fix('Harbor', 2020);
});

test('"06.5" comes between episodes 6 and 7, not as a second episode 6', () => {
  const p = (name) => parse.parseMediaPath(path.join('/Media/Anime', name), '/Media/Anime').episode;
  assert.equal(p('[G] Harbor - 06.5 [1080p][AA].mkv'), 6.5);
  assert.equal(p('[G] Harbor - 06.5v2 [1080p].mkv'), 6.5);
  assert.equal(p('[G] Harbor - 06 [1080p].mkv'), 6);
  assert.equal(p('[G]_Harbor_-_06_[1080p].mkv'), 6);
  assert.equal(p('Harbor - S01E06.5 - Fog (2).mkv'), 6.5);
  assert.equal(p('Harbor.S01E06.5.Reasons.1080p.mkv'), 6);
  const e = (name, airDate) => ({ name, airDate });
  const item = { type: 'show', meta: { seasonsMeta: [{ number: 0, episodes: 2 }, { number: 1, episodes: 7 }] }, seasons: {
    0: { episodes: { 1: e('Old recap', '2024-01-01'), 2: e('Fairy Tale', '2024-07-17') } }, 1: { episodes: { 6: e('Six', '2024-07-10'), 7: e('Seven', '2024-07-24') } } } };
  assert.equal(Library.prototype.episodeMeta(item, {}, 1, 6.5).name, 'Fairy Tale');
  const files = [{ parsed: { season: 1, episode: 6.5 } }];
  assert.ok(Library.prototype.seasonsToFetch(item, files).has(0));
});
