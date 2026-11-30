// SPDX-License-Identifier: Apache-2.0
// Flat C ABI exports for micropixel-core.wasm (compiled with WASI-SDK clang++ reactor mode).
// Wraps MicroPixel's zero-ESP-dependency C++23 GuestScene, AppSurfaceCompositor,
// SoftwarePixelCompositor, raster_kernels, FontRegistry/BitmapFontRasterizer/BoundedTtfFont,
// and AudioMixer directly from firmware/espressif/main/.

#include <algorithm>
#include <array>
#include <cstdint>
#include <cstdlib>
#include <cstring>
#include <memory>
#include <span>
#include <unordered_map>
#include <vector>

#include "abi/micropixel_abi.h"
#include "device/contracts/graphics.hpp"
#include "platform/audio/audio_mixer.hpp"
#include "platform/audio/volume_curve.hpp"
#include "platform/graphics/app_surface_compositor.hpp"
#include "platform/graphics/guest_scene.hpp"
#include "platform/graphics/pixel_compositor.hpp"
#include "platform/graphics/scene_storage.hpp"
#include "platform/lvgl/fonts/bitmap_font_rasterizer.hpp"
#include "platform/lvgl/fonts/bounded_ttf_font.hpp"
#include "platform/lvgl/fonts/font_registry.hpp"
#include "runtime/graphics/raster_kernels.hpp"

extern "C" {
extern const lv_font_t font_builtin_latin_10;
extern const lv_font_t font_builtin_latin_12;
extern const lv_font_t font_builtin_latin_14;
extern const lv_font_t font_builtin_latin_16;
extern const lv_font_t font_builtin_latin_18;
extern const lv_font_t font_builtin_latin_20;
extern const lv_font_t font_builtin_latin_24;
extern const lv_font_t font_builtin_latin_26;
extern const lv_font_t font_builtin_latin_32;
}

namespace {

using namespace micropixel::device;
using namespace micropixel::platform::graphics;
using namespace micropixel::platform::lvgl;
using namespace micropixel::platform::audio;
namespace raster = micropixel::runtime::raster;

struct MpFrameDirtyOut {
    uint32_t visual_changed;
    uint32_t x;
    uint32_t y;
    uint32_t width;
    uint32_t height;
    uint32_t damage_count;
};

struct StoredTexture {
    std::vector<uint8_t> data;
    std::vector<uint16_t> opaque_spans;
    uint32_t width{};
    uint32_t height{};
    uint32_t stride{};
    uint32_t pixel_format{};
    uint32_t flags{};
};

struct RasterTexSlot {
    std::vector<uint8_t> pixels;
    raster::Texture desc{};
};

struct RasterPalSlot {
    std::vector<uint16_t> entries;
    raster::Palette desc{};
};

struct RasterWarpSlot {
    std::vector<uint32_t> entries;
    std::vector<uint16_t> row_spans;
    raster::WarpMap desc{};
};

struct DirectSurfaceState {
    bool active{};
    uint32_t width{};
    uint32_t height{};
    uint32_t buffer_count{};
    uint32_t flags{};
    std::vector<std::vector<uint8_t>> host_buffers;
};

static constexpr size_t kMaxRasterSlots = 256U;
static constexpr size_t kMaxWarpSlots = 64U;
static constexpr size_t kMaxAudioVoices = 8U;

struct CoreState {
    uint32_t display_w{800U};
    uint32_t display_h{1280U};
    SurfacePixelFormat surface_format{SurfacePixelFormat::kRgb565};
    bool byte_swapped{false};
    uint32_t font_profile{2U};  // 0=compact, 1=medium, 2=large

    // Framebuffer in native format + layer cache + RGBA32 export scratch
    std::vector<uint8_t> fb;
    std::vector<uint8_t> layer_cache;
    std::vector<uint8_t> rgba_out;
    uint32_t fb_stride{};
    uint32_t bpp{2U};

    // Scene stack
    SoftwarePixelCompositor pixel_compositor{};
    FontRegistry font_registry{};
    BitmapFontRasterizer text_rasterizer{font_registry};
    SceneStorage scene_storage{};
    std::unique_ptr<GuestScene> scene;
    std::unique_ptr<AppSurfaceCompositor> compositor;

    // Optional fallback CJK TTF language pack (4 sizes matching active profile)
    std::vector<uint8_t> lang_ttf_bytes;
    std::array<std::unique_ptr<BoundedTtfFont>, 4U> lang_fonts{};
    std::array<lv_font_t, 4U> chained_system_fonts{};

    // Resource textures
    std::unordered_map<uint32_t, StoredTexture> textures;

    // DirectSurface + Raster
    DirectSurfaceState direct_surface{};
    std::array<RasterTexSlot, kMaxRasterSlots> raster_tex_slots{};
    std::array<raster::Texture, kMaxRasterSlots> raster_tex_descs{};
    std::array<RasterPalSlot, kMaxRasterSlots> raster_pal_slots{};
    std::array<raster::Palette, kMaxRasterSlots> raster_pal_descs{};
    std::array<RasterWarpSlot, kMaxWarpSlots> raster_warp_slots{};
    std::array<raster::WarpMap, kMaxWarpSlots> raster_warp_descs{};

