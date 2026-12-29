# User Manual — AirGrab AI v2.0

## End-to-End Touchless Transfer Workflow
1. **Launch AirGrab AI** on both laptops on the same Wi-Fi network or hotspot.
2. **Automatic Discovery:** Compatible laptops appear automatically in **Nearby Devices** (no Peer ID copy/paste). Confirm both laptops use the same **Discovery Workspace** name in Settings (default: `local-default`).
3. **One-Time Trust Pairing:** Click **Connect** on a device card. Verify the **6-digit SAS code** matches on both screens, then click **Trust This Device**. Future sessions auto-connect when enabled.
4. **Enable Biometric Consent & Camera:** Check consent and open **AI Vision → Start Camera** on both laptops. Wait until Model Status shows **Ready**.
5. **Select Files:** Go to **Send Files**, then drag-and-drop one or multiple files, a folder, or click **Choose Files / Choose Folder**.
6. **Grab (Sender):** Hold a **Closed Fist ✊** in front of the sender webcam until the progress ring fills. Complete the randomized liveness prompt (blink + slight head turn). Your file enters the active **Grabbed** state (default 60s expiry). *No file bytes are transmitted yet.*
7. **Move:** Walk to the receiving laptop.
8. **Release (Receiver):** Hold an **Open Palm 🖐️** in front of the receiving webcam and complete the fresh liveness prompt. AirGrab verifies that your fresh facial embedding matches the sender's encrypted temporary template.
9. **Encrypted Transfer & Integrity:** Only after verification passes does encrypted chunk-by-chunk transfer begin. Each file is verified using streaming **SHA-256** and saved directly to your chosen folder (or ready via **Download** in **Receive Files**).

## Gesture Reference
| Gesture | Action |
|---|---|
| ☝️ Index Point | Highlight/select a file in your queue |
| 🤏 Pinch | Select/hold focused item |
| ✊ Closed Fist | Grab selected files & verify sender identity |
| 💨 Hand Move | Shows carrying animation while session is active |
| 🖐️ Open Palm | Verify recipient identity & receive file |
| ✌️ Two Fingers (V) | Cancel active pending transfer |
| Neutral | No action |

## Running Diagnostics
Open **Diagnostics** in the sidebar and click **Run All Tests**. Every test executes real checks and reports `PASS`, `WARNING`, `FAIL`, or `NOT TESTED` with actionable fix suggestions.
