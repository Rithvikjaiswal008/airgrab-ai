'use strict';

/**
 * AirGrab AI — Facial Geometry, Alignment, Blink (EAR), Head Pose & Basic Liveness Checker
 *
 * IMPORTANT SECURITY HONESTY NOTE:
 * Basic webcam-based EAR blink + head-pose + micro-motion checks resist static printed
 * photos and accidental non-live captures, but DO NOT provide infallible anti-spoofing
 * against high-resolution video replay, masks, or synthetic deepfake cameras.
 */

function dist(a, b) {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

/**
 * Calculates Eye Aspect Ratio (EAR) from 6 ordered eye landmark points:
 * [p1=outer, p2=top-outer, p3=top-inner, p4=inner, p5=bottom-inner, p6=bottom-outer]
 */
export function computeEAR(eye) {
  if (!Array.isArray(eye) || eye.length < 6) return 0;
  const v1 = dist(eye[1], eye[5]);
  const v2 = dist(eye[2], eye[4]);
  const h = dist(eye[0], eye[3]);
  if (h < 1e-6) return 0;
  return (v1 + v2) / (2 * h);
}

/**
 * Estimates yaw, pitch, and roll proxies from 68-point facial landmarks.
 * Works directly with face-api.js landmarks.positions (length 68).
 */
export function estimateHeadPose(landmarks68) {
  if (!Array.isArray(landmarks68) || landmarks68.length < 68) {
    return { yaw: 0, pitch: 0, roll: 0, leftEAR: 0, rightEAR: 0, avgEAR: 0 };
  }

  const leftEye = landmarks68.slice(36, 42);
  const rightEye = landmarks68.slice(42, 48);
  const noseTip = landmarks68[30];
  const leftCheek = landmarks68[0];
  const rightCheek = landmarks68[16];
  const chin = landmarks68[8];
  const browMid = landmarks68[27];

  const leftEAR = computeEAR(leftEye);
  const rightEAR = computeEAR(rightEye);
  const avgEAR = (leftEAR + rightEAR) / 2;

  const leftEyeCenter = {
    x: leftEye.reduce((s, p) => s + p.x, 0) / 6,
    y: leftEye.reduce((s, p) => s + p.y, 0) / 6,
  };
  const rightEyeCenter = {
    x: rightEye.reduce((s, p) => s + p.x, 0) / 6,
    y: rightEye.reduce((s, p) => s + p.y, 0) / 6,
  };

  // Yaw proxy: horizontal asymmetry of nose tip between cheeks (-1 left, +1 right in raw coords)
  const faceWidth = Math.max(1, rightCheek.x - leftCheek.x);
  const leftSpan = noseTip.x - leftCheek.x;
  const rightSpan = rightCheek.x - noseTip.x;
  const yaw = (rightSpan - leftSpan) / faceWidth; // approx -0.45..+0.45

  // Pitch proxy: vertical position of nose tip between brow bridge and chin
  const faceHeight = Math.max(1, chin.y - browMid.y);
  const noseRatio = (noseTip.y - browMid.y) / faceHeight;
  const pitch = noseRatio - 0.52; // neutral around 0

  // Roll in degrees between eye centers
  const roll = Math.atan2(rightEyeCenter.y - leftEyeCenter.y, rightEyeCenter.x - leftEyeCenter.x) * (180 / Math.PI);

  return {
    yaw: Math.round(yaw * 1000) / 1000,
    pitch: Math.round(pitch * 1000) / 1000,
    roll: Math.round(roll * 10) / 10,
    leftEAR: Math.round(leftEAR * 1000) / 1000,
    rightEAR: Math.round(rightEAR * 1000) / 1000,
    avgEAR: Math.round(avgEAR * 1000) / 1000,
  };
}

/**
 * Evaluates face alignment inside the camera frame for clear guidance.
 */
export function evaluateFaceAlignment(box, frameWidth, frameHeight, pose = null) {
  if (!box || !frameWidth || !frameHeight) {
    return { aligned: false, message: 'Position your face inside the camera frame.' };
  }
  const cx = (box.x + box.width / 2) / frameWidth;
  const cy = (box.y + box.height / 2) / frameHeight;
  const areaRatio = (box.width * box.height) / (frameWidth * frameHeight);

  if (areaRatio < 0.04) return { aligned: false, message: 'Move closer to the camera.' };
  if (areaRatio > 0.58) return { aligned: false, message: 'Move slightly farther back.' };
  if (cx < 0.25) return { aligned: false, message: 'Move your face toward the center.' };
  if (cx > 0.75) return { aligned: false, message: 'Move your face toward the center.' };
  if (cy < 0.2 || cy > 0.8) return { aligned: false, message: 'Center your face vertically.' };
  if (pose && Math.abs(pose.roll) > 22) return { aligned: false, message: 'Keep your head level.' };

  return { aligned: true, message: 'Face aligned' };
}

/**
 * Computes cosine similarity and Euclidean distance between two 128-d face embeddings.
 */
export function compareEmbeddings(a, b) {
  if (!a || !b || a.length !== b.length || a.length === 0) {
    return { distance: Infinity, cosine: -1, matchScore: 0 };
  }
  let sq = 0, dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) {
    const va = Number(a[i]), vb = Number(b[i]);
    if (!Number.isFinite(va) || !Number.isFinite(vb)) {
      return { distance: Infinity, cosine: -1, matchScore: 0 };
    }
    const diff = va - vb;
    sq += diff * diff;
    dot += va * vb;
    na += va * va;
    nb += vb * vb;
  }
  const distance = Math.sqrt(sq);
  const cosine = (na > 0 && nb > 0) ? dot / (Math.sqrt(na) * Math.sqrt(nb)) : -1;
  // Friendly 0-100% visual confidence mapped smoothly around Euclidean 0.48 threshold
  const matchScore = Math.max(0, Math.min(100, Math.round((1 - distance / 0.95) * 100)));
  return {
    distance: Math.round(distance * 10000) / 10000,
    cosine: Math.round(cosine * 10000) / 10000,
    matchScore,
  };
}

