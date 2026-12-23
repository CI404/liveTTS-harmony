// llama.cpp for HarmonyOS - NAPI binding
//
// Purpose: expose llama.cpp to ArkTS so the app can run a local chat model
// (Qwen3 / Qwen2.5) fully offline. This replaces the prebuilt hllama 0.0.2
// which bundles a 2024-10 llama.cpp that cannot load Qwen3.
//
// Design notes:
// - Every call returns a Promise. Model loading and generation run inside
//   napi_async_work so the ArkTS UI thread stays free (Live2D keeps animating).
// - Contexts live in a global map keyed by a string id handed back to ArkTS.

#include <napi/native_api.h>

#include <map>
#include <mutex>
#include <string>
#include <vector>
#include <thread>
#include <atomic>
#include <algorithm>
#include <cstdio>
#include <cstdlib>
#include <cstring>

#include "llama.h"

namespace {

struct Ctx {
    llama_model *        model  = nullptr;
    llama_context *      ctx    = nullptr;
    const llama_vocab *  vocab  = nullptr;
    llama_sampler *      smpl   = nullptr;
    llama_batch_ext *    batch  = nullptr;
    std::mutex           mtx;
    std::atomic<bool>    stop { false };
    /**
     * 上一次请求的 token 序列，用于「公共前缀复用」。
     *
     * 为什么要它：ChatML 的 system + few-shot 每轮都一样，占 100+ token。
     * 全清 KV 的话每轮都要重算这 100+ token —— 4B 上实测要 4 秒，
     * 而真正变化的只有末尾那句 user 输入。
     * 保留公共前缀后，只 prefill 增量，prefill 从 5.3s 降到 1.4s。
     */
    std::vector<llama_token> prevTokens;
    /** 上一轮 KV cache 里已经算好的 token 数 */
    int32_t                  cachedLen = 0;

    /**
     * warmup 快照：公共前缀（system + few-shot）prefill 完成后的完整 context state。
     *
     * 为什么用整块 state 而不是删 KV：Qwen3.5 是 hybrid 架构（llama_memory_hybrid =
     * attention KV + DeltaNet 递归状态）。递归状态物理上不能从中间截断，
     * llama_memory_seq_rm 对它会返回 false（rollback 超过快照窗口），
     * 导致 attention KV 也删不掉。整块 state 快照（llama_state_get_data /
     * llama_state_set_data）恢复时会把两个缓存都清空重灌，绕开这个问题。
     *
     * 每轮 Generate 开头恢复它，就只需 prefill 本轮新增的 user 消息（~20 token），
     * 而不是重算 130+ token 的前缀。
     */
    std::vector<uint8_t>      warmState;
    /** 快照对应的 token 序列（每轮校验 prompt 前缀是否与快照一致） */
    std::vector<llama_token>  warmTokens;
    /** 实际 n_ctx（generate 的循环边界必须用它，不能写死 2048/1024） */
    int32_t                  nCtx = 2048;
    /** 实际 n_batch（warmup 的预填分块大小） */
    int32_t                  nBatch = 128;
    /** 给 ArkTS modelInfo 的上下文/内存配置摘要（排障时写进 diag） */
    std::string              memDesc;

