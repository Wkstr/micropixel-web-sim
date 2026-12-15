// SPDX-License-Identifier: Apache-2.0
import rawProfiles from "./board-profiles.generated.json" with { type: "json" };

export interface SafeInset {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

export interface BoardDisplayProfile {
  width: number;
  height: number;
  pixelFormat: "RGB565" | "BGR888";
  byteSwapped: boolean;
  directScanout: boolean;
  refreshHz: number;
  shape: "rect" | "rounded" | "circle";
  cornerRadiusPx: number;
  safeInset: SafeInset;
}

export interface BoardInputProfile {
  maxTouchPoints: number;
  hasPressure: boolean;
  keys: string[];
  hasAxisEvents: boolean;
  knob: { rotary: boolean; centerPress: boolean; longPressPowerOff: boolean } | null;
  powerKey: { label: string; longPressMs: number } | null;
}

export interface BoardAudioProfile {
  supported: boolean;
  sampleRateHz: number;
  codec: string | null;
}

export interface BoardCameraProfile {
  sensor: string;
  width: number;
  height: number;
  defaultPreviewWidth: number;
  defaultPreviewHeight: number;
}

export interface BoardPeripheralsProfile {
  imu: false | "accel_only" | "6dof" | "optional_grove";
  magnetometer: boolean;
  haptics: boolean;
  power: boolean;
  battery: boolean;
  batteryFuelGauge?: string | null;
  rtc?: string | null;
  camera?: BoardCameraProfile | false | null;
  gpioPins: number[];
  wifi: boolean;
  cellular: boolean;
}

export interface BoardProfile {
  id: string;
  mcu: string;
  name: string;
  description: string;
  layoutProfile: string;
  fontProfile: "compact" | "medium" | "large";
  display: BoardDisplayProfile | null;
  input: BoardInputProfile;
  audio: BoardAudioProfile;
  storage: { appStoreBytes: number; removableSd: boolean };
  peripherals: BoardPeripheralsProfile;
  skin: string | null;
}

export const DEFAULT_BOARD_ID: string = rawProfiles.defaultBoardId;

const XIAO_POCKET_PROFILE: BoardProfile = {
  id: "xiao-pocket",
  mcu: "ESP32-S31",
  name: "Seeed XIAO Pocket",
  description: "ESP32-S31 480x480 AMOLED square pocket handheld (Lua 5.4 / CodeCraft)",
  layoutProfile: "square_480",
  fontProfile: "medium",
  display: {
    width: 480,
    height: 480,
    pixelFormat: "RGB565",
    byteSwapped: false,
    directScanout: true,
    refreshHz: 60,
    shape: "rounded",
    cornerRadiusPx: 20,
    safeInset: { top: 8, right: 8, bottom: 20, left: 8 },
  },
  input: {
    maxTouchPoints: 5,
    hasPressure: false,
    keys: ["home", "user1", "user2"],
    hasAxisEvents: false,
    knob: null,
    powerKey: { label: "Power", longPressMs: 1500 },
  },
  audio: { supported: true, sampleRateHz: 16000, codec: "TLV320AIC3104" },
  storage: { appStoreBytes: 16 * 1024 * 1024, removableSd: true },
  peripherals: {
    imu: "6dof",
    magnetometer: true,
    haptics: true,
    power: true,
    battery: true,
    camera: {
      sensor: "OV5640",
      width: 1280,
      height: 720,
      defaultPreviewWidth: 480,
      defaultPreviewHeight: 480,
    },
    gpioPins: [],
    wifi: true,
    cellular: false,
  },
  skin: null,
};

const BOARD_MAP = new Map<string, BoardProfile>([
  ...(rawProfiles.boards as BoardProfile[]).map((b): [string, BoardProfile] => [b.id, b]),
  [XIAO_POCKET_PROFILE.id, XIAO_POCKET_PROFILE],
]);

export function listBoardProfiles(): BoardProfile[] {
  return [...BOARD_MAP.values()];
}

export function getBoardProfile(id: string): BoardProfile {
  const found = BOARD_MAP.get(id);
  if (!found) {
    throw new Error(`Unknown board profile: ${id}`);
  }
  return found;
}

export function fontProfileIndex(profile: BoardProfile["fontProfile"]): number {
  switch (profile) {
    case "compact":
      return 0;
    case "medium":
      return 1;
    case "large":
      return 2;
  }
}
