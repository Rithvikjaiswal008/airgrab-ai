'use strict';

/**
 * AirGrab AI — Modular View Renderers for all 10 Dashboard Views
 * Every displayed metric reflects live store state — zero fake devices or fabricated numbers.
 */

import { getIcon, getCategoryIcon } from './icons.js';
import { escapeHTML, formatBytes, formatSpeed, formatETA, formatRelativeTime, getFileCategory } from '../utils.js';
import { DIAGNOSTIC_TESTS } from '../diagnostics.js';

export const NAV_ITEMS = [
  { group: 'Core', items: [
    { id: 'dashboard', label: 'Dashboard', icon: 'home' },
    { id: 'send', label: 'Send Files', icon: 'send' },
    { id: 'receive', label: 'Receive Files', icon: 'inbox' },
    { id: 'devices', label: 'Nearby Devices', icon: 'radar' },
    { id: 'vision', label: 'AI Vision', icon: 'camera' },
  ]},
  { group: 'System', items: [
    { id: 'history', label: 'Transfer History', icon: 'history' },
    { id: 'diagnostics', label: 'Diagnostics', icon: 'activity' },
    { id: 'settings', label: 'Settings', icon: 'settings' },
    { id: 'help', label: 'Help & Support', icon: 'help' },
    { id: 'about', label: 'About AirGrab AI', icon: 'info' },
  ]},
];

function statusPill(status) {
  switch (status) {
    case 'PASS': return '<span class="pill pill-mint">PASS</span>';
    case 'FAIL': return '<span class="pill pill-danger">FAIL</span>';
    case 'WARNING': return '<span class="pill pill-warn">WARNING</span>';
    default: return '<span class="pill">NOT TESTED</span>';
  }
}

function osBadge(os) {
  if (/mac/i.test(os)) return '<span class="pill pill-blue">macOS</span>';
  if (/win/i.test(os)) return '<span class="pill pill-mint">Windows</span>';
  if (/linux/i.test(os)) return '<span class="pill">Linux</span>';
  return `<span class="pill">${escapeHTML(os || 'Device')}</span>`;
}

export function renderDeviceCards(store, connectedPeerId) {
  if (!store.nearbyDevices.length) {
    return `
      <div class="radar-stage">
        <div class="radar-rings">
          <span></span><span></span><span></span>
          <div class="radar-core">${getIcon('radar', 24)}</div>
        </div>
        <strong style="font-size:15px">Scanning for nearby compatible devices…</strong>
        <p class="card-sub" style="max-width:440px;margin-top:6px">
          No nearby AirGrab AI devices found yet. Open AirGrab AI on another Windows or Mac laptop on the same Wi-Fi network (or another browser tab on this computer) — it will appear automatically with no Peer ID required.
        </p>
      </div>
    `;
  }

  return `<div class="grid-devices">${store.nearbyDevices.map(dev => {
    const isConn = connectedPeerId === dev.id && (store.connectionState === 'trusted' || store.connectionState === 'awaiting-approval' || store.connectionState === 'connecting');
    const isTrusted = store.isTrusted(dev.id);
    const viaLabel = dev.via === 'native-mdns' ? 'LAN mDNS' : (dev.via === 'lan-ws' ? 'Wi-Fi LAN' : (dev.via === 'cloud-mqtt' ? 'Live Relay' : 'Same Host'));
    return `
      <div class="device-card ${isConn ? 'connected' : ''}">
        <div class="device-head">
          <div class="device-avatar">${getIcon('laptop', 20)}</div>
          <div style="min-width:0;flex:1">
            <div class="device-name">${escapeHTML(dev.name)}</div>
            <div class="device-meta">${escapeHTML(dev.runtime || dev.browser)} · ${viaLabel}</div>
          </div>
          <span class="dot online"></span>
        </div>
        <div class="row" style="justify-content:space-between">
          <div class="row">
            ${osBadge(dev.os)}
            ${isTrusted ? '<span class="pill pill-mint">Trusted</span>' : ''}
          </div>
          ${isConn
            ? `<button class="btn btn-secondary btn-sm" data-action="disconnect-peer">${store.connectionState === 'trusted' ? 'Disconnect' : 'Connecting…'}</button>`
            : `<button class="btn btn-primary btn-sm" data-action="connect-peer" data-peer-id="${escapeHTML(dev.id)}">Connect</button>`}
        </div>
      </div>
    `;
  }).join('')}</div>`;
}

