'use strict';
const path = require('path');

const VIDEO_EXT = new Set(['.mp4', '.m4v', '.mov', '.mkv', '.avi', '.webm', '.ts', '.m2ts', '.wmv', '.mpg', '.mpeg', '.flv']);
const TEMP_EXT = new Set(['.part', '.crdownload', '.!qb', '.!ut', '.tmp', '.download', '.partial']);

// Release-name junk that marks the end of the title.
const TAG_RE = /\b(2160p|1080p|1080i|720p|480p|4k|uhd|hdr10\+?|hdr|dv|dovi|dolby[ ._-]?vision|bluray|blu[ ._-]?ray|bdrip|brrip|remux|web[ ._-]?dl|webrip|web|hdtv|dvdrip|x264|x265|h[ ._]?264|h[ ._]?265|hevc|avc|av1|aac|ac3|eac3|ddp?5[ ._]1|dts(-?hd)?|truehd|atmos|10bit|proper|repack|extended|unrated|imax|remastered|amzn|nf|dsnp|hmax|atvp)\b/i;

function clean(s) {
  return s.replace(/[._]+/g, ' ').replace(/\s*[\[(][^\])]*[\])]\s*/g, ' ').replace(/\s+-\s*$/, '').replace(/\s+/g, ' ').trim();
}

function cutAtTags(s) {
  const m = s.match(TAG_RE);
  return m ? s.slice(0, m.index) : s;
}

function titleCase(s) {
  if (s !== s.toLowerCase() && s !== s.toUpperCase()) return s;
  return s.toLowerCase().replace(/\b([a-z])/g, (c) => c.toUpperCase());
}

