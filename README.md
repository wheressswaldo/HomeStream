# HomeStream

HomeStream streams movies, shows, and home videos from folders on your own computer. Start an episode on your phone, pick your profile on the TV, and pick up where you left off. Host a Watch Party to stay in sync with friends, or share a single highlight clip with an expiring link.

![Choosing a profile and hovering over a movie to reveal Play, Details and My List](docs/media/library-tour.gif)

[Setup](#setup) · [Profiles](#profiles-and-browsing) · [Subtitles](#subtitles) · [Control Center](#control-center) · [Game Clips](#game-clips) · [Sharing](#sharing) · [Watch Party](#watch-party) · [Samsung TV](#samsung-tv)

## Setup

### Windows

1. Clone or download this repository to a drive with room for your media cache.
2. Run [setup.bat](setup.bat). It installs Node.js and FFmpeg with WinGet if missing, prompts for your media folder and optional TMDB key, opens port `8420` on private networks, and installs the background tray app.
3. Open [http://localhost:8420](http://localhost:8420) on the host. To open HomeStream on a phone on the same Wi-Fi, right-click the tray icon and choose **Copy address for phones**.

### macOS, Linux, or manual Windows setup

Install Node.js 20+ and FFmpeg 6+ (verify `node -v`, `ffmpeg -version`, and `ffprobe -version`). The server uses only Node's built-in modules, with no `npm install` needed.

Copy [config.example.json](config.example.json) to `config.json` and point `mediaDirs` at your folders:

```json
{
  "mediaDirs": ["/mnt/media"],
  "optimize": "cache",
  "cacheLimitGB": 20
}
```

Start the server with `node server.js`, then open `http://localhost:8420` on the host or `http://<host-lan-ip>:8420` from another device (Safari on iPhone/iPad, Chrome on Android). Depending on your router and device, the PC's name may work too, as `http://<pc-name>.local:8420` or `http://<pc-name>.lan:8420`. Keep the host awake while anyone is watching.

### Organize your files

HomeStream watches subfolders recursively and waits for downloads to settle before indexing. A release year helps match movies. To keep a remake apart from the original show, put each series' premiere year on all of its files (`Show (1999) - S01E01.mkv`, `Show (2024) - S01E01.mkv`). For series, use `S01E02` markers or numbered files inside a season folder (`Season 01/01 - Pilot.mkv`). If a title matches the wrong release, open its details on your home network and click **Wrong title?**.

```text
Media/
├── Movies/
│   ├── Afterglow (2025).mp4
│   ├── Afterglow (2025).en.srt
│   └── Afterglow (2025).es.srt
├── TV Shows/
│   └── Low Tide/Season 01/Low Tide S01E02.mkv
└── Anime/
    └── Orbit/Season 01/Orbit S01E01.mkv
```

Add a free [TMDB API key](https://www.themoviedb.org/settings/api) under `tmdbApiKey` for posters, backdrops, ratings, and episode descriptions. HomeStream caches downloaded artwork and episode stills in `<mediaDir>/.homestream/` when the folder is writable, falling back to `data/` on read-only mounts.

## Profiles and browsing

Pick a profile the first time you open HomeStream, or choose **Add profile** to start a separate watch history and **My List** (up to eight profiles per group). Devices on your home network and the remote owner account share the home group; each guest account under [Sharing](#sharing) gets its own group.

Open **Manage profiles** in a browser to pick from 30 preset animal portraits, an accent color, and default audio and subtitle languages. A track you pick during playback overrides the profile default for that title.

Each browser remembers the profile you pick and opens it next time. Click your portrait at the top right to switch profiles. Signing out of a guest or remote owner account also forgets its profile. The Samsung TV app asks every time it opens.

![All 30 animal portraits and profile settings](docs/media/portraits.png)

Open **Browse** for **Movies**, **TV Shows**, and **Anime** (with matching tabs on Samsung TV). Use the bars under the featured hero to switch titles, hover or focus a poster to play, open details, or toggle **+ My List**, and hover or drag the player seek bar to preview nearby frames before seeking. On a TV, press Left or Right while playing to see the frame at each step; playback jumps there shortly after the last press.

Search ignores accents and punctuation (`spiderman`, `wall e`), accepts words in any order together with a year or genre (`batman 2022`), and also finds a title by its release's own name or its original and romaji names from TMDB (`Shingeki no Kyojin` or `進撃の巨人` for *Attack on Titan*). In the browser, romaji spelling variants such as `toukyou`/`tokyo` and `wo`/`o` count as the same.

On a title's page, the check beside an episode marks it watched or not watched; **Mark all as watched** does a whole season, and movies have their own **Mark as watched**. On the TV, press Down from an episode for the same choices. Versions of the same episode (such as 1080p and 4K) share one place and watched mark. If a title was recognized wrongly, click **Wrong title?** on your home network and pick the right one from the TMDB results.

Keyboard shortcuts in the player:

| Key | Action |
|---|---|
| `Space` or `K` | Play or pause |
| `←`/`→` or `J`/`L` | Skip back or forward 10 seconds |
| `,`/`.` | Step one frame back or forward while paused |
| `<`/`>` | Slow down or speed up playback |
| `↑`/`↓` | Raise or lower the volume by 5% |
| `M` | Mute or unmute |
| `C` | Turn subtitles off or back on |
| `F` | Toggle full screen |
| `S` | Skip an intro or ending song |
| `Esc` | Go back |

## Subtitles

Open the subtitle menu during playback to select one language or check two at once for dual subtitles. Every viewer in a Watch Party chooses their own audio and subtitle tracks independently.

![Selecting English, adding Chinese, and watching with both lines visible](docs/media/dual-subtitles.gif)

HomeStream reads embedded tracks (including styled `.ass` subtitles with attached fonts and Blu-ray PGS picture tracks via built-in OCR) and sidecar `.srt`, `.vtt`, `.ass`, or `.ssa` files placed beside the video with a matching filename stem plus language code (such as `Movie.en.srt`, `Movie.es.srt`, `Movie.zh-Hans.srt`, or `Movie.zh-Hant.srt`). All subtitle languages show by default; set `subtitleLanguages` to an array like `["en", "es"]` in `config.json` to filter the menu.

On Windows hosts, the background timing pass checks subtitle cues against voice activity without transcribing audio, pausing automatically while anything plays and resuming from saved progress:

- Timing fixes for embedded tracks are saved in `data/subs-corrected/`, leaving original video files untouched.
- Original sidecar files are backed up to `data/subs-timing-backup/` before rewriting.
- Uncertain matches are logged in `data/subs-timing-report.txt`. Set `"subtitleTiming": false` in `config.json` to disable it.

## Control Center

On the host computer, click the activity icon at the bottom right of the library or open [http://localhost:8420/control](http://localhost:8420/control). The page refreshes every five seconds and stays restricted to the host.

![Control Center showing sample CPU and memory use, subtitle timing, media preparation, and pending counts](docs/media/control.png)

Charts retain up to an hour of in-memory host CPU, memory, media traffic, free space, and (on NVENC hosts) NVIDIA GPU usage; hover over a sparkline to inspect individual samples. Expand **Pending** to view queued timing, media preparation, and OCR jobs. Use **Pause preparation** to halt background remuxing without interrupting playback or clip exports, or **Clear idle cache** to free prepared copies older than a day while leaving originals and clips untouched.

## Game Clips

Drop recordings into `Media/Game Clips/` inside the HomeStream folder (or configure `clipsDir` in `config.json`). Recordings stay as they are: HomeStream compresses only the part you share or save, into an H.264/AAC MP4 up to 1080p, with the first audio track (the one the preview plays). This requires a hardware encoder or `allowSoftwareTranscode: true`. If your browser cannot play a recording, **Make it playable** replaces it with an MP4; that converts all of it and requires at most one audio track and no embedded subtitles.

1. On the host, click the gamepad icon at the bottom right of the library or open [http://localhost:8420/clips](http://localhost:8420/clips) to browse and play recordings. Titles and descriptions stay private to the host.
2. Set the start and end of the part you want and preview it.
3. With [outside sharing](#sharing) enabled, pick **1 hour**, **24 hours**, or **7 days**, and click **Share**. A spinner shows while the selected part is compressed, then its link appears. **Save without a link** only makes the clip. The original recording and any existing links stay intact.

![Game Clips Studio compressing 30 seconds chosen from a 10-minute sample recording](docs/media/clips.png)

Anyone with a clip link can watch or download that clip without access to your library. Creating a new link replaces the previous one for that clip, **Revoke** stops access immediately, and restarting HomeStream expires all temporary clip links.

## Sharing

Outside access is off by default. On your home network, click **Sharing**, enter a free [DuckDNS](https://www.duckdns.org/) subdomain and token, create accounts for friends (marking only your own account **This is me**), and turn on **Share outside my home**.

HomeStream obtains and renews a Let's Encrypt TLS certificate automatically, serves HTTPS (HTTP/2 and HTTP/1.1) on port `8443`, and attempts UPnP port forwarding (showing manual router steps if UPnP is unavailable). Test the address from mobile data, as many routers block loopback connections to their own public IP.

Keep port `8420` private to your LAN. Devices on the home network can edit Sharing settings and view saved account passwords, while Control Center and Game Clips Studio are limited to the host PC. Never commit `config.json`, `data/`, media folders, or TV signing certificates.

## Watch Party

Click **Watch Party** to start a room, copy the invite link for friends, and play any movie or episode normally. Everyone picks a display name and stays synced to the host over Server-Sent Events with automatic drift correction. Chat messages float across the screen and stay readable in the collapsible Stream Chat panel. Ending the party invalidates the invite link.

Anyone on your home network or signed in joins as a user; everyone else with the link is a guest. User controls only work while the host is connected.

| | Host | User | Guest |
|---|---|---|---|
| Chat, view queue, change own audio and subtitles | Yes | Yes | Yes |
| Play, pause and seek | Yes | Yes | No |
| Choose what plays, manage queue, kick, share the link, end the party | Yes | No | No |

To line up what plays next, use **Queue unwatched** on a show's page, the queue button beside an episode, or **Add to the Watch Party queue** on a movie's page, then click **Start Party** on the `Active Watch Party` banner to play from the queue (or pick up where you stopped). The queue holds up to 20 titles and continues half-watched ones where you left off. Missing files turn red and are skipped. Only the host can drag entries to reorder or edit them; everyone else sees the list.

![The queue above the chat: a watched episode, the one playing highlighted, and four titles waiting](docs/media/watch-party-queue.png)

![Messages rise over Low Tide and fade while the conversation stays visible in Stream Chat](docs/media/watch-party-floating-chat.gif)

Run `node tools/fetch-7tv.js` once to download an optional pack of 7TV static and animated emotes served directly from your host.

## Samsung TV

Preview the [TV interface](http://localhost:8420/tv/index.html) in a desktop browser with the arrow keys, Enter, and Backspace. On a Samsung Tizen TV (2018+ / Tizen 4.0+):

![Moving the TV remote focus between profiles and Add profile](docs/media/samsung-tv.gif)

1. Open **Apps** on the TV, enter `12345` on the remote, turn on **Developer Mode**, set the Host PC IP to your server's LAN IP, and restart the TV.
2. From PowerShell in the HomeStream folder, run the installer with your TV's IP:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\tools\tv\install-tv.ps1 -TvIp <TV_LAN_IP>
```

Keep `tools/tv/cert/` so future installs use the same signing certificate. The installed `.wgt` shell loads the TV interface from your HomeStream server on every launch, so UI updates arrive automatically without reinstalling.

## Playback and configuration

HomeStream direct-plays original files whenever the client supports the container and codecs, remuxes compatible streams without re-encoding when only the container or audio needs adjustment, and falls back to hardware (or optional CPU) transcoding only when required.

On low-power hosts — Raspberry Pi / small Linux ARM boards (≤ 4 cores), hosts with ≤ 2 CPU cores, or systems with ≤ 4 GiB RAM — HomeStream automatically enables **direct-only mode** (`"directOnly": "auto"`). Direct-only mode serves files untouched and keeps text subtitle processing (embedded `.vtt`/`.ass` + fonts and sidecar `.srt`/`.vtt`), while turning off live transcoding and remuxing, background media preparation, Blu-ray picture OCR, subtitle voice timing, clip conversion, WebP re-encoding, and live seek-bar previews. Devices that cannot natively play a file format show an error instead of triggering conversion. Force it on or off on any host with `"directOnly": true` / `false`, `--direct-only` / `--no-direct-only`, or `HOMESTREAM_DIRECT_ONLY=1` / `0`.

| Setting in `config.json` | Default | What it controls |
| --- | --- | --- |
| `mediaDirs` | `["./Media"]` | Folders HomeStream watches recursively for movies and shows. |
| `port` | `8420` | Local HTTP port for LAN devices and Samsung TVs. |
| `tmdbApiKey` | `""` | Optional TMDB v3/v4 key for artwork, ratings, and episode info. |
| `language` | `"en-US"` | Preferred metadata language. |
| `subtitleLanguages` | `"all"` | `"all"` to show every subtitle language, or an array such as `["en", "es"]`. |
| `fetchSubtitles` | `false` | Opt-in background online subtitle lookup (`subdlApiKey` optional). |
| `directOnly` | `"auto"` | `"auto"` turns on bare-minimum direct playback + text subtitles on Raspberry Pi / weak hardware (≤ 2 cores or ≤ 4 GiB RAM); set `true` or `false` (or `--direct-only` / `--no-direct-only`) to override. |
| `subtitleTiming` | `true` | Windows background voice-alignment pass for subtitles. |
| `optimize` | `"cache"` | `"cache"` builds iPhone-ready MP4 copies; `"off"` converts only on demand; `"replace"` remuxes MKVs to MP4 in place and deletes the original MKV. |
| `cacheDir` | `""` | Custom directory for prepared copies (defaults to `data/optimized/`). |
| `cacheLimitGB` / `minFreeGB` | `300` / `50` | Maximum prepared-copy cache size and minimum free drive space. |
| `allowedHosts` | `[]` | Extra names that may open the LAN address, such as your own domain pointing at this PC. IP addresses, computer names, and `.local`/`.lan`/`.ts.net` names always work. |
| `clipsDir` | `""` | Custom Game Clips folder (defaults to `Media/Game Clips/`). |
| `allowSoftwareTranscode` | `false` | Set `true` to enable `libx264` CPU fallback when no GPU encoder is available. |
| `rescanMinutes` | `10` | Interval between safety-net full library scans. |

See [docs/DEPLOY.md](docs/DEPLOY.md) for deployment checklists, `systemd` service setup, and operating notes, and [AGENTS.md](AGENTS.md) for rules on changing the code. The screenshots and GIFs above use fictional sample titles and staged UI captures.
