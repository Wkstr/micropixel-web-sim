// SPDX-License-Identifier: Apache-2.0
#pragma once
#include <cstdint>

#include "device/contracts/graphics.hpp"
#include "lvgl.h"
#include "platform/lvgl/display/direct_surface_presenter.hpp"

namespace micropixel::platform::lvgl {

struct GuestPresentationHooks final {
    void* context{};
    void (*prepare_frame_locked)(void*, lv_obj_t* guest_frame, bool created_guest_frame, bool& needs_present){};
};

// Lightweight stub for SysUI WASM: Guest rendering runs in the separate Guest Web Worker
// via micropixel-core.wasm, never inside LVGL SysUI (avoiding WASM-in-WASM).
class GuestGraphicsEngine final {
   public:
    GuestGraphicsEngine() = default;
    void SetPresentationHooks(GuestPresentationHooks hooks) { hooks_ = hooks; }

    [[nodiscard]] lv_obj_t* FrameLocked() const { return guest_frame_; }
    void SetFrameLocked(lv_obj_t* frame) { guest_frame_ = frame; }
    [[nodiscard]] uint32_t GuestPresentedFrameSequence() const { return frame_seq_; }
    void SetGuestPresentedFrameSequence(uint32_t seq) { frame_seq_ = seq; }
    [[nodiscard]] bool DirectSurfaceActive() const { return false; }
    [[nodiscard]] bool DirectScanoutAvailable() const { return false; }
    [[nodiscard]] bool AppSurfaceScanoutEnabled() const { return false; }
    [[nodiscard]] bool PresenterOverlayWanted() const { return false; }
    [[nodiscard]] uint32_t DirectSurfaceFramesPresented() const { return 0U; }
    [[nodiscard]] bool SetDirectSurfaceOverlay(ScanoutOverlayLayer, const ScanoutOverlayImage&) { return false; }
    void ClearDirectSurfaceOverlay(ScanoutOverlayLayer) {}
    void FlushPendingFrameLocked() {}
    [[nodiscard]] bool RefreshSynchronizationAvailable() const { return false; }
    void DrainRefreshReady() {}
    void WaitForRefreshReady() {}
    [[nodiscard]] bool ScaleBitmapSoftware(const device::BitmapView&, const device::BitmapView&) { return false; }

   private:
    GuestPresentationHooks hooks_{};
    lv_obj_t* guest_frame_{};
    uint32_t frame_seq_{};
};

}  // namespace micropixel::platform::lvgl