export function renderSelectedFiles(store) {
  if (!store.selectedFiles.length) {
    return `<div class="empty-state">No files selected yet. Drag &amp; drop files or a folder above.</div>`;
  }
  const totalBytes = store.selectedFiles.reduce((s, f) => s + f.size, 0);
  return `
    <div class="row-between mb-2">
      <span class="text-muted" style="font-size:12.5px"><b>${store.selectedFiles.length}</b> item(s) · <b>${formatBytes(totalBytes)}</b></span>
      <button class="btn btn-ghost btn-sm" data-action="clear-files">${getIcon('trash', 14)} Clear all</button>
    </div>
    <div class="file-list">
      ${store.selectedFiles.map((f, idx) => {
        const cat = getFileCategory(f.name, f.type);
        const thumb = f.previewUrl && cat === 'image'
          ? `<img src="${escapeHTML(f.previewUrl)}" alt="${escapeHTML(f.name)}">`
          : getCategoryIcon(cat, 19);
        const focused = idx === store.focusedFileIndex;
        return `
          <div class="file-row ${focused ? 'focused' : ''}" data-file-idx="${idx}">
            <div class="file-thumb">${thumb}</div>
            <div class="file-meta">
              <div class="file-name">${escapeHTML(f.relativePath || f.name)}</div>
              <div class="file-sub">${formatBytes(f.size)} · ${escapeHTML(f.type || cat.toUpperCase())}</div>
            </div>
            <button class="btn btn-ghost btn-icon btn-sm" data-action="remove-file" data-file-id="${escapeHTML(f.id)}" title="Remove">${getIcon('x', 14)}</button>
          </div>
        `;
      }).join('')}
    </div>
  `;
}

export function renderDashboard(store) {
  const v = store.vision;
  const t = store.transfer;
  const connPeer = store.nearbyDevices.find(d => d.id === store.connectedPeerId);
  const recent = store.history.slice(0, 5);

  return `
    <div class="grid-kpi">
      <div class="kpi">
        <div class="kpi-top">Identity Status ${getIcon('shieldCheck', 15)}</div>
        <div class="kpi-val" style="color:${v.verified ? 'var(--accent-mint)' : 'var(--text)'}">${v.verified ? 'Verified' : (store.settings.biometricConsent ? 'Ready' : 'Consent Needed')}</div>
        <div class="kpi-foot">${escapeHTML(v.faceStatus)}</div>
      </div>
      <div class="kpi">
        <div class="kpi-top">AI Vision &amp; Model ${getIcon('cpu', 15)}</div>
        <div class="kpi-val">${escapeHTML(v.modelStatus)}</div>
        <div class="kpi-foot">${v.active ? `${v.fps} FPS · ${escapeHTML(v.resolution)}` : 'Camera off — low CPU usage'}</div>
      </div>
      <div class="kpi">
        <div class="kpi-top">Active Gesture ${getIcon('hand', 15)}</div>
        <div class="kpi-val" style="color:${v.gesture !== 'No hand' ? 'var(--accent-mint)' : 'var(--text)'}">${escapeHTML(v.displayGesture)}</div>
        <div class="kpi-foot">${v.active ? `Confidence: ${v.gestureConfidence}% · Hand: ${escapeHTML(v.handedness)}` : 'Start AI Vision to track'}</div>
      </div>
      <div class="kpi">
        <div class="kpi-top">Nearby Devices ${getIcon('wifi', 15)}</div>
        <div class="kpi-val">${store.nearbyDevices.length}</div>
        <div class="kpi-foot">${connPeer ? `Connected: ${escapeHTML(connPeer.name)}` : escapeHTML(store.discoveryStatus.label)}</div>
      </div>
    </div>

    ${!store.settings.biometricConsent ? `
      <div class="callout callout-warn mb-2" style="justify-content:space-between;align-items:center;flex-wrap:wrap">
        <div class="row" style="flex:1;min-width:240px;flex-wrap:nowrap;align-items:center">
          ${getIcon('lock', 18)}
          <span><b>Biometric Consent Required:</b> AirGrab AI processes camera frames locally and sends an encrypted temporary face template to your trusted peer only during transfer verification. It is wiped immediately afterward.</span>
        </div>
        <button class="btn btn-mint btn-sm" data-action="grant-consent">Enable Consent</button>
      </div>
    ` : ''}

    <div class="grid-main">
      <div class="card">
        <div class="card-header">
          <div>
            <h2 class="card-title">${getIcon('radar', 18)} Nearby Devices</h2>
            <p class="card-sub">Automatic discovery over Wi-Fi / LAN / same host — zero Peer IDs.</p>
          </div>
          <button class="btn btn-secondary btn-sm" data-action="rescan">${getIcon('refresh', 14)} Rescan</button>
        </div>
        ${renderDeviceCards(store, store.connectedPeerId)}
      </div>

      <div class="card">
        <div class="card-header">
          <div>
            <h2 class="card-title">${getIcon('activity', 18)} Transfer Activity</h2>
            <p class="card-sub">${escapeHTML(t.message)}</p>
          </div>
          <span class="pill ${t.phase === 'completed' ? 'pill-mint' : (t.phase === 'failed' ? 'pill-danger' : 'pill-blue')}">${escapeHTML(t.phase)}</span>
        </div>
        <div class="progress-track"><div class="progress-fill" style="width:${t.progress}%"></div></div>
        <div class="row-between mt-1" style="font-size:12px;color:var(--text-muted)">
          <span>${t.totalBytes ? `${formatBytes(t.transferredBytes)} / ${formatBytes(t.totalBytes)}` : 'No active transfer'}</span>
          <span>${t.speed > 0 ? `${formatSpeed(t.speed)} · ETA ${formatETA(t.eta)}` : `${Math.round(t.progress)}%`}</span>
        </div>

        <div class="row mt-2">
          <button class="btn btn-primary btn-sm" data-nav="send">${getIcon('upload', 14)} Send Files (${store.selectedFiles.length})</button>
          <button class="btn btn-mint btn-sm" data-nav="vision">${getIcon('camera', 14)} Open AI Vision</button>
          ${t.phase === 'transferring' ? `<button class="btn btn-secondary btn-sm" data-action="pause-transfer">${getIcon('pause', 14)} Pause</button>` : ''}
          ${t.phase === 'paused' ? `<button class="btn btn-mint btn-sm" data-action="resume-transfer">${getIcon('play', 14)} Resume</button>` : ''}
          ${['grabbed', 'waiting-release', 'transferring', 'paused'].includes(t.phase) ? `<button class="btn btn-danger btn-sm" data-action="cancel-transfer">Cancel</button>` : ''}
        </div>

        <div style="margin-top:18px;padding-top:14px;border-top:1px solid var(--border)">
          <div class="row-between mb-2">
            <strong style="font-size:13px">Recent Transfers</strong>
            <button class="btn btn-ghost btn-sm" data-nav="history">View all</button>
          </div>
          ${recent.length ? recent.map(h => `
            <div class="row-between" style="padding:7px 0;border-bottom:1px solid var(--border);font-size:12.5px">
              <div style="min-width:0">
                <b>${h.direction === 'send' ? '↑ Sent' : '↓ Received'}</b> ${escapeHTML(h.fileNames[0] || `${h.fileCount} file(s)`)}
                <div class="text-soft" style="font-size:11px">${escapeHTML(h.peerName)} · ${formatBytes(h.totalBytes)} · ${formatRelativeTime(h.timestamp)}</div>
              </div>
              <span class="pill ${h.status === 'completed' ? 'pill-mint' : 'pill-warn'}">${escapeHTML(h.status)}</span>
            </div>
          `).join('') : '<div class="text-soft" style="font-size:12.5px">No transfers yet.</div>'}
        </div>
      </div>
    </div>
  `;
}

