'use strict';

/**
 * AirGrab AI — Facial Presence & Identity Verification Engine (face-api.js)
 *
 * Two modes:
 *   - 'any' (default): Fast local face-presence detection via tinyFaceDetector (190 KB)
 *     + 68 landmarks (80 KB). Allows ANY visible face to grab/release files with hand
 *     gestures. NO face embedding ever leaves the device.
 *   - 'strict': Full 1-to-1 facial identity embedding comparison (faceRecognitionNet,
 *     lazy-loaded only when selected) + optional randomized blink/head-turn liveness.
 *
 * Privacy: Raw frames never leave the device. Temporary embeddings in 'strict' mode are
 * kept only in volatile memory and explicitly zeroed after verification.
 */

import { estimateHeadPose, evaluateFaceAlignment, LivenessSession } from './liveness.js';

const FACE_MODEL_BASE = 'https://cdn.jsdelivr.net/gh/justadudewhohacks/face-api.js@0.22.2/weights';

export class FaceVerifier {
  constructor(store) {
    this.store = store;
    this.ready = false; // Detection + landmarks ready
    this.recognitionReady = false; // 128-d faceRecognitionNet ready
    this.lastDetection = null;
    this.lastPose = null;
    this.lastAlignment = null;
    this.activeLiveness = null;
  }

  /**
   * Initializes lightweight face detector + landmarks immediately.
   * Only downloads the larger 6.4 MB recognition net when strict 1:1 matching is enabled.
   */
  async init(needRecognition = null) {
    if (typeof window === 'undefined' || !window.faceapi) {
      throw new Error('face-api.js library failed to load (check internet/CDN access).');
    }
    const fa = window.faceapi;
    const wantRec = needRecognition === null ? this.store.settings.faceMode === 'strict' : needRecognition;

    if (!this.ready) {
      await Promise.all([
        fa.nets.tinyFaceDetector.loadFromUri(FACE_MODEL_BASE),
        fa.nets.faceLandmark68TinyNet.loadFromUri(FACE_MODEL_BASE),
      ]);
      this.ready = true;
    }
    if (wantRec && !this.recognitionReady) {
      await fa.nets.faceRecognitionNet.loadFromUri(FACE_MODEL_BASE);
      this.recognitionReady = true;
    }
    return true;
  }

  async ensureRecognitionModel() {
    if (!this.recognitionReady) {
      await this.init(true);
    }
  }

  /**
   * Lightweight periodic detection for live overlay, alignment guidance, and face count.
   * Uses a forgiving scoreThreshold (0.42) so ordinary laptop webcams work reliably.
   */
  async detectOverlay(videoEl) {
    if (!this.ready || !window.faceapi) return null;
    const fa = window.faceapi;
    const dets = await fa
      .detectAllFaces(videoEl, new fa.TinyFaceDetectorOptions({ inputSize: 224, scoreThreshold: 0.42 }))
      .withFaceLandmarks(true);

    const fw = videoEl.videoWidth || 640;
    const fh = videoEl.videoHeight || 480;

    if (!dets.length) {
      this.lastDetection = null;
      this.lastPose = null;
      this.lastAlignment = { aligned: false, message: 'No face visible — look toward the camera.' };
      return { count: 0, detection: null, detections: [], pose: null, alignment: this.lastAlignment, score: 0 };
    }

    // In 'any' mode pick the largest/most prominent face cleanly
    const primary = dets.slice().sort((a, b) =>
      (b.detection.box.width * b.detection.box.height) - (a.detection.box.width * a.detection.box.height)
    )[0];

    const pose = estimateHeadPose(primary.landmarks.positions);
    const alignment = evaluateFaceAlignment(primary.detection.box, fw, fh, pose);
    this.lastDetection = primary;
    this.lastPose = pose;
    this.lastAlignment = alignment;

    return {
      count: dets.length,
      detection: primary,
      detections: dets,
      pose,
      alignment,
      score: Math.round(primary.detection.score * 100),
    };
  }

