# Troubleshooting Guide — AirGrab AI v2.0

### Camera permission denied or unavailable
- Ensure you are opening `http://localhost:8000` or an `https://` URL. Chrome/Edge/Safari block webcam access on plain `http://<LAN-IP>:8000`.
- Check macOS **System Settings → Privacy & Security → Camera** or Windows **Settings → Privacy → Camera**.
- Verify no other application (Zoom/Teams/FaceTime) holds exclusive access to the webcam.

### No nearby devices appear
- Confirm both devices are connected to the same Wi-Fi network or hotspot with **client/AP isolation disabled**.
- Verify both devices use the same **Discovery Workspace** string under **Settings**.
- Make sure `node server/server.js` is running and reachable (check **Diagnostics → Signaling Server**).
- For native desktop builds, allow UDP port `45872` on Windows Defender Firewall / macOS Firewall.

### Face not recognized / Liveness timeout
- Face a light source so your face is evenly lit (watch for the HUD **Low light warning**).
- Keep exactly **one face** centered inside the frame.
- Blink firmly and turn your head slightly left or right when prompted.
- If legitimate matches occasionally fail due to different webcam optics between laptops, gently raise **Face Matching Threshold** in Settings (e.g., `0.48 → 0.52`). Lower values are stricter.

### AI Vision models fail to load
- First load fetches `@mediapipe/hands` and `face-api.js` weights from `cdn.jsdelivr.net`. Ensure internet/firewall allows access on the first run; after caching by the Service Worker, subsequent loads are fast.

### Transfer stuck or disconnected
- Corporate/university Wi-Fi networks often block direct WebRTC peer connections. Try a phone hotspot or local home Wi-Fi.
- Re-check **Diagnostics → Peer-to-Peer (WebRTC)** and **Signaling Server**.
