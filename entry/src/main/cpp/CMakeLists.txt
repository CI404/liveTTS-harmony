cmake_minimum_required(VERSION 3.5.0)
project(llama_ohos)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)

# llama.cpp static libs, cross compiled for OHOS arm64-v8a.
# Build them with:
#   cmake -B build-ohos -G Ninja \
#     -DCMAKE_TOOLCHAIN_FILE=<ndk>/build/cmake/ohos.toolchain.cmake \
#     -DOHOS_ARCH=arm64-v8a -DBUILD_SHARED_LIBS=OFF -DLLAMA_BUILD_COMMON=OFF
#   cmake --build build-ohos --target llama
set(LLAMA_LIB_DIR "${CMAKE_CURRENT_SOURCE_DIR}/libs/${OHOS_ARCH}")

add_library(llama_ohos SHARED
    napi_init.cpp
)

# NPU 权限探针：单独一个 .so，因为一个 .so 只能注册一个 NAPI 模块
add_library(npuprobe SHARED
    npu_probe.cpp
)
target_link_libraries(npuprobe PRIVATE libace_napi.z.so dl)

target_include_directories(llama_ohos PRIVATE
    "${CMAKE_CURRENT_SOURCE_DIR}/llama/include"
)

# Link order matters for static archives: llama before ggml.
# OHOS has no liblog (that is Android); logs go to stderr by default.
# NAPI symbols live in libace_napi.z.so.
target_link_libraries(llama_ohos PRIVATE
    "${LLAMA_LIB_DIR}/libllama.a"
    "${LLAMA_LIB_DIR}/libggml.a"
    "${LLAMA_LIB_DIR}/libggml-base.a"
    "${LLAMA_LIB_DIR}/libggml-cpu.a"
    libace_napi.z.so
    m
)

target_compile_options(llama_ohos PRIVATE
    -O3
    -fexceptions
    -frtti
)
