'use strict';

/**
 * AirGrab AI — Incremental Streaming SHA-256 (FIPS 180-4)
 * Processes arbitrarily large files chunk-by-chunk with O(1) memory overhead.
 * Works identically in browsers, Web Workers, Tauri WebView, Node.js, and JSC.
 */

const K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

export class StreamingSHA256 {
  constructor() {
    this._h = new Uint32Array([
      0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
      0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
    ]);
    this._block = new Uint8Array(64);
    this._blockLen = 0;
    this._totalBytes = 0;
    this._w = new Uint32Array(64);
    this._finalized = false;
  }

  update(input) {
    if (this._finalized) {
      throw new Error('StreamingSHA256: cannot update after digest');
    }
    let data;
    if (input instanceof Uint8Array) {
      data = input;
    } else if (input instanceof ArrayBuffer) {
      data = new Uint8Array(input);
    } else if (ArrayBuffer.isView(input)) {
      data = new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
    } else if (typeof input === 'string') {
      if (typeof TextEncoder !== 'undefined') {
        data = new TextEncoder().encode(input);
      } else {
        const bytes = [];
        for (let i = 0; i < input.length; i++) {
          let c = input.charCodeAt(i);
          if (c < 0x80) bytes.push(c);
          else if (c < 0x800) bytes.push(0xc0 | (c >> 6), 0x80 | (c & 0x3f));
          else bytes.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f));
        }
        data = new Uint8Array(bytes);
      }
    } else {
      throw new TypeError('StreamingSHA256: unsupported input type');
    }

    let offset = 0;
    const len = data.length;
    this._totalBytes += len;

    while (offset < len) {
      const space = 64 - this._blockLen;
      const take = Math.min(space, len - offset);
      this._block.set(data.subarray(offset, offset + take), this._blockLen);
      this._blockLen += take;
      offset += take;
      if (this._blockLen === 64) {
        this._compress(this._block);
        this._blockLen = 0;
      }
    }
    return this;
  }

  _compress(block) {
    const w = this._w;
    for (let i = 0; i < 16; i++) {
      const j = i * 4;
      w[i] = ((block[j] << 24) | (block[j + 1] << 16) | (block[j + 2] << 8) | block[j + 3]) >>> 0;
    }
    for (let i = 16; i < 64; i++) {
      const s0 = ((w[i - 15] >>> 7) | (w[i - 15] << 25)) ^ ((w[i - 15] >>> 18) | (w[i - 15] << 14)) ^ (w[i - 15] >>> 3);
      const s1 = ((w[i - 2] >>> 17) | (w[i - 2] << 15)) ^ ((w[i - 2] >>> 19) | (w[i - 2] << 13)) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }

    let a = this._h[0], b = this._h[1], c = this._h[2], d = this._h[3];
    let e = this._h[4], f = this._h[5], g = this._h[6], h = this._h[7];

    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + K[i] + w[i]) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;

      h = g; g = f; f = e; e = (d + temp1) >>> 0;
      d = c; c = b; b = a; a = (temp1 + temp2) >>> 0;
    }

    this._h[0] = (this._h[0] + a) >>> 0;
    this._h[1] = (this._h[1] + b) >>> 0;
    this._h[2] = (this._h[2] + c) >>> 0;
    this._h[3] = (this._h[3] + d) >>> 0;
    this._h[4] = (this._h[4] + e) >>> 0;
    this._h[5] = (this._h[5] + f) >>> 0;
    this._h[6] = (this._h[6] + g) >>> 0;
    this._h[7] = (this._h[7] + h) >>> 0;
  }

  digest() {
    if (!this._finalized) {
      this._finalized = true;
      const totalBits = this._totalBytes * 8;
      const highBits = Math.floor(totalBits / 0x100000000) >>> 0;
      const lowBits = totalBits >>> 0;

      this._block[this._blockLen++] = 0x80;
      if (this._blockLen > 56) {
        this._block.fill(0, this._blockLen, 64);
        this._compress(this._block);
        this._blockLen = 0;
      }
      this._block.fill(0, this._blockLen, 56);
      this._block[56] = (highBits >>> 24) & 0xff;
      this._block[57] = (highBits >>> 16) & 0xff;
      this._block[58] = (highBits >>> 8) & 0xff;
      this._block[59] = highBits & 0xff;
      this._block[60] = (lowBits >>> 24) & 0xff;
      this._block[61] = (lowBits >>> 16) & 0xff;
      this._block[62] = (lowBits >>> 8) & 0xff;
      this._block[63] = lowBits & 0xff;
      this._compress(this._block);
    }

    const out = new Uint8Array(32);
    for (let i = 0; i < 8; i++) {
      out[i * 4] = (this._h[i] >>> 24) & 0xff;
      out[i * 4 + 1] = (this._h[i] >>> 16) & 0xff;
      out[i * 4 + 2] = (this._h[i] >>> 8) & 0xff;
      out[i * 4 + 3] = this._h[i] & 0xff;
    }
    return out;
  }

  digestHex() {
    const bytes = this.digest();
    let hex = '';
    for (let i = 0; i < bytes.length; i++) {
      hex += bytes[i].toString(16).padStart(2, '0');
    }
    return hex;
  }
}

/**
 * Computes SHA-256 hex digest of a Blob/File using chunked streaming reads
 * so large files never blow up browser memory.
 */
export async function sha256FileStream(blob, onProgress = null, chunkSize = 2 * 1024 * 1024) {
  const hasher = new StreamingSHA256();
  const total = blob.size;
  let offset = 0;
  while (offset < total) {
    const end = Math.min(total, offset + chunkSize);
    const buf = await blob.slice(offset, end).arrayBuffer();
    hasher.update(buf);
    offset = end;
    if (onProgress) onProgress(offset, total);
    // Yield briefly to keep UI responsive during large file hashing
    if (offset < total) await new Promise(r => setTimeout(r, 0));
  }
  return hasher.digestHex();
}

export async function sha256BytesHex(data) {
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  if (typeof globalThis.crypto !== 'undefined' && globalThis.crypto.subtle) {
    try {
      const d = await globalThis.crypto.subtle.digest('SHA-256', bytes);
      return Array.from(new Uint8Array(d), b => b.toString(16).padStart(2, '0')).join('');
    } catch {
      // Fallback to pure JS
    }
  }
  return new StreamingSHA256().update(bytes).digestHex();
}

export function sha256StringSync(str) {
  return new StreamingSHA256().update(str).digestHex();
}
