# Tesla Video Drive

Stream live video in your Tesla while driving — bypassing the Drive Mode browser restriction.

A diagnostic **probe** to map Tesla browser capabilities, a fully-functional **Twitch live stream client**, and a **local video library** that streams the phone's own video files to the car over the phone's WiFi hotspot — all using only what the embedded Chromium provides.

**Disclaimer**: Watching video while driving is **dangerous and illegal** in most jurisdictions. This project is purely a technical research exercise to explore the limits of Tesla's Drive Mode browser restrictions. Do not use it while operating a vehicle. The author assumes no responsibility for misuse.

---

## Background

The Tesla browser runs on **QtWebEngine** (embedded Chromium). It is accessible in both Park and Drive modes — but with restrictions:

- `<video>` elements are **paused** immediately in Drive (last frame frozen, audio continues)
- `getUserMedia` returns an error (microphone blocked at compile time)
- Certain Chromium APIs are limited or missing

This project demonstrates how to work around these limitations using only what the browser provides.

## Architecture

```
                     ┌──────────────────────┐
                     │    Tesla Browser      │
                     │  (QtWebEngine)        │
                     │                       │
                     │  ┌─────────────────┐  │
                     │  │  JSMpeg (WebGL)  │  │
                     │  │  render → canvas │  │
                     │  └────────┬────────┘  │
                     │           │           │
                     │  ┌────────┴────────┐  │
                     │  │  <audio> MP3    │  │
                     │  └────────┬────────┘  │
                     └───────────┼───────────┘
                                 │ WSS / HTTP
                                 │
                    ┌────────────┴────────────┐
                    │    Node.js (Express)     │
                    │                         │
                    │  ┌───────────────────┐  │
                    │  │ yt-dlp → Twitch/YouTube   │  │
                    │  │ ffmpeg → MPEG1-TS │──┼──→ WSS
                    │  │ ffmpeg → MP3 audio│──┼──→ HTTP
                    │  └───────────────────┘  │
                    └─────────────────────────┘
```

Pages:

| URL | Description |
|-----|-------------|
| `/probe/` | Browser capability diagnostic — tests APIs, codecs, WebGL, mic |
| `/twitch-client/` | Full Twitch client — JSMpeg 30fps, OAuth, audio sync |
| `/video/` | Local video library — streams the phone's own files to the Tesla over its WiFi hotspot |
| `/youtube/` | Playback of any YouTube link through the same JSMpeg canvas pipeline (Drive-safe) |
| `/play/` | WebCodecs player — H.264 → canvas via `VideoDecoder` (needs HTTPS), JSMpeg fallback on plain HTTP |

## Requirements

