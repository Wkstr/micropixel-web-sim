// SPDX-License-Identifier: Apache-2.0
// Minimal zero-dependency Node.js PNG encoder (RGBA -> PNG) and decoder (PNG -> BGRA8888)
// built purely on node:zlib so headless CI requires zero native C++ image addons.

import { deflateSync, inflateSync } from "node:zlib";

const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  CRC_TABLE[n] = c >>> 0;
}

function crc32(buf: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, data.length, false);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  const crc = crc32(out.subarray(4, 8 + data.length));
  dv.setUint32(8 + data.length, crc, false);
  return out;
}

export function encodeRgbaToPng(rgba: Uint8Array, width: number, height: number): Uint8Array {
  const stride = width * 4;
  const raw = new Uint8Array((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0; // filter None
    raw.set(rgba.subarray(y * stride, (y + 1) * stride), y * (stride + 1) + 1);
  }
  const idat = deflateSync(raw, { level: 6 });

  const ihdr = new Uint8Array(13);
  const dv = new DataView(ihdr.buffer);
  dv.setUint32(0, width, false);
  dv.setUint32(4, height, false);
  ihdr[8] = 8; // 8-bit
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const sig = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
  const cIhdr = pngChunk("IHDR", ihdr);
  const cIdat = pngChunk("IDAT", idat);
  const cIend = pngChunk("IEND", new Uint8Array(0));

  const out = new Uint8Array(sig.length + cIhdr.length + cIdat.length + cIend.length);
  let o = 0;
  for (const part of [sig, cIhdr, cIdat, cIend]) {
    out.set(part, o);
    o += part.length;
  }
  return out;
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

/** Decode standard non-interlaced 8-bit RGB/RGBA/Grayscale/Indexed PNG to BGRA8888. */
export function decodePngToBgra(bytes: Uint8Array): { width: number; height: number; bgra: Uint8Array } | null {
  if (bytes.length < 33 || bytes[0] !== 137 || bytes[1] !== 80 || bytes[2] !== 78 || bytes[3] !== 71) {
    return null;
  }
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let pos = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let palette: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  const idatChunks: Uint8Array[] = [];

  while (pos + 12 <= bytes.length) {
    const len = dv.getUint32(pos, false);
    const type = String.fromCharCode(bytes[pos + 4], bytes[pos + 5], bytes[pos + 6], bytes[pos + 7]);
    const data = bytes.subarray(pos + 8, pos + 8 + len);
    pos += 12 + len;
    if (type === "IHDR") {
      const idv = new DataView(data.buffer, data.byteOffset, data.byteLength);
      width = idv.getUint32(0, false);
      height = idv.getUint32(4, false);
      bitDepth = data[8];
      colorType = data[9];
      if (bitDepth !== 8 || data[12] !== 0) return null;
    } else if (type === "PLTE") {
      palette = data;
    } else if (type === "tRNS") {
      trns = data;
    } else if (type === "IDAT") {
      idatChunks.push(data);
    } else if (type === "IEND") {
      break;
    }
  }
  if (width === 0 || height === 0 || idatChunks.length === 0) return null;

  const totalIdat = idatChunks.reduce((acc, c) => acc + c.length, 0);
  const merged = new Uint8Array(totalIdat);
  let off = 0;
  for (const c of idatChunks) {
    merged.set(c, off);
    off += c.length;
  }
  const inflated = inflateSync(merged);
  const bpp = colorType === 6 ? 4 : colorType === 2 ? 3 : colorType === 4 ? 2 : 1;
  const rowBytes = width * bpp;
  const prev = new Uint8Array(rowBytes);
  const curr = new Uint8Array(rowBytes);
  const bgra = new Uint8Array(width * height * 4);

  let inPos = 0;
  for (let y = 0; y < height; y++) {
    const filter = inflated[inPos++];
    for (let i = 0; i < rowBytes; i++) {
      const x = inflated[inPos++];
      const a = i >= bpp ? curr[i - bpp] : 0;
      const b = prev[i];
      const c = i >= bpp ? prev[i - bpp] : 0;
      let v = x;
      if (filter === 1) v = (x + a) & 0xff;
      else if (filter === 2) v = (x + b) & 0xff;
      else if (filter === 3) v = (x + ((a + b) >> 1)) & 0xff;
      else if (filter === 4) v = (x + paeth(a, b, c)) & 0xff;
      curr[i] = v;
    }
    for (let x = 0; x < width; x++) {
      const dst = (y * width + x) * 4;
      if (colorType === 6) {
        bgra[dst] = curr[x * 4 + 2];
        bgra[dst + 1] = curr[x * 4 + 1];
        bgra[dst + 2] = curr[x * 4];
        bgra[dst + 3] = curr[x * 4 + 3];
      } else if (colorType === 2) {
        bgra[dst] = curr[x * 3 + 2];
        bgra[dst + 1] = curr[x * 3 + 1];
        bgra[dst + 2] = curr[x * 3];
        bgra[dst + 3] = 255;
      } else if (colorType === 3 && palette) {
        const idx = curr[x];
        bgra[dst] = palette[idx * 3 + 2] ?? 0;
        bgra[dst + 1] = palette[idx * 3 + 1] ?? 0;
        bgra[dst + 2] = palette[idx * 3] ?? 0;
        bgra[dst + 3] = trns && idx < trns.length ? trns[idx] : 255;
      } else if (colorType === 4) {
        bgra[dst] = curr[x * 2];
        bgra[dst + 1] = curr[x * 2];
        bgra[dst + 2] = curr[x * 2];
        bgra[dst + 3] = curr[x * 2 + 1];
      } else {
        bgra[dst] = curr[x];
        bgra[dst + 1] = curr[x];
        bgra[dst + 2] = curr[x];
        bgra[dst + 3] = 255;
      }
    }
    prev.set(curr);
  }
  return { width, height, bgra };
}
