'use strict';

/**
 * AirGrab AI — Secure WebRTC P2P Connection & Streaming File Transfer Engine
 *
 * - Direct device-to-device WebRTC DataChannel (ordered, reliable, DTLS encrypted)
 *   with automatic ICE negotiation over DiscoveryManager (zero Peer ID copy-paste!).
 * - Second encryption layer: ECDH P-256 + AES-256-GCM for sensitive control payloads
 *   (including temporary facial identity embeddings).
 * - Multi-file & folder transfers with relative sanitized paths.
 * - Streaming incremental SHA-256 (O(1) RAM overhead — no 50 MiB cap!).
 * - Direct-to-disk streaming via File System Access API when user chooses a folder,
 *   with safe fallback to Blob download.
 * - Pause, resume, cancel, retry, backpressure handling, speed/ETA telemetry.
 */

import { StreamingSHA256, sha256FileStream } from './sha256.js';
import { SessionSecurity, wipeBiometricTemplate } from './security.js';
import { compareEmbeddings } from './vision/liveness.js';
import { sanitizeFilename, sanitizeRelativePath, resolveDuplicateName, generateUUID, randomHex } from './utils.js';

const DEFAULT_ICE_SERVERS = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
  { urls: 'stun:stun.cloudflare.com:3478' },
  { urls: 'stun:openrelay.metered.ca:80' },
  // Public community TURN/TURNS fallback (Metered Open Relay) for strict NATs/firewalls.
  // Only used when direct LAN/STUN P2P fails; traffic remains end-to-end DTLS encrypted.
  {
    urls: 'turn:openrelay.metered.ca:80',
    username: 'openrelayproject',
    credential: 'openrelayproject',
  },
  {
    urls: 'turn:openrelay.metered.ca:443',
    username: 'openrelayproject',
    credential: 'openrelayproject',
  },
  {
    urls: 'turns:openrelay.metered.ca:443?transport=tcp',
    username: 'openrelayproject',
    credential: 'openrelayproject',
  },
];

const HIGH_WATERMARK = 1024 * 1024; // 1 MiB data channel buffer cap

export class TransferEngine {
  constructor(store, discovery, notifications) {
    this.store = store;
    this.discovery = discovery;
    this.notify = notifications;
    this.security = new SessionSecurity();

    this.pc = null;
    this.dc = null;
    this.remotePeer = null; // Device object
    this.isInitiator = false;
    this.connectTimer = null;
    this.disconnectGraceTimer = null;
    this.expiryTimer = null;
    this.lastConnectAttemptPeerId = null;
    this._pendingIce = [];
    this._rxQueue = Promise.resolve();
    this._handshakePromise = null;
    this._helloSent = false;
    this._remoteTrusted = false;
    this._iceRestartCount = 0;

    // Transfer state machines
    this.outgoing = null; // { id, files, manifest, totalBytes, expiresAt, sending, paused, cancelled, lastPayload, startedAt, sentBytes, faceVerified }
    this.incoming = null; // { id, manifest, totalBytes, expiresAt, encryptedDesc, faceScore, faceDistance, verified }
    this.receiving = null; // { id, manifest, totalBytes, receivedBytes, currentIndex, fileStates, startedAt, writable, hasher }
    this.lastRetryableFiles = null;
    this.epoch = 0;

    // Speed tracker
    this._speedSamples = [];
    this._lastSpeedUpdate = 0;
  }

  async init() {
    const fp = await this.security.initIdentity();
    this.discovery.setFingerprint(fp);
    this.expiryTimer = setInterval(() => this._checkExpiry(), 1000);
  }

  destroy() {
    clearInterval(this.expiryTimer);
    clearTimeout(this.connectTimer);
    this.disconnect(false);
  }

  get isConnected() {
    return Boolean(this.dc && this.dc.readyState === 'open');
  }

  get isTrustedConnection() {
    return this.isConnected && this.store.connectionState === 'trusted';
  }

  /**
   * Connects automatically to a discovered peer object (no manual ID entry!).
   */
  async connectToDevice(device) {
    if (!device?.id || device.id === this.store.device.id) return;
    if (this.remotePeer?.id === device.id && (this.store.connectionState === 'connecting' || this.store.connectionState === 'trusted' || this.store.connectionState === 'awaiting-approval')) {
      return;
    }

    this.disconnect(false);
    this.remotePeer = device;
    this.isInitiator = true;
    this.lastConnectAttemptPeerId = device.id;
    this.store.connectedPeerId = device.id;
    this.store.connectionState = 'connecting';
    this.store.emit('connection');

    try {
      await this._createPeerConnection(device);
      this.dc = this.pc.createDataChannel('airgrab-v2', { ordered: true });
      this._attachDataChannel(this.dc);

      const offer = await this.pc.createOffer();
      await this.pc.setLocalDescription(offer);
      this.discovery.sendSignal(device.id, {
        kind: 'rtc-offer',
        sdp: offer,
        device: this.discovery.getSelfInfo(this.security.fingerprint),
      });

      this._startConnectTimeout(device.id);
    } catch (e) {
      this.notify.notify('Connection failed', e.message, 'error');
      this.disconnect(false);
    }
  }

