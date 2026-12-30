'use strict';

/**
 * AirGrab AI — Clean Single-Page Controller
 * Connects the minimal light-mode Apple AirDrop-inspired interface to the real:
 *   - DiscoveryManager (LAN WebSocket + EMQX/HiveMQ MQTT relay + BroadcastChannel + Tauri UDP)
 *   - TransferEngine (WebRTC DTLS + ECDH P-256 + AES-256-GCM + Streaming SHA-256 + Folders)
 *   - VisionManager (MediaPipe Hands 21-landmark tracking + face-api.js presence/1:1 verification)
 *   - DiagnosticsRunner (19 real runtime checks inside the Settings & Diagnostics drawer)
 */

import { AppStore } from './state.js';
import { NotificationCenter } from './notifications.js';
import { DiscoveryManager } from './discovery.js';
import { TransferEngine } from './transfer.js';
import { VisionManager } from './vision/vision-manager.js';
import { DiagnosticsRunner, DIAGNOSTIC_TESTS } from './diagnostics.js';
import { escapeHTML, formatBytes, formatSpeed, formatETA, generateUUID, sanitizeRelativePath } from './utils.js';

const $ = (id) => document.getElementById(id);

class AirGrabApp {
  constructor() {
    this.store = new AppStore();
    this.notify = new NotificationCenter(this.store);
    this.discovery = new DiscoveryManager(this.store, {
      onSignal: (msg) => this.transfer.handleSignal(msg),
      onDevicesChanged: (list) => this._handleDevicesChanged(list),
      onStatusChange: () => this._renderAll(),
      onPeerOffline: (id) => {
        if (this.transfer.remotePeer?.id === id) {
          this.notify.notify('Device disconnected', 'The connected device went offline.', 'warning');
          this.transfer.disconnect(false);
        }
      },
    });
    this.transfer = new TransferEngine(this.store, this.discovery, this.notify);
    this.vision = new VisionManager(this.store, this.transfer, this.notify);
    this.diagnostics = new DiagnosticsRunner(this.store, this.discovery, this.transfer, this.vision);

    this._drawerOpen = false;
    this._grabVisualActive = false;
    this._palmHoveringTarget = false;
  }

  async init() {
    this.notify.mount($('toast-container'));
    this._bindEvents();
    this._registerPWA();

    this.vision.attachElements($('vision-video'), $('vision-canvas'));
    this.vision.onPalmUpdate = (palmPos, gesture) => this._handlePalmUpdate(palmPos, gesture);
    this.vision.onGestureGrab = () => this._handleGestureGrab();
    this.vision.onGestureRelease = () => this._handleGestureRelease();

    $('room-input').value = this.store.settings.workspace || 'local-default';
    $('self-device-label').textContent = `${this.store.device.name} · ${this.store.device.deviceType || 'Laptop'} · ${this.store.device.os}`;

    this.store.subscribe((topic) => {
      if (topic === 'vision') {
        this._renderCameraStatus();
        return;
      }
      this._renderAll();
    });

    await this.transfer.init();
    this.discovery.start();
    this._renderAll();
    setInterval(() => this._renderIncoming(), 1000);
  }

  // ==================== PALM TRACKING & FLOATING FILE ====================

