#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
"""Generate authoritative board-profiles.generated.json for the MicroPixel Web Simulator."""

from __future__ import annotations

import argparse
import json
import os
import sys
from pathlib import Path
from typing import Any

REPO_ROOT = Path(__file__).resolve().parent.parent
DEFAULT_MICROPIXEL_ROOT = Path(os.environ.get("MICROPIXEL_ROOT", str(REPO_ROOT.parent / "micropixel"))).expanduser()
DEFAULT_OUTPUT = REPO_ROOT / "packages" / "sim-core" / "src" / "boards" / "board-profiles.generated.json"

# Board hardware specs aligned with firmware/espressif/main/platform/boards/*/board_config.hpp & platform.cpp
BOARD_SPECS: dict[str, dict[str, Any]] = {
    "reterminal-d1001": {
        "name": "Seeed reTerminal D1001",
        "layoutProfile": "portrait_800x1280",
        "fontProfile": "large",
        "display": {
            "width": 800,
            "height": 1280,
            "pixelFormat": "RGB565",
            "byteSwapped": False,
            "directScanout": True,
            "refreshHz": 51,
            "shape": "rect",
            "cornerRadiusPx": 12,
            "safeInset": {"top": 0, "right": 0, "bottom": 0, "left": 0},
        },
        "input": {
            "maxTouchPoints": 3,
            "hasPressure": False,
            "keys": ["CONFIRM", "BACK", "MENU"],
            "hasAxisEvents": True,
            "knob": None,
            "powerKey": {"label": "Green Power Key", "longPressMs": 1000},
        },
        "audio": {"supported": True, "sampleRateHz": 16000, "codec": "ES8311"},
        "storage": {"appStoreBytes": 25165824, "removableSd": True},
        "peripherals": {
            "imu": "6dof",
            "magnetometer": False,
            "haptics": False,
            "power": True,
            "battery": True,
            "batteryFuelGauge": "BQ27220",
            "rtc": "PCF8563",
            "camera": {
                "sensor": "SC2356",
                "width": 1280,
                "height": 720,
                "defaultPreviewWidth": 480,
                "defaultPreviewHeight": 480,
            },
            "gpioPins": [],
            "wifi": True,
            "cellular": False,
        },
        "skin": "skins/reterminal-d1001.json",
    },
    "metalio-claw4": {
        "name": "Metalio-Claw4",
        "layoutProfile": "square_720",
        "fontProfile": "large",
        "display": {
            "width": 720,
            "height": 720,
            "pixelFormat": "BGR888",
            "byteSwapped": False,
            "directScanout": True,
            "refreshHz": 60,
            "shape": "rect",
            "cornerRadiusPx": 16,
            "safeInset": {"top": 0, "right": 0, "bottom": 0, "left": 0},
        },
        "input": {
            "maxTouchPoints": 5,
            "hasPressure": False,
            "keys": ["UP", "DOWN", "LEFT", "RIGHT", "CONFIRM", "BACK", "MENU"],
            "hasAxisEvents": True,
            "knob": None,
            "powerKey": {"label": "Power Key", "longPressMs": 1000},
        },
        "audio": {"supported": True, "sampleRateHz": 16000, "codec": "I2S+BT"},
        "storage": {"appStoreBytes": 25165824, "removableSd": False},
        "peripherals": {
            "imu": "accel_only",
            "magnetometer": True,
            "haptics": True,
            "power": True,
            "battery": True,
            "gpioPins": [1, 2, 3, 4],
            "wifi": True,
            "cellular": True,
        },
        "skin": None,
    },
    "m5stack-tab5": {
        "name": "M5Stack Tab5",
        "layoutProfile": "portrait_720x1280",
        "fontProfile": "large",
        "display": {
            "width": 720,
            "height": 1280,
            "pixelFormat": "RGB565",
            "byteSwapped": False,
            "directScanout": True,
            "refreshHz": 60,
            "shape": "rect",
            "cornerRadiusPx": 12,
            "safeInset": {"top": 0, "right": 0, "bottom": 0, "left": 0},
        },
        "input": {
            "maxTouchPoints": 5,
            "hasPressure": False,
            "keys": ["UP", "DOWN", "LEFT", "RIGHT", "CONFIRM", "BACK", "MENU"],
            "hasAxisEvents": True,
            "knob": None,
            "powerKey": None,
        },
        "audio": {"supported": True, "sampleRateHz": 16000, "codec": "ES8388"},
        "storage": {"appStoreBytes": 8388608, "removableSd": True},
        "peripherals": {
            "imu": "6dof",
            "magnetometer": False,
            "haptics": False,
            "power": True,
            "battery": True,
            "rtc": "RX8130",
            "gpioPins": [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 53, 54],
            "wifi": True,
            "cellular": False,
        },
        "skin": None,
    },
    "ksdiy-p4c5": {
        "name": "KSDIY ESP32-P4C5 (Portrait)",
        "layoutProfile": "portrait_480x800",
        "fontProfile": "medium",
        "display": {
            "width": 480,
            "height": 800,
            "pixelFormat": "BGR888",
            "byteSwapped": False,
            "directScanout": True,
            "refreshHz": 60,
            "shape": "rect",
            "cornerRadiusPx": 10,
            "safeInset": {"top": 0, "right": 0, "bottom": 0, "left": 0},
        },
        "input": {
            "maxTouchPoints": 5,
            "hasPressure": False,
            "keys": ["UP", "DOWN", "LEFT", "RIGHT", "CONFIRM", "BACK", "MENU"],
            "hasAxisEvents": True,
            "knob": None,
            "powerKey": None,
        },
        "audio": {"supported": True, "sampleRateHz": 32000, "codec": "ES8311"},
        "storage": {"appStoreBytes": 8388608, "removableSd": False},
        "peripherals": {
            "imu": "6dof",
            "magnetometer": False,
            "haptics": False,
            "power": True,
            "battery": True,
            "gpioPins": [],
            "wifi": True,
            "cellular": False,
        },
        "skin": None,
    },
    "ksdiy-p4c5-landscape": {
        "name": "KSDIY ESP32-P4C5 (Landscape)",
        "layoutProfile": "landscape_800x480",
        "fontProfile": "medium",
        "display": {
            "width": 800,
            "height": 480,
            "pixelFormat": "BGR888",
            "byteSwapped": False,
            "directScanout": True,
            "refreshHz": 60,
            "shape": "rect",
            "cornerRadiusPx": 10,
            "safeInset": {"top": 0, "right": 0, "bottom": 0, "left": 0},
        },
        "input": {
            "maxTouchPoints": 5,
            "hasPressure": False,
            "keys": ["UP", "DOWN", "LEFT", "RIGHT", "CONFIRM", "BACK", "MENU"],
            "hasAxisEvents": True,
            "knob": None,
            "powerKey": None,
        },
        "audio": {"supported": True, "sampleRateHz": 32000, "codec": "ES8311"},
        "storage": {"appStoreBytes": 8388608, "removableSd": False},
        "peripherals": {
            "imu": "6dof",
            "magnetometer": False,
            "haptics": False,
            "power": True,
            "battery": True,
            "gpioPins": [],
            "wifi": True,
            "cellular": False,
        },
        "skin": None,
    },
    "esp-mosaico": {
        "name": "ESP-Mosaico",
        "layoutProfile": "square_480",
        "fontProfile": "medium",
        "display": {
            "width": 480,
            "height": 480,
            "pixelFormat": "RGB565",
            "byteSwapped": False,
            "directScanout": True,
            "refreshHz": 60,
            "shape": "rounded",
            "cornerRadiusPx": 48,
            "safeInset": {"top": 24, "right": 24, "bottom": 24, "left": 24},
        },
        "input": {
            "maxTouchPoints": 5,
            "hasPressure": False,
            "keys": ["CONFIRM", "BACK", "MENU"],
            "hasAxisEvents": True,
            "knob": None,
            "powerKey": {"label": "Power Switch", "longPressMs": 1000},
        },
        "audio": {"supported": True, "sampleRateHz": 16000, "codec": "ES8311"},
        "storage": {"appStoreBytes": 134217728, "removableSd": False},
        "peripherals": {
            "imu": "6dof",
            "magnetometer": True,
            "haptics": True,
            "power": True,
            "battery": True,
            "gpioPins": [1, 2, 3, 4],
            "wifi": True,
            "cellular": False,
        },
        "skin": None,
    },
    "esp-box-3": {
        "name": "ESP32-S3-BOX-3",
        "layoutProfile": "landscape_320",
        "fontProfile": "compact",
        "display": {
            "width": 320,
            "height": 240,
            "pixelFormat": "RGB565",
            "byteSwapped": True,
            "directScanout": True,
            "refreshHz": 60,
            "shape": "rect",
            "cornerRadiusPx": 6,
            "safeInset": {"top": 0, "right": 0, "bottom": 0, "left": 0},
        },
        "input": {
            "maxTouchPoints": 5,
            "hasPressure": False,
            "keys": ["UP", "DOWN", "LEFT", "RIGHT", "CONFIRM", "BACK", "MENU"],
            "hasAxisEvents": True,
            "knob": None,
            "powerKey": None,
        },
        "audio": {"supported": True, "sampleRateHz": 16000, "codec": "ES8311"},
        "storage": {"appStoreBytes": 8388608, "removableSd": False},
        "peripherals": {
            "imu": "6dof",
            "magnetometer": False,
            "haptics": False,
            "power": False,
            "battery": False,
            "gpioPins": [10, 11, 12, 13, 14, 21, 38, 39, 40, 41, 42, 43],
            "wifi": True,
            "cellular": False,
        },
        "skin": None,
    },
    "szpi-esp32s3": {
        "name": "LCKFB SZPI ESP32-S3",
        "layoutProfile": "landscape_320",
        "fontProfile": "compact",
        "display": {
            "width": 320,
            "height": 240,
            "pixelFormat": "RGB565",
            "byteSwapped": True,
            "directScanout": True,
            "refreshHz": 60,
            "shape": "rect",
            "cornerRadiusPx": 6,
            "safeInset": {"top": 0, "right": 0, "bottom": 0, "left": 0},
        },
        "input": {
            "maxTouchPoints": 2,
            "hasPressure": False,
            "keys": ["CONFIRM"],
            "hasAxisEvents": True,
            "knob": None,
            "powerKey": None,
        },
        "audio": {"supported": True, "sampleRateHz": 16000, "codec": "ES8311"},
        "storage": {"appStoreBytes": 8388608, "removableSd": False},
        "peripherals": {
            "imu": "6dof",
            "magnetometer": False,
            "haptics": False,
            "power": False,
            "battery": False,
            "gpioPins": [1, 2],
            "wifi": True,
            "cellular": False,
        },
        "skin": None,
    },
    "m5stack-cores3": {
        "name": "M5Stack CoreS3",
        "layoutProfile": "landscape_320",
        "fontProfile": "compact",
        "display": {
            "width": 320,
            "height": 240,
            "pixelFormat": "RGB565",
            "byteSwapped": True,
            "directScanout": True,
            "refreshHz": 60,
            "shape": "rect",
            "cornerRadiusPx": 6,
            "safeInset": {"top": 0, "right": 0, "bottom": 0, "left": 0},
        },
        "input": {
            "maxTouchPoints": 2,
            "hasPressure": False,
            "keys": ["UP", "DOWN", "LEFT", "RIGHT", "CONFIRM", "BACK", "MENU"],
            "hasAxisEvents": True,
            "knob": None,
            "powerKey": None,
        },
        "audio": {"supported": True, "sampleRateHz": 16000, "codec": "AW88298"},
        "storage": {"appStoreBytes": 8388608, "removableSd": False},
        "peripherals": {
            "imu": "6dof",
            "magnetometer": False,
            "haptics": False,
            "power": True,
            "battery": True,
            "gpioPins": [],
            "wifi": True,
            "cellular": False,
        },
        "skin": None,
    },
    "sensecap-watcher": {
        "name": "SenseCAP Watcher",
        "layoutProfile": "square_412",
        "fontProfile": "medium",
        "display": {
            "width": 412,
            "height": 412,
            "pixelFormat": "RGB565",
            "byteSwapped": False,
            "directScanout": True,
            "refreshHz": 60,
            "shape": "circle",
            "cornerRadiusPx": 206,
            "safeInset": {"top": 60, "right": 60, "bottom": 60, "left": 60},
        },
        "input": {
            "maxTouchPoints": 5,
            "hasPressure": False,
            "keys": ["UP", "DOWN", "CONFIRM", "BACK"],
            "hasAxisEvents": True,
            "knob": {"rotary": True, "centerPress": True, "longPressPowerOff": True},
            "powerKey": None,
        },
        "audio": {"supported": True, "sampleRateHz": 16000, "codec": "ES8311"},
        "storage": {"appStoreBytes": 25165824, "removableSd": False},
        "peripherals": {
            "imu": "optional_grove",
            "magnetometer": False,
            "haptics": False,
            "power": True,
            "battery": True,
            "gpioPins": [],
            "wifi": True,
            "cellular": False,
        },
        "skin": None,
    },
    "null": {
        "name": "Null Headless Gate",
        "layoutProfile": "none",
        "fontProfile": "compact",
        "display": None,
        "input": {
            "maxTouchPoints": 0,
            "hasPressure": False,
            "keys": [],
            "hasAxisEvents": False,
            "knob": None,
            "powerKey": None,
        },
        "audio": {"supported": False, "sampleRateHz": 0, "codec": None},
        "storage": {"appStoreBytes": 0, "removableSd": False},
        "peripherals": {
            "imu": False,
            "magnetometer": False,
            "haptics": False,
            "power": False,
            "battery": False,
            "gpioPins": [],
            "wifi": False,
            "cellular": False,
        },
        "skin": None,
    },
}


