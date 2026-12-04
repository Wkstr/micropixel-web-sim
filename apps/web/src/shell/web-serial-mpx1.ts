// SPDX-License-Identifier: Apache-2.0
// Real Web Serial MPX1 & MICROPIXEL_CAPTURE client aligned with
// firmware/espressif/main/host/controller/local/local_control_agent.cpp.

export interface Mpx1Response {
  requestId: number;
  ok: boolean;
  detail: string;
}

export interface Mpx1CaptureFrame {
  sequence: number;
  width: number;
  height: number;
  format: string;
  bytes: Uint8Array;
}

export interface Mpx1DeviceStatus {
  firmwareVersion: string;
  board: string;
  chip: string;
  uptimeMs: number;
  activeAppId: string;
  lifecycle: string;
  appCount: number;
  storeUsedBytes: number;
  storeTotalBytes: number;
  freeSramBytes: number;
  freePsramBytes: number;
  displayWidth: number;
  displayHeight: number;
  wifiAvailable: boolean;
  wifiEnabled: boolean;
  wifiConnected: boolean;
}

export interface Mpx1DeviceApp {
  appId: string;
  bundleSize: number;
  displayName: string;
  active: boolean;
  lifecycle: string;
  sha256: string;
  version: string;
}

export interface Mpx1LogEntry {
  sequence: number;
  timestampUs: number;
  level: number;
  source: string;
  appId: string;
  message: string;
}

export interface Mpx1LogPage {
  session: string;
  nextSequence: number;
  truncated: boolean;
  hasMore: boolean;
  entry: Mpx1LogEntry | null;
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: false });

export function decodeBase64Utf8(b64: string): string {
  if (!b64) return "";
  try {
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return textDecoder.decode(bytes);
  } catch {
    return b64;
  }
}

export function encodeBase64Bytes(bytes: Uint8Array): string {
  let bin = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    const slice = bytes.subarray(i, Math.min(bytes.length, i + chunk));
    for (let j = 0; j < slice.length; j++) {
      bin += String.fromCharCode(slice[j]);
    }
  }
  return btoa(bin);
}

export function parseDeviceStatusDetail(detail: string): Mpx1DeviceStatus | null {
  const parts = detail.trim().split(/\s+/);
  if (parts[0] !== "DEVICE_STATUS" || parts.length < 17) return null;
  return {
    firmwareVersion: decodeBase64Utf8(parts[1]),
    board: decodeBase64Utf8(parts[2]),
    chip: decodeBase64Utf8(parts[3]),
    uptimeMs: Number(parts[4]) || 0,
    activeAppId: parts[5] === "-" ? "" : parts[5],
    lifecycle: parts[6],
    appCount: Number(parts[7]) || 0,
    storeUsedBytes: Number(parts[8]) || 0,
    storeTotalBytes: Number(parts[9]) || 0,
    freeSramBytes: Number(parts[10]) || 0,
    freePsramBytes: Number(parts[11]) || 0,
    displayWidth: Number(parts[12]) || 0,
    displayHeight: Number(parts[13]) || 0,
    wifiAvailable: parts[14] === "1",
    wifiEnabled: parts[15] === "1",
    wifiConnected: parts[16] === "1",
  };
}

export function parseAppListDetail(detail: string): {
  nextOffset: number;
  total: number;
  storeUsedBytes: number;
  storeTotalBytes: number;
  apps: Mpx1DeviceApp[];
} | null {
  const parts = detail.trim().split(/\s+/);
  if (parts[0] !== "APP_LIST" || parts.length < 6) return null;
  const nextOffset = Number(parts[1]) || 0;
  const total = Number(parts[2]) || 0;
  const storeUsedBytes = Number(parts[3]) || 0;
  const storeTotalBytes = Number(parts[4]) || 0;
  const count = Number(parts[5]) || 0;
  const apps: Mpx1DeviceApp[] = [];
  for (let i = 0; i < count && 6 + i < parts.length; i++) {
    const fields = parts[6 + i].split(",");
    if (fields.length < 7) continue;
    apps.push({
      appId: fields[0],
      bundleSize: Number(fields[1]) || 0,
      displayName: decodeBase64Utf8(fields[2]) || fields[0],
      active: fields[3] === "1",
      lifecycle: fields[4],
      sha256: fields[5],
      version: fields[6],
    });
  }
  return { nextOffset, total, storeUsedBytes, storeTotalBytes, apps };
}

