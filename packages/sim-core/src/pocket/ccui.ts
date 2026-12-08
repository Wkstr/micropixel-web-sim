// SPDX-License-Identifier: Apache-2.0
// Isomorphic CCUI v2 binary parser, layout engine, and RGBA8888 software renderer
// matching Seeed-XIAO-Pocket-Firmware/components/runtimes/pocket_dynamic_host/compat/ccui_renderer.c.

export const CCUI_TEXT = 1;
export const CCUI_ROW = 2;
export const CCUI_COLUMN = 3;
export const CCUI_STACK = 4;
export const CCUI_LIST = 5;
export const CCUI_GAUGE = 6;
export const CCUI_SPACE = 7;
export const CCUI_CANVAS = 8;

export const CCUI_CANVAS_LINE = 1;
export const CCUI_CANVAS_RECT = 2;
export const CCUI_CANVAS_TEXT = 3;
export const CCUI_CANVAS_SPRITE = 4;
export const CCUI_CANVAS_FRAME = 5;

export interface CcuiImageBlob {
  width: number;
  height: number;
  rgba: Uint8Array;
}

export interface CcuiCanvasCommand {
  kind: number;
  flags: number;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  w: number;
  h: number;
  fontSize: number;
  text: string;
  hasColor: boolean;
  color565: number;
  hasColorKey: boolean;
  colorKey565: number;
  pixels565?: Uint8Array;
  frameHandle?: number;
}

export interface CcuiNode {
  kind: number;
  flags: number;
  sizeValue: number;
  children: CcuiNode[];
  // Text
  fontSize?: number;
  bold?: boolean;
  textAlign?: number;
  maxLines?: number;
  text?: string;
  // Container
  gap?: number;
  padding?: number;
  mainAlign?: number;
  crossAlign?: number;
  // Gauge
  gaugeValue?: number;
  gaugeMin?: number;
  gaugeMax?: number;
  gaugeLabel?: string;
  // Canvas
  canvasWidth?: number;
  canvasHeight?: number;
  commands?: CcuiCanvasCommand[];
  // Computed layout
  rectX: number;
  rectY: number;
  rectW: number;
  rectH: number;
}

export interface CcuiViewportMapping {
  physicalWidth: number;
  physicalHeight: number;
  logicalWidth: number;
  logicalHeight: number;
  offsetX: number;
  offsetY: number;
  drawWidth: number;
  drawHeight: number;
  compatCentered: boolean;
}

export function computeViewportMapping(
  physicalWidth: number,
  physicalHeight: number,
  mode: "compat480" | "native",
): CcuiViewportMapping {
  if (mode === "compat480" && (physicalWidth !== 480 || physicalHeight !== 480)) {
    const side = Math.min(physicalWidth, physicalHeight);
    const offsetX = Math.floor((physicalWidth - side) / 2);
    const offsetY = Math.floor((physicalHeight - side) / 2);
    return {
      physicalWidth,
      physicalHeight,
      logicalWidth: 480,
      logicalHeight: 480,
      offsetX,
      offsetY,
      drawWidth: side,
      drawHeight: side,
      compatCentered: true,
    };
  }
  return {
    physicalWidth,
    physicalHeight,
    logicalWidth: physicalWidth,
    logicalHeight: physicalHeight,
    offsetX: 0,
    offsetY: 0,
    drawWidth: physicalWidth,
    drawHeight: physicalHeight,
    compatCentered: false,
  };
}