    /**
     * MTP / 投机解码的 draft 模型（可选）。
     *
     * 为什么单独存：Gemma4 的 MTP 是一个独立 GGUF（~１ヴ MB），
     * 它通过 ctx_other 指向主 context 来共享 KV cache，
     * 不占额外显存。主模型不支持 MTP 时这两个保持 nullptr。
     */
    llama_model *        mtpModel = nullptr;
    llama_context *      mtpCtx   = nullptr;
};

std::map<std::string, Ctx *> g_ctxs;
std::mutex                   g_ctx_mtx;
int                          g_next_id = 1;

// llama.cpp 的日志走 stderr，OHOS 下不进 hilog（实测），
// 所以这里截一份挂到错误信息里带回 ArkTS，否则加载失败完全看不到原因。
std::string g_last_log;
std::mutex  g_log_mtx;

void CaptureLog(ggml_log_level level, const char * text, void * /*user_data*/) {
    if (text == nullptr) {
        return;
    }
    std::lock_guard<std::mutex> lk(g_log_mtx);
    if (g_last_log.size() < 4096) {
        if (level == GGML_LOG_LEVEL_ERROR || level == GGML_LOG_LEVEL_WARN) {
            g_last_log += text;
        }
    }
}

constexpr int kDefaultMaxTokens = 128;
constexpr int kDefaultThreads   = 4;

// ---------------------------------------------------------------- helpers

std::string JsString(napi_env env, napi_value v) {
    size_t len = 0;
    if (napi_get_value_string_utf8(env, v, nullptr, 0, &len) != napi_ok) {
        return {};
    }
    std::string s(len, '\0');
    napi_get_value_string_utf8(env, v, s.data(), len + 1, &len);
    return s;
}

// ---- 内存探针（诊断 jemalloc 膨胀用）----
// 读 /proc/self/status 的 VmRSS，单位 MB。轻量（每次几十微秒），只在关键节点打。
static long RssMb() {
    FILE * f = fopen("/proc/self/status", "r");
    if (f == nullptr) {
        return -1;
    }
    char line[256];
    long kb = -1;
    while (fgets(line, sizeof(line), f) != nullptr) {
        if (strncmp(line, "VmRSS:", 6) == 0) {
            long v = 0;
            if (sscanf(line + 6, "%ld", &v) == 1) {
                kb = v;
            }
            break;
        }
    }
    fclose(f);
    return kb < 0 ? -1 : (kb / 1024);
}

// 读 /proc/meminfo 的某个字段（kB）；读不到返回 -1。
static long MeminfoKb(const char * key) {
    FILE * f = fopen("/proc/meminfo", "r");
    if (f == nullptr) {
        return -1;
    }
    char line[256];
    const size_t keyLen = strlen(key);
    long kb = -1;
    while (fgets(line, sizeof(line), f) != nullptr) {
        if (strncmp(line, key, keyLen) == 0) {
            long v = 0;
            if (sscanf(line + keyLen, "%ld", &v) == 1) {
                kb = v;
            }
            break;
        }
    }
    fclose(f);
    return kb;
}

static long MemAvailableKb() { return MeminfoKb("MemAvailable:"); }
static long SwapFreeKb() { return MeminfoKb("SwapFree:"); }
static long SwapTotalKb() { return MeminfoKb("SwapTotal:"); }

// 解析 llm_mem.txt：逗号/分号/空白分隔的 key=value。
// 只认 ctx / batch / ubatch；非法值忽略，保留调用前的默认值。
static void ParseMemOptions(const std::string & s,
                            int32_t & nCtx, int32_t & nBatch, int32_t & nUbatch) {
    size_t i = 0;
    while (i < s.size()) {
        size_t j = s.find_first_of(",; \t\r\n", i);
        if (j == std::string::npos) {
            j = s.size();
        }
        const std::string kv = s.substr(i, j - i);
        i = j + 1;
        const size_t eq = kv.find('=');
        if (eq == std::string::npos) {
            continue;
        }
        const std::string k = kv.substr(0, eq);
        const std::string v = kv.substr(eq + 1);
        char * end = nullptr;
        const long n = std::strtol(v.c_str(), &end, 10);
        if (end == v.c_str() || *end != '\0') {
            continue;
        }
        if (k == "ctx" && n >= 512 && n <= 4096) {
            nCtx = static_cast<int32_t>(n);
        } else if (k == "batch" && n >= 32 && n <= 512) {
            nBatch = static_cast<int32_t>(n);
        } else if (k == "ubatch" && n >= 16 && n <= 512) {
            nUbatch = static_cast<int32_t>(n);
        }
    }
}

// 公共前缀复用判定的最小自测（定义在 Generate 附近；Init 的 memDesc 会调用）。
bool WarmPrefixMatches(const std::vector<llama_token> & tokens,
                       const std::vector<llama_token> & warmTokens);
bool WarmPrefixSelfTest();

// ---------------------------------------------------------------- init (async)

struct InitWork {
    napi_async_work work     = nullptr;
    napi_deferred   deferred = nullptr;
    std::string     path;
    /** MTP draft 模型路径（可选），空表示不启用投机解码 */
    std::string     mtpPath;
    std::string     id;       // out
    std::string     error;    // out
    int32_t         nThreads = kDefaultThreads;
    /** 可选的 `ctx=1024,batch=128,ubatch=256`（来自 filesDir/llm_mem.txt） */
    std::string     memLimits;
};

void InitExecute(napi_env /*env*/, void * data) {
    auto * w = static_cast<InitWork *>(data);

    {
        std::lock_guard<std::mutex> lk(g_log_mtx);
        g_last_log.clear();
    }
    llama_log_set(CaptureLog, nullptr);

    llama_model_params mp = llama_model_default_params();
    mp.n_gpu_layers = 0;                 // CPU only on OHOS today
    // ★★ 2026-11-29 OOM 治本：关掉 weight repacking。
    //
    // llama_model_default_params() 里 use_extra_bufts 默认是 **true**（llama-model.cpp:3778），
    // 它会把 ARM 上 Q4_K 的权重**重排成一份额外副本**（repack GEMV 用）。
    // 实测（hidumper --mem）：native heap 2.80 GB ≈ 4B 模型的一份副本，
    // 加上 .hap mmap 1.84 GB + GL 0.28 GB → VmHWM 5.6 GB，系统直接杀进程（terminateReason:2）。
    //
    // 代价：decode 不走 repack 的优化 GEMV，会慢一些（待测）。
    // 但 2.4 GB 内存与「不崩」相比，这笔交易必须做。
    // ★ 按模型大小自动决定（平衡性能与内存）：
    //   小模型（< kRepackMaxBytes）→ **开** repack（性能全开，repack 副本小，内存够）
    //   大模型（≥ kRepackMaxBytes）→ **关** repack（省 1 份权重副本，不 OOM）
    //
    // 实测（hidumper --mem）：
    //   4B Q4_K_M 2.38GB + repack → native heap 2.80GB，VmHWM 5.56GB → **崩溃**
    //   4B Q4_K_M       关 repack → native heap 0.45GB，VmHWM 3.16GB → **稳定 5/5**，
    //                                      代价：prefill 660→2600ms、decode 137→180ms/tok
    long modelBytes = -1;
    long availMb = -1;
    long swapFreeMb = -1;
    long swapTotalMb = -1;
    bool allowRepack = false;
    {
        long sz = -1;
        FILE * mf = fopen(w->path.c_str(), "rb");
        if (mf != nullptr) {
            if (fseek(mf, 0, SEEK_END) == 0) {
                sz = ftell(mf);
            }
            fclose(mf);
        }
constexpr long kRepackMaxBytes = 1700L * 1024 * 1024;   // 1.7 GB 阈值
        allowRepack = (sz > 0 && sz < kRepackMaxBytes);

        // ★★★ 用户强制开关（与 llm_threads.txt 同一机制，2026-11-29）
        //   真实路径是 <模型文件全路径>.repack.txt（即 llm_threads.txt 那种 filesDir 直放是**错的**）
        //   例如 /data/.../files/persona/qwen3.5-4b.gguf.repack.txt
        //   内容 "off" → 无论模型多小都关（省一份权重副本，慢但稳）
        //   内容 "on"  → 无论模型多大都开（快，内存风险自担）
        //   文件不存在 → 按模型大小自动（默认：<1.7GB 开、≥1.7GB 关）
        //
        // 为什么交给用户：repack 用「+1 份权重副本」换「prefill 快 4 倍」，
        // 是硬性权衡（4B 实测：开=prefill 660ms/内存 4.96GB；关=prefill 2700ms/内存 3.16GB）。
        // 有人能给 5GB 内存换速度，有人 16GB 机器也想稳。不该由代码替他们决定。
        const std::string repackFlag = w->path + ".repack.txt";
        char ov[16] = {0};
        FILE * rf = fopen(repackFlag.c_str(), "r");
        if (rf != nullptr) {
            if (fgets(ov, sizeof(ov), rf) != nullptr) {
                std::string o(ov);
                if (o.find("off") != std::string::npos) { allowRepack = false; }
                else if (o.find("on") != std::string::npos) { allowRepack = true; }
            }
            fclose(rf);
        }
        // ★ 2026-12-17 用户决定：App 层内存门控已撤（交给系统 LMK/OOM 回收）。
        //   不再因 MemAvailable/SwapFree 强制把用户主动开的 repack=on 关掉：
        //   allowRepack 只由「模型大小默认 + 用户 .repack.txt」决定，
        //   不再有 lowMem/lowSwap 硬底线强制 off 分支，也没有 UI 提示。
        //   内存/swap 数值仍读出来写进 diag（rb / memDesc）供观察，不参与决策。
        const long availKb = MemAvailableKb();
        availMb = availKb > 0 ? (availKb / 1024) : -1;
        const long swapKb = SwapFreeKb();
        swapFreeMb = swapKb > 0 ? (swapKb / 1024) : -1;
        const long swapTotalKb = SwapTotalKb();
        swapTotalMb = swapTotalKb > 0 ? (swapTotalKb / 1024) : -1;
        mp.use_extra_bufts = allowRepack;
        modelBytes = sz;

        char rb[256];
        snprintf(rb, sizeof(rb), " | repack=%s modelSize=%.0fMB avail=%ldMB swapFree=%ldMB swapTotal=%ldMB",
                 allowRepack ? "on" : "off",
                 sz > 0 ? sz / 1048576.0 : -1.0, availMb, swapFreeMb, swapTotalMb);
        std::lock_guard<std::mutex> lk(g_log_mtx);
        g_last_log = g_last_log + rb;
    }

    const long rss_before_load = RssMb();
    llama_model * model = llama_model_load_from_file(w->path.c_str(), mp);
    {
        char b[160];
        snprintf(b, sizeof(b), "MEM after model load: %ld MB (before %ld MB, +%ld)",
                 RssMb(), rss_before_load, RssMb() - rss_before_load);
        std::lock_guard<std::mutex> lk(g_log_mtx);
        g_last_log = g_last_log + " | " + b;
    }
    if (model == nullptr) {
        std::lock_guard<std::mutex> lk(g_log_mtx);
        w->error = "llama_model_load_from_file failed: " + g_last_log;
        return;
    }

    // 线程数自适应：调用方传 0（或负数）表示「按设备自动决定」。
    // 不直接用 hardware_concurrency 的全部 —— 留 1 个核给 UI/音频线程，
    // 否则生成时界面会明显卡顿。
    if (w->nThreads <= 0) {
        const unsigned hw = std::thread::hardware_concurrency();
        const int hwN = (hw > 0) ? (int) hw : 4;
        int pick = hwN - 1;
        if (pick < 2) { pick = 2; }
        if (pick > 8) { pick = 8; }
        w->nThreads = pick;
    }

    // ★ 内存参数（2026-12-14 参数化；同日晚 ubatch 回退）：默认 1024 / 128 / 256，可由 llm_mem.txt 覆盖。
    //   n_ctx 2048→1024：attention KV（Qwen3.5 只有 8 个 full-attention 层）约省 17MB；
    //     实际每轮 prompt 只有 100~140 token，1024 仍有 6 倍余量。保留。
    //   n_batch 保持 128：现有 prompt 最长 137 token（chat.log 实测），再小会超过
    //     llama_context 的 n_tokens <= n_batch 约定；它主要影响输入 embedding 预留。保留。
    //   n_ubatch 回到 256（请求值）：n_batch=128 时 llama 会夹到 min(128, 256)=128，
    //     与改动前（cp.n_ubatch=256 同被夹到 128）一致。
    //     ⚠ 2026-12-14 晚用户反馈「生成速度没一开始快」：真机 chat.log 对比显示
    //     ubatch 64 时 prefill 每轮 3800~4837ms，改前 2635~3893ms（慢约 1s/轮）。
    //     64 的内存收益未单独验证且很小；**以后不要再把 ubatch 降到 128 以下**。
    int32_t nCtx = 1024;
    int32_t nBatch = 128;
    int32_t nUbatch = 256;
    if (!w->memLimits.empty()) {
        ParseMemOptions(w->memLimits, nCtx, nBatch, nUbatch);
    }
    if (nBatch > nCtx) { nBatch = nCtx; }
    if (nUbatch > nBatch) { nUbatch = nBatch; }
    if (nUbatch < 16) { nUbatch = 16; }

    // ---- 解码性能调优 ----
    // decode 是显存/内存带宽瓶颈：每生成一个 token 都要把整个模型权重读一遍。
    // 这里两处能省带宽的地方：
    //  1) Flash Attention：省掉 attention 的中间矩阵物化
    //  2) KV cache 用 Q8_0 而不是 F16：KV 读写量减半
    // 如果 Q8 KV cache 在当前后端不被支持，llama_init 会失败——
    // 那时把 type_k/type_v 去掉、只保留 flash_attn 即可。
    bool kvQ8 = true;
    llama_context_params cp = llama_context_default_params();
    cp.n_ctx   = nCtx;
    cp.n_batch = nBatch;
    cp.n_ubatch = nUbatch;
    // ★ 只需最后一个位置的 logits（decode 每次只需 1 行）。
    // 默认会按 n_batch 分配 logits buffer 74 MiB（vocab 151936 × 128 × 4B），
    // 设成 1 省 74 MiB（mem-audit 实测）。
    cp.n_outputs_max = 1;
    cp.n_threads = w->nThreads;
    cp.n_threads_batch = w->nThreads;

    // ---- 解码性能调优 ----
    // decode 是显存/内存带宽瓶颈：每生成一个 token 都要把整个模型权重读一遍。
    // 这里两处能省带宽的地方：
    //  1) Flash Attention：省掉 attention 的中间矩阵物化
    //  2) KV cache 用 Q8_0 而不是 F16：KV 读写量减半
    // 如果 Q8 KV cache 在当前后端不被支持，llama_init 会失败——
    // 那时把 type_k/type_v 去掉、只保留 flash_attn 即可。
    cp.flash_attn_type = LLAMA_FLASH_ATTN_TYPE_ENABLED;
    cp.type_k = GGML_TYPE_Q8_0;
    cp.type_v = GGML_TYPE_Q8_0;

    llama_context * ctx = llama_init_from_model(model, cp);
    if (ctx == nullptr) {
        // Q8 KV cache 可能不被支持 —— 退一步只开 flash_attn，不带类型覆盖
        cp.type_k = GGML_TYPE_F16;
        cp.type_v = GGML_TYPE_F16;
        kvQ8 = false;
        ctx = llama_init_from_model(model, cp);
    }
    if (ctx == nullptr) {
        // 再退一步：全部默认（保住可用性优先）
        llama_context_params cplain = llama_context_default_params();
        cplain.n_ctx   = nCtx;
        cplain.n_batch = nBatch;
        cplain.n_ubatch = nUbatch;
        cplain.n_outputs_max = 1;
        cplain.n_threads = w->nThreads;
        cplain.n_threads_batch = w->nThreads;
        ctx = llama_init_from_model(model, cplain);
    }
    if (ctx == nullptr) {
        llama_model_free(model);
        w->error = "llama_init_from_model failed";
        return;
    }

    // ---- 投机解码（MTP）的 draft context ----
    // 只在调用方传了 mtpPath 时才建。
    // draft 通过 ctx_other 指向主 context，共享它的 KV cache，
    // 所以不会多占一份缓存。
    llama_model   * mtpModel = nullptr;
    llama_context * mtpCtx   = nullptr;
    if (!w->mtpPath.empty()) {
        llama_model_params mtpMp = llama_model_default_params();
        mtpMp.n_gpu_layers = 0;
        // draft 模型沿用与主模型相同的 repack 选择（用户 .repack.txt / 模型大小默认；不再看内存余量）
        mtpMp.use_extra_bufts = allowRepack;
        mtpModel = llama_model_load_from_file(w->mtpPath.c_str(), mtpMp);
        if (mtpModel == nullptr) {
            std::lock_guard<std::mutex> lk(g_log_mtx);
            w->error = "mtp model load failed: " + g_last_log;
            llama_free(ctx);
            llama_model_free(model);
            return;
        }
        llama_context_params mtpCp = llama_context_default_params();
        mtpCp.n_ctx             = nCtx;
        mtpCp.n_batch           = nBatch;
        mtpCp.n_ubatch          = nUbatch;
        mtpCp.n_outputs_max     = 1;
        mtpCp.n_threads         = w->nThreads;
        mtpCp.n_threads_batch   = w->nThreads;
        mtpCp.ctx_type          = LLAMA_CONTEXT_TYPE_MTP;
        mtpCp.ctx_other         = ctx;
        mtpCtx = llama_init_from_model(mtpModel, mtpCp);
        if (mtpCtx == nullptr) {
            std::lock_guard<std::mutex> lk(g_log_mtx);
            w->error = "mtp context init failed: " + g_last_log;
            llama_model_free(mtpModel);
            llama_free(ctx);
            llama_model_free(model);
            return;
        }
        // MTP draft 加载成功（日志走 g_last_log / 调用方提示）
    }

    const llama_vocab * vocab = llama_model_get_vocab(model);
    const int32_t n_vocab = llama_vocab_n_tokens(vocab);

    auto sp = llama_sampler_chain_default_params();
    llama_sampler * smpl = llama_sampler_chain_init(sp);
    // temp / top_p / repeat penalty: small models repeat themselves without it
    llama_sampler_chain_add(smpl, llama_sampler_init_penalties(n_vocab, 96, 1.3f, 0.0f, 0.0f));
    llama_sampler_chain_add(smpl, llama_sampler_init_top_k(40));
    llama_sampler_chain_add(smpl, llama_sampler_init_top_p(0.9f, 1));
    llama_sampler_chain_add(smpl, llama_sampler_init_temp(0.75f));
    llama_sampler_chain_add(smpl, llama_sampler_init_dist(LLAMA_DEFAULT_SEED));

    llama_batch_ext * batch = llama_batch_ext_init(ctx);
    if (batch == nullptr) {
        llama_sampler_free(smpl);
        llama_free(ctx);
        llama_model_free(model);
        w->error = "llama_batch_ext_init failed";
        return;
    }

    char repackDesc[192];
    // 2026-12-17 起不再有强制关闭 repack 的分支（原 lowMem/lowSwap 硬底线已撤）；
    // 这里只反映最终选择：用户 .repack.txt 优先，否则按模型大小默认。
    snprintf(repackDesc, sizeof(repackDesc), "repack=%s(forced=no)", allowRepack ? "on" : "off");

    char memBuf[420];
    snprintf(memBuf, sizeof(memBuf),
             "ctx=%u batch=%u ubatch=%u threads=%d kv=%s %s model=%.0fMB avail=%ldMB warmPrefixSelfTest=%s",
             llama_n_ctx(ctx), llama_n_batch(ctx), llama_n_ubatch(ctx), w->nThreads,
             kvQ8 ? "Q8_0" : "F16", repackDesc,
             modelBytes > 0 ? modelBytes / 1048576.0 : -1.0, availMb,
             WarmPrefixSelfTest() ? "ok" : "FAIL");

    auto * c = new Ctx();
    c->model = model;
    c->ctx   = ctx;
    c->mtpModel = mtpModel;
    c->mtpCtx   = mtpCtx;
    c->vocab = llama_model_get_vocab(model);
    c->smpl  = smpl;
    c->batch = batch;
    c->nCtx  = static_cast<int32_t>(llama_n_ctx(ctx));
    c->nBatch = static_cast<int32_t>(llama_n_batch(ctx));
    c->memDesc = memBuf;

    std::lock_guard<std::mutex> lk(g_ctx_mtx);
    w->id = std::to_string(g_next_id++);
    g_ctxs[w->id] = c;
}

void InitComplete(napi_env env, napi_status /*status*/, void * data) {
    auto * w = static_cast<InitWork *>(data);
    if (w->error.empty()) {
        napi_value idv = nullptr;
        napi_create_string_utf8(env, w->id.c_str(), w->id.size(), &idv);
        napi_resolve_deferred(env, w->deferred, idv);
    } else {
        napi_value msg = nullptr;
        napi_create_string_utf8(env, w->error.c_str(), w->error.size(), &msg);
        napi_value err = nullptr;
        napi_create_error(env, nullptr, msg, &err);
        napi_reject_deferred(env, w->deferred, err);
    }
    napi_delete_async_work(env, w->work);
    delete w;
}

napi_value InitModel(napi_env env, napi_callback_info info) {
    size_t argc = 4;
    napi_value argv[4] = { nullptr, nullptr, nullptr, nullptr };
    napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);

