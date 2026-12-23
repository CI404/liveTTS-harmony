/**
 * llama.cpp for HarmonyOS —— 自编 NAPI 绑定。
 *
 * 与 hllama（2024-10 的 llama.cpp）相比：
 *  - 基于 llama.cpp 2026-11 master，支持 Qwen3 / 更多新架构
 *  - 全部异步（napi_async_work），生成时不阻塞 ArkTS 主线程
 *  - 可调采样参数（repeat penalty 等）
 *  - 支持 KV cache 前缀复用与流式读取
 */

/**
 * 加载 GGUF 模型，返回 context id。nThreads 默认 4。
 * 第 3 个参数是 MTP draft 模型路径（空串 = 不启用）；
 * 第 4 个参数是内存参数串（"ctx=1024,batch=128,ubatch=64"，空串 = 内置默认）。
 */
export const initModel: (modelPath: string, nThreads?: number, mtpPath?: string, memLimits?: string) => Promise<string>;

/** 生成：prompt -> 文本。maxTokens 默认 128（C++ 侧另硬限 128）。 */
export const generate: (contextId: string, prompt: string, maxTokens?: number) => Promise<string>;

/** 请求停止当前生成（下一 token 边界生效）。 */
export const stop: (contextId: string) => void;

/** 释放 context 与模型。 */
export const free: (contextId: string) => void;

/** 模型描述，形如 "<desc>|<nParams>"。 */
export const modelInfo: (contextId: string) => string | undefined;

/** 最近一次生成的性能拆解：promptTokens / reused / genTokens / prefill / decode */
export const lastStats: () => string;

/**
 * 流式读取：返回 "<done>|<text>"。
 *   done="1" 还在生成，"0" 已结束。
 *
 * ArkTS 侧轮询它拿「迄今为止的文本」，攒够一句就送去合成，
 * 这样不用等全部生成完才开口（首字延迟从 5.5s 降到约 1.5s）。
 */
export const getPartial: () => string;

/**
 * 状态快照预热：只 prefill prefixPrompt（不生成），然后保存完整状态快照
 * （含 DeltaNet 递归状态，这是 Qwen3.5 这类 hybrid 模型唯一能"复用"的方式）。
 *
 * 返回 "tokens=<n> stateBytes=<m> prefillMs=<t>"；失败返回空串。
 * 之后每次 generate 会自动先恢复快照、只 prefill 增量。
 */
export const warmup: (contextId: string, prefixPrompt: string) => Promise<string>;

/** 清掉已保存的状态快照（换 persona / 换系统提示词时调用）。 */
export const clearWarmState: (contextId: string) => void;
