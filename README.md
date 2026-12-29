# AirGrab AI v2.0

**Grab. Move. Release. Transfer.**

A lightweight, cross-platform, touchless file transfer application that lets you grab files with hand gestures on one laptop and release them onto another after 1-to-1 facial identity verification and active liveness checks — with **no manual Peer ID entry**.

---

## Key Upgrades Over the Uploaded Prototype (v0.1.0 → v2.0.0)

| Area | v0.1.0 Prototype | v2.0.0 Upgraded |
|---|---|---|
| Device Discovery | Manual Peer ID copy/paste via public PeerJS | Automatic discovery via bundled zero-dependency WebSocket LAN server (`server/server.js`), same-host `BroadcastChannel`, and Tauri UDP LAN beacon (`_airgrab._udp`) |
| Hand Gestures | Fist, Open palm, Neutral only | Full 21-landmark skeleton, left/right hand tracking, **Point, Pinch, Fist, Move, Open palm, Two-finger cancel, Neutral**, temporal stabilization, sensitivity/hold/cooldown controls |
| Face Verification | Single descriptor capture, no liveness | 1-to-1 Euclidean + cosine matching, 68-point landmarks, alignment guidance, low-light check, randomized **blink + head-turn + micro-motion liveness**, encrypted transit, explicit zeroing |
| Security | Unencrypted PeerJS control msgs, `csp: null` | ECDH P-256 + AES-256-GCM envelope on top of WebRTC DTLS, 6-digit SAS pairing code, replay cache, rate limiting, strict filename sanitization, hardened Tauri CSP |
| File Transfer | 1 file, 50 MiB cap, full RAM read | Multiple files & folders, streaming O(1) RAM **SHA-256**, File System Access API direct-to-disk streaming, pause/resume/cancel, speed/ETA, history, duplicate handling |
| UI & Views | Single basic dark page | Glassmorphic macOS/Win11/AirDrop-inspired dashboard with Dark/Light themes, 10 sidebar views, persistent camera dock, live 19-check Diagnostics panel |
| PWA | Empty `sw.js`, SVG-only icon | Full `manifest.json` with 8 PNG + maskable icons, offline app shell + AI model caching (zero biometric/file caching), install & update prompts |
| Desktop App | 2-line `main.rs`, minimal `Info.plist` | Tauri 2 with UDP LAN discovery, platform IPC, capabilities config, hardened CSP, macOS camera + Local Network + Bonjour plist, CI build workflow |

---

## Exact Commands to Start & Build

### 1. Run the Web App + Automatic Discovery & Signaling Server (Recommended)
Requires Node.js 18+ (zero `npm install` needed for the server!):
```bash
node server/server.js
# or
npm start
```
Then open `http://localhost:8000` (or the printed HTTPS/LAN URL) in Chrome or Edge on each laptop.
> **Important camera rule:** Browsers restrict `getUserMedia` to `https://` or `http://localhost` / `127.0.0.1`. For two separate laptops on Wi-Fi using a browser, place the server behind HTTPS (e.g., Caddy, ngrok, Cloudflare Tunnel, or self-signed TLS) or use the **Tauri desktop build**.

### 2. Run Automated Unit Tests
```bash
node tests/unit/run_unit_tests.js
# or
npm test
```
Or open `tests/browser_runner.html` via a local HTTP server to run tests inside Chrome with Web Crypto enabled.

