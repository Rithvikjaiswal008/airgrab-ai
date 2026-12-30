'use strict';

/**
 * AirGrab AI — Automatic Nearby Device Discovery & WebRTC Signaling Engine
 *
 * ZERO manual Peer ID entry required in normal usage.
 * Supports four real discovery transports simultaneously (with duplicate prevention):
 *   1. Native Tauri UDP/mDNS LAN Discovery (when running inside the Tauri desktop app).
 *   2. Local/Custom WebSocket Signaling Server (`server/server.js`, auto on localhost/custom URL).
 *   3. Public MQTT-over-WebSocket Relay (`wss://broker.emqx.io:8084/mqtt` / fallback HiveMQ)
 *      so ANY two laptops opening the static HTTPS GitHub Pages link automatically discover
 *      each other using a SHA-256-hashed workspace room — zero server & zero Peer IDs!
 *   4. Same-Host BroadcastChannel Discovery (real open AirGrab tabs/windows on the same machine).
 *
 * PRIVACY: Only minimal device metadata & WebRTC SDP/ICE signaling traverse discovery relays.
 * File contents and temporary facial embeddings travel strictly peer-to-peer over DTLS WebRTC.
 * NEVER generates fake or hardcoded devices.
 */

import { MqttLiteClient } from './mqtt-lite.js';
import { sha256StringSync } from './sha256.js';

const HEARTBEAT_MS = 4000;
const STALE_TIMEOUT_MS = 11000; // Quickly removes powered-off / sleeping laptops
const RECONNECT_MIN_MS = 1200;
const RECONNECT_MAX_MS = 12000;

const PUBLIC_MQTT_BROKERS = [
  'wss://broker.emqx.io:8084/mqtt',
  'wss://broker.hivemq.com:8884/mqtt',
];

const STATIC_HOSTS = new Set(['github.io', 'pages.dev', 'netlify.app', 'vercel.app']);