/**
 * Randomized active liveness challenge engine:
 * Requires a blink AND a randomized head turn (left or right) + micro-motion variance.
 */
export const LIVENESS_CHALLENGES = {
  BLINK: 'blink',
  TURN_LEFT: 'turn_left',
  TURN_RIGHT: 'turn_right',
};

export function createChallengeSequence() {
  const byte = new Uint8Array(2);
  if (typeof globalThis.crypto !== 'undefined' && globalThis.crypto.getRandomValues) {
    globalThis.crypto.getRandomValues(byte);
  } else {
    byte[0] = Math.floor(Math.random() * 256);
    byte[1] = Math.floor(Math.random() * 256);
  }
  const headMove = (byte[0] & 1) === 0 ? LIVENESS_CHALLENGES.TURN_LEFT : LIVENESS_CHALLENGES.TURN_RIGHT;
  return (byte[1] & 1) === 0
    ? [LIVENESS_CHALLENGES.BLINK, headMove]
    : [headMove, LIVENESS_CHALLENGES.BLINK];
}

export class LivenessSession {
  constructor(options = {}) {
    this.sequence = options.sequence || createChallengeSequence();
    this.timeoutMs = options.timeoutMs ?? 12000;
    this.earBlinkThreshold = options.earBlinkThreshold ?? 0.21;
    this.earOpenThreshold = options.earOpenThreshold ?? 0.245;
    this.yawDeltaThreshold = options.yawDeltaThreshold ?? 0.14;
    this.start(options.now);
  }

  start(now = Date.now()) {
    this.startedAt = now;
    this.stepIndex = 0;
    this.baselineYaw = null;
    this.baselineEAR = null;
    this.eyesClosedSeen = false;
    this.yawSamples = [];
    this.earSamples = [];
    this.completed = false;
    this.failed = false;
    this.failReason = '';
    this.frameCount = 0;
    this.motionEnergy = 0;
    this.prevPose = null;
  }

  get currentChallenge() {
    if (this.completed) return null;
    return this.sequence[this.stepIndex] || null;
  }

  get instruction() {
    if (this.completed) return 'Liveness verified';
    if (this.failed) return this.failReason || 'Liveness verification failed';
    switch (this.currentChallenge) {
      case LIVENESS_CHALLENGES.BLINK: return 'Please blink naturally once';
      case LIVENESS_CHALLENGES.TURN_LEFT: return 'Slowly turn your head slightly left';
      case LIVENESS_CHALLENGES.TURN_RIGHT: return 'Slowly turn your head slightly right';
      default: return 'Look at the camera';
    }
  }