  _handlePalmUpdate(palmPos, gesture) {
    const floatStage = $('floating-file');
    const floatCam = $('camera-float-file');
    const targetCard = $('recipient-target-card');
    const hasFile = this.store.selectedFiles.length > 0;
    const isConnected = this.store.connectionState === 'trusted' && this.transfer.remotePeer;

    if (!palmPos || !hasFile || !this.vision.active) {
      floatStage.style.display = 'none';
      floatCam.style.display = 'none';
      this._palmHoveringTarget = false;
      if (targetCard) targetCard.classList.remove('hovered');
      return;
    }

    // Activate grabbing visual when user performs Fist OR holds Pinch while file is selected
    if ((gesture === 'Fist' || gesture === 'Pinch') && !this._grabVisualActive && !this.transfer.outgoing) {
      this._grabVisualActive = true;
      this.store.vision.grabbedVisual = true;
      $('meta-grab-status').textContent = 'File grabbed — move palm to recipient';
    }

    // Update floating file visual inside the camera preview
    const fileLabel = this.store.selectedFiles.length > 1
      ? `${this.store.selectedFiles.length} items`
      : this.store.selectedFiles[0].name;
    if (this._grabVisualActive) {
      floatCam.style.display = 'block';
      floatCam.style.left = `${(palmPos.x * 100).toFixed(1)}%`;
      floatCam.style.top = `${(palmPos.y * 100).toFixed(1)}%`;
      $('camera-float-name').textContent = fileLabel;

      // Also mirror palm position across the bottom Gesture Transfer Stage
      floatStage.style.display = 'flex';
      floatStage.style.left = `${(12 + palmPos.x * 76).toFixed(1)}%`;
      floatStage.style.top = `${(24 + palmPos.y * 54).toFixed(1)}%`;
      $('floating-file-name').textContent = fileLabel;

      // Recipient target sits on the right side (palm x >= 0.56)
      const hovering = Boolean(isConnected && palmPos.x >= 0.56);
      this._palmHoveringTarget = hovering;
      $('floating-file-sub').textContent = hovering
        ? `Open palm to send to ${this.transfer.remotePeer.name}`
        : (isConnected ? `Move palm right toward ${this.transfer.remotePeer.name}` : 'Connect a device first');
      if (targetCard) targetCard.classList.toggle('hovered', hovering);
      $('meta-release-status').textContent = hovering ? 'Open palm now to send!' : 'Move palm over target';
    } else {
      floatCam.style.display = 'none';
      floatStage.style.display = 'none';
    }
  }

  async _handleGestureGrab() {
    if (!this.store.selectedFiles.length) return;
    this._grabVisualActive = true;
    this.store.vision.grabbedVisual = true;
    this._renderTransferArea();
    if (!this.transfer.isTrustedConnection) {
      this.notify.notify('Connect a device first', 'Click Connect on a nearby device and trust it before releasing.', 'warning');
      return;
    }
    this.notify.notify('File attached to hand', `Move your palm right toward ${this.transfer.remotePeer.name} and open your palm to send.`, 'info');
  }

  async _handleGestureRelease() {
    if (!this._grabVisualActive) return;
    if (!this.transfer.isTrustedConnection) {
      this.notify.notify('Transfer blocked', 'Connect and trust the recipient device first.', 'warning');
      return;
    }
    if (!this._palmHoveringTarget) {
      this.notify.notify('Aim at recipient device', `Move your palm toward ${this.transfer.remotePeer.name} on the right before opening your palm.`, 'warning');
      return;
    }
    this._grabVisualActive = false;
    this.store.vision.grabbedVisual = false;
    await this.vision.manualGrabVerify();
  }

  _resetGrabVisual() {
    this._grabVisualActive = false;
    this._palmHoveringTarget = false;
    this.store.vision.grabbedVisual = false;
    $('floating-file').style.display = 'none';
    $('camera-float-file').style.display = 'none';
  }

  // ==================== RENDERING ====================

  _renderAll() {
    this._renderHeaderStatus();
    this._renderConnectionBanner();
    this._renderDevices();
    this._renderCameraStatus();
    this._renderIncoming();
    this._renderTransferArea();
    if (this._drawerOpen) this._renderDrawer();
  }

  _renderHeaderStatus() {
    const pill = $('header-status-pill');
    const dot = $('header-status-dot');
    const txt = $('header-status-text');
    const st = this.store.connectionState;
    const peer = this.transfer.remotePeer;

    if (st === 'trusted' && peer) {
      pill.className = 'status-pill connected';
      dot.className = 'status-dot online';
      txt.textContent = `Connected to ${peer.name}`;
    } else if (st === 'connecting' || st === 'awaiting-approval') {
      pill.className = 'status-pill';
      dot.className = 'status-dot connecting';
      txt.textContent = st === 'awaiting-approval' ? 'Confirm pairing code' : 'Connecting…';
    } else if (this.store.discoveryStatus.connected) {
      pill.className = 'status-pill';
      dot.className = 'status-dot online';
      const n = this.store.nearbyDevices.length;
      txt.textContent = n ? `${n} nearby device${n > 1 ? 's' : ''}` : 'Ready · Scanning';
    } else {
      pill.className = 'status-pill';
      dot.className = 'status-dot warn';
      txt.textContent = 'Offline';
    }
  }