export function parseLogPageDetail(detail: string): Mpx1LogPage | null {
  const parts = detail.trim().split(/\s+/);
  if (parts[0] !== "LOG_PAGE" || parts.length < 6) return null;
  const session = parts[1];
  const nextSequence = Number(parts[2]) || 0;
  const truncated = parts[3] === "1";
  const hasMore = parts[4] === "1";
  const hasEntry = parts[5] === "1";
  if (!hasEntry || parts.length < 12) {
    return { session, nextSequence, truncated, hasMore, entry: null };
  }
  return {
    session,
    nextSequence,
    truncated,
    hasMore,
    entry: {
      sequence: Number(parts[6]) || 0,
      timestampUs: Number(parts[7]) || 0,
      level: Number(parts[8]) || 0,
      source: parts[9],
      appId: parts[10] === "-" ? "" : parts[10],
      message: decodeBase64Utf8(parts[11]),
    },
  };
}

export interface Mpx1StreamCallbacks {
  onResponse(resp: Mpx1Response): void;
  onCapture(frame: Mpx1CaptureFrame): void;
  onRawLine(line: string): void;
}

/**
 * Binary-safe streaming parser for interleaved ESP-IDF console lines,
 * `MPX1 <id> OK|ERROR <detail>` lines, and binary `MICROPIXEL_CAPTURE_BEGIN` JPEG frames.
 */
export class Mpx1StreamParser {
  private readonly cb: Mpx1StreamCallbacks;
  private buffer = new Uint8Array(0);
  private pendingCapture: {
    sequence: number;
    width: number;
    height: number;
    format: string;
    expectedBytes: number;
  } | null = null;

  constructor(callbacks: Mpx1StreamCallbacks) {
    this.cb = callbacks;
  }

  reset(): void {
    this.buffer = new Uint8Array(0);
    this.pendingCapture = null;
  }

  push(chunk: Uint8Array): void {
    if (chunk.byteLength === 0) return;
    const merged = new Uint8Array(this.buffer.byteLength + chunk.byteLength);
    merged.set(this.buffer, 0);
    merged.set(chunk, this.buffer.byteLength);
    this.buffer = merged;

    while (this.buffer.byteLength > 0) {
      if (this.pendingCapture) {
        if (this.buffer.byteLength < this.pendingCapture.expectedBytes) {
          return;
        }
        const jpeg = this.buffer.slice(0, this.pendingCapture.expectedBytes);
        const meta = this.pendingCapture;
        this.buffer = this.buffer.slice(this.pendingCapture.expectedBytes);
        this.pendingCapture = null;
        this.cb.onCapture({
          sequence: meta.sequence,
          width: meta.width,
          height: meta.height,
          format: meta.format,
          bytes: jpeg,
        });
        continue;
      }

      const nlIndex = this.buffer.indexOf(0x0a); // '\n'
      if (nlIndex === -1) {
        // Bound runaway partial line memory (64 KiB)
        if (this.buffer.byteLength > 65536) {
          this.buffer = this.buffer.slice(-4096);
        }
        return;
      }

      const lineBytes = this.buffer.subarray(0, nlIndex);
      this.buffer = this.buffer.slice(nlIndex + 1);
      const line = textDecoder.decode(lineBytes).replace(/\r$/, "");
      if (!line) continue;

      if (line.startsWith("MICROPIXEL_CAPTURE_BEGIN ")) {
        const parts = line.split(/\s+/);
        if (parts.length >= 6) {
          const sequence = Number(parts[1]) || 0;
          const width = Number(parts[2]) || 0;
          const height = Number(parts[3]) || 0;
          const format = parts[4];
          const expectedBytes = Number(parts[5]) || 0;
          if (expectedBytes > 0 && expectedBytes <= 4 * 1024 * 1024) {
            this.pendingCapture = { sequence, width, height, format, expectedBytes };
            continue;
          }
        }
      }

      if (line.startsWith("MICROPIXEL_CAPTURE_END ")) {
        continue;
      }

      const mpxIdx = line.indexOf("MPX1 ");
      if (mpxIdx !== -1) {
        if (mpxIdx > 0) {
          this.cb.onRawLine(line.slice(0, mpxIdx));
        }
        const mpxPart = line.slice(mpxIdx);
        const m = /^MPX1\s+(\d+)\s+(OK|ERROR)\s*(.*)$/.exec(mpxPart);
        if (m) {
          this.cb.onResponse({
            requestId: Number(m[1]),
            ok: m[2] === "OK",
            detail: m[3] ?? "",
          });
          continue;
        }
      }

      this.cb.onRawLine(line);
    }
  }
}

