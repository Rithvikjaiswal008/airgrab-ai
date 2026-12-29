'use strict';

/**
 * AirGrab AI — Automatic Nearby Device Discovery & WebRTC Signaling Engine
 *
 * ZERO manual Peer ID entry required in normal usage.
 * Supports three real discovery transports simultaneously (with duplicate prevention):
 *   1. Local/Hosted WebSocket Signaling Server (auto-discovers devices on same Wi-Fi/hotspot or workspace).
 *   2. Native Tauri UDP/mDNS LAN Discovery (when running inside the Tauri desktop app).
 *   3. Same-Host BroadcastChannel Discovery (real open AirGrab tabs/windows on the same machine).
 *
 * NEVER generates fake or hardcoded devices.
 */

const HEARTBEAT_MS = 8000;
const STALE_TIMEOUT_MS = 22000;
const RECONNECT_MIN_MS = 1500;
const RECONNECT_MAX_MS = 15000;

export class DiscoveryManager {
  constructor(store, callbacks = {}) {
    this.store = store;
    this.onSignal = callbacks.onSignal || (() => {});
    this.onDevicesChanged = callbacks.onDevicesChanged || (() => {});
    this.onStatusChange = callbacks.onStatusChange || (() => {});
    this.onPeerOffline = callbacks.onPeerOffline || (() => {});

    this.devices = new Map(); // deviceId -> deviceInfo
    this.ws = null;
    this.wsUrl = '';
    this.wsConnected = false;
    this.reconnectDelay = RECONNECT_MIN_MS;
    this.reconnectTimer = null;
    this.heartbeatTimer = null;
    this.pruneTimer = null;
    this.broadcast = null;
    this.tauriUnlisten = null;
    this.destroyed = false;
    this.lastWsError = null;
  }

  getSelfInfo(fingerprint = null) {
    const d = this.store.device;
    return {
      id: d.id,
      name: d.name,
      os: d.os,
      osKey: d.osKey,
      runtime: d.runtime,
      browser: d.browser,
      arch: d.arch,
      workspace: (this.store.settings.workspace || 'local-default').trim().toLowerCase(),
      fingerprint: fingerprint || this._fingerprint || null,
      capabilities: ['webrtc-dc', 'sha256-stream', 'face-verify', 'hand-gestures'],
      lastSeen: Date.now(),
      online: true,
    };
  }

  setFingerprint(fp) {
    this._fingerprint = fp;
    this.announce();
  }

  start() {
    this.destroyed = false;
    this._startBroadcastChannel();
    this._startTauriDiscovery();
    this._connectWebSocket();

    this.heartbeatTimer = setInterval(() => {
      this.announce();
    }, HEARTBEAT_MS);

    this.pruneTimer = setInterval(() => {
      this._pruneStale();
    }, 4000);
  }

  stop() {
    this.destroyed = true;
    clearInterval(this.heartbeatTimer);
    clearInterval(this.pruneTimer);
    clearTimeout(this.reconnectTimer);
    if (this.ws) {
      try { this.ws.close(1000, 'shutdown'); } catch {}
      this.ws = null;
    }
    if (this.broadcast) {
      try {
        this.broadcast.postMessage({ type: 'bye', id: this.store.device.id });
        this.broadcast.close();
      } catch {}
      this.broadcast = null;
    }
    if (this.tauriUnlisten) {
      try { this.tauriUnlisten(); } catch {}
      this.tauriUnlisten = null;
    }
  }

  restart() {
    clearTimeout(this.reconnectTimer);
    this.reconnectDelay = RECONNECT_MIN_MS;
    if (this.ws) {
      try { this.ws.close(); } catch {}
      this.ws = null;
    }
    this.wsConnected = false;
    this._connectWebSocket();
    this.announce();
  }