  _renderConnectionBanner() {
    const slot = $('connection-banner-slot');
    const peer = this.transfer.remotePeer;
    const st = this.store.connectionState;

    if (st === 'awaiting-approval' && peer) {
      slot.innerHTML = `
        <div class="conn-banner approval">
          <div>
            <strong>Confirm connection with ${escapeHTML(peer.name)}</strong>
            <div style="font-size:12.5px">Verify this 6-digit code matches on both screens before trusting.</div>
          </div>
          <div class="btn-group">
            <span class="sas-code">${escapeHTML(this.store.connectionSAS || '------')}</span>
            <button class="btn btn-primary btn-sm" data-action="trust-peer">Trust Device</button>
            <button class="btn btn-quiet btn-sm" data-action="disconnect-peer">Cancel</button>
          </div>
        </div>
      `;
    } else if (st === 'trusted' && peer) {
      slot.innerHTML = `
        <div class="conn-banner">
          <div>
            <strong>Connected to ${escapeHTML(peer.name)}</strong>
            <span style="font-size:12.5px;margin-left:8px">${escapeHTML(peer.deviceType || 'Laptop')} · ${escapeHTML(peer.os)} · Encrypted WebRTC</span>
          </div>
          <button class="btn btn-quiet btn-sm" data-action="disconnect-peer">Disconnect</button>
        </div>
      `;
    } else {
      slot.innerHTML = '';
    }
  }

  _renderDevices() {
    const ds = this.store.discoveryStatus;
    $('discovery-meta').textContent = ds.label || 'Automatic nearby discovery';
    const listEl = $('devices-list');
    const devices = this.store.nearbyDevices;

    if (!devices.length) {
      listEl.innerHTML = `
        <div class="empty-devices">
          <strong>No nearby devices found</strong>
          <span>Open AirGrab AI on another laptop or phone using the same room (${escapeHTML(this.store.settings.workspace)}). Only real discovered devices appear here.</span>
        </div>
      `;
      return;
    }

    listEl.innerHTML = devices.map(dev => {
      const isTarget = this.store.connectedPeerId === dev.id;
      let stateLabel = 'Available';
      let stateCls = 'available';
      if (isTarget && this.store.connectionState === 'trusted') { stateLabel = 'Connected'; stateCls = 'connected'; }
      else if (isTarget && (this.store.connectionState === 'connecting' || this.store.connectionState === 'awaiting-approval')) { stateLabel = 'Connecting'; stateCls = 'connecting'; }
      else if (!dev.online) { stateLabel = 'Unavailable'; stateCls = 'unavailable'; }

      const actionBtn = stateCls === 'connected'
        ? `<button class="btn btn-quiet btn-sm" data-action="disconnect-peer">Disconnect</button>`
        : (stateCls === 'connecting'
          ? `<button class="btn btn-quiet btn-sm" disabled>Connecting…</button>`
          : `<button class="btn btn-primary btn-sm" data-action="connect-peer" data-peer-id="${escapeHTML(dev.id)}">Connect</button>`);

      return `
        <div class="device-row ${stateCls === 'connected' ? 'connected' : ''}">
          <div style="min-width:0">
            <div class="device-row-name">${escapeHTML(dev.name)} <span class="state-tag ${stateCls}">${stateLabel}</span></div>
            <div class="device-row-meta">${escapeHTML(dev.deviceType || 'Laptop')} · ${escapeHTML(dev.os)} · ${escapeHTML(dev.runtime || dev.browser)}</div>
          </div>
          ${actionBtn}
        </div>
      `;
    }).join('');
  }

