// SPDX-License-Identifier: Apache-2.0
#ifndef MICROPIXEL_WEB_SIM_SHIM_ESP_LV_ADAPTER_H
#define MICROPIXEL_WEB_SIM_SHIM_ESP_LV_ADAPTER_H

#include "esp_err.h"

static inline esp_err_t esp_lv_adapter_lock(int32_t timeout_ms) {
    (void)timeout_ms;
    return ESP_OK;
}

static inline void esp_lv_adapter_unlock(void) {}

#endif