export function renderSendView(store) {
  const connPeer = store.nearbyDevices.find(d => d.id === store.connectedPeerId);
  return `
    <div class="grid-main">
      <div class="card">
        <div class="card-header">
          <div>
            <h2 class="card-title">${getIcon('upload', 18)} Select Files or Folder</h2>
            <p class="card-sub">Supports images, videos, audio, PDFs, Office docs, archives, code &amp; folders — streamed with SHA-256 verification and no arbitrary 50 MiB cap.</p>
          </div>
        </div>
        <div class="dropzone" id="dropzone" tabindex="0" role="button" aria-label="Choose or drop files">
          <div class="dropzone-icon">${getIcon('upload', 24)}</div>
          <div style="font-weight:650;font-size:15px">Drag &amp; drop files or folders here</div>
          <div class="text-muted" style="font-size:12.5px;margin-top:4px">Streaming chunked transfer · direct device-to-device encryption</div>
          <div class="row mt-2" style="justify-content:center">
            <button type="button" class="btn btn-primary btn-sm" data-action="pick-files">${getIcon('file', 14)} Choose Files</button>
            <button type="button" class="btn btn-secondary btn-sm" data-action="pick-folder">${getIcon('folder', 14)} Choose Folder</button>
          </div>
        </div>
        <div id="selected-files-list" class="mt-2">${renderSelectedFiles(store)}</div>
      </div>

      <div class="card">
        <div class="card-header">
          <div>
            <h2 class="card-title">${getIcon('hand', 18)} Air-Grab Transfer Control</h2>
            <p class="card-sub">${connPeer && store.connectionState === 'trusted' ? `Target: ${escapeHTML(connPeer.name)} (${escapeHTML(connPeer.os)})` : 'Complete the checklist below to send securely.'}</p>
          </div>
        </div>
        <div style="display:flex;flex-direction:column;gap:7px;margin-bottom:14px;font-size:12.5px">
          <div class="row-between" style="padding:7px 10px;border-radius:10px;background:var(--bg-input);border:1px solid var(--border)">
            <span>1. Peer connected &amp; trusted on both devices</span>
            <span class="pill ${store.connectionState === 'trusted' ? 'pill-mint' : (store.connectionState === 'awaiting-approval' ? 'pill-warn' : '')}">${store.connectionState === 'trusted' ? 'Ready' : (store.connectionState === 'awaiting-approval' ? 'Click Trust!' : 'Not Connected')}</span>
          </div>
          <div class="row-between" style="padding:7px 10px;border-radius:10px;background:var(--bg-input);border:1px solid var(--border)">
            <span>2. Biometric verification consent</span>
            ${store.settings.biometricConsent ? '<span class="pill pill-mint">Enabled</span>' : '<button class="btn btn-mint btn-sm" style="padding:3px 9px;font-size:11px" data-action="grant-consent">Enable</button>'}
          </div>
          <div class="row-between" style="padding:7px 10px;border-radius:10px;background:var(--bg-input);border:1px solid var(--border)">
            <span>3. Camera &amp; AI Vision models</span>
            <span class="pill ${store.vision.active ? 'pill-mint' : ''}">${store.vision.active ? 'Live' : 'Start Camera'}</span>
          </div>
          <div class="row-between" style="padding:7px 10px;border-radius:10px;background:var(--bg-input);border:1px solid var(--border)">
            <span>4. File(s) selected</span>
            <span class="pill ${store.selectedFiles.length ? 'pill-mint' : ''}">${store.selectedFiles.length ? `${store.selectedFiles.length} ready` : 'None'}</span>
          </div>
        </div>
        <div class="callout callout-mint mb-2">
          ${getIcon('shieldCheck', 18)}
          <span><b>End-to-end verification:</b> Files are <u>never transmitted</u> until both devices click Trust and verify the same user's face and liveness check.</span>
        </div>
        <div class="row">
          <button class="btn btn-primary" data-action="direct-send" ${!store.selectedFiles.length || store.connectionState !== 'trusted' ? 'disabled' : ''}>
            ${getIcon('send', 16)} Send Now
          </button>
          <button class="btn btn-mint" data-action="manual-grab" ${!store.selectedFiles.length || store.connectionState !== 'trusted' ? 'disabled' : ''}>
            ${getIcon('camera', 16)} Verify Face &amp; Grab Files
          </button>
          <button class="btn btn-secondary" data-nav="vision">Open Camera View</button>
          <button class="btn btn-danger" data-action="cancel-transfer" ${!['grabbed', 'transferring', 'paused'].includes(store.transfer.phase) ? 'disabled' : ''}>Cancel</button>
        </div>
        <div class="mt-2" style="font-size:12.5px;color:var(--text-muted)">
          <b>Tip:</b> Point your index finger in AI Vision to highlight a file, close your <b>Fist</b> to grab, then walk to the receiving laptop and show an <b>Open Palm</b> within ${store.settings.sessionExpirySec}s.
        </div>
      </div>
    </div>
  `;
}

