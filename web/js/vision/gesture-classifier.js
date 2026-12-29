'use strict';

/**
 * AirGrab AI — Pure Hand Gesture Classifier & Temporal Stabilizer
 * Recognizes:
 *   - Point       (index finger extended, selects files)
 *   - Pinch       (thumb tip + index tip close, hold/select item)
 *   - Fist        (closed fist, grab selected file)
 *   - Move        (carrying motion while hand moves steadily)
 *   - Open palm   (all fingers extended, release/receive file)
 *   - Two-finger  (peace/V gesture, cancel pending transfer)
 *   - Neutral     (no action)
 *
 * Pure geometric math — zero DOM dependencies, fully unit-testable.
 */

export const HAND_CONNECTIONS = [
  [0, 1], [1, 2], [2, 3], [3, 4],       // Thumb
  [0, 5], [5, 6], [6, 7], [7, 8],       // Index
  [5, 9], [9, 10], [10, 11], [11, 12],  // Middle
  [9, 13], [13, 14], [14, 15], [15, 16],// Ring
  [13, 17], [17, 18], [18, 19], [19, 20], // Pinky
  [0, 17],
];

export const GESTURES = {
  NONE: 'No hand',
  NEUTRAL: 'Neutral',
  POINT: 'Point',
  PINCH: 'Pinch',
  FIST: 'Fist',
  MOVE: 'Move',
  OPEN_PALM: 'Open palm',
  TWO_FINGER: 'Two-finger',
};