// Compact 5x7 ASCII bitmap font (32..126) for deterministic isomorphic software rendering.
const FONT5X7: Record<string, number[]> = {
  " ": [0x00, 0x00, 0x00, 0x00, 0x00],
  "!": [0x00, 0x00, 0x5f, 0x00, 0x00],
  "\"": [0x00, 0x07, 0x00, 0x07, 0x00],
  "#": [0x14, 0x7f, 0x14, 0x7f, 0x14],
  "$": [0x24, 0x2a, 0x7f, 0x2a, 0x12],
  "%": [0x23, 0x13, 0x08, 0x64, 0x62],
  "&": [0x36, 0x49, 0x55, 0x22, 0x50],
  "'": [0x00, 0x05, 0x03, 0x00, 0x00],
  "(": [0x00, 0x1c, 0x22, 0x41, 0x00],
  ")": [0x00, 0x41, 0x22, 0x1c, 0x00],
  "*": [0x14, 0x08, 0x3e, 0x08, 0x14],
  "+": [0x08, 0x08, 0x3e, 0x08, 0x08],
  ",": [0x00, 0x50, 0x30, 0x00, 0x00],
  "-": [0x08, 0x08, 0x08, 0x08, 0x08],
  ".": [0x00, 0x60, 0x60, 0x00, 0x00],
  "/": [0x20, 0x10, 0x08, 0x04, 0x02],
  "0": [0x3e, 0x51, 0x49, 0x45, 0x3e],
  "1": [0x00, 0x42, 0x7f, 0x40, 0x00],
  "2": [0x42, 0x61, 0x51, 0x49, 0x46],
  "3": [0x21, 0x41, 0x45, 0x4b, 0x31],
  "4": [0x18, 0x14, 0x12, 0x7f, 0x10],
  "5": [0x27, 0x45, 0x45, 0x45, 0x39],
  "6": [0x3c, 0x4a, 0x49, 0x49, 0x30],
  "7": [0x01, 0x71, 0x09, 0x05, 0x03],
  "8": [0x36, 0x49, 0x49, 0x49, 0x36],
  "9": [0x06, 0x49, 0x49, 0x29, 0x1e],
  ":": [0x00, 0x36, 0x36, 0x00, 0x00],
  ";": [0x00, 0x56, 0x36, 0x00, 0x00],
  "<": [0x08, 0x14, 0x22, 0x41, 0x00],
  "=": [0x14, 0x14, 0x14, 0x14, 0x14],
  ">": [0x00, 0x41, 0x22, 0x14, 0x08],
  "?": [0x02, 0x01, 0x51, 0x09, 0x06],
  "@": [0x32, 0x49, 0x79, 0x41, 0x3e],
  A: [0x7e, 0x11, 0x11, 0x11, 0x7e],
  B: [0x7f, 0x49, 0x49, 0x49, 0x36],
  C: [0x3e, 0x41, 0x41, 0x41, 0x22],
  D: [0x7f, 0x41, 0x41, 0x22, 0x1c],
  E: [0x7f, 0x49, 0x49, 0x49, 0x41],
  F: [0x7f, 0x09, 0x09, 0x09, 0x01],
  G: [0x3e, 0x41, 0x49, 0x49, 0x7a],
  H: [0x7f, 0x08, 0x08, 0x08, 0x7f],
  I: [0x00, 0x41, 0x7f, 0x41, 0x00],
  J: [0x20, 0x40, 0x41, 0x3f, 0x01],
  K: [0x7f, 0x08, 0x14, 0x22, 0x41],
  L: [0x7f, 0x40, 0x40, 0x40, 0x40],
  M: [0x7f, 0x02, 0x0c, 0x02, 0x7f],
  N: [0x7f, 0x04, 0x08, 0x10, 0x7f],
  O: [0x3e, 0x41, 0x41, 0x41, 0x3e],
  P: [0x7f, 0x09, 0x09, 0x09, 0x06],
  Q: [0x3e, 0x41, 0x51, 0x21, 0x5e],
  R: [0x7f, 0x09, 0x19, 0x29, 0x46],
  S: [0x46, 0x49, 0x49, 0x49, 0x31],
  T: [0x01, 0x01, 0x7f, 0x01, 0x01],
  U: [0x3f, 0x40, 0x40, 0x40, 0x3f],
  V: [0x1f, 0x20, 0x40, 0x20, 0x1f],
  W: [0x3f, 0x40, 0x38, 0x40, 0x3f],
  X: [0x63, 0x14, 0x08, 0x14, 0x63],
  Y: [0x07, 0x08, 0x70, 0x08, 0x07],
  Z: [0x61, 0x51, 0x49, 0x45, 0x43],
  "[": [0x00, 0x7f, 0x41, 0x41, 0x00],
  "\\": [0x02, 0x04, 0x08, 0x10, 0x20],
  "]": [0x00, 0x41, 0x41, 0x7f, 0x00],
  "^": [0x04, 0x02, 0x01, 0x02, 0x04],
  _: [0x40, 0x40, 0x40, 0x40, 0x40],
  "`": [0x00, 0x01, 0x02, 0x04, 0x00],
  a: [0x20, 0x54, 0x54, 0x54, 0x78],
  b: [0x7f, 0x48, 0x44, 0x44, 0x38],
  c: [0x38, 0x44, 0x44, 0x44, 0x20],
  d: [0x38, 0x44, 0x44, 0x48, 0x7f],
  e: [0x38, 0x54, 0x54, 0x54, 0x18],
  f: [0x08, 0x7e, 0x09, 0x01, 0x02],
  g: [0x0c, 0x52, 0x52, 0x52, 0x3e],
  h: [0x7f, 0x08, 0x04, 0x04, 0x78],
  i: [0x00, 0x44, 0x7d, 0x40, 0x00],
  j: [0x20, 0x40, 0x44, 0x3d, 0x00],
  k: [0x7f, 0x10, 0x28, 0x44, 0x00],
  l: [0x00, 0x41, 0x7f, 0x40, 0x00],
  m: [0x7c, 0x04, 0x18, 0x04, 0x78],
  n: [0x7c, 0x08, 0x04, 0x04, 0x78],
  o: [0x38, 0x44, 0x44, 0x44, 0x38],
  p: [0x7c, 0x14, 0x14, 0x14, 0x08],
  q: [0x08, 0x14, 0x14, 0x18, 0x7c],
  r: [0x7c, 0x08, 0x04, 0x04, 0x08],
  s: [0x48, 0x54, 0x54, 0x54, 0x20],
  t: [0x04, 0x3f, 0x44, 0x40, 0x20],
  u: [0x3c, 0x40, 0x40, 0x20, 0x7c],
  v: [0x1c, 0x20, 0x40, 0x20, 0x1c],
  w: [0x3c, 0x40, 0x30, 0x40, 0x3c],
  x: [0x44, 0x28, 0x10, 0x28, 0x44],
  y: [0x0c, 0x50, 0x50, 0x50, 0x3c],
  z: [0x44, 0x64, 0x54, 0x4c, 0x44],
  "{": [0x00, 0x08, 0x36, 0x41, 0x00],
  "|": [0x00, 0x00, 0x7f, 0x00, 0x00],
  "}": [0x00, 0x41, 0x36, 0x08, 0x00],
  "~": [0x10, 0x08, 0x08, 0x10, 0x08],
};