    auto * w = new InitWork();
    if (argc >= 1) {
        w->path = JsString(env, argv[0]);
    }
    if (argc >= 2) {
        int32_t n = 0;
        if (napi_get_value_int32(env, argv[1], &n) == napi_ok && n > 0) {
            w->nThreads = n;
        }
    }
    if (argc >= 3) {
        // 第三个参数：MTP draft 模型路径（传空串 = 不启用）
        w->mtpPath = JsString(env, argv[2]);
    }
    if (argc >= 4) {
        // 第四个参数：内存参数串（ctx=..,batch=..,ubatch=..）；空串 = 内置默认
        w->memLimits = JsString(env, argv[3]);
    }

    napi_value promise = nullptr;
    napi_create_promise(env, &w->deferred, &promise);

    napi_value name = nullptr;
    napi_create_string_utf8(env, "initModel", NAPI_AUTO_LENGTH, &name);
    napi_create_async_work(env, nullptr, name, InitExecute, InitComplete, w, &w->work);
    napi_queue_async_work(env, w->work);
    return promise;
}

// ---------------------------------------------------------------- generate (async)

struct GenWork {
    napi_async_work work     = nullptr;
    napi_deferred   deferred = nullptr;
    std::string     id;
    std::string     prompt;
    int32_t         maxTokens = kDefaultMaxTokens;
    std::string     output;   // out
    std::string     error;    // out
    int32_t         nTokens   = 0;
    // 性能拆解：prefill（处理 prompt）与 decode（逐 token 生成）分开计时
    int32_t         promptTokens = 0;
    /** 复用了多少 token 的 KV 缓存（省掉的 prefill 量） */
    int32_t         reusedTokens = 0;
    /** 公共前缀在哪分叉（诊断用，形如 " fork@25 prev=13 new=198"） */
    std::string     forkInfo;
    /** 是否被「双语答完就停」提前收掉（诊断用，见 ShouldStopBilingual） */
    bool            earlyStop = false;
    int64_t         prefillUs    = 0;
    int64_t         decodeUs     = 0;
};

