// SPDX-License-Identifier: Apache-2.0
#pragma once
#include "esp_err.h"
#include "lvgl.h"
static inline esp_err_t esp_lv_adapter_lock(int timeout_ms) {
    (void)timeout_ms;
    return ESP_OK;
}
static inline void esp_lv_adapter_unlock(void) {}
static inline esp_err_t esp_lv_adapter_request_wake(void) { return ESP_OK; }
