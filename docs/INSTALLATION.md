# Installation Guide — AirGrab AI v2.0

## Option A: Run Web / PWA Locally (Fastest)
1. Install **Node.js 18 or newer** from https://nodejs.org.
2. Open a terminal in the project root (`AirGrab-Desktop-Build/`).
3. Start the built-in static + discovery + signaling server (zero npm packages required!):
   ```bash
   node server/server.js
   ```
4. Open `http://localhost:8000` in Chrome, Edge, or Chromium-based browser.
5. To install as a desktop/standalone PWA, click **Install AirGrab App** in the sidebar (or the browser install icon in the URL bar).

### Using Two Separate Laptops Over Wi-Fi (Browser Mode)
Modern browsers only allow webcam access (`getUserMedia`) on `http://localhost` / `127.0.0.1` or `https://`.
- For **same-machine testing**, open two tabs at `http://localhost:8000`.
- For **two separate laptops on Wi-Fi**, either:
  - Expose `http://localhost:8000` behind HTTPS (e.g., Caddy local HTTPS, Cloudflare Tunnel, or ngrok) and open that HTTPS URL on both laptops, OR
  - Install the **Native Desktop App** (Option B).

## Option B: Build Native Desktop Installers (Windows & macOS)
1. Install prerequisites from https://v2.tauri.app/start/prerequisites/:
   - **Node.js 18+**
   - **Rust (`rustup`)**
   - **macOS:** Xcode Command Line Tools (`xcode-select --install`)
   - **Windows:** Visual Studio C++ Build Tools & WebView2 Runtime
2. Run:
   ```bash
   npm install
   npm run build
   ```
3. Outputs appear inside `src-tauri/target/release/bundle/`:
   - Windows: `.exe` (NSIS installer) and `.msi`
   - macOS: `.dmg` (Apple Silicon `aarch64-apple-darwin` or Intel `x86_64-apple-darwin`)

## Option C: Cloud Build via GitHub Actions (No Local Rust Needed)
1. Push the repository (including `.github/workflows/build.yml`) to GitHub.
2. Go to **Actions → Build AirGrab AI Desktop Installers → Run workflow**.
3. Download the three compiled artifacts:
   - `AirGrab-AI-windows-x64` (EXE & MSI)
   - `AirGrab-AI-macos-apple-silicon` (ARM64 DMG)
   - `AirGrab-AI-macos-intel` (x64 DMG)
4. Note: Builds are unsigned by default; sign/notarize before public distribution.