export function renderReceiveView(store) {
  const t = store.transfer;
  const hasFsa = typeof window.showDirectoryPicker === 'function';
  return `
    <div class="card mb-2">
      <div class="card-header">
        <div>
          <h2 class="card-title">${getIcon('inbox', 18)} Receive Status &amp; Download Location</h2>
          <p class="card-sub">${escapeHTML(t.message)}</p>
        </div>
        <div class="row">
          ${hasFsa ? `<button class="btn btn-secondary btn-sm" data-action="choose-download-dir">${getIcon('folder', 14)} ${escapeHTML(store.settings.downloadDirName)}</button>` : '<span class="pill">Browser Downloads</span>'}
          ${t.phase === 'waiting-release' ? `<button class="btn btn-mint btn-sm" data-action="manual-release">${getIcon('camera', 14)} Verify Face &amp; Receive</button>` : ''}
        </div>
      </div>
      <div class="progress-track"><div class="progress-fill" style="width:${t.progress}%"></div></div>
      <div class="row-between mt-1" style="font-size:12px;color:var(--text-muted)">
        <span>${t.currentFileName ? `File: ${escapeHTML(t.currentFileName)}` : 'Waiting for sender grab offer…'}</span>
        <span>${t.speed > 0 ? `${formatSpeed(t.speed)} · ETA ${formatETA(t.eta)}` : `${Math.round(t.progress)}%`}</span>
      </div>
    </div>

    <div class="card">
      <div class="card-header">
        <div>
          <h2 class="card-title">${getIcon('download', 18)} Received Files (${store.receivedFiles.length})</h2>
          <p class="card-sub">Every received file passed SHA-256 integrity verification.</p>
        </div>
      </div>
      ${store.receivedFiles.length ? `<div class="file-list">${store.receivedFiles.map(rf => {
        const cat = getFileCategory(rf.name, rf.mime);
        const preview = rf.url && cat === 'image' ? `<img src="${escapeHTML(rf.url)}" alt="${escapeHTML(rf.name)}">` : getCategoryIcon(cat, 19);
        return `
          <div class="file-row">
            <div class="file-thumb">${preview}</div>
            <div class="file-meta">
              <div class="file-name">${escapeHTML(rf.name)} <span class="pill pill-mint" style="margin-left:6px;padding:1px 7px;font-size:10px">SHA-256 OK</span></div>
              <div class="file-sub">${formatBytes(rf.size)} · From ${escapeHTML(rf.fromPeer)} · ${formatRelativeTime(rf.receivedAt)} · <span class="mono">${escapeHTML((rf.sha256 || '').slice(0, 12))}…</span></div>
            </div>
            ${rf.savedToDisk
              ? '<span class="pill pill-mint">Saved to Folder</span>'
              : `<a class="btn btn-primary btn-sm" href="${escapeHTML(rf.url)}" download="${escapeHTML(rf.name)}">${getIcon('download', 14)} Download</a>`}
            <button class="btn btn-ghost btn-icon btn-sm" data-action="remove-received" data-rec-id="${escapeHTML(rf.id)}" title="Remove from list">${getIcon('trash', 14)}</button>
          </div>
        `;
      }).join('')}</div>` : '<div class="empty-state">No files received in this session yet.</div>'}
    </div>
  `;
}