  _resolveWsUrl() {
    const custom = (this.store.settings.signalingUrl || '').trim();
    if (custom) {
      if (/^wss?:\/\//i.test(custom)) return custom;
      if (/^https?:\/\//i.test(custom)) return custom.replace(/^http/i, 'ws').replace(/\/$/, '') + '/ws';
      return (location.protocol === 'https:' ? 'wss://' : 'ws://') + custom.replace(/\/$/, '') + '/ws';
    }
    if (typeof location === 'undefined' || !location.host) return '';
    // Only auto-attempt same-origin WebSocket when served over HTTP(S)
    if (location.protocol === 'http:' || location.protocol === 'https:') {
      const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
      return `${proto}//${location.host}/ws`;
    }
    return '';
  }

  _connectWebSocket() {
    if (this.destroyed) return;
    const url = this._resolveWsUrl();
    this.wsUrl = url;
    if (!url) {
      this._emitStatus();
      return;
    }

    try {
      const ws = new WebSocket(url);
      this.ws = ws;

      const connectTimeout = setTimeout(() => {
        if (ws.readyState === WebSocket.CONNECTING) {
          try { ws.close(); } catch {}
        }
      }, 6000);

      ws.onopen = () => {
        clearTimeout(connectTimeout);
        this.wsConnected = true;
        this.lastWsError = null;
        this.reconnectDelay = RECONNECT_MIN_MS;
        ws.send(JSON.stringify({ type: 'hello', device: this.getSelfInfo() }));
        this._emitStatus();
      };

      ws.onmessage = (event) => {
        let msg;
        try { msg = JSON.parse(event.data); } catch { return; }
        this._handleServerMessage(msg);
      };

      ws.onerror = () => {
        this.lastWsError = 'Signaling server unavailable';
      };

      ws.onclose = () => {
        clearTimeout(connectTimeout);
        if (this.ws === ws) this.ws = null;
        this.wsConnected = false;
        this._emitStatus();
        if (!this.destroyed) {
          this.reconnectTimer = setTimeout(() => this._connectWebSocket(), this.reconnectDelay);
          this.reconnectDelay = Math.min(RECONNECT_MAX_MS, Math.round(this.reconnectDelay * 1.6));
        }
      };
    } catch (e) {
      this.wsConnected = false;
      this.lastWsError = e.message;
      this._emitStatus();
    }
  }

  _handleServerMessage(msg) {
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'peers' && Array.isArray(msg.peers)) {
      for (const p of msg.peers) this._upsertDevice(p, 'lan-ws');
      this._notifyDevices();
    } else if (msg.type === 'peer-joined' && msg.device) {
      this._upsertDevice(msg.device, 'lan-ws');
      this._notifyDevices();
    } else if (msg.type === 'peer-left' && msg.id) {
      this._removeDevice(msg.id, 'lan-ws');
    } else if (msg.type === 'signal' && msg.from && msg.payload) {
      this.onSignal({ from: msg.from, payload: msg.payload, via: 'lan-ws', fromDevice: msg.fromDevice || this.devices.get(msg.from) || null });
    }
  }

  _startBroadcastChannel() {
    if (typeof BroadcastChannel === 'undefined') return;
    try {
      this.broadcast = new BroadcastChannel('airgrab-discovery-v2');
      this.broadcast.onmessage = (e) => {
        const msg = e.data;
        if (!msg || msg.id === this.store.device.id || msg.from === this.store.device.id) return;
        if (msg.type === 'announce' && msg.device) {
          this._upsertDevice(msg.device, 'same-host');
          this._notifyDevices();
          // Respond directly so newly opened tab sees us immediately
          if (!msg.reply) {
            this.broadcast.postMessage({ type: 'announce', reply: true, device: this.getSelfInfo() });
          }
        } else if (msg.type === 'bye' && msg.id) {
          this._removeDevice(msg.id, 'same-host');
        } else if (msg.type === 'signal' && msg.to === this.store.device.id) {
          this.onSignal({ from: msg.from, payload: msg.payload, via: 'same-host', fromDevice: this.devices.get(msg.from) || null });
        }
      };
      this.broadcast.postMessage({ type: 'announce', reply: false, device: this.getSelfInfo() });
    } catch {
      this.broadcast = null;
    }
  }

  async _startTauriDiscovery() {
    const tauri = typeof window !== 'undefined' ? window.__TAURI__ : null;
    if (!tauri?.event?.listen || !tauri?.core?.invoke) return;
    try {
      this.tauriUnlisten = await tauri.event.listen('airgrab-lan-peer', (event) => {
        const peer = event.payload;
        if (peer && peer.id && peer.id !== this.store.device.id) {
          this._upsertDevice(peer, 'native-mdns');
          this._notifyDevices();
        }
      });
      await tauri.core.invoke('start_lan_discovery', { info: this.getSelfInfo() });
    } catch {
      // Native discovery unavailable
    }
  }

  announce() {
    const info = this.getSelfInfo();
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      try { this.ws.send(JSON.stringify({ type: 'heartbeat', device: info })); } catch {}
    }
    if (this.broadcast) {
      try { this.broadcast.postMessage({ type: 'announce', reply: false, device: info }); } catch {}
    }
  }

