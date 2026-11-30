// SPDX-License-Identifier: Apache-2.0
#pragma once
#include <cstdint>

#include "device/contracts/graphics.hpp"
#include "platform/lvgl/guest_graphics_engine.hpp"

namespace micropixel::platform::lvgl {

struct GuestGraphicsHooks final {
    void* context{};
    int32_t (*show_launch_bitmap)(void* context, const device::BitmapView& bitmap){};
    void (*dismiss_launch_bitmap)(void* context){};
};

}  // namespace micropixel::platform::lvgl
