'use strict';

/**
 * AirGrab AI — Main Application Bootstrapper & Event Controller
 * Wires Store, Notifications, Discovery, TransferEngine, VisionManager, Diagnostics,
 * PWA Install/Update lifecycle, and all 10 dashboard views.
 */

import { AppStore, DEFAULT_SETTINGS } from './state.js';
import { NotificationCenter } from './notifications.js';
import { DiscoveryManager } from './discovery.js';
import { TransferEngine } from './transfer.js';
import { VisionManager } from './vision/vision-manager.js';
import { DiagnosticsRunner } from './diagnostics.js';
import { getIcon } from './ui/icons.js';
import {
  NAV_ITEMS,
  renderDashboard,
  renderSendView,
  renderReceiveView,
  renderDevicesView,
  renderVisionInfoView,
  renderHistoryView,
  renderDiagnosticsView,
  renderSettingsView,
  renderHelpView,
  renderAboutView,
  renderSelectedFiles,
} from './ui/views.js';
import { escapeHTML, formatBytes, generateUUID, sanitizeRelativePath } from './utils.js';

const $ = (id) => document.getElementById(id);

class AirGrabApp {
  constructor() {
    this.store = new AppStore();
    this.notify = new NotificationCenter(this.store);
    this.discovery = new DiscoveryManager(this.store, {
      onSignal: (msg) => this.transfer.handleSignal(msg),
      onDevicesChanged: (list) => this._handleDevicesChanged(list),
      onStatusChange: () => this._updateTopbarPills(),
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
    this._lastRenderView = null;
    this._pointerThrottle = 0;
  }

  async init() {
    this.notify.mount($('toast-container'));
    this._applyTheme(this.store.settings.theme);
    this._buildSidebar();
    this._bindGlobalEvents();
    this._registerPWA();

    // Attach persistent camera elements once
    this.vision.attachElements($('vision-video'), $('vision-canvas'));
    this.vision.onPointerGesture = (pointer, gesture) => this._handlePointerSelect(pointer, gesture);

    // Self device metadata
    $('self-device-name').textContent = this.store.device.name;
    $('self-device-os').textContent = `${this.store.device.os} · ${this.store.device.runtime}`;

    // Store reactivity
    this.store.subscribe((topic) => this._onStateChange(topic));

    // Start crypto identity + automatic nearby discovery
    await this.transfer.init();
    this.discovery.start();

    this._updateTopbarPills();
    this.switchView('dashboard');

    // Update countdown timer display for grabbed/waiting-release sessions
    setInterval(() => this._updateTransferBanner(), 500);
  }

  _applyTheme(theme) {
    document.documentElement.setAttribute('data-theme', theme === 'light' ? 'light' : 'dark');
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', theme === 'light' ? '#eef3fa' : '#060b14');
  }

  _buildSidebar() {
    const nav = $('sidebar-nav');
    nav.innerHTML = NAV_ITEMS.map(group => `
      <div class="nav-label">${escapeHTML(group.group)}</div>
      ${group.items.map(item => `
        <button class="nav-item" data-nav="${item.id}">
          ${getIcon(item.icon, 17)}
          <span>${escapeHTML(item.label)}</span>
          ${item.id === 'devices' ? '<span class="nav-badge" id="badge-devices" style="display:none">0</span>' : ''}
          ${item.id === 'receive' ? '<span class="nav-badge" id="badge-received" style="display:none">0</span>' : ''}
        </button>
      `).join('')}
    `).join('');
  }

  switchView(viewId) {
    const valid = NAV_ITEMS.flatMap(g => g.items.map(i => i.id));
    if (!valid.includes(viewId)) viewId = 'dashboard';
    this.store.view = viewId;

    // Update sidebar active highlight
    document.querySelectorAll('.nav-item').forEach(el => {
      el.classList.toggle('active', el.dataset.nav === viewId);
    });
    const meta = NAV_ITEMS.flatMap(g => g.items).find(i => i.id === viewId);
    $('topbar-title').textContent = meta?.label || 'AirGrab AI';

    // Show/hide view panels
    document.querySelectorAll('.view-panel').forEach(el => {
      el.classList.toggle('active', el.id === `view-${viewId}`);
    });

    // Show persistent live camera panel on AI Vision (full) & Dashboard (compact when active)
    const dock = $('vision-persistent-slot');
    if (viewId === 'vision') {
      dock.style.display = 'block';
      dock.classList.remove('compact');
    } else if (viewId === 'dashboard' && this.vision.active) {
      dock.style.display = 'block';
      dock.classList.add('compact');
    } else {
      dock.style.display = 'none';
    }

    // Close mobile sidebar
    $('sidebar').classList.remove('open');
    $('sidebar-backdrop').classList.remove('open');

    this._renderView(viewId);
  }

  _renderView(viewId) {
    const el = $(`view-${viewId}`);
    if (!el) return;
    switch (viewId) {
      case 'dashboard': el.innerHTML = renderDashboard(this.store); break;
      case 'send':
        el.innerHTML = renderSendView(this.store);
        this._bindDropzone();
        break;
      case 'receive': el.innerHTML = renderReceiveView(this.store); break;
      case 'devices': el.innerHTML = renderDevicesView(this.store); break;
      case 'vision': el.innerHTML = renderVisionInfoView(this.store); break;
      case 'history': el.innerHTML = renderHistoryView(this.store); break;
      case 'diagnostics': el.innerHTML = renderDiagnosticsView(this.store); break;
      case 'settings': el.innerHTML = renderSettingsView(this.store); this._bindSettingsLiveLabels(); break;
      case 'help': el.innerHTML = renderHelpView(); break;
      case 'about': el.innerHTML = renderAboutView(this.store); break;
    }
    this._lastRenderView = viewId;
  }

  _onStateChange(topic) {
    this._updateTopbarPills();
    this._updateVisionHUD();
    this._updateSASBanner();
    this._updateTransferBanner();
    this._updateBadges();

    if (topic === 'settings') {
      $('self-device-name').textContent = this.store.device.name;
      this.vision.handTracker.configure();
    }

    const v = this.store.view;
    if (topic === 'vision') {
      // Avoid thrashing full DOM on every animation frame — update HUD + Vision telemetry only
      if (v === 'vision') this._renderView('vision');
      else if (v === 'dashboard') {
        const dock = $('vision-persistent-slot');
        if (this.vision.active) { dock.style.display = 'block'; dock.classList.add('compact'); }
      }
      return;
    }

    if (topic === 'files' && v === 'send') {
      const box = $('selected-files-list');
      if (box) box.innerHTML = renderSelectedFiles(this.store);
      return;
    }

    if (['devices', 'connection', 'discovery', 'transfer', 'history', 'trusted', 'received', 'diagnostics', 'files'].includes(topic)) {
      if (v !== 'settings') this._renderView(v);
    }
  }

  _updateBadges() {
    const devBadge = $('badge-devices');
    if (devBadge) {
      devBadge.textContent = String(this.store.nearbyDevices.length);
      devBadge.style.display = this.store.nearbyDevices.length > 0 ? 'inline-block' : 'none';
    }
    const recBadge = $('badge-received');
    if (recBadge) {
      recBadge.textContent = String(this.store.receivedFiles.length);
      recBadge.style.display = this.store.receivedFiles.length > 0 ? 'inline-block' : 'none';
    }
  }

  _updateTopbarPills() {
    const netPill = $('pill-network');
    netPill.className = `pill ${this.store.networkOnline ? 'pill-mint' : 'pill-danger'}`;
    netPill.innerHTML = `<span class="dot ${this.store.networkOnline ? 'online' : 'danger'}"></span> ${this.store.networkOnline ? 'Online' : 'Offline'}`;

    const ds = this.store.discoveryStatus;
    const discPill = $('pill-discovery');
    discPill.className = `pill ${ds.connected ? 'pill-blue' : 'pill-warn'}`;
    discPill.innerHTML = `<span class="dot ${ds.connected ? 'online' : 'warn'}"></span> ${this.store.nearbyDevices.length} Nearby`;

    const camPill = $('pill-camera');
    camPill.className = `pill ${this.vision.active ? 'pill-mint' : ''}`;
    camPill.innerHTML = `<span class="dot ${this.vision.active ? 'online pulse' : ''}"></span> ${this.vision.active ? `AI Live · ${this.store.vision.fps} FPS` : 'Camera Off'}`;
  }

  _updateVisionHUD() {
    const v = this.store.vision;
    $('vision-empty').style.display = v.active ? 'none' : 'flex';
    $('btn-cam-start').disabled = v.active || v.loading;
    $('btn-cam-stop').disabled = !v.active && !v.loading;
    $('btn-manual-grab').disabled = !v.active || !this.store.selectedFiles.length || this.store.connectionState !== 'trusted';
    $('btn-manual-release').disabled = !v.active || !this.transfer.incoming;

    $('vision-fps-pill').textContent = v.active ? `${v.fps} FPS` : '0 FPS';
    $('vision-res-pill').textContent = v.resolution || '—';
    $('hud-gesture').textContent = v.active ? `${v.displayGesture} (${v.gestureConfidence}%)` : 'No hand';
    $('hud-face').textContent = v.active ? v.faceStatus : 'Face idle';
    $('hud-hand-conf').textContent = v.active ? `Hand: ${v.handedness} · Stability ${Math.round((v.holdProgress || 0) * 100)}%` : 'Confidence: —';
    $('hud-light').style.display = v.active && v.lowLight ? 'inline-flex' : 'none';

    const live = $('liveness-banner');
    live.style.display = v.livenessActive ? 'block' : 'none';
    if (v.livenessActive) {
      $('liveness-text').textContent = v.livenessInstruction || 'Look at camera…';
      $('liveness-bar').style.width = `${Math.round((v.livenessProgress || 0) * 100)}%`;
    }

    // Populate camera selector dropdown when cameras are enumerated
    const sel = $('camera-select');
    if (sel && this.vision.cameras.length > 0 && sel.options.length !== this.vision.cameras.length + 1) {
      const current = this.store.settings.cameraDeviceId;
      sel.innerHTML = `<option value="">Default camera</option>` + this.vision.cameras.map((c, idx) =>
        `<option value="${escapeHTML(c.deviceId)}" ${c.deviceId === current ? 'selected' : ''}>${escapeHTML(c.label || `Camera ${idx + 1}`)}</option>`
      ).join('');
    }
  }

  _updateSASBanner() {
    const slot = $('sas-banner-slot');
    if (this.store.connectionState === 'awaiting-approval' && this.transfer.remotePeer) {
      slot.innerHTML = `
        <div class="sas-box">
          <div>
            <div style="font-size:12px;text-transform:uppercase;letter-spacing:.08em;color:var(--accent-blue);font-weight:700">One-Time Device Verification</div>
            <div style="font-size:15px;font-weight:650;margin-top:2px">Confirm code matches on <b>${escapeHTML(this.transfer.remotePeer.name)}</b></div>
          </div>
          <div class="sas-code">${escapeHTML(this.store.connectionSAS || '------')}</div>
          <div class="row">
            <button class="btn btn-mint btn-sm" data-action="trust-peer">Trust This Device</button>
            <button class="btn btn-danger btn-sm" data-action="disconnect-peer">Reject</button>
          </div>
        </div>
      `;
    } else {
      slot.innerHTML = '';
    }
  }

  _updateTransferBanner() {
    const slot = $('transfer-banner-slot');
    const t = this.store.transfer;
    if (t.phase === 'grabbed' || t.phase === 'waiting-release') {
      const remSec = t.expiresAt ? Math.max(0, Math.ceil((t.expiresAt - Date.now()) / 1000)) : 0;
      slot.innerHTML = `
        <div class="grab-banner">
          <div style="font-size:28px">${t.phase === 'grabbed' ? '✊' : '🖐️'}</div>
          <div style="flex:1;min-width:0">
            <div style="font-weight:700;font-size:14.5px">${t.phase === 'grabbed' ? 'File Grabbed — Carrying Session Active' : 'Incoming AirGrab File Ready'}</div>
            <div style="font-size:12.5px;color:var(--text-muted)">${escapeHTML(t.message)} · Expires in <b>${remSec}s</b></div>
          </div>
          ${t.phase === 'waiting-release' ? '<button class="btn btn-primary btn-sm" data-action="accept-incoming">Accept</button><button class="btn btn-mint btn-sm" data-action="manual-release">Verify &amp; Receive</button>' : ''}
          <button class="btn btn-danger btn-sm" data-action="${t.phase === 'waiting-release' ? 'reject-incoming' : 'cancel-transfer'}">${t.phase === 'waiting-release' ? 'Reject' : 'Cancel'}</button>
        </div>
      `;
    } else {
      slot.innerHTML = '';
    }
  }

  _handleDevicesChanged(list) {
    // Auto-connect to a single trusted device if idle and setting enabled
    if (
      this.store.settings.autoConnectTrusted &&
      this.store.connectionState === 'idle' &&
      list.length > 0
    ) {
      const trustedOnline = list.find(d => this.store.isTrusted(d.id, d.fingerprint));
      if (trustedOnline) {
        this.transfer.connectToDevice(trustedOnline);
      }
    }
  }

  _handlePointerSelect(pointer, gesture) {
    if (!this.store.selectedFiles.length) return;
    const now = Date.now();
    if (now - this._pointerThrottle < 450) return;
    this._pointerThrottle = now;
    // Map normalized vertical pointer coordinate to focused file index
    const idx = Math.max(0, Math.min(this.store.selectedFiles.length - 1, Math.floor(pointer.y * this.store.selectedFiles.length)));
    if (idx !== this.store.focusedFileIndex) {
      this.store.focusedFileIndex = idx;
      if (this.store.view === 'send') {
        const box = $('selected-files-list');
        if (box) box.innerHTML = renderSelectedFiles(this.store);
      }
      if (gesture === 'Pinch') {
        this.notify.notify('Item selected', this.store.selectedFiles[idx].name, 'info', { duration: 1800 });
      }
    }
  }

  // ==================== FILE SELECTION & FOLDERS ====================

  _addFiles(fileList) {
    if (!fileList || !fileList.length) return;
    if (this.transfer.outgoing || this.transfer.incoming || this.transfer.receiving) {
      return this.notify.notify('Transfer in progress', 'Finish or cancel the active transfer before changing files.', 'warning');
    }
    let added = 0;
    for (const file of fileList) {
      if (!file || file.size === 0) continue;
      const rel = sanitizeRelativePath(file.webkitRelativePath || file.name);
      const entry = {
        id: generateUUID(),
        file,
        name: file.name,
        relativePath: rel,
        size: file.size,
        type: file.type || '',
        previewUrl: file.type?.startsWith('image/') && file.size < 15 * 1024 * 1024 ? URL.createObjectURL(file) : null,
      };
      this.store.selectedFiles.push(entry);
      added++;
    }
    if (added > 0) {
      this.store.emit('files');
      const total = this.store.selectedFiles.reduce((s, f) => s + f.size, 0);
      this.notify.notify('Files ready', `Added ${added} item(s) (${formatBytes(total)} total). Close your fist to grab.`, 'success', { duration: 3000 });
    }
  }

  async _handleDropItems(dataTransfer) {
    if (dataTransfer.items && dataTransfer.items.length) {
      const files = [];
      const walkEntry = async (entry, prefix = '') => {
        if (entry.isFile) {
          const f = await new Promise((res, rej) => entry.file(res, rej));
          if (prefix) Object.defineProperty(f, 'webkitRelativePath', { value: `${prefix}/${f.name}` });
          files.push(f);
        } else if (entry.isDirectory) {
          const reader = entry.createReader();
          let batch;
          do {
            batch = await new Promise((res, rej) => reader.readEntries(res, rej));
            for (const child of batch) await walkEntry(child, prefix ? `${prefix}/${entry.name}` : entry.name);
          } while (batch && batch.length > 0);
        }
      };

      let usedEntries = false;
      for (const item of dataTransfer.items) {
        const entry = item.webkitGetAsEntry?.();
        if (entry) {
          usedEntries = true;
          try { await walkEntry(entry); } catch {}
        }
      }
      if (usedEntries && files.length) {
        this._addFiles(files);
        return;
      }
    }
    this._addFiles(dataTransfer.files);
  }

  _bindDropzone() {
    const dz = $('dropzone');
    if (!dz) return;
    dz.ondragover = (e) => { e.preventDefault(); dz.classList.add('dragover'); };
    dz.ondragleave = () => dz.classList.remove('dragover');
    dz.ondrop = (e) => {
      e.preventDefault();
      dz.classList.remove('dragover');
      this._handleDropItems(e.dataTransfer);
    };
    dz.onclick = (e) => {
      if (e.target.closest('button')) return;
      $('input-files').click();
    };
    dz.onkeydown = (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        $('input-files').click();
      }
    };
  }

  _bindSettingsLiveLabels() {
    const bind = (id, lblId, fmt) => {
      const inp = $(id); const lbl = $(lblId);
      if (inp && lbl) inp.oninput = () => { lbl.textContent = fmt(inp.value); };
    };
    bind('set-sensitivity', 'lbl-sens', v => Number(v).toFixed(2));
    bind('set-hold', 'lbl-hold', v => `${v}ms`);
    bind('set-threshold', 'lbl-thresh', v => Number(v).toFixed(2));
    bind('set-expiry', 'lbl-expiry', v => `${v}s`);
  }

  _saveSettingsFromForm() {
    const prevUrl = this.store.settings.signalingUrl;
    const prevWs = this.store.settings.workspace;
    const patch = {
      deviceName: $('set-device-name')?.value?.trim() || this.store.device.name,
      workspace: $('set-workspace')?.value?.trim() || 'local-default',
      signalingUrl: $('set-signaling-url')?.value?.trim() || '',
      turnUrl: $('set-turn-url')?.value?.trim() || '',
      turnUser: $('set-turn-user')?.value?.trim() || '',
      turnCredential: $('set-turn-cred')?.value || '',
      autoConnectTrusted: Boolean($('set-auto-trust')?.checked),
      gestureSensitivity: Number($('set-sensitivity')?.value || 1.0),
      gestureHoldMs: Number($('set-hold')?.value || 750),
      faceMode: $('set-face-mode')?.value === 'strict' ? 'strict' : 'any',
      faceThreshold: Number($('set-threshold')?.value || 0.58),
      sessionExpirySec: Number($('set-expiry')?.value || 60),
      preferredResolution: $('set-resolution')?.value || 'auto',
      biometricConsent: Boolean($('set-consent')?.checked),
      requireLiveness: Boolean($('set-liveness')?.checked),
      desktopNotifications: Boolean($('set-desktop-notif')?.checked),
    };
    this.store.updateSettings(patch);
    if (patch.signalingUrl !== prevUrl || patch.workspace !== prevWs) {
      this.discovery.restart();
    } else {
      this.discovery.announce();
    }
    this.notify.notify('Settings saved', 'Updated preferences applied immediately.', 'success');
  }

  // ==================== GLOBAL EVENT DELEGATION ====================

  _bindGlobalEvents() {
    window.addEventListener('online', () => { this.store.networkOnline = true; this.discovery.restart(); this._updateTopbarPills(); });
    window.addEventListener('offline', () => { this.store.networkOnline = false; this._updateTopbarPills(); });

    $('theme-toggle').onclick = () => {
      const next = this.store.settings.theme === 'light' ? 'dark' : 'light';
      this.store.updateSettings({ theme: next });
      this._applyTheme(next);
    };

    $('mobile-menu-btn').onclick = () => {
      $('sidebar').classList.toggle('open');
      $('sidebar-backdrop').classList.toggle('open');
    };
    $('sidebar-backdrop').onclick = () => {
      $('sidebar').classList.remove('open');
      $('sidebar-backdrop').classList.remove('open');
    };

    $('input-files').onchange = (e) => { this._addFiles(e.target.files); e.target.value = ''; };
    $('input-folder').onchange = (e) => { this._addFiles(e.target.files); e.target.value = ''; };

    $('btn-cam-start').onclick = () => {
      this.vision.start().then(() => {
        if (this.store.view === 'dashboard') {
          $('vision-persistent-slot').style.display = 'block';
          $('vision-persistent-slot').classList.add('compact');
        }
      });
    };
    $('btn-cam-stop').onclick = () => {
      this.vision.stop();
      if (this.store.view === 'dashboard') $('vision-persistent-slot').style.display = 'none';
    };
    $('camera-select').onchange = (e) => {
      this.store.updateSettings({ cameraDeviceId: e.target.value });
      if (this.vision.active) { this.vision.stop(); this.vision.start(); }
    };
    $('mirror-toggle').onchange = (e) => {
      this.store.updateSettings({ mirrorPreview: e.target.checked });
      $('vision-stage').classList.toggle('mirrored', e.target.checked);
    };
    $('btn-manual-grab').onclick = () => this.vision.manualGrabVerify();
    $('btn-manual-release').onclick = () => this.vision.manualReleaseVerify();

    document.addEventListener('change', async (e) => {
      if (e.target.matches('[data-action-select="face-mode"]')) {
        const mode = e.target.value === 'strict' ? 'strict' : 'any';
        this.store.updateSettings({ faceMode: mode });
        this.notify.notify(
          'Verification mode updated',
          mode === 'any'
            ? 'Any Face mode active — any visible face can grab & receive with hand gestures.'
            : 'Strict Same-Person Match active — loading recognition model…',
          'info'
        );
        if (mode === 'strict' && this.vision.active) {
          this.vision.faceVerifier.ensureRecognitionModel().catch(err => {
            this.notify.notify('Recognition model error', err.message, 'error');
          });
        }
      }
    });

    // Delegated click handler for all dynamic view actions
    document.addEventListener('click', async (e) => {
      const navBtn = e.target.closest('[data-nav]');
      if (navBtn) {
        this.switchView(navBtn.dataset.nav);
        return;
      }
      const actBtn = e.target.closest('[data-action]');
      if (!actBtn) return;
      const action = actBtn.dataset.action;

      if (action === 'connect-peer') {
        const dev = this.store.nearbyDevices.find(d => d.id === actBtn.dataset.peerId);
        if (dev) this.transfer.connectToDevice(dev);
      } else if (action === 'disconnect-peer') {
        this.transfer.disconnect(true);
      } else if (action === 'trust-peer') {
        this.transfer.trustCurrentPeer();
      } else if (action === 'untrust-device') {
        this.store.removeTrustedDevice(actBtn.dataset.peerId);
        this.notify.notify('Device removed', 'Removed from trusted devices list.', 'info');
      } else if (action === 'rescan') {
        this.discovery.announce();
        if (!this.discovery.wsConnected && !this.discovery.mqttConnected) this.discovery.restart();
        this.notify.notify('Scanning…', 'Broadcasted presence to nearby compatible devices.', 'info', { duration: 2200 });
      } else if (action === 'apply-room') {
        const room = ($('quick-workspace')?.value || '').trim() || 'local-default';
        this.store.updateSettings({ workspace: room });
        this.discovery.restart();
        this.notify.notify('Room updated', `Discovering devices in room "${room}".`, 'success');
      } else if (action === 'grant-consent') {
        this.store.updateSettings({ biometricConsent: true });
        this.notify.notify('Consent enabled', 'You can revoke this anytime in Settings.', 'success');
        this._renderView(this.store.view);
      } else if (action === 'pick-files') {
        $('input-files').click();
      } else if (action === 'pick-folder') {
        $('input-folder').click();
      } else if (action === 'clear-files') {
        this.store.selectedFiles.forEach(f => { if (f.previewUrl) URL.revokeObjectURL(f.previewUrl); });
        this.store.selectedFiles = [];
        this.store.emit('files');
      } else if (action === 'remove-file') {
        const idx = this.store.selectedFiles.findIndex(f => f.id === actBtn.dataset.fileId);
        if (idx >= 0) {
          const [rem] = this.store.selectedFiles.splice(idx, 1);
          if (rem?.previewUrl) URL.revokeObjectURL(rem.previewUrl);
          this.store.emit('files');
        }
      } else if (action === 'remove-received') {
        const idx = this.store.receivedFiles.findIndex(f => f.id === actBtn.dataset.recId);
        if (idx >= 0) {
          const [rem] = this.store.receivedFiles.splice(idx, 1);
          if (rem?.url) URL.revokeObjectURL(rem.url);
          this.store.emit('received');
        }
      } else if (action === 'choose-download-dir') {
        try {
          const handle = await window.showDirectoryPicker({ mode: 'readwrite' });
          this.store.downloadDirHandle = handle;
          this.store.updateSettings({ downloadDirName: handle.name || 'Selected Folder' });
          this.notify.notify('Download folder set', `Incoming files will stream directly to "${handle.name}".`, 'success');
        } catch (err) {
          if (err.name !== 'AbortError') this.notify.notify('Folder picker error', err.message, 'warning');
        }
      } else if (action === 'direct-send') {
        try {
          await this.transfer.grabAndOffer(null, this.store.selectedFiles, 'direct');
        } catch (err) {
          this.notify.notify('Send failed', err.message, 'error');
        }
      } else if (action === 'accept-incoming') {
        if (this.vision.active && this.vision.faceVerifier.ready && this.transfer.incoming?.mode === 'strict') {
          await this.vision.manualReleaseVerify();
        } else {
          await this.transfer.verifyAndAccept(null, true);
        }
      } else if (action === 'reject-incoming') {
        this.transfer.rejectIncoming();
      } else if (action === 'manual-grab') {
        this.switchView('vision');
        if (!this.vision.active && !this.store.vision.loading) {
          await this.vision.start();
        }
        if (this.vision.active) this.vision.manualGrabVerify();
      } else if (action === 'manual-release') {
        this.switchView('vision');
        if (!this.vision.active && !this.store.vision.loading) {
          await this.vision.start();
        }
        if (this.vision.active) this.vision.manualReleaseVerify();
      } else if (action === 'pause-transfer') {
        this.transfer.pause();
      } else if (action === 'resume-transfer') {
        this.transfer.resume();
      } else if (action === 'cancel-transfer') {
        this.transfer.cancel();
      } else if (action === 'clear-history') {
        this.store.clearHistory();
        this.notify.notify('History cleared', 'All transfer logs removed.', 'info');
      } else if (action === 'run-diagnostics') {
        actBtn.disabled = true;
        actBtn.textContent = 'Running tests…';
        await this.diagnostics.runAll();
        this._renderView('diagnostics');
        this.notify.notify('Diagnostics complete', 'Review detailed PASS/FAIL/WARNING results.', 'info');
      } else if (action === 'save-settings') {
        this._saveSettingsFromForm();
      } else if (action === 'request-notif') {
        const perm = await this.notify.requestNativePermission();
        this.notify.notify('OS Notification status', `Permission: ${perm}`, perm === 'granted' ? 'success' : 'warning');
      } else if (action === 'reset-settings') {
        this.store.updateSettings({ ...DEFAULT_SETTINGS, deviceName: this.store.device.name });
        this._applyTheme(this.store.settings.theme);
        this._renderView('settings');
        this.notify.notify('Settings reset', 'Default values restored.', 'info');
      }
    });
  }

  // ==================== PWA INSTALL & UPDATE LIFECYCLE ====================

  _registerPWA() {
    window.addEventListener('beforeinstallprompt', (e) => {
      e.preventDefault();
      this.store.deferredInstallPrompt = e;
      const btn = $('install-pwa-btn');
      btn.style.display = 'inline-flex';
      btn.onclick = async () => {
        if (!this.store.deferredInstallPrompt) return;
        this.store.deferredInstallPrompt.prompt();
        const choice = await this.store.deferredInstallPrompt.userChoice;
        if (choice?.outcome === 'accepted') {
          this.notify.notify('Installing AirGrab AI', 'App added to your device.', 'success');
        }
        this.store.deferredInstallPrompt = null;
        btn.style.display = 'none';
      };
    });

    if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost' || location.hostname === '127.0.0.1')) {
      navigator.serviceWorker.register('./sw.js').then((reg) => {
        reg.addEventListener('updatefound', () => {
          const nw = reg.installing;
          if (!nw) return;
          nw.addEventListener('statechange', () => {
            if (nw.state === 'installed' && navigator.serviceWorker.controller) {
              const btn = $('update-pwa-btn');
              btn.style.display = 'inline-flex';
              btn.onclick = () => {
                nw.postMessage({ type: 'SKIP_WAITING' });
                location.reload();
              };
              this.notify.notify('Update available', 'Click Reload in the sidebar for the latest AirGrab AI.', 'info');
            }
          });
        });
      }).catch(() => {});
    }
  }
}

window.addEventListener('DOMContentLoaded', () => {
  const app = new AirGrabApp();
  window.AirGrab = app;
  app.init().catch(err => console.error('AirGrab startup error:', err));
});