function rgb565ToRgb(c: number): [number, number, number] {
  const r = (((c >> 11) & 0x1f) * 255) / 31;
  const g = (((c >> 5) & 0x3f) * 255) / 63;
  const b = ((c & 0x1f) * 255) / 31;
  return [Math.round(r), Math.round(g), Math.round(b)];
}

class BinaryReader {
  offset = 0;
  readonly dv: DataView;
  constructor(readonly bytes: Uint8Array) {
    this.dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }
  get remaining(): number {
    return this.bytes.byteLength - this.offset;
  }
  u8(): number {
    if (this.remaining < 1) throw new Error("CCUI unexpected EOF (u8)");
    return this.bytes[this.offset++];
  }
  u16(): number {
    if (this.remaining < 2) throw new Error("CCUI unexpected EOF (u16)");
    const v = this.dv.getUint16(this.offset, true);
    this.offset += 2;
    return v;
  }
  i16(): number {
    if (this.remaining < 2) throw new Error("CCUI unexpected EOF (i16)");
    const v = this.dv.getInt16(this.offset, true);
    this.offset += 2;
    return v;
  }
  u32(): number {
    if (this.remaining < 4) throw new Error("CCUI unexpected EOF (u32)");
    const v = this.dv.getUint32(this.offset, true);
    this.offset += 4;
    return v;
  }
  i32(): number {
    if (this.remaining < 4) throw new Error("CCUI unexpected EOF (i32)");
    const v = this.dv.getInt32(this.offset, true);
    this.offset += 4;
    return v;
  }
  slice(len: number): Uint8Array {
    if (this.remaining < len) throw new Error("CCUI unexpected EOF (slice)");
    const s = this.bytes.subarray(this.offset, this.offset + len);
    this.offset += len;
    return s;
  }
}

const DEC = new TextDecoder();

