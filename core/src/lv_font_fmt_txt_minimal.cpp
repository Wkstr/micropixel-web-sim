// SPDX-License-Identifier: Apache-2.0
// Minimal pure-C++ implementation of LVGL 9 bitmap font lookup (fmt_txt),
// kerning, fallback chains and single/multi-line UTF-8 text measurement so
// BitmapFontRasterizer, FontRegistry and BuiltinLatin fonts run natively inside
// micropixel-core.wasm with zero LVGL runtime dependencies.

#include "lvgl.h"

#include <algorithm>
#include <cstdint>
#include <cstring>

namespace {

uint32_t GetGlyphIndexFromCmap(const lv_font_fmt_txt_dsc_t* fdsc, uint32_t letter) {
    for (uint32_t i = 0U; i < fdsc->cmap_num; ++i) {
        const lv_font_fmt_txt_cmap_t& cm = fdsc->cmaps[i];
        const uint32_t rcp = letter - cm.range_start;
        if (letter < cm.range_start || rcp >= cm.range_length) {
            continue;
        }
        switch (cm.type) {
            case LV_FONT_FMT_TXT_CMAP_FORMAT0_TINY:
                return cm.glyph_id_start + rcp;
            case LV_FONT_FMT_TXT_CMAP_FORMAT0_FULL: {
                const auto* ofs_list = static_cast<const uint8_t*>(cm.glyph_id_ofs_list);
                if (ofs_list == nullptr || ofs_list[rcp] == 0U) return 0U;
                return cm.glyph_id_start + ofs_list[rcp];
            }
            case LV_FONT_FMT_TXT_CMAP_SPARSE_TINY:
            case LV_FONT_FMT_TXT_CMAP_SPARSE_FULL: {
                if (cm.unicode_list == nullptr || cm.list_length == 0U) return 0U;
                uint32_t lo = 0U;
                uint32_t hi = cm.list_length;
                const uint16_t key = static_cast<uint16_t>(rcp);
                while (lo < hi) {
                    const uint32_t mid = lo + ((hi - lo) >> 1U);
                    if (cm.unicode_list[mid] < key) {
                        lo = mid + 1U;
                    } else if (cm.unicode_list[mid] > key) {
                        hi = mid;
                    } else {
                        if (cm.type == LV_FONT_FMT_TXT_CMAP_SPARSE_TINY) {
                            return cm.glyph_id_start + mid;
                        }
                        const auto* ofs_list = static_cast<const uint16_t*>(cm.glyph_id_ofs_list);
                        if (ofs_list == nullptr || ofs_list[mid] == 0U) return 0U;
                        return cm.glyph_id_start + ofs_list[mid];
                    }
                }
                return 0U;
            }
        }
    }
    return 0U;
}

int8_t GetKernValue(const lv_font_fmt_txt_dsc_t* fdsc, uint32_t gid_left, uint32_t gid_right) {
    if (fdsc->kern_dsc == nullptr || gid_left == 0U || gid_right == 0U) {
        return 0;
    }
    if (fdsc->kern_classes) {
        const auto* kdsc = static_cast<const lv_font_fmt_txt_kern_classes_t*>(fdsc->kern_dsc);
        const uint8_t left_class = kdsc->left_class_mapping[gid_left];
        const uint8_t right_class = kdsc->right_class_mapping[gid_right];
        if (left_class == 0U || right_class == 0U) return 0;
        return kdsc->class_pair_values[(left_class - 1U) * kdsc->right_class_cnt + (right_class - 1U)];
    }
    const auto* kdsc = static_cast<const lv_font_fmt_txt_kern_pair_t*>(fdsc->kern_dsc);
    if (kdsc->pair_cnt == 0U || kdsc->glyph_ids == nullptr || kdsc->values == nullptr) {
        return 0;
    }
    uint32_t lo = 0U;
    uint32_t hi = kdsc->pair_cnt;
    if (kdsc->glyph_ids_size == 0U) {
        if (gid_left > 255U || gid_right > 255U) return 0;
        const uint16_t target = static_cast<uint16_t>((gid_left << 8U) | gid_right);
        const auto* pairs = static_cast<const uint8_t*>(kdsc->glyph_ids);
        while (lo < hi) {
            const uint32_t mid = lo + ((hi - lo) >> 1U);
            const uint16_t val = static_cast<uint16_t>((static_cast<uint16_t>(pairs[mid * 2U]) << 8U) | pairs[mid * 2U + 1U]);
            if (val < target) {
                lo = mid + 1U;
            } else if (val > target) {
                hi = mid;
            } else {
                return kdsc->values[mid];
            }
        }
    } else {
        const uint32_t target = (gid_left << 16U) | (gid_right & 0xffffU);
        const auto* pairs = static_cast<const uint16_t*>(kdsc->glyph_ids);
        while (lo < hi) {
            const uint32_t mid = lo + ((hi - lo) >> 1U);
            const uint32_t val = (static_cast<uint32_t>(pairs[mid * 2U]) << 16U) | pairs[mid * 2U + 1U];
            if (val < target) {
                lo = mid + 1U;
            } else if (val > target) {
                hi = mid;
            } else {
                return kdsc->values[mid];
            }
        }
    }
    return 0;
}

bool NextUtf8(const char* text, size_t length, size_t& offset, uint32_t& codepoint) {
    if (offset >= length) {
        codepoint = 0U;
        return false;
    }
    const uint8_t b0 = static_cast<uint8_t>(text[offset++]);
    if (b0 < 0x80U) {
        codepoint = b0;
        return true;
    }
    uint32_t rem = 0U;
    if ((b0 & 0xe0U) == 0xc0U) {
        rem = 1U;
        codepoint = b0 & 0x1fU;
    } else if ((b0 & 0xf0U) == 0xe0U) {
        rem = 2U;
        codepoint = b0 & 0x0fU;
    } else if ((b0 & 0xf8U) == 0xf0U) {
        rem = 3U;
        codepoint = b0 & 0x07U;
    } else {
        codepoint = 0xfffdU;
        return true;
    }
    if (rem > length - offset) {
        offset = length;
        codepoint = 0xfffdU;
        return true;
    }
    for (uint32_t i = 0U; i < rem; ++i) {
        const uint8_t bx = static_cast<uint8_t>(text[offset++]);
        codepoint = (codepoint << 6U) | (bx & 0x3fU);
    }
    return true;
}

}  // namespace