  update(pose, now = Date.now()) {
    if (this.completed || this.failed) return this.getStatus();
    if (now - this.startedAt > this.timeoutMs) {
      this.failed = true;
      this.failReason = 'Liveness challenge timed out. Try again in even lighting.';
      return this.getStatus();
    }

    if (!pose) return this.getStatus();
    this.frameCount++;

    // Accumulate natural micro-motion energy across frames (static photos show ~0 variance)
    if (this.prevPose) {
      const delta = Math.abs(pose.yaw - this.prevPose.yaw)
        + Math.abs(pose.pitch - this.prevPose.pitch)
        + Math.abs(pose.avgEAR - this.prevPose.avgEAR) * 2;
      this.motionEnergy += delta;
    }
    this.prevPose = pose;

    if (this.baselineYaw === null) {
      this.baselineYaw = pose.yaw;
      this.baselineEAR = pose.avgEAR;
    }
    this.yawSamples.push(pose.yaw);
    this.earSamples.push(pose.avgEAR);

    // Adaptive blink threshold relative to user's open-eye baseline
    const dynamicBlinkLow = this.baselineEAR > 0.25
      ? Math.min(this.earBlinkThreshold, this.baselineEAR * 0.78)
      : this.earBlinkThreshold;

    const challenge = this.currentChallenge;
    if (challenge === LIVENESS_CHALLENGES.BLINK) {
      if (pose.avgEAR > 0 && pose.avgEAR < dynamicBlinkLow) {
        this.eyesClosedSeen = true;
      } else if (this.eyesClosedSeen && pose.avgEAR >= Math.max(this.earOpenThreshold * 0.92, dynamicBlinkLow + 0.03)) {
        this._advance();
      }
    } else if (challenge === LIVENESS_CHALLENGES.TURN_LEFT) {
      // Note: In unmirrored video coordinates, turning user's head LEFT shifts yaw positively
      // Accept either strong relative delta from baseline in the left direction (mirrored-safe check uses |delta| with expected sign option)
      const delta = pose.yaw - this.baselineYaw;
      if (delta >= this.yawDeltaThreshold || (this.yawSamples.length > 6 && pose.yaw >= this.yawDeltaThreshold * 0.95)) {
        this._advance();
      }
    } else if (challenge === LIVENESS_CHALLENGES.TURN_RIGHT) {
      const delta = this.baselineYaw - pose.yaw;
      if (delta >= this.yawDeltaThreshold || (this.yawSamples.length > 6 && pose.yaw <= -this.yawDeltaThreshold * 0.95)) {
        this._advance();
      }
    }

    return this.getStatus();
  }

  _advance() {
    this.stepIndex++;
    this.eyesClosedSeen = false;
    if (this.stepIndex >= this.sequence.length) {
      if (this.motionEnergy < 0.08) {
        this.failed = true;
        this.failReason = 'Insufficient live motion detected (possible static image).';
      } else {
        this.completed = true;
      }
    }
  }

  getStatus() {
    return {
      completed: this.completed,
      failed: this.failed,
      failReason: this.failReason,
      stepIndex: this.stepIndex,
      totalSteps: this.sequence.length,
      currentChallenge: this.currentChallenge,
      instruction: this.instruction,
      motionEnergy: Math.round(this.motionEnergy * 1000) / 1000,
      progress: this.completed ? 1 : Math.round((this.stepIndex / Math.max(1, this.sequence.length)) * 100) / 100,
    };
  }
}

/**
 * Estimates average frame luminance (0–255) from ImageData for low-light warning.
 */
export function computeLuminance(imageData) {
  if (!imageData || !imageData.data) return 128;
  const d = imageData.data;
  let sum = 0;
  let count = 0;
  // Sample every 16th pixel for negligible CPU overhead
  const step = 64;
  for (let i = 0; i < d.length; i += step) {
    sum += 0.2126 * d[i] + 0.7152 * d[i + 1] + 0.0722 * d[i + 2];
    count++;
  }
  return count ? Math.round(sum / count) : 128;
}

/**
 * Measures simple spatial sharpness/texture variance (helps flag flat low-detail spoof frames).
 */
export function computeTextureVariance(imageData) {
  if (!imageData || !imageData.data || imageData.width < 4) return 0;
  const { data, width, height } = imageData;
  let sum = 0, sq = 0, count = 0;
  for (let y = 2; y < height - 2; y += 6) {
    for (let x = 2; x < width - 2; x += 6) {
      const i = (y * width + x) * 4;
      const j = (y * width + x + 2) * 4;
      const l1 = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
      const l2 = 0.299 * data[j] + 0.587 * data[j + 1] + 0.114 * data[j + 2];
      const g = Math.abs(l1 - l2);
      sum += g;
      sq += g * g;
      count++;
    }
  }
  if (!count) return 0;
  const mean = sum / count;
  return Math.round((sq / count - mean * mean) * 10) / 10;
}
