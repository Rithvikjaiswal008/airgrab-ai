'use strict';

/**
 * AirGrab AI — Centralized Application State & Settings Persistence
 * Never persists raw images, biometric face embeddings, or sensitive file contents.
 */

import { detectEnvironment, generateDefaultDeviceName, generateUUID } from './utils.js';

const STORAGE_KEY = 'airgrab.settings.v2';
const TRUSTED_KEY = 'airgrab.trusted.v2';
const HISTORY_KEY = 'airgrab.history.v2';
const DEVICE_KEY = 'airgrab.device.v2';

export const DEFAULT_SETTINGS = {
  theme: 'dark',
  deviceName: '',
  signalingUrl: '', // Empty = auto-detect same-origin /ws when available
  turnUrl: '', // Optional dedicated TURN server URL (empty = use OpenRelay public fallback)
  turnUser: '',
  turnCredential: '',
  workspace: 'local-default', // Logical room for automatic discovery (no Peer ID copy-paste!)
  autoConnectTrusted: true,
  gestureSensitivity: 1.0,
  gestureHoldMs: 600,
  gestureCooldownMs: 1800,
  faceMode: 'any', // 'any' (any visible face + hand gestures) | 'strict' (1:1 same-person match)
  faceThreshold: 0.58,
  requireLiveness: false,
  sessionExpirySec: 60,
  mirrorPreview: true,
  cameraDeviceId: '',
  preferredResolution: 'auto', // 'auto' | '720p' | '480p' | '360p'
  biometricConsent: true, // Presence mode processes locally without sending any embedding
  desktopNotifications: true,
  chunkSizeKB: 64,
  downloadDirName: 'Browser Downloads',
};

function safeReadJSON(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
}

function safeWriteJSON(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
}

export class AppStore {
  constructor() {
    this.listeners = new Set();
    const env = detectEnvironment();

    const savedDevice = safeReadJSON(DEVICE_KEY, null);
    const savedSettings = safeReadJSON(STORAGE_KEY, {});
    this.settings = { ...DEFAULT_SETTINGS, ...savedSettings };

    if (!this.settings.deviceName) {
      this.settings.deviceName = savedDevice?.name || generateDefaultDeviceName();
    }

    this.device = {
      id: savedDevice?.id || generateUUID(),
      name: this.settings.deviceName,
      os: env.os,
      osKey: env.osKey,
      runtime: env.runtime,
      browser: env.browser,
      arch: env.arch,
      deviceType: env.deviceType,
      isTauri: env.isTauri,
    };
    safeWriteJSON(DEVICE_KEY, { id: this.device.id, name: this.device.name });

    this.trustedDevices = safeReadJSON(TRUSTED_KEY, []);
    this.history = safeReadJSON(HISTORY_KEY, []);

    // Ephemeral runtime state (never persisted)
    this.view = 'dashboard';
    this.nearbyDevices = []; // Array of discovered devices
    this.connectedPeerId = null;
    this.connectionState = 'idle'; // idle | connecting | awaiting-approval | trusted | disconnected
    this.connectionSAS = null; // 6-digit visual pairing verification code
    this.discoveryStatus = { mode: 'init', connected: false, label: 'Starting discovery…', url: '' };
    this.networkOnline = typeof navigator !== 'undefined' ? navigator.onLine : true;

    this.selectedFiles = []; // Array<{ id, file, relativePath, name, size, type, previewUrl }>
    this.focusedFileIndex = 0;

    this.vision = {
      active: false,
      loading: false,
      modelStatus: 'Not loaded', // Not loaded | Loading… | Ready | Error
      handModelReady: false,
      faceModelReady: false,
      fps: 0,
      gesture: 'No hand',
      displayGesture: 'No hand',
      handedness: '—',
      gestureConfidence: 0,
      holdProgress: 0,
      palmPos: null, // { x: 0..1, y: 0..1 } mirrored screen-space coordinates for floating file visual
      pointerPos: null,
      grabbedVisual: false,
      targetPeerId: null, // Currently hovered recipient target during palm-release
      faceCount: 0,
      faceStatus: 'Face verification idle',
      faceConfidence: 0,
      faceAligned: false,
      alignmentMessage: '',
      lowLight: false,
      luminance: 0,
      livenessActive: false,
      livenessInstruction: '',
      livenessProgress: 0,
      verified: false,
      resolution: '—',
      error: null,
    };

    this.transfer = {
      phase: 'idle', // idle | verifying | grabbed | waiting-release | transferring | paused | verifying-integrity | completed | cancelled | failed | expired
      direction: null, // 'send' | 'receive'
      sessionId: null,
      peerId: null,
      peerName: '',
      files: [],
      totalBytes: 0,
      transferredBytes: 0,
      progress: 0,
      speed: 0,
      eta: null,
      message: 'Waiting for nearby device connection.',
      expiresAt: null,
      matchScore: null,
      matchDistance: null,
      currentFileName: '',
      error: null,
    };

    this.receivedFiles = []; // Runtime downloadable blobs { id, name, relativePath, size, mime, sha256, verified, url, savedToDisk, receivedAt }
    this.downloadDirHandle = null; // Optional File System Access API directory handle
    this.diagnosticsResults = {}; // testId -> { status, detail, suggestion, durationMs, checkedAt }
    this.deferredInstallPrompt = null;
    this.updateAvailable = false;
  }

