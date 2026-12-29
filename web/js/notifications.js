'use strict';

/**
 * AirGrab AI — Native-style Glass Toast Notifications & OS Notification API
 */

import { getIcon } from './ui/icons.js';
import { escapeHTML } from './utils.js';

const TYPE_META = {
  success: { icon: 'checkCircle', accent: 'var(--accent-mint)', title: 'Verified' },
  error: { icon: 'shieldAlert', accent: 'var(--accent-danger)', title: 'Security Alert' },
  warning: { icon: 'alertTriangle', accent: 'var(--accent-warn)', title: 'Attention' },
  info: { icon: 'info', accent: 'var(--accent-blue)', title: 'AirGrab AI' },
};

export class NotificationCenter {
  constructor(store) {
    this.store = store;
    this.container = null;
    this.log = [];
  }

  mount(el) {
    this.container = el;
  }

  notify(title, message = '', type = 'info', options = {}) {
    const meta = TYPE_META[type] || TYPE_META.info;
    const duration = options.duration ?? (type === 'error' ? 6500 : 4500);
    const entry = {
      id: Date.now() + '-' + Math.random().toString(36).slice(2, 6),
      title,
      message,
      type,
      at: Date.now(),
    };
    this.log.unshift(entry);
    if (this.log.length > 30) this.log.length = 30;

    if (this.container) {
      const card = document.createElement('div');
      card.className = `toast-card toast-${type}`;
      card.setAttribute('role', type === 'error' ? 'alert' : 'status');
      card.innerHTML = `
        <div class="toast-icon" style="color:${meta.accent}">${getIcon(meta.icon, 18)}</div>
        <div class="toast-body">
          <div class="toast-title">${escapeHTML(title)}</div>
          ${message ? `<div class="toast-msg">${escapeHTML(message)}</div>` : ''}
        </div>
        <button class="toast-close" aria-label="Dismiss">${getIcon('x', 14)}</button>
      `;
      const dismiss = () => {
        if (!card.parentElement) return;
        card.classList.add('toast-out');
        setTimeout(() => card.remove(), 220);
      };
      card.querySelector('.toast-close').onclick = dismiss;
      this.container.appendChild(card);

      // Keep at most 4 visible toasts
      while (this.container.children.length > 4) {
        this.container.firstElementChild.remove();
      }
      if (duration > 0) setTimeout(dismiss, duration);
    }

    // Optional native OS notification when tab is unfocused
    if (
      options.native &&
      this.store.settings.desktopNotifications &&
      typeof document !== 'undefined' &&
      document.hidden &&
      typeof Notification !== 'undefined' &&
      Notification.permission === 'granted'
    ) {
      try {
        new Notification(`AirGrab AI — ${title}`, {
          body: message,
          icon: './icons/icon-192.png',
          silent: type === 'info',
        });
      } catch {
        // Ignore OS notification errors
      }
    }
  }

  async requestNativePermission() {
    if (typeof Notification === 'undefined') return 'unsupported';
    if (Notification.permission === 'granted') return 'granted';
    try {
      return await Notification.requestPermission();
    } catch {
      return 'denied';
    }
  }
}
