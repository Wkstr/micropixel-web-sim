// SPDX-License-Identifier: Apache-2.0
// Virtual Camera Synthesizer & Pure-TS Baseline JPEG Encoder for MicroPixel Simulator.
// Supports both an animated photographic synthetic viewfinder (works in Node/headless + Browser)
// and live browser webcam RGBA frame injection.

export interface ExternalCameraFrame {
  rgba: Uint8Array;
  width: number;
  height: number;
  timestampMs: number;
}

export interface CameraSynthesisOptions {
  /** Frame counter or monotonic animation tick. */
  frameIndex: number;
  /** Monotonic timestamp in microseconds. */
  nowUs: bigint;
  /** Optional live external RGBA frame (e.g. from browser webcam). */
  externalFrame?: ExternalCameraFrame | null;
}

function clampByte(v: number): number {
  return v < 0 ? 0 : v > 255 ? 255 : v | 0;
}

export function packRgb565(r: number, g: number, b: number): number {
  return ((r & 0xf8) << 8) | ((g & 0xfc) << 3) | ((b & 0xf8) >> 3);
}

/**
 * Center-crop & bilinear/nearest-scale an external RGBA frame into RGB565_LE.
 */
export function convertRgbaToRgb565Le(
  rgba: Uint8Array,
  srcW: number,
  srcH: number,
  dstW: number,
  dstH: number,
  out?: Uint8Array,
): Uint8Array {
  const byteLen = dstW * dstH * 2;
  const dst = out && out.byteLength === byteLen ? out : new Uint8Array(byteLen);
  if (srcW <= 0 || srcH <= 0 || rgba.byteLength < srcW * srcH * 4) {
    dst.fill(0);
    return dst;
  }

  // Aspect-preserving center crop
  const srcAspect = srcW / srcH;
  const dstAspect = dstW / dstH;
  let cropW = srcW;
  let cropH = srcH;
  let cropX = 0;
  let cropY = 0;
  if (srcAspect > dstAspect) {
    cropW = Math.max(1, Math.round(srcH * dstAspect));
    cropX = ((srcW - cropW) >> 1);
  } else if (srcAspect < dstAspect) {
    cropH = Math.max(1, Math.round(srcW / dstAspect));
    cropY = ((srcH - cropH) >> 1);
  }

  const xMap = new Int32Array(dstW);
  for (let x = 0; x < dstW; x++) {
    xMap[x] = (cropX + Math.min(cropW - 1, Math.floor(((x + 0.5) * cropW) / dstW))) * 4;
  }

  let di = 0;
  for (let y = 0; y < dstH; y++) {
    const sy = cropY + Math.min(cropH - 1, Math.floor(((y + 0.5) * cropH) / dstH));
    const rowOff = sy * srcW * 4;
    for (let x = 0; x < dstW; x++) {
      const si = rowOff + xMap[x];
      const r = rgba[si];
      const g = rgba[si + 1];
      const b = rgba[si + 2];
      const p = ((r & 0xf8) << 8) | ((g & 0xfc) << 3) | (b >> 3);
      dst[di++] = p & 0xff;
      dst[di++] = (p >> 8) & 0xff;
    }
  }
  return dst;
}

/**
 * Render an animated golden-hour coastal / alpine studio test scene into RGB565_LE.
 * Designed so all photographic filters (STD, MONO, WARM, COOL, RETRO) look distinct and lively.
 */
