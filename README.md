# PopcornJam

> Zero-bloat, original-quality 2-person local movie streaming & synchronized watch-party web app.

Run a single CLI command pointing to any local movie file on your Windows laptop, share a private link with a friend, and watch together in real time with **zero quality loss** whenever possible, rolling on-the-fly HLS buffering, and smooth democratic play/pause/seek sync.

---

## Highlights

- **Original Quality Lock** — Streams H.264/AAC untouched (`-c copy`), remuxes only unsupported audio (AC3/EAC3/DTS → stereo AAC), and falls back to hardware-accelerated **NVIDIA `h264_nvenc`** (with automatic `libx264` fallback) only when the video codec itself is incompatible with Chrome.
- **Rolling On-the-Fly HLS** — Generates temporary MPEG-TS segments lazily only when the Guest joins, keeps disk usage bounded with automatic segment eviction, and protects against mid-movie starts by tracking `#EXT-X-MEDIA-SEQUENCE`.
- **Smart Auto-Pause Shield** — Detects real Guest buffering stalls (with a 2.5s debounce and 3.5s post-transition suppression to prevent flicker), pauses both viewers softly, and auto-resumes when recovered — plus a Host **Override / Keep Playing** button.
- **Democratic JAM Sync** — NTP-style clock offset sync, echo-loop prevention, 4s drift correction engine (soft `playbackRate` catch-up + hard seek), action toasts, and a dynamic Lobby pre-buffer gate (**45s / 3 min / 5 min**).
- **Split-Path Hosting** — Host plays directly via `localhost` (0 upload waste) while the Guest connects through a tunnel (`cloudflared` or reverse proxy).
- **Basic-Laptop Friendly UI** — Pure Vanilla HTML/CSS/JS with local `hls.js` (`/vendor/hls.min.js`), **zero `backdrop-filter: blur()`**, GPU-only reaction animations (`transform: translate3d` + `opacity`), Screen Wake Lock API, and custom full-movie timeline seekbar.
- **Hardened & Clean Teardown** — Strict loopback + secret verification for Host routes, optional 4-digit PIN gate with rate limiting, 2-viewer slot lock with refresh reclamation, path-traversal protection on `/hls/*`, and Windows-safe `ffmpeg.exe` + `temp/` cleanup on exit.

---

## Architecture

```text
[Host Browser]  ──── HLS (.m3u8 / .ts) ────► http://localhost:4000   (0 upload waste)
                ◄─── Socket.IO Control ────►

[Guest Browser] ──── HLS (.m3u8 / .ts) ────► https://<TUNNEL_URL>    (cloudflared / OCI)
                ◄─── Socket.IO Control ────►
```

### Project Structure

```text
.
├── package.json       # Dependencies: express, socket.io, hls.js
├── server.js          # CLI parser, auth middleware, Host/Guest/HLS routes, shutdown hooks
├── media.js           # ffprobe inspection, codec matrix, keyframe lookup, rolling FFmpeg HLS
├── rooms.js           # Canonical room state, NTP sync, debounce, buffer shield, 2-slot auth
├── public/
│   ├── index.html     # PIN gate, shared Lobby, player shell, custom controls & reaction bar
│   ├── player.js      # hls.js integration, offset math, drift engine, echo guard, wake lock
│   └── style.css      # Flat dark minimal UI (no backdrop-filter), GPU-composited animations
└── temp/              # Ephemeral rolling HLS segments (auto-created & auto-purged)
```

---

## Requirements

- **Node.js** v18+ LTS
- **FFmpeg & ffprobe** available in your system `PATH`
  - Verify: `ffmpeg -version` and `ffprobe -version`
  - Check NVENC encoder support: `ffmpeg -hide_banner -encoders | findstr h264_nvenc`
- **Desktop Google Chrome** (or Chromium-based browser) for Host and Guest

---

## Quick Start

```bash
npm install
```

### 1. Start a tunnel (for remote Guest)

In a separate terminal:

```bash
cloudflared tunnel --url http://localhost:4000
```

Copy the generated `https://*.trycloudflare.com` URL.

### 2. Launch PopcornJam

```bash
node server.js "<path-to-movie>" --port 4000 --pin 1234 --public-url https://<generated>.trycloudflare.com
```

| Flag | Default | Description |
| :--- | :--- | :--- |
| `<path-to-movie>` | *(required)* | Absolute or relative path to your local movie file (`.mp4`, `.mkv`, etc.) |
| `--port` | `4000` | Local HTTP port for Host and tunnel target |
| `--pin` | *(none)* | Optional 4-digit PIN gate for the Guest invite link |
| `--public-url` | `http://localhost:<port>` | Public HTTPS base URL printed in the Guest invite link |

### 3. Join & Watch

- **Host:** Open the printed `Host URL` (`http://localhost:4000/host?key=...`) on your machine.
- **Guest:** Send the printed `Guest URL` (`https://<tunnel>/j/<roomId>`) and PIN (if enabled).
- Wait for the Lobby pre-buffer cushion to reach **45s** (or switch to **3 min / 5 min** for shaky Wi-Fi), then click **Start Watch Party**.

### 4. Clean Shutdown

Click **Kill Jam** in the player or press `Ctrl+C` in the terminal — `ffmpeg` stops cleanly and `./temp/` is purged automatically.

---

## Codec Decision Matrix

| Source Video / Audio | Mode | Video | Audio |
| :--- | :--- | :--- | :--- |
| H.264 (`yuv420p`) + AAC / MP3 / none | `DIRECT_COPY` | `-c:v copy` | `-c:a copy` |
| H.264 (`yuv420p`) + AC3 / EAC3 / DTS / etc. | `AUDIO_REMUX` | `-c:v copy` | AAC stereo 192k |
| HEVC / 10-bit / AV1 (with NVENC) | `NVENC_COMPAT` | `h264_nvenc` (CUDA if supported) | Copy or AAC stereo |
| HEVC / 10-bit / AV1 (no NVENC) | `X264_FALLBACK` | `libx264 -preset veryfast` | Copy or AAC stereo |

---

## Keyboard Shortcuts

| Key | Action |
| :--- | :--- |
| `Space` | Play / Pause |
| `ArrowLeft` / `ArrowRight` | Skip -10s / +10s |
| `F` | Toggle Fullscreen (keeps reactions, toasts & controls visible) |
| `M` | Mute / Unmute |

---

## Troubleshooting

- **`DNS_PROBE_FINISHED_NXDOMAIN` on Guest:** Some ISP DNS resolvers fail to resolve brand-new `trycloudflare.com` subdomains. Set the Guest's DNS to Cloudflare (`1.1.1.1`) / Google (`8.8.8.8`) in Windows Wi-Fi settings, or enable Secure DNS in Chrome.
- **Host Windows Tip:** Keep your laptop plugged in and prevent sleep during playback.

---

## Roadmap

- [ ] Subtitle track selection (SRT / VTT external & embedded soft subs)
- [ ] Audio track switcher for multi-language `.mkv` files
- [ ] Optional Oracle Cloud Always Free VM reverse-tunnel guide (`frp` / WireGuard + Caddy)
- [ ] Multi-room / playlist queue support
- [ ] Mobile-friendly touch controls & layout polish
- [ ] Automated startup script (`start.ps1`) combining `cloudflared` + `server.js`

---

## License

MIT © PopcornJam Contributors