// A season marker in a folder or release name: "S01", "S2", "S01-S02", "Season 1", "(Season 02)", "2nd Season".
const SEASON_RE = /(?:^|[\s\-(\[])(?:S(\d{1,2})(?:\s*[-&]\s*S?(\d{1,2}))?|Season\s*(\d{1,2})|(\d{1,2})(?:st|nd|rd|th)\s+Season)(?=$|[\s\-)\]+,])/i;
// Folders that only sort things into categories ("Media\Anime\...", "TV Shows", "Movies").
const CATEGORY_DIR = /^(anime|tv|tv shows?|shows|series|movies|films|media|videos?|downloads?|torrents?)$/i;
const NOT_A_TITLE = /\b(uncensored|censored|dual[ -]?audio|multi[ -]?subs?|batch|complete|bd|bdrip|raw|subbed|dubbed|tv|ova|oad|specials?|movies?|extras?|(?:director'?s|extended|final|theatrical) (?:cut|edition)|remaster(?:ed)?|v\d)\b/i;

/** A title reduced to its plain words, for comparing ("Ranma ½" and "Ranma 1_2" are the same). */
const words = (s) => s.toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

// "(2024)" right before the season or episode number belongs to the show's name: it tells a remake from the original.
const SHOW_YEAR_RE = /^(.*?)\(((?:19|20)\d{2})\)[\s\-]*(?:S\d|Season\s*\d|\d{1,2}(?:st|nd|rd|th)\s+Season|\d{1,2}x\d|(?:episode|ep|e)\s*\d|SP|OVA|OAD|Special|\d{1,4}(?:v\d)?(?=[\s\[(]|$))/i;
// An episode number right after "(2024)": "- 01", "Episode 5", "E05". Not "- 1" (a film's part) or a resolution.
const EPISODE_AFTER_YEAR_RE = /\((?:19|20)\d{2}\)(?:\s+-\s+(?!(?:480|540|576|720)\b)\d{2,3}|\s*(?:-\s*)?(?:episode|ep|e)\s*\d{1,4})(?:v\d)?(?=[\s\[(]|$)/i;

/** "Show (2024)" as a title and its year. A year given separately wins. */
function titleYear(title, year = null) {
  const m = String(title).match(/^(.+?)\s*\(((?:19|20)\d{2})\)$/);
  return m ? { title: m[1], year: year || Number(m[2]) } : { title, year };
}

/** The main library section assigned by the top-level media folder. */
function categoryDir(fullPath, rootDir) {
  const parts = path.relative(rootDir, fullPath).split(/[\\/]/);
  if (parts.length < 2) return null; // a file right in the Media folder
  const first = parts[0];
  if (/^anime\b/i.test(first)) return 'anime';
  if (/^(tv|tv shows?|shows|series)$/i.test(first)) return 'show';
  if (/^(movies|films)$/i.test(first)) return 'movie';
  return null;
}

/** Remove "[...]" and "(...)" groups, including one left unclosed at the end ("... [Multi-Subs"). */
function stripGroups(s) {
  return s.replace(/\[[^\]]*\]?/g, ' ').replace(/\([^)]*\)?/g, ' ');
}

/** "(My Dress-Up Darling)" inside a release name is another name for the title; "(Season 02)", "(2019)" or "(BD 1080p)" are not. */
function altTitle(s) {
  const t = clean(s.replace(/[._]+/g, ' '));
  if (!/\p{L}{2}/u.test(t) || /^(19|20)\d{2}$/.test(t)) return null;
  if (TAG_RE.test(t) || SEASON_RE.test(t) || NOT_A_TITLE.test(t)) return null;
  return t;
}

/** What a folder name says: the show's title, other names for it, and a season.
 *  "[Judas] Sono Bisque Doll wa Koi o Suru (My Dress-Up Darling) (Season 02) [1080p]..." -> title "Sono Bisque Doll wa Koi o Suru",
 *  alts ["My Dress-Up Darling"], season 2. "Solo Leveling S01 1080p ..." -> "Solo Leveling", season 1. "Season 01", "S2",
 *  "01. Season 1 + OVA" -> no title. */
function folderInfo(name) {
  const s = name.replace(/[._]+/g, ' ').replace(/^\s*\[[^\]]*\]\s*/, '');
  const alts = [];
  for (const m of s.matchAll(/\(([^()]*)\)/g)) { const a = altTitle(m[1]); if (a) alts.push(a); }
  const sm = s.match(SEASON_RE);
  const season = sm && !sm[2] ? Number(sm[1] || sm[3] || sm[4]) : null; // a range ("S01-S02") names no single season
  // a year after the season ("Show S02 (2021)") is that season's, not the show's
  const ym = s.match(/\(((?:19|20)\d{2})\)/);
  const year = ym && !(sm && sm.index < ym.index) ? Number(ym[1]) : null;
  let title = cutAtTags(stripGroups(s));
  const cut = title.match(SEASON_RE);
  if (cut) title = title.slice(0, cut.index);
  title = clean(title.replace(/^\s*\d{1,2}\s*[.)-]?\s+(?=\D)/, '')).replace(/[\s\-\u2013:+,&]+$/, '').trim();
  if (!/\p{L}/u.test(title) || NOT_A_TITLE.test(title) && title.split(' ').length <= 2) title = '';
  return { title, alts, season, year };
}

/** The show folder for a file: the nearest folder (not a category or season folder) that names a title. */
function showFolder(parts) {
  for (let i = parts.length - 1; i >= 0; i--) {
    if (CATEGORY_DIR.test(parts[i].trim())) continue;
    const info = folderInfo(parts[i]);
    if (info.title) return info;
  }
  return null;
}

/** A season named by the folders between the show folder and the file ("Dandadan S02 1080p...", "Season 2", "S2"). */
function folderSeason(parts) {
  for (let i = parts.length - 1; i >= 0; i--) {
    if (CATEGORY_DIR.test(parts[i].trim())) continue;
    const info = folderInfo(parts[i]);
    if (info.season) return info.season;
    if (info.title) return null;
  }
  return null;
}

function finishShow(show, parts, name) {
  const folder = showFolder(parts);
  let year = null;
  if (!show && folder) { show = folder.title; year = folder.year; }
  const y = show.match(/\s\(?((?:19|20)\d{2})\)?$/);
  if (y) { year = Number(y[1]); show = show.slice(0, y.index).trim(); }
  const named = name.match(SHOW_YEAR_RE);
  if (!year && named && !SEASON_RE.test(named[1])) year = Number(named[2]);
  if (folder && words(folder.title) === words(show)) show = folder.title; // one spelling for "Ranma 1_2" and "Ranma ½"
  const title = titleCase(show || 'Unknown Show');
  // other names from the folder, tried for artwork when the file's own name (often a short nickname, "KiseKoi") finds nothing
  const alts = folder ? [...folder.alts, folder.title].filter((a) => a && a.toLowerCase() !== title.toLowerCase()) : [];
  // "Top Gear UK": TMDB knows it as "Top Gear" (2002)
  const country = title.match(/^(.+?)\s+(?:UK|US|USA|AU|NZ|CA)$/);
  if (country) alts.unshift(country[1]);
  return { title, year, alts };
}

/** An episode's own name from "S01E03-It's Like a Game [B663AEED]" or "Show.S01E11.Reducing.Two.to.One.1080p.NF.WEB-DL". */
function episodeName(rest) {
  const t = clean(cutAtTags(stripGroups(rest.replace(/^v\d\b/i, ''))).replace(/^[\s\-\u2013:]+|[\s\-\u2013:]+$/g, ''));
  return /\p{L}{2}/u.test(t) && !/^v\d+$/i.test(t) ? t : undefined;
}

/** Guess what a media file is from its name and folder. */
function parseMediaPath(fullPath, rootDir) {
  const ext = path.extname(fullPath);
  const base = path.basename(fullPath, ext);
  const rel = path.relative(rootDir, fullPath);
  const parts = rel.split(/[\\/]/).slice(0, -1); // folders between root and file
  // "S04E01.5" comes between episodes 1 and 2: its dot stays (not in "Show.S01E01.5.Reasons", where dots are spaces)
  const name = base.replace(/(S\d{1,2}E\d{1,3}\.5)(?=\s|$)|[._]+/gi, (_, half) => half || ' ');
  const cat = categoryDir(fullPath, rootDir);
  const episode = (show, season, ep, extra) => {
    const s = finishShow(show, parts, name);
    const out = { type: 'episode', title: s.title, year: s.year, season, episode: ep };
    if (s.alts.length) out.alts = s.alts;
    return Object.assign(out, extra);
  };

  // TV: S01E02, s1e2, 1x02
  let m = name.match(/^(.*?)[ -]*\bS(\d{1,2})[ ._-]?E(\d{1,3}(?:\.5)?)(?:[ -]?E(\d{1,3}))?/i) || name.match(/^(.*?)[ -]*\b(\d{1,2})x(\d{2,3})\b/i);
  if (m) {
    const season = Number(m[2]);
    let show = clean(cutAtTags(m[1]));
    // Strip redundant same-season suffix before S02E01 (e.g. "Lantern Season 2 S02E01" -> "Lantern")
    const dup = show.match(/^(.*?)\s+(?:S0*(\d{1,2})|Season\s*0*(\d{1,2})|(\d{1,2})(?:st|nd|rd|th)\s+Season)$/i);
    if (dup && dup[1].trim() && Number(dup[2] || dup[3] || dup[4]) === season) show = dup[1].trim();
    const epName = episodeName(name.slice(m.index + m[0].length));
    return episode(show, season, Number(m[3]), epName ? { episodeTitle: epName } : {});
  }

  // Specials: "Show - S01SP01", "[Group] Show - SP01", "Show - OVA 02" go to the show's Specials (season 0)
  m = name.match(/^(.*?)[ -]*\bS\d{1,2}[ ._-]?(?:SP|OVA|OAD)[ ._-]?(\d{1,3})(?:v\d)?\b/i) || name.match(/^(.*?)\s+-\s+(?:SP|OVA|OAD)[ ._-]?(\d{1,3})(?:v\d)?\b/i);
  if (m) return episode(clean(cutAtTags(m[1])), 0, Number(m[2]), { special: true });

  // Anime / absolute numbering: "[Group] Show Name - 05 (1080p) [hash].mkv", "Show Name Episode 5", "Show E05"
  // Skip inside Movies/ or when a movie "(YYYY)" release year is present without a season marker or an episode number after it.
  // "Show - 06.5" is an extra between episodes 6 and 7: its dot stays
  const stripped = base.replace(/\[[^\]]*\]|\([^)]*\)/g, ' ').replace(/(\s-\s+\d{1,4}\.5)(?=(?:v\d)?(?:\s|$))|[._]+/g, (_, half) => half || ' ').replace(/\s+/g, ' ').trim();
  const hasMovieYear = /\((19|20)\d{2}\)/.test(base) && !EPISODE_AFTER_YEAR_RE.test(name) && !SEASON_RE.test(base) && folderSeason(parts) == null;
  m = cat === 'movie' || hasMovieYear ? null : (stripped.match(/^(.*?)\s+-\s+(\d{1,4}(?:\.5)?)(?:v\d)?(?:\s|$)/i) || stripped.match(/^(.*?)(?:^|\s+)(?:episode|ep|e)\s*(\d{1,4})(?:v\d)?\b/i));
  if (m && !/^(19|20)\d{2}$/.test(m[2])) {
    let show = clean(cutAtTags(m[1]));
    let season = folderSeason(parts) || 1;
    const sm = show.match(/\s+(?:S|Season\s*)(\d{1,2})$/i) || show.match(/\s+(\d{1,2})(?:st|nd|rd|th)\s+season$/i); // "Show S2 - 05", "Show 2nd Season - 05"
    if (sm) { season = Number(sm[1]); show = show.slice(0, sm.index).trim(); }
    // "[Reaktor] Fullmetal Alchemist Brotherhood OVA - E2": the show's Specials
    const ova = show.match(/\s+(?:OVAs?|OADs?|Specials?)$/i);
    if (ova && show.slice(0, ova.index).trim()) return episode(show.slice(0, ova.index).trim(), 0, Number(m[2]), { special: true });
    // "[Group] Some Show Movie - 02 - The Return": a numbered set of the show's films, not episodes of a show
    const film = cat !== 'show' && show.match(/^(.+?)\s+(?:movies?|films?)$/i);
    const filmName = film && episodeName(stripped.slice(m.index + m[0].length));
    if (film && filmName) {
      const of = titleCase(film[1]);
      return { type: 'movie', title: `${of}: ${filmName}`, year: null, alts: [filmName, `${of} Movie ${Number(m[2])}`] };
    }
    if (show || showFolder(parts)) return episode(show, season, Number(m[2]), { absolute: true });
  }

  // Numbered episode inside a clear series + season folder (e.g. "Lantern/Season 02/01 - Pilot.mkv")
  const fSeason = folderSeason(parts);
  const fShow = fSeason != null ? showFolder(parts) : null;
  if (fShow && fSeason != null) {
    const nm = stripped.match(/^0?(\d{1,3})(?:v\d)?(?:\s*[-–.]\s*(.*)|\s+(.*))?$/);
    if (nm && !/^(19|20)\d{2}$/.test(nm[1])) {
      const epNum = Number(nm[1]);
      const epName = episodeName(nm[2] || nm[3] || '');
      if (epNum > 0) return episode('', fSeason, epNum, epName ? { episodeTitle: epName } : {});
    }
  }

  // Movie: Title (Year) / Title.Year.2160p...
  const pick = (s) => {
    const n = s.replace(/[._]+/g, ' ').replace(/^\s*\[[^\]]*\]\s*/, ''); // a leading "[Group]" is not part of the title
    const years = [...n.matchAll(/(?:^|[\s(\[])((?:19|20)\d{2})(?=$|[\s)\]])/g)];
    // ignore a year at the very start (e.g. "2001 A Space Odyssey") unless it's the only thing
    const later = years.filter((x) => x.index > 0);
    const ym = later[later.length - 1] || null;
    if (ym) return { title: clean(n.slice(0, ym.index)), year: Number(ym[1]) };
    return { title: clean(cutAtTags(stripGroups(n))), year: null };
  };
  let r = pick(base);
  // Generic file names inside a nicely named folder: prefer the folder. Not when the file names one film of a series
  // the folder holds ("Hunter X Hunter - Movie 1 - Phantom Rouge" in "Hunter x Hunter (2011) - Movies").
  const parent = parts[parts.length - 1];
  if (parent && (!r.year || r.title.length < 2)) {
    const p = pick(parent);
    const oneOfMany = p.title && words(r.title).startsWith(`${words(p.title)} `);
    if (p.year && p.title && !oneOfMany) r = p;
  }
  // "Hunter X Hunter - Movie 1 - Phantom Rouge" -> "Hunter X Hunter: Phantom Rouge"
  r.title = r.title.replace(/\s+-\s+(?:the\s+)?(?:movie|film)\s*\d{0,2}\s+-\s+/i, ': ');
  const out = { type: 'movie', title: titleCase(r.title || clean(base)), year: r.year };
  // "Kimi no Na Wa. (Your Name.) [BD 2160p]": the English name in brackets is tried when the first one finds nothing
  const alts = [...name.matchAll(/\(([^()]*)\)/g)].map((x) => altTitle(x[1])).filter((a) => a && a.toLowerCase() !== out.title.toLowerCase());
  if (alts.length) out.alts = alts;
  return out;
}

function isVideo(file) { return VIDEO_EXT.has(path.extname(file).toLowerCase()); }
function isTemp(file) { return TEMP_EXT.has(path.extname(file).toLowerCase()); }
/** An unfinished MP4 (or subtitle file) that Home Stream is still writing next to an MKV it is replacing. */
function isPartialOutput(file) { return /\.partial\.(mp4|mks)$/i.test(file); }
function isSample(file, size) { return /(^|[\W_])sample([\W_]|$)/i.test(path.basename(file)) && size < 500 * 1024 * 1024; }

module.exports = { parseMediaPath, titleYear, categoryDir, CATEGORY_DIR, isVideo, isTemp, isPartialOutput, isSample, VIDEO_EXT };