    // Audio synth mixer
    uint32_t audio_sample_rate{16000U};
    int16_t sine_table[kSynthSineTableSize]{};
    std::array<SynthVoice, kMaxAudioVoices> voices{};
    uint16_t master_volume{VolumeOutputPerTenThousand(80U)};
    bool hardware_muted{false};

    PixelSurface MakeFbSurface() {
        return PixelSurface{
            .pixels = fb.data(),
            .size = static_cast<uint32_t>(fb.size()),
            .width = display_w,
            .height = display_h,
            .stride = fb_stride,
            .format = surface_format,
            .origin_x = 0U,
            .origin_y = 0U,
        };
    }

    PixelSurface MakeLayerSurface() {
        return PixelSurface{
            .pixels = layer_cache.data(),
            .size = static_cast<uint32_t>(layer_cache.size()),
            .width = display_w,
            .height = display_h,
            .stride = fb_stride,
            .format = surface_format,
            .origin_x = 0U,
            .origin_y = 0U,
        };
    }

    void ApplyFontProfile() {
        std::array<const lv_font_t*, 4U> bases{};
        std::array<uint32_t, 4U> px_sizes{};
        if (font_profile == 0U) {
            bases = {&font_builtin_latin_10, &font_builtin_latin_12, &font_builtin_latin_14, &font_builtin_latin_18};
            px_sizes = {10U, 12U, 14U, 18U};
        } else if (font_profile == 1U) {
            bases = {&font_builtin_latin_14, &font_builtin_latin_16, &font_builtin_latin_20, &font_builtin_latin_26};
            px_sizes = {14U, 16U, 20U, 26U};
        } else {
            bases = {&font_builtin_latin_14, &font_builtin_latin_18, &font_builtin_latin_24, &font_builtin_latin_32};
            px_sizes = {14U, 18U, 24U, 32U};
        }

        const bool has_lang = !lang_ttf_bytes.empty();
        for (size_t i = 0U; i < 4U; ++i) {
            chained_system_fonts[i] = *bases[i];
            if (has_lang) {
                auto ttf = std::make_unique<BoundedTtfFont>();
                if (ttf->Initialize(lang_ttf_bytes, px_sizes[i])) {
                    chained_system_fonts[i].fallback = ttf->font();
                    lang_fonts[i] = std::move(ttf);
                } else {
                    lang_fonts[i].reset();
                    chained_system_fonts[i].fallback = nullptr;
                }
            } else {
                lang_fonts[i].reset();
                chained_system_fonts[i].fallback = nullptr;
            }
        }
        SystemFontSet set{.fonts = {&chained_system_fonts[0], &chained_system_fonts[1], &chained_system_fonts[2],
                                    &chained_system_fonts[3]}};
        (void)font_registry.Activate(set);
    }
};

CoreState* g_core = nullptr;

CoreState& State() {
    if (g_core == nullptr) {
        g_core = new CoreState();
        AudioMixer::InitializeSineTable(g_core->sine_table);
    }
    return *g_core;
}

bool ResolveTextureCb(void* ctx, micropixel_texture_handle_t handle, BitmapView& out) {
    auto* state = static_cast<CoreState*>(ctx);
    auto it = state->textures.find(handle);
    if (it == state->textures.end()) return false;
    const StoredTexture& tex = it->second;
    out = BitmapView{
        .data = tex.data.data(),
        .size = static_cast<uint32_t>(tex.data.size()),
        .width = tex.width,
        .height = tex.height,
        .stride = tex.stride,
        .pixel_format = tex.pixel_format,
        .flags = tex.flags,
        .opaque_spans = tex.opaque_spans.empty() ? nullptr : tex.opaque_spans.data(),
    };
    return true;
}

bool ValidateFontCb(void* ctx, micropixel_font_handle_t handle) {
    auto* state = static_cast<CoreState*>(ctx);
    return state->font_registry.ResolveGuestHandle(handle) != nullptr;
}

bool RasterValidateTextCb(void* ctx, micropixel_font_handle_t handle, const char* text, uint32_t len) {
    auto* state = static_cast<CoreState*>(ctx);
    if (len == 0U || len > graphics_limits::kMaxTextBytes) return false;
    if (state->font_registry.ResolveGuestHandle(handle) == nullptr) return false;
    RasterTextMetrics m{};
    return state->text_rasterizer.Measure(handle, text, static_cast<uint16_t>(len), m);
}

bool RasterDrawTextCb(void* ctx, const raster::Target& target, int32_t x, int32_t y, uint16_t rgb565,
                      micropixel_font_handle_t handle, const char* text, uint32_t len) {
    auto* state = static_cast<CoreState*>(ctx);
    const lv_font_t* font = state->font_registry.ResolveGuestHandle(handle);
    if (font == nullptr || len == 0U || len > graphics_limits::kMaxTextBytes) return false;
    const uint8_t r = static_cast<uint8_t>((((rgb565 >> 11U) & 0x1fU) * 255U + 15U) / 31U);
    const uint8_t g = static_cast<uint8_t>((((rgb565 >> 5U) & 0x3fU) * 255U + 31U) / 63U);
    const uint8_t b = static_cast<uint8_t>(((rgb565 & 0x1fU) * 255U + 15U) / 31U);
    const uint32_t rgb888 = (static_cast<uint32_t>(r) << 16U) | (static_cast<uint32_t>(g) << 8U) | b;
    PixelSurface dest{
        .pixels = target.pixels,
        .size = target.pitch * target.height,
        .width = target.width,
        .height = target.height,
        .stride = target.pitch,
        .format = target.byte_swapped ? SurfacePixelFormat::kRgb565Swapped : SurfacePixelFormat::kRgb565,
        .origin_x = 0U,
        .origin_y = 0U,
    };
    return state->text_rasterizer.DrawWithFont(dest, x, y, rgb888, font, text, static_cast<uint16_t>(len));
}

inline void ConvertPixelToRgba(const uint8_t* src, SurfacePixelFormat fmt, uint8_t* dst) {
    if (fmt == SurfacePixelFormat::kBgr888) {
        dst[0] = src[2];
        dst[1] = src[1];
        dst[2] = src[0];
        dst[3] = 255U;
        return;
    }
    uint16_t p = 0U;
    std::memcpy(&p, src, 2U);
    if (fmt == SurfacePixelFormat::kRgb565Swapped) {
        p = static_cast<uint16_t>((p << 8U) | (p >> 8U));
    }
    dst[0] = static_cast<uint8_t>((((p >> 11U) & 0x1fU) * 255U + 15U) / 31U);
    dst[1] = static_cast<uint8_t>((((p >> 5U) & 0x3fU) * 255U + 31U) / 63U);
    dst[2] = static_cast<uint8_t>(((p & 0x1fU) * 255U + 15U) / 31U);
    dst[3] = 255U;
}

inline void ConvertRgb565ToFbPixel(uint16_t p, bool src_swapped, SurfacePixelFormat dst_fmt, uint8_t* dst) {
    if (dst_fmt == SurfacePixelFormat::kBgr888) {
        if (src_swapped) p = static_cast<uint16_t>((p << 8U) | (p >> 8U));
        dst[0] = static_cast<uint8_t>(((p & 0x1fU) * 255U + 15U) / 31U);
        dst[1] = static_cast<uint8_t>((((p >> 5U) & 0x3fU) * 255U + 31U) / 63U);
        dst[2] = static_cast<uint8_t>((((p >> 11U) & 0x1fU) * 255U + 15U) / 31U);
        return;
    }
    const bool dst_swapped = (dst_fmt == SurfacePixelFormat::kRgb565Swapped);
    if (src_swapped != dst_swapped) {
        p = static_cast<uint16_t>((p << 8U) | (p >> 8U));
    }
    std::memcpy(dst, &p, 2U);
}

void BlitRgb565ToFb(CoreState& s, const uint8_t* src, uint32_t src_w, uint32_t src_h, uint32_t src_pitch,
                    bool src_swapped) {
    const uint32_t dw = s.display_w;
    const uint32_t dh = s.display_h;
    for (uint32_t y = 0U; y < dh; ++y) {
        const uint32_t sy = (y * src_h) / dh;
        const uint8_t* src_row = src + static_cast<size_t>(sy) * src_pitch;
        uint8_t* dst_row = s.fb.data() + static_cast<size_t>(y) * s.fb_stride;
        for (uint32_t x = 0U; x < dw; ++x) {
            const uint32_t sx = (x * src_w) / dw;
            uint16_t pixel = 0U;
            std::memcpy(&pixel, src_row + sx * 2U, 2U);
            ConvertRgb565ToFbPixel(pixel, src_swapped, s.surface_format, dst_row + x * s.bpp);
        }
    }
}

void ClearRasterSlots(CoreState& s) {
    for (size_t i = 0U; i < kMaxRasterSlots; ++i) {
        s.raster_tex_slots[i] = {};
        s.raster_tex_descs[i] = {};
        s.raster_pal_slots[i] = {};
        s.raster_pal_descs[i] = {};
    }
    for (size_t i = 0U; i < kMaxWarpSlots; ++i) {
        s.raster_warp_slots[i] = {};
        s.raster_warp_descs[i] = {};
    }
}

}  // namespace

