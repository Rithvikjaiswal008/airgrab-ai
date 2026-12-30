'use strict';

/**
 * AirGrab AI — Minimal Zero-Dependency MQTT 3.1.1 over WebSocket Client
 *
 * Enables AUTOMATIC cross-laptop device discovery & WebRTC signaling on static HTTPS
 * hosts (such as GitHub Pages) WITHOUT requiring users to run a local server or copy
 * manual Peer IDs.
 *
 * PRIVACY: Only device presence beacons and WebRTC SDP/ICE signaling travel over MQTT.
 * All file contents and temporary facial embeddings flow strictly P2P over encrypted
 * WebRTC DataChannels (DTLS + ECDH P-256 + AES-256-GCM).
 */

const enc = new TextEncoder();
const dec = new TextDecoder();

export function encodeVarInt(n) {
  const bytes = [];
  do {
    let d = n % 128;
    n = Math.floor(n / 128);
    if (n > 0) d |= 0x80;
    bytes.push(d);
  } while (n > 0);
  return bytes;
}

export function encodeMqttString(str) {
  const utf8 = enc.encode(String(str));
  const out = new Uint8Array(2 + utf8.length);
  out[0] = (utf8.length >> 8) & 0xff;
  out[1] = utf8.length & 0xff;
  out.set(utf8, 2);
  return out;
}