def build_profiles(firmware_profiles_path: Path) -> dict[str, Any]:
    raw = json.loads(firmware_profiles_path.read_text(encoding="utf-8"))
    boards: list[dict[str, Any]] = []

    for board_id, spec in BOARD_SPECS.items():
        if board_id == "null":
            mcu = "esp32p4"
            description = "Hardware-independent headless compile & conformance gate"
        else:
            if board_id not in raw:
                raise RuntimeError(f"Board {board_id!r} missing from tools/firmware_profiles.json")
            entry = raw[board_id]
            mcu = entry["target"]
            description = entry.get("description", spec["name"])
        boards.append(
            {
                "id": board_id,
                "mcu": mcu,
                "description": description,
                **spec,
            }
        )

    return {
        "schemaVersion": 1,
        "defaultBoardId": "reterminal-d1001",
        "boards": boards,
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--micropixel-root",
        type=Path,
        default=DEFAULT_MICROPIXEL_ROOT,
        help="Path to the upstream micropixel repository (default: $MICROPIXEL_ROOT or ../micropixel)",
    )
    parser.add_argument("--output", type=Path, default=DEFAULT_OUTPUT)
    parser.add_argument("--check", action="store_true", help="Verify generated board profiles are up to date")
    args = parser.parse_args(argv)

    mp_root = args.micropixel_root.expanduser().resolve()
    firmware_profiles = mp_root / "tools" / "firmware_profiles.json"
    if not firmware_profiles.is_file():
        print(
            f"Cannot find upstream firmware profiles: {firmware_profiles} (set MICROPIXEL_ROOT or --micropixel-root)",
            file=sys.stderr,
        )
        return 1

    rendered = json.dumps(build_profiles(firmware_profiles), indent=2, ensure_ascii=False) + "\n"

    if args.check:
        if not args.output.exists():
            print(f"Missing board profiles: {args.output}", file=sys.stderr)
            return 1
        if args.output.read_text(encoding="utf-8") != rendered:
            print(f"Out-of-date board profiles: {args.output}; run python3 scripts/generate_board_profiles.py", file=sys.stderr)
            return 1
        print(f"Board profiles verified ({len(BOARD_SPECS)} profiles)")
        return 0

    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(rendered, encoding="utf-8")
    print(f"Generated {args.output} ({len(BOARD_SPECS)} profiles)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