extern "C" {

bool lv_font_get_glyph_dsc_fmt_txt(const lv_font_t* font, lv_font_glyph_dsc_t* dsc_out, uint32_t unicode_letter,
                                   uint32_t unicode_letter_next) {
    if (font == nullptr || dsc_out == nullptr || font->dsc == nullptr) {
        return false;
    }
    const auto* fdsc = static_cast<const lv_font_fmt_txt_dsc_t*>(font->dsc);
    const uint32_t gid = GetGlyphIndexFromCmap(fdsc, unicode_letter);
    if (gid == 0U) {
        return false;
    }

    int32_t kvalue = 0;
    if (unicode_letter_next != 0U && font->kerning == LV_FONT_KERNING_NORMAL) {
        const uint32_t gid_next = GetGlyphIndexFromCmap(fdsc, unicode_letter_next);
        if (gid_next != 0U) {
            kvalue = GetKernValue(fdsc, gid, gid_next);
        }
    }

    const lv_font_fmt_txt_glyph_dsc_t& gdsc = fdsc->glyph_dsc[gid];
    int32_t adv_w = static_cast<int32_t>(gdsc.adv_w);
    if (kvalue != 0 && fdsc->kern_scale != 0U) {
        adv_w += (kvalue * static_cast<int32_t>(fdsc->kern_scale)) >> 4;
    }
    adv_w = (adv_w + 8) >> 4;
    if (adv_w < 0) adv_w = 0;

    dsc_out->resolved_font = font;
    dsc_out->adv_w = static_cast<uint16_t>(adv_w);
    dsc_out->box_w = gdsc.box_w;
    dsc_out->box_h = gdsc.box_h;
    dsc_out->ofs_x = gdsc.ofs_x;
    dsc_out->ofs_y = gdsc.ofs_y;
    dsc_out->stride = fdsc->stride;
    switch (fdsc->bpp) {
        case 1U: dsc_out->format = LV_FONT_GLYPH_FORMAT_A1; break;
        case 2U: dsc_out->format = LV_FONT_GLYPH_FORMAT_A2; break;
        case 3U: dsc_out->format = LV_FONT_GLYPH_FORMAT_A3; break;
        case 4U: dsc_out->format = LV_FONT_GLYPH_FORMAT_A4; break;
        case 8U: dsc_out->format = LV_FONT_GLYPH_FORMAT_A8; break;
        default: dsc_out->format = LV_FONT_GLYPH_FORMAT_NONE; break;
    }
    dsc_out->is_placeholder = 0U;
    dsc_out->gid.index = gid;
    dsc_out->entry = nullptr;
    return true;
}

const void* lv_font_get_bitmap_fmt_txt(lv_font_glyph_dsc_t* g_dsc, lv_draw_buf_t* draw_buf) {
    (void)draw_buf;
    if (g_dsc == nullptr || g_dsc->resolved_font == nullptr || g_dsc->resolved_font->dsc == nullptr) {
        return nullptr;
    }
    const auto* fdsc = static_cast<const lv_font_fmt_txt_dsc_t*>(g_dsc->resolved_font->dsc);
    if (fdsc->bitmap_format != LV_FONT_FMT_TXT_PLAIN) {
        return nullptr;
    }
    const uint32_t gid = g_dsc->gid.index;
    const lv_font_fmt_txt_glyph_dsc_t& gdsc = fdsc->glyph_dsc[gid];
    return fdsc->glyph_bitmap + gdsc.bitmap_index;
}

bool lv_font_get_glyph_dsc(const lv_font_t* font_p, lv_font_glyph_dsc_t* dsc_out, uint32_t letter,
                           uint32_t letter_next) {
    if (font_p == nullptr || dsc_out == nullptr) {
        return false;
    }
    std::memset(dsc_out, 0, sizeof(*dsc_out));
    const lv_font_t* f = font_p;
    while (f != nullptr) {
        if (f->get_glyph_dsc != nullptr && f->get_glyph_dsc(f, dsc_out, letter, letter_next)) {
            if (dsc_out->resolved_font == nullptr) {
                dsc_out->resolved_font = f;
            }
            return true;
        }
        f = f->fallback;
    }
    // Missing glyph placeholder: match LVGL's tofu fallback metrics
    dsc_out->resolved_font = font_p;
    dsc_out->box_w = 0U;
    dsc_out->box_h = 0U;
    dsc_out->adv_w = static_cast<uint16_t>(std::max<int32_t>(font_p->line_height / 2, 4));
    dsc_out->is_placeholder = 1U;
    dsc_out->format = LV_FONT_GLYPH_FORMAT_A8;
    return true;
}

void lv_font_glyph_release_draw_data(lv_font_glyph_dsc_t* g_dsc) {
    if (g_dsc == nullptr || g_dsc->resolved_font == nullptr || g_dsc->resolved_font->release_glyph == nullptr) {
        return;
    }
    g_dsc->resolved_font->release_glyph(g_dsc->resolved_font, g_dsc);
}

void lv_text_get_size(lv_point_t* size_res, const char* text, const lv_font_t* font, int32_t letter_space,
                      int32_t line_space, int32_t max_width, uint32_t flag) {
    (void)max_width;
    (void)flag;
    if (size_res == nullptr) return;
    size_res->x = 0;
    size_res->y = 0;
    if (text == nullptr || font == nullptr) return;

    const size_t len = std::strlen(text);
    if (len == 0U) {
        size_res->y = font->line_height;
        return;
    }

    int32_t max_line_w = 0;
    int32_t cur_w = 0;
    int32_t line_count = 1;
    size_t offset = 0U;
    uint32_t cp = 0U;
    while (NextUtf8(text, len, offset, cp)) {
        if (cp == '\n') {
            if (cur_w > max_line_w) max_line_w = cur_w;
            cur_w = 0;
            ++line_count;
            continue;
        }
        size_t peek = offset;
        uint32_t next_cp = 0U;
        if (NextUtf8(text, len, peek, next_cp) && next_cp == '\n') {
            next_cp = 0U;
        }
        lv_font_glyph_dsc_t g{};
        if (lv_font_get_glyph_dsc(font, &g, cp, next_cp)) {
            cur_w += static_cast<int32_t>(g.adv_w);
            if (next_cp != 0U) {
                cur_w += letter_space;
            }
            lv_font_glyph_release_draw_data(&g);
        }
    }
    if (cur_w > max_line_w) max_line_w = cur_w;
    size_res->x = max_line_w;
    size_res->y = line_count * font->line_height + (line_count - 1) * line_space;
}

}  // extern "C"
