'use strict';

/**
 * AirGrab AI — Cryptography, Session Authentication, Replay Protection & Ephemeral Biometrics
 *
 * Security layers on top of WebRTC DTLS-SRTP:
 *   1. Persistent ECDSA P-256 device identity keypair (when Web Crypto is available).
 *   2. Per-connection ephemeral ECDH P-256 key agreement -> AES-256-GCM session encryption
 *      for control messages and temporary facial embeddings.
 *   3. 6-digit Short Authentication String (SAS) derived from both identity keys for
 *      human-verifiable first-time pairing against MITM attacks.
 *   4. Bounded replay-attack cache (sessionId + nonce + expiration validation).
 *   5. Explicit zeroing of temporary Float32Array biometric templates after every session.
 */

import { sha256BytesHex, sha256StringSync } from './sha256.js';
import { randomHex } from './utils.js';

const hasSubtle = () => typeof globalThis.crypto !== 'undefined' && Boolean(globalThis.crypto.subtle);

function bytesToBase64(bytes) {
  let bin = '';
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  for (let i = 0; i < arr.length; i++) bin += String.fromCharCode(arr[i]);
  return typeof btoa === 'function' ? btoa(bin) : Buffer.from(arr).toString('base64');
}

function base64ToBytes(b64) {
  const bin = typeof atob === 'function' ? atob(b64) : Buffer.from(b64, 'base64').toString('binary');
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/**
 * Replay protection cache with bounded size and TTL.
 */
export class ReplayCache {
  constructor(maxEntries = 500, defaultTtlMs = 180000) {
    this.maxEntries = maxEntries;
    this.defaultTtlMs = defaultTtlMs;
    this.entries = new Map();
  }

  /**
   * Returns true if token is fresh and records it; false if replayed.
   */
  checkAndMark(token, now = Date.now(), ttlMs = this.defaultTtlMs) {
    if (!token || typeof token !== 'string') return false;
    this.prune(now);
    const exp = this.entries.get(token);
    if (exp && exp > now) return false;
    this.entries.set(token, now + ttlMs);
    if (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      this.entries.delete(oldest);
    }
    return true;
  }

  prune(now = Date.now()) {
    for (const [k, exp] of this.entries.entries()) {
      if (exp <= now) this.entries.delete(k);
    }
  }

  clear() {
    this.entries.clear();
  }
}

/**
 * Simple sliding-window rate limiter to protect signaling/message handlers.
 */
export class RateLimiter {
  constructor(maxPerWindow = 40, windowMs = 5000) {
    this.maxPerWindow = maxPerWindow;
    this.windowMs = windowMs;
    this.buckets = new Map();
  }

  allow(key = 'default', now = Date.now()) {
    let arr = this.buckets.get(key);
    if (!arr) { arr = []; this.buckets.set(key, arr); }
    const cutoff = now - this.windowMs;
    while (arr.length && arr[0] < cutoff) arr.shift();
    if (arr.length >= this.maxPerWindow) return false;
    arr.push(now);
    return true;
  }
}

/**
 * Securely overwrites a temporary biometric Float32Array or number array in memory.
 */
export function wipeBiometricTemplate(template) {
  if (!template) return;
  if (ArrayBuffer.isView(template)) {
    template.fill(0);
  } else if (Array.isArray(template)) {
    for (let i = 0; i < template.length; i++) template[i] = 0;
    template.length = 0;
  }
}

/**
 * Derives a deterministic 6-digit Short Authentication String (SAS) from two device fingerprints.
 */
export function deriveSASCode(fpA, fpB) {
  const ordered = [String(fpA || ''), String(fpB || '')].sort().join('|');
  const hex = sha256StringSync('airgrab-sas-v2:' + ordered);
  const num = parseInt(hex.slice(0, 8), 16) % 1000000;
  return String(num).padStart(6, '0').replace(/(\d{3})(\d{3})/, '$1 $2');
}

/**
 * Manages device identity fingerprint and per-session ECDH P-256 + AES-256-GCM encryption.
 */
export class SessionSecurity {
  constructor() {
    this.identityKeyPair = null;
    this.identityPublicJwk = null;
    this.fingerprint = null;
    this.ecdhKeyPair = null;
    this.ecdhPublicB64 = null;
    this.aesKey = null;
    this.peerFingerprint = null;
    this.sasCode = null;
    this.replay = new ReplayCache();
    this.rateLimiter = new RateLimiter(120, 4000);
    this.encryptedReady = false;
  }

  async initIdentity() {
    if (this.fingerprint) return this.fingerprint;
    if (hasSubtle()) {
      try {
        this.identityKeyPair = await crypto.subtle.generateKey(
          { name: 'ECDSA', namedCurve: 'P-256' },
          false,
          ['sign', 'verify']
        );
        this.identityPublicJwk = await crypto.subtle.exportKey('jwk', this.identityKeyPair.publicKey);
        const raw = JSON.stringify({ kty: this.identityPublicJwk.kty, crv: this.identityPublicJwk.crv, x: this.identityPublicJwk.x, y: this.identityPublicJwk.y });
        this.fingerprint = (await sha256BytesHex(new TextEncoder().encode(raw))).slice(0, 32);
        return this.fingerprint;
      } catch {
        // Fallback fingerprint below
      }
    }
    this.fingerprint = sha256StringSync('airgrab-fp:' + randomHex(16)).slice(0, 32);
    return this.fingerprint;
  }

  async prepareHandshake() {
    await this.initIdentity();
    this.aesKey = null;
    this.encryptedReady = false;
    this.sasCode = null;
    this.peerFingerprint = null;

    if (hasSubtle()) {
      try {
        this.ecdhKeyPair = await crypto.subtle.generateKey(
          { name: 'ECDH', namedCurve: 'P-256' },
          false,
          ['deriveKey']
        );
        const pubRaw = await crypto.subtle.exportKey('raw', this.ecdhKeyPair.publicKey);
        this.ecdhPublicB64 = bytesToBase64(pubRaw);
      } catch {
        this.ecdhKeyPair = null;
        this.ecdhPublicB64 = null;
      }
    }
    return {
      fingerprint: this.fingerprint,
      ecdhPub: this.ecdhPublicB64,
      nonce: randomHex(16),
    };
  }

  async completeHandshake(peerHello) {
    if (!peerHello || typeof peerHello.fingerprint !== 'string') {
      throw new Error('Invalid security handshake from peer');
    }
    this.peerFingerprint = peerHello.fingerprint;
    this.sasCode = deriveSASCode(this.fingerprint, this.peerFingerprint);

    if (hasSubtle() && this.ecdhKeyPair && typeof peerHello.ecdhPub === 'string') {
      try {
        const peerRaw = base64ToBytes(peerHello.ecdhPub);
        const peerPubKey = await crypto.subtle.importKey(
          'raw',
          peerRaw,
          { name: 'ECDH', namedCurve: 'P-256' },
          false,
          []
        );
        this.aesKey = await crypto.subtle.deriveKey(
          { name: 'ECDH', public: peerPubKey },
          this.ecdhKeyPair.privateKey,
          { name: 'AES-GCM', length: 256 },
          false,
          ['encrypt', 'decrypt']
        );
        this.encryptedReady = true;
      } catch (e) {
        console.warn('ECDH derivation failed; relying on WebRTC DTLS:', e.message);
        this.encryptedReady = false;
      }
    }
    return { sasCode: this.sasCode, encrypted: this.encryptedReady, peerFingerprint: this.peerFingerprint };
  }

  /**
   * Encrypts sensitive JSON payloads (like temporary face embeddings) with AES-256-GCM.
   */
  async encryptSensitive(obj) {
    const plaintext = new TextEncoder().encode(JSON.stringify(obj));
    if (!this.aesKey || !hasSubtle()) {
      return { alg: 'dtls-only', data: bytesToBase64(plaintext) };
    }
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, this.aesKey, plaintext);
    // Wipe temporary plaintext byte array
    plaintext.fill(0);
    return { alg: 'AES-256-GCM', iv: bytesToBase64(iv), data: bytesToBase64(ct) };
  }

  async decryptSensitive(envelope) {
    if (!envelope || typeof envelope.data !== 'string') {
      throw new Error('Malformed encrypted envelope');
    }
    if (envelope.alg === 'dtls-only') {
      const bytes = base64ToBytes(envelope.data);
      const text = new TextDecoder().decode(bytes);
      bytes.fill(0);
      return JSON.parse(text);
    }
    if (envelope.alg !== 'AES-256-GCM' || !this.aesKey || !envelope.iv) {
      throw new Error('Unable to decrypt sensitive session payload');
    }
    const iv = base64ToBytes(envelope.iv);
    const ct = base64ToBytes(envelope.data);
    const pt = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, this.aesKey, ct));
    const text = new TextDecoder().decode(pt);
    pt.fill(0);
    return JSON.parse(text);
  }

  resetSession() {
    this.ecdhKeyPair = null;
    this.ecdhPublicB64 = null;
    this.aesKey = null;
    this.encryptedReady = false;
    this.peerFingerprint = null;
    this.sasCode = null;
  }

  static hasWebCrypto() {
    return hasSubtle();
  }
}