  _renderCameraStatus() {
    const v = this.store.vision;
    $('camera-empty').style.display = v.active ? 'none' : 'flex';
    $('btn-cam-start').style.display = v.active ? 'none' : 'inline-flex';
    $('btn-cam-start').disabled = v.loading;
    $('btn-cam-start').textContent = v.loading ? 'Starting…' : 'Start Camera';
    $('btn-cam-stop').style.display = v.active ? 'inline-flex' : 'none';
    $('camera-meta').textContent = v.active
      ? `${v.modelStatus} · ${v.fps} FPS · ${v.resolution}`
      : 'Processed locally in your browser';

    // Exact honest verification status labels
    let verifyLabel = 'Camera Off';
    if (v.loading) verifyLabel = 'Starting Camera…';
    else if (v.livenessActive) verifyLabel = 'Verifying Identity';
    else if (v.verified) verifyLabel = this.store.settings.faceMode === 'strict' ? 'Identity Verified' : 'Face Ready';
    else if (v.error) verifyLabel = 'Verification Failed';
    else if (v.active && v.faceCount > 0) verifyLabel = this.store.settings.faceMode === 'strict' ? 'Single Face Ready' : 'Face Detected';
    else if (v.active && v.gesture !== 'No hand') verifyLabel = 'Detecting Hand';
    else if (v.active) verifyLabel = 'Camera Ready';

    $('cam-verify-status').textContent = verifyLabel;
    $('cam-gesture-status').textContent = v.active
      ? (v.gesture !== 'No hand' ? `${v.displayGesture} (${v.gestureConfidence}%)` : 'No hand')
      : 'Inactive';
    $('cam-mode-label').textContent = this.store.settings.faceMode === 'strict' ? 'Strict 1:1' : 'Any Face';

    const live = $('liveness-banner');
    live.style.display = v.livenessActive ? 'block' : 'none';
    if (v.livenessActive) {
      $('liveness-text').textContent = v.livenessInstruction || 'Verifying…';
      $('liveness-bar').style.width = `${Math.round((v.livenessProgress || 0) * 100)}%`;
    }
  }

  _renderIncoming() {
    const slot = $('incoming-slot');
    const inc = this.transfer.incoming;
    if (!inc) { slot.innerHTML = ''; return; }
    const remSec = Math.max(0, Math.ceil((inc.expiresAt - Date.now()) / 1000));
    const names = inc.manifest.map(f => f.relativePath || f.name);
    const label = names.length > 1 ? `${names.length} files (folder/batch)` : names[0];

    slot.innerHTML = `
      <div class="incoming-card">
        <div>
          <div class="incoming-title">Incoming transfer from ${escapeHTML(this.transfer.remotePeer?.name || 'Nearby Device')}</div>
          <div class="incoming-sub">${escapeHTML(label)} · ${formatBytes(inc.totalBytes)} · expires in ${remSec}s</div>
        </div>
        <div class="btn-group">
          <button class="btn btn-emerald btn-sm" data-action="accept-incoming">Accept</button>
          <button class="btn btn-danger btn-sm" data-action="reject-incoming">Reject</button>
        </div>
      </div>
    `;
  }

