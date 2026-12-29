'use strict';

/**
 * AirGrab AI — Facial Recognition & Identity Verification Engine (face-api.js)
 *
 * Uses face-api.js tinyFaceDetector + faceLandmark68TinyNet + faceRecognitionNet
 * to perform genuine 1-to-1 facial identity embedding verification (128-d descriptor),
 * facial alignment guidance, multi-face detection, landmark overlay, and active liveness.
 *
 * Privacy: Raw frames never leave the device. Embeddings are kept only in volatile
 * memory and explicitly zeroed after verification.
 */

import { estimateHeadPose, evaluateFaceAlignment, LivenessSession } from './liveness.js';

const FACE_MODEL_BASE = 'https://cdn.jsdelivr.net/gh/justadudewhohacks/face-api.js@0.22.2/weights';

export class FaceVerifier {
  constructor(store) {
    this.store = store;
    this.ready = false;
    this.lastDetection = null;
    this.lastPose = null;
    this.lastAlignment = null;
    this.activeLiveness = null;
  }

  async init() {
    if (this.ready) return true;
    if (typeof window === 'undefined' || !window.faceapi) {
      throw new Error('face-api.js library failed to load (check internet/CDN access).');
    }
    const fa = window.faceapi;
    await Promise.all([
      fa.nets.tinyFaceDetector.loadFromUri(FACE_MODEL_BASE),
      fa.nets.faceLandmark68TinyNet.loadFromUri(FACE_MODEL_BASE),
      fa.nets.faceRecognitionNet.loadFromUri(FACE_MODEL_BASE),
    ]);
    this.ready = true;
    return true;
  }

  /**
   * Lightweight periodic detection for live overlay, alignment guidance, multi-face warning,
   * and liveness pose updates (does NOT extract 128-d recognition embedding on every frame!).
   */
  async detectOverlay(videoEl) {
    if (!this.ready || !window.faceapi) return null;
    const fa = window.faceapi;
    const dets = await fa
      .detectAllFaces(videoEl, new fa.TinyFaceDetectorOptions({ inputSize: 224, scoreThreshold: 0.58 }))
      .withFaceLandmarks(true);

    const fw = videoEl.videoWidth || 640;
    const fh = videoEl.videoHeight || 480;

    if (!dets.length) {
      this.lastDetection = null;
      this.lastPose = null;
      this.lastAlignment = { aligned: false, message: 'No face visible — look at the camera.' };
      return { count: 0, detection: null, pose: null, alignment: this.lastAlignment, score: 0 };
    }

    if (dets.length > 1) {
      this.lastDetection = dets[0];
      this.lastPose = null;
      this.lastAlignment = { aligned: false, message: 'Multiple faces detected! Ensure only one person is visible.' };
      return { count: dets.length, detections: dets, pose: null, alignment: this.lastAlignment, score: dets[0].detection.score };
    }

    const d = dets[0];
    const pose = estimateHeadPose(d.landmarks.positions);
    const alignment = evaluateFaceAlignment(d.detection.box, fw, fh, pose);
    this.lastDetection = d;
    this.lastPose = pose;
    this.lastAlignment = alignment;

    return {
      count: 1,
      detection: d,
      detections: dets,
      pose,
      alignment,
      score: Math.round(d.detection.score * 100),
    };
  }

  /**
   * Runs a full randomized blink + head-turn liveness challenge using live camera frames,
   * then extracts a fresh 128-d facial identity embedding ONLY after liveness succeeds.
   */
  async verifyLiveAndExtract(videoEl, onUpdate = () => {}) {
    if (!this.ready || !window.faceapi) {
      throw new Error('Face recognition models are not loaded.');
    }

    const requireLiveness = this.store.settings.requireLiveness !== false;
    if (requireLiveness) {
      const session = new LivenessSession({ timeoutMs: 14000 });
      this.activeLiveness = session;
      onUpdate({ livenessActive: true, instruction: session.instruction, progress: 0 });

      while (true) {
        const res = await this.detectOverlay(videoEl);
        if (res.count === 0) {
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
          throw new Error('Multiple faces detected. Only one person may be in front of the camera.');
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

    // Final single-face verification and 128-d embedding extraction
    const fa = window.faceapi;
    const faces = await fa
      .detectAllFaces(videoEl, new fa.TinyFaceDetectorOptions({ inputSize: 320, scoreThreshold: 0.62 }))
      .withFaceLandmarks(true)
      .withFaceDescriptors();

    if (faces.length === 0) {
      throw new Error('Face cannot be recognized — no face visible.');
    }
    if (faces.length > 1) {
      throw new Error('Multiple faces detected — verification blocked.');
    }

    // Return a fresh volatile Float32Array (caller MUST wipe after use!)
    return {
      embedding: new Float32Array(faces[0].descriptor),
      score: Math.round(faces[0].detection.score * 100),
      box: faces[0].detection.box,
    };
  }

  /**
   * Renders facial bounding box + 68 landmark dots on canvas overlay.
   */
  drawOverlay(ctx, faceResult) {
    if (!faceResult || !faceResult.detections) return;
    ctx.save();
    const isMulti = faceResult.count > 1;
    const color = isMulti ? '#ff5c72' : (faceResult.alignment?.aligned ? '#58e8bc' : '#fbbf24');

    for (const det of faceResult.detections) {
      const { x, y, width, height } = det.detection.box;
      const r = 14;
      // Sleek corner brackets instead of clunky box
      const b = Math.min(22, width * 0.22, height * 0.22);
      ctx.strokeStyle = color;
      ctx.lineWidth = 2.6;
      ctx.lineCap = 'round';
      ctx.beginPath();
      // Top-left
      ctx.moveTo(x, y + b); ctx.lineTo(x, y + r); ctx.quadraticCurveTo(x, y, x + r, y); ctx.lineTo(x + b, y);
      // Top-right
      ctx.moveTo(x + width - b, y); ctx.lineTo(x + width - r, y); ctx.quadraticCurveTo(x + width, y, x + width, y + r); ctx.lineTo(x + width, y + b);
      // Bottom-right
      ctx.moveTo(x + width, y + height - b); ctx.lineTo(x + width, y + height - r); ctx.quadraticCurveTo(x + width, y + height, x + width - r, y + height); ctx.lineTo(x + width - b, y + height);
      // Bottom-left
      ctx.moveTo(x + b, y + height); ctx.lineTo(x + r, y + height); ctx.quadraticCurveTo(x, y + height, x, y + height - r); ctx.lineTo(x, y + height - b);
      ctx.stroke();

      // 68 facial landmark points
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
