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

export interface BoardPeripheralsProfile {
  imu: false | "accel_only" | "6dof" | "optional_grove";
  magnetometer: boolean;
  haptics: boolean;
  power: boolean;
  battery: boolean;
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

const BOARD_MAP = new Map<string, BoardProfile>(
  (rawProfiles.boards as BoardProfile[]).map((b) => [b.id, b]),
);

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