interface SerialPortLike {
  open(options: { baudRate: number }): Promise<void>;
  close(): Promise<void>;
  readable: ReadableStream<Uint8Array> | null;
  writable: WritableStream<Uint8Array> | null;
}

interface NavigatorSerialLike {
  requestPort(): Promise<SerialPortLike>;
}

export interface WebSerialClientCallbacks {
  onRawLine?(line: string): void;
  onDisconnect?(): void;
}

export class WebSerialMpx1Client {
  private port: SerialPortLike | null = null;
  private reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  private writer: WritableStreamDefaultWriter<Uint8Array> | null = null;
  private readonly parser: Mpx1StreamParser;
  private readonly callbacks: WebSerialClientCallbacks;
  private nextRequestId = 1;
  private chunkSize = 3072;
  private maxPackageBytes = 8 * 1024 * 1024;
  private pendingRequests = new Map<
    number,
    { resolve: (resp: Mpx1Response) => void; reject: (err: Error) => void; timer: number }
  >();
  private captureWaiter: {
    resolve: (frame: Mpx1CaptureFrame) => void;
    reject: (err: Error) => void;
    timer: number;
  } | null = null;

  constructor(callbacks: WebSerialClientCallbacks = {}) {
    this.callbacks = callbacks;
    this.parser = new Mpx1StreamParser({
      onResponse: (resp) => {
        const waiter = this.pendingRequests.get(resp.requestId);
        if (waiter) {
          this.pendingRequests.delete(resp.requestId);
          window.clearTimeout(waiter.timer);
          waiter.resolve(resp);
        }
      },
      onCapture: (frame) => {
        if (this.captureWaiter) {
          const w = this.captureWaiter;
          this.captureWaiter = null;
          window.clearTimeout(w.timer);
          w.resolve(frame);
        }
      },
      onRawLine: (line) => {
        this.callbacks.onRawLine?.(line);
      },
    });
  }

  static isSupported(): boolean {
    return typeof navigator !== "undefined" && "serial" in navigator;
  }

  isConnected(): boolean {
    return this.port !== null && this.writer !== null;
  }

  async connect(baudRate = 115200): Promise<{ chunkSize: number; maxPackageBytes: number }> {
    if (!WebSerialMpx1Client.isSupported()) {
      throw new Error("Web Serial API is not supported in this browser");
    }
    if (this.isConnected()) {
      await this.disconnect();
    }
    const serial = (navigator as unknown as { serial: NavigatorSerialLike }).serial;
    const port = await serial.requestPort();
    await port.open({ baudRate });
    this.port = port;
    this.parser.reset();
    if (!port.readable || !port.writable) {
      await this.disconnect();
      throw new Error("Selected USB serial port has no readable/writable streams");
    }
    this.reader = port.readable.getReader();
    this.writer = port.writable.getWriter();
    void this.readLoop();

    // Perform MPX1 HELLO handshake
    const hello = await this.sendCommand("HELLO", [], 6000);
    if (!hello.ok) {
      throw new Error(`MPX1 HELLO failed: ${hello.detail}`);
    }
    const parts = hello.detail.trim().split(/\s+/);
    if (parts[0] === "HELLO" && parts.length >= 4) {
      this.chunkSize = Math.max(256, Math.min(3072, Number(parts[2]) || 3072));
      this.maxPackageBytes = Number(parts[3]) || 8 * 1024 * 1024;
    }
    return { chunkSize: this.chunkSize, maxPackageBytes: this.maxPackageBytes };
  }

  async disconnect(): Promise<void> {
    this.rejectAllPending("USB device disconnected");
    try {
      await this.reader?.cancel();
    } catch {
      // ignore
    }
    try {
      this.reader?.releaseLock();
    } catch {
      // ignore
    }
    try {
      this.writer?.releaseLock();
    } catch {
      // ignore
    }
    try {
      await this.port?.close();
    } catch {
      // ignore
    }
    this.reader = null;
    this.writer = null;
    this.port = null;
  }

