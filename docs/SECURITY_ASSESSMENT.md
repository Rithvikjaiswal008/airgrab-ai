# Security & Privacy Assessment — AirGrab AI v2.0

## Security Controls Implemented
1. **Transport & Application Encryption:** WebRTC DataChannels use mandatory DTLS encryption. On top of that, AirGrab performs an ephemeral **ECDH P-256** key exchange and encrypts sensitive control payloads (including temporary facial embeddings) with **AES-256-GCM** using fresh 96-bit random IVs.
2. **One-Time Device Trust with SAS Verification:** First-time connections display a deterministic **6-digit Short Authentication String (SAS)** derived from both devices' SHA-256 identity key fingerprints to help detect active MITM substitution.
3. **Transfer Gate:** File contents are **never sent** in the `offer`. Streaming begins strictly after the receiving device completes fresh liveness + 1-to-1 facial matching and returns `accept`.
4. **Replay & Abuse Prevention:** Bounded `ReplayCache` tracks `sessionId:nonce` tuples; sessions expire automatically (default 60s, configurable 25–180s); per-peer and per-socket `RateLimiter` throttles message bursts.
5. **Safe File Handling:** `sanitizeFilename` strips POSIX/Windows directory prefixes (`../`, `..\\`), null bytes, control chars, forbidden characters, and Windows reserved names (`CON`, `PRN`, `AUX`, `NUL`, `COM1-9`, `LPT1-9`). Relative folder paths cap nesting depth. Duplicate filenames increment safely (`file (1).ext`).
6. **File Integrity:** Incremental streaming **SHA-256** verifies every file byte-for-byte on receipt before presenting or finalizing disk writes.
7. **Hardened Web/Desktop Config:** Server blocks directory traversal outside `web/` and sets `X-Content-Type-Options`, `Referrer-Policy`, and `Permissions-Policy`. Tauri 2 enforces an explicit CSP (replacing the prototype's `csp: null`).

## Privacy Guarantees
- Camera frames are processed **locally** in-browser/on-device. Raw photos/videos are never transmitted or saved.
- Temporary 128-d face embeddings exist **only in volatile memory**, require explicit user consent, and are overwritten with zeros (`wipeBiometricTemplate`) immediately after verification, cancellation, error, or expiry.
- Service Worker strictly **excludes** `/ws`, `/health`, `blob:`, biometric payloads, and transferred files from all caches.
- Transfer history stores only metadata (filenames, sizes, peer display name, timestamp, hash status).

## Honest Residual Risks & Limitations
- **Basic Webcam Anti-Spoofing:** EAR blink + head-turn + micro-motion checks deter static printed photos, **not** determined attackers using high-resolution video replays, virtual webcams, or deepfakes.
- **Client-Side Trust Model:** In a peer-to-peer architecture where both endpoints are user-controlled, a tampered/modified receiver binary could bypass its own local face gate. AirGrab verifies that *honest devices* enforce identity gating.
- **Unsigned Desktop Binaries:** Generated desktop builds are unsigned until you configure Apple Developer ID / Windows Authenticode signing keys.
- **Do not rely solely on webcam face matching** for regulated, high-value, or classified secrets.
