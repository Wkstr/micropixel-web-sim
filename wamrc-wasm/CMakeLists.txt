# SPDX-License-Identifier: Apache-2.0
# Emscripten CMake build for browser/Node wamrc-riscv32.wasm (WAMR 2.4.3 + LLVM 18 RISCV-only).
# Does not modify upstream micropixel/wasm-micro-runtime sources.

cmake_minimum_required(VERSION 3.16)
project(wamrc-riscv32-wasm C CXX)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_C_STANDARD 11)

if(NOT DEFINED WAMR_ROOT)
  message(FATAL_ERROR "Please pass -DWAMR_ROOT=/path/to/wasm-micro-runtime")
endif()
get_filename_component(WAMR_ROOT "${WAMR_ROOT}" ABSOLUTE)

# Mirror wamr-compiler/CMakeLists.txt feature flags for MicroPixel ABI 2.0 / AOT v6
add_definitions(
  -DWASM_ENABLE_SIMD=0
  -DWASM_ENABLE_INTERP=1
  -DWASM_ENABLE_WAMR_COMPILER=1
  -DWASM_ENABLE_BULK_MEMORY=1
  -DWASM_ENABLE_BULK_MEMORY_OPT=1
  -DWASM_DISABLE_HW_BOUND_CHECK=1
  -DWASM_DISABLE_WAKEUP_BLOCKING_OP=1
  -DWASM_ENABLE_SHARED_MEMORY=1
  -DWASM_ENABLE_THREAD_MGR=1
  -DWASM_ENABLE_TAIL_CALL=1
  -DWASM_ENABLE_REF_TYPES=1
  -DWASM_ENABLE_CALL_INDIRECT_OVERLONG=1
  -DWASM_ENABLE_BRANCH_HINTS=1
  -DWASM_ENABLE_CUSTOM_NAME_SECTION=1
  -DWASM_ENABLE_AOT_STACK_FRAME=1
  -DWASM_ENABLE_DUMP_CALL_STACK=1
  -DWASM_ENABLE_PERF_PROFILING=1
  -DWASM_ENABLE_LOAD_CUSTOM_SECTION=1
  -DWASM_ENABLE_MODULE_INST_CONTEXT=1
  -DWASM_ENABLE_MEMORY64=1
  -DWASM_ENABLE_EXTENDED_CONST_EXPR=1
  -DWASM_ENABLE_GC=1
  -DWASM_ENABLE_SHRUNK_MEMORY=1
  -DBUILD_TARGET_RISCV32_ILP32F
)

set(WAMR_BUILD_PLATFORM "linux")
set(WAMR_BUILD_TARGET "RISCV32_ILP32F")
set(WAMR_BUILD_INVOKE_NATIVE_GENERAL 1)
set(WAMR_BUILD_WAMR_COMPILER 1)
set(WAMR_BUILD_SIMD 0)
set(WAMR_BUILD_STRINGREF 1)
set(WAMR_STRINGREF_IMPL_SOURCE "STUB")
set(WAMR_BUILD_LIBC_WASI 0)
set(WAMR_BUILD_LIBC_UVWASI 0)
set(WAMR_BUILD_LIBC_BUILTIN 1)
set(WAMR_BUILD_LIB_PTHREAD 0)
set(WAMR_BUILD_LIB_WASI_THREADS 0)
set(WAMR_BUILD_SHRUNK_MEMORY 1)

find_package(LLVM REQUIRED CONFIG)
message(STATUS "Found LLVM ${LLVM_PACKAGE_VERSION} in ${LLVM_DIR}")
include_directories(SYSTEM ${LLVM_INCLUDE_DIRS})
separate_arguments(LLVM_DEFINITIONS_LIST NATIVE_COMMAND ${LLVM_DEFINITIONS})
add_definitions(${LLVM_DEFINITIONS_LIST})

set(SHARED_DIR "${WAMR_ROOT}/core/shared")
set(IWASM_DIR "${WAMR_ROOT}/core/iwasm")

include_directories(
  "${SHARED_DIR}/include"
  "${IWASM_DIR}/include"
)

include("${SHARED_DIR}/platform/linux/shared_platform.cmake")
include("${SHARED_DIR}/mem-alloc/mem_alloc.cmake")
include("${SHARED_DIR}/utils/shared_utils.cmake")
include("${SHARED_DIR}/utils/uncommon/shared_uncommon.cmake")
include("${IWASM_DIR}/libraries/thread-mgr/thread_mgr.cmake")
include("${IWASM_DIR}/common/iwasm_common.cmake")
include("${IWASM_DIR}/common/gc/iwasm_gc.cmake")
include("${IWASM_DIR}/interpreter/iwasm_interp.cmake")
include("${IWASM_DIR}/aot/iwasm_aot.cmake")
include("${IWASM_DIR}/compilation/iwasm_compl.cmake")
include("${IWASM_DIR}/libraries/shared-heap/shared_heap.cmake")
include("${IWASM_DIR}/libraries/libc-builtin/libc_builtin.cmake")