  _renderTransferArea() {
    const files = this.store.selectedFiles;
    const t = this.store.transfer;
    const peer = this.transfer.remotePeer;
    const trusted = this.store.connectionState === 'trusted' && peer;

    // Selected file summary
    const sum = $('selected-summary');
    const clearBtn = $('btn-clear-files');
    if (!files.length) {
      sum.innerHTML = `<div class="drop-prompt">Drop a file or folder here</div><div class="drop-sub">Preserves folder structure when supported</div>`;
      clearBtn.style.display = 'none';
    } else {
      const total = files.reduce((s, f) => s + f.size, 0);
      const isFolder = files.some(f => (f.relativePath || '').includes('/'));
      sum.innerHTML = `
        <strong>${escapeHTML(files.length > 1 ? `${files.length} items${isFolder ? ' (folder)' : ''}` : files[0].name)}</strong>
        <div class="drop-sub">${formatBytes(total)}${files.length > 1 ? ` · ${escapeHTML(files[0].relativePath || files[0].name)}…` : ''}</div>
      `;
      clearBtn.style.display = 'inline-flex';
    }

    // Recipient target card
    const targetSlot = $('recipient-target-slot');
    if (trusted) {
      targetSlot.innerHTML = `
        <div class="target-card ready ${this._palmHoveringTarget ? 'hovered' : ''}" id="recipient-target-card">
          <div class="target-name">${escapeHTML(peer.name)}</div>
          <div class="target-hint">${this._grabVisualActive ? 'Move palm here and open to send' : 'Connected · Ready to receive'}</div>
        </div>
      `;
    } else {
      targetSlot.innerHTML = `
        <div class="target-card">
          <div class="target-name">No connected recipient</div>
          <div class="target-hint">Connect and trust a device from Nearby Devices first</div>
        </div>
      `;
    }

    // Step indicator
    let activeStep = 1;
    if (t.phase === 'completed') activeStep = 5;
    else if (t.phase === 'transferring' || t.phase === 'verifying-integrity') activeStep = 4;
    else if (this._grabVisualActive && this._palmHoveringTarget) activeStep = 4;
    else if (this._grabVisualActive) activeStep = 3;
    else if (files.length > 0 && trusted) activeStep = 2;
    document.querySelectorAll('.step-pill').forEach(el => {
      const s = Number(el.dataset.step);
      el.classList.toggle('active', s === activeStep);
      el.classList.toggle('done', s < activeStep || (t.phase === 'completed' && s === 5));
    });

    // Footer status labels
    $('meta-grab-status').textContent = t.phase === 'grabbed'
      ? 'Grabbed — waiting for receiver'
      : (this._grabVisualActive ? 'Attached to hand' : (files.length ? 'Ready to grab' : 'No file selected'));
    $('meta-recipient').textContent = trusted ? peer.name : 'None connected';
    $('meta-release-status').textContent = t.phase === 'transferring'
      ? 'Sending…'
      : (t.phase === 'completed' ? 'Transfer Completed' : (t.phase === 'failed' ? 'Transfer Failed' : (this._palmHoveringTarget ? 'Open palm to release' : 'Ready')));

    const busyPhase = ['grabbed', 'transferring', 'verifying'].includes(t.phase);
    const directBtn = $('btn-action-direct');
    directBtn.disabled = !files.length || !trusted || busyPhase;
    directBtn.textContent = t.phase === 'transferring' ? 'Sending…' : 'Send Now';

    const grabBtn = $('btn-action-grab');
    grabBtn.disabled = !files.length || !trusted || busyPhase;
    grabBtn.textContent = 'Grab with Hand';
    $('btn-action-cancel').style.display = ['grabbed', 'waiting-release', 'transferring', 'paused'].includes(t.phase) ? 'inline-flex' : 'none';

    // Progress bar
    $('transfer-progress-bar').style.width = `${t.progress || 0}%`;
    const speedTxt = t.speed > 0 ? ` · ${formatSpeed(t.speed)} · ETA ${formatETA(t.eta)}` : '';
    $('transfer-message').textContent = (t.message || 'Ready.') + speedTxt;
    $('transfer-pct').textContent = `${Math.round(t.progress || 0)}%`;

    // Received files
    const recSlot = $('received-slot');
    if (!this.store.receivedFiles.length) {
      recSlot.innerHTML = '';
    } else {
      recSlot.innerHTML = this.store.receivedFiles.map(rf => `
        <div class="received-row">
          <div style="min-width:0">
            <div class="received-name">${escapeHTML(rf.relativePath || rf.name)}</div>
            <div class="received-sub">${formatBytes(rf.size)} · Received from ${escapeHTML(rf.fromPeer)} · SHA-256 verified</div>
          </div>
          ${rf.savedToDisk
            ? '<span class="state-tag connected">Saved</span>'
            : `<a class="btn btn-emerald btn-sm" href="${escapeHTML(rf.url)}" download="${escapeHTML(rf.name)}">Save File</a>`}
        </div>
      `).join('');
    }
  }