export function renderSyntheticCameraRgb565Le(
  width: number,
  height: number,
  options: CameraSynthesisOptions,
  out?: Uint8Array,
): Uint8Array {
  if (options.externalFrame) {
    return convertRgbaToRgb565Le(
      options.externalFrame.rgba,
      options.externalFrame.width,
      options.externalFrame.height,
      width,
      height,
      out,
    );
  }

  const byteLen = width * height * 2;
  const dst = out && out.byteLength === byteLen ? out : new Uint8Array(byteLen);
  const t = Number(options.nowUs) * 1e-6 + options.frameIndex * 0.015;

  const horizonY = Math.floor(height * 0.56);
  const sunX = width * (0.62 + 0.08 * Math.sin(t * 0.28));
  const sunY = height * (0.31 + 0.025 * Math.cos(t * 0.35));
  const invW = 1 / Math.max(1, width);
  const invH = 1 / Math.max(1, height);

  // Precompute mountain ridge profiles across X
  const ridgeFar = new Int32Array(width);
  const ridgeMid = new Int32Array(width);
  const ridgeNear = new Int32Array(width);
  const pan = t * 0.08;
  for (let x = 0; x < width; x++) {
    const u = x * invW;
    const f1 =
      Math.sin((u + pan * 0.12) * 5.2) * 0.055 +
      Math.sin((u + pan * 0.12) * 11.7 + 1.4) * 0.024 +
      Math.cos((u + pan * 0.12) * 23.1) * 0.008;
    const f2 =
      Math.sin((u + pan * 0.25) * 6.8 + 2.1) * 0.042 +
      Math.cos((u + pan * 0.25) * 15.3) * 0.018;
    const f3 =
      Math.sin((u + pan * 0.45) * 4.4 + 4.0) * 0.03 +
      Math.sin((u + pan * 0.45) * 19.0) * 0.009;
    ridgeFar[x] = Math.floor(height * (0.43 - f1));
    ridgeMid[x] = Math.floor(height * (0.49 - f2));
    ridgeNear[x] = Math.floor(height * (0.545 - f3));
  }

  // Drifting warm bokeh orbs in foreground/midground
  const orbs = [
    {
      x: width * (0.24 + 0.07 * Math.sin(t * 0.7)),
      y: height * (0.68 + 0.04 * Math.cos(t * 0.55)),
      r: Math.min(width, height) * 0.065,
      cr: 255,
      cg: 205,
      cb: 120,
    },
    {
      x: width * (0.76 + 0.06 * Math.cos(t * 0.5)),
      y: height * (0.73 + 0.05 * Math.sin(t * 0.62)),
      r: Math.min(width, height) * 0.05,
      cr: 120,
      cg: 220,
      cb: 255,
    },
    {
      x: width * (0.48 + 0.09 * Math.sin(t * 0.42 + 1.8)),
      y: height * (0.22 + 0.03 * Math.cos(t * 0.6)),
      r: Math.min(width, height) * 0.038,
      cr: 255,
      cg: 160,
      cb: 190,
    },
  ];

  // Subtle floating studio calibration swatches near bottom-right? No — keep full photographic frame!
  // Instead add a crisp foreground subject (an architectural lighthouse / monolith + trees silhouette)
  // so autofocus and detail sharpness are clearly visible.
  const towerX = Math.floor(width * 0.28);
  const towerHalfW = Math.max(4, Math.floor(width * 0.022));
  const towerTop = Math.floor(height * 0.38);
  const towerBot = Math.floor(height * 0.56);

  const sunRadSq = Math.pow(Math.min(width, height) * 0.058, 2);
  const glowScale = 1 / Math.pow(Math.min(width, height) * 0.38, 2);

  let di = 0;
  for (let y = 0; y < height; y++) {
    const v = y * invH;
    const dySun = y - sunY;
    const dySunSq = dySun * dySun;

    // Base sky or water row gradient
    let skyR = 0;
    let skyG = 0;
    let skyB = 0;
    const isWater = y >= horizonY;
    let waterDepth = 0;
    let wavePhase = 0;

    if (!isWater) {
      const sv = y / Math.max(1, horizonY);
      // Deep twilight indigo -> rose dusk -> warm amber horizon
      if (sv < 0.55) {
        const k = sv / 0.55;
        skyR = 18 + k * 78;
        skyG = 28 + k * 56;
        skyB = 72 + k * 74;
      } else {
        const k = (sv - 0.55) / 0.45;
        skyR = 96 + k * 149;
        skyG = 84 + k * 82;
        skyB = 146 - k * 52;
      }
    } else {
      waterDepth = (y - horizonY) / Math.max(1, height - horizonY);
      wavePhase = Math.sin(waterDepth * 38.0 - t * 3.4) * 0.5 + Math.cos(waterDepth * 71.0 + t * 2.1) * 0.5;
      // Reflected horizon cooling to deep ocean teal/slate
      skyR = 188 * (1 - waterDepth) + 14 * waterDepth;
      skyG = 128 * (1 - waterDepth) + 42 * waterDepth;
      skyB = 112 * (1 - waterDepth) + 68 * waterDepth;
    }

    // Slight radial vignette factor per row
    const vy = (v - 0.5) * 1.15;
    const vySq = vy * vy;

    for (let x = 0; x < width; x++) {
      let r = skyR;
      let g = skyG;
      let b = skyB;

      if (!isWater) {
        // Soft cloud bands in upper sky
        if (y < horizonY * 0.72) {
          const u = x * invW;
          const cloud =
            Math.sin((u + t * 0.018) * 9.5 + v * 14.0) *
            Math.cos((u - t * 0.011) * 17.0 - v * 6.0);
          if (cloud > 0.25) {
            const ca = (cloud - 0.25) * 0.52 * (1 - v * 0.8);
            r += ca * 95;
            g += ca * 68;
            b += ca * 62;
          }
        }

        // Sun disc & warm atmospheric halo
        const dxSun = x - sunX;
        const distSq = dxSun * dxSun + dySunSq;
        if (distSq < sunRadSq) {
          const core = 1 - distSq / sunRadSq;
          r = r + (255 - r) * (0.72 + 0.28 * core);
          g = g + (246 - g) * (0.68 + 0.32 * core);
          b = b + (214 - b) * (0.55 + 0.45 * core);
        } else {
          const halo = 1 / (1 + distSq * glowScale * 6.5);
          r += halo * 128;
          g += halo * 76;
          b += halo * 28;
        }

        // Layered mountains
        if (y >= ridgeNear[x]) {
          r = 24 + (y - ridgeNear[x]) * 0.12;
          g = 32 + (y - ridgeNear[x]) * 0.1;
          b = 46;
        } else if (y >= ridgeMid[x]) {
          r = 48;
          g = 50;
          b = 76;
        } else if (y >= ridgeFar[x]) {
          r = 76;
          g = 68;
          b = 104;
        }

        // Architectural beacon silhouette on the ridge
        if (y >= towerTop && y <= towerBot) {
          const taper = towerHalfW * (0.55 + 0.45 * ((y - towerTop) / Math.max(1, towerBot - towerTop)));
          if (Math.abs(x - towerX) <= taper) {
            r = 26;
            g = 28;
            b = 38;
            // Warm lantern glow near top of beacon
            if (y < towerTop + Math.max(6, Math.floor(height * 0.022))) {
              const pulse = 0.72 + 0.28 * Math.sin(t * 3.8);
              r = 255 * pulse;
              g = 215 * pulse;
              b = 110 * pulse;
            }
          }
        }
      } else {
        // Water shimmer column under the sun
        const shimmerOffset = wavePhase * (6 + waterDepth * 26);
        const dxShimmer = Math.abs(x - (sunX + shimmerOffset));
        const colHalfW = width * (0.045 + waterDepth * 0.16);
        if (dxShimmer < colHalfW) {
          const k = (1 - dxShimmer / colHalfW) * (0.55 + 0.45 * Math.max(0, wavePhase));
          r += k * 145;
          g += k * 104;
          b += k * 52;
        }
        // Subtle horizontal wave ripple highlights
        const ripple = Math.sin(x * 0.065 + t * 2.2 + waterDepth * 28.0) * wavePhase;
        if (ripple > 0.35) {
          const rk = (ripple - 0.35) * 28;
          r += rk;
          g += rk * 1.05;
          b += rk * 1.15;
        }
      }

      // Additive soft bokeh orbs
      for (let oi = 0; oi < orbs.length; oi++) {
        const orb = orbs[oi];
        const ox = x - orb.x;
        const oy = y - orb.y;
        const d2 = ox * ox + oy * oy;
        const r2 = orb.r * orb.r;
        if (d2 < r2) {
          const a = (1 - d2 / r2) * 0.24;
          r += orb.cr * a;
          g += orb.cg * a;
          b += orb.cb * a;
        }
      }

      // Gentle optical vignette
      const vx = (x * invW - 0.5) * 1.15;
      const vig = 1 - Math.min(0.32, (vx * vx + vySq) * 0.42);
      const R = clampByte(r * vig);
      const G = clampByte(g * vig);
      const B = clampByte(b * vig);

      const p = ((R & 0xf8) << 8) | ((G & 0xfc) << 3) | (B >> 3);
      dst[di++] = p & 0xff;
      dst[di++] = (p >> 8) & 0xff;
    }
  }

  return dst;
}

