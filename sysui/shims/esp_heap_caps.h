// SPDX-License-Identifier: Apache-2.0
#pragma once
#include <stddef.h>
#include <stdint.h>
#include <stdlib.h>

#define MALLOC_CAP_SPIRAM (1U << 10)
#define MALLOC_CAP_INTERNAL (1U << 11)
#define MALLOC_CAP_8BIT (1U << 2)
#define MALLOC_CAP_DEFAULT (1U << 12)
#define MALLOC_CAP_DMA (1U << 3)

static inline void* heap_caps_malloc(size_t size, uint32_t caps) {
    (void)caps;
    return malloc(size == 0U ? 1U : size);
}
static inline void* heap_caps_calloc(size_t n, size_t size, uint32_t caps) {
    (void)caps;
    return calloc(n == 0U ? 1U : n, size == 0U ? 1U : size);
}
static inline void* heap_caps_realloc(void* ptr, size_t size, uint32_t caps) {
    (void)caps;
    return realloc(ptr, size);
}
static inline void* heap_caps_aligned_alloc(size_t alignment, size_t size, uint32_t caps) {
    (void)caps;
    if (alignment < sizeof(void*)) alignment = sizeof(void*);
    size_t rounded = ((size + alignment - 1U) / alignment) * alignment;
    if (rounded == 0U) rounded = alignment;
    return aligned_alloc(alignment, rounded);
}
static inline void* heap_caps_aligned_calloc(size_t alignment, size_t n, size_t size, uint32_t caps) {
    size_t total = n * size;
    void* ptr = heap_caps_aligned_alloc(alignment, total, caps);
    if (ptr && total > 0U) {
        for (size_t i = 0U; i < total; ++i) ((unsigned char*)ptr)[i] = 0U;
    }
    return ptr;
}
static inline void heap_caps_free(void* ptr) { free(ptr); }
static inline size_t heap_caps_get_free_size(uint32_t caps) {
    (void)caps;
    return 16U * 1024U * 1024U;
}
static inline size_t heap_caps_get_largest_free_block(uint32_t caps) {
    (void)caps;
    return 8U * 1024U * 1024U;
}
