# Deploying & Operating HomeStream

Setup, media layout, and day-to-day operation. For changing the code, see [AGENTS.md](../AGENTS.md).

---

## Prerequisites

| Dependency | Requirement | Notes |
|---|---|---|
| **Node.js** | v20+ LTS (v22/v24 tested) | No `npm install` needed for core runtime |
| **FFmpeg & FFprobe** | FFmpeg 6+ on `PATH` (or configured via `ffmpegPath`/`ffprobePath`) | Used for probing, lossless remuxing, subtitle extraction, thumbnails, and fallback transcoding |
| **GPU (Optional)** | NVIDIA NVENC, Intel QSV, AMD AMF, or Apple VideoToolbox | Auto-detected at startup; only needed for incompatible codecs or bandwidth caps. For Raspberry Pi / CPU-only hosts, convert incompatible files ahead of time or set `"allowSoftwareTranscode": true`. |

Quick check commands:
```bash
node -v
ffmpeg -version
ffprobe -version
```

---

## Fast Deployment Steps (Agent Checklist)

### Step 1 — Clone & Initialize Config
```bash
git clone https://github.com/<owner>/HomeStream.git
cd HomeStream
cp config.example.json config.json
```

### Step 2 — Configure `config.json`
Edit `config.json` for the target host (never commit `config.json`):

```json
{
  "mediaDirs": [
    "./Media"
  ],
  "port": 8420,
  "tmdbApiKey": "YOUR_FREE_TMDB_V3_API_KEY",
  "language": "en-US",
  "subtitleLanguages": "all",
  "fetchSubtitles": false,
  "directOnly": "auto",
  "optimize": "cache",
  "replaceAfterMinutes": 0,
  "cacheDir": "",
  "cacheLimitGB": 300,
  "minFreeGB": 50,
  "rescanMinutes": 10,
  "allowSoftwareTranscode": false
}
```

| Field | Recommended Value | Description |
|---|---|---|
| `mediaDirs` | Array of paths (default `["./Media"]`) | One or more folders HomeStream watches recursively for video files |
| `port` | `8420` | Local HTTP port for LAN browsers, phones, and Samsung TVs |
| `tmdbApiKey` | Free key from `themoviedb.org/settings/api` | Required for posters, backdrops, episode stills, ratings, and descriptions (optional — HomeStream still plays files without it). When moving a media folder, move its hidden `.homestream` folder too; otherwise HomeStream downloads missing artwork again after a scan |
| `language` | `"en-US"` | Metadata language |
| `subtitleLanguages` | `"all"` or `["en", "es"]` | Subtitle languages shown in the player menu (`"all"` shows every language) |
| `fetchSubtitles` | `false` | Opt-in background online subtitle lookup (local sidecar/embedded subtitles always work) |
| `directOnly` | `"auto"` | `"auto"` enables bare-minimum mode automatically on weak hosts (Raspberry Pi / small Linux ARM SBC ≤ 4 cores, ≤ 2 CPU cores, or ≤ 4 GiB RAM): direct file playback + text subtitle processing only, disabling live transcoding/remuxing, background prep/replace, PGS OCR, clip conversion, WebP/thumb decoding, full-file damage scans, and seek previews. Override with `true`/`false`, `--direct-only`/`--no-direct-only`, or `HOMESTREAM_DIRECT_ONLY=1`/`0`. |
| `optimize` | `"cache"` / `"replace"` / `"off"` | `"cache"` builds lossless iPhone-ready MP4 copies in `data/optimized/`; `"replace"` remuxes MKVs to MP4 in place; `"off"` disables background prep (forced to `"off"` when `directOnly: true`) |
| `cacheLimitGB` | `300` (or `20` on small drives) | Max disk space for prepared copies before LRU cleanup |
| `allowedHosts` | `[]` | Extra host names the LAN listener answers to (others get 403, against DNS rebinding). IPs, single-label names, and `.local`/`.lan`/`.home`/`.internal`/`.ts.net` always work |
| `minFreeGB` | `50` | Minimum free space to preserve on disk |
| `allowSoftwareTranscode` | `false` (`true` if no GPU) | Enables `libx264` CPU fallback when no hardware encoder is detected |