// ============================================================================
// Pure-TypeScript Baseline JPEG (SOF0, YCbCr 4:4:4) Encoder from RGB565_LE
// Zero external dependencies; works identically in Browser, WebWorker & Node.
// ============================================================================

const ZIGZAG = new Uint8Array([
  0, 1, 5, 6, 14, 15, 27, 28,
  2, 4, 7, 13, 16, 26, 29, 42,
  3, 8, 12, 17, 25, 30, 41, 43,
  9, 11, 18, 24, 31, 40, 44, 53,
  10, 19, 23, 32, 39, 45, 52, 54,
  20, 22, 33, 38, 46, 51, 55, 60,
  21, 34, 37, 47, 50, 56, 59, 61,
  35, 36, 48, 49, 57, 58, 62, 63,
]);

const STD_LUMA_QUANT = new Uint8Array([
  16, 11, 10, 16, 24, 40, 51, 61,
  12, 12, 14, 19, 26, 58, 60, 55,
  14, 13, 16, 24, 40, 57, 69, 56,
  14, 17, 22, 29, 51, 87, 80, 62,
  18, 22, 37, 56, 68, 109, 103, 77,
  24, 35, 55, 64, 81, 104, 113, 92,
  49, 64, 78, 87, 103, 121, 120, 101,
  72, 92, 95, 98, 112, 100, 103, 99,
]);