extern "C" {

__attribute__((export_name("mp_core_alloc"))) uint8_t* mp_core_alloc(uint32_t size) {
    return static_cast<uint8_t*>(std::malloc(size == 0U ? 1U : size));
}

__attribute__((export_name("mp_core_free"))) void mp_core_free(uint8_t* ptr) { std::free(ptr); }

__attribute__((export_name("mp_core_init"))) uint32_t mp_core_init(uint32_t width, uint32_t height,
                                                                   uint32_t pixel_format, uint32_t byte_swapped,
                                                                   uint32_t font_profile) {
    if (width == 0U || height == 0U || width > 2048U || height > 2048U) {
        return 0U;
    }
    CoreState& s = State();
    s.display_w = width;
    s.display_h = height;
    s.byte_swapped = byte_swapped != 0U;
    s.font_profile = font_profile;
    if (pixel_format == MICROPIXEL_PIXEL_FORMAT_BGR888) {
        s.surface_format = SurfacePixelFormat::kBgr888;
        s.bpp = 3U;
    } else {
        s.surface_format = s.byte_swapped ? SurfacePixelFormat::kRgb565Swapped : SurfacePixelFormat::kRgb565;
        s.bpp = 2U;
    }
    s.fb_stride = width * s.bpp;
    s.fb.assign(static_cast<size_t>(s.fb_stride) * height, 0U);
    s.layer_cache.assign(static_cast<size_t>(s.fb_stride) * height, 0U);
    s.rgba_out.assign(static_cast<size_t>(width) * height * 4U, 0U);

    s.textures.clear();
    s.direct_surface = {};
    ClearRasterSlots(s);
    s.font_registry.ReleaseGuestFonts();
    s.ApplyFontProfile();

    s.scene.reset();
    s.compositor.reset();
    s.scene_storage = SceneStorage{};
    const SceneCapacity initial_cap{.nodes = 64U, .instances = 64U, .containers = 16U, .text_bytes = 2048U};
    if (!s.scene_storage.Ensure(initial_cap, nullptr, nullptr)) {
        return 0U;
    }
    s.scene = std::make_unique<GuestScene>(s.scene_storage.SceneView());
    s.compositor = std::make_unique<AppSurfaceCompositor>(
        s.scene_storage.SurfaceView(), s.pixel_compositor, DamageMergePolicy{}, &s.text_rasterizer);
    s.compositor->SetLayerCache(s.MakeLayerSurface());
    return 1U;
}

__attribute__((export_name("mp_core_reset"))) void mp_core_reset(void) {
    CoreState& s = State();
    std::fill(s.fb.begin(), s.fb.end(), 0U);
    s.textures.clear();
    s.direct_surface = {};
    ClearRasterSlots(s);
    s.font_registry.ReleaseGuestFonts();
    if (s.scene) s.scene->Reset();
    if (s.compositor) s.compositor->Reset();
    for (auto& v : s.voices) v.active = false;
}

__attribute__((export_name("mp_core_scene_submit"))) int32_t mp_core_scene_submit(const uint8_t* bytes, uint32_t length,
                                                                                  MpFrameDirtyOut* dirty_out) {
    CoreState& s = State();
    if (dirty_out != nullptr) *dirty_out = {};
    if (s.direct_surface.active) return MICROPIXEL_STATUS_INVALID_ARGUMENT;
    if (!s.scene || !s.compositor) return MICROPIXEL_STATUS_INTERNAL;

    auto cap = ReadSceneCapacity(bytes, length);
    if (!cap) return cap.error();
    if (!s.scene_storage.Ensure(*cap, s.scene.get(), s.compositor.get())) {
        return MICROPIXEL_STATUS_RESOURCE_EXHAUSTED;
    }
    const int32_t apply_status =
        s.scene->Apply(bytes, length, static_cast<int32_t>(s.display_w), static_cast<int32_t>(s.display_h),
                       ResolveTextureCb, &s, ValidateFontCb, &s);
    if (apply_status != MICROPIXEL_STATUS_OK) {
        return apply_status;
    }

    const AppSurfaceFrameResult res =
        s.compositor->PresentScene(*s.scene, s.MakeFbSurface(), ResolveTextureCb, &s);
    if (res.status != AppSurfaceStatus::kOk) {
        return res.status == AppSurfaceStatus::kResourceExhausted ? MICROPIXEL_STATUS_RESOURCE_EXHAUSTED
                                                                  : MICROPIXEL_STATUS_INTERNAL;
    }

    if (dirty_out != nullptr) {
        dirty_out->visual_changed = res.visual_changed ? 1U : 0U;
        dirty_out->damage_count = static_cast<uint32_t>(s.compositor->ContentDamageCount());
        if (res.visual_changed && dirty_out->damage_count > 0U) {
            uint32_t min_x = s.display_w;
            uint32_t min_y = s.display_h;
            uint32_t max_x = 0U;
            uint32_t max_y = 0U;
            for (size_t i = 0U; i < s.compositor->ContentDamageCount(); ++i) {
                const DamageRect r = s.compositor->ContentDamage(i);
                min_x = std::min(min_x, r.x);
                min_y = std::min(min_y, r.y);
                max_x = std::max(max_x, r.x + r.width);
                max_y = std::max(max_y, r.y + r.height);
            }
            max_x = std::min(s.display_w, max_x);
            max_y = std::min(s.display_h, max_y);
            if (max_x > min_x && max_y > min_y) {
                dirty_out->x = min_x;
                dirty_out->y = min_y;
                dirty_out->width = max_x - min_x;
                dirty_out->height = max_y - min_y;
            }
        }
    }
    return MICROPIXEL_STATUS_OK;
}

__attribute__((export_name("mp_core_surface_create"))) int32_t mp_core_surface_create(uint32_t width, uint32_t height,
                                                                                      uint32_t buffer_count,
                                                                                      uint32_t flags) {
    CoreState& s = State();
    if (s.direct_surface.active) return MICROPIXEL_STATUS_RESOURCE_EXHAUSTED;
    if (width == 0U || height == 0U || buffer_count == 0U || buffer_count > graphics_limits::kMaxSurfaceBuffers) {
        return MICROPIXEL_STATUS_INVALID_ARGUMENT;
    }
    s.direct_surface.active = true;
    s.direct_surface.width = width;
    s.direct_surface.height = height;
    s.direct_surface.buffer_count = buffer_count;
    s.direct_surface.flags = flags;
    s.direct_surface.host_buffers.clear();
    if ((flags & MICROPIXEL_SURFACE_CREATE_GUEST_BUFFERS) == 0U) {
        s.direct_surface.host_buffers.resize(buffer_count);
        const size_t bytes = static_cast<size_t>(width) * height * 2U;
        for (uint32_t i = 0U; i < buffer_count; ++i) {
            s.direct_surface.host_buffers[i].assign(bytes, 0U);
        }
    }
    return MICROPIXEL_STATUS_OK;
}

__attribute__((export_name("mp_core_surface_destroy"))) int32_t mp_core_surface_destroy(void) {
    CoreState& s = State();
    s.direct_surface = {};
    if (s.scene) s.scene->Reset();
    if (s.compositor) s.compositor->Reset();
    return MICROPIXEL_STATUS_OK;
}

__attribute__((export_name("mp_core_raster_upload_texture"))) int32_t mp_core_raster_upload_texture(
    uint32_t slot, uint32_t width, uint32_t height, uint32_t layout, const uint8_t* pixels, uint32_t length) {
    CoreState& s = State();
    if (slot >= kMaxRasterSlots || width == 0U || height == 0U || width > UINT16_MAX || height > UINT16_MAX) {
        return MICROPIXEL_STATUS_INVALID_ARGUMENT;
    }
    if (layout != MICROPIXEL_RASTER_LAYOUT_COLUMN_MAJOR && layout != MICROPIXEL_RASTER_LAYOUT_ROW_MAJOR) {
        return MICROPIXEL_STATUS_INVALID_ARGUMENT;
    }
    const uint64_t expected = static_cast<uint64_t>(width) * height;
    if (pixels == nullptr || length != expected) return MICROPIXEL_STATUS_INVALID_ARGUMENT;

    RasterTexSlot& dst = s.raster_tex_slots[slot];
    dst.pixels.assign(pixels, pixels + length);
    dst.desc = raster::Texture{
        .pixels = dst.pixels.data(),
        .width = static_cast<uint16_t>(width),
        .height = static_cast<uint16_t>(height),
        .log2_width = raster::Log2Exact(width),
        .log2_height = raster::Log2Exact(height),
        .layout = static_cast<uint8_t>(layout),
    };
    s.raster_tex_descs[slot] = dst.desc;
    return MICROPIXEL_STATUS_OK;
}

__attribute__((export_name("mp_core_raster_upload_palette"))) int32_t mp_core_raster_upload_palette(
    uint32_t slot, uint32_t light_levels, const uint16_t* entries, uint32_t length_bytes) {
    CoreState& s = State();
    if (slot >= kMaxRasterSlots || light_levels == 0U || light_levels > MICROPIXEL_GRAPHICS_RASTER_MAX_LIGHT_LEVELS) {
        return MICROPIXEL_STATUS_INVALID_ARGUMENT;
    }
    const uint64_t count = static_cast<uint64_t>(light_levels) * MICROPIXEL_GRAPHICS_RASTER_PALETTE_ENTRIES;
    if (entries == nullptr || length_bytes != count * 2U) {
        return MICROPIXEL_STATUS_INVALID_ARGUMENT;
    }
    RasterPalSlot& dst = s.raster_pal_slots[slot];
    dst.entries.resize(static_cast<size_t>(count));
    for (size_t i = 0U; i < count; ++i) {
        uint16_t v = entries[i];
        if (s.byte_swapped) {
            v = static_cast<uint16_t>((v << 8U) | (v >> 8U));
        }
        dst.entries[i] = v;
    }
    dst.desc = raster::Palette{
        .entries = dst.entries.data(),
        .light_levels = static_cast<uint16_t>(light_levels),
        .byte_swapped = s.byte_swapped,
    };
    s.raster_pal_descs[slot] = dst.desc;
    return MICROPIXEL_STATUS_OK;
}

__attribute__((export_name("mp_core_raster_upload_warp"))) int32_t mp_core_raster_upload_warp(
    uint32_t slot, uint32_t width, uint32_t height, uint32_t row0, uint32_t row_count, const uint32_t* entries,
    uint32_t length_bytes) {
    CoreState& s = State();
    if (slot >= kMaxWarpSlots || width == 0U || height == 0U || width > UINT16_MAX || height > UINT16_MAX ||
        row_count == 0U || row0 > height || row_count > height - row0) {
        return MICROPIXEL_STATUS_INVALID_ARGUMENT;
    }
    const uint64_t incoming = static_cast<uint64_t>(row_count) * width;
    if (entries == nullptr || length_bytes != incoming * 4U) {
        return MICROPIXEL_STATUS_INVALID_ARGUMENT;
    }
    std::vector<uint16_t> new_spans(row_count * 2U, 0U);
    uint8_t chunk_max_light = 0U;
    if (!raster::WarpScanRows(entries, width, row_count, new_spans.data(), chunk_max_light)) {
        return MICROPIXEL_STATUS_INVALID_ARGUMENT;
    }

    RasterWarpSlot& dst = s.raster_warp_slots[slot];
    if (dst.desc.entries == nullptr || dst.desc.width != width || dst.desc.height != height) {
        dst.entries.assign(static_cast<size_t>(width) * height, MICROPIXEL_RASTER_WARP_ENTRY_SKIP);
        dst.row_spans.assign(static_cast<size_t>(height) * 2U, 0U);
    }
    std::memcpy(dst.entries.data() + static_cast<size_t>(row0) * width, entries, length_bytes);
    std::memcpy(dst.row_spans.data() + static_cast<size_t>(row0) * 2U, new_spans.data(), row_count * 2U * sizeof(uint16_t));
    const uint8_t max_light = raster::WarpMaxLight(dst.entries.data(), static_cast<uint32_t>(dst.entries.size()));
    if (max_light == UINT8_MAX) {
        return MICROPIXEL_STATUS_INVALID_ARGUMENT;
    }
    dst.desc = raster::WarpMap{
        .entries = dst.entries.data(),
        .row_spans = dst.row_spans.data(),
        .width = static_cast<uint16_t>(width),
        .height = static_cast<uint16_t>(height),
        .max_light = max_light,
    };
    s.raster_warp_descs[slot] = dst.desc;
    return MICROPIXEL_STATUS_OK;
}

__attribute__((export_name("mp_core_raster_submit"))) int32_t mp_core_raster_submit(uint32_t buffer_idx,
                                                                                    const uint8_t* bytes,
                                                                                    uint32_t length) {
    CoreState& s = State();
    if (!s.direct_surface.active || (s.direct_surface.flags & MICROPIXEL_SURFACE_CREATE_GUEST_BUFFERS) != 0U ||
        buffer_idx >= s.direct_surface.host_buffers.size()) {
        return MICROPIXEL_STATUS_INVALID_ARGUMENT;
    }
    raster::Target target{
        .pixels = s.direct_surface.host_buffers[buffer_idx].data(),
        .width = s.direct_surface.width,
        .height = s.direct_surface.height,
        .pitch = s.direct_surface.width * 2U,
        .byte_swapped = s.byte_swapped,
    };
    raster::Resources res{
        .textures = s.raster_tex_descs.data(),
        .texture_count = kMaxRasterSlots,
        .palettes = s.raster_pal_descs.data(),
        .palette_count = kMaxRasterSlots,
        .warps = s.raster_warp_descs.data(),
        .warp_count = kMaxWarpSlots,
        .resolve_texture = ResolveTextureCb,
        .texture_context = &s,
        .validate_text = RasterValidateTextCb,
        .draw_text = RasterDrawTextCb,
        .text_context = &s,
    };
    micropixel_raster_header_t header{};
    const int32_t st = raster::ValidateDrawList(bytes, length, target, res, header);
    if (st != MICROPIXEL_STATUS_OK) return st;
    raster::ExecuteDrawList(bytes, header, target, res, nullptr);
    return MICROPIXEL_STATUS_OK;
}

__attribute__((export_name("mp_core_surface_present_host"))) int32_t mp_core_surface_present_host(
    uint32_t buffer_idx, MpFrameDirtyOut* dirty_out) {
    CoreState& s = State();
    if (!s.direct_surface.active || buffer_idx >= s.direct_surface.host_buffers.size()) {
        return MICROPIXEL_STATUS_INVALID_ARGUMENT;
    }
    BlitRgb565ToFb(s, s.direct_surface.host_buffers[buffer_idx].data(), s.direct_surface.width, s.direct_surface.height,
                   s.direct_surface.width * 2U, s.byte_swapped);
    if (dirty_out != nullptr) {
        *dirty_out = {1U, 0U, 0U, s.display_w, s.display_h, 1U};
    }
    return MICROPIXEL_STATUS_OK;
}

__attribute__((export_name("mp_core_surface_present_guest"))) int32_t mp_core_surface_present_guest(
    const uint8_t* rgb565, uint32_t src_w, uint32_t src_h, uint32_t pitch, MpFrameDirtyOut* dirty_out) {
    CoreState& s = State();
    if (!s.direct_surface.active || rgb565 == nullptr || src_w == 0U || src_h == 0U || pitch < src_w * 2U) {
        return MICROPIXEL_STATUS_INVALID_ARGUMENT;
    }
    BlitRgb565ToFb(s, rgb565, src_w, src_h, pitch, s.byte_swapped);
    if (dirty_out != nullptr) {
        *dirty_out = {1U, 0U, 0U, s.display_w, s.display_h, 1U};
    }
    return MICROPIXEL_STATUS_OK;
}

__attribute__((export_name("mp_core_texture_register"))) int32_t mp_core_texture_register(
    uint32_t handle, uint32_t width, uint32_t height, uint32_t pixel_format, uint32_t flags, const uint8_t* pixels,
    uint32_t length) {
    CoreState& s = State();
    if (handle == 0U || width == 0U || height == 0U || pixels == nullptr) {
        return MICROPIXEL_STATUS_INVALID_ARGUMENT;
    }
    const uint32_t bpp = pixel_format == MICROPIXEL_PIXEL_FORMAT_BGRA8888
                             ? 4U
                             : (pixel_format == MICROPIXEL_PIXEL_FORMAT_BGR888 ? 3U : 2U);
    const uint32_t stride = width * bpp;
    if (length < static_cast<uint64_t>(stride) * height) {
        return MICROPIXEL_STATUS_INVALID_ARGUMENT;
    }
    StoredTexture tex{};
    tex.width = width;
    tex.height = height;
    tex.stride = stride;
    tex.pixel_format = pixel_format;
    tex.flags = flags;
    tex.data.assign(pixels, pixels + static_cast<size_t>(stride) * height);

    if (pixel_format == MICROPIXEL_PIXEL_FORMAT_RGB565 && s.byte_swapped &&
        (flags & bitmap_flags::kRgb565ByteSwapped) == 0U) {
        for (size_t i = 0U; i + 1U < tex.data.size(); i += 2U) {
            std::swap(tex.data[i], tex.data[i + 1U]);
        }
        tex.flags |= bitmap_flags::kRgb565ByteSwapped;
    }

    if (pixel_format == MICROPIXEL_PIXEL_FORMAT_BGRA8888) {
        tex.opaque_spans.resize(height * 2U);
        for (uint32_t y = 0U; y < height; ++y) {
            const uint8_t* row = tex.data.data() + static_cast<size_t>(y) * stride;
            uint16_t first = static_cast<uint16_t>(width);
            uint16_t last = 0U;
            for (uint32_t x = 0U; x < width; ++x) {
                if (row[x * 4U + 3U] != 0U) {
                    if (first == width) first = static_cast<uint16_t>(x);
                    last = static_cast<uint16_t>(x + 1U);
                }
            }
            tex.opaque_spans[y * 2U] = first;
            tex.opaque_spans[y * 2U + 1U] = last;
        }
    }
    s.textures[handle] = std::move(tex);
    return MICROPIXEL_STATUS_OK;
}

__attribute__((export_name("mp_core_texture_unregister"))) int32_t mp_core_texture_unregister(uint32_t handle) {
    CoreState& s = State();
    return s.textures.erase(handle) > 0U ? MICROPIXEL_STATUS_OK : MICROPIXEL_STATUS_INVALID_ARGUMENT;
}

__attribute__((export_name("mp_core_font_load_cbin"))) int32_t mp_core_font_load_cbin(const uint8_t* data,
                                                                                      uint32_t length,
                                                                                      micropixel_font_info_t* info_out) {
    CoreState& s = State();
    if (data == nullptr || length == 0U || info_out == nullptr) {
        return MICROPIXEL_STATUS_INVALID_ARGUMENT;
    }
    return s.font_registry.LoadFont({data, length}, *info_out);
}

__attribute__((export_name("mp_core_font_unload"))) int32_t mp_core_font_unload(uint32_t handle) {
    return State().font_registry.ReleaseFont(handle);
}

__attribute__((export_name("mp_core_font_install_language_ttf"))) int32_t mp_core_font_install_language_ttf(
    const uint8_t* ttf_bytes, uint32_t length) {
    CoreState& s = State();
    if (ttf_bytes == nullptr || length == 0U) {
        s.lang_ttf_bytes.clear();
        s.ApplyFontProfile();
        return MICROPIXEL_STATUS_OK;
    }
    s.lang_ttf_bytes.assign(ttf_bytes, ttf_bytes + length);
    s.ApplyFontProfile();
    return s.lang_fonts[0] != nullptr ? MICROPIXEL_STATUS_OK : MICROPIXEL_STATUS_INVALID_ARGUMENT;
}

__attribute__((export_name("mp_core_measure_text"))) int32_t mp_core_measure_text(uint32_t font_handle,
                                                                                  const uint8_t* utf8, uint32_t length,
                                                                                  micropixel_text_metrics_t* out) {
    CoreState& s = State();
    if (out == nullptr || utf8 == nullptr || length == 0U || length > graphics_limits::kMaxTextBytes) {
        return MICROPIXEL_STATUS_INVALID_ARGUMENT;
    }
    const lv_font_t* font = s.font_registry.ResolveGuestHandle(font_handle);
    if (font == nullptr) {
        return MICROPIXEL_STATUS_INVALID_ARGUMENT;
    }
    RasterTextMetrics metrics{};
    if (!s.text_rasterizer.Measure(font_handle, reinterpret_cast<const char*>(utf8), static_cast<uint16_t>(length),
                                   metrics)) {
        return MICROPIXEL_STATUS_INVALID_ARGUMENT;
    }
    out->size = sizeof(*out);
    out->reserved0 = 0U;
    out->width = metrics.width;
    out->height = metrics.height;
    out->baseline = font->line_height - font->base_line;
    return MICROPIXEL_STATUS_OK;
}

__attribute__((export_name("mp_core_copy_dirty_rgba"))) const uint8_t* mp_core_copy_dirty_rgba(uint32_t x, uint32_t y,
                                                                                               uint32_t w, uint32_t h) {
    CoreState& s = State();
    if (x >= s.display_w || y >= s.display_h || w == 0U || h == 0U || x + w > s.display_w || y + h > s.display_h) {
        return nullptr;
    }
    uint8_t* dst = s.rgba_out.data();
    for (uint32_t row = 0U; row < h; ++row) {
        const uint8_t* src_row = s.fb.data() + static_cast<size_t>(y + row) * s.fb_stride + x * s.bpp;
        uint8_t* dst_row = dst + static_cast<size_t>(row) * w * 4U;
        for (uint32_t col = 0U; col < w; ++col) {
            ConvertPixelToRgba(src_row + col * s.bpp, s.surface_format, dst_row + col * 4U);
        }
    }
    return dst;
}

__attribute__((export_name("mp_core_copy_full_rgba"))) const uint8_t* mp_core_copy_full_rgba(void) {
    CoreState& s = State();
    return mp_core_copy_dirty_rgba(0U, 0U, s.display_w, s.display_h);
}

__attribute__((export_name("mp_core_audio_init"))) void mp_core_audio_init(uint32_t sample_rate) {
    CoreState& s = State();
    s.audio_sample_rate = sample_rate == 0U ? 16000U : sample_rate;
    for (auto& v : s.voices) v.active = false;
}

__attribute__((export_name("mp_core_audio_tone_play"))) int32_t mp_core_audio_tone_play(
    const micropixel_audio_tone_t* tone) {
    CoreState& s = State();
    if (tone == nullptr || !AudioMixer::ValidTone(*tone)) {
        return MICROPIXEL_STATUS_INVALID_ARGUMENT;
    }
    SynthVoice* chosen = nullptr;
    for (auto& v : s.voices) {
        if (!v.active) {
            chosen = &v;
            break;
        }
    }
    if (chosen == nullptr) {
        // Steal voice with fewest remaining frames (matches firmware AudioEngine)
        chosen = &s.voices[0];
        for (auto& v : s.voices) {
            if (v.remaining_frames < chosen->remaining_frames) {
                chosen = &v;
            }
        }
    }
    AudioMixer::StartVoice(*chosen, *tone, s.audio_sample_rate);
    return MICROPIXEL_STATUS_OK;
}

__attribute__((export_name("mp_core_audio_stop_all"))) void mp_core_audio_stop_all(void) {
    for (auto& v : State().voices) v.active = false;
}

__attribute__((export_name("mp_core_audio_set_master_volume"))) void mp_core_audio_set_master_volume(uint32_t percent,
                                                                                                     uint32_t muted) {
    CoreState& s = State();
    s.master_volume = VolumeOutputPerTenThousand(static_cast<uint8_t>(std::min<uint32_t>(percent, 100U)));
    s.hardware_muted = muted != 0U;
}

__attribute__((export_name("mp_core_audio_render_synth"))) uint32_t mp_core_audio_render_synth(int16_t* pcm_out,
                                                                                               uint32_t frame_count) {
    CoreState& s = State();
    if (pcm_out == nullptr || frame_count == 0U) return 0U;
    uint32_t active_any = 0U;
    for (uint32_t i = 0U; i < frame_count; ++i) {
        int32_t mixed = 0;
        for (auto& v : s.voices) {
            if (v.active) {
                active_any = 1U;
                mixed += AudioMixer::NextSample(v, s.sine_table);
            }
        }
        pcm_out[i] = static_cast<int16_t>(ApplyHostOutputGain(mixed, s.master_volume, s.hardware_muted));
    }
    return active_any;
}

}  // extern "C"
