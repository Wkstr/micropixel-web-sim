// SPDX-License-Identifier: Apache-2.0
#pragma once
#include <stddef.h>
#include <stdint.h>
#include <string.h>
#include "freertos/FreeRTOS.h"

typedef struct StaticQueue_s {
    uint8_t* storage;
    UBaseType_t capacity;
    UBaseType_t item_size;
    UBaseType_t head;
    UBaseType_t tail;
    UBaseType_t count;
} StaticQueue_t;

typedef StaticQueue_t* QueueHandle_t;

static inline QueueHandle_t xQueueCreateStatic(UBaseType_t length, UBaseType_t item_size, uint8_t* storage,
                                               StaticQueue_t* buffer) {
    if (!buffer || !storage || length == 0U || item_size == 0U) return NULL;
    buffer->storage = storage;
    buffer->capacity = length;
    buffer->item_size = item_size;
    buffer->head = 0U;
    buffer->tail = 0U;
    buffer->count = 0U;
    return buffer;
}

static inline BaseType_t xQueueSend(QueueHandle_t q, const void* item, TickType_t ticks) {
    (void)ticks;
    if (!q || !item || q->count >= q->capacity) return pdFALSE;
    memcpy(q->storage + (size_t)q->tail * q->item_size, item, q->item_size);
    q->tail = (q->tail + 1U) % q->capacity;
    q->count++;
    return pdTRUE;
}

static inline BaseType_t xQueueReceive(QueueHandle_t q, void* out, TickType_t ticks) {
    (void)ticks;
    if (!q || !out || q->count == 0U) return pdFALSE;
    memcpy(out, q->storage + (size_t)q->head * q->item_size, q->item_size);
    q->head = (q->head + 1U) % q->capacity;
    q->count--;
    return pdTRUE;
}

static inline BaseType_t xQueueReset(QueueHandle_t q) {
    if (!q) return pdFAIL;
    q->head = 0U;
    q->tail = 0U;
    q->count = 0U;
    return pdPASS;
}

static inline UBaseType_t uxQueueMessagesWaiting(const QueueHandle_t q) {
    return q ? q->count : 0U;
}