// 最近一次生成的统计，供 ArkTS 查询（用来判断瓶颈在 prefill 还是 decode）
std::string g_last_stats;
std::mutex  g_stats_mtx;

// ---- 流式生成支持 ----
// ArkTS 侧轮询 g_partial 拿「到目前为止生成的文本」，
// 攒够一句就送去合成，实现「边生成边说」而不是等全部生成完。
std::string g_partial;
bool        g_partialDone = false;

void SetBatchTokens(llama_batch_ext * batch, const llama_token * tokens, int32_t n, llama_pos pos0) {
    llama_batch_ext_clear(batch);
    for (int32_t i = 0; i < n; i++) {
        const int32_t idx = llama_batch_ext_add_token(batch, 0, tokens[i]);
        const llama_pos pos = pos0 + i;
        llama_batch_ext_set_pos(batch, idx, &pos);
    }
    llama_batch_ext_set_output_logits(batch, n - 1, true);
}

// 文本里是否出现句末标点（。！？ 或 ASCII ! ?）。
// 只扫 UTF-8 字节，不需要解码：三个全角标点的字节序列是固定的
//    U+3002 。 = E3 80 82    U+FF01 ！ = EF BC 81    U+FF1F ？ = EF BC 9F
bool HasSentenceEnd(const std::string & s, size_t from) {
    for (size_t i = from; i < s.size(); ++i) {
        const unsigned char c = static_cast<unsigned char>(s[i]);
        if (c == '!' || c == '?') {
            return true;
        }
        if (c == 0xE3 && i + 2 < s.size() &&
            static_cast<unsigned char>(s[i + 1]) == 0x80 &&
            static_cast<unsigned char>(s[i + 2]) == 0x82) {
            return true;
        }
        if (c == 0xEF && i + 2 < s.size() &&
            static_cast<unsigned char>(s[i + 1]) == 0xBC &&
            (static_cast<unsigned char>(s[i + 2]) == 0x81 ||
             static_cast<unsigned char>(s[i + 2]) == 0x9F)) {
            return true;
        }
    }
    return false;
}