# Generate version.h in build tree so WAMR_ROOT can remain mounted read-only
set(WAMR_VERSION_MAJOR 2)
set(WAMR_VERSION_MINOR 4)
set(WAMR_VERSION_PATCH 3)
configure_file("${WAMR_ROOT}/core/version.h.in" "${CMAKE_BINARY_DIR}/generated/version.h")
include_directories("${CMAKE_BINARY_DIR}/generated")

# Replace Linux posix_thread.c with lightweight single-thread Emscripten shim
# so we don't depend on glibc pthread_getattr_np or SharedArrayBuffer worker pools.
list(FILTER PLATFORM_SHARED_SOURCE EXCLUDE REGEX "posix_thread\\.c$")
list(APPEND PLATFORM_SHARED_SOURCE "${CMAKE_CURRENT_SOURCE_DIR}/emscripten_thread_shim.c")

# Exclude SIMD compilation files since WASM_ENABLE_SIMD=0
list(FILTER IWASM_COMPL_SOURCE EXCLUDE REGEX "/simd/")

set(CMAKE_C_FLAGS "${CMAKE_C_FLAGS} -include ${CMAKE_CURRENT_SOURCE_DIR}/wasi_types_guard.h -ffunction-sections -fdata-sections -Wno-unused-command-line-argument")
set(CMAKE_CXX_FLAGS "${CMAKE_CXX_FLAGS} -include ${CMAKE_CURRENT_SOURCE_DIR}/wasi_types_guard.h -fno-exceptions -fno-rtti -ffunction-sections -fdata-sections -Wno-unused-command-line-argument")

add_library(vmlib STATIC
  ${PLATFORM_SHARED_SOURCE}
  ${MEM_ALLOC_SHARED_SOURCE}
  ${UTILS_SHARED_SOURCE}
  ${UNCOMMON_SHARED_SOURCE}
  ${THREAD_MGR_SOURCE}
  ${LIBC_BUILTIN_SOURCE}
  ${LIB_SHARED_HEAP_SOURCE}
  ${IWASM_COMMON_SOURCE}
  ${IWASM_INTERP_SOURCE}
  ${IWASM_AOT_SOURCE}
  ${IWASM_GC_SOURCE}
)

add_library(aotclib STATIC ${IWASM_COMPL_SOURCE})

add_executable(wamrc-riscv32 "${WAMR_ROOT}/wamr-compiler/main.c")

# Link only the LLVM targets required for WAMR AOT compilation to RISCV32
set(WAMRC_LLVM_LIBS
  LLVMRISCVCodeGen
  LLVMRISCVAsmParser
  LLVMRISCVDesc
  LLVMRISCVInfo
  LLVMRISCVDisassembler
  LLVMCore
  LLVMPasses
  LLVMipo
  LLVMScalarOpts
  LLVMVectorize
  LLVMInstCombine
  LLVMTransformUtils
  LLVMAnalysis
  LLVMTarget
  LLVMMC
  LLVMMCParser
  LLVMBitWriter
  LLVMObject
  LLVMSupport
  LLVMCodeGen
  LLVMAsmPrinter
  LLVMSelectionDAG
  LLVMGlobalISel
  LLVMOrcJIT
)

target_link_libraries(wamrc-riscv32 PRIVATE aotclib vmlib ${WAMRC_LLVM_LIBS})

set_target_properties(wamrc-riscv32 PROPERTIES
  SUFFIX ".mjs"
  LINK_FLAGS "\
    -sMODULARIZE=1 \
    -sEXPORT_ES6=1 \
    -sEXPORT_NAME=createWamrcModule \
    -sENVIRONMENT=web,worker,node \
    -sALLOW_MEMORY_GROWTH=1 \
    -sINITIAL_MEMORY=67108864 \
    -sMAXIMUM_MEMORY=1073741824 \
    -sSTACK_SIZE=8388608 \
    -sINVOKE_RUN=0 \
    -sEXIT_RUNTIME=0 \
    -sFORCE_FILESYSTEM=1 \
    -sEXPORTED_RUNTIME_METHODS=FS,callMain \
    -sALLOW_UNIMPLEMENTED_SYSCALLS=1 \
    -Wl,--gc-sections \
    -Os"
)