  /**
   * Fast 'Any Face' presence verification: confirms at least one visible face is looking
   * toward the camera within a short window (retries smoothly without blink/turn timeouts).
   */
  async verifyFacePresence(videoEl, timeoutMs = 4500, onUpdate = () => {}) {
    if (!this.ready || !window.faceapi) {
      throw new Error('Face detector is still loading. Wait a moment and retry.');
    }
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const res = await this.detectOverlay(videoEl);
      if (res && res.count >= 1) {
        return { verified: true, count: res.count, score: res.score, mode: 'any' };
      }
      onUpdate({ livenessActive: true, instruction: 'Look at the camera so a face is visible…', progress: 0.4 });
      await new Promise(r => setTimeout(r, 140));
    }
    throw new Error('No face detected in front of the camera. Center your face and try again.');
  }

  /**
   * Strict 1-to-1 identity verification: optional randomized blink + head-turn liveness,
   * then extracts a fresh 128-d facial identity embedding.
   */
  async verifyLiveAndExtract(videoEl, onUpdate = () => {}) {
    await this.ensureRecognitionModel();
    if (!this.recognitionReady || !window.faceapi) {
      throw new Error('Face recognition model failed to load.');
    }

    const requireLiveness = Boolean(this.store.settings.requireLiveness);
    if (requireLiveness) {
      const session = new LivenessSession({
        timeoutMs: 16000,
        earBlinkThreshold: 0.23,
        yawDeltaThreshold: 0.11,
      });
      this.activeLiveness = session;
      onUpdate({ livenessActive: true, instruction: session.instruction, progress: 0 });

      while (true) {
        const res = await this.detectOverlay(videoEl);
        if (!res || res.count === 0) {
          onUpdate({ livenessActive: true, instruction: 'Face not visible — center your face.', progress: session.getStatus().progress });
          await new Promise(r => setTimeout(r, 120));
          if (Date.now() - session.startedAt > session.timeoutMs) {
            this.activeLiveness = null;
            throw new Error('Face not visible during liveness verification.');
          }
          continue;
        }
        if (res.count > 1) {
          this.activeLiveness = null;
          throw new Error('Multiple faces detected. Only one person may be visible in Strict Mode.');
        }

        const st = session.update(res.pose, Date.now());
        onUpdate({
          livenessActive: true,
          instruction: st.instruction,
          progress: st.progress,
          pose: res.pose,
        });

        if (st.failed) {
          this.activeLiveness = null;
          throw new Error(st.failReason || 'Liveness verification failed.');
        }
        if (st.completed) break;
        await new Promise(r => setTimeout(r, 95));
      }
      this.activeLiveness = null;
      onUpdate({ livenessActive: false, instruction: 'Liveness verified — extracting identity…', progress: 1 });
    }

    // Extract fresh 128-d embedding using forgiving threshold so different webcams work
    const fa = window.faceapi;
    const faces = await fa
      .detectAllFaces(videoEl, new fa.TinyFaceDetectorOptions({ inputSize: 320, scoreThreshold: 0.45 }))
      .withFaceLandmarks(true)
      .withFaceDescriptors();

    if (faces.length === 0) {
      throw new Error('No face visible — look toward the camera.');
    }
    if (faces.length > 1) {
      throw new Error('Multiple faces detected — keep only one face visible in Strict Mode.');
    }

    return {
      embedding: new Float32Array(faces[0].descriptor),
      score: Math.round(faces[0].detection.score * 100),
      box: faces[0].detection.box,
      mode: 'strict',
    };
  }

  /**
   * Renders facial bounding box + 68 landmark dots on canvas overlay.
   */
  drawOverlay(ctx, faceResult) {
    if (!faceResult || !faceResult.detections?.length) return;
    ctx.save();
    const isStrict = this.store.settings.faceMode === 'strict';
    const isMulti = isStrict && faceResult.count > 1;
    const color = isMulti ? '#ff5c72' : (faceResult.alignment?.aligned || !isStrict ? '#58e8bc' : '#fbbf24');

    for (const det of faceResult.detections) {
      const { x, y, width, height } = det.detection.box;
      const r = 14;
      const b = Math.min(22, width * 0.22, height * 0.22);
      ctx.strokeStyle = color;
      ctx.lineWidth = 2.6;
      ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.moveTo(x, y + b); ctx.lineTo(x, y + r); ctx.quadraticCurveTo(x, y, x + r, y); ctx.lineTo(x + b, y);
      ctx.moveTo(x + width - b, y); ctx.lineTo(x + width - r, y); ctx.quadraticCurveTo(x + width, y, x + width, y + r); ctx.lineTo(x + width, y + b);
      ctx.moveTo(x + width, y + height - b); ctx.lineTo(x + width, y + height - r); ctx.quadraticCurveTo(x + width, y + height, x + width - r, y + height); ctx.lineTo(x + width - b, y + height);
      ctx.moveTo(x + b, y + height); ctx.lineTo(x + r, y + height); ctx.quadraticCurveTo(x, y + height, x, y + height - r); ctx.lineTo(x, y + height - b);
      ctx.stroke();

      if (det.landmarks?.positions) {
        ctx.fillStyle = isMulti ? 'rgba(255, 92, 114, 0.7)' : 'rgba(88, 232, 188, 0.68)';
        for (const p of det.landmarks.positions) {
          ctx.beginPath();
          ctx.arc(p.x, p.y, 1.8, 0, Math.PI * 2);
          ctx.fill();
        }
      }
    }
    ctx.restore();
  }
}
