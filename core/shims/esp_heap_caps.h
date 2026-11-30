// SPDX-License-Identifier: Apache-2.0
#ifndef MICROPIXEL_WEB_SIM_SHIM_ESP_HEAP_CAPS_H
#define MICROPIXEL_WEB_SIM_SHIM_ESP_HEAP_CAPS_H

#include <stddef.h>
#include <stdlib.h>

#define MALLOC_CAP_8BIT (1U << 0U)
#define MALLOC_CAP_INTERNAL (1U << 1U)
#define MALLOC_CAP_SPIRAM (1U << 2U)

static inline size_t heap_caps_get_free_size(unsigned caps) {
    (void)caps;
    return 16U * 1024U * 1024U;
}

static inline size_t heap_caps_get_largest_free_block(unsigned caps) {
    (void)caps;
    return 16U * 1024U * 1024U;
}

static inline void* heap_caps_malloc(size_t size, unsigned caps) {
    (void)caps;
    return malloc(size);
}

static inline void* heap_caps_calloc(size_t count, size_t size, unsigned caps) {
    (void)caps;
    return calloc(count, size);
}

static inline void* heap_caps_aligned_alloc(size_t alignment, size_t size, unsigned caps) {
    (void)caps;
    if (alignment <= sizeof(void*)) return malloc(size);
    size_t rounded = (size + alignment - 1U) & ~(alignment - 1U);
    if (rounded < size) return NULL;
    void* ptr = NULL;
    if (posix_memalign(&ptr, alignment, rounded) != 0) return NULL;
    return ptr;
}

static inline void heap_caps_free(void* ptr) { free(ptr); }

#endif