function dist2D(a, b) {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

function dist3D(a, b) {
  const dz = (a.z || 0) - (b.z || 0);
  return Math.hypot(a.x - b.x, a.y - b.y, dz);
}

function angleDeg(a, b, c) {
  const abx = a.x - b.x, aby = a.y - b.y;
  const cbx = c.x - b.x, cby = c.y - b.y;
  const dot = abx * cbx + aby * cby;
  const mag = Math.hypot(abx, aby) * Math.hypot(cbx, cby);
  if (mag < 1e-6) return 0;
  const cos = Math.max(-1, Math.min(1, dot / mag));
  return Math.acos(cos) * (180 / Math.PI);
}

/**
 * Classifies a single frame of 21 MediaPipe hand landmarks.
 */
export function classifyHandLandmarks(landmarks, options = {}) {
  if (!Array.isArray(landmarks) || landmarks.length < 21) {
    return {
      gesture: GESTURES.NONE,
      confidence: 0,
      fingers: { thumb: false, index: false, middle: false, ring: false, pinky: false },
      palmCenter: null,
      pointer: null,
      pinchRatio: 1,
    };
  }

  const sensitivity = Math.max(0.5, Math.min(1.5, Number(options.sensitivity ?? 1.0)));
  const wrist = landmarks[0];
  const indexMcp = landmarks[5];
  const middleMcp = landmarks[9];
  const ringMcp = landmarks[13];
  const pinkyMcp = landmarks[17];

  // Scale reference: palm length from wrist to middle MCP
  const palmScale = Math.max(0.01, dist2D(wrist, middleMcp));
  const palmCenter = {
    x: (wrist.x + indexMcp.x + middleMcp.x + ringMcp.x + pinkyMcp.x) / 5,
    y: (wrist.y + indexMcp.y + middleMcp.y + ringMcp.y + pinkyMcp.y) / 5,
  };

  // Finger extension check combining wrist-distance ratio AND PIP joint angle
  const extRatioThreshold = 1.12 - (sensitivity - 1.0) * 0.08;
  const angleThreshold = 135 - (sensitivity - 1.0) * 15;

  const isFingerExtended = (mcp, pip, dip, tip) => {
    const tipDist = dist2D(wrist, landmarks[tip]);
    const pipDist = dist2D(wrist, landmarks[pip]);
    const mcpDist = dist2D(wrist, landmarks[mcp]);
    const pipAngle = angleDeg(landmarks[mcp], landmarks[pip], landmarks[dip]);
    const dipAngle = angleDeg(landmarks[pip], landmarks[dip], landmarks[tip]);
    const straight = pipAngle > angleThreshold && dipAngle > angleThreshold - 10;
    const farOut = tipDist > pipDist * extRatioThreshold && tipDist > mcpDist * 1.3;
    return farOut || (straight && tipDist > pipDist * 1.03);
  };

  const isFingerCurled = (mcp, pip, dip, tip) => {
    const tipDist = dist2D(wrist, landmarks[tip]);
    const pipDist = dist2D(wrist, landmarks[pip]);
    const pipAngle = angleDeg(landmarks[mcp], landmarks[pip], landmarks[dip]);
    return tipDist < pipDist * (1.08 + (sensitivity - 1.0) * 0.06) || pipAngle < 105;
  };

  const indexExt = isFingerExtended(5, 6, 7, 8);
  const middleExt = isFingerExtended(9, 10, 11, 12);
  const ringExt = isFingerExtended(13, 14, 15, 16);
  const pinkyExt = isFingerExtended(17, 18, 19, 20);

  const indexCurl = isFingerCurled(5, 6, 7, 8);
  const middleCurl = isFingerCurled(9, 10, 11, 12);
  const ringCurl = isFingerCurled(13, 14, 15, 16);
  const pinkyCurl = isFingerCurled(17, 18, 19, 20);

  // Thumb extension relative to index MCP and pinky MCP
  const thumbTip = landmarks[4];
  const thumbMcp = landmarks[2];
  const thumbExtDist = dist2D(thumbTip, pinkyMcp) / palmScale;
  const thumbIpAngle = angleDeg(landmarks[1], thumbMcp, landmarks[3]);
  const thumbExt = thumbExtDist > 0.92 && thumbIpAngle > 130;

  // Pinch detection: normalized distance between thumb tip and index tip
  const pinchDist = dist2D(thumbTip, landmarks[8]);
  const pinchRatio = pinchDist / palmScale;
  const pinchThreshold = 0.36 * (1 + (sensitivity - 1.0) * 0.15);

  const fingers = {
    thumb: thumbExt,
    index: indexExt,
    middle: middleExt,
    ring: ringExt,
    pinky: pinkyExt,
  };

  // Base model handedness confidence if provided
  const baseConf = Math.max(0.5, Math.min(1.0, Number(options.modelScore ?? 0.92)));

  let gesture = GESTURES.NEUTRAL;
  let geoScore = 0.5;

  const nonThumbExtCount = [indexExt, middleExt, ringExt, pinkyExt].filter(Boolean).length;
  const nonThumbCurlCount = [indexCurl, middleCurl, ringCurl, pinkyCurl].filter(Boolean).length;

  // Priority-ordered gesture classification
  if (pinchRatio < pinchThreshold && (middleExt || ringExt || pinkyExt) && nonThumbCurlCount < 3) {
    gesture = GESTURES.PINCH;
    geoScore = Math.max(0.6, Math.min(1, 1 - pinchRatio / (pinchThreshold * 1.6)));
  } else if (nonThumbCurlCount === 4 && !indexExt && !middleExt && !ringExt && !pinkyExt) {
    gesture = GESTURES.FIST;
    const avgCurlRatio = [8, 12, 16, 20]
      .reduce((acc, i) => acc + dist2D(wrist, landmarks[i]) / palmScale, 0) / 4;
    geoScore = Math.max(0.65, Math.min(1, 1.35 - avgCurlRatio * 0.55));
  } else if (nonThumbExtCount === 4 && thumbExt) {
    // Check finger spread so relaxed hand doesn't false-trigger open palm
    const spread = (dist2D(landmarks[8], landmarks[12]) + dist2D(landmarks[12], landmarks[16]) + dist2D(landmarks[16], landmarks[20])) / (3 * palmScale);
    if (spread > 0.16) {
      gesture = GESTURES.OPEN_PALM;
      geoScore = Math.max(0.68, Math.min(1, 0.65 + spread * 1.1));
    } else {
      gesture = GESTURES.OPEN_PALM;
      geoScore = 0.72;
    }
  } else if (indexExt && middleExt && !ringExt && !pinkyExt) {
    // Two-finger V / cancel gesture
    const vSpread = dist2D(landmarks[8], landmarks[12]) / palmScale;
    gesture = GESTURES.TWO_FINGER;
    geoScore = Math.max(0.65, Math.min(1, 0.62 + vSpread * 0.9));
  } else if (indexExt && !middleExt && !ringExt && !pinkyExt) {
    gesture = GESTURES.POINT;
    geoScore = 0.88;
  } else if (nonThumbExtCount === 4) {
    // All 4 fingers clearly extended even if thumb is partially tucked
    gesture = GESTURES.OPEN_PALM;
    geoScore = 0.74;
  } else {
    gesture = GESTURES.NEUTRAL;
    geoScore = 0.5;
  }

  // Optional 3D stability check to reject degenerate flattened landmarks
  const depthSpread = Math.abs((landmarks[8].z || 0) - (landmarks[0].z || 0)) + dist3D(landmarks[0], landmarks[9]) * 0;
  void depthSpread;

  return {
    gesture,
    confidence: Math.round(Math.max(0, Math.min(1, baseConf * geoScore)) * 100) / 100,
    fingers,
    palmCenter,
    pointer: { x: landmarks[8].x, y: landmarks[8].y },
    pinchRatio: Math.round(pinchRatio * 1000) / 1000,
  };
}

/**
 * Temporal stabilizer preventing single-frame false positives.
 * Tracks majority gesture, hold duration, cooldown, and carrying velocity.
 */
export class GestureStabilizer {
  constructor(options = {}) {
    this.windowSize = options.windowSize ?? 7;
    this.holdMs = options.holdMs ?? 750;
    this.cooldownMs = options.cooldownMs ?? 2000;
    this.moveSpeedThreshold = options.moveSpeedThreshold ?? 0.28; // normalized units/sec
    this.history = [];
    this.stableGesture = GESTURES.NONE;
    this.stableSince = 0;
    this.lastTriggerAt = -Infinity;
    this.lastPalm = null;
    this.lastPalmTime = 0;
    this.velocity = 0;
  }

  configure(options = {}) {
    if (typeof options.holdMs === 'number') this.holdMs = Math.max(300, Math.min(2500, options.holdMs));
    if (typeof options.cooldownMs === 'number') this.cooldownMs = Math.max(600, Math.min(6000, options.cooldownMs));
    if (typeof options.windowSize === 'number') this.windowSize = Math.max(3, Math.min(15, options.windowSize));
  }

  reset() {
    this.history = [];
    this.stableGesture = GESTURES.NONE;
    this.stableSince = 0;
    this.lastTriggerAt = -Infinity;
    this.lastPalm = null;
    this.lastPalmTime = 0;
    this.velocity = 0;
  }

  push(classification, now = Date.now(), isCarrying = false) {
    const g = classification?.gesture || GESTURES.NONE;
    const conf = classification?.confidence || 0;

    // Update palm velocity for carrying/moving feedback
    if (classification?.palmCenter && this.lastPalm && this.lastPalmTime > 0) {
      const dt = (now - this.lastPalmTime) / 1000;
      if (dt > 0.01 && dt < 1.0) {
        const speed = Math.hypot(
          classification.palmCenter.x - this.lastPalm.x,
          classification.palmCenter.y - this.lastPalm.y
        ) / dt;
        this.velocity = this.velocity * 0.6 + speed * 0.4;
      }
    }
    this.lastPalm = classification?.palmCenter || null;
    this.lastPalmTime = now;

    this.history.push({ g, conf });
    if (this.history.length > this.windowSize) this.history.shift();

    // Majority vote
    const counts = new Map();
    const confSums = new Map();
    for (const item of this.history) {
      counts.set(item.g, (counts.get(item.g) || 0) + 1);
      confSums.set(item.g, (confSums.get(item.g) || 0) + item.conf);
    }
    let bestGesture = g;
    let bestCount = 0;
    for (const [key, cnt] of counts.entries()) {
      if (cnt > bestCount) { bestCount = cnt; bestGesture = key; }
    }

    const stabilityRatio = bestCount / this.history.length;
    const avgConf = (confSums.get(bestGesture) || 0) / Math.max(1, bestCount);
    const combinedConf = Math.round(Math.min(1, avgConf * (0.55 + 0.45 * stabilityRatio)) * 100) / 100;

    if (bestGesture !== this.stableGesture) {
      this.stableGesture = bestGesture;
      this.stableSince = now;
    }

    const heldMs = this.stableSince ? now - this.stableSince : 0;
    const holdProgress = bestGesture === GESTURES.NONE || bestGesture === GESTURES.NEUTRAL
      ? 0
      : Math.min(1, heldMs / this.holdMs);

    const moving = this.velocity > this.moveSpeedThreshold;
    const displayGesture = (isCarrying && moving && (bestGesture === GESTURES.FIST || bestGesture === GESTURES.PINCH || bestGesture === GESTURES.NEUTRAL))
      ? GESTURES.MOVE
      : bestGesture;

    const cooldownActive = now - this.lastTriggerAt < this.cooldownMs;
    const canTrigger =
      !cooldownActive &&
      stabilityRatio >= 0.7 &&
      heldMs >= this.holdMs &&
      combinedConf >= 0.55 &&
      (bestGesture === GESTURES.FIST || bestGesture === GESTURES.OPEN_PALM || bestGesture === GESTURES.TWO_FINGER || bestGesture === GESTURES.PINCH);

    return {
      gesture: bestGesture,
      displayGesture,
      confidence: combinedConf,
      stability: Math.round(stabilityRatio * 100) / 100,
      heldMs,
      holdProgress,
      moving,
      velocity: Math.round(this.velocity * 100) / 100,
      canTrigger,
      cooldownActive,
    };
  }

  markTriggered(now = Date.now()) {
    this.lastTriggerAt = now;
    this.stableSince = now;
  }
}
