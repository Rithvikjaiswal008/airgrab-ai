'use strict';

/**
 * AirGrab AI — Unified Camera & AI Vision Manager
 * Manages camera stream, device enumeration, low-light detection, FPS telemetry,
 * adaptive resolution optimization, gesture action triggers, and resource cleanup.
 */

import { HandTracker } from './hand-tracker.js';
import { FaceVerifier } from './face-verifier.js';
import { GESTURES } from './gesture-classifier.js';
import { computeLuminance } from './liveness.js';

export class VisionManager {
  constructor(store, transfer, notifications) {
    this.store = store;
    this.transfer = transfer;
    this.notify = notifications;

    this.handTracker = new HandTracker(store);
    this.faceVerifier = new FaceVerifier(store);

    this.stream = null;
    this.videoEl = null;
    this.canvasEl = null;
    this.probeCanvas = document.createElement('canvas');
    this.probeCanvas.width = 64;
    this.probeCanvas.height = 48;
    this.probeCtx = this.probeCanvas.getContext('2d', { willReadFrequently: true });

    this.active = false;
    this.verifying = false;
    this.rafId = null;
    this.lastFrameTime = 0;
    this.fpsSamples = [];
    this.lastFaceCheckAt = 0;
    this.lastLightCheckAt = 0;
    this.lastFaceResult = null;
    this.lowFpsStreak = 0;
    this.cameras = [];
    this._loopBusy = false;
    this.onPointerGesture = null; // Callback when pointing at files
    this.onPalmUpdate = null; // Callback (palmPos, gesture, frameRes) for floating file & target hit-test
    this.onGestureGrab = null; // Optional UI hook when user grabs selected file
    this.onGestureRelease = null; // Optional UI hook when user releases palm over target
  }

  attachElements(videoEl, canvasEl) {
    this.videoEl = videoEl;
    this.canvasEl = canvasEl;
    if (this.stream && this.videoEl) {
      this.videoEl.srcObject = this.stream;
      this.videoEl.play().catch(() => {});
    }
  }

  async listCameras() {
    if (!navigator.mediaDevices?.enumerateDevices) return [];
    try {
      const devs = await navigator.mediaDevices.enumerateDevices();
      this.cameras = devs.filter(d => d.kind === 'videoinput');
      return this.cameras;
    } catch {
      return [];
    }
  }

  async start() {
    if (this.active || this.store.vision.loading) return;
    if (!this.videoEl || !this.canvasEl) {
      throw new Error('Open the AI Vision view or wait for video surface to mount.');
    }
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error('Camera API not supported in this browser or insecure HTTP context. Use HTTPS or localhost.');
    }

    this.store.setVision({ loading: true, modelStatus: 'Opening camera…', error: null });

