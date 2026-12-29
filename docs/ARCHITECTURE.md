# Architecture Decisions — AirGrab AI v2.0

## 1. Zero-Bundler Native ES Modules
Keeping the frontend as pure ES modules (`web/js/*.js`) rather than introducing Vite/Webpack/React keeps startup instantaneous, installation size minimal, debugging trivial, and lets the app work directly inside Tauri 2 (`frontendDist: "../web"`) or any static HTTPS server with zero compilation step.

## 2. Three-Layer Zero-Peer-ID Discovery
- **Bundled WebSocket Signaling Server (`server/server.js`)**: Pure built-in Node.js (`http`, `crypto`, `fs`, `os`), RFC 6455 WebSocket implementation, zero npm dependencies. Groups devices by workspace name, deduplicates sockets by device ID, and relays only WebRTC SDP/ICE signaling.
- **Same-Host `BroadcastChannel`**: Lets multiple AirGrab tabs/windows on the same machine discover each other immediately even offline without a server.
- **Tauri 2 UDP LAN Broadcast (`src-tauri/src/discovery.rs`)**: Broadcasts `_airgrab._udp` style beacons on UDP port `45872` across Windows ↔ macOS on the same Wi-Fi/hotspot without external mDNS daemons. `Info.plist` includes `NSLocalNetworkUsageDescription` and `NSBonjourServices`.

## 3. Tauri 2 Over Electron
Tauri 2 uses the OS native webview (WebView2 on Windows, WKWebView on macOS), resulting in installers roughly 10–15 MB instead of 100+ MB Electron bundles and significantly lower idle RAM/CPU usage. Both WebView2 and WKWebView support WebRTC, Web Crypto, and camera access (with `NSCameraUsageDescription` configured). Trade-off: WKWebView lacks Chromium's File System Access API (`showDirectoryPicker`), so macOS desktop falls back cleanly to Blob downloads (and future versions can add native Rust `rfd` save dialogs).

## 4. Incremental Streaming SHA-256 & Chunked Transfer
Removing the prototype's `50 MiB` cap and full-file `arrayBuffer()` read eliminates browser tab OOM crashes on large files. Files are read and hashed in slices (2 MiB hash chunks, configurable 16–256 KiB WebRTC transfer chunks with `bufferedamountlow` backpressure).