function parseCanvasCommands(r: BinaryReader, count: number): CcuiCanvasCommand[] {
  const cmds: CcuiCanvasCommand[] = [];
  for (let i = 0; i < count; i++) {
    const kind = r.u8();
    const flags = r.u8();
    const len = r.u16();
    const sub = new BinaryReader(r.slice(len));
    const hasColor = (flags & 0x02) !== 0;
    const hasColorKey = (flags & 0x04) !== 0;
    const cmd: CcuiCanvasCommand = {
      kind,
      flags,
      x1: 0,
      y1: 0,
      x2: 0,
      y2: 0,
      w: 0,
      h: 0,
      fontSize: 16,
      text: "",
      hasColor,
      color565: 0xffff,
      hasColorKey,
      colorKey565: 0,
    };
    if (kind === CCUI_CANVAS_LINE) {
      cmd.x1 = sub.i16();
      cmd.y1 = sub.i16();
      cmd.x2 = sub.i16();
      cmd.y2 = sub.i16();
      if (hasColor) cmd.color565 = sub.u16();
    } else if (kind === CCUI_CANVAS_RECT) {
      cmd.x1 = sub.i16();
      cmd.y1 = sub.i16();
      cmd.w = sub.u16();
      cmd.h = sub.u16();
      if (hasColor) cmd.color565 = sub.u16();
    } else if (kind === CCUI_CANVAS_TEXT) {
      cmd.x1 = sub.i16();
      cmd.y1 = sub.i16();
      cmd.fontSize = sub.u16();
      const tlen = sub.u16();
      cmd.text = DEC.decode(sub.slice(tlen));
      if (hasColor) cmd.color565 = sub.u16();
    } else if (kind === CCUI_CANVAS_SPRITE) {
      cmd.x1 = sub.i16();
      cmd.y1 = sub.i16();
      cmd.w = sub.u16();
      cmd.h = sub.u16();
      if (hasColorKey) cmd.colorKey565 = sub.u16();
      cmd.pixels565 = sub.slice(cmd.w * cmd.h * 2);
    } else if (kind === CCUI_CANVAS_FRAME) {
      cmd.x1 = sub.i16();
      cmd.y1 = sub.i16();
      cmd.frameHandle = sub.u32();
    }
    cmds.push(cmd);
  }
  return cmds;
}

function parseNode(r: BinaryReader, depth: number): CcuiNode {
  if (depth > 32) throw new Error("CCUI depth exceeded");
  const kind = r.u8();
  const flags = r.u8();
  const payloadSize = r.u16();
  const childCount = r.u16();
  const sizeValue = r.u16();
  const pr = new BinaryReader(r.slice(payloadSize));

  const node: CcuiNode = {
    kind,
    flags,
    sizeValue,
    children: [],
    rectX: 0,
    rectY: 0,
    rectW: 0,
    rectH: 0,
  };

  if (kind === CCUI_TEXT) {
    node.fontSize = pr.u16();
    node.bold = pr.u8() !== 0;
    node.textAlign = pr.u8();
    node.maxLines = pr.u16();
    pr.u8(); // overflow
    pr.u8(); // reserved
    const tlen = pr.u16();
    node.text = DEC.decode(pr.slice(tlen));
  } else if (kind === CCUI_ROW || kind === CCUI_COLUMN || kind === CCUI_LIST) {
    node.gap = pr.u16();
    node.padding = pr.u16();
    node.mainAlign = pr.u8();
    node.crossAlign = pr.u8();
  } else if (kind === CCUI_STACK) {
    node.padding = pr.u16();
    node.mainAlign = pr.u8();
    node.crossAlign = pr.u8();
  } else if (kind === CCUI_GAUGE) {
    node.gaugeValue = pr.i32();
    node.gaugeMin = pr.i32();
    node.gaugeMax = pr.i32();
    const llen = pr.u16();
    node.gaugeLabel = DEC.decode(pr.slice(llen));
  } else if (kind === CCUI_CANVAS) {
    node.canvasWidth = pr.u16();
    node.canvasHeight = pr.u16();
    const cmdCount = pr.u16();
    node.commands = parseCanvasCommands(pr, cmdCount);
  }

  for (let i = 0; i < childCount; i++) {
    node.children.push(parseNode(r, depth + 1));
  }
  return node;
}

export function parseCcuiTree(bytes: Uint8Array): CcuiNode {
  const r = new BinaryReader(bytes);
  const magic = DEC.decode(r.slice(4));
  if (magic !== "CCUI") throw new Error("Invalid CCUI magic");
  const ver = r.u16();
  if (ver !== 1 && ver !== 2) throw new Error(`Unsupported CCUI version ${ver}`);
  r.u16(); // flags/reserved
  return parseNode(r, 0);
}

function textScaleForSize(px: number): number {
  if (px <= 14) return 1;
  if (px <= 22) return 2;
  if (px <= 30) return 3;
  return 4;
}

function measureText(text: string, fontSize: number): { w: number; h: number } {
  const scale = textScaleForSize(fontSize);
  const advance = 6 * scale;
  const lineH = Math.max(fontSize, 8 * scale);
  let maxW = 0;
  let curW = 0;
  let lines = 1;
  for (const ch of text) {
    if (ch === "\n") {
      if (curW > maxW) maxW = curW;
      curW = 0;
      lines++;
    } else {
      curW += ch.charCodeAt(0) > 127 ? advance * 2 : advance;
    }
  }
  if (curW > maxW) maxW = curW;
  return { w: maxW, h: lines * lineH };
}

