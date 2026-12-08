#pragma once
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

__attribute__((import_module("env"), import_name("pocket_lua_now_ms")))
extern int64_t pocket_lua_now_ms(void);

static inline int64_t esp_timer_get_time(void) {
    return pocket_lua_now_ms() * 1000LL;
}

#ifdef __cplusplus
}
#endif
