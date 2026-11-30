// SPDX-License-Identifier: Apache-2.0
// Single-threaded WASI-SDK shims for compiling MicroPixel's real LVGL 9.6 SquareSystemUi.

#include <array>
#include <cstdint>
#include <memory>
#include <span>
#include <vector>

#include "esp_err.h"
#include "esp_timer.h"
#include "lvgl.h"
#include "platform/lvgl/display/jpeg_cover_decoder.hpp"
#include "platform/lvgl/display/png_cover_decoder.hpp"
#include "platform/lvgl/display/scanout_arbiter.hpp"
#include "platform/lvgl/fonts/bounded_ttf_font.hpp"
#include "platform/lvgl/fonts/system_fonts.hpp"
#include "work/background_executor.hpp"

extern "C" {
extern const lv_font_t font_builtin_latin_14;
extern const lv_font_t font_builtin_latin_18;
extern const lv_font_t font_builtin_latin_24;
extern const lv_font_t font_builtin_latin_32;

static int64_t g_sysui_now_us = 0;

int64_t esp_timer_get_time(void) { return g_sysui_now_us; }
}

namespace micropixel::sysui_sim {

void SetMonotonicTimeUs(int64_t now_us) {
    if (now_us > g_sysui_now_us) {
        g_sysui_now_us = now_us;
    }
}

namespace {

struct PendingBgJob {
    work::BackgroundExecutor::Function fn{};
    void* ctx{};
};

std::vector<PendingBgJob> g_bg_jobs;

// D1001 portrait_800x1280 uses the Large system font profile (14/18/24/32 px)
// plus optional CJK BoundedTtfFont fallback installed from the browser.
std::vector<uint8_t> g_lang_ttf;
std::array<std::unique_ptr<platform::lvgl::BoundedTtfFont>, 4U> g_lang_fonts{};
std::array<lv_font_t, 4U> g_system_fonts{};
bool g_system_fonts_ready = false;

void RebuildSystemFonts() {
    static constexpr std::array<const lv_font_t*, 4U> kBase = {
        &font_builtin_latin_14,
        &font_builtin_latin_18,
        &font_builtin_latin_24,
        &font_builtin_latin_32,
    };
    static constexpr std::array<uint32_t, 4U> kSizes = {14U, 18U, 24U, 32U};
    const bool has_lang = !g_lang_ttf.empty();
    for (size_t i = 0U; i < 4U; ++i) {
        g_system_fonts[i] = *kBase[i];
        if (has_lang) {
            auto ttf = std::make_unique<platform::lvgl::BoundedTtfFont>();
            if (ttf->Initialize(g_lang_ttf, kSizes[i])) {
                g_system_fonts[i].fallback = ttf->font();
                g_lang_fonts[i] = std::move(ttf);
            } else {
                g_lang_fonts[i].reset();
                g_system_fonts[i].fallback = nullptr;
            }
        } else {
            g_lang_fonts[i].reset();
            g_system_fonts[i].fallback = nullptr;
        }
    }
    g_system_fonts_ready = true;
}

}  // namespace

void DrainBackgroundJobs() {
    // Drain bounded batch per tick to keep single-threaded frames responsive.
    size_t processed = 0U;
    while (!g_bg_jobs.empty() && processed < 4U) {
        PendingBgJob job = g_bg_jobs.front();
        g_bg_jobs.erase(g_bg_jobs.begin());
        if (job.fn != nullptr) {
            job.fn(job.ctx);
        }
        ++processed;
    }
}

bool InstallLanguageTtf(const uint8_t* bytes, uint32_t length) {
    if (bytes == nullptr || length == 0U) {
        g_lang_ttf.clear();
        RebuildSystemFonts();
        return true;
    }
    g_lang_ttf.assign(bytes, bytes + length);
    RebuildSystemFonts();
    return g_lang_fonts[0] != nullptr;
}

}  // namespace micropixel::sysui_sim

namespace micropixel::work {

BackgroundExecutor::BackgroundExecutor(const char*) { stopping_.store(false); }
BackgroundExecutor::~BackgroundExecutor() { Shutdown(); }
bool BackgroundExecutor::valid() const { return !stopping_.load(); }
bool BackgroundExecutor::Submit(Function function, void* context) {
    if (stopping_.load() || function == nullptr) return false;
    sysui_sim::g_bg_jobs.push_back({function, context});
    return true;
}
void BackgroundExecutor::Shutdown() {
    stopping_.store(true);
    sysui_sim::g_bg_jobs.clear();
}

}  // namespace micropixel::work

namespace micropixel::platform::lvgl {

esp_err_t InitializeSystemFonts() {
    sysui_sim::RebuildSystemFonts();
    return ESP_OK;
}

bool PrepareSystemLanguageFont(std::span<const uint8_t> verified_bytes) {
    return sysui_sim::InstallLanguageTtf(verified_bytes.data(), static_cast<uint32_t>(verified_bytes.size()));
}

bool CommitSystemLanguageFont(CommitLanguageSetting commit_setting, void* context) {
    return commit_setting == nullptr || commit_setting(context);
}

void AbortSystemLanguageFont() {}

const lv_font_t* SystemFont(SystemFontRole role, const lv_font_t* fallback) {
    if (!sysui_sim::g_system_fonts_ready) {
        sysui_sim::RebuildSystemFonts();
    }
    const size_t idx = static_cast<size_t>(role);
    if (idx < sysui_sim::g_system_fonts.size()) {
        return &sysui_sim::g_system_fonts[idx];
    }
    return fallback;
}

const lv_font_t* BuiltinLatinFont(SystemFontRole role) {
    return SystemFont(role, &font_builtin_latin_18);
}

ScanoutArbiter::ScanoutArbiter() = default;
ScanoutArbiter& ScanoutArbiter::Instance() {
    static ScanoutArbiter instance;
    return instance;
}
void ScanoutArbiter::RegisterPresenter(const PresenterHooks&) {}
void ScanoutArbiter::UnregisterPresenter(const void*) {}
void ScanoutArbiter::BeginSystemScanout() { ++system_depth_; }
void ScanoutArbiter::EndSystemScanout() {
    if (system_depth_ > 0U) --system_depth_;
}
bool ScanoutArbiter::TryEnterPresenterScanout() { return system_depth_ == 0U; }
void ScanoutArbiter::LeavePresenterScanout() {}

bool DecodeJpegCoverRgb888(const uint8_t*, uint32_t, uint32_t, uint32_t, uint8_t*, uint32_t, uint32_t, uint32_t) {
    return false;
}

bool DecodePngCoverRgb888(const uint8_t*, uint32_t, uint32_t, uint32_t, uint8_t*, uint32_t, uint32_t, uint32_t,
                          uint32_t) {
    return false;
}

}  // namespace micropixel::platform::lvgl