export function renderDevicesView(store) {
  return `
    <div class="card mb-2">
      <div class="card-header">
        <div>
          <h2 class="card-title">${getIcon('radar', 18)} Automatic Nearby Discovery</h2>
          <p class="card-sub">Status: <b>${escapeHTML(store.discoveryStatus.label)}</b> · Room: <span class="mono">${escapeHTML(store.settings.workspace)}</span></p>
        </div>
        <button class="btn btn-secondary btn-sm" data-action="rescan">${getIcon('refresh', 14)} Refresh Scan</button>
      </div>
      <div class="row mb-2" style="gap:8px;flex-wrap:wrap;padding:10px 12px;border-radius:12px;background:var(--bg-input);border:1px solid var(--border)">
        <span style="font-size:12.5px;color:var(--text-muted)">Discovery Room:</span>
        <input class="input" id="quick-workspace" style="max-width:220px;padding:6px 10px;font-size:12.5px" value="${escapeHTML(store.settings.workspace)}" placeholder="e.g. home-wifi">
        <button class="btn btn-primary btn-sm" data-action="apply-room">Switch Room</button>
        <span class="text-soft" style="font-size:11.5px">Devices using the same room automatically see each other (use a private name on public Wi-Fi).</span>
      </div>
      ${renderDeviceCards(store, store.connectedPeerId)}
    </div>

    <div class="card">
      <div class="card-header">
        <div>
          <h2 class="card-title">${getIcon('shieldCheck', 18)} Trusted Devices (${store.trustedDevices.length})</h2>
          <p class="card-sub">Approved devices reconnect automatically with verified key fingerprints.</p>
        </div>
      </div>
      ${store.trustedDevices.length ? `
        <div class="table-wrap"><table>
          <thead><tr><th>Device</th><th>OS</th><th>Fingerprint</th><th>Trusted</th><th></th></tr></thead>
          <tbody>${store.trustedDevices.map(td => `
            <tr>
              <td><b>${escapeHTML(td.name)}</b></td>
              <td>${osBadge(td.os)}</td>
              <td class="mono">${escapeHTML((td.fingerprint || 'pending').slice(0, 14))}…</td>
              <td>${formatRelativeTime(td.trustedAt)}</td>
              <td style="text-align:right"><button class="btn btn-danger btn-sm" data-action="untrust-device" data-peer-id="${escapeHTML(td.id)}">Remove</button></td>
            </tr>
          `).join('')}</tbody>
        </table></div>
      ` : '<div class="empty-state">No trusted devices saved yet. Connect to a nearby laptop and approve it once.</div>'}
    </div>
  `;
}

export function renderVisionInfoView(store) {
  const v = store.vision;
  return `
    <div class="grid-2">
      <div class="card">
        <h2 class="card-title mb-2">${getIcon('hand', 18)} Live Vision Telemetry</h2>
        <div class="switch-row">
          <div><b>Verification Mode</b><div class="text-soft" style="font-size:11.5px">Any Face = fast &amp; easy (any visible face + hand gestures). Strict = 1:1 same-person match.</div></div>
          <select class="select" data-action-select="face-mode" style="width:auto;min-width:190px;padding:6px 10px;font-size:12.5px">
            <option value="any" ${store.settings.faceMode !== 'strict' ? 'selected' : ''}>Any Face (Fast &amp; Easy)</option>
            <option value="strict" ${store.settings.faceMode === 'strict' ? 'selected' : ''}>Strict Same-Person Match</option>
          </select>
        </div>
        <div class="switch-row"><span>AI Model Status</span><b>${escapeHTML(v.modelStatus)}</b></div>
        <div class="switch-row"><span>Detected Gesture</span><b style="color:var(--accent-mint)">${escapeHTML(v.displayGesture)} (${v.gestureConfidence}%)</b></div>
        <div class="switch-row"><span>Detected Hand</span><b>${escapeHTML(v.handedness)}</b></div>
        <div class="switch-row"><span>Face Verification</span><b>${escapeHTML(v.faceStatus)}</b></div>
        <div class="switch-row"><span>Visible Faces</span><b>${v.faceCount}</b></div>
        <div class="switch-row"><span>Frame Luminance</span><b>${v.active ? `${v.luminance}/255 ${v.lowLight ? '(Low light)' : '(Good)'}` : '—'}</b></div>
      </div>

      <div class="card">
        <h2 class="card-title mb-2">${getIcon('sparkles', 18)} Supported Air Gestures</h2>
        <div class="gesture-grid">
          <div class="gesture-item"><div class="gesture-emoji">☝️</div><div class="gesture-label">Index Point</div><div class="gesture-desc">Highlight / select a file</div></div>
          <div class="gesture-item"><div class="gesture-emoji">🤏</div><div class="gesture-label">Pinch</div><div class="gesture-desc">Hold or toggle item</div></div>
          <div class="gesture-item"><div class="gesture-emoji">✊</div><div class="gesture-label">Closed Fist</div><div class="gesture-desc">Grab &amp; verify sender</div></div>
          <div class="gesture-item"><div class="gesture-emoji">💨</div><div class="gesture-label">Hand Move</div><div class="gesture-desc">Indicates carrying file</div></div>
          <div class="gesture-item"><div class="gesture-emoji">🖐️</div><div class="gesture-label">Open Palm</div><div class="gesture-desc">Release &amp; verify receiver</div></div>
          <div class="gesture-item"><div class="gesture-emoji">✌️</div><div class="gesture-label">Two Fingers</div><div class="gesture-desc">Cancel pending transfer</div></div>
        </div>
        <div class="callout callout-warn mt-2">
          ${getIcon('shieldAlert', 16)}
          <span><b>Honest Anti-Spoofing Note:</b> AirGrab AI uses randomized blink + head-turn + micro-motion liveness checks. This resists static photos but <b>cannot guarantee</b> protection against advanced deepfakes or high-res video replays.</span>
        </div>
      </div>
    </div>
  `;
}