### Step 3 — Fetch Local 7TV Watch Party Emotes (Optional, Recommended)
HomeStream serves Watch Party emotes from local RAM (`/emotes/*`) with zero runtime third-party CDN calls:
```bash
node tools/fetch-7tv.js
```
This downloads the top 100 static & animated 7TV WebP emotes (~8.5 MB) into `public/emotes/`.

### Step 4 — Create Media Folders & Place Media
See [Where to Put Media & Naming Conventions](#where-to-put-media--naming-conventions) for the exact folder structure and naming rules.

### Step 5 — Open Firewall & Start HomeStream

**Windows (Recommended — background tray app + auto-start on login):**
```cmd
setup.bat
```
Or, if Node.js, FFmpeg, and `config.json` are already configured:
```cmd
Install-HomeStream.cmd
```
- Tray CLI controls: `HomeStreamTray.exe --restart` and `HomeStreamTray.exe --quit`
- Foreground test mode: `node server.js` (or `start.bat` / `stop.bat`)
- Windows Firewall rule (LAN HTTP): allow inbound TCP `8420` on Private profile.

**Linux / Raspberry Pi (`systemd` service):**
```ini
[Unit]
Description=HomeStream Personal Media Server
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=/opt/HomeStream
# Direct-only mode auto-enables on Raspberry Pi / low-power hosts ("directOnly": "auto");
# pass --direct-only or --no-direct-only to force on or off.
ExecStart=/usr/bin/node /opt/HomeStream/server.js
Restart=on-failure
RestartSec=3
Environment=NODE_ENV=production

[Install]
WantedBy=multi-user.target
```
```bash
sudo systemctl daemon-reload
sudo systemctl enable --now homestream
```

### Step 6 — Verify Deployment
```bash
curl -fsS http://127.0.0.1:8420/api/status?brief=1
curl -fsS http://127.0.0.1:8420/api/library | head -c 300
curl -fsS http://127.0.0.1:8420/api/party/info
```
Expected:
- `/api/status?brief=1` returns JSON containing `"tmdb"`, `"watching"`, `"jobs"`.
- `/api/library` returns JSON containing `"items"` and `"rows"`.
- `/api/party/info` returns `{"party":null}`.
- Logs are written to `data/server.log` and playback diagnostics to `data/play.log`.

---

## Where to Put Media & Naming Conventions

Place media inside any folder listed in `config.json` → `mediaDirs` (default: `./Media/`). HomeStream watches recursively and automatically indexes new files once downloads finish writing (~30–60s settle check via `lib/arriving.js`).

### Recommended Directory Layout
```text
Media/
├── Movies/
│   ├── Dune Part Two (2024)/
│   │   ├── Dune.Part.Two.2024.2160p.WEB-DL.mp4
│   │   ├── Dune.Part.Two.2024.2160p.WEB-DL.en.srt
│   │   └── Dune.Part.Two.2024.2160p.WEB-DL.zh.srt
│   └── Inception (2010)/
│       └── Inception.2010.1080p.BluRay.mkv
├── TV Shows/
│   └── Breaking Bad/
│       ├── Season 01/
│       │   ├── Breaking.Bad.S01E01.Pilot.mkv
│       │   └── Breaking.Bad.S01E02.Cat's.in.the.Bag.mkv
│       └── Season 02/
│           └── Breaking.Bad.S02E01.mkv
└── Anime/
    └── Frieren Beyond Journey's End/
        ├── Season 01/
        │   ├── Frieren - S01E01 - The Journey's End.mkv
        │   └── Frieren - S01E02.mkv
        └── Specials/
            └── Frieren - S00E01.mkv
```

### Parsing & Categorization Rules (`lib/parse.js` & `lib/library.js`)
- **Movies vs. TV Shows vs. Anime:**
  - Files with episode markers (`S01E02`, `1x02`, `Episode 02`, ` - 02 `) are grouped as **Shows**. ` - 06.5 ` or `S01E06.5` comes between episodes 6 and 7.
  - A year before the episode number is part of the show's name (`Show (2024) - 01`). A year at the end marks a movie (`Movie - 2 (2024)`).
  - To keep a remake and its original apart, put each series' premiere year on all of its files, in every season (`Show (1999) - S01E01`, `Show (2024) - S03E01`).
  - A dated file joins the show already in the library when TMDB's year for it is the same (within a year), so adding years to new downloads moves nothing. The year appears in the title only while the library has two shows of the same name.
  - Shows tagged as Japanese animation on TMDB appear in the **Anime** tab. Anime films stay under **Movies**.
  - Browse shows **Movies**, **TV Shows**, and **Anime** (with matching tabs on Samsung TV).
  - Multiple files for the same movie (e.g., 4K HDR + 1080p) appear as selectable **Versions** on the movie's details page.
  - Multiple files for the same episode (same show, season, and episode number, with lengths within 5%) share one watch position and watched mark per profile. Movie versions keep their own.
- **External Sidecar Subtitles:**
  - Supported formats: `.srt`, `.vtt`, `.ass`, `.ssa`.
  - Place in the same folder with the exact video stem plus language code:
    - `<video>.en.srt`, `<video>.eng.srt` → English
    - `<video>.zh.srt`, `<video>.chs.srt`, `<video>.zh-Hans.srt` → Chinese (Simplified)
    - `<video>.zh-Hant.srt`, `<video>.cht.srt` → Chinese (Traditional)
    - `<video>.ko.srt`, `<video>.kor.srt` → Korean
    - `<video>.ja.srt`, `<video>.jpn.srt` → Japanese
  - Embedded MKV/MP4 subtitles (including styled `.ass` + attached fonts for JASSUB and Blu-ray PGS picture subtitles via Tesseract OCR) are extracted automatically.
- **Universal Zero-Transcode Format Tip (for Raspberry Pi / low-CPU hosts):**
  - MP4 container (`+faststart`), H.264 or HEVC (8-bit or 10-bit HDR10), AAC / AC-3 / E-AC-3 audio (≤ 5.1) direct-plays across Windows, Mac, iPhone, Android, and Samsung TVs with near-zero CPU.
  - Run `node tools/convert-universal.js` to batch-convert oversized Blu-ray remuxes or AV1 files to universal MP4s overnight (auto-pauses whenever anyone watches).

---

## Operating & Using Key Features

### Before restarting

Follow the restart checks in [AGENTS.md](../AGENTS.md#critical-rules) (rule 2). Subtitle timing resumes automatically from saved progress on Windows.

### Triggering a Library Rescan or Fixing a Title Match
- HomeStream auto-detects added/deleted files. To force a rescan on LAN:
  - Use `POST /api/rescan` from the home origin (`http://<lan-ip>:8420`, or the PC's plain, `.local`, or `.lan` name), or restart the server.
- To fix a mismatched title in the UI: open the title's Details page on LAN → click **Wrong title? / Fix the title** → pick the right entry from the TMDB results (or use the typed title). Later episodes of that show follow the fix.

### Damaged State Files
- `library.json`, `progress.json`, `profiles.json`, `clips.json`, and the accounts, sessions, settings, and progress under `data/remote/` keep a last good copy as `<name>.bak` (`lib/state.js`). A file damaged by a power cut is set aside as `<name>.bad-<time>` and read from that copy; look for `[state]` lines in the log. To reset one on purpose, stop the server and delete the file; its `.bak` is not restored. Save any new state file through `lib/state.js`.

### Search by Japanese or Romaji Name
- Web search (`public/search-core.js`) matches the displayed title and `aka` in `/api/library`: file and folder titles, TMDB's original name, and TMDB's alternative titles for Japan.
- Titles matched before this was added get their TMDB names in the background after the next restart (one request each). Failed requests are retried after a later scan.
- The Samsung TV search (`tools/tv/src/tv.js`) matches the same `aka` names, but not romaji spelling variants. `search-core.js` avoids post-Chrome-56 features so the TV build can `require` it.

### Enabling Outside-the-Home Sharing (HTTPS + HTTP/2)
1. Open HomeStream from a LAN browser and click **Sharing** (top-right antenna icon).
2. Enter a free DuckDNS subdomain + token (`duckdns.org`).
3. Add user accounts (mark the owner account with **This is me**; friends get separate watch progress).
4. Toggle **Share outside my home** ON. HomeStream automatically obtains/renews a Let's Encrypt TLS certificate, starts the HTTPS/HTTP2 listener on TCP `8443`, and opens router port `8443`/`443` via UPnP (or instructs you on manual TCP port forwarding).
5. All sharing credentials, certs, and sessions are stored locally under `data/remote/` (never commit).

### Watch Party Workflow
- **Host:** Click **Watch Party** (top-right) → **Start a Watch Party** → copy the invite link (or let signed-in users click **Join** on the `Active Watch Party` banner) → play any movie or episode normally, or click **Start Party** on the banner once titles are queued to start or resume from where you stopped.
- **Queue:** The host adds titles from their details pages (up to 20), or a show's unwatched episodes at once. It is kept in memory and ends with the party or a server restart. `POST /api/party/queue` is host-only: `{title, files: [{fileId, sub}]}` adds in that order and returns `{added}`, `{remove: id}` removes, `{move: id, before: id}` moves one above another (`before: 0`: to the end), `{take: id}` names the entry about to play and returns its file's current `{fileId, itemKey}` (or `{missing: true}` when the file isn't there), and `{clear: true}` empties it. Files already waiting are not added twice; they move in line with the rest until the host has moved an entry, and after that they stay put. The title that is playing is not added, and nothing joins above its entry. When the host starts a title, its entry (in any version) becomes the playing one; a title without an entry is added at the top, even past the 20, or below when a show goes on with its next episode at the end of the queue. The host's player goes down the list, playing watched entries too. Played entries stay and count toward the 20, with `playing: true` during playback and `watched: true` from the point where the library counts a video as watched. Entries whose file is missing are marked `missing: true`, checked every few seconds, and the host's player passes over them. Viewers receive only the names and these marks.
- **Viewers:** Open the invite URL (`/party/<token>`), or click **Join** on the home page's banner, then pick a name and join. Playback syncs to sub-second accuracy over Server-Sent Events (`/api/party/events`) with automatic drift correction, individual audio/dual-subtitle selection, docked Twitch/Kick-style Stream Chat, 7TV animated emotes, and toggleable floating reactions. Viewers get the host's player, styled subtitles included.
- **Roles:** The server assigns them. Anyone on the home network or signed in is a **user**, also through the invite link, and can play, pause and seek for everyone (`POST /api/party/control`, carried out by the host's player). Anyone else with the link is a **guest**, whose playback controls are locked. Only the host picks what plays, manages the queue, removes people, shares the link and ends the party. The home network needs no sign-in, so everyone on your Wi-Fi counts as a user.
- **Samsung TVs:** Open the TV app and select the `Active Watch Party` row to join in sync with floating chat/emote overlays. A TV joins as a user: play, pause and seek on the remote work for the whole party.

### Deploying the Samsung Tizen TV App
1. On the Samsung TV: open **Apps** → press `1 2 3 4 5` on the remote → enable **Developer Mode** → set Host PC IP to your server's LAN IP → reboot the TV.
2. From Windows PowerShell on the server:
   ```powershell
   powershell -NoProfile -ExecutionPolicy Bypass -File .\tools\tv\install-tv.ps1 -TvIp <TV_LAN_IP> -Server http://<PC_LAN_IP>:8420 -Outside https://<your-name>.duckdns.org:8443
   ```
3. The installed `.wgt` shell (`tools/tv/app/boot.js`) fetches `public/tv/tv.js` and `public/tv/tv.css` from the server on every launch, so future UI updates arrive automatically with no TV reinstall.
4. TVs from 2023 on (Tizen 7+) need a Samsung certificate. `install-tv.ps1` only creates a Tizen developer certificate, so it cannot sign for them.
5. Test the TV UI in any desktop browser at `http://<PC_LAN_IP>:8420/tv/index.html` (arrow keys, Enter, Backspace).
