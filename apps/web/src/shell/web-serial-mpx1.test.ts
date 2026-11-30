// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from "vitest";
import {
  Mpx1StreamParser,
  encodeBase64Bytes,
  parseAppListDetail,
  parseDeviceStatusDetail,
  parseLogPageDetail,
  type Mpx1CaptureFrame,
  type Mpx1Response,
} from "./web-serial-mpx1.js";

const enc = new TextEncoder();

describe("Web Serial MPX1 Protocol Parser", () => {
  it("reconstructs fragmented MPX1 responses, raw logs, and binary JPEG capture frames with embedded newlines", () => {
    const responses: Mpx1Response[] = [];
    const captures: Mpx1CaptureFrame[] = [];
    const rawLines: string[] = [];

    const parser = new Mpx1StreamParser({
      onResponse: (r) => responses.push(r),
      onCapture: (f) => captures.push(f),
      onRawLine: (l) => rawLines.push(l),
    });

    // Synthetic JPEG payload deliberately containing \0, \n, and a fake END marker
    const fakeJpeg = new Uint8Array([
      0xff, 0xd8, 0x00, 0x0a,
      ...enc.encode("MICROPIXEL_CAPTURE_END 999\n"),
      0xff, 0xd9,
    ]);

    const part1 = enc.encode("I (100) local_control: ready\r\nMPX1 1 OK HELLO 1 3072 8388608\nMICROPIXEL_CAPTURE_BEGIN 7 800 1280 JPEG " + fakeJpeg.byteLength + "\n");
    const part2 = enc.encode("\nMICROPIXEL_CAPTURE_END 7\nMPX1 2 ERROR device_busy\n");

    const stream = new Uint8Array(part1.byteLength + fakeJpeg.byteLength + part2.byteLength);
    stream.set(part1, 0);
    stream.set(fakeJpeg, part1.byteLength);
    stream.set(part2, part1.byteLength + fakeJpeg.byteLength);

    // Feed in tiny 7-byte chunks to stress fragmentation handling
    for (let i = 0; i < stream.byteLength; i += 7) {
      parser.push(stream.subarray(i, Math.min(stream.byteLength, i + 7)));
    }

    expect(rawLines).toEqual(["I (100) local_control: ready"]);
    expect(responses).toEqual([
      { requestId: 1, ok: true, detail: "HELLO 1 3072 8388608" },
      { requestId: 2, ok: false, detail: "device_busy" },
    ]);
    expect(captures).toHaveLength(1);
    expect(captures[0].sequence).toBe(7);
    expect(captures[0].width).toBe(800);
    expect(captures[0].height).toBe(1280);
    expect(captures[0].format).toBe("JPEG");
    expect(captures[0].bytes).toEqual(fakeJpeg);
  });

  it("parses DEVICE_STATUS, APP_LIST, and LOG_PAGE upstream responses", () => {
    const verB64 = encodeBase64Bytes(enc.encode("0.9.6"));
    const boardB64 = encodeBase64Bytes(enc.encode("reterminal-d1001"));
    const chipB64 = encodeBase64Bytes(enc.encode("ESP32-P4"));
    const st = parseDeviceStatusDetail(
      `DEVICE_STATUS ${verB64} ${boardB64} ${chipB64} 42500 micropixel.snake running 11 4096000 25165824 262144 29360128 800 1280 1 1 1`,
    );
    expect(st).toEqual({
      firmwareVersion: "0.9.6",
      board: "reterminal-d1001",
      chip: "ESP32-P4",
      uptimeMs: 42500,
      activeAppId: "micropixel.snake",
      lifecycle: "running",
      appCount: 11,
      storeUsedBytes: 4096000,
      storeTotalBytes: 25165824,
      freeSramBytes: 262144,
      freePsramBytes: 29360128,
      displayWidth: 800,
      displayHeight: 1280,
      wifiAvailable: true,
      wifiEnabled: true,
      wifiConnected: true,
    });

    const nameB64 = encodeBase64Bytes(enc.encode("Juicy Snake"));
    const list = parseAppListDetail(
      `APP_LIST 1 1 500000 25165824 1 micropixel.snake,500000,${nameB64},1,running,abcd1234,0.1.1`,
    );
    expect(list?.apps).toEqual([
      {
        appId: "micropixel.snake",
        bundleSize: 500000,
        displayName: "Juicy Snake",
        active: true,
        lifecycle: "running",
        sha256: "abcd1234",
        version: "0.1.1",
      },
    ]);

    const msgB64 = encodeBase64Bytes(enc.encode("Hello D1001"));
    const logPage = parseLogPageDetail(`LOG_PAGE sess-1 10 0 1 1 10 123456 2 app micropixel.snake ${msgB64}`);
    expect(logPage?.entry).toEqual({
      sequence: 10,
      timestampUs: 123456,
      level: 2,
      source: "app",
      appId: "micropixel.snake",
      message: "Hello D1001",
    });
  });
});
