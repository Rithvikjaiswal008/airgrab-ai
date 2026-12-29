'use strict';

/**
 * AirGrab AI — Core Utilities
 * Filename sanitization, duplicate resolution, OS/browser detection, formatting, MIME helpers.
 */

const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

/**
 * Strictly sanitizes a single filename component against path traversal,
 * control characters, Windows reserved names, and excessive length.
 */
export function sanitizeFilename(raw, fallback = 'airgrab-file') {
  if (typeof raw !== 'string') return fallback;
  // Strip any directory prefix first (handles both POSIX / and Windows \ traversal)
  let name = raw.replace(/[\x00-\x1f\x7f]/g, '');
  const segments = name.split(/[\\/]+/).filter(Boolean);
  name = segments.length ? segments[segments.length - 1] : '';

  // Remove remaining forbidden filesystem characters
  name = name.replace(/[:*?"<>|]/g, '_').trim();

  // Strip leading dots/spaces to avoid hidden files or traversal tokens
  name = name.replace(/^[.\s]+/, '').replace(/[.\s]+$/, '');

  if (!name || name === '.' || name === '..') return fallback;

  // Guard Windows reserved device names
  if (WINDOWS_RESERVED.test(name)) {
    name = '_' + name;
  }

  // Enforce safe length while preserving file extension
  const maxLen = 180;
  if (name.length > maxLen) {
    const dot = name.lastIndexOf('.');
    if (dot > 0 && name.length - dot <= 16) {
      const ext = name.slice(dot);
      name = name.slice(0, maxLen - ext.length) + ext;
    } else {
      name = name.slice(0, maxLen);
    }
  }
  return name || fallback;
}

/**
 * Sanitizes a relative folder path (e.g., "docs/2026/report.pdf") into safe segments.
 */
export function sanitizeRelativePath(raw, fallback = 'airgrab-file') {
  if (typeof raw !== 'string' || !raw.trim()) return fallback;
  const parts = raw
    .replace(/\\/g, '/')
    .split('/')
    .map(p => p.trim())
    .filter(p => p && p !== '.' && p !== '..')
    .slice(0, 10) // Limit nesting depth
    .map((p, idx, arr) => sanitizeFilename(p, idx === arr.length - 1 ? fallback : 'folder'));
  return parts.length ? parts.join('/') : fallback;
}

/**
 * Resolves duplicate filenames in a Set/Array by appending " (1)", " (2)", etc.
 */
export function resolveDuplicateName(name, existingNames) {
  const existing = existingNames instanceof Set ? existingNames : new Set(existingNames || []);
  const clean = sanitizeFilename(name);
  if (!existing.has(clean)) return clean;

  const dot = clean.lastIndexOf('.');
  const base = dot > 0 ? clean.slice(0, dot) : clean;
  const ext = dot > 0 ? clean.slice(dot) : '';

  let counter = 1;
  while (counter < 10000) {
    const candidate = `${base} (${counter})${ext}`;
    if (!existing.has(candidate)) return candidate;
    counter++;
  }
  return `${base}-${Date.now()}${ext}`;
}

export function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let val = bytes / 1024;
  let i = 0;
  while (val >= 1024 && i < units.length - 1) {
    val /= 1024;
    i++;
  }
  return `${val >= 100 ? val.toFixed(0) : val >= 10 ? val.toFixed(1) : val.toFixed(2)} ${units[i]}`;
}

export function formatSpeed(bytesPerSec) {
  if (!Number.isFinite(bytesPerSec) || bytesPerSec <= 0) return '0 B/s';
  return `${formatBytes(bytesPerSec)}/s`;
}

export function formatETA(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return '—';
  if (seconds < 1) return '< 1s';
  const s = Math.round(seconds);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const remS = s % 60;
  if (m < 60) return `${m}m ${remS}s`;
  const h = Math.floor(m / 60);
  return `${h}h ${m % 60}m`;
}

export function formatRelativeTime(timestamp) {
  const diff = Math.max(0, Date.now() - Number(timestamp || 0));
  if (diff < 5000) return 'Just now';
  if (diff < 60000) return `${Math.floor(diff / 1000)}s ago`;
  if (diff < 3600000) return `${Math.floor(diff / 60000)}m ago`;
  if (diff < 86400000) return `${Math.floor(diff / 3600000)}h ago`;
  return new Date(timestamp).toLocaleDateString();
}

export function getFileCategory(name = '', mime = '') {
  const ext = (name.includes('.') ? name.split('.').pop() : '').toLowerCase();
  const m = (mime || '').toLowerCase();
  if (m.startsWith('image/') || ['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'bmp', 'heic', 'avif', 'ico'].includes(ext)) return 'image';
  if (m.startsWith('video/') || ['mp4', 'mov', 'webm', 'mkv', 'avi', 'm4v'].includes(ext)) return 'video';
  if (m.startsWith('audio/') || ['mp3', 'wav', 'm4a', 'ogg', 'flac', 'aac', 'opus'].includes(ext)) return 'audio';
  if (m === 'application/pdf' || ext === 'pdf') return 'pdf';
  if (['doc', 'docx', 'odt', 'rtf', 'pages'].includes(ext)) return 'doc';
  if (['xls', 'xlsx', 'ods', 'csv', 'numbers'].includes(ext)) return 'sheet';
  if (['ppt', 'pptx', 'odp', 'key'].includes(ext)) return 'slide';
  if (['zip', 'rar', '7z', 'tar', 'gz', 'bz2', 'xz', 'dmg'].includes(ext)) return 'archive';
  if (m.startsWith('text/') || ['txt', 'md', 'json', 'js', 'ts', 'py', 'rs', 'html', 'css', 'xml', 'yaml', 'yml', 'toml', 'log', 'sh'].includes(ext)) return 'code';
  return 'file';
}

export function detectEnvironment() {
  const ua = typeof navigator !== 'undefined' ? navigator.userAgent || '' : '';
  const platform = typeof navigator !== 'undefined'
    ? (navigator.userAgentData?.platform || navigator.platform || '')
    : '';
  const combined = `${platform} ${ua}`;

  let os = 'Unknown OS';
  let osKey = 'unknown';
  if (/mac|darwin/i.test(combined)) { os = 'macOS'; osKey = 'macos'; }
  else if (/win/i.test(combined)) { os = 'Windows'; osKey = 'windows'; }
  else if (/linux/i.test(combined)) { os = 'Linux'; osKey = 'linux'; }
  else if (/android/i.test(combined)) { os = 'Android'; osKey = 'android'; }
  else if (/iphone|ipad|ipod/i.test(combined)) { os = 'iOS'; osKey = 'ios'; }

  let browser = 'Browser';
  if (/Edg\//.test(ua)) browser = 'Edge';
  else if (/Chrome\//.test(ua)) browser = 'Chrome';
  else if (/Firefox\//.test(ua)) browser = 'Firefox';
  else if (/Safari\//.test(ua)) browser = 'Safari';

  const isTauri = typeof window !== 'undefined' && Boolean(window.__TAURI_INTERNALS__ || window.__TAURI__);
  const runtime = isTauri ? 'Desktop App' : `${browser} Web`;
  const arch = /arm64|aarch64/i.test(combined) ? 'ARM64' : (/x86_64|win64|wow64/i.test(combined) ? 'x64' : '');

  let deviceType = 'Laptop';
  if (/ipad|tablet/i.test(ua) || (osKey === 'android' && !/mobile/i.test(ua))) {
    deviceType = 'Tablet';
  } else if (/iphone|ipod|android.*mobile|mobile/i.test(ua)) {
    deviceType = 'Mobile';
  } else if (osKey === 'linux' && !/chromeos/i.test(ua)) {
    deviceType = 'Desktop';
  }

  return { os, osKey, browser, runtime, isTauri, arch, deviceType };
}

export function generateDefaultDeviceName() {
  const env = detectEnvironment();
  const suffix = randomHex(2).toUpperCase();
  const base = env.os === 'macOS' ? 'Mac' : env.os === 'Windows' ? 'Windows PC' : env.os;
  return `${base} · ${suffix}`;
}

export function randomHex(byteCount = 16) {
  const bytes = new Uint8Array(byteCount);
  if (typeof globalThis.crypto !== 'undefined' && globalThis.crypto.getRandomValues) {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < byteCount; i++) bytes[i] = Math.floor(Math.random() * 256);
  }
  return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
}

export function generateUUID() {
  if (typeof globalThis.crypto !== 'undefined' && typeof globalThis.crypto.randomUUID === 'function') {
    return globalThis.crypto.randomUUID();
  }
  const h = randomHex(16);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-${((parseInt(h[16], 16) & 3) | 8).toString(16)}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

export function escapeHTML(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function debounce(fn, ms = 150) {
  let timer;
  return (...args) => {
    clearTimeout(timer);
    timer = setTimeout(() => fn(...args), ms);
  };
}
