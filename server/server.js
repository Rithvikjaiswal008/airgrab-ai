'use strict';

/**
 * AirGrab AI — Zero-Dependency HTTP Static Server + Automatic Discovery & WebRTC Signaling Server
 *
 * Usage:
 *   node server/server.js
 *   PORT=8443 node server/server.js
 *
 * Features:
 *   - Serves the `web/` PWA over HTTP (with proper MIME types & security headers)
 *   - Built-in RFC 6455 WebSocket server at `/ws` (ZERO npm dependencies!)
 *   - Automatic workspace/LAN peer discovery (no manual Peer ID entry!)
 *   - Duplicate device prevention, heartbeat & stale timeout cleanup
 *   - Per-IP/client rate limiting & payload validation
 *   - Never sees or stores file content or raw images (WebRTC carries encrypted P2P payloads directly!)
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const os = require('os');

const PORT = Number(process.env.PORT || 8000);
const HOST = process.env.HOST || '0.0.0.0';
const WEB_DIR = path.resolve(__dirname, '..', 'web');
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0C85B11';
const MAX_PAYLOAD_BYTES = 128 * 1024;
const MAX_CLIENTS_PER_WORKSPACE = 50;

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.webp': 'image/webp',
  '.wasm': 'application/wasm',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
};

// Connected clients: id -> { id, device, workspace, socket, lastSeen, rateWindow }
const clients = new Map();

function sanitizeWorkspace(ws) {
  return String(ws || 'local-default').trim().toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 40) || 'local-default';
}

function encodeWsText(str) {
  const payload = Buffer.from(str, 'utf8');
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x81; // FIN + text frame
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x81;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x81;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

function sendJson(socket, obj) {
  if (!socket || socket.destroyed || !socket.writable) return false;
  try {
    socket.write(encodeWsText(JSON.stringify(obj)));
    return true;
  } catch {
    return false;
  }
}

function broadcastToWorkspace(workspace, obj, excludeId = null) {
  for (const [id, client] of clients.entries()) {
    if (id === excludeId || client.workspace !== workspace) continue;
    sendJson(client.socket, obj);
  }
}

function allowRate(client, max = 60, windowMs = 5000) {
  const now = Date.now();
  client.rateWindow = client.rateWindow.filter(t => now - t < windowMs);
  if (client.rateWindow.length >= max) return false;
  client.rateWindow.push(now);
  return true;
}

function handleMessage(client, rawText) {
  if (!allowRate(client)) return;
  let msg;
  try { msg = JSON.parse(rawText); } catch { return; }
  if (!msg || typeof msg !== 'object') return;

  if (msg.type === 'hello' || msg.type === 'heartbeat') {
    const d = msg.device;
    if (!d || typeof d.id !== 'string' || d.id.length > 80) return;

    const workspace = sanitizeWorkspace(d.workspace);
    const prevId = client.id;
    const workspaceCount = Array.from(clients.values()).filter(c => c.workspace === workspace).length;
    if (!prevId && workspaceCount >= MAX_CLIENTS_PER_WORKSPACE) {
      sendJson(client.socket, { type: 'error', message: 'Workspace limit reached' });
      return;
    }

    // Duplicate device prevention: replace stale socket if same device ID reconnects
    if (prevId !== d.id && clients.has(d.id)) {
      const old = clients.get(d.id);
      if (old && old.socket !== client.socket) {
        try { old.socket.destroy(); } catch {}
      }
      clients.delete(d.id);
    }

    const device = {
      id: d.id,
      name: String(d.name || 'Nearby Device').slice(0, 48),
      os: String(d.os || 'Unknown OS').slice(0, 24),
      osKey: String(d.osKey || 'unknown').slice(0, 16),
      runtime: String(d.runtime || '').slice(0, 32),
      browser: String(d.browser || '').slice(0, 24),
      arch: String(d.arch || '').slice(0, 12),
      workspace,
      fingerprint: typeof d.fingerprint === 'string' ? d.fingerprint.slice(0, 64) : null,
      capabilities: Array.isArray(d.capabilities) ? d.capabilities.slice(0, 8) : [],
      lastSeen: Date.now(),
      online: true,
    };

    const workspaceChanged = client.workspace && client.workspace !== workspace;
    if (workspaceChanged && prevId) {
      broadcastToWorkspace(client.workspace, { type: 'peer-left', id: prevId }, prevId);
    }

    client.id = device.id;
    client.device = device;
    client.workspace = workspace;
    client.lastSeen = Date.now();
    clients.set(device.id, client);

    // Send existing peer list on hello or workspace switch
    if (msg.type === 'hello' || workspaceChanged) {
      const peers = Array.from(clients.values())
        .filter(c => c.id !== device.id && c.workspace === workspace)
        .map(c => c.device);
      sendJson(client.socket, { type: 'peers', peers });
    }
    broadcastToWorkspace(workspace, { type: 'peer-joined', device }, device.id);
    return;
  }

  if (msg.type === 'signal' && client.id && typeof msg.to === 'string' && msg.payload) {
    const target = clients.get(msg.to);
    if (!target || target.workspace !== client.workspace) return;
    sendJson(target.socket, {
      type: 'signal',
      from: client.id,
      fromDevice: client.device,
      payload: msg.payload,
    });
  }
}

function handleUpgrade(req, socket) {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  if (url.pathname !== '/ws') {
    socket.destroy();
    return;
  }
  const key = req.headers['sec-websocket-key'];
  if (!key) {
    socket.destroy();
    return;
  }

  const accept = crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
    'Upgrade: websocket\r\n' +
    'Connection: Upgrade\r\n' +
    `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
  );

  const client = { id: null, device: null, workspace: null, socket, lastSeen: Date.now(), rateWindow: [] };
  let buffer = Buffer.alloc(0);

  socket.on('data', (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    while (buffer.length >= 2) {
      const byte0 = buffer[0];
      const byte1 = buffer[1];
      const opcode = byte0 & 0x0f;
      const masked = (byte1 & 0x80) !== 0;
      let payloadLen = byte1 & 0x7f;
      let offset = 2;

      if (payloadLen === 126) {
        if (buffer.length < 4) return;
        payloadLen = buffer.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (buffer.length < 10) return;
        const big = buffer.readBigUInt64BE(2);
        if (big > BigInt(MAX_PAYLOAD_BYTES)) { socket.destroy(); return; }
        payloadLen = Number(big);
        offset = 10;
      }

      if (payloadLen > MAX_PAYLOAD_BYTES) { socket.destroy(); return; }
      const maskLen = masked ? 4 : 0;
      if (buffer.length < offset + maskLen + payloadLen) return;

      let payload = buffer.subarray(offset + maskLen, offset + maskLen + payloadLen);
      if (masked) {
        const mask = buffer.subarray(offset, offset + 4);
        const unmasked = Buffer.alloc(payloadLen);
        for (let i = 0; i < payloadLen; i++) unmasked[i] = payload[i] ^ mask[i & 3];
        payload = unmasked;
      }
      buffer = buffer.subarray(offset + maskLen + payloadLen);

      if (opcode === 0x08) { // close
        socket.end();
        return;
      } else if (opcode === 0x09) { // ping -> pong
        const pong = Buffer.concat([Buffer.from([0x8a, payload.length]), payload]);
        try { socket.write(pong); } catch {}
      } else if (opcode === 0x01) { // text
        handleMessage(client, payload.toString('utf8'));
      }
    }
  });

  const cleanup = () => {
    if (client.id && clients.get(client.id) === client) {
      clients.delete(client.id);
      if (client.workspace) {
        broadcastToWorkspace(client.workspace, { type: 'peer-left', id: client.id }, client.id);
      }
    }
  };
  socket.on('close', cleanup);
  socket.on('error', cleanup);
}

// Prune stale sockets every 15s
setInterval(() => {
  const cutoff = Date.now() - 45000;
  for (const [id, c] of clients.entries()) {
    if (c.lastSeen < cutoff || c.socket.destroyed) {
      clients.delete(id);
      try { c.socket.destroy(); } catch {}
      if (c.workspace) broadcastToWorkspace(c.workspace, { type: 'peer-left', id }, id);
    }
  }
}, 15000);

const server = http.createServer((req, res) => {
  // Security headers
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(self), microphone=()');

  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  if (url.pathname === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, service: 'airgrab-ai', clients: clients.size, uptimeSec: Math.round(process.uptime()) }));
    return;
  }

  // Safe static file resolution inside WEB_DIR (prevents path traversal!)
  let reqPath = decodeURIComponent(url.pathname);
  if (reqPath === '/') reqPath = '/index.html';
  const resolved = path.resolve(WEB_DIR, '.' + reqPath);
  if (!resolved.startsWith(WEB_DIR + path.sep) && resolved !== path.join(WEB_DIR, 'index.html')) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }

  fs.stat(resolved, (err, stats) => {
    if (err || !stats.isFile()) {
      res.writeHead(404);
      res.end('Not found');
      return;
    }
    const ext = path.extname(resolved).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
      'Cache-Control': ext === '.html' || ext === '.js' ? 'no-cache' : 'public, max-age=3600',
    });
    fs.createReadStream(resolved).pipe(res);
  });
});

server.on('upgrade', handleUpgrade);

function getLanUrls(port) {
  const urls = [`http://localhost:${port}`];
  const nets = os.networkInterfaces();
  for (const name of Object.keys(nets)) {
    for (const net of nets[name] || []) {
      if (net.family === 'IPv4' && !net.internal) {
        urls.push(`http://${net.address}:${port}`);
      }
    }
  }
  return urls;
}

if (require.main === module) {
  server.listen(PORT, HOST, () => {
    console.log('\n✦ AirGrab AI Server running!');
    for (const u of getLanUrls(PORT)) console.log('  → ' + u);
    console.log('  WebSocket Discovery & Signaling: /ws');
    console.log('  Health Endpoint: /health\n');
    console.log('  Note: Browsers allow camera access on localhost and HTTPS.');
  });
}

module.exports = { server, clients, handleMessage, sanitizeWorkspace };