function measureNode(node: CcuiNode, availW: number, availH: number): { w: number; h: number } {
  if (node.kind === CCUI_TEXT) {
    const m = measureText(node.text ?? "", node.fontSize ?? 16);
    return { w: Math.min(m.w, availW), h: Math.min(m.h, availH) };
  }
  if (node.kind === CCUI_SPACE) {
    return { w: node.flags === 1 ? node.sizeValue : 0, h: node.flags === 1 ? node.sizeValue : 0 };
  }
  if (node.kind === CCUI_GAUGE) {
    return { w: availW, h: Math.min(54, availH) };
  }
  if (node.kind === CCUI_CANVAS) {
    return {
      w: Math.min(node.canvasWidth ?? availW, availW),
      h: Math.min(node.canvasHeight ?? availH, availH),
    };
  }
  const pad = node.padding ?? 0;
  const gap = node.gap ?? 0;
  const innerW = Math.max(0, availW - pad * 2);
  const innerH = Math.max(0, availH - pad * 2);
  if (node.kind === CCUI_STACK) {
    let mw = 0;
    let mh = 0;
    for (const c of node.children) {
      const m = measureNode(c, innerW, innerH);
      mw = Math.max(mw, m.w);
      mh = Math.max(mh, m.h);
    }
    return { w: Math.min(availW, mw + pad * 2), h: Math.min(availH, mh + pad * 2) };
  }
  const isRow = node.kind === CCUI_ROW;
  let sumMain = 0;
  let maxCross = 0;
  for (let i = 0; i < node.children.length; i++) {
    const c = node.children[i];
    const m = measureNode(c, innerW, innerH);
    if (isRow) {
      sumMain += c.flags === 1 ? c.sizeValue : m.w;
      maxCross = Math.max(maxCross, m.h);
    } else {
      sumMain += c.flags === 1 ? c.sizeValue : m.h;
      maxCross = Math.max(maxCross, m.w);
    }
  }
  const gaps = node.children.length > 1 ? (node.children.length - 1) * gap : 0;
  if (isRow) {
    return { w: Math.min(availW, sumMain + gaps + pad * 2), h: Math.min(availH, maxCross + pad * 2) };
  }
  return { w: Math.min(availW, maxCross + pad * 2), h: Math.min(availH, sumMain + gaps + pad * 2) };
}

function layoutNode(node: CcuiNode, x: number, y: number, w: number, h: number): void {
  node.rectX = x;
  node.rectY = y;
  node.rectW = Math.max(0, w);
  node.rectH = Math.max(0, h);

  if (node.kind === CCUI_STACK) {
    const pad = node.padding ?? 0;
    const ix = x + pad;
    const iy = y + pad;
    const iw = Math.max(0, w - pad * 2);
    const ih = Math.max(0, h - pad * 2);
    for (const c of node.children) {
      layoutNode(c, ix, iy, iw, ih);
    }
    return;
  }
  if (node.kind !== CCUI_ROW && node.kind !== CCUI_COLUMN && node.kind !== CCUI_LIST) return;

  const isRow = node.kind === CCUI_ROW;
  const pad = node.padding ?? 0;
  const gap = node.gap ?? 0;
  const ix = x + pad;
  const iy = y + pad;
  const iw = Math.max(0, w - pad * 2);
  const ih = Math.max(0, h - pad * 2);
  const totalMain = isRow ? iw : ih;
  const totalCross = isRow ? ih : iw;
  const gaps = node.children.length > 1 ? (node.children.length - 1) * gap : 0;

  let fixedSum = 0;
  let weightSum = 0;
  const measured = node.children.map((c) => measureNode(c, iw, ih));
  const mains: number[] = new Array(node.children.length).fill(0);

  for (let i = 0; i < node.children.length; i++) {
    const c = node.children[i];
    if (c.flags === 1) {
      mains[i] = c.sizeValue;
      fixedSum += mains[i];
    } else if (c.flags === 3) {
      weightSum += Math.max(1, c.sizeValue);
    } else if (c.flags === 2 && (c.kind === CCUI_CANVAS || c.kind === CCUI_COLUMN || c.kind === CCUI_ROW || c.kind === CCUI_STACK || c.kind === CCUI_LIST)) {
      weightSum += 1;
    } else {
      mains[i] = isRow ? measured[i].w : measured[i].h;
      fixedSum += mains[i];
    }
  }

  const remain = Math.max(0, totalMain - fixedSum - gaps);
  if (weightSum > 0) {
    for (let i = 0; i < node.children.length; i++) {
      const c = node.children[i];
      if (c.flags === 3) {
        mains[i] = Math.floor((remain * Math.max(1, c.sizeValue)) / weightSum);
      } else if (c.flags === 2 && (c.kind === CCUI_CANVAS || c.kind === CCUI_COLUMN || c.kind === CCUI_ROW || c.kind === CCUI_STACK || c.kind === CCUI_LIST)) {
        mains[i] = Math.floor(remain / weightSum);
      }
    }
  }

  let cursor = isRow ? ix : iy;
  for (let i = 0; i < node.children.length; i++) {
    const c = node.children[i];
    const m = measured[i];
    const crossAlign = node.crossAlign ?? 3;
    let cw = isRow ? mains[i] : c.flags === 2 || crossAlign === 3 ? totalCross : Math.min(m.w, totalCross);
    let ch = isRow ? (c.flags === 2 || crossAlign === 3 ? totalCross : Math.min(m.h, totalCross)) : mains[i];
    let cx = isRow ? cursor : ix;
    let cy = isRow ? iy : cursor;
    if (!isRow && cw < totalCross) {
      if (crossAlign === 1) cx = ix + Math.floor((totalCross - cw) / 2);
      else if (crossAlign === 2) cx = ix + (totalCross - cw);
    } else if (isRow && ch < totalCross) {
      if (crossAlign === 1) cy = iy + Math.floor((totalCross - ch) / 2);
      else if (crossAlign === 2) cy = iy + (totalCross - ch);
    }
    layoutNode(c, cx, cy, cw, ch);
    cursor += mains[i] + gap;
  }
}