  /**
   * Handles incoming WebRTC signaling messages from DiscoveryManager.
   */
  async handleSignal({ from, payload, fromDevice }) {
    if (!payload || typeof payload !== 'object') return;

    try {
      if (payload.kind === 'rtc-offer') {
        // Handle seamless in-place ICE restart without tearing down active DataChannel/trust
        if (payload.iceRestart && this.pc && this.remotePeer?.id === from && this.pc.signalingState !== 'closed') {
          await this.pc.setRemoteDescription(new RTCSessionDescription(payload.sdp));
          await this._flushPendingIce();
          const answer = await this.pc.createAnswer();
          await this.pc.setLocalDescription(answer);
          this.discovery.sendSignal(from, {
            kind: 'rtc-answer',
            sdp: answer,
            device: this.discovery.getSelfInfo(this.security.fingerprint),
          });
          return;
        }
        // Tie-breaker if both peers initiated simultaneously
        if (this.remotePeer && this.remotePeer.id === from && this.store.connectionState === 'connecting' && this.isInitiator) {
          if (this.store.device.id < from) return; // Yield to higher ID
          this._closeRTC();
        } else if (this.remotePeer && this.remotePeer.id !== from && this.isConnected) {
          this.discovery.sendSignal(from, { kind: 'rtc-busy' });
          return;
        }

        const peerDev = payload.device || fromDevice || { id: from, name: 'Nearby Device', os: 'Unknown OS' };
        this.remotePeer = peerDev;
        this.isInitiator = false;
        this.store.connectedPeerId = from;
        this.store.connectionState = 'connecting';
        this.store.emit('connection');

        await this._createPeerConnection(peerDev);
        await this.pc.setRemoteDescription(new RTCSessionDescription(payload.sdp));
        await this._flushPendingIce();
        const answer = await this.pc.createAnswer();
        await this.pc.setLocalDescription(answer);
        this.discovery.sendSignal(from, {
          kind: 'rtc-answer',
          sdp: answer,
          device: this.discovery.getSelfInfo(this.security.fingerprint),
        });
        this._startConnectTimeout(from);
      } else if (payload.kind === 'rtc-answer' && this.pc && this.remotePeer?.id === from) {
        await this.pc.setRemoteDescription(new RTCSessionDescription(payload.sdp));
        await this._flushPendingIce();
      } else if (payload.kind === 'rtc-ice' && this.pc && this.remotePeer?.id === from && payload.candidate) {
        if (this.pc.remoteDescription && this.pc.remoteDescription.type) {
          try {
            await this.pc.addIceCandidate(new RTCIceCandidate(payload.candidate));
          } catch {}
        } else {
          // Queue early ICE candidates until remoteDescription is applied
          this._pendingIce.push(payload.candidate);
        }
      } else if (payload.kind === 'rtc-busy' && this.remotePeer?.id === from) {
        this.notify.notify('Device busy', 'The other device is already connected to another peer.', 'warning');
        this.disconnect(false);
      }
    } catch (e) {
      this.notify.notify('Signaling error', e.message, 'error');
    }
  }

  async _flushPendingIce() {
    if (!this.pc || !this._pendingIce.length) return;
    const queue = this._pendingIce.splice(0);
    for (const c of queue) {
      try {
        await this.pc.addIceCandidate(new RTCIceCandidate(c));
      } catch {}
    }
  }

  _getIceServers() {
    const servers = DEFAULT_ICE_SERVERS.slice();
    const customUrl = (this.store.settings.turnUrl || '').trim();
    if (customUrl) {
      const entry = { urls: customUrl };
      if (this.store.settings.turnUser) entry.username = this.store.settings.turnUser;
      if (this.store.settings.turnCredential) entry.credential = this.store.settings.turnCredential;
      servers.push(entry);
    }
    return servers;
  }

  async _attemptIceRestart(reason) {
    if (!this.pc || !this.remotePeer || !this.isInitiator || this._iceRestartCount >= 2) {
      return false;
    }
    this._iceRestartCount++;
    this.notify.notify('Reconnecting…', `${reason} — trying relay path (attempt ${this._iceRestartCount}/2).`, 'info', { duration: 2500 });
    try {
      const offer = await this.pc.createOffer({ iceRestart: true });
      await this.pc.setLocalDescription(offer);
      this.discovery.sendSignal(this.remotePeer.id, {
        kind: 'rtc-offer',
        iceRestart: true,
        sdp: offer,
        device: this.discovery.getSelfInfo(this.security.fingerprint),
      });
      return true;
    } catch {
      return false;
    }
  }

  async _createPeerConnection(device) {
    this._closeRTC();
    // Prepare ephemeral ECDH P-256 keypair BEFORE any DataChannel message can arrive
    this._handshakePromise = this.security.prepareHandshake();
    this._helloSent = false;
    this._iceRestartCount = 0;
    this.pc = new RTCPeerConnection({
      iceServers: this._getIceServers(),
      iceCandidatePoolSize: 4,
    });

    this.pc.onicecandidate = (e) => {
      if (e.candidate && this.remotePeer?.id === device.id) {
        try {
          this.discovery.sendSignal(device.id, { kind: 'rtc-ice', candidate: e.candidate });
        } catch {}
      }
    };

    this.pc.ondatachannel = (e) => {
      if (this.dc) return;
      this.dc = e.channel;
      this._attachDataChannel(this.dc);
    };

    this.pc.onconnectionstatechange = () => {
      if (!this.pc) return;
      const st = this.pc.connectionState;
      if (st === 'connected') {
        clearTimeout(this.disconnectGraceTimer);
        this.disconnectGraceTimer = null;
        this._iceRestartCount = 0;
      } else if (st === 'disconnected') {
        // Brief Wi-Fi blips recover — wait 3.5s, then attempt silent ICE restart before closing
        clearTimeout(this.disconnectGraceTimer);
        this.disconnectGraceTimer = setTimeout(async () => {
          if (!this.pc || this.pc.connectionState !== 'disconnected' || this.store.connectionState === 'idle') return;
          const restarted = await this._attemptIceRestart('Network interrupted');
          if (!restarted) {
            this.notify.notify('Device disconnected', `${this.remotePeer?.name || 'Peer'} went offline.`, 'warning');
            this.disconnect(false);
          }
        }, 3500);
      } else if (st === 'failed') {
        clearTimeout(this.disconnectGraceTimer);
        if (this.store.connectionState === 'idle') return;
        this._attemptIceRestart('Direct link blocked').then((restarted) => {
          if (!restarted) {
            this.notify.notify('Connection dropped', `Could not keep connection to ${this.remotePeer?.name || 'peer'}. Click Connect to retry.`, 'warning');
            this.disconnect(false);
          }
        });
      } else if (st === 'closed') {
        clearTimeout(this.disconnectGraceTimer);
        if (this.store.connectionState !== 'idle') {
          this.disconnect(false);
        }
      }
    };
  }