const STD_CHROMA_QUANT = new Uint8Array([
  17, 18, 24, 47, 99, 99, 99, 99,
  18, 21, 26, 66, 99, 99, 99, 99,
  24, 26, 56, 99, 99, 99, 99, 99,
  47, 66, 99, 99, 99, 99, 99, 99,
  99, 99, 99, 99, 99, 99, 99, 99,
  99, 99, 99, 99, 99, 99, 99, 99,
  99, 99, 99, 99, 99, 99, 99, 99,
  99, 99, 99, 99, 99, 99, 99, 99,
]);

const STD_DC_LUMA_NRCODES = [0, 0, 1, 5, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0];
const STD_DC_LUMA_VALUES = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];
const STD_AC_LUMA_NRCODES = [0, 0, 2, 1, 3, 3, 2, 4, 3, 5, 5, 4, 4, 0, 0, 1, 0x7d];
const STD_AC_LUMA_VALUES = [
  0x01, 0x02, 0x03, 0x00, 0x04, 0x11, 0x05, 0x12, 0x21, 0x31, 0x41, 0x06, 0x13, 0x51, 0x61, 0x07,
  0x22, 0x71, 0x14, 0x32, 0x81, 0x91, 0xa1, 0x08, 0x23, 0x42, 0xb1, 0xc1, 0x15, 0x52, 0xd1, 0xf0,
  0x24, 0x33, 0x62, 0x72, 0x82, 0x09, 0x0a, 0x16, 0x17, 0x18, 0x19, 0x1a, 0x25, 0x26, 0x27, 0x28,
  0x29, 0x2a, 0x34, 0x35, 0x36, 0x37, 0x38, 0x39, 0x3a, 0x43, 0x44, 0x45, 0x46, 0x47, 0x48, 0x49,
  0x4a, 0x53, 0x54, 0x55, 0x56, 0x57, 0x58, 0x59, 0x5a, 0x63, 0x64, 0x65, 0x66, 0x67, 0x68, 0x69,
  0x6a, 0x73, 0x74, 0x75, 0x76, 0x77, 0x78, 0x79, 0x7a, 0x83, 0x84, 0x85, 0x86, 0x87, 0x88, 0x89,
  0x8a, 0x92, 0x93, 0x94, 0x95, 0x96, 0x97, 0x98, 0x99, 0x9a, 0xa2, 0xa3, 0xa4, 0xa5, 0xa6, 0xa7,
  0xa8, 0xa9, 0xaa, 0xb2, 0xb3, 0xb4, 0xb5, 0xb6, 0xb7, 0xb8, 0xb9, 0xba, 0xc2, 0xc3, 0xc4, 0xc5,
  0xc6, 0xc7, 0xc8, 0xc9, 0xca, 0xd2, 0xd3, 0xd4, 0xd5, 0xd6, 0xd7, 0xd8, 0xd9, 0xda, 0xe1, 0xe2,
  0xe3, 0xe4, 0xe5, 0xe6, 0xe7, 0xe8, 0xe9, 0xea, 0xf1, 0xf2, 0xf3, 0xf4, 0xf5, 0xf6, 0xf7, 0xf8,
  0xf9, 0xfa,
];