function isStaticHost(hostname) {
  if (!hostname) return false;
  for (const suffix of STATIC_HOSTS) {
    if (hostname === suffix || hostname.endsWith('.' + suffix)) return true;
  }
  return false;
}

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

    this.mqtt = null;
    this.mqttConnected = false;
    this.mqttBroker = '';
    this.mqttBrokerIdx = 0;
    this.mqttReconnectTimer = null;
    this.mqttTopicBase = '';
    this.lastMqttError = null;

    this.reconnectDelay = RECONNECT_MIN_MS;
    this.reconnectTimer = null;
    this.heartbeatTimer = null;
    this.pruneTimer = null;
    this.broadcast = null;
    this.tauriUnlisten = null;
    this.destroyed = false;
    this.lastWsError = null;
    this._unloadBound = () => this.sendBye();
    this._visibilityBound = () => {
      if (document.visibilityState === 'visible') {
        this._pruneStale();
        if (!this.mqttConnected && !this.wsConnected) this._connectMqtt();
        this.announce();
      }
    };
    this._onlineBound = () => {
      this._pruneStale();
      if (!this.wsConnected) this._connectWebSocket();
      if (!this.mqttConnected) this._connectMqtt();
      this.announce();
    };
  }

  getWorkspace() {
    return (this.store.settings.workspace || 'local-default').trim().toLowerCase().slice(0, 40) || 'local-default';
  }

  _computeTopicBase() {
    const hash = sha256StringSync('airgrab-room-v2:' + this.getWorkspace()).slice(0, 20);
    return `airgrab/v2/${hash}`;
  }

  getSelfInfo(fingerprint = null) {
    const d = this.store.device;
    return {
      id: d.id,
      name: d.name,
      os: d.os,
      osKey: d.osKey,
      deviceType: d.deviceType || 'Laptop',
      runtime: d.runtime,
      browser: d.browser,
      arch: d.arch,
      workspace: this.getWorkspace(),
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
    this.mqttTopicBase = this._computeTopicBase();

    this._startBroadcastChannel();
    this._startTauriDiscovery();
    this._connectWebSocket();
    this._connectMqtt();

    if (typeof window !== 'undefined') {
      window.addEventListener('beforeunload', this._unloadBound);
      window.addEventListener('pagehide', this._unloadBound);
      window.addEventListener('online', this._onlineBound);
      document.addEventListener('visibilitychange', this._visibilityBound);
    }

    this.heartbeatTimer = setInterval(() => {
      this.announce();
    }, HEARTBEAT_MS);

    this.pruneTimer = setInterval(() => {
      this._pruneStale();
    }, 2500);
  }

  stop() {
    this.destroyed = true;
    this.sendBye();
    if (typeof window !== 'undefined') {
      window.removeEventListener('beforeunload', this._unloadBound);
      window.removeEventListener('pagehide', this._unloadBound);
      window.removeEventListener('online', this._onlineBound);
      document.removeEventListener('visibilitychange', this._visibilityBound);
    }
    clearInterval(this.heartbeatTimer);
    clearInterval(this.pruneTimer);
    clearTimeout(this.reconnectTimer);
    clearTimeout(this.mqttReconnectTimer);
    if (this.ws) {
      try { this.ws.close(1000, 'shutdown'); } catch {}
      this.ws = null;
    }
    if (this.mqtt) {
      this.mqtt.close();
      this.mqtt = null;
      this.mqttConnected = false;
    }
    if (this.broadcast) {
      try { this.broadcast.close(); } catch {}
      this.broadcast = null;
    }
    if (this.tauriUnlisten) {
      try { this.tauriUnlisten(); } catch {}
      this.tauriUnlisten = null;
    }
  }

  sendBye() {
    const byeMsg = { type: 'bye', id: this.store.device.id };
    if (this.mqtt && this.mqttConnected && this.mqttTopicBase) {
      try { this.mqtt.publish(`${this.mqttTopicBase}/presence`, byeMsg); } catch {}
    }
    if (this.broadcast) {
      try { this.broadcast.postMessage(byeMsg); } catch {}
    }
  }

  restart() {
    this.sendBye();
    this.devices.clear();
    this._notifyDevices();

    clearTimeout(this.reconnectTimer);
    clearTimeout(this.mqttReconnectTimer);
    this.reconnectDelay = RECONNECT_MIN_MS;
    this.mqttTopicBase = this._computeTopicBase();

    if (this.ws) {
      try { this.ws.close(); } catch {}
      this.ws = null;
    }
    this.wsConnected = false;

    if (this.mqtt) {
      this.mqtt.close();
      this.mqtt = null;
      this.mqttConnected = false;
    }

    this._connectWebSocket();
    this._connectMqtt();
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
    // Static HTTPS hosts (e.g. GitHub Pages) don't run a /ws backend — skip noisy failing probe!
    if (isStaticHost(location.hostname)) return '';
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
      }, 5000);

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

  async _connectMqtt() {
    if (this.destroyed || this.wsConnected) return;
    if (typeof WebSocket === 'undefined') return;
    // Don't double-connect if user set a custom local WebSocket server that's actively connecting
    const brokerUrl = PUBLIC_MQTT_BROKERS[this.mqttBrokerIdx % PUBLIC_MQTT_BROKERS.length];
    this.mqttBroker = brokerUrl;

    if (this.mqtt) {
      this.mqtt.close();
      this.mqtt = null;
    }

    const topicBase = this.mqttTopicBase;
    const client = new MqttLiteClient(brokerUrl, {
      clientId: `ag-${this.store.device.id.replace(/[^a-zA-Z0-9]/g, '').slice(0, 12)}-${Math.random().toString(36).slice(2, 7)}`,
      keepAliveSec: 12,
      // Last Will: broker auto-broadcasts "bye" if laptop powers off or closes lid abruptly!
      will: {
        topic: `${topicBase}/presence`,
        message: { type: 'bye', id: this.store.device.id },
      },
      onConnect: () => {
        if (this.destroyed || this.mqtt !== client) return;
        this.mqttConnected = true;
        this.lastMqttError = null;
        client.subscribe(`${topicBase}/presence`);
        client.subscribe(`${topicBase}/sig/${this.store.device.id}`);
        // Announce presence immediately (and reply-request so peers already in room answer!)
        client.publish(`${topicBase}/presence`, { type: 'announce', reply: false, device: this.getSelfInfo() });
        this._emitStatus();
      },
      onMessage: (topic, raw) => {
        let msg;
        try { msg = JSON.parse(raw); } catch { return; }
        if (!msg || typeof msg !== 'object') return;
        if (topic.endsWith('/presence')) {
          if (msg.id === this.store.device.id || msg.device?.id === this.store.device.id) return;
          if (msg.type === 'announce' && msg.device) {
            if (msg.device.workspace && msg.device.workspace !== this.getWorkspace()) return;
            this._upsertDevice(msg.device, 'cloud-mqtt');
            this._notifyDevices();
            if (!msg.reply) {
              client.publish(`${topicBase}/presence`, { type: 'announce', reply: true, device: this.getSelfInfo() });
            }
          } else if (msg.type === 'bye' && msg.id) {
            this._removeDevice(msg.id, 'cloud-mqtt');
          }
        } else if (topic.endsWith(`/sig/${this.store.device.id}`)) {
          if (msg.type === 'signal' && msg.from && msg.from !== this.store.device.id && msg.payload) {
            this.onSignal({
              from: msg.from,
              payload: msg.payload,
              via: 'cloud-mqtt',
              fromDevice: msg.fromDevice || this.devices.get(msg.from) || null,
            });
          }
        }
      },
      onClose: () => {
        if (this.mqtt !== client) return;
        this.mqttConnected = false;
        this._emitStatus();
        if (!this.destroyed) {
          this.mqttBrokerIdx++;
          this.mqttReconnectTimer = setTimeout(() => this._connectMqtt(), 3000);
        }
      },
    });

    this.mqtt = client;
    try {
      await client.connect(7000);
    } catch (e) {
      this.mqttConnected = false;
      this.lastMqttError = e.message;
      this._emitStatus();
      if (!this.destroyed) {
        this.mqttBrokerIdx++;
        this.mqttReconnectTimer = setTimeout(() => this._connectMqtt(), 4500);
      }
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
          if (msg.device.workspace && msg.device.workspace !== this.getWorkspace()) return;
          this._upsertDevice(msg.device, 'same-host');
          this._notifyDevices();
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
    if (this.mqtt && this.mqttConnected && this.mqttTopicBase) {
      try { this.mqtt.publish(`${this.mqttTopicBase}/presence`, { type: 'announce', reply: false, device: info }); } catch {}
    }
    if (this.broadcast) {
      try { this.broadcast.postMessage({ type: 'announce', reply: false, device: info }); } catch {}
    }
  }

  sendSignal(targetId, payload) {
    const dev = this.devices.get(targetId);
    const via = dev?.via || (this.wsConnected ? 'lan-ws' : (this.mqttConnected ? 'cloud-mqtt' : 'same-host'));

    if (via === 'same-host' && this.broadcast) {
      this.broadcast.postMessage({ type: 'signal', from: this.store.device.id, to: targetId, payload });
      return true;
    }

    if (via === 'lan-ws' && this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({ type: 'signal', to: targetId, payload }));
      return true;
    }

    if (this.mqtt && this.mqttConnected && this.mqttTopicBase) {
      return this.mqtt.publish(`${this.mqttTopicBase}/sig/${targetId}`, {
        type: 'signal',
        from: this.store.device.id,
        fromDevice: this.getSelfInfo(),
        payload,
      });
    }

    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({ type: 'signal', to: targetId, payload }));
      return true;
    }

    if (this.broadcast) {
      this.broadcast.postMessage({ type: 'signal', from: this.store.device.id, to: targetId, payload });
      return true;
    }

    throw new Error('No signaling transport connected yet. Check your internet/Wi-Fi connection and retry.');
  }

  _upsertDevice(raw, via) {
    if (!raw || typeof raw.id !== 'string' || raw.id === this.store.device.id) return;
    const prev = this.devices.get(raw.id);
    const priority = { 'native-mdns': 4, 'lan-ws': 3, 'cloud-mqtt': 2, 'same-host': 1 };
    const chosenVia = prev && (priority[prev.via] || 0) > (priority[via] || 0) ? prev.via : via;

    this.devices.set(raw.id, {
      id: raw.id,
      name: String(raw.name || 'Nearby Device').slice(0, 48),
      os: String(raw.os || 'Unknown OS').slice(0, 24),
      osKey: String(raw.osKey || 'unknown'),
      deviceType: String(raw.deviceType || (/iphone|android.*mobile/i.test(raw.os || '') ? 'Mobile' : 'Laptop')).slice(0, 16),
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

  markPeerUnavailable(id) {
    if (!id || !this.devices.has(id)) return;
    this.devices.delete(id);
    this.onPeerOffline(id);
    this._notifyDevices();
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
    } else if (this.mqttConnected) {
      status = { mode: 'cloud-mqtt', connected: true, label: 'Live Relay Discovery Active', url: this.mqttBroker };
    } else if (this.broadcast) {
      status = {
        mode: 'same-host',
        connected: true,
        label: this.lastMqttError ? 'Same-Host Only (Relay connecting…)' : 'Connecting to Live Discovery…',
        url: this.mqttBroker || this.wsUrl,
      };
    } else {
      status = { mode: 'offline', connected: false, label: 'Discovery Offline', url: this.wsUrl };
    }
    this.store.discoveryStatus = status;
    this.store.emit('discovery');
    this.onStatusChange(status);
  }

  async pingServer() {
    if (this.mqttConnected && !this.wsUrl) {
      return { ok: true, latency: 0, data: { mode: 'cloud-mqtt', broker: this.mqttBroker, clients: this.devices.size + 1 } };
    }
    if (!this.wsUrl) return { ok: false, error: 'Connecting to live relay…' };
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
