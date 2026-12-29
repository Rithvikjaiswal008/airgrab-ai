'use strict';

/**
 * AirGrab AI — Hand Tracking Engine (MediaPipe Hands)
 * Real-time 21-landmark skeleton rendering, left/right hand support,
 * all 7 gesture classifications, temporal stabilization, and dynamic resolution tuning.
 */

import { HAND_CONNECTIONS, GESTURES, classifyHandLandmarks, GestureStabilizer } from './gesture-classifier.js';

const MEDIAPIPE_CDN = 'https://cdn.jsdelivr.net/npm/@mediapipe/hands@0.4.1675469240/';

export class HandTracker {
  constructor(store) {
    this.store = store;
    this.hands = null;
    this.ready = false;
    this.stabilizer = new GestureStabilizer({
      holdMs: store.settings.gestureHoldMs,
      cooldownMs: store.settings.gestureCooldownMs,
    });
    this.lastResult = null;
    this.lastClassification = null;
    this.lastStable = null;
    this.lastHandedness = '—';
    this.pointerCallback = null;
  }

  async init() {
    if (this.ready && this.hands) return true;
    if (typeof window === 'undefined' || typeof window.Hands !== 'function') {
      throw new Error('MediaPipe Hands library failed to load (check internet/CDN access).');
    }

    this.hands = new window.Hands({
      locateFile: (file) => MEDIAPIPE_CDN + file,
    });

    this.hands.setOptions({
      maxNumHands: 1,
      modelComplexity: 1, // Balanced accuracy on laptops; drops to 0 automatically if slow
      minDetectionConfidence: 0.72,
      minTrackingConfidence: 0.72,
    });

    this.hands.onResults((results) => {
      this.lastResult = results;
    });

    // Warm-up check happens on first frame send
    this.ready = true;
    return true;
  }

  setComplexity(complexity) {
    if (this.hands && (complexity === 0 || complexity === 1)) {
      try { this.hands.setOptions({ modelComplexity: complexity }); } catch {}
    }
  }

  configure() {
    this.stabilizer.configure({
      holdMs: this.store.settings.gestureHoldMs,
      cooldownMs: this.store.settings.gestureCooldownMs,
    });
  }

  async processFrame(videoEl, isCarrying = false) {
    if (!this.ready || !this.hands) return null;
    await this.hands.send({ image: videoEl });
    const results = this.lastResult;
    const landmarks = results?.multiHandLandmarks?.[0] || null;
    const handednessObj = results?.multiHandedness?.[0] || null;
    const modelScore = handednessObj?.score ?? 0.9;
    // Note: MediaPipe mirrors labels relative to selfie camera; keep clear label
    this.lastHandedness = handednessObj?.label || (landmarks ? 'Detected' : '—');

    const classification = classifyHandLandmarks(landmarks, {
      sensitivity: this.store.settings.gestureSensitivity,
      modelScore,
    });
    const stable = this.stabilizer.push(classification, Date.now(), isCarrying);

    this.lastClassification = classification;
    this.lastStable = stable;

    return {
      landmarks,
      handedness: this.lastHandedness,
      classification,
      stable,
    };
  }

  markTriggered() {
    this.stabilizer.markTriggered();
  }

  reset() {
    this.stabilizer.reset();
    this.lastResult = null;
    this.lastClassification = null;
    this.lastStable = null;
    this.lastHandedness = '—';
  }

  /**
   * Renders crisp hand skeleton, joint dots, fingertip highlights, and grab aura on canvas.
   */
  drawOverlay(ctx, width, height, frameResult, isCarrying = false) {
    const landmarks = frameResult?.landmarks;
    if (!landmarks || landmarks.length < 21) return;

    const gesture = frameResult.stable?.displayGesture || GESTURES.NEUTRAL;
    const holdProgress = frameResult.stable?.holdProgress || 0;

    let strokeColor = '#58e8bc';
    if (gesture === GESTURES.FIST || gesture === GESTURES.MOVE) strokeColor = '#3b9eff';
    else if (gesture === GESTURES.TWO_FINGER) strokeColor = '#ff6b7a';
    else if (gesture === GESTURES.OPEN_PALM) strokeColor = '#58e8bc';
    else if (gesture === GESTURES.POINT) strokeColor = '#a78bfa';
    else if (gesture === GESTURES.PINCH) strokeColor = '#fbbf24';

    ctx.save();

    // Subtle glow when carrying a grabbed file
    if (isCarrying && frameResult.classification?.palmCenter) {
      const pc = frameResult.classification.palmCenter;
      const grad = ctx.createRadialGradient(pc.x * width, pc.y * height, 4, pc.x * width, pc.y * height, 58);
      grad.addColorStop(0, 'rgba(59, 158, 255, 0.42)');
      grad.addColorStop(1, 'rgba(59, 158, 255, 0)');
      ctx.fillStyle = grad;
      ctx.beginPath();
      ctx.arc(pc.x * width, pc.y * height, 58, 0, Math.PI * 2);
      ctx.fill();
    }

    // Skeleton connections
    ctx.strokeStyle = strokeColor;
    ctx.lineWidth = 2.6;
    ctx.lineCap = 'round';
    ctx.beginPath();
    for (const [a, b] of HAND_CONNECTIONS) {
      const pa = landmarks[a];
      const pb = landmarks[b];
      ctx.moveTo(pa.x * width, pa.y * height);
      ctx.lineTo(pb.x * width, pb.y * height);
    }
    ctx.stroke();

    // Joints & fingertip highlights
    const tips = new Set([4, 8, 12, 16, 20]);
    for (let i = 0; i < landmarks.length; i++) {
      const p = landmarks[i];
      const x = p.x * width;
      const y = p.y * height;
      const isTip = tips.has(i);
      ctx.beginPath();
      ctx.arc(x, y, isTip ? 5.2 : 3.2, 0, Math.PI * 2);
      ctx.fillStyle = isTip ? '#ffffff' : strokeColor;
      ctx.fill();
      if (isTip) {
        ctx.lineWidth = 2;
        ctx.strokeStyle = strokeColor;
        ctx.stroke();
      }
    }

    // Hold-progress ring around palm center when building up gesture trigger
    if (holdProgress > 0.05 && holdProgress < 1 && frameResult.classification?.palmCenter) {
      const pc = frameResult.classification.palmCenter;
      ctx.beginPath();
      ctx.arc(pc.x * width, pc.y * height, 34, -Math.PI / 2, -Math.PI / 2 + holdProgress * Math.PI * 2);
      ctx.strokeStyle = strokeColor;
      ctx.lineWidth = 4;
      ctx.stroke();
    }

    ctx.restore();
  }
}
