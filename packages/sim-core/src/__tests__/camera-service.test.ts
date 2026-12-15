// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from "vitest";
import {
  ABI_CONSTANTS,
  CameraMethod,
  DeviceKind,
  ServiceId,
  Status,
  VirtualPeripheralBackend,
  encodeRgb565LeToJpeg,
  getBoardProfile,
  renderSyntheticCameraRgb565Le,
} from "../index.js";

describe("D1001 hardware profile & camera service", () => {
  it("exposes SC2356 camera, BQ27220 fuel gauge, PCF8563 RTC, and removable SD on reterminal-d1001", () => {
    const d1001 = getBoardProfile("reterminal-d1001");
    expect(d1001.peripherals.camera).toEqual({
      sensor: "SC2356",
      width: 1280,
      height: 720,
      defaultPreviewWidth: 480,
      defaultPreviewHeight: 480,
    });
    expect(d1001.peripherals.batteryFuelGauge).toBe("BQ27220");
    expect(d1001.peripherals.rtc).toBe("PCF8563");
    expect(d1001.storage.removableSd).toBe(true);

    const nullBoard = getBoardProfile("null");
    expect(nullBoard.peripherals.camera).toBeUndefined();
    expect(nullBoard.storage.removableSd).toBe(false);
  });

  it("enumerates CAMERA and STORAGE logical devices and captures RGB565 + valid Baseline JPEG", () => {
    const d1001 = getBoardProfile("reterminal-d1001");
    const backend = new VirtualPeripheralBackend(d1001);

    expect(backend.hasCamera()).toBe(true);
    const camDevs = backend.listDevices(DeviceKind.MICROPIXEL_DEVICE_KIND_CAMERA).devices;
    expect(camDevs.length).toBe(1);
    expect(camDevs[0].name).toBe("SC2356");

    const sdDevs = backend.listDevices(DeviceKind.MICROPIXEL_DEVICE_KIND_STORAGE).devices;
    expect(sdDevs.length).toBe(1);
    expect(sdDevs[0].name).toBe("sd0");

    // Capture before open returns STALE_STATE
    const beforeOpen = backend.captureCameraFrame(1000, 1000n);
    expect(beforeOpen.status).toBe(Status.MICROPIXEL_STATUS_STALE_STATE);

    const opened = backend.openCamera(320, 240);
    expect(opened.status).toBe(Status.MICROPIXEL_STATUS_OK);
    expect(opened.width).toBe(320);
    expect(opened.height).toBe(240);

    const frame = backend.captureCameraFrame(1000, 200_000n);
    expect(frame.status).toBe(Status.MICROPIXEL_STATUS_OK);
    expect(frame.width).toBe(320);
    expect(frame.height).toBe(240);
    expect(frame.pixels?.byteLength).toBe(320 * 240 * 2);

    // JPEG capture (hot while preview is open)
    const jpegRes = backend.captureCameraJpeg(160, 120, 80, 1000, 300_000n);
    expect(jpegRes.status).toBe(Status.MICROPIXEL_STATUS_OK);
    expect(jpegRes.width).toBe(160);
    expect(jpegRes.height).toBe(120);
    expect(jpegRes.jpeg).toBeDefined();
    const jpg = jpegRes.jpeg!;
    expect(jpg.byteLength).toBeGreaterThan(500);
    // Verify SOI (FF D8) and EOI (FF D9)
    expect(jpg[0]).toBe(0xff);
    expect(jpg[1]).toBe(0xd8);
    expect(jpg[jpg.byteLength - 2]).toBe(0xff);
    expect(jpg[jpg.byteLength - 1]).toBe(0xd9);

    expect(backend.closeCamera()).toBe(Status.MICROPIXEL_STATUS_OK);
    expect(backend.captureCameraFrame(1000, 400_000n).status).toBe(Status.MICROPIXEL_STATUS_STALE_STATE);
  });

  it("supports external RGBA frame injection (browser webcam path)", () => {
    const d1001 = getBoardProfile("reterminal-d1001");
    const backend = new VirtualPeripheralBackend(d1001);
    // Solid pure red 16x16 RGBA frame
    const rgba = new Uint8Array(16 * 16 * 4);
    for (let i = 0; i < rgba.length; i += 4) {
      rgba[i] = 255;
      rgba[i + 1] = 0;
      rgba[i + 2] = 0;
      rgba[i + 3] = 255;
    }
    backend.setExternalCameraFrame({ rgba, width: 16, height: 16, timestampMs: 1 });
    expect(backend.openCamera(8, 8).status).toBe(Status.MICROPIXEL_STATUS_OK);
    const frame = backend.captureCameraFrame(1000, 1000n);
    expect(frame.status).toBe(Status.MICROPIXEL_STATUS_OK);
    // Pure red in RGB565_LE is 0xF800 -> [0x00, 0xF8]
    expect(frame.pixels![0]).toBe(0x00);
    expect(frame.pixels![1]).toBe(0xf8);
  });

  it("matches ABI constants for MICROPIXEL_SERVICE_CAMERA", () => {
    expect(ServiceId.MICROPIXEL_SERVICE_CAMERA).toBe(24);
    expect(ABI_CONSTANTS.MICROPIXEL_CAMERA_INTERFACE_MAJOR).toBe(1);
    expect(ABI_CONSTANTS.MICROPIXEL_CAMERA_MAX_RESPONSE_BYTES).toBe(1310720);
    expect(CameraMethod.MICROPIXEL_CAMERA_METHOD_CAPTURE_JPEG).toBe(4);
    const rgb = renderSyntheticCameraRgb565Le(64, 48, { frameIndex: 1, nowUs: 50_000n });
    const jpg = encodeRgb565LeToJpeg(rgb, 64, 48, 75);
    expect(jpg[0]).toBe(0xff);
    expect(jpg[1]).toBe(0xd8);
    expect(jpg[jpg.byteLength - 2]).toBe(0xff);
    expect(jpg[jpg.byteLength - 1]).toBe(0xd9);
  });

  it("supports persistent camera album save, list, read, and delete", () => {
    const d1001 = getBoardProfile("reterminal-d1001");
    const backend = new VirtualPeripheralBackend(d1001);

    const empty = backend.listCameraPhotos();
    expect(empty.status).toBe(Status.MICROPIXEL_STATUS_OK);
    expect(empty.onRemovableSd).toBe(true);
    expect(empty.photos.length).toBe(0);

    const thumb = new Uint8Array([1, 2, 3, 4]);
    const jpeg = new Uint8Array([0xff, 0xd8, 0x11, 0x22, 0xff, 0xd9]);
    const saved = backend.saveCameraPhoto({
      jpegWidth: 640,
      jpegHeight: 480,
      thumbWidth: 2,
      thumbHeight: 1,
      filterId: 2,
      flags: ABI_CONSTANTS.MICROPIXEL_CAMERA_PHOTO_FLAG_JPEG_VERIFIED,
      thumb,
      jpeg,
    });
    expect(saved.status).toBe(Status.MICROPIXEL_STATUS_OK);
    expect(saved.onRemovableSd).toBe(true);
    expect(saved.photoId).toBe(1);

    const listed = backend.listCameraPhotos();
    expect(listed.photos.length).toBe(1);
    expect(listed.photos[0].photoId).toBe(1);
    expect(listed.photos[0].filterId).toBe(2);

    const readThumb = backend.readCameraPhoto(1, ABI_CONSTANTS.MICROPIXEL_CAMERA_PHOTO_PART_THUMB);
    expect(readThumb.status).toBe(Status.MICROPIXEL_STATUS_OK);
    expect(Array.from(readThumb.data!)).toEqual([1, 2, 3, 4]);

    const readJpeg = backend.readCameraPhoto(1, ABI_CONSTANTS.MICROPIXEL_CAMERA_PHOTO_PART_JPEG);
    expect(readJpeg.status).toBe(Status.MICROPIXEL_STATUS_OK);
    expect(Array.from(readJpeg.data!)).toEqual([0xff, 0xd8, 0x11, 0x22, 0xff, 0xd9]);

    expect(backend.deleteCameraPhoto(1)).toBe(Status.MICROPIXEL_STATUS_OK);
    expect(backend.listCameraPhotos().photos.length).toBe(0);
    expect(backend.deleteCameraPhoto(1)).toBe(Status.MICROPIXEL_STATUS_NOT_FOUND);
  });
});
