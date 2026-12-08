// SPDX-License-Identifier: Apache-2.0
// WASI reactor exports wrapping Seeed XIAO Pocket's isolated Lua 5.4.9 sandbox
// and firmware-owned pocket.* Lua SDK modules for micropixel-web-sim.

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "cc_lua/sandbox.h"
#include "lua_sdk.h"
#include "pocket_asset_path.h"

#define PL_MAX_MODULES 128U
#define PL_PACKAGE_MAX_BYTES (512U * 1024U)
#define PL_IO_BYTES (49152U + 1U)
#define PL_STACK_DEPTH 128U
#define PL_BOOTSTRAP "sdk/codecraft/bootstrap.lua"
#define PL_AGENT "lua/__cc_agent.lua"

__attribute__((import_module("env"), import_name("pocket_lua_now_ms")))
extern int64_t pocket_lua_now_ms(void);

__attribute__((import_module("env"), import_name("pocket_lua_host_call")))
extern int32_t pocket_lua_host_call(uint32_t op, const uint8_t* req, uint32_t req_len,
                                    uint8_t* resp, uint32_t resp_cap);

static cc_lua_vm* g_vm = NULL;
static uint8_t* g_cclp_copy = NULL;
static uint32_t g_cclp_len = 0;
static char g_last_error[256] = {0};

static void set_error(const char* msg) {
    if (!msg) {
        g_last_error[0] = '\0';
        return;
    }
    snprintf(g_last_error, sizeof(g_last_error), "%s", msg);
}

static uint16_t read_u16(const uint8_t* p) {
    return (uint16_t)(p[0] | ((uint16_t)p[1] << 8));
}

static uint32_t read_u32(const uint8_t* p) {
    return (uint32_t)p[0] | ((uint32_t)p[1] << 8) | ((uint32_t)p[2] << 16) | ((uint32_t)p[3] << 24);
}