- Node.js 18+
- ffmpeg + ffprobe (with libmp3lame and mpeg1video support)
- [yt-dlp](https://github.com/yt-dlp/yt-dlp) — **bundled automatically**: if it is not on the PATH, the server downloads the official binary into `bin/` on first start. Manual install (`pip install yt-dlp`) is only a fallback.

## Installation

### 1. System dependencies

The server requires **ffmpeg/ffprobe** on your system. **yt-dlp is bundled**: if no system copy is found, the server downloads the official single-file binary for your platform/architecture into `bin/` (git-ignored) on first start — or run it explicitly:

```bash
npm run setup   # downloads bin/yt-dlp now instead of at first start
```

```bash
# Debian/Ubuntu
sudo apt install ffmpeg
# pip install yt-dlp        # optional fallback (bundled download is preferred)

# macOS
brew install ffmpeg yt-dlp

# Windows (scoop)
scoop install ffmpeg yt-dlp
# or download manually: https://ffmpeg.org / https://github.com/yt-dlp/yt-dlp
```

Verify ffmpeg is available (yt-dlp can be checked at `GET /api/health` once the server is running):
```bash
ffmpeg -version | head -1
yt-dlp --version   # may be missing on a fresh clone until npm run setup / first start
```

### 2. Node dependencies

```bash
git clone https://github.com/madpowah/tesla-video-drive.git
cd tesla-video-drive
npm install
cp .env.example .env
```

Edit `.env` with your Twitch app credentials (see [Configuration](#configuration)).

### 3. Start

```bash
npm start
```

The server starts on `http://localhost:8742`.

### Apache reverse proxy (optional)

If you want HTTPS (required for WebSocket on Tesla):

```
ProxyPass / http://127.0.0.1:8742/
RewriteCond %{HTTP:Upgrade} =websocket [NC]
RewriteCond %{HTTP:Connection} =upgrade [NC]
RewriteRule /(.*) ws://127.0.0.1:8742/$1 [P,L]
ProxyTimeout 300
```

## Configuration

| Variable | Description |
|----------|-------------|
| `PORT` | Server port (default: 8742) |
| `TWITCH_CLIENT_ID` | Twitch app client ID |
| `TWITCH_CLIENT_SECRET` | Twitch app client secret |
| `TWITCH_REDIRECT_URI` | OAuth redirect URI (default: `http://localhost:8742/api/twitch/callback`) |
| `YT_DLP` | yt-dlp binary path (default: bundled `bin/yt-dlp` if present, else `yt-dlp` on PATH; auto-downloaded on first start if neither exists) |
| `FFMPEG` / `FFPROBE` | ffmpeg/ffprobe binary paths (defaults: `ffmpeg` / `ffprobe` on PATH) |
| `HOST` | Bind address (default: `0.0.0.0` — required so the car can reach the phone over the hotspot) |
| `VIDEO_DIR` | Folder with the videos to serve (default: `videos/`, created automatically) |

### Setting up Twitch OAuth

1. Go to [dev.twitch.tv/console/apps](https://dev.twitch.tv/console/apps)
2. Click **Register Your Application**
3. Name: anything (e.g. "Tesla Browser")
4. OAuth Redirect URL: `http://YOUR_SERVER:8742/api/twitch/callback`
5. Category: **Application Integration**
6. Copy **Client ID** and **Client Secret** into `.env`

## API Endpoints

### Probe / health

| Method | Endpoint | Description |
|--------|----------|-------------|
| `POST` | `/api/probe-report` | Receive browser diagnostic data (JSON body) |
| `GET` | `/api/health` | Dependency check — yt-dlp/ffmpeg/ffprobe paths + versions, video count |

### Local video library

| Method | Endpoint | Description |
|--------|----------|-------------|
| `GET` | `/api/videos` | List video files in `VIDEO_DIR` |
| `GET` | `/api/network` | LAN addresses + port to open in the Tesla browser |
| `GET` | `/api/video/meta?file=X` | Duration/resolution of a file (ffprobe) |
| `WS` | `/ws/video?file=X&quality=720&start=0` | MPEG1-TS video stream via WebSocket |
| `GET` | `/api/video/audio?file=X&start=0` | MP3 audio companion stream |
| `GET` | `/api/video/file?file=X` | Raw file with HTTP Range support (native `<video>` mode) |
| `GET` | `/api/video/fmp4?file=X&quality=720&start=0` | Fragmented-MP4 H.264 stream for the WebCodecs player (remux when already H.264, else transcode) |
| `POST` | `/api/video/upload` | Upload a video from the phone browser into `VIDEO_DIR` (raw body, `X-File-Name` header) |

### YouTube

| Method | Endpoint | Description |
|--------|----------|-------------|
| `GET` | `/api/youtube/info?url=X&quality=720` | Title and duration of a YouTube link (resolved with yt-dlp) |
| `WS` | `/ws/youtube?url=X&quality=720` | MPEG1-TS video stream via WebSocket (30 FPS canvas) |
| `GET` | `/api/youtube/audio?url=X` | MP3 audio companion stream |
| `GET` | `/api/youtube/fmp4?url=X&quality=720` | Fragmented-MP4 H.264 stream for the WebCodecs player |

### Twitch

| Method | Endpoint | Description |
|--------|----------|-------------|
| `WS` | `/ws/mpeg1?channel=X&quality=720` | MPEG1-TS video stream via WebSocket |
| `GET` | `/api/live-audio?channel=X` | MP3 audio stream |
| `GET` | `/api/twitch/live?channel=X` | Check if channel is live |
| `GET` | `/api/twitch/status?channel=X` | Channel title and viewer count |
| `GET` | `/api/twitch/login` | OAuth login redirect |
| `GET` | `/api/twitch/callback` | OAuth callback |
| `GET` | `/api/twitch/follows?token=X` | Fetch followed channels |

### Quality presets

`?quality=360|480|720|1080` maps to ffmpeg scale `640:360|854:480|1280:720|1920:1080`.

## How it works

### Probe (`/probe/`)

A standalone diagnostic page that systematically tests the Tesla browser's capabilities:

- User-Agent, Chromium/WebKit version
- WebSocket, WebGL, Canvas 2D, createImageBitmap
- MediaSource Extensions, VideoDecoder (WebCodecs)
- WebAssembly, ServiceWorker, AudioContext
- H.264, H.265, VP8, VP9 codec support
- Microphone access (getUserMedia)
- Auto-submits a report to the server via `sendBeacon`

### Twitch Client (`/twitch-client/`)

Uses a two-pipe architecture to bypass the `<video>` restriction:

**Video**: `yt-dlp` resolves the Twitch stream URL → `ffmpeg` encodes to MPEG1-TS → WebSocket binary → **JSMpeg** (pure JS + WebGL decoder) → canvas at 30fps

**Audio**: Separate HTTP stream → `ffmpeg` encodes to low-bitrate MP3 → native `<audio>` element (Tesla doesn't block audio)

The video waits for audio to start playing before launching, then compensates for the audio endpoint's ~5s buffer delay by seeking forward.

### Video Library (`/video/`)

Serves video files stored on the phone (default `videos/`, configurable with `VIDEO_DIR`) to the Tesla browser over the WiFi hotspot the phone shares with the car.

**Setup:**

1. Put your videos (`.mp4`, `.mkv`, `.avi`, `.mov`, `.webm`, …) in `videos/` on the phone.
2. Start the phone's WiFi hotspot and connect the Tesla to it.
3. Run `npm start` on the phone (Termux or similar — the server binds `0.0.0.0`, so it is reachable from the hotspot network).
4. The startup log prints the exact URL, e.g. `http://192.168.43.1:8742/video/`. Open it in the Tesla browser. The same URL is shown on the `/video/` page under **Open on the Tesla**.

**Playback modes:**

- **Canvas mode (default, Drive-safe):** `ffmpeg` transcodes the local file to MPEG1-TS at 30fps → WebSocket → JSMpeg decodes to a `<canvas>`; a separate MP3 stream feeds a native `<audio>` element for sound. This avoids the `<video>` element that Tesla pauses in Drive mode. Supports play/pause, seeking, quality (360–1080p) and volume.
- **Native mode (Park only):** the raw file is served with HTTP Range support into a normal `<video>` element with native controls. Simpler and higher quality, but does not work while driving.

If the car cannot reach the phone, check that the hotspot does not have **AP/client isolation** enabled (it blocks devices on the same hotspot from talking to each other) and that port `8742` is not firewalled.

### YouTube (`/youtube/`)

Plays any YouTube link (`watch?v=…`, `youtu.be/…`, `shorts/…`, `live/…`) through the same Drive-safe pipeline as the Twitch client:

**Video**: `yt-dlp` resolves the page into direct DASH stream URLs → `ffmpeg` encodes to MPEG1-TS at 30fps → WebSocket → **JSMpeg** → canvas

**Audio**: separate HTTP stream → `ffmpeg` encodes to MP3 → native `<audio>` element

Only YouTube URLs are accepted (everything else is rejected server-side). Resolved stream URLs are cached for 10 minutes, so one Play press costs a single yt-dlp resolution instead of three. Quality presets (360–1080p) match the other players. `ffmpeg` must be on the server's PATH (or set `FFMPEG`); `yt-dlp` is **bundled** — if no system copy exists the server downloads the official binary into `bin/` on first start (or run `npm run setup`), and the same bundled binary serves the Twitch client too. Some ffmpeg builds (notably static binaries) cannot resolve the CDN hostnames at all; in that case the server resolves the host itself and hands ffmpeg the IPv4 address with an explicit `Host:` header (disable with `YT_NO_IP_REWRITE=1`).

### WebCodecs Player (`/play/`)

On recent Tesla software (2026.14.1+ ships Chromium 140), the browser exposes **WebCodecs**. This page uses it when available:

**Video**: server remuxes (copies) H.264 to fragmented MP4 — transcoding to H.264 only when the source is not already H.264 at/below the chosen height → browser demuxes with mp4box.js → `VideoDecoder` → `<canvas>` (no `<video>` element, Drive-safe, up to 1080p)

**Audio**: the same separate MP3 stream as the other players → native `<audio>`

Two hard limitations, both shown on the page's diagnostics box:

- WebCodecs requires a **secure context (HTTPS or localhost)**. Over a plain-HTTP hotspot IP it is unavailable, and the player automatically falls back to the JSMpeg MPEG-1 path (exactly like the Twitch/YouTube pages). To use the H.264 path in the car, expose this server behind an HTTPS tunnel/domain.
- The demux/decode is Chromium-only (the Tesla browser qualifies; desktop Firefox/Safari do not).

Run `/probe/` first: `VideoDecoder` + `isSecureContext` rows tell you which path your car/browser will take.

### Why MPEG1?

MPEG1 with inter-frame compression (P-frames) is ~5x more efficient than sending full JPEG/WebP frames:

| Metric | JPEG frames | MPEG1 + JSMpeg |
|--------|:-----------:|:--------------:|
| FPS | 25 | **30** |
| Bandwidth | ~1.4 Mbps | **~0.8 Mbps** |
| Inter-frame compression | No | Yes |
| GPU acceleration | No | WebGL |

### Key bypass insight

The `<video>` element is hooked by Tesla's system — they call `video.pause()` at the OS level, and `drawImage(video, canvas)` produces a black frame when the source is paused. The solution: **never use `<video>`**. Send individual frames (or MPEG1 transport stream) over WebSocket, decode client-side, and render on a `<canvas>`.

## Probe results (Tesla Chromium)

| API | Status |
|-----|:------:|
| WebSocket | Available |
| Canvas 2D | Available |
| WebGL | Available |
| createImageBitmap | Available |
| MediaSource (MSE) | Limited codecs |
| WebCodecs | Not available |
| WebRTC | Not available |
| getUserMedia | Blocked (compile-time) |
| WebAssembly | Available |

## Known limitations

- **Microphone**: `getUserMedia` is blocked at the Chromium compilation level. Not bypassable from JavaScript.
- **Audio latency**: ~5s delay between video and audio (separate HTTP endpoint buffering)
- **No native controls**: Volume, playback, and sync must be controlled via the custom UI
- **ffmpeg dependency**: The server requires ffmpeg on the path with mpeg1video and libmp3lame support

## License

MIT