export function buildPacket(headerByte, payloadParts) {
  let total = 0;
  for (const p of payloadParts) total += p.length;
  const rem = encodeVarInt(total);
  const out = new Uint8Array(1 + rem.length + total);
  out[0] = headerByte;
  out.set(rem, 1);
  let off = 1 + rem.length;
  for (const p of payloadParts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

export function buildConnectPacket(clientId, keepAliveSec = 15, will = null) {
  const proto = encodeMqttString('MQTT');
  const level = new Uint8Array([4]); // MQTT 3.1.1
  let flagsByte = 0x02; // Clean Session
  const payloadParts = [encodeMqttString(clientId)];

  // Optional Last Will & Testament (LWT) so the broker auto-broadcasts "bye"
  // the instant a laptop powers off, closes its lid, or loses connection!
  if (will && will.topic && will.message) {
    flagsByte |= 0x04; // Will Flag (QoS 0, Retain 0)
    payloadParts.push(encodeMqttString(will.topic));
    payloadParts.push(encodeMqttString(typeof will.message === 'string' ? will.message : JSON.stringify(will.message)));
  }

  const flags = new Uint8Array([flagsByte]);
  const ka = new Uint8Array([(keepAliveSec >> 8) & 0xff, keepAliveSec & 0xff]);
  return buildPacket(0x10, [proto, level, flags, ka, ...payloadParts]);
}

export function buildSubscribePacket(packetId, topic, qos = 0) {
  const pid = new Uint8Array([(packetId >> 8) & 0xff, packetId & 0xff]);
  const t = encodeMqttString(topic);
  const q = new Uint8Array([qos & 0x03]);
  return buildPacket(0x82, [pid, t, q]);
}

export function buildPublishPacket(topic, messageStr, retain = false) {
  const t = encodeMqttString(topic);
  const m = enc.encode(String(messageStr));
  return buildPacket(retain ? 0x31 : 0x30, [t, m]);
}

export function parseIncomingPackets(buf) {
  const packets = [];
  let off = 0;
  while (off + 2 <= buf.length) {
    const header = buf[off];
    const type = header >> 4;
    let multiplier = 1;
    let remLen = 0;
    let pos = off + 1;
    let complete = false;
    while (pos < buf.length) {
      const b = buf[pos++];
      remLen += (b & 0x7f) * multiplier;
      multiplier *= 128;
      if ((b & 0x80) === 0) { complete = true; break; }
      if (multiplier > 128 * 128 * 128) return { packets, remaining: new Uint8Array(0) };
    }
    if (!complete || pos + remLen > buf.length) break;

    const payload = buf.subarray(pos, pos + remLen);
    if (type === 2 && payload.length >= 2) {
      packets.push({ type: 'connack', code: payload[1] });
    } else if (type === 3 && payload.length >= 2) {
      const qos = (header >> 1) & 0x03;
      const tLen = (payload[0] << 8) | payload[1];
      let pOff = 2 + tLen;
      if (pOff <= payload.length) {
        const topic = dec.decode(payload.subarray(2, pOff));
        if (qos > 0) pOff += 2; // Skip packet ID
        const msg = dec.decode(payload.subarray(pOff));
        packets.push({ type: 'publish', topic, message: msg });
      }
    } else if (type === 13) {
      packets.push({ type: 'pingresp' });
    }
    off = pos + remLen;
  }
  return { packets, remaining: buf.subarray(off) };
}

export class MqttLiteClient {
  constructor(url, options = {}) {
    this.url = url;
    this.clientId = options.clientId || ('airgrab-' + Math.random().toString(36).slice(2, 10));
    this.keepAliveSec = options.keepAliveSec || 12;
    this.will = options.will || null; // { topic, message }
    this.onConnect = options.onConnect || (() => {});
    this.onMessage = options.onMessage || (() => {});
    this.onClose = options.onClose || (() => {});

    this.ws = null;
    this.connected = false;
    this.packetId = 1;
    this.pingTimer = null;
    this.rxBuf = new Uint8Array(0);
    this.closed = false;
  }

  connect(timeoutMs = 7000) {
    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = (ok, err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (ok) resolve(this);
        else reject(err || new Error('MQTT connection failed'));
      };

      const timer = setTimeout(() => {
        this.close();
        finish(false, new Error('MQTT broker timeout'));
      }, timeoutMs);

      try {
        const ws = new WebSocket(this.url, 'mqtt');
        ws.binaryType = 'arraybuffer';
        this.ws = ws;

        ws.onopen = () => {
          ws.send(buildConnectPacket(this.clientId, this.keepAliveSec, this.will));
        };

        ws.onmessage = (event) => {
          const chunk = new Uint8Array(event.data);
          const merged = new Uint8Array(this.rxBuf.length + chunk.length);
          merged.set(this.rxBuf, 0);
          merged.set(chunk, this.rxBuf.length);
          const { packets, remaining } = parseIncomingPackets(merged);
          this.rxBuf = remaining;

          for (const pkt of packets) {
            if (pkt.type === 'connack') {
              if (pkt.code === 0) {
                this.connected = true;
                this._startPing();
                this.onConnect();
                finish(true);
              } else {
                this.close();
                finish(false, new Error(`MQTT refused (code ${pkt.code})`));
              }
            } else if (pkt.type === 'publish') {
              this.onMessage(pkt.topic, pkt.message);
            }
          }
        };

        ws.onerror = () => {
          finish(false, new Error('MQTT WebSocket error'));
        };

        ws.onclose = () => {
          const wasConnected = this.connected;
          this.connected = false;
          clearInterval(this.pingTimer);
          this.pingTimer = null;
          if (!settled) finish(false, new Error('MQTT socket closed before CONNACK'));
          if (wasConnected && !this.closed) this.onClose();
        };
      } catch (e) {
        finish(false, e);
      }
    });
  }

  _startPing() {
    clearInterval(this.pingTimer);
    this.pingTimer = setInterval(() => {
      if (this.connected && this.ws?.readyState === WebSocket.OPEN) {
        this.ws.send(new Uint8Array([0xc0, 0x00])); // PINGREQ
      }
    }, Math.max(10, this.keepAliveSec - 5) * 1000);
  }

  subscribe(topic) {
    if (!this.connected || this.ws?.readyState !== WebSocket.OPEN) return false;
    const pid = this.packetId++ & 0xffff;
    if (this.packetId > 65000) this.packetId = 1;
    this.ws.send(buildSubscribePacket(pid, topic, 0));
    return true;
  }

  publish(topic, payload, retain = false) {
    if (!this.connected || this.ws?.readyState !== WebSocket.OPEN) return false;
    const str = typeof payload === 'string' ? payload : JSON.stringify(payload);
    this.ws.send(buildPublishPacket(topic, str, retain));
    return true;
  }

  close() {
    this.closed = true;
    clearInterval(this.pingTimer);
    this.pingTimer = null;
    if (this.ws) {
      try {
        if (this.connected && this.ws.readyState === WebSocket.OPEN) {
          this.ws.send(new Uint8Array([0xe0, 0x00])); // DISCONNECT
        }
        this.ws.close();
      } catch {}
      this.ws = null;
    }
    this.connected = false;
  }
}