/**
 * 「双语答完了」判据 —— 满足就可以停 decode，后面的 token 是纯浪费。
 *
 * 为什么这是个**无损**优化：ArkTS 侧 PersonaEngine.parseReply 只取
 * `日本語|||中文` 两侧各自的**第一句**（firstSentence：遇到 。！？!? 就截断，
 * 或最多 30 字），`|||` 左右第一句之后的所有内容都会被丢掉。
 * （2026-12-11 更正：注释原写 60 字，实际 PersonaEngine.firstSentence 切 30 字 ——
 *  60 字那版会让单句合成/播放拉长，主线程长时间占用会触发 AppFreeze。）
 * 但那部分每个 token 在真机上要 91~159 ms（chat.log 实测 decode=4759ms/30tok），
 * 而且实测 genTokens 恒等于 MAX_TOKENS=30（一直在截断），说明模型写完答案后还在往下写。
 *
 * 判据刻意与 parseReply 完全对齐：
 *   1) `|||` 出现在**非 0 位置**（parseReply 的 `idx > 0` 才走双语分支）；
 *   2) `|||` 之后已经出现句末标点 —— 这就是 parseReply 会保留的那一句。
 * 于是停机丢掉的字节，正好是解析器本来就不要的字节，输出零变化。
 * 不满足（比如模型没吐 `|||`、或中文那句还没写完）就一直按 MAX_TOKENS 跑，
 * 行为与改动前完全一致。
 */
bool ShouldStopBilingual(const std::string & out) {
    const size_t sep = out.find("|||");
    if (sep == std::string::npos || sep == 0) {
        return false;
    }
    return HasSentenceEnd(out, sep + 3);
}

// 公共前缀快照是否能复用：本轮 prompt token 必须以 warmTokens 开头。
// 抽成独立函数，除 Generate 使用外，Init 时还会跑一次最小自测并写进 memDesc。
bool WarmPrefixMatches(const std::vector<llama_token> & tokens,
                       const std::vector<llama_token> & warmTokens) {
    if (tokens.size() < warmTokens.size()) {
        return false;
    }
    for (size_t i = 0; i < warmTokens.size(); ++i) {
        if (tokens[i] != warmTokens[i]) {
            return false;
        }
    }
    return true;
}

// 最小自测：相同前缀 true；中间不同 false；prompt 比快照短 false。
// 没有这条，去掉同步 clearWarmState 后「前缀被换人格但旧快照仍被复用」只能靠真机撞。
bool WarmPrefixSelfTest() {
    const std::vector<llama_token> warm = { 11, 22, 33 };
    const std::vector<llama_token> same = { 11, 22, 33, 44 };
    const std::vector<llama_token> diff = { 11, 22, 99, 44 };
    const std::vector<llama_token> shorter = { 11, 22 };
    return WarmPrefixMatches(same, warm)
        && !WarmPrefixMatches(diff, warm)
        && !WarmPrefixMatches(shorter, warm);
}

// 把 context 恢复到 warmup 快照（「公共前缀 prefill 完」的时刻）。
// 成功返回 true；失败时清空 KV（memory 部分可能已被 state_read 半写入），
// 调用方必须走全量 prefill 兜底。
bool RestoreWarmSnapshot(Ctx * c) {
    if (c->warmState.empty()) {
        return false;
    }
    // MTP draft context 通过 ctx_other 共享主 context 的 KV，恢复主 context 的
    // state 后 draft 侧的内部状态是否一致没有验证过 —— 有 MTP 时禁用快照路径。
    if (c->mtpCtx != nullptr) {
        return false;
    }
    const size_t got = llama_state_set_data(c->ctx, c->warmState.data(), c->warmState.size());
    if (got != c->warmState.size()) {
        llama_memory_clear(llama_get_memory(c->ctx), true);
        return false;
    }
    // 每轮从同一快照出发：重复惩罚的 token 历史也要清掉，否则上一轮的话会
    // 影响本轮采样
    llama_sampler_reset(c->smpl);
    return true;
}

