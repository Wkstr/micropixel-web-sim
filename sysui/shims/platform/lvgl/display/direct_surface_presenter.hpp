// SPDX-License-Identifier: Apache-2.0
#pragma once
#include <cstdint>

namespace micropixel::platform::lvgl {

struct ScanoutOverlayImage final {
    const uint8_t* pixels{};
    uint32_t width{};
    uint32_t height{};
    uint32_t stride{};
    int32_t x{};
    int32_t y{};
};

enum class ScanoutOverlayLayer : uint8_t {
    kPerformanceHud = 0,
    kGestureHint = 1,
};

inline constexpr int kScanoutOverlayLayers = 2;

}  // namespace micropixel::platform::lvgl