const STD_DC_CHROMA_NRCODES = [0, 0, 3, 1, 1, 1, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0];
const STD_DC_CHROMA_VALUES = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];
const STD_AC_CHROMA_NRCODES = [0, 0, 2, 1, 2, 4, 4, 3, 4, 7, 5, 4, 4, 0, 1, 2, 0x77];
const STD_AC_CHROMA_VALUES = [
  0x00, 0x01, 0x02, 0x03, 0x11, 0x04, 0x05, 0x21, 0x31, 0x06, 0x12, 0x41, 0x51, 0x07, 0x61, 0x71,
  0x13, 0x22, 0x32, 0x81, 0x08, 0x14, 0x42, 0x91, 0xa1, 0xb1, 0xc1, 0x09, 0x23, 0x33, 0x52, 0xf0,
  0x15, 0x62, 0x72, 0xd1, 0x0a, 0x16, 0x24, 0x34, 0xe1, 0x25, 0xf1, 0x17, 0x18, 0x19, 0x1a, 0x26,
  0x27, 0x28, 0x29, 0x2a, 0x35, 0x36, 0x37, 0x38, 0x39, 0x3a, 0x43, 0x44, 0x45, 0x46, 0x47, 0x48,
  0x49, 0x4a, 0x53, 0x54, 0x55, 0x56, 0x57, 0x58, 0x59, 0x5a, 0x63, 0x64, 0x65, 0x66, 0x67, 0x68,
  0x69, 0x6a, 0x73, 0x74, 0x75, 0x76, 0x77, 0x78, 0x79, 0x7a, 0x82, 0x83, 0x84, 0x85, 0x86, 0x87,
  0x88, 0x89, 0x8a, 0x92, 0x93, 0x94, 0x95, 0x96, 0x97, 0x98, 0x99, 0x9a, 0xa2, 0xa3, 0xa4, 0xa5,
  0xa6, 0xa7, 0xa8, 0xa9, 0xaa, 0xb2, 0xb3, 0xb4, 0xb5, 0xb6, 0xb7, 0xb8, 0xb9, 0xba, 0xc2, 0xc3,
  0xc4, 0xc5, 0xc6, 0xc7, 0xc8, 0xc9, 0xca, 0xd2, 0xd3, 0xd4, 0xd5, 0xd6, 0xd7, 0xd8, 0xd9, 0xda,
  0xe2, 0xe3, 0xe4, 0xe5, 0xe6, 0xe7, 0xe8, 0xe9, 0xea, 0xf2, 0xf3, 0xf4, 0xf5, 0xf6, 0xf7, 0xf8,
  0xf9, 0xfa,
];

interface HuffTable {
  codes: Uint16Array;
  lengths: Uint8Array;
}

function buildHuffTable(nrcodes: number[], values: number[]): HuffTable {
  const codes = new Uint16Array(256);
  const lengths = new Uint8Array(256);
  let code = 0;
  let pos = 0;
  for (let len = 1; len <= 16; len++) {
    for (let i = 0; i < nrcodes[len]; i++) {
      const sym = values[pos++];
      codes[sym] = code;
      lengths[sym] = len;
      code++;
    }
    code <<= 1;
  }
  return { codes, lengths };
}

const YDC_HT = buildHuffTable(STD_DC_LUMA_NRCODES, STD_DC_LUMA_VALUES);
const YAC_HT = buildHuffTable(STD_AC_LUMA_NRCODES, STD_AC_LUMA_VALUES);
const UVDC_HT = buildHuffTable(STD_DC_CHROMA_NRCODES, STD_DC_CHROMA_VALUES);
const UVAC_HT = buildHuffTable(STD_AC_CHROMA_NRCODES, STD_AC_CHROMA_VALUES);

const AASF = [
  1.0, 1.387039845, 1.306562965, 1.175875602,
  1.0, 0.785694958, 0.5411961, 0.275899379,
];

