/**
 * NPU 权限探针的 ArkTS 侧声明。
 * 注意：这个 .so 里同时注册了两个 NAPI 模块（llama_ohos / npuprobe），
 * 所以这里导出 probe，但依赖名仍是 libllama_ohos.so。
 */
export const probe: () => string;