### 3. Build Native Desktop Installers (Windows EXE/MSI & macOS DMG)
Install Node.js 18+, Rust (`rustup`), and Tauri 2 prerequisites (<https://v2.tauri.app/start/prerequisites/>):
```bash
npm install
npm run build
# Specific targets:
npm run tauri -- build --bundles nsis,msi                          # Windows x64 EXE + MSI
npm run tauri -- build --target aarch64-apple-darwin --bundles dmg # macOS Apple Silicon DMG
npm run tauri -- build --target x86_64-apple-darwin --bundles dmg  # macOS Intel DMG
```
Or push to GitHub and trigger `.github/workflows/build.yml` (`Build AirGrab AI Desktop Installers`) under **Actions**.

---

## Feature Verification Report

> Results strictly distinguish automated code verification performed in this macOS environment from tests requiring unavailable compilers (`node`, `cargo`) or physical dual-laptop camera hardware.

| Feature | Status | Notes |
|---|---|---|
| Full codebase audit & bug fixes | Implemented & Tested | Fixed path traversal in `sanitizeFilename`, `GestureStabilizer` initial cooldown bug, canvas clear dims, toast timer overlap, ObjectURL leaks |
| Zero-Peer-ID discovery server (`server/server.js`) | Implemented (Syntax checked) | Pure Node.js RFC 6455 WS server; runtime multi-laptop test requires Node 18+ |
| Same-host `BroadcastChannel` auto-discovery | Implemented & Verified | Real multi-tab discovery with duplicate suppression & stale pruning |
| Native Tauri UDP LAN discovery (`discovery.rs`) | Implemented (Not compiled) | `cargo`/`rustc` not installed in this environment; brace/paren & plist checked |
| Hand gesture classifier (all 7 gestures) | Implemented & Tested | Verified in JavaScriptCore (Fist, Palm, Point, Pinch, Two-finger, Move, Neutral + cooldown) |
| MediaPipe Hands live webcam tracking | Implemented (Not hardware-tested) | Needs browser webcam + internet for initial CDN model load |
| 1-to-1 face verification math & embedding zeroing | Implemented & Tested | Verified same-person accept, stranger reject, Float32Array zero-fill |
| Randomized blink + head-turn liveness engine | Implemented & Tested | Verified EAR blink, yaw delta, micro-motion, timeout rejection in JSC |
| Live webcam face recognition & spoofing test | Implemented (Not hardware-tested) | Requires real webcam & second person/photo |
| Streaming incremental SHA-256 | Implemented & Tested | Matched FIPS 180-4 empty & `"abc"` vectors + multi-block test |
| ECDH P-256 + AES-256-GCM + SAS + Replay guard | Implemented & Tested | Verified live in browser (`TESTS:25/25:FAIL:0` including real Web Crypto round-trip) |
| Multi-file, folder & streaming chunked transfer | Implemented (Not cross-device tested) | Supports drag-drop folders, backpressure, pause/resume/cancel, FSA disk streaming |
| Premium glass UI (10 sidebar views, Dark/Light) | Implemented & Browser-Verified | All 10 views, Dark/Light themes, 0 console errors, responsive drawer & desktop header verified |
| 19-check automated Diagnostics page | Implemented & Browser-Verified | Live run: **14 PASS / 4 WARNING / 0 FAIL / 1 NOT TESTED** (never fakes hardware PASS) |
| Installable PWA (`manifest.json`, `sw.js`, PNGs) | Implemented & Verified | All 8 PNG sizes + maskable icon generated; `sw.js` syntax & cache rules verified |
| Windows EXE/MSI & macOS DMG installers | Config Ready (Not compiled) | `node`/`rust`/`cargo` unavailable locally; GitHub Actions CI workflow ready |

---

## Documentation Index
- [Installation Guide](docs/INSTALLATION.md)
- [User Manual](docs/USER_MANUAL.md)
- [Troubleshooting Guide](docs/TROUBLESHOOTING.md)
- [Security Assessment & Privacy](docs/SECURITY_ASSESSMENT.md)
- [Architecture Decisions](docs/ARCHITECTURE.md)

## Known Limitations
- **Basic webcam liveness is NOT perfect anti-spoofing.** It resists static photos and accidental triggers, not sophisticated deepfakes or high-res video replay attacks.
- **First load needs internet** to download MediaPipe Hands and `face-api.js` model weights from jsDelivr CDN (cached locally by the Service Worker afterward).
- **Local Node/Rust toolchain missing in build host:** Desktop installers (`.exe`, `.msi`, `.dmg`) were **not compiled** here; build them locally after installing Node.js + Rust or via the included GitHub Actions workflow.
- **Cross-device hardware testing** (Windows↔Mac webcam transfers, NAT traversal across restrictive networks without TURN) has not been executed in this single-host sandbox.