  _startConnectTimeout(peerId) {
    clearTimeout(this.connectTimer);
    this.connectTimer = setTimeout(() => {
      if (this.remotePeer?.id === peerId && this.store.connectionState === 'connecting') {
        const name = this.remotePeer?.name || 'Device';
        this.disconnect(false);
        // Remove unresponsive ghost device if no answer arrived at all
        if (!this.pc && typeof this.discovery.markPeerUnavailable === 'function') {
          this.discovery.markPeerUnavailable(peerId);
        }
        this.notify.notify('Device unreachable', `${name} did not respond (it may be asleep or off). Refreshed nearby list.`, 'warning');
      }
    }, 10000);
  }

  _attachDataChannel(dc) {
    dc.binaryType = 'arraybuffer';
    dc.bufferedAmountLowThreshold = 256 * 1024;

    dc.onopen = async () => {
      clearTimeout(this.connectTimer);
      try {
        if (!this._handshakePromise) this._handshakePromise = this.security.prepareHandshake();
        const hello = await this._handshakePromise;
        if (!this._helloSent) {
          this._helloSent = true;
          this._sendJSON({
            t: 'hello',
            device: this.discovery.getSelfInfo(this.security.fingerprint),
            sec: hello,
          });
        }
      } catch (e) {
        this.notify.notify('Security handshake error', e.message, 'error');
      }
    };

    dc.onmessage = (event) => {
      if (!this.security.rateLimiter.allow(this.remotePeer?.id || 'peer')) return;
      // Strictly serialize all control & binary frames so chunks never overtake async file-start!
      this._rxQueue = this._rxQueue.then(async () => {
        if (event.data instanceof ArrayBuffer) {
          await this._handleBinaryChunk(event.data);
        } else if (typeof event.data === 'string') {
          let msg;
          try { msg = JSON.parse(event.data); } catch { return; }
          await this._handleControlMessage(msg);
        }
      }).catch(e => this._failActive(e.message));
    };

    dc.onclose = () => {
      if (this.dc === dc && this.store.connectionState !== 'idle') {
        this.notify.notify('Device disconnected', `${this.remotePeer?.name || 'Peer'} disconnected.`, 'warning');
        this.disconnect(false);
      }
    };

    dc.onerror = () => {
      this.notify.notify('Data channel error', 'Peer-to-peer channel encountered a transport error.', 'error');
    };
  }

  trustCurrentPeer() {
    if (!this.remotePeer || !this.isConnected) return;
    this.store.trustDevice(this.remotePeer, this.security.peerFingerprint);
    this._sendJSON({ t: 'trust-ack', trusted: true });
    this._remoteTrusted = this._remoteTrusted ?? false;
    this.store.connectionState = 'trusted';
    this.store.emit('connection');
    this.notify.notify('Device trusted', `Secure session ready with ${this.remotePeer.name}.`, 'success');
  }

  disconnect(notifyPeer = true) {
    if (notifyPeer && this.isConnected) {
      try { this._sendJSON({ t: 'bye' }); } catch {}
    }
    this._resetTransferState('idle');
    this._closeRTC();
    this.security.resetSession();
    this.remotePeer = null;
    this._remoteTrusted = false;
    this.store.connectedPeerId = null;
    this.store.connectionSAS = null;
    this.store.connectionState = 'idle';
    this.store.emit('connection');
  }

  _closeRTC() {
    clearTimeout(this.connectTimer);
    clearTimeout(this.disconnectGraceTimer);
    this.disconnectGraceTimer = null;
    this._pendingIce = [];
    this._rxQueue = Promise.resolve();
    this._handshakePromise = null;
    this._helloSent = false;
    if (this.dc) {
      this.dc.onopen = this.dc.onmessage = this.dc.onclose = this.dc.onerror = null;
      try { this.dc.close(); } catch {}
      this.dc = null;
    }
    if (this.pc) {
      this.pc.onicecandidate = this.pc.ondatachannel = this.pc.onconnectionstatechange = null;
      try { this.pc.close(); } catch {}
      this.pc = null;
    }
  }

  _sendJSON(obj) {
    if (!this.isConnected) throw new Error('Not connected to a nearby device');
    this.dc.send(JSON.stringify(obj));
  }