void GenExecute(napi_env /*env*/, void * data) {
    auto * w = static_cast<GenWork *>(data);

    Ctx * c = nullptr;
    {
        std::lock_guard<std::mutex> lk(g_ctx_mtx);
        auto it = g_ctxs.find(w->id);
        if (it == g_ctxs.end()) {
            w->error = "context not found";
            return;
        }
        c = it->second;
    }

    std::lock_guard<std::mutex> lk(c->mtx);
    c->stop = false;

    // tokenize
    const int n_prompt = -llama_tokenize(c->vocab, w->prompt.c_str(), w->prompt.size(),
                                         nullptr, 0, true, true);
    if (n_prompt <= 0) {
        w->error = "tokenize failed";
        return;
    }
    std::vector<llama_token> tokens(n_prompt);
    if (llama_tokenize(c->vocab, w->prompt.c_str(), w->prompt.size(),
                       tokens.data(), n_prompt, true, true) < 0) {
        w->error = "tokenize failed (2)";
        return;
    }
    // n_ctx 现在可调小（默认 1024；llm_mem.txt 可覆盖）。prompt 超过它时直接报错，
    // 不要像旧代码那样依赖 llama 内部 assert/截断。
    if (n_prompt >= c->nCtx) {
        w->error = "prompt too long for n_ctx: " + std::to_string(n_prompt)
                 + " >= " + std::to_string(c->nCtx);
        return;
    }

    // ---- 公共前缀复用 ----
    // ChatML 的 system + few-shot 每轮完全相同，占 100+ token。
    // 保留这部分的 KV、只 prefill 增量，实测能把 prefill 从 5.3s 降到 1.4s。
    //
    // 两条路：
    //  1) warmup 快照（首选）：把 KV + DeltaNet 递归状态整块恢复到「公共前缀
    //     prefill 完」的时刻，本轮只 prefill 增量。Qwen3.5（hybrid / M-RoPE）
    //     的递归状态不能从中间截断，seq_rm 必然失败，只有这条路能复用。
    //  2) 传统前缀匹配 + seq_rm：只对纯 attention 模型（Qwen3-4B）有效。
    int32_t n_tokens = n_prompt;
    {
        llama_memory_t mem = llama_get_memory(c->ctx);
        int32_t n_keep = 0;

        const bool restored = RestoreWarmSnapshot(c);
        if (restored) {
            // 快照里的 KV / 递归状态只对 warmTokens 这一组 token 有效：
            // 本轮 prompt 的前 warmLen 个 token 必须与之一一相等，缺一个都不行
            const int32_t warmLen = static_cast<int32_t>(c->warmTokens.size());
            const bool same = WarmPrefixMatches(tokens, c->warmTokens);
            if (same) {
                n_keep = warmLen;
                w->forkInfo = " warm-snapshot";
            } else {
                // 前缀变了（比如运行时换了 persona 但没重新 warmup）：
                // 本轮全量 prefill 兜底（快照保留，换回 persona 后仍可用）
                llama_memory_clear(mem, true);
                n_keep = 0;
                w->forkInfo = " warm-mismatch(full-prefill)";
            }
        } else {
            // Qwen3.5 / Qwen3-VL 等使用 M-RoPE 的模型，KV cache 不能从中间截断复用：
            // llama_process 会报 "inconsistent sequence positions ... for M-RoPE it is
            // required that X < Y"，因为缓存最后一位置 X 已经超过新 batch 起始 Y。
            // 这类模型每轮直接清空 cache（牺牲 prefill 复用，换取正确性）。
            // 有 warmup 快照时不会走到这里。
            bool mropeModel = false;
            {
                char archBuf[64] = {0};
                llama_model * mdl = const_cast<llama_model *>(llama_get_model(c->ctx));
                if (mdl != nullptr &&
                    llama_model_meta_val_str(mdl, "general.architecture",
                                             archBuf, sizeof(archBuf)) > 0) {
                    const std::string a(archBuf);
                    if (a.find("qwen35") != std::string::npos ||
                        a.find("qwen3vl") != std::string::npos ||
                        a.find("qwen3next") != std::string::npos ||
                        a.find("mrope") != std::string::npos) {
                        mropeModel = true;
                    }
                }
            }

            if (!mropeModel) {
                const int32_t cap = std::min<int32_t>(c->cachedLen, n_prompt - 1);
                if (cap > 0 && !c->prevTokens.empty()) {
                    while (n_keep < cap &&
                           n_keep < static_cast<int32_t>(c->prevTokens.size()) &&
                           c->prevTokens[n_keep] == tokens[n_keep]) {
                        n_keep++;
                    }
                }
            } else {
                w->forkInfo = " mrope-noreuse";
            }
        }

        if (n_keep > 0) {
            if (!restored) {
                // 传统路径：丢掉公共前缀之后的旧 KV（p1 = -1 到末尾）。
                // 快照路径不需要：恢复时已经把 cache 精确重置到 warmLen。
                llama_memory_seq_rm(mem, 0, n_keep, -1);
            }
            SetBatchTokens(c->batch, tokens.data() + n_keep, n_prompt - n_keep, n_keep);
            n_tokens = n_prompt - n_keep;
            w->reusedTokens = n_keep;
            // 诊断：前缀为什么提前分叉
            if (n_keep < 60 && n_keep < (int32_t)c->prevTokens.size()) {
                char dbg[192];
                std::snprintf(dbg, sizeof(dbg), " fork@%d prev=%d new=%d",
                              n_keep, (int)c->prevTokens[n_keep], (int)tokens[n_keep]);
                w->forkInfo = dbg;
            }
        } else {
            llama_memory_clear(mem, true);
            SetBatchTokens(c->batch, tokens.data(), n_prompt, 0);
            n_tokens = n_prompt;
        }
        c->prevTokens.assign(tokens.begin(), tokens.end());
        c->cachedLen = n_prompt;
    }
    if (n_tokens <= 0) {
        w->error = "empty incremental prompt (identical to warmup prefix)";
        return;
    }
    w->promptTokens = n_prompt;

    const int64_t tAll0 = ggml_time_us();
    // n_pos 必须从「已复用的 token 数」开始 —— 否则位置编码和 KV cache 错位，
    // 模型会彻底混乱（实测 genTokens 冲到 5408、decode 时间溢出）。
    for (int n_pos = w->reusedTokens; n_pos + n_tokens < c->nCtx && w->nTokens < w->maxTokens; ) {
        const int64_t tStep0 = ggml_time_us();
        // 每次 decode 前清空日志，这样失败时 g_last_log 里就是这一步的真实原因
        {
            std::lock_guard<std::mutex> lk(g_log_mtx);
            g_last_log.clear();
        }
        if (llama_process(c->ctx, LLAMA_PROCESS_TYPE_DECODE, c->batch) != 0) {
            std::lock_guard<std::mutex> lk(g_log_mtx);
            w->error = "llama_process failed: " + g_last_log;
            return;
        }
        n_pos += n_tokens;
        const int64_t tStep1 = ggml_time_us();
        if (w->nTokens == 0 && n_pos > 0) {
            w->prefillUs = tStep1 - tAll0;   // 第一步同时包含 prefill
        } else {
            // 防御：计时器理论上单调，但降频/调度抖动时可能读到回退值，
            // 一旦累加出负数，打印时会变成天文数字（实测 389547974026ms）
            const int64_t dt = tStep1 - tStep0;
            if (dt > 0 && dt < 60000000LL) {
                w->decodeUs += dt;
            }
        }

        const llama_token tok = llama_sampler_sample(c->smpl, c->ctx, -1);
        if (llama_vocab_is_eog(c->vocab, tok)) {
            break;
        }
        char buf[256];
        const int np = llama_token_to_piece(c->vocab, tok, buf, sizeof(buf), 0, true);
        if (np > 0) {
            w->output.append(buf, np);
            // ---- 流式：每产一个 token 就同步到全局可见缓冲区 ----
            // 不在这里做 NAPI 回调（跨线程太复杂），而是让 ArkTS 侧轮询
            // getPartial()。轮询间隔 60ms，比 threadsafe_function 简单可靠。
            {
                std::lock_guard<std::mutex> lk(g_stats_mtx);
                g_partial = w->output;
                g_partialDone = false;
            }
        }
        w->nTokens++;

        // 双语答完就收（判据见 ShouldStopBilingual）。放在 nTokens++ 之后，
        // 统计里的 genTokens 仍是真实解码步数，省了多少一眼能看出来。
        if (ShouldStopBilingual(w->output)) {
            w->earlyStop = true;
            break;
        }

        if (c->stop.load()) {
            break;
        }

        SetBatchTokens(c->batch, &tok, 1, n_pos);
        n_tokens = 1;
    }
}

void GenComplete(napi_env env, napi_status /*status*/, void * data) {
    auto * w = static_cast<GenWork *>(data);
    {
        char sbuf[288];
        std::snprintf(sbuf, sizeof(sbuf),
                      "promptTokens=%d reused=%d genTokens=%d prefill=%lldms decode=%lldms%s%s",
                      w->promptTokens, w->reusedTokens, w->nTokens,
                      static_cast<long long>(w->prefillUs / 1000),
                      static_cast<long long>(w->decodeUs / 1000), w->forkInfo.c_str(),
                      w->earlyStop ? " early=1" : "");
        std::lock_guard<std::mutex> lk(g_stats_mtx);
        g_last_stats = sbuf;
        // 生成结束：让流式消费者知道没有更多内容了
        g_partial = w->output;
        g_partialDone = true;
    }
    if (w->error.empty()) {
        napi_value out = nullptr;
        napi_create_string_utf8(env, w->output.c_str(), w->output.size(), &out);
        napi_resolve_deferred(env, w->deferred, out);
    } else {
        napi_value msg = nullptr;
        napi_create_string_utf8(env, w->error.c_str(), w->error.size(), &msg);
        napi_value err = nullptr;
        napi_create_error(env, nullptr, msg, &err);
        napi_reject_deferred(env, w->deferred, err);
    }
    napi_delete_async_work(env, w->work);
    delete w;
}

napi_value Generate(napi_env env, napi_callback_info info) {
    size_t argc = 3;
    napi_value argv[3] = { nullptr, nullptr, nullptr };
    napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);

    auto * w = new GenWork();
    // 新一轮生成：清空流式缓冲区
    {
        std::lock_guard<std::mutex> lk(g_stats_mtx);
        g_partial.clear();
        g_partialDone = false;
    }
    if (argc >= 1) {
        w->id = JsString(env, argv[0]);
    }
    if (argc >= 2) {
        w->prompt = JsString(env, argv[1]);
    }
    if (argc >= 3) {
        int32_t n = 0;
        if (napi_get_value_int32(env, argv[2], &n) == napi_ok && n > 0) {
            w->maxTokens = n;
        }
    }
    // 硬上限：防止 JS 侧漏传参数导致失控生成（实测曾冲到 168 token，
    // 多出来的全是废话，白烧 CPU 还拖慢响应）
    if (w->maxTokens <= 0 || w->maxTokens > 128) {
        w->maxTokens = 64;
    }

    napi_value promise = nullptr;
    napi_create_promise(env, &w->deferred, &promise);

    napi_value name = nullptr;
    napi_create_string_utf8(env, "generate", NAPI_AUTO_LENGTH, &name);
    napi_create_async_work(env, nullptr, name, GenExecute, GenComplete, w, &w->work);
    napi_queue_async_work(env, w->work);
    return promise;
}