  subscribe(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  emit(topic = '*') {
    for (const fn of this.listeners) {
      try { fn(topic, this); } catch (e) { console.error('Store listener error:', e); }
    }
  }

  updateSettings(patch) {
    this.settings = { ...this.settings, ...patch };
    if (patch.deviceName) {
      this.device.name = String(patch.deviceName).trim().slice(0, 48) || this.device.name;
      this.settings.deviceName = this.device.name;
      safeWriteJSON(DEVICE_KEY, { id: this.device.id, name: this.device.name });
    }
    safeWriteJSON(STORAGE_KEY, this.settings);
    this.emit('settings');
  }

  isTrusted(deviceId, fingerprint = null) {
    const entry = this.trustedDevices.find(d => d.id === deviceId);
    if (!entry) return false;
    if (fingerprint && entry.fingerprint && entry.fingerprint !== fingerprint) return false;
    return true;
  }

  trustDevice(device, fingerprint = null) {
    if (!device?.id) return;
    const idx = this.trustedDevices.findIndex(d => d.id === device.id);
    const record = {
      id: device.id,
      name: device.name || 'Nearby Device',
      os: device.os || 'Unknown OS',
      runtime: device.runtime || '',
      fingerprint: fingerprint || device.fingerprint || null,
      trustedAt: Date.now(),
      lastSeen: Date.now(),
    };
    if (idx >= 0) this.trustedDevices[idx] = { ...this.trustedDevices[idx], ...record };
    else this.trustedDevices.push(record);
    safeWriteJSON(TRUSTED_KEY, this.trustedDevices);
    this.emit('trusted');
  }

  removeTrustedDevice(deviceId) {
    this.trustedDevices = this.trustedDevices.filter(d => d.id !== deviceId);
    safeWriteJSON(TRUSTED_KEY, this.trustedDevices);
    this.emit('trusted');
  }

  addHistory(entry) {
    const item = {
      id: entry.id || generateUUID(),
      direction: entry.direction || 'send',
      peerName: entry.peerName || 'Unknown Device',
      peerOs: entry.peerOs || '',
      fileCount: entry.fileCount || 1,
      fileNames: Array.isArray(entry.fileNames) ? entry.fileNames.slice(0, 5) : [],
      totalBytes: entry.totalBytes || 0,
      status: entry.status || 'completed', // completed | failed | cancelled | rejected | expired
      sha256: entry.sha256 || null,
      faceVerified: Boolean(entry.faceVerified),
      matchScore: entry.matchScore ?? null,
      durationMs: entry.durationMs || 0,
      reason: entry.reason || '',
      timestamp: Date.now(),
    };
    this.history.unshift(item);
    if (this.history.length > 100) this.history.length = 100;
    safeWriteJSON(HISTORY_KEY, this.history);
    this.emit('history');
  }

  clearHistory() {
    this.history = [];
    safeWriteJSON(HISTORY_KEY, this.history);
    this.emit('history');
  }

  setVision(patch) {
    this.vision = { ...this.vision, ...patch };
    this.emit('vision');
  }

  setTransfer(patch) {
    this.transfer = { ...this.transfer, ...patch };
    this.emit('transfer');
  }

  setView(view) {
    this.view = view;
    this.emit('view');
  }
}