export function renderHistoryView(store) {
  return `
    <div class="card">
      <div class="card-header">
        <div>
          <h2 class="card-title">${getIcon('history', 18)} Transfer History (${store.history.length})</h2>
          <p class="card-sub">Stores metadata only — never biometric templates or file contents.</p>
        </div>
        ${store.history.length ? `<button class="btn btn-danger btn-sm" data-action="clear-history">${getIcon('trash', 14)} Clear History</button>` : ''}
      </div>
      ${store.history.length ? `
        <div class="table-wrap"><table>
          <thead><tr><th>Direction</th><th>Files</th><th>Peer</th><th>Size</th><th>Face Check</th><th>Status</th><th>Time</th></tr></thead>
          <tbody>${store.history.map(h => `
            <tr>
              <td>${h.direction === 'send' ? '↑ Sent' : '↓ Received'}</td>
              <td><b>${escapeHTML(h.fileNames[0] || `${h.fileCount} file(s)`)}</b>${h.fileCount > 1 ? ` <span class="text-soft">+${h.fileCount - 1}</span>` : ''}</td>
              <td>${escapeHTML(h.peerName)}</td>
              <td>${formatBytes(h.totalBytes)}</td>
              <td>${h.faceVerified ? `<span class="pill pill-mint">Verified${h.matchScore ? ` ${h.matchScore}%` : ''}</span>` : '<span class="pill">—</span>'}</td>
              <td><span class="pill ${h.status === 'completed' ? 'pill-mint' : (h.status === 'cancelled' ? 'pill-warn' : 'pill-danger')}">${escapeHTML(h.status)}</span></td>
              <td class="text-soft">${formatRelativeTime(h.timestamp)}</td>
            </tr>
          `).join('')}</tbody>
        </table></div>
      ` : '<div class="empty-state">No transfer history recorded yet.</div>'}
    </div>
  `;
}

export function renderDiagnosticsView(store) {
  const results = store.diagnosticsResults;
  const counts = { PASS: 0, FAIL: 0, WARNING: 0, 'NOT TESTED': 0 };
  for (const t of DIAGNOSTIC_TESTS) {
    const st = results[t.id]?.status || 'NOT TESTED';
    counts[st] = (counts[st] || 0) + 1;
  }
  return `
    <div class="card">
      <div class="card-header">
        <div>
          <h2 class="card-title">${getIcon('activity', 18)} Automated Diagnostics &amp; Self-Tests</h2>
          <p class="card-sub">Every check executes real runtime verification. Hardware tests never falsely pass.</p>
        </div>
        <button class="btn btn-primary" id="btn-run-diagnostics" data-action="run-diagnostics">${getIcon('play', 15)} Run All Tests</button>
      </div>
      <div class="row mb-2">
        <span class="pill pill-mint">PASS: ${counts.PASS}</span>
        <span class="pill pill-warn">WARNING: ${counts.WARNING}</span>
        <span class="pill pill-danger">FAIL: ${counts.FAIL}</span>
        <span class="pill">NOT TESTED: ${counts['NOT TESTED']}</span>
      </div>
      <div class="diag-list">
        ${DIAGNOSTIC_TESTS.map(t => {
          const r = results[t.id];
          return `
            <div class="diag-row">
              <div>
                <div class="diag-name">${escapeHTML(t.name)}</div>
                <div class="diag-cat">${escapeHTML(t.category)}${r ? ` · ${r.durationMs}ms` : ''}</div>
              </div>
              <div>${statusPill(r?.status)}</div>
              <div class="diag-detail">
                ${escapeHTML(r?.detail || 'Click "Run All Tests" to execute this check.')}
                ${r?.suggestion ? `<div class="diag-suggestion">Tip: ${escapeHTML(r.suggestion)}</div>` : ''}
              </div>
            </div>
          `;
        }).join('')}
      </div>
    </div>
  `;
}