class RgbaSurface {
  constructor(
    readonly width: number,
    readonly height: number,
    readonly rgba: Uint8Array,
  ) {}

  clear(r: number, g: number, b: number): void {
    const d = this.rgba;
    for (let i = 0; i < d.length; i += 4) {
      d[i] = r;
      d[i + 1] = g;
      d[i + 2] = b;
      d[i + 3] = 255;
    }
  }

  setPixel(x: number, y: number, r: number, g: number, b: number, a = 255): void {
    if (x < 0 || y < 0 || x >= this.width || y >= this.height || a === 0) return;
    const idx = (y * this.width + x) * 4;
    if (a === 255) {
      this.rgba[idx] = r;
      this.rgba[idx + 1] = g;
      this.rgba[idx + 2] = b;
      this.rgba[idx + 3] = 255;
    } else {
      const inv = 255 - a;
      this.rgba[idx] = Math.floor((r * a + this.rgba[idx] * inv) / 255);
      this.rgba[idx + 1] = Math.floor((g * a + this.rgba[idx + 1] * inv) / 255);
      this.rgba[idx + 2] = Math.floor((b * a + this.rgba[idx + 2] * inv) / 255);
      this.rgba[idx + 3] = 255;
    }
  }

  fillRect(x: number, y: number, w: number, h: number, r: number, g: number, b: number): void {
    const x0 = Math.max(0, Math.floor(x));
    const y0 = Math.max(0, Math.floor(y));
    const x1 = Math.min(this.width, Math.floor(x + w));
    const y1 = Math.min(this.height, Math.floor(y + h));
    for (let py = y0; py < y1; py++) {
      let idx = (py * this.width + x0) * 4;
      for (let px = x0; px < x1; px++) {
        this.rgba[idx] = r;
        this.rgba[idx + 1] = g;
        this.rgba[idx + 2] = b;
        this.rgba[idx + 3] = 255;
        idx += 4;
      }
    }
  }

  strokeRect(x: number, y: number, w: number, h: number, r: number, g: number, b: number): void {
    if (w <= 0 || h <= 0) return;
    this.fillRect(x, y, w, 1, r, g, b);
    this.fillRect(x, y + h - 1, w, 1, r, g, b);
    this.fillRect(x, y, 1, h, r, g, b);
    this.fillRect(x + w - 1, y, 1, h, r, g, b);
  }