// ---------------------------------------------------------------- warm snapshot

struct WarmWork {
    napi_async_work work     = nullptr;
    napi_deferred   deferred = nullptr;
    std::string     id;
    std::string     prompt;
    std::string     out;      // stats: "tokens=<n> stateBytes=<m> prefillMs=<t>"
    std::string     error;
};

void WarmExecute(napi_env /*env*/, void * data) {
    auto * w = static_cast<WarmWork *>(data);

    Ctx * c = nullptr;
    {
        std::lock_guard<std::mutex> lk(g_ctx_mtx);
        auto it = g_ctxs.find(w->id);
        if (it == g_ctxs.end()) {
            w->error = "context not found";
            return;
        }
        c = it->second;
    }

    std::lock_guard<std::mutex> lk(c->mtx);
    c->stop = false;

    // MTP draft context 共享主 context 的 KV，快照恢复对它的影响没验证过 ——
    // 有 MTP 时拒绝 warmup（Generate 侧也会自动跳过快照路径）
    if (c->mtpCtx != nullptr) {
        w->error = "warm snapshot is not supported with an MTP draft context";
        return;
    }

    // tokenize 与 Generate 完全一致（add_special + parse_special），
    // 保证快照 token 序列 == 每轮 prompt 的前缀 token 序列
    const int n_prompt = -llama_tokenize(c->vocab, w->prompt.c_str(), w->prompt.size(),
                                         nullptr, 0, true, true);
    if (n_prompt <= 0) {
        w->error = "tokenize failed";
        return;
    }
    std::vector<llama_token> tokens(n_prompt);
    if (llama_tokenize(c->vocab, w->prompt.c_str(), w->prompt.size(),
                       tokens.data(), n_prompt, true, true) < 0) {
        w->error = "tokenize failed (2)";
        return;
    }

    if (n_prompt > c->nCtx) {
        w->error = "warmup prefix too long for n_ctx: " + std::to_string(n_prompt)
                 + " > " + std::to_string(c->nCtx);
        return;
    }
    const long rss_warm_start = RssMb();
    // 从零开始 prefill 公共前缀（system + few-shot），不做 decode。
    // 这一步只发生一次；之后每轮 Generate 恢复快照 + 只 prefill 增量。
    llama_memory_clear(llama_get_memory(c->ctx), true);

    const int64_t t0 = ggml_time_us();
    // 用实际配置的 n_batch（默认 128；llm_mem.txt 可覆盖），不再写死。
    const int32_t kBatch = std::max<int32_t>(1, std::min<int32_t>(c->nBatch, c->nCtx));
    for (int32_t off = 0; off < n_prompt; off += kBatch) {
        const int32_t n = std::min<int32_t>(kBatch, n_prompt - off);
        {
            std::lock_guard<std::mutex> lk(g_log_mtx);
            g_last_log.clear();
        }
        SetBatchTokens(c->batch, tokens.data() + off, n, off);
        if (llama_process(c->ctx, LLAMA_PROCESS_TYPE_DECODE, c->batch) != 0) {
            std::lock_guard<std::mutex> lk(g_log_mtx);
            w->error = "llama_process failed: " + g_last_log;
            return;
        }
    }

    // 保存完整 context state（attention KV + DeltaNet 递归状态 + cell 元数据）
    const long rss_after_prefill = RssMb();
    const size_t state_size = llama_state_get_size(c->ctx);
    if (state_size == 0) {
        w->error = "llama_state_get_size failed";
        return;
    }
    c->warmState.resize(state_size);
    if (llama_state_get_data(c->ctx, c->warmState.data(), state_size) != state_size) {
        c->warmState.clear();
        w->error = "llama_state_get_data failed";
        return;
    }
    c->warmTokens.assign(tokens.begin(), tokens.end());
    {
        char b[220];
        snprintf(b, sizeof(b), "MEM after warmup: rss=%ld MB (prefill_end=%ld) state=%.1fMB",
                 RssMb(), rss_after_prefill, state_size / 1048576.0);
        std::lock_guard<std::mutex> lk(g_log_mtx);
        g_last_log = g_last_log + " | " + b;
    }

    const int64_t t1 = ggml_time_us();
    char buf[320];
    std::snprintf(buf, sizeof(buf), "tokens=%d stateBytes=%zu prefillMs=%lld rss=%ldMB preRss=%ldMB",
                  n_prompt, state_size, static_cast<long long>((t1 - t0) / 1000),
                  RssMb(), rss_warm_start);
    w->out = buf;
}

void WarmComplete(napi_env env, napi_status /*status*/, void * data) {
    auto * w = static_cast<WarmWork *>(data);
    if (w->error.empty()) {
        napi_value out = nullptr;
        napi_create_string_utf8(env, w->out.c_str(), w->out.size(), &out);
        napi_resolve_deferred(env, w->deferred, out);
    } else {
        napi_value msg = nullptr;
        napi_create_string_utf8(env, w->error.c_str(), w->error.size(), &msg);
        napi_value err = nullptr;
        napi_create_error(env, nullptr, msg, &err);
        napi_reject_deferred(env, w->deferred, err);
    }
    napi_delete_async_work(env, w->work);
    delete w;
}

/// warmup(contextId, prefixPrompt): prefill 一遍公共前缀并保存状态快照。
/// prompt 必须是每轮 Generate prompt 的**公共前缀**（system + few-shot），
/// 不能包含本轮 user 输入 —— 快照会停在「前缀处理完」的位置。
/// resolve 为统计串 "tokens=<n> stateBytes=<m> prefillMs=<t>"。
napi_value Warmup(napi_env env, napi_callback_info info) {
    size_t argc = 2;
    napi_value argv[2] = { nullptr, nullptr };
    napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);

    auto * w = new WarmWork();
    if (argc >= 1) {
        w->id = JsString(env, argv[0]);
    }
    if (argc >= 2) {
        w->prompt = JsString(env, argv[1]);
    }

    napi_value promise = nullptr;
    napi_create_promise(env, &w->deferred, &promise);

    napi_value name = nullptr;
    napi_create_string_utf8(env, "warmup", NAPI_AUTO_LENGTH, &name);
    napi_create_async_work(env, nullptr, name, WarmExecute, WarmComplete, w, &w->work);
    napi_queue_async_work(env, w->work);
    return promise;
}

