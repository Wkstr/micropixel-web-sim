// SPDX-License-Identifier: Apache-2.0
#pragma once
#include <stdbool.h>
static inline bool esp_ptr_in_drom(const void* ptr) { return ptr != 0; }
static inline bool esp_ptr_external_ram(const void* ptr) { return ptr != 0; }
static inline bool esp_ptr_internal(const void* ptr) { return ptr != 0; }