  private rejectAllPending(reason: string): void {
    const err = new Error(reason);
    for (const waiter of this.pendingRequests.values()) {
      window.clearTimeout(waiter.timer);
      waiter.reject(err);
    }
    this.pendingRequests.clear();
    if (this.captureWaiter) {
      window.clearTimeout(this.captureWaiter.timer);
      this.captureWaiter.reject(err);
      this.captureWaiter = null;
    }
  }

  private async readLoop(): Promise<void> {
    const reader = this.reader;
    if (!reader) return;
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        if (value) this.parser.push(value);
      }
    } catch {
      // Port unplugged or canceled
    } finally {
      if (this.reader === reader) {
        await this.disconnect();
        this.callbacks.onDisconnect?.();
      }
    }
  }

  private async writeLine(line: string): Promise<void> {
    if (!this.writer) throw new Error("Not connected to USB device");
    const payload = textEncoder.encode(`${line}\n`);
    const sliceSize = 512;
    if (payload.byteLength <= sliceSize) {
      await this.writer.write(payload);
      return;
    }
    for (let i = 0; i < payload.byteLength; i += sliceSize) {
      await this.writer.write(payload.subarray(i, Math.min(payload.byteLength, i + sliceSize)));
    }
  }

  async sendCommand(operation: string, args: string[] = [], timeoutMs = 15000): Promise<Mpx1Response> {
    const requestId = this.nextRequestId++;
    const suffix = args.length > 0 ? ` ${args.join(" ")}` : "";
    const promise = new Promise<Mpx1Response>((resolve, reject) => {
      const timer = window.setTimeout(() => {
        this.pendingRequests.delete(requestId);
        reject(new Error(`MPX1 ${operation} timed out (${timeoutMs}ms)`));
      }, timeoutMs);
      this.pendingRequests.set(requestId, { resolve, reject, timer });
    });
    await this.writeLine(`MPX1 ${requestId} ${operation}${suffix}`);
    return await promise;
  }

  async getDeviceStatus(): Promise<Mpx1DeviceStatus> {
    const resp = await this.sendCommand("DEVICE_STATUS");
    if (!resp.ok) throw new Error(resp.detail || "DEVICE_STATUS failed");
    const parsed = parseDeviceStatusDetail(resp.detail);
    if (!parsed) throw new Error(`Unexpected DEVICE_STATUS response: ${resp.detail}`);
    return parsed;
  }

  async listAllApps(): Promise<Mpx1DeviceApp[]> {
    const all: Mpx1DeviceApp[] = [];
    let offset = 0;
    for (let guard = 0; guard < 32; guard++) {
      const resp = await this.sendCommand("APP_LIST", [String(offset)]);
      if (!resp.ok) throw new Error(resp.detail || "APP_LIST failed");
      const page = parseAppListDetail(resp.detail);
      if (!page) throw new Error(`Unexpected APP_LIST response: ${resp.detail}`);
      all.push(...page.apps);
      if (page.nextOffset >= page.total || page.apps.length === 0) break;
      offset = page.nextOffset;
    }
    return all;
  }

  async startApp(appId: string): Promise<void> {
    const resp = await this.sendCommand("APP_START", [appId], 30000);
    if (!resp.ok) throw new Error(resp.detail || "APP_START failed");
  }

  async stopApp(appId?: string): Promise<void> {
    const resp = await this.sendCommand("APP_STOP", appId ? [appId] : [], 15000);
    if (!resp.ok) throw new Error(resp.detail || "APP_STOP failed");
  }

  async uninstallApp(appId: string): Promise<void> {
    const resp = await this.sendCommand("APP_UNINSTALL", [appId], 30000);
    if (!resp.ok) throw new Error(resp.detail || "APP_UNINSTALL failed");
  }

  async reboot(): Promise<void> {
    const resp = await this.sendCommand("DEVICE_REBOOT", [], 5000);
    if (!resp.ok) throw new Error(resp.detail || "DEVICE_REBOOT failed");
  }

  async readLogPage(session: string, afterSequence: number, source = "all"): Promise<Mpx1LogPage> {
    const resp = await this.sendCommand("LOG_READ", [session || "-", String(afterSequence), source], 5000);
    if (!resp.ok) throw new Error(resp.detail || "LOG_READ failed");
    const parsed = parseLogPageDetail(resp.detail);
    if (!parsed) throw new Error(`Unexpected LOG_READ response: ${resp.detail}`);
    return parsed;
  }

  async captureScreenshot(timeoutMs = 15000): Promise<Mpx1CaptureFrame> {
    if (!this.writer) throw new Error("Not connected to USB device");
    if (this.captureWaiter) throw new Error("Screenshot capture already in progress");
    const promise = new Promise<Mpx1CaptureFrame>((resolve, reject) => {
      const timer = window.setTimeout(() => {
        this.captureWaiter = null;
        reject(new Error(`Hardware screenshot timed out (${timeoutMs}ms)`));
      }, timeoutMs);
      this.captureWaiter = { resolve, reject, timer };
    });
    await this.writeLine("MICROPIXEL_CAPTURE");
    return await promise;
  }

  async installMpk(
    appId: string,
    bytes: Uint8Array,
    onProgress?: (percent: number) => void,
  ): Promise<void> {
    if (bytes.byteLength === 0 || bytes.byteLength > this.maxPackageBytes) {
      throw new Error(`Invalid .mpk size (${bytes.byteLength} bytes)`);
    }
    const digestBuf = await crypto.subtle.digest("SHA-256", bytes as BufferSource);
    const sha256 = Array.from(new Uint8Array(digestBuf))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");

    // Firmware expects all APP_INSTALL_* calls in one install session to share the SAME requestId
    const sessionReqId = this.nextRequestId++;
    const sendWithId = async (op: string, args: string[], timeoutMs = 30000): Promise<Mpx1Response> => {
      const suffix = args.length > 0 ? ` ${args.join(" ")}` : "";
      const p = new Promise<Mpx1Response>((resolve, reject) => {
        const timer = window.setTimeout(() => {
          this.pendingRequests.delete(sessionReqId);
          reject(new Error(`MPX1 ${op} timed out`));
        }, timeoutMs);
        this.pendingRequests.set(sessionReqId, { resolve, reject, timer });
      });
      await this.writeLine(`MPX1 ${sessionReqId} ${op}${suffix}`);
      return await p;
    };

    const begin = await sendWithId("APP_INSTALL_BEGIN", [appId, String(bytes.byteLength), sha256], 60000);
    if (!begin.ok) throw new Error(`APP_INSTALL_BEGIN failed: ${begin.detail}`);
    onProgress?.(1);

    try {
      let offset = 0;
      while (offset < bytes.byteLength) {
        const end = Math.min(bytes.byteLength, offset + this.chunkSize);
        const b64 = encodeBase64Bytes(bytes.subarray(offset, end));
        let res: Mpx1Response | null = null;
        let lastErr: unknown = null;
        for (let attempt = 0; attempt < 3; attempt++) {
          try {
            if (attempt > 0) {
              // Flush any partial line on device RX framer before retrying the chunk
              await this.writeLine("");
            }
            res = await sendWithId("APP_INSTALL_CHUNK", [String(offset), b64], 15000);
            break;
          } catch (e) {
            lastErr = e;
          }
        }
        if (!res) {
          throw (lastErr instanceof Error ? lastErr : new Error(`MPX1 APP_INSTALL_CHUNK timed out at ${offset}`));
        }
        if (!res.ok) {
          // If a retry returned invalid_install_chunk after an earlier ACK was lost,
          // the device already advanced received_bytes to `end`; only fail if not retried.
          if (res.detail.includes("invalid_install_chunk") && lastErr !== null) {
            offset = end;
            onProgress?.(Math.min(99, Math.round((offset / bytes.byteLength) * 99)));
            continue;
          }
          throw new Error(`APP_INSTALL_CHUNK failed at ${offset}: ${res.detail}`);
        }
        offset = end;
        onProgress?.(Math.min(99, Math.round((offset / bytes.byteLength) * 99)));
      }
      const commit = await sendWithId("APP_INSTALL_COMMIT", [], 60000);
      if (!commit.ok) throw new Error(`APP_INSTALL_COMMIT failed: ${commit.detail}`);
      onProgress?.(100);
    } catch (err) {
      try {
        await sendWithId("APP_INSTALL_ABORT", [], 5000);
      } catch {
        // ignore abort error
      }
      throw err;
    }
  }
}