function buildQuantTables(quality: number): {
  yQuant: Uint8Array;
  uvQuant: Uint8Array;
  fdtblY: Float32Array;
  fdtblUV: Float32Array;
} {
  const q = Math.max(1, Math.min(100, Math.round(quality)));
  const sf = q < 50 ? Math.floor(5000 / q) : 200 - q * 2;
  const yQuant = new Uint8Array(64);
  const uvQuant = new Uint8Array(64);
  for (let i = 0; i < 64; i++) {
    let lq = Math.floor((STD_LUMA_QUANT[i] * sf + 50) / 100);
    if (lq < 1) lq = 1;
    if (lq > 255) lq = 255;
    yQuant[ZIGZAG[i]] = lq;

    let cq = Math.floor((STD_CHROMA_QUANT[i] * sf + 50) / 100);
    if (cq < 1) cq = 1;
    if (cq > 255) cq = 255;
    uvQuant[ZIGZAG[i]] = cq;
  }

  const fdtblY = new Float32Array(64);
  const fdtblUV = new Float32Array(64);
  let i = 0;
  for (let row = 0; row < 8; row++) {
    for (let col = 0; col < 8; col++) {
      const denom = AASF[row] * AASF[col] * 8.0;
      fdtblY[i] = 1.0 / (yQuant[ZIGZAG[i]] * denom);
      fdtblUV[i] = 1.0 / (uvQuant[ZIGZAG[i]] * denom);
      i++;
    }
  }
  return { yQuant, uvQuant, fdtblY, fdtblUV };
}

class JpegBitWriter {
  private buf: Uint8Array;
  private pos = 0;
  private byteNew = 0;
  private bytePos = 7;

  constructor(initialCap = 65536) {
    this.buf = new Uint8Array(initialCap);
  }

  private ensure(n: number): void {
    if (this.pos + n <= this.buf.byteLength) return;
    let nextCap = this.buf.byteLength * 2;
    while (nextCap < this.pos + n) nextCap *= 2;
    const next = new Uint8Array(nextCap);
    next.set(this.buf.subarray(0, this.pos));
    this.buf = next;
  }

  writeByte(b: number): void {
    this.ensure(1);
    this.buf[this.pos++] = b & 0xff;
  }

  writeWord(w: number): void {
    this.ensure(2);
    this.buf[this.pos++] = (w >> 8) & 0xff;
    this.buf[this.pos++] = w & 0xff;
  }

  writeBytes(arr: ArrayLike<number>): void {
    this.ensure(arr.length);
    for (let i = 0; i < arr.length; i++) {
      this.buf[this.pos++] = arr[i] & 0xff;
    }
  }

  writeBits(code: number, length: number): void {
    let posval = length - 1;
    while (posval >= 0) {
      if ((code & (1 << posval)) !== 0) {
        this.byteNew |= 1 << this.bytePos;
      }
      posval--;
      this.bytePos--;
      if (this.bytePos < 0) {
        this.writeByte(this.byteNew);
        if (this.byteNew === 0xff) {
          this.writeByte(0x00);
        }
        this.bytePos = 7;
        this.byteNew = 0;
      }
    }
  }

  flushBits(): void {
    if (this.bytePos !== 7) {
      this.writeBits((1 << (this.bytePos + 1)) - 1, this.bytePos + 1);
    }
  }

  finish(): Uint8Array {
    return this.buf.slice(0, this.pos);
  }
}

function bitSizeAndCode(val: number): [number, number] {
  let abs = val < 0 ? -val : val;
  let bits = 0;
  let tmp = abs;
  while (tmp > 0) {
    bits++;
    tmp >>= 1;
  }
  const code = val < 0 ? val + ((1 << bits) - 1) : val;
  return [bits, code];
}