  _renderDrawer() {
    const s = this.store.settings;
    const hasFsa = typeof window.showDirectoryPicker === 'function';
    const body = $('drawer-body');
    const results = this.store.diagnosticsResults;

    body.innerHTML = `
      <div class="drawer-section">
        <h3>Identity &amp; Verification</h3>
        <div class="field">
          <label for="d-face-mode">Verification Mode</label>
          <select class="select" id="d-face-mode">
            <option value="any" ${s.faceMode !== 'strict' ? 'selected' : ''}>Any Face + Hand Gestures (Fast &amp; Easy)</option>
            <option value="strict" ${s.faceMode === 'strict' ? 'selected' : ''}>Strict Same-Person Match (1:1 embedding)</option>
          </select>
          <small>Any Face checks that a face is visible without blocking on cross-camera mismatches. Strict Mode compares 128-d embeddings.</small>
        </div>
        <div class="field">
          <label for="d-device-name">Device Name</label>
          <input class="input" id="d-device-name" value="${escapeHTML(s.deviceName)}">
        </div>
        <div class="field">
          <label for="d-sig-url">Custom Signaling Server URL (optional)</label>
          <input class="input" id="d-sig-url" placeholder="Auto (Live Relay / local server)" value="${escapeHTML(s.signalingUrl)}">
        </div>
        <div class="field">
          <label for="d-turn-url">Custom TURN Relay URL (optional)</label>
          <input class="input" id="d-turn-url" placeholder="Auto (OpenRelay TURN/TLS fallback)" value="${escapeHTML(s.turnUrl || '')}">
          <small>Built-in public TURN bypasses strict firewalls automatically. Enter your own for dedicated bandwidth.</small>
        </div>
        <div class="field">
          <label for="d-turn-user">TURN Username / Credential (optional)</label>
          <div class="btn-group">
            <input class="input" id="d-turn-user" placeholder="Username" value="${escapeHTML(s.turnUser || '')}">
            <input class="input" id="d-turn-cred" type="password" placeholder="Credential" value="${escapeHTML(s.turnCredential || '')}">
          </div>
        </div>
        <div class="field">
          <label>Gesture Hold Time: ${s.gestureHoldMs}ms</label>
          <input type="range" id="d-hold" min="350" max="1500" step="50" value="${s.gestureHoldMs}" style="width:100%;accent-color:var(--blue)">
        </div>
        <div class="btn-group">
          <button class="btn btn-primary btn-sm" data-action="save-drawer-settings">Save Settings</button>
          ${hasFsa ? `<button class="btn btn-quiet btn-sm" data-action="choose-download-dir">Save Folder: ${escapeHTML(s.downloadDirName)}</button>` : ''}
        </div>
      </div>

      <div class="drawer-section">
        <h3>Recent Transfer History (${this.store.history.length})</h3>
        ${this.store.history.length
          ? this.store.history.slice(0, 6).map(h => `
            <div class="diag-item">
              <div><strong>${h.direction === 'send' ? 'Sent' : 'Received'}</strong> ${escapeHTML(h.fileNames[0] || `${h.fileCount} item(s)`)}<div style="color:var(--ink-soft);font-size:11.5px">${escapeHTML(h.peerName)} · ${formatBytes(h.totalBytes)}</div></div>
              <span class="diag-badge ${h.status === 'completed' ? 'PASS' : 'WARNING'}">${escapeHTML(h.status.toUpperCase())}</span>
            </div>
          `).join('')
          : '<div style="font-size:12.5px;color:var(--ink-soft)">No transfers yet.</div>'}
      </div>

      <div class="drawer-section">
        <div class="panel-head" style="margin-bottom:8px">
          <h3 style="margin:0">System Diagnostics</h3>
          <button class="btn btn-quiet btn-sm" data-action="run-diagnostics">Run All Tests</button>
        </div>
        ${DIAGNOSTIC_TESTS.map(t => {
          const r = results[t.id];
          const st = r?.status || 'NOT TESTED';
          const cls = st === 'NOT TESTED' ? 'NOT' : st;
          return `
            <div class="diag-item">
              <div><strong>${escapeHTML(t.name)}</strong><div style="color:var(--ink-muted);font-size:11.5px">${escapeHTML(r?.detail || 'Not executed yet.')}</div></div>
              <span class="diag-badge ${cls}">${escapeHTML(st)}</span>
            </div>
          `;
        }).join('')}
      </div>
    `;
  }

  // ==================== FILE & FOLDER PICKERS ====================

  _addFiles(fileList) {
    if (!fileList || !fileList.length) return;
    if (this.transfer.outgoing || this.transfer.incoming || this.transfer.receiving) {
      return this.notify.notify('Transfer active', 'Finish or cancel the current transfer first.', 'warning');
    }
    let added = 0;
    for (const file of fileList) {
      if (!file || file.size === 0) continue;
      this.store.selectedFiles.push({
        id: generateUUID(),
        file,
        name: file.name,
        relativePath: sanitizeRelativePath(file.webkitRelativePath || file.name),
        size: file.size,
        type: file.type || '',
      });
      added++;
    }
    if (added > 0) {
      this._resetGrabVisual();
      this.store.emit('files');
      this.notify.notify('Ready to grab', `Selected ${added} item(s). Start camera and close your fist (or click Grab & Send).`, 'success', { duration: 3000 });
    }
  }

