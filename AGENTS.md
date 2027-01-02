# AI Agent Guide — HomeStream

For agents changing this codebase. Deploying, configuring, organizing media, or operating a host? Read [docs/DEPLOY.md](docs/DEPLOY.md).

## Architecture Overview

HomeStream is a **zero-npm-dependency Node.js** personal media server (`server.js` + `lib/` + `public/`) backed by `ffmpeg` / `ffprobe`. It needs Node.js 20+ and FFmpeg 6+. All runtime state stays inside `data/` (gitignored), and all user media stays in whatever folders are configured in `config.json`.

| Path | Purpose |
|---|---|
| `server.js` | Main HTTP server (default port `8420`), routing, Range streaming, HLS/VOD serving, SSE events, RAM asset & emote cache |
| `lib/config.js` | Loads `config.json` with safe defaults and discovers `ffmpeg`/`ffprobe` |
| `lib/library.js` | Folder watcher (`Media/`), filename parser (`lib/parse.js`), TMDB/TVMaze metadata fetcher, disk + RAM artwork/still caching |
| `lib/jobs.js` | On-demand remux/transcode VOD engine, background iPhone-compatible MP4 prep, subtitle extraction, disk cache eviction |
| `lib/fmp4.js` | Corrects the time of keyframes that ffmpeg misplaces in re-wrapped pieces |
| `lib/previews.js` | On-demand JPEG previews (keyframes only), two FFmpeg workers, newest request first, and up to 128 cached frames in memory |
| `lib/ffmpeg.js` | Codec/container compatibility matrix, hardware encoder auto-detection (`nvenc`, `qsv`, `amf`, `videotoolbox`, optional `libx264`) |
| `lib/profiles.js` | Watch history, preset portraits, track defaults, and My List by profile, scoped to the household or a remote account |
| `lib/clips.js` and `lib/clips-ui/` | Host studio, on-demand export of a selected part (recordings are never converted in the background), and expiring clip links |
| `lib/control.js` and `lib/control-ui/` | One hour of in-memory host metrics, job estimates, work queues, playback, and cache controls |
| `lib/timing.js` | Windows background timing pass and progress saved in `data/timing.json` |
| `lib/state.js` | Safe reads and writes for JSON state files, with `.bak` recovery |
| `lib/party.js` | Watch Party state machine, sub-second SSE sync, chat, queue, floating reactions, invite-link guest tokens, and roles |
| `lib/remote.js` | Outside-the-home HTTPS (HTTP/2 + HTTP/1.1) server on port `8443`, Let's Encrypt ACME (`lib/acme.js`), DuckDNS, UPnP (`lib/upnp.js`), user accounts |
| `lib/tv.js` | Samsung Tizen AVPlay streaming adapter (MPEG-TS live remux/transcode + TV CORS) |
| `public/tokens.css` | Shared palette, navigation, and interaction styles. Every top bar uses its `.brand` and `.bar-link` classes; keep page styles inside `main` so they cannot change the bar. The party room loads the same file through `/party/tokens.css`. |
| `public/top-actions.js` | Shared top bar buttons (Sharing, Switch profile), the browser's saved profile, and the Sharing dialog; `public/host-bar.js` adds them to host pages |
| `public/accent.js` | Applies the last opened profile's accent color before a page draws |
| `public/player-core.js` and `public/player.css` | Shared video player: streaming, subtitles, audio tracks, and controls |
| `public/party-chat.js` and `public/party-chat.css` | Watch Party chat, queue, viewer list, floating emotes, role permissions, and sending and showing who played, paused or seeked |
| `public/` | Web/mobile SPA (`index.html`, `app.js`, `style.css`, `subs-core.js`, `search-core.js`, `emotes.js`, and `focus.js`, which drops focus after mouse clicks) + Watch Party room (`public/party/`) + Samsung TV UI (`public/tv/`) |
| `tools/` | Optional utilities: `fetch-7tv.js`, `convert-universal.js`, `crop-detect.js`, `tray/`, `tv/` |

## Critical Rules

Update documentation with every change and commit it alongside the change. Keep README.md current for users and [docs/DEPLOY.md](docs/DEPLOY.md) current for operators. Refresh affected screenshots and GIFs in docs/media/ whenever the interface or workflow changes. Use sample data, check the rendered frames and links, and keep personal media, network details, and credentials out of the examples.

1. **Never commit secrets or user data:** Keep `Media/`, `data/`, `config.json`, `COOPERATION.MD`, `tools/tv/cert/`, `tools/tv/tizen-studio*`, `tools/translate/`, `tools/whisper/`, and `public/emotes/*.webp` gitignored.
2. **Never interrupt active viewers on restart:** Before restarting `server.js`, check:
   - Last lines of `data/play.log` and `data/progress.json` (no activity in last 2–3 minutes)
   - `GET http://127.0.0.1:8420/api/party/info` (`party === null`)
   - `GET http://127.0.0.1:8420/api/admin/sharing` (`watching.length === 0`)
   - [Control Center](http://localhost:8420/control) on the host for clip exports and live links. Restarting invalidates all temporary clip links. Check with the owner before expiring a live link.
3. **Samsung TV Chrome 56 / Tizen 4.0 compatibility:**
   - `tools/tv/src/tv.js` and `public/tv/tv.js` MUST stay in sync (wrapped IIFE in `public/tv/tv.js`) and MUST NOT use post-Chrome-56 JS (`?.`, `??`, `{...obj}`, `catch {}`, `.padStart()`, `.flat()`, `.replaceAll()`, `async`/`await`, `AbortController`, `ResizeObserver`) or post-Chrome-56 CSS (`gap`, `inset`, `aspect-ratio`, `min()`/`max()`/`clamp()`, space-separated `hsl()`/`rgb()`).
   - `tools/tv/app/boot.js` MUST remain pure ES5 (`var`, `function`, no `const`/`let`/arrows/templates).
   - Keep `GET /api/status` returning `"tmdb"`, `GET /t/<43>/api/status` returning `401 {"login":true}` with `ACAO: *`, `POST /tvlogin` accepting `text/plain` JSON with `ACAO: *`, and `tv.js` synchronously setting `window.HS_TV_LOADED = true`.
4. **LAN/host-only admin boundary:** Never expose `/api/admin/*`, `/api/rescan`, `/rematch`, `/control`, or `/clips` through `lib/remote.js`. Only `/clip/<token>` serves a shared recording outside the home.
5. **Verify before finishing:** Always run `node --check` on every edited JS file and `node --test test/*.test.js`, then test `/api/status`, `/api/library`, `/party`, and `/tv/` live after changes.
6. **State files:** Save any new state file through `lib/state.js`.
7. **Shared search code:** Keep `public/search-core.js` free of post-Chrome-56 features so the TV build can `require` it.