export function renderSettingsView(store) {
  const s = store.settings;
  return `
    <div class="grid-2">
      <div class="card">
        <h2 class="card-title mb-2">${getIcon('wifi', 18)} Device &amp; Discovery</h2>
        <div class="field">
          <label for="set-device-name">Device Display Name</label>
          <input class="input" id="set-device-name" value="${escapeHTML(s.deviceName)}">
        </div>
        <div class="field">
          <label for="set-workspace">Discovery Workspace (group name)</label>
          <input class="input" id="set-workspace" value="${escapeHTML(s.workspace)}">
          <small>Devices using the same workspace automatically discover each other without Peer IDs.</small>
        </div>
        <div class="field">
          <label for="set-signaling-url">Custom Signaling Server URL (optional)</label>
          <input class="input" id="set-signaling-url" placeholder="Auto (same origin /ws)" value="${escapeHTML(s.signalingUrl)}">
          <small>Leave blank when running AirGrab's included server (<code class="mono">npm start</code>).</small>
        </div>
        <div class="field">
          <label for="set-turn-url">Custom TURN Relay URL (optional)</label>
          <input class="input" id="set-turn-url" placeholder="Auto (OpenRelay TURN/TLS fallback)" value="${escapeHTML(s.turnUrl || '')}">
          <small>Built-in public TURN bypasses strict NAT/firewalls automatically. Add your own for dedicated bandwidth.</small>
        </div>
        <div class="field">
          <label>TURN Username / Credential (optional)</label>
          <div class="row">
            <input class="input" id="set-turn-user" placeholder="Username" style="flex:1;min-width:120px" value="${escapeHTML(s.turnUser || '')}">
            <input class="input" id="set-turn-cred" type="password" placeholder="Credential" style="flex:1;min-width:120px" value="${escapeHTML(s.turnCredential || '')}">
          </div>
        </div>
        <div class="switch-row">
          <div><b>Auto-connect trusted devices</b><div class="text-soft" style="font-size:11.5px">Automatically skip approval prompt for verified fingerprints</div></div>
          <input type="checkbox" id="set-auto-trust" ${s.autoConnectTrusted ? 'checked' : ''}>
        </div>
      </div>

      <div class="card">
        <h2 class="card-title mb-2">${getIcon('hand', 18)} AI Vision &amp; Gesture Tuning</h2>
        <div class="field">
          <label>Gesture Sensitivity: <span id="lbl-sens">${s.gestureSensitivity.toFixed(2)}</span></label>
          <div class="range-row"><input type="range" id="set-sensitivity" min="0.6" max="1.4" step="0.05" value="${s.gestureSensitivity}"></div>
        </div>
        <div class="field">
          <label>Gesture Hold Duration: <span id="lbl-hold">${s.gestureHoldMs}ms</span></label>
          <div class="range-row"><input type="range" id="set-hold" min="350" max="1800" step="50" value="${s.gestureHoldMs}"></div>
        </div>
        <div class="field">
          <label for="set-face-mode">Face Verification Mode</label>
          <select class="select" id="set-face-mode">
            <option value="any" ${s.faceMode !== 'strict' ? 'selected' : ''}>Any Face + Hand Gestures (Fast &amp; Easy — Default)</option>
            <option value="strict" ${s.faceMode === 'strict' ? 'selected' : ''}>Strict Same-Person Identity Match (1:1 embedding)</option>
          </select>
          <small>Any Face checks that a face is visible on camera and never blocks with cross-webcam mismatches.</small>
        </div>
        <div class="field">
          <label>Face Matching Threshold (Strict Mode): <span id="lbl-thresh">${s.faceThreshold.toFixed(2)}</span></label>
          <div class="range-row"><input type="range" id="set-threshold" min="0.40" max="0.72" step="0.02" value="${s.faceThreshold}"></div>
          <small>Higher = more tolerant across different laptop webcams. Default 0.58.</small>
        </div>
        <div class="field">
          <label>Session Expiration (seconds): <span id="lbl-expiry">${s.sessionExpirySec}s</span></label>
          <div class="range-row"><input type="range" id="set-expiry" min="25" max="180" step="5" value="${s.sessionExpirySec}"></div>
        </div>
        <div class="field">
          <label for="set-resolution">Preferred Camera Resolution</label>
          <select class="select" id="set-resolution">
            <option value="auto" ${s.preferredResolution === 'auto' ? 'selected' : ''}>Auto (optimizes for FPS)</option>
            <option value="720p" ${s.preferredResolution === '720p' ? 'selected' : ''}>720p HD</option>
            <option value="480p" ${s.preferredResolution === '480p' ? 'selected' : ''}>480p Balanced (Recommended)</option>
            <option value="360p" ${s.preferredResolution === '360p' ? 'selected' : ''}>360p Low CPU</option>
          </select>
        </div>
      </div>

      <div class="card">
        <h2 class="card-title mb-2">${getIcon('lock', 18)} Privacy, Security &amp; Notifications</h2>
        <div class="switch-row">
          <div><b>Explicit Biometric Consent</b><div class="text-soft" style="font-size:11.5px">Required for temporary encrypted face embedding verification</div></div>
          <input type="checkbox" id="set-consent" ${s.biometricConsent ? 'checked' : ''}>
        </div>
        <div class="switch-row">
          <div><b>Require Liveness Challenge</b><div class="text-soft" style="font-size:11.5px">Randomized blink + head-turn check before verification</div></div>
          <input type="checkbox" id="set-liveness" ${s.requireLiveness ? 'checked' : ''}>
        </div>
        <div class="switch-row">
          <div><b>Desktop Notifications</b><div class="text-soft" style="font-size:11.5px">Show native OS alerts when AirGrab is in background</div></div>
          <input type="checkbox" id="set-desktop-notif" ${s.desktopNotifications ? 'checked' : ''}>
        </div>
        <div class="row mt-2">
          <button class="btn btn-secondary btn-sm" data-action="save-settings">Save Settings</button>
          <button class="btn btn-ghost btn-sm" data-action="request-notif">Enable OS Alerts</button>
          <button class="btn btn-danger btn-sm" data-action="reset-settings">Reset Defaults</button>
        </div>
      </div>
    </div>
  `;
}