/// restoreWarmState(contextId): 手动把 context 恢复到快照，返回 "1" / "0"。
/// 正常情况下不用调 —— Generate 开头会自动恢复；可用于中断后手动复位。
napi_value RestoreWarmState(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value argv[1] = { nullptr };
    napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);

    const std::string id = (argc >= 1) ? JsString(env, argv[0]) : std::string();
    bool ok = false;
    Ctx * c = nullptr;
    {
        std::lock_guard<std::mutex> lk(g_ctx_mtx);
        auto it = g_ctxs.find(id);
        if (it != g_ctxs.end()) {
            c = it->second;
        }
    }
    if (c != nullptr) {
        std::lock_guard<std::mutex> lk(c->mtx);
        ok = RestoreWarmSnapshot(c);
    }
    napi_value out = nullptr;
    napi_create_string_utf8(env, ok ? "1" : "0", NAPI_AUTO_LENGTH, &out);
    return out;
}

/// clearWarmState(contextId): 丢弃快照（换 persona / 换 prompt 模板后，
/// 重新 warmup 之前调用，避免旧前缀反复 mismatch）。
napi_value ClearWarmState(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value argv[1] = { nullptr };
    napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);

    const std::string id = (argc >= 1) ? JsString(env, argv[0]) : std::string();
    Ctx * c = nullptr;
    {
        std::lock_guard<std::mutex> lk(g_ctx_mtx);
        auto it = g_ctxs.find(id);
        if (it != g_ctxs.end()) {
            c = it->second;
        }
    }
    if (c != nullptr) {
        std::lock_guard<std::mutex> lk(c->mtx);
        c->warmState.clear();
        c->warmTokens.clear();
    }
    napi_value undef = nullptr;
    napi_get_undefined(env, &undef);
    return undef;
}

// ---------------------------------------------------------------- stop / free / info

napi_value Stop(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value argv[1] = { nullptr };
    napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);

    const std::string id = (argc >= 1) ? JsString(env, argv[0]) : std::string();
    std::lock_guard<std::mutex> lk(g_ctx_mtx);
    auto it = g_ctxs.find(id);
    if (it != g_ctxs.end()) {
        it->second->stop = true;
    }
    napi_value undef = nullptr;
    napi_get_undefined(env, &undef);
    return undef;
}

void FreeCtx(Ctx * c) {
    if (c == nullptr) {
        return;
    }
    if (c->batch != nullptr) {
        llama_batch_ext_free(c->batch);
    }
    if (c->smpl != nullptr) {
        llama_sampler_free(c->smpl);
    }
    // MTP draft context 要在主 ctx 之前释放（它引用了主 ctx 的 KV）
    if (c->mtpCtx != nullptr) {
        llama_free(c->mtpCtx);
    }
    if (c->mtpModel != nullptr) {
        llama_model_free(c->mtpModel);
    }
    if (c->ctx != nullptr) {
        llama_free(c->ctx);
    }
    if (c->model != nullptr) {
        llama_model_free(c->model);
    }
    delete c;
}

napi_value Free(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value argv[1] = { nullptr };
    napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);

    const std::string id = (argc >= 1) ? JsString(env, argv[0]) : std::string();
    Ctx * c = nullptr;
    {
        std::lock_guard<std::mutex> lk(g_ctx_mtx);
        auto it = g_ctxs.find(id);
        if (it != g_ctxs.end()) {
            c = it->second;
            g_ctxs.erase(it);
        }
    }
    std::lock_guard<std::mutex> lk(g_ctx_mtx);
    FreeCtx(c);

    napi_value undef = nullptr;
    napi_get_undefined(env, &undef);
    return undef;
}

napi_value ModelInfo(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value argv[1] = { nullptr };
    napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);

    const std::string id = (argc >= 1) ? JsString(env, argv[0]) : std::string();
    std::lock_guard<std::mutex> lk(g_ctx_mtx);
    auto it = g_ctxs.find(id);
    if (it == g_ctxs.end()) {
        napi_value undef = nullptr;
        napi_get_undefined(env, &undef);
        return undef;
    }
    Ctx * c = it->second;
    char desc[256] = { 0 };
    llama_model_desc(c->model, desc, sizeof(desc));
    const uint64_t n_params = llama_model_n_params(c->model);

    char buf[512];
    snprintf(buf, sizeof(buf), "%s|%llu", desc, static_cast<unsigned long long>(n_params));
    std::string out(buf);
    if (!c->memDesc.empty()) {
        out += " | ";
        out += c->memDesc;
    }
    napi_value outv = nullptr;
    napi_create_string_utf8(env, out.c_str(), out.size(), &outv);
    return outv;
}

// ---------------------------------------------------------------- module init

/// 流式读取：返回 "<done>|<text>"。done=1 还在生成，done=0 已结束。
/// ArkTS 侧每 60ms 轮询一次，攒够一句就送去合成 —— 这样不用等全部生成完才开口。
napi_value GetPartial(napi_env env, napi_callback_info /*info*/) {
    std::string snapshot;
    bool done = false;
    {
        std::lock_guard<std::mutex> lk(g_stats_mtx);
        snapshot = g_partial;
        done = g_partialDone;
    }
    const std::string out = std::string(done ? "0|" : "1|") + snapshot;
    napi_value v = nullptr;
    napi_create_string_utf8(env, out.c_str(), out.size(), &v);
    return v;
}

napi_value LastStats(napi_env env, napi_callback_info /*info*/) {
    std::lock_guard<std::mutex> lk(g_stats_mtx);
    napi_value out = nullptr;
    napi_create_string_utf8(env, g_last_stats.c_str(), g_last_stats.size(), &out);
    return out;
}

napi_value Init(napi_env env, napi_value exports) {
    napi_property_descriptor desc[] = {
        { "initModel", nullptr, InitModel, nullptr, nullptr, nullptr, napi_default, nullptr },
        { "generate",  nullptr, Generate,  nullptr, nullptr, nullptr, napi_default, nullptr },
        { "warmup",          nullptr, Warmup,           nullptr, nullptr, nullptr, napi_default, nullptr },
        { "restoreWarmState",nullptr, RestoreWarmState, nullptr, nullptr, nullptr, napi_default, nullptr },
        { "clearWarmState",  nullptr, ClearWarmState,   nullptr, nullptr, nullptr, napi_default, nullptr },
        { "stop",      nullptr, Stop,      nullptr, nullptr, nullptr, napi_default, nullptr },
        { "free",      nullptr, Free,      nullptr, nullptr, nullptr, napi_default, nullptr },
        { "modelInfo", nullptr, ModelInfo, nullptr, nullptr, nullptr, napi_default, nullptr },
        { "lastStats", nullptr, LastStats, nullptr, nullptr, nullptr, napi_default, nullptr },
        { "getPartial", nullptr, GetPartial, nullptr, nullptr, nullptr, napi_default, nullptr },
    };
    napi_define_properties(env, exports, sizeof(desc) / sizeof(desc[0]), desc);

    llama_backend_init();
    return exports;
}

napi_value Cleanup(napi_env /*env*/, napi_value /*exports*/) {
    std::lock_guard<std::mutex> lk(g_ctx_mtx);
    for (auto & kv : g_ctxs) {
        FreeCtx(kv.second);
    }
    g_ctxs.clear();
    llama_backend_free();
    return nullptr;
}

} // namespace

static napi_module g_module = {
    .nm_version = 1,
    .nm_flags = 0,
    .nm_filename = nullptr,
    .nm_register_func = Init,
    .nm_modname = "llama_ohos",
    .nm_priv = nullptr,
    .reserved = { 0 },
};

extern "C" __attribute__((constructor)) void RegisterModule(void) {
    napi_module_register(&g_module);
}