  async _handleDrop(dataTransfer) {
    if (dataTransfer.items?.length) {
      const files = [];
      const walk = async (entry, prefix = '') => {
        if (entry.isFile) {
          const f = await new Promise((res, rej) => entry.file(res, rej));
          if (prefix) Object.defineProperty(f, 'webkitRelativePath', { value: `${prefix}/${f.name}` });
          files.push(f);
        } else if (entry.isDirectory) {
          const reader = entry.createReader();
          let batch;
          do {
            batch = await new Promise((res, rej) => reader.readEntries(res, rej));
            for (const c of batch) await walk(c, prefix ? `${prefix}/${entry.name}` : entry.name);
          } while (batch?.length);
        }
      };
      let used = false;
      for (const item of dataTransfer.items) {
        const entry = item.webkitGetAsEntry?.();
        if (entry) { used = true; try { await walk(entry); } catch {} }
      }
      if (used && files.length) return this._addFiles(files);
    }
    this._addFiles(dataTransfer.files);
  }

  _handleDevicesChanged(list) {
    if (this.store.settings.autoConnectTrusted && this.store.connectionState === 'idle' && list.length > 0) {
      const trusted = list.find(d => this.store.isTrusted(d.id, d.fingerprint));
      if (trusted) this.transfer.connectToDevice(trusted);
    }
  }

  // ==================== EVENTS ====================

