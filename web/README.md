# AirGrab AI — Web & PWA Edition

Run the bundled discovery & signaling server from the project root:

```bash
node server/server.js
```

Open `http://localhost:8000` in Chrome or Edge. No build step or `npm install` is needed for the web app and signaling server.

- Install as an app via your browser's **Install AirGrab App** button or address-bar install icon.
- **Offline support:** The Service Worker caches the app shell and AI model weights after first load. No biometric templates or transferred files are ever cached.
- **Internet requirement:** Needed on first load for MediaPipe Hands and `face-api.js` weights from `cdn.jsdelivr.net`, and optionally for public STUN when crossing NATs. Same-LAN transfers stream directly peer-to-peer over WebRTC.
