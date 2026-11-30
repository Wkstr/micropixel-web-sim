// SPDX-License-Identifier: Apache-2.0
#pragma once
#include "freertos/FreeRTOS.h"
#include "esp_timer.h"

typedef void* TaskHandle_t;
static inline TickType_t xTaskGetTickCount(void) {
    return (TickType_t)(esp_timer_get_time() / 1000);
}
static inline void vTaskDelay(TickType_t ticks) { (void)ticks; }
static inline void vTaskDelayUntil(TickType_t* prev_wake, TickType_t inc) {
    if (prev_wake) *prev_wake += inc;
}
static inline TaskHandle_t xTaskGetCurrentTaskHandle(void) { return (TaskHandle_t)1; }