  _bindEvents() {
    $('btn-open-drawer').onclick = () => {
      this._drawerOpen = true;
      $('drawer').classList.add('open');
      $('drawer-backdrop').classList.add('open');
      this._renderDrawer();
    };
    const closeDrawer = () => {
      this._drawerOpen = false;
      $('drawer').classList.remove('open');
      $('drawer-backdrop').classList.remove('open');
    };
    $('btn-close-drawer').onclick = closeDrawer;
    $('drawer-backdrop').onclick = closeDrawer;

    $('btn-refresh-devices').onclick = () => {
      this.discovery.announce();
      if (!this.discovery.wsConnected && !this.discovery.mqttConnected) this.discovery.restart();
      this.notify.notify('Refreshing…', 'Scanning for nearby compatible devices.', 'info', { duration: 1800 });
    };

    $('btn-apply-room').onclick = () => {
      const room = ($('room-input').value || '').trim() || 'local-default';
      this.store.updateSettings({ workspace: room });
      this.discovery.restart();
      this.notify.notify('Room updated', `Searching room "${room}".`, 'success');
    };

    $('btn-cam-start').onclick = () => this.vision.start();
    $('btn-cam-stop').onclick = () => {
      this.vision.stop();
      this._resetGrabVisual();
    };

    $('btn-pick-files').onclick = (e) => { e.stopPropagation(); $('input-files').click(); };
    $('btn-pick-folder').onclick = (e) => { e.stopPropagation(); $('input-folder').click(); };
    $('btn-clear-files').onclick = (e) => {
      e.stopPropagation();
      this.store.selectedFiles = [];
      this._resetGrabVisual();
      this.store.emit('files');
    };
    $('input-files').onchange = (e) => { this._addFiles(e.target.files); e.target.value = ''; };
    $('input-folder').onchange = (e) => { this._addFiles(e.target.files); e.target.value = ''; };

    const dz = $('dropzone');
    dz.ondragover = (e) => { e.preventDefault(); dz.classList.add('dragover'); };
    dz.ondragleave = () => dz.classList.remove('dragover');
    dz.ondrop = (e) => { e.preventDefault(); dz.classList.remove('dragover'); this._handleDrop(e.dataTransfer); };
    dz.onclick = (e) => { if (!e.target.closest('button')) $('input-files').click(); };

    $('btn-action-direct').onclick = async () => {
      if (!this.transfer.isTrustedConnection) {
        return this.notify.notify('Connect a device first', 'Click Connect on a nearby device and trust it first.', 'warning');
      }
      if (!this.store.selectedFiles.length) return;
      try {
        await this.transfer.grabAndOffer(null, this.store.selectedFiles, 'direct');
      } catch (e) {
        this.notify.notify('Send failed', e.message, 'error');
      }
    };

    $('btn-action-grab').onclick = async () => {
      if (!this.vision.active && !this.store.vision.loading) {
        await this.vision.start();
      }
      if (this.vision.active) await this.vision.manualGrabVerify();
    };
    $('btn-action-cancel').onclick = () => {
      this._resetGrabVisual();
      this.transfer.cancel();
    };

    document.addEventListener('click', async (e) => {
      const btn = e.target.closest('[data-action]');
      if (!btn) return;
      const action = btn.dataset.action;

      if (action === 'connect-peer') {
        const dev = this.store.nearbyDevices.find(d => d.id === btn.dataset.peerId);
        if (dev) this.transfer.connectToDevice(dev);
      } else if (action === 'disconnect-peer') {
        this._resetGrabVisual();
        this.transfer.disconnect(true);
      } else if (action === 'trust-peer') {
        this.transfer.trustCurrentPeer();
      } else if (action === 'accept-incoming') {
        // Accept explicitly verifies face presence if camera is on, or accepts authorized peer cleanly
        if (this.vision.active && this.vision.faceVerifier.ready && this.transfer.incoming?.mode === 'strict') {
          await this.vision.manualReleaseVerify();
        } else {
          await this.transfer.verifyAndAccept(null, true);
        }
      } else if (action === 'reject-incoming') {
        this.transfer.rejectIncoming();
      } else if (action === 'save-drawer-settings') {
        const prevUrl = this.store.settings.signalingUrl;
        const patch = {
          faceMode: $('d-face-mode')?.value === 'strict' ? 'strict' : 'any',
          deviceName: $('d-device-name')?.value?.trim() || this.store.device.name,
          signalingUrl: $('d-sig-url')?.value?.trim() || '',
          turnUrl: $('d-turn-url')?.value?.trim() || '',
          turnUser: $('d-turn-user')?.value?.trim() || '',
          turnCredential: $('d-turn-cred')?.value || '',
          gestureHoldMs: Number($('d-hold')?.value || 600),
        };
        this.store.updateSettings(patch);
        $('self-device-label').textContent = `${this.store.device.name} · ${this.store.device.deviceType || 'Laptop'} · ${this.store.device.os}`;
        if (patch.signalingUrl !== prevUrl) this.discovery.restart();
        else this.discovery.announce();
        if (patch.faceMode === 'strict' && this.vision.active) {
          this.vision.faceVerifier.ensureRecognitionModel().catch(() => {});
        }
        this.notify.notify('Settings saved', 'Changes applied immediately.', 'success');
      } else if (action === 'choose-download-dir') {
        try {
          const handle = await window.showDirectoryPicker({ mode: 'readwrite' });
          this.store.downloadDirHandle = handle;
          this.store.updateSettings({ downloadDirName: handle.name || 'Selected Folder' });
          this.notify.notify('Folder selected', `Incoming files save to "${handle.name}" keeping folder structure.`, 'success');
        } catch (err) {
          if (err.name !== 'AbortError') this.notify.notify('Folder picker error', err.message, 'warning');
        }
      } else if (action === 'run-diagnostics') {
        btn.disabled = true;
        btn.textContent = 'Running…';
        await this.diagnostics.runAll();
        this._renderDrawer();
      }
    });
  }

  _registerPWA() {
    window.addEventListener('beforeinstallprompt', (e) => {
      e.preventDefault();
      this.store.deferredInstallPrompt = e;
      const btn = $('btn-install-pwa');
      btn.style.display = 'inline-flex';
      btn.onclick = async () => {
        if (!this.store.deferredInstallPrompt) return;
        this.store.deferredInstallPrompt.prompt();
        await this.store.deferredInstallPrompt.userChoice;
        this.store.deferredInstallPrompt = null;
        btn.style.display = 'none';
      };
    });

    if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost' || location.hostname === '127.0.0.1')) {
      navigator.serviceWorker.register('./sw.js').catch(() => {});
    }
  }
}

window.addEventListener('DOMContentLoaded', () => {
  const app = new AirGrabApp();
  window.AirGrab = app;
  app.init().catch(err => console.error('AirGrab startup error:', err));
});