  sendSignal(targetId, payload) {
    const dev = this.devices.get(targetId);
    const via = dev?.via || (this.wsConnected ? 'lan-ws' : 'same-host');

    if (via === 'same-host' && this.broadcast) {
      this.broadcast.postMessage({
        type: 'signal',
        from: this.store.device.id,
        to: targetId,
        payload,
      });
      return true;
    }

    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({
        type: 'signal',
        to: targetId,
        payload,
      }));
      return true;
    }

    if (this.broadcast) {
      this.broadcast.postMessage({
        type: 'signal',
        from: this.store.device.id,
        to: targetId,
        payload,
      });
      return true;
    }

    throw new Error('No signaling transport available. Start AirGrab signaling server or open on the same host.');
  }

  _upsertDevice(raw, via) {
    if (!raw || typeof raw.id !== 'string' || raw.id === this.store.device.id) return;
    const prev = this.devices.get(raw.id);
    // Prefer WebSocket / native LAN transport over BroadcastChannel for duplicate prevention
    const priority = { 'native-mdns': 3, 'lan-ws': 2, 'same-host': 1 };
    const chosenVia = prev && (priority[prev.via] || 0) > (priority[via] || 0) ? prev.via : via;

    this.devices.set(raw.id, {
      id: raw.id,
      name: String(raw.name || 'Nearby Device').slice(0, 48),
      os: String(raw.os || 'Unknown OS').slice(0, 24),
      osKey: String(raw.osKey || 'unknown'),
      runtime: String(raw.runtime || '').slice(0, 32),
      browser: String(raw.browser || '').slice(0, 24),
      arch: String(raw.arch || '').slice(0, 12),
      workspace: String(raw.workspace || 'local-default'),
      fingerprint: raw.fingerprint || prev?.fingerprint || null,
      capabilities: Array.isArray(raw.capabilities) ? raw.capabilities : [],
      via: chosenVia,
      online: true,
      lastSeen: Date.now(),
    });
  }

  _removeDevice(id, via) {
    const existing = this.devices.get(id);
    if (!existing) return;
    if (via && existing.via !== via) return;
    this.devices.delete(id);
    this.onPeerOffline(id);
    this._notifyDevices();
  }

  _pruneStale() {
    const now = Date.now();
    let changed = false;
    for (const [id, d] of this.devices.entries()) {
      if (now - d.lastSeen > STALE_TIMEOUT_MS) {
        this.devices.delete(id);
        this.onPeerOffline(id);
        changed = true;
      }
    }
    if (changed) this._notifyDevices();
  }

  _notifyDevices() {
    const list = Array.from(this.devices.values()).sort((a, b) => a.name.localeCompare(b.name));
    this.store.nearbyDevices = list;
    this.store.emit('devices');
    this.onDevicesChanged(list);
  }

  _emitStatus() {
    let status;
    if (this.wsConnected) {
      status = { mode: 'lan-ws', connected: true, label: 'LAN Signaling Active', url: this.wsUrl };
    } else if (this.broadcast) {
      status = {
        mode: 'same-host',
        connected: true,
        label: this.lastWsError ? 'Local Tab Discovery (LAN server offline)' : 'Same-Host Auto-Discovery Active',
        url: this.wsUrl,
      };
    } else {
      status = { mode: 'offline', connected: false, label: 'Discovery Offline', url: this.wsUrl };
    }
    this.store.discoveryStatus = status;
    this.store.emit('discovery');
    this.onStatusChange(status);
  }

  async pingServer() {
    if (!this.wsUrl) return { ok: false, error: 'No signaling URL configured' };
    const httpUrl = this.wsUrl.replace(/^ws/i, 'http').replace(/\/ws\/?$/, '/health');
    const start = performance.now();
    try {
      const res = await fetch(httpUrl, { cache: 'no-store' });
      const latency = Math.round(performance.now() - start);
      if (!res.ok) return { ok: false, status: res.status, latency };
      const data = await res.json().catch(() => ({}));
      return { ok: true, latency, data };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  }
}
