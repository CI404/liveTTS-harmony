// NNRT / HiAI 权限探针 —— 在 HAP（第三方应用）里验证能不能碰 NPU LLM 引擎。
//
// 只做两件事，不做推理：
//   1. 逐个 dlopen 系统里与 NPU 相关的库，记录成功/失败与 dlerror
//   2. 对能打开的库，dlsym 几个关键符号，确认 ABI 可见
//
// 判据：
//   - 全部 FAIL 且错误含 "not permitted" / "Permission denied" -> 第三方 HAP 无权，整条路判死
//   - 能 dlopen 但符号缺失 -> 库版本不对，需换符号名
//   - 全 OK -> 继续做最小推理验证

#include <napi/native_api.h>

#include <cstdio>
#include <cstring>
#include <string>
#include <vector>

#include <dlfcn.h>

namespace {

struct LibSpec {
    const char * path;
    std::vector<const char *> symbols;
};

std::string ProbeAll() {
    const LibSpec specs[] = {
        { "/system/lib64/libhiai_llm_engine.so", {
              "HIAI_LLMEngine_InitOption_Create",
              "HIAI_LLMEngine_SetInferType",
              "HIAI_LLMEngine_Executor_Create",
              "HIAI_LLMEngine_Executor_Init_Use_Option",
              "HIAI_LLMEngine_Generate",
          } },
        { "/system/lib64/ndk/libcann_llm_engine.so", {
              "HMS_LLMEngineExecutor_CreateFromExecutorJson",
              "HMS_LLMEngineContext_CreateFromContextJson",
              "HMS_LLMEngineExecutor_Generate",
          } },
        { "/system/lib64/libneural_network_runtime.so", {
              "OH_NNDevice_GetAllDevicesID",
              "OH_NNCompilation_Build",
          } },
        { "/system/lib64/libhiai_foundation.so", {
              "HMS_HiAICompatibility_CheckFromBuffer",
          } },
    };

    std::string out;
    char line[512];

    for (const auto & spec : specs) {
        dlerror();
        void * h = dlopen(spec.path, RTLD_NOW | RTLD_LOCAL);
        if (h == nullptr) {
            const char * err = dlerror();
            std::snprintf(line, sizeof(line), "FAIL  %s\n      %s\n",
                          spec.path, err ? err : "(no dlerror)");
            out += line;
            continue;
        }

        std::snprintf(line, sizeof(line), "OK    %s (handle=%p)\n", spec.path, h);
        out += line;

        int found = 0;
        for (const char * sym : spec.symbols) {
            dlerror();
            void * p = dlsym(h, sym);
            if (p != nullptr) {
                std::snprintf(line, sizeof(line), "      sym OK   %s\n", sym);
                found++;
            } else {
                const char * err = dlerror();
                std::snprintf(line, sizeof(line), "      sym MISS %s (%s)\n",
                              sym, err ? err : "?");
            }
            out += line;
        }
        std::snprintf(line, sizeof(line), "      -> %d/%d symbols visible\n",
                      found, static_cast<int>(spec.symbols.size()));
        out += line;

        // 保留 handle：不 dlclose，避免后续实验重复映射
    }

    return out;
}

napi_value Probe(napi_env env, napi_callback_info /*info*/) {
    const std::string text = ProbeAll();
    napi_value result = nullptr;
    napi_create_string_utf8(env, text.c_str(), text.size(), &result);
    return result;
}

napi_value Init(napi_env env, napi_value exports) {
    napi_property_descriptor desc[] = {
        { "probe", nullptr, Probe, nullptr, nullptr, nullptr, napi_default, nullptr },
    };
    napi_define_properties(env, exports, sizeof(desc) / sizeof(desc[0]), desc);
    return exports;
}

} // namespace

static napi_module g_npu_probe_module = {
    .nm_version = 1,
    .nm_flags = 0,
    .nm_filename = nullptr,
    .nm_register_func = Init,
    .nm_modname = "npuprobe",
    .nm_priv = nullptr,
    .reserved = { 0 },
};

extern "C" __attribute__((constructor)) void RegisterNpuProbe(void) {
    napi_module_register(&g_npu_probe_module);
}