static bool valid_module_path(const char* path, size_t length) {
    if (pocket_lua_sdk_reserved_path(path)) return false;
    if (length < 9 || length > 160) return false;
    if (strncmp(path, "lua/", 4) != 0 && strncmp(path, "sdk/", 4) != 0) return false;
    if (strcmp(path + length - 4, ".lua") != 0) return false;
    for (size_t i = 0; i < length; ++i) {
        char c = path[i];
        if ((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') ||
            c == '_' || c == '-' || c == '.' || c == '/') {
            continue;
        }
        return false;
    }
    if (strstr(path, "//") || strstr(path, "/./") || strstr(path, "/../")) return false;
    return true;
}

static void* host_realloc(void* context, void* ptr, size_t size) {
    (void)context;
    if (size == 0) {
        free(ptr);
        return NULL;
    }
    return realloc(ptr, size);
}

static uint64_t host_monotonic_ms(void* context) {
    (void)context;
    int64_t now = pocket_lua_now_ms();
    return now > 0 ? (uint64_t)now : 0ULL;
}

static int32_t host_dispatch(void* context, uint32_t operation, const uint8_t* request,
                             size_t size, uint8_t* response, size_t capacity) {
    (void)context;
    return pocket_lua_host_call(operation, request, (uint32_t)size, response, (uint32_t)capacity);
}

__attribute__((export_name("pl_alloc")))
void* pl_alloc(uint32_t size) {
    return malloc(size ? size : 1U);
}

__attribute__((export_name("pl_free")))
void pl_free(void* ptr) {
    free(ptr);
}

__attribute__((export_name("pl_unload")))
void pl_unload(void) {
    if (g_vm) {
        cc_lua_destroy(g_vm);
        g_vm = NULL;
    }
    free(g_cclp_copy);
    g_cclp_copy = NULL;
    g_cclp_len = 0;
    set_error("");
}

__attribute__((export_name("pl_load_cclp")))
int32_t pl_load_cclp(const uint8_t* bytes, uint32_t size) {
    pl_unload();
    if (!bytes || size < 16U) {
        set_error("CCLP payload too small");
        return -1;
    }
    const uint16_t version = read_u16(bytes + 4);
    if (memcmp(bytes, "CCLP", 4) != 0 || (version != 1U && version != 2U) ||
        (version == 2U && size > PL_PACKAGE_MAX_BYTES)) {
        set_error("Unsupported CCLP header or size");
        return -2;
    }
    const size_t count = read_u16(bytes + 6);
    const size_t index_bytes = read_u32(bytes + 8);
    const size_t total = read_u32(bytes + 12);
    const size_t builtin_count = pocket_lua_sdk_module_count();
    if (!count || count + builtin_count > PL_MAX_MODULES || total != size ||
        index_bytes > size - 16U || 16U + index_bytes > size) {
        set_error("Invalid CCLP index geometry");
        return -3;
    }

    g_cclp_copy = (uint8_t*)malloc(size);
    if (!g_cclp_copy) {
        set_error("Out of memory copying CCLP");
        return -4;
    }
    memcpy(g_cclp_copy, bytes, size);
    g_cclp_len = size;

    cc_lua_module* modules = (cc_lua_module*)calloc(count + builtin_count, sizeof(cc_lua_module));
    char (*paths)[161] = (char (*)[161])calloc(count, 161U);
    if (!modules || !paths) {
        free(modules);
        free(paths);
        pl_unload();
        set_error("Out of memory allocating module table");
        return -4;
    }

    size_t module_count = 0;
    size_t cursor = 16U;
    size_t source_cursor = 16U + index_bytes;
    size_t source_total = 0;
    bool have_main = false;
    bool have_bootstrap = false;
    bool have_agent = false;

    for (size_t i = 0; i < count; ++i) {
        if (cursor + 44U > 16U + index_bytes) {
            set_error("Truncated CCLP record");
            goto fail;
        }
        const uint8_t* record = g_cclp_copy + cursor;
        const size_t path_size = read_u16(record);
        if (read_u16(record + 2) != 0U || !path_size || path_size > 160U ||
            cursor + 44U + path_size > 16U + index_bytes) {
            set_error("Invalid CCLP path record");
            goto fail;
        }
        memcpy(paths[i], record + 44U, path_size);
        paths[i][path_size] = '\0';
        const bool is_asset = (version == 2U) && pocket_asset_path_valid(paths[i]);
        if (strlen(paths[i]) != path_size || (!is_asset && !valid_module_path(paths[i], path_size))) {
            set_error("Invalid Lua module path");
            goto fail;
        }
        if (i > 0 && strcmp(paths[i - 1], paths[i]) >= 0) {
            set_error("CCLP module paths are not strictly sorted");
            goto fail;
        }
        const uint32_t offset = read_u32(record + 4);
        const uint32_t length = read_u32(record + 8);
        if (!length || offset != source_cursor || length > size - source_cursor) {
            set_error("CCLP extent is not contiguous");
            goto fail;
        }
        if (strcmp(paths[i], "lua/main.lua") == 0) have_main = true;
        if (strcmp(paths[i], PL_BOOTSTRAP) == 0) have_bootstrap = true;
        if (strcmp(paths[i], PL_AGENT) == 0) have_agent = true;
        if (!is_asset) {
            modules[module_count].name = paths[i];
            modules[module_count].source = g_cclp_copy + offset;
            modules[module_count].size = length;
            module_count++;
        }
        source_cursor += length;
        source_total += length;
        cursor += 44U + path_size;
    }

    if (cursor != 16U + index_bytes || source_cursor != size ||
        source_total > PL_PACKAGE_MAX_BYTES || !have_main || !have_bootstrap || !have_agent) {
        set_error("CCLP package incomplete (missing main, bootstrap, or agent)");
        goto fail;
    }

    const cc_lua_module* builtin = pocket_lua_sdk_modules();
    for (size_t i = 0; i < builtin_count; ++i) {
        modules[module_count + i] = builtin[i];
    }
    const size_t combined_count = module_count + builtin_count;

    cc_lua_config config = cc_lua_default_config();
    config.heap_limit_bytes = 2U * 1024U * 1024U;
    config.module_bytes = PL_PACKAGE_MAX_BYTES;
    config.module_count = PL_MAX_MODULES;
    config.io_bytes = PL_IO_BYTES;
    config.instruction_budget = 5000000U;
    config.timeout_ms = 2000U;
    config.host_call_budget = 512U;
    config.stack_depth = PL_STACK_DEPTH;
    config.reallocate = host_realloc;
    config.monotonic_ms = host_monotonic_ms;
    config.host = host_dispatch;
    config.context = NULL;

    cc_lua_status status = CC_LUA_INVALID;
    g_vm = cc_lua_create(&config, modules, combined_count, &status);
    free(modules);
    free(paths);
    modules = NULL;
    paths = NULL;

    if (!g_vm) {
        char buf[64];
        snprintf(buf, sizeof(buf), "cc_lua_create failed (%d)", (int)status);
        set_error(buf);
        pl_unload();
        return -5;
    }

    status = cc_lua_load(g_vm, PL_BOOTSTRAP);
    if (status != CC_LUA_OK) {
        set_error(cc_lua_error(g_vm));
        cc_lua_destroy(g_vm);
        g_vm = NULL;
        free(g_cclp_copy);
        g_cclp_copy = NULL;
        g_cclp_len = 0;
        return -6;
    }

    set_error("");
    return 0;

fail:
    free(modules);
    free(paths);
    pl_unload();
    return -3;
}

__attribute__((export_name("pl_call")))
int32_t pl_call(const char* export_name, const uint8_t* req, uint32_t req_len) {
    if (!g_vm || !export_name) {
        set_error("VM not loaded");
        return -1;
    }
    size_t out_len = 0;
    cc_lua_status status = cc_lua_call(g_vm, export_name, req, req_len, NULL, 0, &out_len);
    if (status != CC_LUA_OK) {
        set_error(cc_lua_error(g_vm));
        return (int32_t)status;
    }
    return 0;
}

__attribute__((export_name("pl_last_error_ptr")))
const char* pl_last_error_ptr(void) {
    return g_last_error;
}

__attribute__((export_name("pl_last_error_len")))
uint32_t pl_last_error_len(void) {
    return (uint32_t)strlen(g_last_error);
}

__attribute__((export_name("pl_heap_used")))
uint32_t pl_heap_used(void) {
    if (!g_vm) return 0;
    return (uint32_t)cc_lua_get_usage(g_vm).heap_bytes;
}

__attribute__((export_name("pl_heap_peak")))
uint32_t pl_heap_peak(void) {
    if (!g_vm) return 0;
    return (uint32_t)cc_lua_get_usage(g_vm).heap_peak_bytes;
}