    try {
      const pref = this.store.settings.preferredResolution;
      const resMap = {
        '720p': { width: { ideal: 1280 }, height: { ideal: 720 } },
        '480p': { width: { ideal: 640 }, height: { ideal: 480 } },
        '360p': { width: { ideal: 480 }, height: { ideal: 360 } },
        'auto': { width: { ideal: 640 }, height: { ideal: 480 } },
      };
      const constraints = {
        audio: false,
        video: {
          ...(resMap[pref] || resMap.auto),
          ...(this.store.settings.cameraDeviceId ? { deviceId: { exact: this.store.settings.cameraDeviceId } } : { facingMode: 'user' }),
        },
      };

      this.stream = await navigator.mediaDevices.getUserMedia(constraints);
      this.videoEl.srcObject = this.stream;
      await this.videoEl.play();
      await this.listCameras();

      const track = this.stream.getVideoTracks()[0];
      const settings = track?.getSettings?.() || {};
      const resLabel = settings.width && settings.height ? `${settings.width}×${settings.height}` : 'Active';
      this.store.setVision({ resolution: resLabel, modelStatus: 'Loading AI models…' });

      // Load Hand + Face models
      const errors = [];
      try {
        await this.handTracker.init();
        this.store.setVision({ handModelReady: true });
      } catch (e) {
        errors.push(`Hand model: ${e.message}`);
      }
      try {
        await this.faceVerifier.init();
        this.store.setVision({ faceModelReady: true });
      } catch (e) {
        errors.push(`Face model: ${e.message}`);
      }

      if (errors.length === 2) {
        throw new Error(errors.join(' | '));
      } else if (errors.length === 1) {
        this.notify.notify('Partial AI Model Warning', errors[0], 'warning');
      }

      this.active = true;
      this.fpsSamples = [];
      this.lowFpsStreak = 0;
      this.store.setVision({
        active: true,
        loading: false,
        modelStatus: errors.length ? 'Partial' : 'Ready',
        faceStatus: this.faceVerifier.ready ? 'Ready — show face to verify' : 'Face model unavailable',
      });
      this._scheduleNextFrame();
    } catch (e) {
      this.stop();
      const denied = e.name === 'NotAllowedError' || e.name === 'PermissionDeniedError';
      const msg = denied
        ? 'Camera permission denied. Allow camera access in your browser/OS settings and retry.'
        : e.message;
      this.store.setVision({ loading: false, modelStatus: 'Error', error: msg });
      this.notify.notify(denied ? 'Camera permission denied' : 'Camera / AI error', msg, 'error');
    }
  }

  stop() {
    this.active = false;
    this.verifying = false;
    if (this.rafId) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    if (this.stream) {
      this.stream.getTracks().forEach(t => t.stop());
      this.stream = null;
    }
    if (this.videoEl) {
      this.videoEl.srcObject = null;
    }
    if (this.canvasEl) {
      const ctx = this.canvasEl.getContext('2d');
      ctx?.clearRect(0, 0, this.canvasEl.width, this.canvasEl.height);
    }
    this.handTracker.reset();
    this.lastFaceResult = null;
    this.store.setVision({
      active: false,
      loading: false,
      fps: 0,
      gesture: GESTURES.NONE,
      displayGesture: GESTURES.NONE,
      handedness: '—',
      gestureConfidence: 0,
      holdProgress: 0,
      faceCount: 0,
      faceStatus: 'Camera inactive',
      faceConfidence: 0,
      faceAligned: false,
      alignmentMessage: '',
      lowLight: false,
      livenessActive: false,
      livenessInstruction: '',
      livenessProgress: 0,
    });
  }

  _scheduleNextFrame() {
    if (!this.active) return;
    this.rafId = requestAnimationFrame(() => this._tick());
  }

  async _tick() {
    if (!this.active || this._loopBusy) {
      this._scheduleNextFrame();
      return;
    }
    if (!this.videoEl || this.videoEl.readyState < 2) {
      this._scheduleNextFrame();
      return;
    }

    this._loopBusy = true;
    const now = performance.now();
    try {
      // Resize overlay canvas dynamically to match real video frame dimensions
      const vw = this.videoEl.videoWidth || 640;
      const vh = this.videoEl.videoHeight || 480;
      if (this.canvasEl.width !== vw || this.canvasEl.height !== vh) {
        this.canvasEl.width = vw;
        this.canvasEl.height = vh;
      }

      // Compute real FPS
      if (this.lastFrameTime > 0) {
        const dt = now - this.lastFrameTime;
        if (dt > 0) this.fpsSamples.push(1000 / dt);
        if (this.fpsSamples.length > 20) this.fpsSamples.shift();
      }
      this.lastFrameTime = now;
      const avgFps = this.fpsSamples.length
        ? Math.round(this.fpsSamples.reduce((a, b) => a + b, 0) / this.fpsSamples.length)
        : 0;

      // Auto-optimize hand model complexity on slower laptops
      if (this.store.settings.preferredResolution === 'auto' && avgFps > 0 && avgFps < 10) {
        this.lowFpsStreak++;
        if (this.lowFpsStreak === 20) this.handTracker.setComplexity(0);
      }

      // Check ambient luminance every 900ms for low-light warnings
      let lowLight = this.store.vision.lowLight;
      let luminance = this.store.vision.luminance;
      if (now - this.lastLightCheckAt > 900) {
        this.lastLightCheckAt = now;
        this.probeCtx.drawImage(this.videoEl, 0, 0, 64, 48);
        luminance = computeLuminance(this.probeCtx.getImageData(0, 0, 64, 48));
        lowLight = luminance < 48;
      }

      const isCarrying = this.store.transfer.phase === 'grabbed' || this.store.transfer.phase === 'waiting-release';

      // Process hands every frame
      let handRes = null;
      if (this.handTracker.ready && !this.verifying) {
        handRes = await this.handTracker.processFrame(this.videoEl, isCarrying);
      }

      // Process face detection overlay every ~400ms (keeps CPU & RAM low!)
      if (this.faceVerifier.ready && !this.verifying && now - this.lastFaceCheckAt > 420) {
        this.lastFaceCheckAt = now;
        this.lastFaceResult = await this.faceVerifier.detectOverlay(this.videoEl);
      }

      // Clear and draw live skeleton + facial landmark overlays
      const ctx = this.canvasEl.getContext('2d');
      ctx.clearRect(0, 0, vw, vh);
      if (this.lastFaceResult) this.faceVerifier.drawOverlay(ctx, this.lastFaceResult);
      if (handRes) this.handTracker.drawOverlay(ctx, vw, vh, handRes, isCarrying);

      // Build truthful telemetry snapshot
      const patch = {
        fps: avgFps,
        lowLight,
        luminance,
      };
      if (handRes) {
        patch.gesture = handRes.stable.gesture;
        patch.displayGesture = handRes.stable.displayGesture;
        patch.handedness = handRes.handedness;
        patch.gestureConfidence = Math.round(handRes.stable.confidence * 100);
        patch.holdProgress = handRes.stable.holdProgress;
        if (handRes.classification?.palmCenter) {
          const mirrored = this.store.settings.mirrorPreview !== false;
          const rawP = handRes.classification.palmCenter;
          patch.palmPos = {
            x: Math.max(0, Math.min(1, mirrored ? 1 - rawP.x : rawP.x)),
            y: Math.max(0, Math.min(1, rawP.y)),
          };
        } else {
          patch.palmPos = null;
        }
      } else {
        patch.palmPos = null;
      }
      if (this.faceVerifier.ready) {
        patch.faceCount = this.lastFaceResult ? this.lastFaceResult.count : 0;
        if (this.lastFaceResult) {
          patch.faceConfidence = this.lastFaceResult.score;
          patch.faceAligned = Boolean(this.lastFaceResult.alignment?.aligned);
          patch.alignmentMessage = this.lastFaceResult.alignment?.message || '';
          if (this.lastFaceResult.count === 0) patch.faceStatus = 'Face not visible';
          else if (this.store.settings.faceMode === 'strict' && this.lastFaceResult.count > 1) patch.faceStatus = `Multiple faces (${this.lastFaceResult.count})`;
          else patch.faceStatus = this.store.settings.faceMode === 'any'
            ? 'Face detected (Any Face Mode)'
            : (patch.faceAligned ? 'Single face ready' : 'Align face in frame');
        }
      }
      this.store.setVision(patch);

      if (this.onPalmUpdate) {
        this.onPalmUpdate(patch.palmPos, handRes?.stable?.gesture || GESTURES.NONE, handRes);
      }

      // Gesture-driven actions (guarded by stabilization, cooldown, consent, & state)
      if (handRes && !this.verifying) {
        const g = handRes.stable.gesture;
        if ((g === GESTURES.POINT || g === GESTURES.PINCH) && handRes.classification?.pointer && this.onPointerGesture) {
          this.onPointerGesture(handRes.classification.pointer, g);
        }

        if (handRes.stable.canTrigger) {
          if (g === GESTURES.TWO_FINGER && (this.transfer.outgoing || this.transfer.incoming)) {
            this.handTracker.markTriggered();
            this.transfer.cancel('Cancelled via two-finger gesture.');
          } else if (g === GESTURES.FIST && this.store.selectedFiles.length > 0 && !this.transfer.outgoing && !this.transfer.incoming && !this.transfer.receiving) {
            this.handTracker.markTriggered();
            if (this.onGestureGrab) this.onGestureGrab();
            else this._triggerGrabFlow();
          } else if (g === GESTURES.OPEN_PALM && this.transfer.incoming && !this.transfer.receiving) {
            this.handTracker.markTriggered();
            this._triggerReleaseFlow();
          } else if (g === GESTURES.OPEN_PALM && this.store.vision.grabbedVisual && this.store.selectedFiles.length > 0 && !this.transfer.outgoing && this.onGestureRelease) {
            this.handTracker.markTriggered();
            this.onGestureRelease();
          }
        }
      }
    } catch (e) {
      // Transient inference error shouldn't crash camera
      console.warn('Vision loop error:', e.message);
    } finally {
      this._loopBusy = false;
      this._scheduleNextFrame();
    }
  }

  async _triggerGrabFlow() {
    if (!this.transfer.isTrustedConnection) {
      return this.notify.notify('No trusted device connected', 'Click a discovered device card to connect and trust it first.', 'warning');
    }
    const mode = this.store.settings.faceMode === 'strict' ? 'strict' : 'any';
    if (mode === 'strict' && !this.store.settings.biometricConsent) {
      return this.notify.notify('Consent required', 'Enable explicit biometric consent for Strict Same-Person mode.', 'warning');
    }
    if (!this.faceVerifier.ready) {
      return this.notify.notify('Face model loading', 'Wait a moment for face detection to finish loading.', 'warning');
    }

    this.verifying = true;
    try {
      if (mode === 'any') {
        this.store.setVision({ livenessActive: true, livenessInstruction: 'Detecting face presence…', livenessProgress: 0.5 });
        const pres = await this.faceVerifier.verifyFacePresence(this.videoEl, 4500, (u) => {
          this.store.setVision({ livenessActive: u.livenessActive, livenessInstruction: u.instruction, livenessProgress: u.progress });
        });
        this.store.setVision({ faceConfidence: pres.score, verified: true, faceStatus: 'Face present — grabbed! (Any Face mode)' });
        await this.transfer.grabAndOffer(null, this.store.selectedFiles, 'any');
      } else {
        this.store.setVision({ livenessActive: true, livenessInstruction: 'Starting sender identity verification…', livenessProgress: 0 });
        const { embedding, score } = await this.faceVerifier.verifyLiveAndExtract(this.videoEl, (u) => {
          this.store.setVision({ livenessActive: u.livenessActive, livenessInstruction: u.instruction, livenessProgress: u.progress });
        });
        this.store.setVision({ faceConfidence: score, verified: true, faceStatus: 'Sender identity verified' });
        await this.transfer.grabAndOffer(embedding, this.store.selectedFiles, 'strict');
      }
    } catch (e) {
      this.notify.notify('Grab check failed', e.message, 'error');
      this.store.setVision({ faceStatus: e.message, verified: false });
    } finally {
      this.verifying = false;
      this.store.setVision({ livenessActive: false, livenessInstruction: '', livenessProgress: 0 });
    }
  }

  async _triggerReleaseFlow() {
    const incomingMode = this.transfer.incoming?.mode || this.store.settings.faceMode || 'any';
    if (incomingMode === 'strict' && !this.store.settings.biometricConsent) {
      return this.notify.notify('Consent required', 'Enable biometric consent to verify your identity.', 'warning');
    }
    if (!this.faceVerifier.ready) {
      return this.notify.notify('Face model loading', 'Wait a moment for face detection to finish loading.', 'warning');
    }

    this.verifying = true;
    try {
      if (incomingMode === 'any') {
        this.store.setVision({ livenessActive: true, livenessInstruction: 'Detecting face presence to receive…', livenessProgress: 0.5 });
        const pres = await this.faceVerifier.verifyFacePresence(this.videoEl, 4500, (u) => {
          this.store.setVision({ livenessActive: u.livenessActive, livenessInstruction: u.instruction, livenessProgress: u.progress });
        });
        this.store.setVision({ faceConfidence: pres.score, verified: true, faceStatus: 'Face present — receiving! (Any Face mode)' });
        await this.transfer.verifyAndAccept(null, true);
      } else {
        this.store.setVision({ livenessActive: true, livenessInstruction: 'Starting recipient verification…', livenessProgress: 0 });
        const { embedding, score } = await this.faceVerifier.verifyLiveAndExtract(this.videoEl, (u) => {
          this.store.setVision({ livenessActive: u.livenessActive, livenessInstruction: u.instruction, livenessProgress: u.progress });
        });
        this.store.setVision({ faceConfidence: score });
        const res = await this.transfer.verifyAndAccept(embedding, false);
        this.store.setVision({
          verified: Boolean(res?.matched),
          faceStatus: res?.matched ? `Verified (${res.matchScore}% match)` : 'Identity mismatch — blocked',
        });
      }
    } catch (e) {
      this.notify.notify('Receive check failed', e.message, 'error');
      this.store.setVision({ faceStatus: e.message, verified: false });
    } finally {
      this.verifying = false;
      this.store.setVision({ livenessActive: false, livenessInstruction: '', livenessProgress: 0 });
    }
  }

  /**
   * Manual button trigger for users who want to test grab/release verification cleanly
   * while camera is active (still executes real face + liveness checks!).
   */
  async manualGrabVerify() {
    if (!this.active) return this.notify.notify('Start camera first', 'Enable AI Vision to verify your face and grab the file.', 'warning');
    if (this.verifying) return;
    await this._triggerGrabFlow();
  }

  async manualReleaseVerify() {
    if (!this.active) return this.notify.notify('Start camera first', 'Enable AI Vision to verify your face and receive the file.', 'warning');
    if (this.verifying) return;
    await this._triggerReleaseFlow();
  }
}