  drawLine(x0: number, y0: number, x1: number, y1: number, r: number, g: number, b: number): void {
    x0 = Math.round(x0);
    y0 = Math.round(y0);
    x1 = Math.round(x1);
    y1 = Math.round(y1);
    const dx = Math.abs(x1 - x0);
    const dy = -Math.abs(y1 - y0);
    const sx = x0 < x1 ? 1 : -1;
    const sy = y0 < y1 ? 1 : -1;
    let err = dx + dy;
    for (;;) {
      this.setPixel(x0, y0, r, g, b);
      if (x0 === x1 && y0 === y1) break;
      const e2 = 2 * err;
      if (e2 >= dy) {
        err += dy;
        x0 += sx;
      }
      if (e2 <= dx) {
        err += dx;
        y0 += sy;
      }
    }
  }

  drawText(
    text: string,
    x: number,
    y: number,
    fontSize: number,
    r: number,
    g: number,
    b: number,
    align = 0,
    boxWidth = 0,
  ): void {
    const scale = textScaleForSize(fontSize);
    const lines = text.split("\n");
    const lineH = Math.max(fontSize, 8 * scale);
    let cy = Math.floor(y);
    for (const line of lines) {
      const m = measureText(line, fontSize);
      let cx = Math.floor(x);
      if (boxWidth > 0) {
        if (align === 1) cx = Math.floor(x + Math.max(0, (boxWidth - m.w) / 2));
        else if (align === 2) cx = Math.floor(x + Math.max(0, boxWidth - m.w));
      }
      for (const ch of line) {
        const glyph = FONT5X7[ch];
        if (glyph) {
          for (let col = 0; col < 5; col++) {
            const bits = glyph[col];
            for (let row = 0; row < 7; row++) {
              if ((bits >> row) & 1) {
                this.fillRect(cx + col * scale, cy + row * scale, scale, scale, r, g, b);
              }
            }
          }
          cx += 6 * scale;
        } else if (ch.charCodeAt(0) > 127) {
          // Placeholder box for non-ASCII glyphs in pure software headless mode
          this.strokeRect(cx + 1, cy + 1, 10 * scale - 2, 7 * scale - 1, r, g, b);
          cx += 12 * scale;
        } else {
          cx += 6 * scale;
        }
      }
      cy += lineH;
    }
  }
}

function paintNode(
  surface: RgbaSurface,
  node: CcuiNode,
  resolveImage?: (handle: number) => CcuiImageBlob | null,
): void {
  if (node.kind === CCUI_TEXT) {
    surface.drawText(
      node.text ?? "",
      node.rectX,
      node.rectY,
      node.fontSize ?? 16,
      242,
      246,
      250,
      node.textAlign ?? 0,
      node.rectW,
    );
    return;
  }
  if (node.kind === CCUI_GAUGE) {
    const min = node.gaugeMin ?? 0;
    const max = node.gaugeMax ?? 100;
    const val = node.gaugeValue ?? 0;
    const ratio = max > min ? Math.max(0, Math.min(1, (val - min) / (max - min))) : 0;
    const barH = 18;
    const barY = node.rectY + 4;
    surface.fillRect(node.rectX, barY, node.rectW, barH, 38, 46, 56);
    surface.fillRect(node.rectX + 2, barY + 2, Math.floor((node.rectW - 4) * ratio), barH - 4, 46, 204, 152);
    if (node.gaugeLabel) {
      surface.drawText(node.gaugeLabel, node.rectX, barY + barH + 6, 14, 178, 190, 204, 1, node.rectW);
    }
    return;
  }
  if (node.kind === CCUI_CANVAS) {
    const ox = node.rectX;
    const oy = node.rectY;
    for (const cmd of node.commands ?? []) {
      const [r, g, b] = cmd.hasColor ? rgb565ToRgb(cmd.color565) : [235, 240, 248];
      if (cmd.kind === CCUI_CANVAS_LINE) {
        surface.drawLine(ox + cmd.x1, oy + cmd.y1, ox + cmd.x2, oy + cmd.y2, r, g, b);
      } else if (cmd.kind === CCUI_CANVAS_RECT) {
        const filled = (cmd.flags & 0x01) !== 0;
        if (filled) surface.fillRect(ox + cmd.x1, oy + cmd.y1, cmd.w, cmd.h, r, g, b);
        else surface.strokeRect(ox + cmd.x1, oy + cmd.y1, cmd.w, cmd.h, r, g, b);
      } else if (cmd.kind === CCUI_CANVAS_TEXT) {
        surface.drawText(cmd.text, ox + cmd.x1, oy + cmd.y1, cmd.fontSize || 16, r, g, b);
      } else if (cmd.kind === CCUI_CANVAS_SPRITE && cmd.pixels565) {
        const dv = new DataView(cmd.pixels565.buffer, cmd.pixels565.byteOffset, cmd.pixels565.byteLength);
        for (let py = 0; py < cmd.h; py++) {
          for (let px = 0; px < cmd.w; px++) {
            const p565 = dv.getUint16((py * cmd.w + px) * 2, true);
            if (cmd.hasColorKey && p565 === cmd.colorKey565) continue;
            const [sr, sg, sb] = rgb565ToRgb(p565);
            surface.setPixel(ox + cmd.x1 + px, oy + cmd.y1 + py, sr, sg, sb);
          }
        }
      } else if (cmd.kind === CCUI_CANVAS_FRAME && cmd.frameHandle && resolveImage) {
        const img = resolveImage(cmd.frameHandle);
        if (img) {
          for (let py = 0; py < img.height; py++) {
            for (let px = 0; px < img.width; px++) {
              const sIdx = (py * img.width + px) * 4;
              surface.setPixel(
                ox + cmd.x1 + px,
                oy + cmd.y1 + py,
                img.rgba[sIdx],
                img.rgba[sIdx + 1],
                img.rgba[sIdx + 2],
                img.rgba[sIdx + 3],
              );
            }
          }
        }
      }
    }
    return;
  }
  for (const child of node.children) {
    paintNode(surface, child, resolveImage);
  }
}