function fdctAndQuant(data: Float32Array, fdtbl: Float32Array, outDu: Int32Array): void {
  // Pass 1: process rows (AAN fast DCT)
  for (let row = 0; row < 8; row++) {
    const off = row * 8;
    const d0 = data[off];
    const d1 = data[off + 1];
    const d2 = data[off + 2];
    const d3 = data[off + 3];
    const d4 = data[off + 4];
    const d5 = data[off + 5];
    const d6 = data[off + 6];
    const d7 = data[off + 7];

    const tmp0 = d0 + d7;
    const tmp7 = d0 - d7;
    const tmp1 = d1 + d6;
    const tmp6 = d1 - d6;
    const tmp2 = d2 + d5;
    const tmp5 = d2 - d5;
    const tmp3 = d3 + d4;
    const tmp4 = d3 - d4;

    const tmp10 = tmp0 + tmp3;
    const tmp13 = tmp0 - tmp3;
    const tmp11 = tmp1 + tmp2;
    const tmp12 = tmp1 - tmp2;

    data[off] = tmp10 + tmp11;
    data[off + 4] = tmp10 - tmp11;

    const z1 = (tmp12 + tmp13) * 0.707106781;
    data[off + 2] = tmp13 + z1;
    data[off + 6] = tmp13 - z1;

    const t10 = tmp4 + tmp5;
    const t11 = tmp5 + tmp6;
    const t12 = tmp6 + tmp7;

    const z5 = (t10 - t12) * 0.382683433;
    const z2 = 0.5411961 * t10 + z5;
    const z4 = 1.306562965 * t12 + z5;
    const z3 = t11 * 0.707106781;

    const z11 = tmp7 + z3;
    const z13 = tmp7 - z3;

    data[off + 5] = z13 + z2;
    data[off + 3] = z13 - z2;
    data[off + 1] = z11 + z4;
    data[off + 7] = z11 - z4;
  }

  // Pass 2: process columns
  for (let col = 0; col < 8; col++) {
    const d0 = data[col];
    const d1 = data[col + 8];
    const d2 = data[col + 16];
    const d3 = data[col + 24];
    const d4 = data[col + 32];
    const d5 = data[col + 40];
    const d6 = data[col + 48];
    const d7 = data[col + 56];

    const tmp0 = d0 + d7;
    const tmp7 = d0 - d7;
    const tmp1 = d1 + d6;
    const tmp6 = d1 - d6;
    const tmp2 = d2 + d5;
    const tmp5 = d2 - d5;
    const tmp3 = d3 + d4;
    const tmp4 = d3 - d4;

    const tmp10 = tmp0 + tmp3;
    const tmp13 = tmp0 - tmp3;
    const tmp11 = tmp1 + tmp2;
    const tmp12 = tmp1 - tmp2;

    data[col] = tmp10 + tmp11;
    data[col + 32] = tmp10 - tmp11;

    const z1 = (tmp12 + tmp13) * 0.707106781;
    data[col + 16] = tmp13 + z1;
    data[col + 48] = tmp13 - z1;

    const t10 = tmp4 + tmp5;
    const t11 = tmp5 + tmp6;
    const t12 = tmp6 + tmp7;

    const z5 = (t10 - t12) * 0.382683433;
    const z2 = 0.5411961 * t10 + z5;
    const z4 = 1.306562965 * t12 + z5;
    const z3 = t11 * 0.707106781;

    const z11 = tmp7 + z3;
    const z13 = tmp7 - z3;

    data[col + 40] = z13 + z2;
    data[col + 24] = z13 - z2;
    data[col + 8] = z11 + z4;
    data[col + 56] = z11 - z4;
  }

  for (let i = 0; i < 64; i++) {
    const f = data[i] * fdtbl[i];
    outDu[ZIGZAG[i]] = f > 0 ? Math.floor(f + 0.5) : Math.ceil(f - 0.5);
  }
}

function encodeDu(
  writer: JpegBitWriter,
  du: Int32Array,
  prevDc: number,
  dcHt: HuffTable,
  acHt: HuffTable,
): number {
  const dc = du[0];
  const diff = dc - prevDc;
  if (diff === 0) {
    writer.writeBits(dcHt.codes[0], dcHt.lengths[0]);
  } else {
    const [bits, code] = bitSizeAndCode(diff);
    writer.writeBits(dcHt.codes[bits], dcHt.lengths[bits]);
    writer.writeBits(code, bits);
  }

  let end0pos = 63;
  while (end0pos > 0 && du[end0pos] === 0) end0pos--;
  if (end0pos === 0) {
    writer.writeBits(acHt.codes[0x00], acHt.lengths[0x00]); // EOB
    return dc;
  }

  let i = 1;
  while (i <= end0pos) {
    const start = i;
    while (du[i] === 0 && i <= end0pos) i++;
    let nrzeroes = i - start;
    while (nrzeroes >= 16) {
      writer.writeBits(acHt.codes[0xf0], acHt.lengths[0xf0]); // ZRL
      nrzeroes -= 16;
    }
    const [bits, code] = bitSizeAndCode(du[i]);
    const sym = (nrzeroes << 4) | bits;
    writer.writeBits(acHt.codes[sym], acHt.lengths[sym]);
    writer.writeBits(code, bits);
    i++;
  }
  if (end0pos !== 63) {
    writer.writeBits(acHt.codes[0x00], acHt.lengths[0x00]); // EOB
  }
  return dc;
}

/**
 * Encode an RGB565_LE pixel buffer into a valid standards-compliant Baseline JPEG (FF D8 ... FF D9).
 */
