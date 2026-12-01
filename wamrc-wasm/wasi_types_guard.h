/* SPDX-License-Identifier: Apache-2.0 */
/* Prevent WAMR's platform_wasi_types.h from colliding with Emscripten's <wasi/api.h>. */
#ifndef MICROPIXEL_WAMRC_WASI_TYPES_GUARD_H
#define MICROPIXEL_WAMRC_WASI_TYPES_GUARD_H

#include <wasi/api.h>

#ifndef _PLATFORM_WASI_TYPES_H
#define _PLATFORM_WASI_TYPES_H
#endif

/* WAMR extensions not always defined in older Emscripten wasi/api.h */
#ifndef __WASI_ERRNO_SUCCESS
#define __WASI_ERRNO_SUCCESS 0
#endif

typedef struct __wasi_addr_ip4_t {
    uint8_t n0;
    uint8_t n1;
    uint8_t n2;
    uint8_t n3;
} __wasi_addr_ip4_t;

typedef struct __wasi_addr_ip4_port_t {
    __wasi_addr_ip4_t addr;
    uint16_t port;
} __wasi_addr_ip4_port_t;

typedef struct __wasi_addr_ip6_t {
    uint16_t n0;
    uint16_t n1;
    uint16_t n2;
    uint16_t n3;
    uint16_t h0;
    uint16_t h1;
    uint16_t h2;
    uint16_t h3;
} __wasi_addr_ip6_t;

typedef struct __wasi_addr_ip6_port_t {
    __wasi_addr_ip6_t addr;
    uint16_t port;
} __wasi_addr_ip6_port_t;

typedef uint8_t __wasi_addr_type_t;
typedef struct __wasi_addr_t {
    __wasi_addr_type_t kind;
    union {
        __wasi_addr_ip4_port_t ip4;
        __wasi_addr_ip6_port_t ip6;
    } addr;
} __wasi_addr_t;

typedef uint8_t __wasi_address_family_t;
typedef uint8_t __wasi_sock_type_t;
typedef uint8_t __wasi_ip_port_t;

#endif