  async _waitBufferDrain() {
    if (!this.dc || this.dc.bufferedAmount <= HIGH_WATERMARK) return;
    await new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        if (this.dc) this.dc.removeEventListener('bufferedamountlow', finish);
        clearTimeout(t);
        resolve();
      };
      this.dc.addEventListener('bufferedamountlow', finish);
      const t = setTimeout(finish, 80);
    });
  }

  // ==================== CONTROL MESSAGE HANDLING ====================

  async _handleControlMessage(m) {
    if (!m || typeof m.t !== 'string') return;

    if (m.t === 'hello') {
      if (m.device) this.remotePeer = { ...this.remotePeer, ...m.device };
      // Guarantee local ECDH keypair is ready before deriving shared AES-256-GCM key!
      if (!this._handshakePromise) this._handshakePromise = this.security.prepareHandshake();
      await this._handshakePromise;
      const hs = await this.security.completeHandshake(m.sec);
      this.store.connectionSAS = hs.sasCode;
      const alreadyTrusted = this.store.isTrusted(this.remotePeer.id, hs.peerFingerprint);
      if (alreadyTrusted && this.store.settings.autoConnectTrusted) {
        this.store.trustDevice(this.remotePeer, hs.peerFingerprint);
        this.store.connectionState = 'trusted';
        this._sendJSON({ t: 'trust-ack', trusted: true });
        this.notify.notify('Trusted device connected', `${this.remotePeer.name} connected securely.`, 'success');
      } else {
        this.store.connectionState = 'awaiting-approval';
        this.notify.notify('Approve nearby device', `Confirm SAS code ${hs.sasCode} with ${this.remotePeer.name}.`, 'info');
      }
      this.store.emit('connection');
      return;
    }

    if (m.t === 'trust-ack') {
      this._remoteTrusted = Boolean(m.trusted);
      if (this._remoteTrusted && this.store.connectionState === 'trusted') {
        this.notify.notify('Ready to transfer!', `Both devices trusted each other. Encrypted channel active (${this.security.encryptedReady ? 'AES-256-GCM' : 'DTLS'}).`, 'success');
      }
      return;
    }

    if (m.t === 'bye') {
      this.notify.notify('Device disconnected', `${this.remotePeer?.name || 'Peer'} ended the connection.`, 'warning');
      this.disconnect(false);
      return;
    }

    if (!this.isTrustedConnection) {
      this._sendJSON({ t: 'reject', id: m.id, reason: `Device "${this.store.device.name}" has not clicked "Trust This Device" yet.` });
      this.notify.notify('Trust required', `Click "Trust This Device" to accept incoming requests from ${this.remotePeer?.name || 'peer'}.`, 'warning');
      return;
    }

    if (m.t === 'cancel') {
      const reason = m.reason || 'Transfer cancelled by peer.';
      if (this.outgoing || this.incoming || this.receiving) {
        this.store.addHistory({
          direction: this.outgoing ? 'send' : 'receive',
          peerName: this.remotePeer?.name,
          peerOs: this.remotePeer?.os,
          fileCount: this.outgoing?.manifest.length || this.incoming?.manifest.length || this.receiving?.manifest.length || 1,
          fileNames: (this.outgoing?.manifest || this.incoming?.manifest || this.receiving?.manifest || []).map(f => f.name),
          totalBytes: this.outgoing?.totalBytes || this.incoming?.totalBytes || this.receiving?.totalBytes || 0,
          status: 'cancelled',
          reason,
        });
      }
      this._resetTransferState('cancelled', reason);
      this.notify.notify('Transfer cancelled', reason, 'warning');
      return;
    }

    if (m.t === 'offer') {
      if (this.outgoing || this.incoming || this.receiving) {
        this._sendJSON({ t: 'reject', id: m.id, reason: 'Receiving device is busy with another transfer' });
        return;
      }
      const isStrict = this.store.settings.faceMode === 'strict';
      if (isStrict && !this.store.settings.biometricConsent) {
        this._sendJSON({ t: 'reject', id: m.id, reason: 'Biometric consent not enabled on receiving device' });
        this.notify.notify('Transfer blocked', 'Enable biometric consent to verify identity in Strict Mode.', 'warning');
        return;
      }
      // Replay & schema validation
      if (!this.security.replay.checkAndMark(`offer:${m.id}:${m.nonce}`)) {
        this._sendJSON({ t: 'reject', id: m.id, reason: 'Replay detected' });
        this.notify.notify('Security Alert', 'Duplicate/replayed transfer session blocked.', 'error');
        return;
      }
      const offerMode = m.mode === 'direct' ? 'direct' : (m.mode === 'any' ? 'any' : 'strict');
      if (!Array.isArray(m.manifest) || !m.manifest.length || !Number.isInteger(m.totalBytes) || m.totalBytes < 1 || (offerMode === 'strict' && !m.encryptedBio)) {
        this._sendJSON({ t: 'reject', id: m.id, reason: 'Malformed transfer offer' });
        return;
      }
      const expiresAt = Math.min(Date.now() + 180000, Number(m.expiresAt || Date.now() + 60000));
      if (Date.now() >= expiresAt) {
        this._sendJSON({ t: 'reject', id: m.id, reason: 'Transfer session already expired' });
        return;
      }

      const safeManifest = m.manifest.map(item => ({
        index: Number(item.index),
        name: sanitizeFilename(item.name),
        relativePath: sanitizeRelativePath(item.relativePath || item.name),
        size: Number(item.size),
        mime: String(item.mime || 'application/octet-stream').slice(0, 100),
        sha256: /^[a-f0-9]{64}$/.test(item.sha256 || '') ? item.sha256 : null,
      })).filter(it => Number.isInteger(it.size) && it.size >= 0);

      if (!safeManifest.length) {
        this._sendJSON({ t: 'reject', id: m.id, reason: 'No valid files in transfer manifest' });
        return;
      }

      this.incoming = {
        id: m.id,
        mode: offerMode,
        manifest: safeManifest,
        totalBytes: m.totalBytes,
        expiresAt,
        encryptedBio: m.encryptedBio || null,
      };
      const releaseHint = offerMode === 'direct'
        ? `Incoming ${safeManifest.length} file(s) from ${this.remotePeer?.name} — click Accept to save.`
        : (offerMode === 'any'
          ? `Incoming ${safeManifest.length} file(s) from ${this.remotePeer?.name} — click Accept or show Open Palm.`
          : `Incoming ${safeManifest.length} file(s) from ${this.remotePeer?.name} — hold Open Palm to verify your face & receive.`);
      this.store.setTransfer({
        phase: 'waiting-release',
        direction: 'receive',
        sessionId: m.id,
        peerId: this.remotePeer?.id,
        peerName: this.remotePeer?.name,
        files: safeManifest,
        totalBytes: m.totalBytes,
        transferredBytes: 0,
        progress: 0,
        expiresAt,
        message: releaseHint,
        error: null,
      });
      this.notify.notify(
        'Waiting for release gesture',
        `${safeManifest[0].name}${safeManifest.length > 1 ? ` + ${safeManifest.length - 1} more` : ''} — show Open Palm in front of camera to receive.`,
        'info',
        { native: true }
      );
      return;
    }

    if (m.t === 'reject' && this.outgoing?.id === m.id) {
      const reason = m.reason || 'Receiver rejected the transfer or identity mismatch.';
      this.store.addHistory({
        direction: 'send',
        peerName: this.remotePeer?.name,
        peerOs: this.remotePeer?.os,
        fileCount: this.outgoing.manifest.length,
        fileNames: this.outgoing.manifest.map(f => f.name),
        totalBytes: this.outgoing.totalBytes,
        status: 'rejected',
        reason,
      });
      this._resetTransferState('failed', reason);
      this.notify.notify('Transfer rejected', reason, 'error', { native: true });
      return;
    }

    if (m.t === 'accept' && this.outgoing?.id === m.id && !this.outgoing.sending) {
      if (Date.now() > this.outgoing.expiresAt) {
        this._sendJSON({ t: 'cancel', reason: 'Transfer session expired before start.' });
        this._resetTransferState('expired', 'Transfer request expired.');
        this.notify.notify('Transfer request expired', 'Grab the file again to start a new session.', 'warning');
        return;
      }
      this.outgoing.sending = true;
      this.outgoing.startedAt = Date.now();
      this._speedSamples = [];
      this.store.setTransfer({
        phase: 'transferring',
        matchScore: m.matchScore ?? null,
        message: 'Identity verified on receiver! Transferring encrypted chunks…',
      });
      this.notify.notify('File transfer started', `Sending ${this.outgoing.manifest.length} file(s) to ${this.remotePeer?.name}.`, 'info');
      this._streamOutgoingFiles(this.outgoing).catch(e => this._failActive(e.message));
      return;
    }

    if (m.t === 'pause' && this.outgoing?.id === m.id) {
      this.outgoing.paused = true;
      this.store.setTransfer({ phase: 'paused', message: 'Transfer paused by receiver.' });
      return;
    }

    if (m.t === 'resume' && this.outgoing?.id === m.id) {
      this.outgoing.paused = false;
      this.store.setTransfer({ phase: 'transferring', message: 'Transfer resumed…' });
      return;
    }

    if (m.t === 'file-start' && this.receiving?.id === m.id) {
      const idx = Number(m.index);
      const meta = this.receiving.manifest.find(f => f.index === idx);
      if (!meta) return this._failActive('Unexpected file index');
      await this._beginIncomingFile(meta);
      return;
    }

    if (m.t === 'file-end' && this.receiving?.id === m.id) {
      await this._finishIncomingFile(Number(m.index), m.sha256);
      return;
    }

    if (m.t === 'done' && this.outgoing?.id === m.id) {
      const o = this.outgoing;
      const durationMs = Date.now() - (o.startedAt || Date.now());
      this.store.addHistory({
        direction: 'send',
        peerName: this.remotePeer?.name,
        peerOs: this.remotePeer?.os,
        fileCount: o.manifest.length,
        fileNames: o.manifest.map(f => f.name),
        totalBytes: o.totalBytes,
        status: 'completed',
        sha256: o.manifest[0]?.sha256 || null,
        faceVerified: true,
        durationMs,
      });
      this.lastRetryableFiles = null;
      this.outgoing = null;
      this.store.selectedFiles = [];
      this.store.emit('files');
      this.store.setTransfer({
        phase: 'completed',
        progress: 100,
        eta: 0,
        message: 'File transfer completed and verified!',
      });
      this.notify.notify('File transfer completed', `Sent ${o.manifest.length} file(s) with SHA-256 verified.`, 'success', { native: true });
    }
  }

  // ==================== SENDER FLOW (AFTER FIST + FACE + LIVENESS) ====================

  /**
   * Called once sender has closed fist AND passed face check ('any' presence or 'strict' identity).
   * NEVER sends file contents yet — only offer metadata (+ encrypted embedding in 'strict' mode)!
   */
  async grabAndOffer(embedding = null, files = this.store.selectedFiles, mode = 'any') {
    if (!this.isTrustedConnection) {
      throw new Error('Connect and trust a nearby device first.');
    }
    const isStrict = mode === 'strict';
    if (isStrict && !this.store.settings.biometricConsent) {
      throw new Error('Explicit biometric consent is required in Strict Mode.');
    }
    if (!files || !files.length) {
      throw new Error('Select one or more files before grabbing.');
    }
    if (this.outgoing || this.incoming || this.receiving) {
      throw new Error('Finish or cancel the active transfer first.');
    }

    const gen = ++this.epoch;
    const sessionId = generateUUID();
    const expiryMs = Math.max(20, Math.min(300, Number(this.store.settings.sessionExpirySec || 60))) * 1000;
    const expiresAt = Date.now() + expiryMs;

    this.lastRetryableFiles = files.slice();

    // Build manifest with sanitized paths & streaming SHA-256 hash
    const totalBytes = files.reduce((s, f) => s + (f.size || 0), 0);
    if (totalBytes <= 0) {
      throw new Error('Selected files are empty.');
    }

    this.store.setTransfer({
      phase: 'verifying',
      direction: 'send',
      sessionId,
      peerId: this.remotePeer.id,
      peerName: this.remotePeer.name,
      totalBytes,
      transferredBytes: 0,
      progress: 0,
      message: 'Computing SHA-256 fingerprint & preparing grab session…',
    });

    const manifest = [];
    for (let i = 0; i < files.length; i++) {
      const f = files[i];
      const hash = await sha256FileStream(f.file);
      if (gen !== this.epoch) {
        wipeBiometricTemplate(embedding);
        return;
      }
      manifest.push({
        index: i,
        name: sanitizeFilename(f.name),
        relativePath: sanitizeRelativePath(f.relativePath || f.name),
        size: f.size,
        mime: f.type || 'application/octet-stream',
        sha256: hash,
      });
    }

    let encryptedBio = null;
    if (isStrict && embedding) {
      encryptedBio = await this.security.encryptSensitive({
        desc: Array.from(embedding),
        sid: sessionId,
        ts: Date.now(),
      });
      wipeBiometricTemplate(embedding);
    }

    const sendMode = isStrict ? 'strict' : (mode === 'direct' ? 'direct' : 'any');
    this.outgoing = {
      id: sessionId,
      mode: sendMode,
      files: files.map(f => f.file),
      manifest,
      totalBytes,
      expiresAt,
      sending: false,
      paused: false,
      sentBytes: 0,
      startedAt: null,
    };

    this._sendJSON({
      t: 'offer',
      mode: sendMode,
      id: sessionId,
      nonce: randomHex(16),
      manifest,
      totalBytes,
      expiresAt,
      encryptedBio,
    });

    this.store.setTransfer({
      phase: 'grabbed',
      direction: 'send',
      sessionId,
      files: manifest,
      totalBytes,
      transferredBytes: 0,
      progress: 0,
      expiresAt,
      message: `File grabbed! Move to ${this.remotePeer.name} and hold Open Palm within ${Math.round(expiryMs / 1000)}s.`,
      error: null,
    });

    this.notify.notify(
      'File successfully grabbed',
      `Move to ${this.remotePeer.name} and hold Open Palm to verify & receive.`,
      'success',
      { native: true }
    );
  }

  async _streamOutgoingFiles(o) {
    const chunkBytes = Math.max(16, Math.min(256, Number(this.store.settings.chunkSizeKB || 64))) * 1024;
    for (let i = 0; i < o.manifest.length; i++) {
      if (this.outgoing !== o || !this.isConnected) return;
      const meta = o.manifest[i];
      const file = o.files[i];
      this.store.setTransfer({ currentFileName: meta.name });
      this._sendJSON({ t: 'file-start', id: o.id, index: meta.index });

      let offset = 0;
      while (offset < file.size) {
        if (this.outgoing !== o || !this.isConnected) return;
        while (o.paused) {
          await new Promise(r => setTimeout(r, 120));
          if (this.outgoing !== o || !this.isConnected) return;
        }
        await this._waitBufferDrain();
        const end = Math.min(file.size, offset + chunkBytes);
        const buf = await file.slice(offset, end).arrayBuffer();
        if (this.outgoing !== o || !this.isConnected) return;
        this.dc.send(buf);
        offset = end;
        o.sentBytes += buf.byteLength;
        this._updateProgress(o.sentBytes, o.totalBytes, meta.name);
      }

      this._sendJSON({ t: 'file-end', id: o.id, index: meta.index, sha256: meta.sha256 });
    }
    this.store.setTransfer({
      phase: 'verifying-integrity',
      progress: 99,
      message: 'Waiting for receiver SHA-256 integrity confirmation…',
    });
  }

  // ==================== RECEIVER FLOW (AFTER OPEN PALM + FACE + LIVENESS) ====================

  /**
   * Authorizes an incoming offer:
   *   - In 'any' mode: accepts immediately after local face-presence + Open Palm gesture (no embedding comparison).
   *   - In 'strict' mode: decrypts sender's ephemeral embedding, performs 1:1 comparison, wipes BOTH, and accepts only on match.
   */
  async verifyAndAccept(freshEmbedding = null, presenceOnly = false) {
    const o = this.incoming;
    if (!o) throw new Error('No pending incoming transfer to verify.');
    if (Date.now() > o.expiresAt) {
      wipeBiometricTemplate(freshEmbedding);
      this._sendJSON({ t: 'reject', id: o.id, reason: 'Transfer session expired' });
      this._resetTransferState('expired', 'Transfer request expired.');
      throw new Error('Transfer request expired.');
    }

    if (o.mode === 'any' || o.mode === 'direct' || presenceOnly) {
      wipeBiometricTemplate(freshEmbedding);
      this.receiving = {
        id: o.id,
        mode: o.mode || 'any',
        manifest: o.manifest,
        totalBytes: o.totalBytes,
        receivedBytes: 0,
        startedAt: Date.now(),
        activeFile: null,
        usedNames: new Set(this.store.receivedFiles.map(f => f.name)),
      };
      this.incoming = null;
      this._speedSamples = [];
      this._sendJSON({ t: 'accept', id: o.id, matchScore: null, mode: o.mode || 'any' });
      this.store.setTransfer({
        phase: 'transferring',
        direction: 'receive',
        matchScore: null,
        matchDistance: null,
        message: o.mode === 'direct'
          ? 'Transfer accepted (Direct Encrypted). Receiving files…'
          : 'Face & Open Palm detected (Any Face mode). Receiving files…',
      });
      this.notify.notify('Transfer started', 'Receiving encrypted SHA-256 verified files.', 'success', { native: true });
      return { matched: true, mode: o.mode || 'any', matchScore: null };
    }

    let senderDesc = null;
    try {
      const payload = await this.security.decryptSensitive(o.encryptedBio);
      if (payload.sid !== o.id || !Array.isArray(payload.desc) || payload.desc.length !== 128) {
        throw new Error('Invalid or tampered biometric template payload.');
      }
      senderDesc = new Float32Array(payload.desc);
      const cmp = compareEmbeddings(freshEmbedding, senderDesc);
      const threshold = Number(this.store.settings.faceThreshold || 0.58);

      if (cmp.distance > threshold) {
        this._sendJSON({ t: 'reject', id: o.id, reason: 'Identity mismatch — unauthorized recipient.' });
        this.store.addHistory({
          direction: 'receive',
          peerName: this.remotePeer?.name,
          peerOs: this.remotePeer?.os,
          fileCount: o.manifest.length,
          fileNames: o.manifest.map(f => f.name),
          totalBytes: o.totalBytes,
          status: 'rejected',
          faceVerified: false,
          matchScore: cmp.matchScore,
          reason: `Identity mismatch (distance ${cmp.distance} > ${threshold})`,
        });
        this._resetTransferState('failed', `Identity mismatch. File transfer blocked (${cmp.matchScore}% similarity).`);
        this.notify.notify('Identity mismatch', 'Unauthorized user detected. File contents were NEVER transmitted.', 'error', { native: true });
        return { matched: false, ...cmp };
      }

      // Match passed — initialize streaming receiver
      this.receiving = {
        id: o.id,
        manifest: o.manifest,
        totalBytes: o.totalBytes,
        receivedBytes: 0,
        startedAt: Date.now(),
        activeFile: null,
        usedNames: new Set(this.store.receivedFiles.map(f => f.name)),
      };
      this.incoming = null;
      this._speedSamples = [];

      this._sendJSON({ t: 'accept', id: o.id, matchScore: cmp.matchScore });
      this.store.setTransfer({
        phase: 'transferring',
        direction: 'receive',
        matchScore: cmp.matchScore,
        matchDistance: cmp.distance,
        message: `Face successfully verified (${cmp.matchScore}%). Receiving files…`,
      });
      this.notify.notify('Face successfully verified', `Identity confirmed (${cmp.matchScore}% match). Starting encrypted transfer.`, 'success', { native: true });
      return { matched: true, ...cmp };
    } finally {
      // Strictly wipe BOTH temporary biometric templates from memory
      wipeBiometricTemplate(freshEmbedding);
      wipeBiometricTemplate(senderDesc);
      if (o) o.encryptedBio = null;
    }
  }

  async _beginIncomingFile(meta) {
    const r = this.receiving;
    const safeName = resolveDuplicateName(meta.name, r.usedNames);
    r.usedNames.add(safeName);

    let writable = null;
    let savedToDisk = false;
    // Use File System Access API direct-to-disk streaming when configured
    if (this.store.downloadDirHandle && typeof this.store.downloadDirHandle.getFileHandle === 'function') {
      try {
        // Recursively create nested folders when preserving folder transfer structure
        let dirHandle = this.store.downloadDirHandle;
        const relParts = sanitizeRelativePath(meta.relativePath || safeName).split('/');
        const leafName = relParts.pop() || safeName;
        for (const folderName of relParts) {
          dirHandle = await dirHandle.getDirectoryHandle(folderName, { create: true });
        }
        const fh = await dirHandle.getFileHandle(resolveDuplicateName(leafName, new Set()), { create: true });
        writable = await fh.createWritable();
        savedToDisk = true;
      } catch {
        writable = null;
        savedToDisk = false;
      }
    }

    r.activeFile = {
      meta,
      safeName,
      bytes: 0,
      hasher: new StreamingSHA256(),
      writable,
      savedToDisk,
      parts: writable ? null : [],
    };
    this.store.setTransfer({ currentFileName: safeName });
  }

  async _handleBinaryChunk(buf) {
    const r = this.receiving;
    if (!r || !r.activeFile) return;
    const af = r.activeFile;
    if (af.bytes + buf.byteLength > af.meta.size) {
      throw new Error('Received data exceeds declared file size');
    }
    const view = new Uint8Array(buf);
    af.hasher.update(view);
    if (af.writable) {
      await af.writable.write(view);
    } else {
      af.parts.push(view);
    }
    af.bytes += buf.byteLength;
    r.receivedBytes += buf.byteLength;
    this._updateProgress(r.receivedBytes, r.totalBytes, af.safeName);
  }

  async _finishIncomingFile(index, declaredSha) {
    const r = this.receiving;
    if (!r || !r.activeFile || r.activeFile.meta.index !== index) {
      throw new Error('File stream state mismatch');
    }
    const af = r.activeFile;
    const computedSha = af.hasher.digestHex();
    const expectedSha = declaredSha || af.meta.sha256;

    if (af.bytes !== af.meta.size || (expectedSha && computedSha !== expectedSha)) {
      if (af.writable) { try { await af.writable.abort(); } catch {} }
      throw new Error(`SHA-256 integrity check failed for ${af.safeName}. File discarded.`);
    }

    let url = null;
    if (af.writable) {
      await af.writable.close();
    } else {
      const blob = new Blob(af.parts, { type: af.meta.mime });
      url = URL.createObjectURL(blob);
      af.parts = null;
    }

    this.store.receivedFiles.unshift({
      id: generateUUID(),
      name: af.safeName,
      relativePath: af.meta.relativePath,
      size: af.bytes,
      mime: af.meta.mime,
      sha256: computedSha,
      verified: true,
      url,
      savedToDisk: af.savedToDisk,
      fromPeer: this.remotePeer?.name || 'Nearby Device',
      receivedAt: Date.now(),
    });
    this.store.emit('received');
    r.activeFile = null;

    // Check if all files in manifest completed
    if (r.receivedBytes >= r.totalBytes) {
      const durationMs = Date.now() - r.startedAt;
      this._sendJSON({ t: 'done', id: r.id });
      this.store.addHistory({
        direction: 'receive',
        peerName: this.remotePeer?.name,
        peerOs: this.remotePeer?.os,
        fileCount: r.manifest.length,
        fileNames: r.manifest.map(f => f.name),
        totalBytes: r.totalBytes,
        status: 'completed',
        sha256: computedSha,
        faceVerified: true,
        matchScore: this.store.transfer.matchScore,
        durationMs,
      });
      this.receiving = null;
      this.store.setTransfer({
        phase: 'completed',
        progress: 100,
        eta: 0,
        message: af.savedToDisk
          ? `Saved ${r.manifest.length} verified file(s) directly to your selected folder.`
          : `Received ${r.manifest.length} verified file(s). Click Download to save.`,
      });
      this.notify.notify('File transfer completed', `Received ${af.safeName} (SHA-256 verified).`, 'success', { native: true });
    }
  }

  // ==================== CONTROLS ====================

  rejectIncoming(reason = 'Transfer rejected by recipient.') {
    const o = this.incoming;
    if (!o) return;
    try { this._sendJSON({ t: 'reject', id: o.id, reason }); } catch {}
    this.store.addHistory({
      direction: 'receive',
      peerName: this.remotePeer?.name,
      peerOs: this.remotePeer?.os,
      fileCount: o.manifest.length,
      fileNames: o.manifest.map(f => f.name),
      totalBytes: o.totalBytes,
      status: 'rejected',
      faceVerified: false,
      reason,
    });
    this._resetTransferState('cancelled', reason);
    this.notify.notify('Transfer rejected', reason, 'warning');
  }

  pause() {
    if (this.outgoing && this.outgoing.sending && !this.outgoing.paused) {
      this.outgoing.paused = true;
      this.store.setTransfer({ phase: 'paused', message: 'Transfer paused.' });
    } else if (this.receiving) {
      this._sendJSON({ t: 'pause', id: this.receiving.id });
      this.store.setTransfer({ phase: 'paused', message: 'Paused transfer…' });
    }
  }

  resume() {
    if (this.outgoing && this.outgoing.paused) {
      this.outgoing.paused = false;
      this.store.setTransfer({ phase: 'transferring', message: 'Transfer resumed…' });
    } else if (this.receiving) {
      this._sendJSON({ t: 'resume', id: this.receiving.id });
      this.store.setTransfer({ phase: 'transferring', message: 'Resumed transfer…' });
    }
  }

  cancel(reason = 'Transfer cancelled by user.') {
    const hadActive = Boolean(this.outgoing || this.incoming || this.receiving);
    if (this.isConnected && hadActive) {
      try { this._sendJSON({ t: 'cancel', reason }); } catch {}
    }
    this._resetTransferState('cancelled', reason);
    if (hadActive) this.notify.notify('Transfer cancelled', reason, 'warning');
  }

  _failActive(reason) {
    if (this.isConnected) {
      try { this._sendJSON({ t: 'cancel', reason }); } catch {}
    }
    this._resetTransferState('failed', reason);
    this.notify.notify('File transfer failed', reason, 'error', { native: true });
  }

  _resetTransferState(phase = 'idle', message = '') {
    this.epoch++;
    if (this.receiving?.activeFile?.writable) {
      this.receiving.activeFile.writable.abort().catch(() => {});
    }
    if (this.incoming) this.incoming.encryptedBio = null;
    this.outgoing = null;
    this.incoming = null;
    this.receiving = null;
    this._speedSamples = [];
    this.store.setTransfer({
      phase,
      direction: phase === 'idle' ? null : this.store.transfer.direction,
      progress: 0,
      speed: 0,
      eta: null,
      expiresAt: null,
      message: message || (this.isTrustedConnection ? 'Ready. Select a file and close your fist to grab.' : 'Waiting for nearby device connection.'),
      error: phase === 'failed' ? message : null,
    });
  }

  _updateProgress(done, total, currentFileName) {
    const now = performance.now();
    this._speedSamples.push({ t: now, bytes: done });
    while (this._speedSamples.length > 2 && now - this._speedSamples[0].t > 2500) {
      this._speedSamples.shift();
    }
    if (now - this._lastSpeedUpdate < 90 && done < total) return;
    this._lastSpeedUpdate = now;

    const first = this._speedSamples[0];
    const dt = (now - first.t) / 1000;
    const speed = dt > 0.05 ? Math.max(0, (done - first.bytes) / dt) : 0;
    const eta = speed > 0 ? Math.max(0, (total - done) / speed) : null;
    const progress = total > 0 ? Math.min(99.5, (done / total) * 100) : 0;

    this.store.setTransfer({
      transferredBytes: done,
      progress: Math.round(progress * 10) / 10,
      speed,
      eta,
      currentFileName,
    });
  }

  _checkExpiry() {
    const now = Date.now();
    if (this.incoming && now > this.incoming.expiresAt) {
      try { this._sendJSON({ t: 'cancel', reason: 'Transfer expired.' }); } catch {}
      this._resetTransferState('expired', 'Incoming transfer request expired.');
      this.notify.notify('Transfer request expired', 'Ask the sender to grab the file again.', 'warning');
    } else if (this.outgoing && !this.outgoing.sending && now > this.outgoing.expiresAt) {
      try { this._sendJSON({ t: 'cancel', reason: 'Transfer expired.' }); } catch {}
      this._resetTransferState('expired', 'Pending grab session expired.');
      this.notify.notify('Transfer request expired', 'The 60-second grab window elapsed. Close your fist again to retry.', 'warning');
    }
  }
}