export function encodeRgb565LeToJpeg(
  rgb565Le: Uint8Array,
  width: number,
  height: number,
  quality = 82,
): Uint8Array {
  const { yQuant, uvQuant, fdtblY, fdtblUV } = buildQuantTables(quality);
  const writer = new JpegBitWriter(Math.max(32768, (width * height) >> 2));

  // SOI
  writer.writeWord(0xffd8);

  // APP0 (JFIF 1.1)
  writer.writeWord(0xffe0);
  writer.writeWord(16);
  writer.writeBytes([0x4a, 0x46, 0x49, 0x46, 0x00]); // "JFIF\0"
  writer.writeByte(1);
  writer.writeByte(1);
  writer.writeByte(0);
  writer.writeWord(1);
  writer.writeWord(1);
  writer.writeByte(0);
  writer.writeByte(0);

  // DQT (luma + chroma)
  writer.writeWord(0xffdb);
  writer.writeWord(132);
  writer.writeByte(0);
  writer.writeBytes(yQuant);
  writer.writeByte(1);
  writer.writeBytes(uvQuant);

  // SOF0 (Baseline DCT, 8-bit, YCbCr 4:4:4)
  writer.writeWord(0xffc0);
  writer.writeWord(17);
  writer.writeByte(8);
  writer.writeWord(height);
  writer.writeWord(width);
  writer.writeByte(3);
  writer.writeBytes([1, 0x11, 0]); // Y
  writer.writeBytes([2, 0x11, 1]); // Cb
  writer.writeBytes([3, 0x11, 1]); // Cr

  // DHT (4 standard tables)
  const writeDht = (info: number, nrcodes: number[], vals: number[]): void => {
    writer.writeWord(0xffc4);
    writer.writeWord(2 + 1 + 16 + vals.length);
    writer.writeByte(info);
    for (let i = 1; i <= 16; i++) writer.writeByte(nrcodes[i]);
    writer.writeBytes(vals);
  };
  writeDht(0x00, STD_DC_LUMA_NRCODES, STD_DC_LUMA_VALUES);
  writeDht(0x10, STD_AC_LUMA_NRCODES, STD_AC_LUMA_VALUES);
  writeDht(0x01, STD_DC_CHROMA_NRCODES, STD_DC_CHROMA_VALUES);
  writeDht(0x11, STD_AC_CHROMA_NRCODES, STD_AC_CHROMA_VALUES);

  // SOS
  writer.writeWord(0xffda);
  writer.writeWord(12);
  writer.writeByte(3);
  writer.writeBytes([1, 0x00]);
  writer.writeBytes([2, 0x11]);
  writer.writeBytes([3, 0x11]);
  writer.writeByte(0);
  writer.writeByte(63);
  writer.writeByte(0);

  const yBlock = new Float32Array(64);
  const cbBlock = new Float32Array(64);
  const crBlock = new Float32Array(64);
  const du = new Int32Array(64);

  let dcY = 0;
  let dcCb = 0;
  let dcCr = 0;

  for (let by = 0; by < height; by += 8) {
    for (let bx = 0; bx < width; bx += 8) {
      let bi = 0;
      for (let dy = 0; dy < 8; dy++) {
        const py = by + dy < height ? by + dy : height - 1;
        const rowBase = py * width * 2;
        for (let dx = 0; dx < 8; dx++) {
          const px = bx + dx < width ? bx + dx : width - 1;
          const off = rowBase + px * 2;
          const p = rgb565Le[off] | (rgb565Le[off + 1] << 8);
          const r = ((p >> 11) & 0x1f) * 255 / 31;
          const g = ((p >> 5) & 0x3f) * 255 / 63;
          const b = (p & 0x1f) * 255 / 31;
          yBlock[bi] = 0.299 * r + 0.587 * g + 0.114 * b - 128.0;
          cbBlock[bi] = -0.168736 * r - 0.331264 * g + 0.5 * b;
          crBlock[bi] = 0.5 * r - 0.418688 * g - 0.081312 * b;
          bi++;
        }
      }

      fdctAndQuant(yBlock, fdtblY, du);
      dcY = encodeDu(writer, du, dcY, YDC_HT, YAC_HT);

      fdctAndQuant(cbBlock, fdtblUV, du);
      dcCb = encodeDu(writer, du, dcCb, UVDC_HT, UVAC_HT);

      fdctAndQuant(crBlock, fdtblUV, du);
      dcCr = encodeDu(writer, du, dcCr, UVDC_HT, UVAC_HT);
    }
  }

  writer.flushBits();
  // EOI
  writer.writeWord(0xffd9);
  return writer.finish();
}
