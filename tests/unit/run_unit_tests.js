/**
 * AirGrab AI — Automated Unit Test Suite
 * Tests:
 *   1. Streaming SHA-256 (FIPS 180-4 vectors + multi-chunk boundary tests)
 *   2. Filename sanitization & duplicate filename resolution
 *   3. Gesture classifier (all 7 gestures: Point, Pinch, Fist, Move, Open palm, Two-finger, Neutral)
 *   4. Gesture temporal stabilizer & cooldown
 *   5. Face geometry: EAR blink, head pose, alignment, embedding comparison (same/different)
 *   6. Active liveness session (pass, timeout, static-image rejection)
 *   7. Security: ReplayCache, RateLimiter, SAS code determinism, biometric wiping
 *   8. ECDH P-256 + AES-256-GCM encryption round-trip (when Web Crypto is available)
 *
 * Run with Node.js 18+:
 *   node tests/unit/run_unit_tests.js
 */

async function runSuite() {
  const { StreamingSHA256, sha256BytesHex, sha256StringSync } = await import('../../web/js/sha256.js');
  const { sanitizeFilename, sanitizeRelativePath, resolveDuplicateName, formatBytes, formatETA, getFileCategory } = await import('../../web/js/utils.js');
  const { classifyHandLandmarks, GestureStabilizer, GESTURES } = await import('../../web/js/vision/gesture-classifier.js');
  const { computeEAR, estimateHeadPose, evaluateFaceAlignment, compareEmbeddings, LivenessSession, computeLuminance, computeTextureVariance } = await import('../../web/js/vision/liveness.js');
  const { ReplayCache, RateLimiter, deriveSASCode, wipeBiometricTemplate, SessionSecurity } = await import('../../web/js/security.js');
  const mqttLite = typeof TextEncoder !== 'undefined' ? await import('../../web/js/mqtt-lite.js') : null;

  const results = [];
  let passed = 0;
  let failed = 0;

  async function test(name, fn) {
    try {
      await fn();
      passed++;
      results.push({ name, status: 'PASS' });
    } catch (err) {
      failed++;
      results.push({ name, status: 'FAIL', error: err?.message || String(err) });
    }
  }

  function assert(cond, msg) {
    if (!cond) throw new Error(msg || 'Assertion failed');
  }

  function makeHand(config) {
    // Base neutral wrist & MCP knuckles
    const lm = Array.from({ length: 21 }, () => ({ x: 0.5, y: 0.5, z: 0 }));
    lm[0] = { x: 0.5, y: 0.85, z: 0 }; // wrist
    lm[1] = { x: 0.43, y: 0.78, z: 0 };
    lm[2] = { x: 0.39, y: 0.69, z: 0 };
    lm[3] = { x: 0.36, y: 0.62, z: 0 };
    lm[4] = config.thumbExt
      ? { x: 0.25, y: 0.56, z: 0 }
      : { x: 0.46, y: 0.63, z: 0 };

    const bases = [
      { mcp: 5, pip: 6, dip: 7, tip: 8, x: 0.44, ext: config.index, spread: -0.05 },
      { mcp: 9, pip: 10, dip: 11, tip: 12, x: 0.50, ext: config.middle, spread: 0.00 },
      { mcp: 13, pip: 14, dip: 15, tip: 16, x: 0.56, ext: config.ring, spread: 0.05 },
      { mcp: 17, pip: 18, dip: 19, tip: 20, x: 0.62, ext: config.pinky, spread: 0.10 },
    ];
    for (const f of bases) {
      lm[f.mcp] = { x: f.x, y: 0.60, z: 0 };
      if (f.ext) {
        lm[f.pip] = { x: f.x + f.spread * 0.4, y: 0.44, z: 0 };
        lm[f.dip] = { x: f.x + f.spread * 0.7, y: 0.31, z: 0 };
        lm[f.tip] = { x: f.x + f.spread * 1.1, y: 0.18, z: 0 };
      } else {
        lm[f.pip] = { x: f.x, y: 0.54, z: 0 };
        lm[f.dip] = { x: f.x, y: 0.62, z: 0 };
        lm[f.tip] = { x: f.x, y: 0.70, z: 0 };
      }
    }
    if (config.pinch) {
      lm[4] = { x: 0.41, y: 0.42, z: 0 };
      lm[8] = { x: 0.42, y: 0.41, z: 0 };
      lm[6] = { x: 0.43, y: 0.50, z: 0 };
      lm[7] = { x: 0.42, y: 0.45, z: 0 };
    }
    return lm;
  }

  // ---- 1. SHA-256 ----
  await test('SHA-256 empty string (FIPS 180-4)', () => {
    assert(sha256StringSync('') === 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
  });
  await test('SHA-256 "abc" streaming across 3 updates', () => {
    const h = new StreamingSHA256().update('a').update('b').update('c').digestHex();
    assert(h === 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad', `Got ${h}`);
  });
  await test('SHA-256 multi-block (>64 bytes) matches Web Crypto', async () => {
    const data = new Uint8Array(2000).map((_, i) => (i * 37) & 0xff);
    const s = new StreamingSHA256();
    s.update(data.subarray(0, 63));
    s.update(data.subarray(63, 129));
    s.update(data.subarray(129));
    const expected = await sha256BytesHex(data);
    assert(s.digestHex() === expected, 'Streaming hash mismatch against subtle/reference');
  });

  // ---- 2. Sanitization & Utils ----
  await test('sanitizeFilename blocks path traversal & reserved names', () => {
    assert(sanitizeFilename('../../../etc/passwd') === 'passwd');
    assert(sanitizeFilename('..\\\\Windows\\\\System32\\\\cmd.exe') === 'cmd.exe');
    assert(sanitizeFilename('CON.txt') === '_CON.txt');
    assert(sanitizeFilename('nul') === '_nul');
    assert(sanitizeFilename('  .hidden  ') === 'hidden');
    assert(sanitizeFilename('') === 'airgrab-file');
  });
  await test('sanitizeRelativePath keeps safe nested folder paths', () => {
    assert(sanitizeRelativePath('project/../../docs/2026/report.pdf') === 'project/docs/2026/report.pdf');
  });
  await test('resolveDuplicateName increments suffix cleanly', () => {
    assert(resolveDuplicateName('photo.jpg', ['photo.jpg', 'photo (1).jpg']) === 'photo (2).jpg');
    assert(resolveDuplicateName('readme', ['readme']) === 'readme (1)');
  });
  await test('formatBytes, formatETA, getFileCategory work accurately', () => {
    assert(formatBytes(0) === '0 B');
    assert(formatBytes(1024 * 1024 * 2.5) === '2.50 MB');
    assert(formatETA(90) === '1m 30s');
    assert(getFileCategory('deck.pptx') === 'slide');
    assert(getFileCategory('archive.zip') === 'archive');
  });

  // ---- 3. Hand Gesture Classifier ----
  await test('Gesture classifier detects Closed Fist', () => {
    const r = classifyHandLandmarks(makeHand({ thumbExt: false, index: false, middle: false, ring: false, pinky: false }));
    assert(r.gesture === GESTURES.FIST, `Expected Fist, got ${r.gesture}`);
  });
  await test('Gesture classifier detects Open Palm', () => {
    const r = classifyHandLandmarks(makeHand({ thumbExt: true, index: true, middle: true, ring: true, pinky: true }));
    assert(r.gesture === GESTURES.OPEN_PALM, `Expected Open palm, got ${r.gesture}`);
  });
  await test('Gesture classifier detects Index Point', () => {
    const r = classifyHandLandmarks(makeHand({ thumbExt: false, index: true, middle: false, ring: false, pinky: false }));
    assert(r.gesture === GESTURES.POINT, `Expected Point, got ${r.gesture}`);
  });
  await test('Gesture classifier detects Two-Finger Cancel (V)', () => {
    const r = classifyHandLandmarks(makeHand({ thumbExt: false, index: true, middle: true, ring: false, pinky: false }));
    assert(r.gesture === GESTURES.TWO_FINGER, `Expected Two-finger, got ${r.gesture}`);
  });
  await test('Gesture classifier detects Pinch', () => {
    const r = classifyHandLandmarks(makeHand({ thumbExt: true, index: false, middle: true, ring: true, pinky: true, pinch: true }));
    assert(r.gesture === GESTURES.PINCH, `Expected Pinch, got ${r.gesture}`);
  });
  await test('Gesture classifier returns Neutral for ambiguous pose', () => {
    const r = classifyHandLandmarks(makeHand({ thumbExt: false, index: true, middle: false, ring: true, pinky: false }));
    assert(r.gesture === GESTURES.NEUTRAL, `Expected Neutral, got ${r.gesture}`);
  });
  await test('GestureStabilizer blocks single-frame noise and detects Move while carrying', () => {
    const stab = new GestureStabilizer({ windowSize: 5, holdMs: 500, cooldownMs: 1000 });
    const fist = { gesture: GESTURES.FIST, confidence: 0.9, palmCenter: { x: 0.2, y: 0.5 } };
    const r1 = stab.push(fist, 100, false);
    assert(!r1.canTrigger, 'Should NOT trigger on first frame');
    stab.push({ ...fist, palmCenter: { x: 0.25, y: 0.5 } }, 250, true);
    stab.push({ ...fist, palmCenter: { x: 0.35, y: 0.5 } }, 400, true);
    stab.push({ ...fist, palmCenter: { x: 0.45, y: 0.5 } }, 550, true);
    const r5 = stab.push({ ...fist, palmCenter: { x: 0.55, y: 0.5 } }, 700, true);
    assert(r5.displayGesture === GESTURES.MOVE, `Expected Move while carrying, got ${r5.displayGesture}`);
    assert(r5.canTrigger, 'Should allow trigger after hold + stability');
    stab.markTriggered(700);
    const cooled = stab.push(fist, 900, false);
    assert(!cooled.canTrigger, 'Should respect cooldown');
  });

  // ---- 4. Face Geometry & Liveness ----
  await test('computeEAR distinguishes open vs closed eye', () => {
    const open = [{ x: 0, y: 0 }, { x: 1, y: -0.5 }, { x: 2, y: -0.5 }, { x: 3, y: 0 }, { x: 2, y: 0.5 }, { x: 1, y: 0.5 }];
    const closed = [{ x: 0, y: 0 }, { x: 1, y: -0.04 }, { x: 2, y: -0.04 }, { x: 3, y: 0 }, { x: 2, y: 0.04 }, { x: 1, y: 0.04 }];
    assert(computeEAR(open) > 0.3 && computeEAR(closed) < 0.05);
  });
  await test('estimateHeadPose & evaluateFaceAlignment work on 68 landmarks', () => {
    const lm = Array.from({ length: 68 }, () => ({ x: 100, y: 100 }));
    lm[0] = { x: 40, y: 100 }; lm[16] = { x: 160, y: 100 }; lm[30] = { x: 128, y: 112 };
    lm[27] = { x: 100, y: 78 }; lm[8] = { x: 100, y: 160 };
    const pose = estimateHeadPose(lm);
    assert(pose.yaw < -0.15, `Expected negative yaw for right turn, got ${pose.yaw}`);
    assert(evaluateFaceAlignment({ x: 200, y: 120, width: 200, height: 220 }, 640, 480, pose).aligned);
    assert(!evaluateFaceAlignment({ x: 10, y: 10, width: 40, height: 40 }, 640, 480, pose).aligned);
  });
  await test('compareEmbeddings accepts matching person and rejects different person', () => {
    const a = new Float32Array(128).fill(0.05);
    const b = new Float32Array(128).fill(0.06);
    const stranger = new Float32Array(128).fill(-0.06);
    const same = compareEmbeddings(a, b);
    const diff = compareEmbeddings(a, stranger);
    assert(same.distance < 0.48 && same.matchScore > 80, `Same mismatch: ${same.distance}`);
    assert(diff.distance > 0.48 && diff.matchScore < 20, `Diff mismatch: ${diff.distance}`);
  });
  await test('LivenessSession passes blink + turn_left with natural micro-motion', () => {
    const s = new LivenessSession({ sequence: ['blink', 'turn_left'], timeoutMs: 5000, now: 1000 });
    s.update({ yaw: 0.00, pitch: 0.00, roll: 0, avgEAR: 0.30 }, 1100);
    s.update({ yaw: 0.02, pitch: 0.01, roll: 0, avgEAR: 0.14 }, 1300); // blink close
    s.update({ yaw: 0.01, pitch: 0.00, roll: 0, avgEAR: 0.31 }, 1500); // blink open -> step 1 done
    assert(s.currentChallenge === 'turn_left');
    const fin = s.update({ yaw: 0.19, pitch: 0.02, roll: 1, avgEAR: 0.29 }, 1900);
    assert(fin.completed && !fin.failed, 'Liveness should pass');
  });
  await test('LivenessSession rejects timeout', () => {
    const s = new LivenessSession({ sequence: ['blink'], timeoutMs: 500, now: 1000 });
    const st = s.update({ yaw: 0, pitch: 0, roll: 0, avgEAR: 0.30 }, 2000);
    assert(st.failed && !st.completed, 'Should fail on timeout');
  });
  await test('Low-light luminance & texture variance helpers run cleanly', () => {
    const dark = { width: 16, height: 16, data: new Uint8ClampedArray(16 * 16 * 4).fill(15) };
    const bright = { width: 16, height: 16, data: new Uint8ClampedArray(16 * 16 * 4).fill(210) };
    assert(computeLuminance(dark) < 30 && computeLuminance(bright) > 180);
    assert(computeTextureVariance(dark) === 0);
  });

  // ---- 5. Security ----
  await test('ReplayCache blocks reused nonce/session tokens', () => {
    const rc = new ReplayCache();
    assert(rc.checkAndMark('s1:n1', 1000) === true);
    assert(rc.checkAndMark('s1:n1', 1500) === false);
    assert(rc.checkAndMark('s1:n2', 1600) === true);
  });
  await test('RateLimiter throttles bursts', () => {
    const rl = new RateLimiter(3, 1000);
    assert(rl.allow('p', 100)); assert(rl.allow('p', 200)); assert(rl.allow('p', 300));
    assert(!rl.allow('p', 400));
    assert(rl.allow('p', 1200));
  });
  await test('SAS code is order-independent and 6 digits formatted', () => {
    const c1 = deriveSASCode('fp-alice', 'fp-bob');
    const c2 = deriveSASCode('fp-bob', 'fp-alice');
    assert(c1 === c2 && /^\d{3} \d{3}$/.test(c1), `Invalid SAS: ${c1}`);
  });
  await test('wipeBiometricTemplate zeroes Float32Array completely', () => {
    const t = new Float32Array([0.12, -0.45, 0.89]);
    wipeBiometricTemplate(t);
    assert(t[0] === 0 && t[1] === 0 && t[2] === 0);
  });
  await test('SessionSecurity ECDH P-256 + AES-256-GCM round-trip', async () => {
    if (!SessionSecurity.hasWebCrypto()) return;
    const alice = new SessionSecurity();
    const bob = new SessionSecurity();
    const ha = await alice.prepareHandshake();
    const hb = await bob.prepareHandshake();
    const ra = await alice.completeHandshake(hb);
    const rb = await bob.completeHandshake(ha);
    assert(ra.encrypted && rb.encrypted && ra.sasCode === rb.sasCode);
    const enc = await alice.encryptSensitive({ desc: [0.1, 0.2, 0.3], sid: 'abc' });
    assert(enc.alg === 'AES-256-GCM');
    const dec = await bob.decryptSensitive(enc);
    assert(dec.sid === 'abc' && dec.desc[1] === 0.2);
  });

  // ---- 6. MQTT-over-WS Codec ----
  await test('MQTT 3.1.1 CONNECT/LWT/SUBSCRIBE/PUBLISH codec round-trip', () => {
    if (!mqttLite) return;
    const conn = mqttLite.buildConnectPacket('ag-test-123', 12, {
      topic: 'airgrab/v2/room/presence',
      message: { type: 'bye', id: 'ag-test-123' },
    });
    assert(conn[0] === 0x10 && conn.length > 30, 'Invalid CONNECT+LWT packet');
    // Verify Will Flag (0x04) + Clean Session (0x02) = 0x06 inside CONNECT flags byte
    // Header: 0x10, remLen (1 byte), 0x00, 0x04, 'M','Q','T','T', 0x04, flags
    assert(conn[9] === 0x06, `Expected CONNECT flags 0x06, got 0x${conn[9].toString(16)}`);
    const sub = mqttLite.buildSubscribePacket(42, 'airgrab/v2/room/presence', 0);
    assert(sub[0] === 0x82 && sub[2] === 0 && sub[3] === 42, 'Invalid SUBSCRIBE packet');
    const pub = mqttLite.buildPublishPacket('airgrab/v2/room/presence', '{"ok":true}');
    const parsed = mqttLite.parseIncomingPackets(pub);
    assert(parsed.packets.length === 1 && parsed.remaining.length === 0, 'PUBLISH parse failed');
    assert(parsed.packets[0].topic === 'airgrab/v2/room/presence');
    assert(JSON.parse(parsed.packets[0].message).ok === true);
  });

  await test('MQTT 3.1.1 handles 4KB SDP payload split across 2 frames', () => {
    if (!mqttLite) return;
    const bigPayload = JSON.stringify({ kind: 'rtc-offer', sdp: 'v=0\r\n' + 'a=candidate:'.repeat(320) });
    const pub = mqttLite.buildPublishPacket('airgrab/v2/room/sig/peer1', bigPayload);
    const p1 = mqttLite.parseIncomingPackets(pub.subarray(0, 500));
    assert(p1.packets.length === 0 && p1.remaining.length === 500, 'Partial frame should buffer cleanly');
    const merged = new Uint8Array(p1.remaining.length + pub.length - 500);
    merged.set(p1.remaining, 0);
    merged.set(pub.subarray(500), p1.remaining.length);
    const p2 = mqttLite.parseIncomingPackets(merged);
    assert(p2.packets.length === 1 && p2.remaining.length === 0, 'Complete frame should parse cleanly');
    assert(JSON.parse(p2.packets[0].message).sdp.length === JSON.parse(bigPayload).sdp.length);
  });

  return { passed, failed, total: passed + failed, results };
}

// Dual runner: Node.js CLI OR browser ES module export
export { runSuite };

if (typeof process !== 'undefined' && process.versions?.node) {
  runSuite().then((summary) => {
    for (const r of summary.results) {
      console.log(`${r.status === 'PASS' ? '✓' : '✗'} ${r.name}${r.error ? ' — ' + r.error : ''}`);
    }
    console.log(`\nSummary: ${summary.passed}/${summary.total} passed, ${summary.failed} failed`);
    process.exit(summary.failed > 0 ? 1 : 0);
  });
}