export function renderHelpView() {
  return `
    <div class="grid-2">
      <div class="card">
        <h2 class="card-title mb-2">${getIcon('sparkles', 18)} Quick Start Guide</h2>
        <ol style="padding-left:20px;color:var(--text-muted);display:flex;flex-direction:column;gap:8px">
          <li>Open AirGrab AI on both laptops on the <b>same Wi-Fi network or hotspot</b> (run <code class="mono">npm start</code> on one laptop and visit the shown URL on both, or use the desktop app).</li>
          <li>Devices appear automatically under <b>Nearby Devices</b> — no Peer ID needed.</li>
          <li>Click <b>Connect</b>, verify the matching <b>6-digit SAS code</b>, and click <b>Trust Device</b> (one-time setup).</li>
          <li>Enable <b>Biometric Consent</b> and click <b>Start Camera</b> in AI Vision on both laptops.</li>
          <li>Select one or more files or a folder on the sender. Hold a <b>Closed Fist ✊</b> and complete the quick liveness prompt.</li>
          <li>Walk to the receiving laptop within 60 seconds and hold an <b>Open Palm 🖐️</b>. After fresh face + liveness verification passes, encrypted transfer begins immediately!</li>
        </ol>
      </div>
      <div class="card">
        <h2 class="card-title mb-2">${getIcon('alertTriangle', 18)} Troubleshooting</h2>
        <ul style="padding-left:18px;color:var(--text-muted);display:flex;flex-direction:column;gap:8px">
          <li><b>Camera blocked?</b> Browsers require <code class="mono">https://</code> or <code class="mono">http://localhost</code> for webcam access (plain LAN HTTP IPs are blocked by Chrome/Safari unless launched with HTTPS).</li>
          <li><b>No nearby devices?</b> Verify both laptops share the same Wi-Fi/hotspot and workspace name, and that guest/AP client isolation is disabled.</li>
          <li><b>Identity mismatch or liveness timeout?</b> Ensure even front lighting, remove glare, center one face, and blink/turn slowly.</li>
          <li><b>Internet access note:</b> App UI works offline once cached, and local Wi-Fi transfer stays strictly LAN-to-LAN. First load needs internet only to fetch MediaPipe &amp; face-api.js model weights (or self-host them locally).</li>
        </ul>
      </div>
    </div>
  `;
}

export function renderAboutView(store) {
  return `
    <div class="card" style="max-width:780px">
      <div class="row mb-2">
        <img src="icons/icon-128.png" alt="AirGrab AI" style="width:64px;height:64px;border-radius:16px">
        <div>
          <h2 style="margin:0;font-size:22px">AirGrab AI <span class="pill pill-mint">v2.0.0</span></h2>
          <p class="card-sub">Grab. Move. Release. Transfer.</p>
        </div>
      </div>
      <p class="text-muted">Cross-platform touchless file transfer combining MediaPipe Hands tracking, face-api.js 1-to-1 identity verification, randomized active liveness checks, zero-Peer-ID nearby discovery, ECDH P-256 + AES-256-GCM encryption, and streaming SHA-256 integrity checks.</p>
      <div class="switch-row"><span>Device ID</span><span class="mono">${escapeHTML(store.device.id)}</span></div>
      <div class="switch-row"><span>Platform</span><span>${escapeHTML(store.device.os)} · ${escapeHTML(store.device.runtime)}</span></div>
      <div class="switch-row"><span>Architecture</span><span>Zero-bundler ES Modules · WebRTC DTLS · Tauri 2 Desktop Ready</span></div>
      <div class="switch-row"><span>Open Source Libraries</span><span>MediaPipe Hands (Apache 2.0) · face-api.js (MIT) · Tauri 2 (MIT/Apache 2.0)</span></div>
      <div class="callout callout-warn mt-2">
        ${getIcon('info', 16)}
        <span><b>Privacy &amp; Security Notice:</b> All webcam inference runs locally in your browser. Temporary face embeddings are encrypted in transit and wiped immediately after verification. Basic webcam liveness resists static photos but is not a replacement for hardware biometrics for high-security secrets.</span>
      </div>
    </div>
  `;
}