/**
 * Render a CCUI v2 payload into a physical RGBA8888 framebuffer.
 * When `mapping.compatCentered` is true (e.g. 480x480 Pocket app on 800x1280 D1001),
 * renders at crisp 480x480 then scales cleanly into the centered viewport with subtle framing.
 */
export function renderCcuiToRgba(
  ccuiBytes: Uint8Array,
  mapping: CcuiViewportMapping,
  targetRgba: Uint8Array,
  resolveImage?: (handle: number) => CcuiImageBlob | null,
): CcuiNode {
  const root = parseCcuiTree(ccuiBytes);
  layoutNode(root, 0, 0, mapping.logicalWidth, mapping.logicalHeight);

  if (!mapping.compatCentered) {
    const surface = new RgbaSurface(mapping.physicalWidth, mapping.physicalHeight, targetRgba);
    surface.clear(13, 17, 23);
    paintNode(surface, root, resolveImage);
    return root;
  }

  // Render logical 480x480 into scratch buffer, then scale into centered viewport on D1001 (800x1280).
  const logicalRgba = new Uint8Array(mapping.logicalWidth * mapping.logicalHeight * 4);
  const logicalSurface = new RgbaSurface(mapping.logicalWidth, mapping.logicalHeight, logicalRgba);
  logicalSurface.clear(13, 17, 23);
  paintNode(logicalSurface, root, resolveImage);

  const outer = new RgbaSurface(mapping.physicalWidth, mapping.physicalHeight, targetRgba);
  outer.clear(8, 11, 16);

  // Subtle top header & bottom hint bars in letterbox area
  outer.drawText("POCKET LUA  480x480 COMPAT", 0, Math.max(16, Math.floor(mapping.offsetY / 2) - 8), 16, 110, 126, 148, 1, mapping.physicalWidth);
  outer.strokeRect(
    Math.max(0, mapping.offsetX - 1),
    Math.max(0, mapping.offsetY - 1),
    Math.min(mapping.physicalWidth, mapping.drawWidth + 2),
    Math.min(mapping.physicalHeight, mapping.drawHeight + 2),
    42,
    54,
    70,
  );

  const dstW = mapping.drawWidth;
  const dstH = mapping.drawHeight;
  const srcW = mapping.logicalWidth;
  const srcH = mapping.logicalHeight;
  for (let dy = 0; dy < dstH; dy++) {
    const sy = Math.min(srcH - 1, Math.floor((dy * srcH) / dstH));
    const py = mapping.offsetY + dy;
    if (py < 0 || py >= mapping.physicalHeight) continue;
    for (let dx = 0; dx < dstW; dx++) {
      const sx = Math.min(srcW - 1, Math.floor((dx * srcW) / dstW));
      const px = mapping.offsetX + dx;
      if (px < 0 || px >= mapping.physicalWidth) continue;
      const sIdx = (sy * srcW + sx) * 4;
      const dIdx = (py * mapping.physicalWidth + px) * 4;
      targetRgba[dIdx] = logicalRgba[sIdx];
      targetRgba[dIdx + 1] = logicalRgba[sIdx + 1];
      targetRgba[dIdx + 2] = logicalRgba[sIdx + 2];
      targetRgba[dIdx + 3] = 255;
    }
  }
  return root;
}
