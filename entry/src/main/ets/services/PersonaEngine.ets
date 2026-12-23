import { initModel, generate, stop as llamaStop, free as llamaFree, modelInfo, lastStats, getPartial, warmup as llamaWarmup } from 'libllama_ohos.so';
import { BusinessError } from '@kit.BasicServicesKit';
import { fileIo } from '@kit.CoreFileKit';
import { util } from '@kit.ArkTS';
import { DiagLog } from './DiagLog';
import { MemoryGuard, MemorySnapshot } from './MemoryGuard';
/** 一次对话的结果：日语用来念，中文用来显示 */
/** classifyIntent() 的结果：把「模型的一句话判断」变成可执行的意图 */
export interface IntentGuess {
    /** 'alarm' | 'reminder' | 'chat' */
    intent: string;
    /** 时间短语原样（如「明天9点」），交给 AssistantExt.parseClock 解释 */
    when: string;
    /** 提醒内容（可空） */
    what: string;
}

export interface PersonaReply {
    /** 日语台词（交给 VITS 合成） */
    ja: string;
    /** 中文翻译（显示在气泡里）；模型没给中文时为空 */
    zh: string;
}
/** 流式回调：每凑出一句就回调一次 */
export interface StreamHandlers {
    /** 攒到一句（以 。！？ 结尾）时调用，用于立即合成播放 */
    onSentence: (ja: string) => void;
    /** 全部生成完时调用，带完整结果 */
    onDone: (reply: PersonaReply) => void;
    /** 出错 */
    onError: (msg: string) => void;
}
/**
 * 端侧人格引擎（自编 llama.cpp，支持 Qwen3）。
 *
 * 把「用户说的话」变成「角色该说的日语台词 + 中文翻译」。
 * 日语交给 G2P + VitsEngine 合成声音，中文显示在气泡里。
 *
 * 相比 hllama：
 *  - llama.cpp 是 2026-11 master，支持 Qwen3
 *  - 全异步（napi_async_work），生成时 UI 线程不阻塞
 *  - 采样参数在 C++ 侧固定（top_k/top_p/temp/repeat_penalty）
 */
export class PersonaEngine {
    private ctxId: string = '';
    private ready: boolean = false;
    /** system 变了、快照需要重建。下一次生成前检查 */
    private warmDirty: boolean = false;
    /** 快照是否已经建好（load 不再自动 warmup，由 Index 在 UI 稳定后再调 warmup()） */
    private warmupDone: boolean = false;
    /** 正在进行的 warmup，防止定时器与首轮对话同时预热两次 */
    private warmupInFlight: Promise<string> | null = null;
    /** diag.log 所在目录（warmup 统计仍要落盘） */
    private filesDir: string = '';
    private busy: boolean = false;

    /**
     * busy 的置位时间。
     *
     * 为什么要它：实测进程起来后 `busy` 会**卡在 true**（一次早先的生成被放弃、
     * 或某条路径没走完 finally），此后所有对话都报「上一条还在生成」，
     * 意图分类也被直接跳过（日志里是 skip=busy）。
     * 单线程引擎确实不能被并发调用，但**永久锁死**比并发更糟，
     * 所以超过 STALE_MS 的 busy 视为失效，自动释放。
     */
    private busySince: number = 0;
    private static readonly STALE_MS: number = 90000;

    /** busy 是不是「陈旧锁」（置位太久，认为持有者已经死了） */
    private busyStale(): boolean {
        // busySince===0 表示「这把锁不是 acquire() 拿的」—— 可能是历史遗留路径直接置的位，
        // 这种情况一律当陈旧锁处理，否则会永久锁死（实测就是这样卡住的）。
        return this.busy
            && (this.busySince === 0 || (Date.now() - this.busySince) > PersonaEngine.STALE_MS);
    }

    /** 尝试占用引擎。返回 false = 真的有生成在跑 */
    private acquire(): boolean {
        if (this.busy && !this.busyStale()) {
            return false;
        }
        this.busy = true;
        this.busySince = Date.now();
        return true;
    }

    /** 释放引擎 */
    private releaseBusy(): void {
        this.busy = false;
        this.busySince = 0;
    }
    /** 角色人设（用户可在设置页改） */
    private system: string = '';
    /** 模型信息，便于诊断 */
    private desc: string = '';
    /** 上一次生成的性能拆解（prefill / decode） */
    lastPerf: string = '';
    /** 实际使用的线程数（0=自动），便于日志归因 */
    threadsUsed: number = 0;
    /**
     * 快照的公共前缀：system + few-shot 三段（不含本轮 user 消息）。
     * **必须与 buildPrompt 的前三段逐字节一致**，否则 C++ 侧校验前缀不匹配会回退全量 prefill
     * （forkInfo=warm-mismatch）。
     */
    private static buildWarmPrefix(systemPrompt: string): string {
        // 快照一直推到「下一轮 user 消息的开头」：
        // 这个 <|im_start|>user\n 也是每轮固定的，进快照后每轮只算情境+输入以及后面的引导。
        return '<|im_start|>system\n' + systemPrompt + '<|im_end|>\n' +
            '<|im_start|>user\n' + PersonaEngine.FEWSHOT_USER + '<|im_end|>\n' +
            '<|im_start|>assistant\n' + PersonaEngine.buildFewshot() + '<|im_end|>\n' +
            '<|im_start|>user\n';
    }
    /** 每次对话前注入的情境（时间/天气），由调用方设置 */
    context: string = '';
    /**
     * 关于用户的记忆段（由 Index 用 MemoryStore.promptBlock 刷新；空串 = 没记忆，不注入）。
     *
     * ⚠️ 只拼进**本轮 user 消息前缀**，绝不进 system：system + few-shot 是 warm 快照的前缀，
     * 记忆每轮都可能变，进 system 会让每轮都全量 prefill（端侧实测十几秒）。
     */
    private memoryBlock: string = '';
    /** 最近几轮对话（由 Index 用 CardHistory.promptBlock 刷新；空串 = 没历史，不注入） */
    private historyBlock: string = '';

    /**
     * 刷新本卡的长程记忆 / 最近对话注入段（2026-12-15）。
     * 两段都为空 = 没记忆没历史，prompt 与旧版完全一致；不触碰 warmDirty（不在 warm 前缀里）。
     */
    setCardContext(memoryBlock: string, historyBlock: string): void {
        this.memoryBlock = (memoryBlock !== null && memoryBlock !== undefined) ? memoryBlock.trim() : '';
        this.historyBlock = (historyBlock !== null && historyBlock !== undefined) ? historyBlock.trim() : '';
    }

    /**
     * 本轮 user 消息的前缀段：情境（时间/天气）→ 关于用户的记忆 → 最近对话。
     * 空段直接省略（没记忆不注入）；全空返回空串（buildPrompt 与旧版逐字节一致）。
     * 独立成 static 纯函数，便于离线闸门直接验证注入顺序与「没记忆不注入」。
     */
    static buildUserPrefix(context: string, memoryBlock: string, historyBlock: string): string {
        const ctx: string = (context !== null && context !== undefined) ? context : '';
        const mem: string = (memoryBlock !== null && memoryBlock !== undefined) ? memoryBlock.trim() : '';
        const his: string = (historyBlock !== null && historyBlock !== undefined) ? historyBlock.trim() : '';
        let out: string = '';
        if (ctx.trim().length > 0) {
            out += '(' + ctx + ')\n';
        }
        if (mem.length > 0) {
            out += mem + '\n';
        }
        if (his.length > 0) {
            out += his + '\n';
        }
        return out;
    }
    /**
     * 双语输出要求。
     * 小模型不保证格式，所以解析侧有兜底（见 parseReply）。
     */
      /**
     * 默认人设（2026-12-17 从 1.0 商店版恢复去角色化：只给通用对话风格与输出格式，不写任何角色名）。
     *
     * ⚠️ 这个长度是**实测调出来的上限**：prefill 占真机总耗时 72%（~52 tok/s），
     * 而示例给太多会让 1.7B 直接崩 —— 实测 3 条 few-shot + 天气描述时，
     * 模型会输出空内容（`ja="|||"`）或只剩标点。所以只留 1 条示例。
     *
     * 注：第二轮起不再有防幻觉句（「情報は与えられたものだけ使い…」），
     * 那句被单独删除以省 20 token —— 若真机出现编造日期/天气，优先把它加回来。
     */
    /**
     * 角色人设（**不含示例**，且刻意压到最短）。
     *
     * ⚠️ 两个用血换来的约束：
     *  1. **few-shot 不能写在这里**：实测塞进 system 后 1.7B 会把它当本轮输出直接复读。
     *     示例走 buildPrompt 的多轮格式。
     *  2. **长度直接换算成延迟**：prefill 约 17ms/token，这段每多 10 token 就多 170ms。
     *     所以角色专属修饰（人物设定、称呼、口癖）都砍了，只留决定语气和格式的最小集。
     */
    /**
     * 第二轮精简后的人格提示词（实测 131 → 约 103 token）。
     *
     * 为什么要精简：Qwen3.5 用 M-RoPE，KV cache 不能部分复用，
     * 每轮 prefill 的时间和 prompt 长度成正比。实测 131 token 要 3.1 秒
     * （≈24ms/token），103 token 预计 2.5 秒以内。
     *
     * 保留：身份、双语格式（|||）、动作描写禁止、结尾 /no_think。
     * 第二轮两处独立改动（便于归因）：
     *   1. 砍掉「指揮官に従順」（约 -8 token）
     *   2. 单独删除防幻觉句「情報は与えられたものだけ使い、無ければ分からないと言う。」（约 -20 token）
     * ⚠️ 若输出崩：先恢复第 2 处，再恢复第 1 处；不要一次全回退，否则无法归因。
     */
    static readonly DEFAULT_PROMPT: string = 'あなたは親切で簡潔な会話相手。\n' +
        '「日本語|||簡体字中国語」の1行のみ。右は漢字、動作描写禁止。\n' +
        '/no_think';
    /**
     * 多轮示例用的固定对（只放一条，多了会拖慢 prefill 且容易崩）。
     *
     * 刻意压到最短：这段 + system 会进 KV cache，第一次算完就不再重算，
     * 但**首次** prefill 的成本和它成正比（4B 上约 39ms/token）。
     */
    private static readonly FEWSHOT_USER: string = 'おはよう';
    /**
     * few-shot 的 assistant 回复（全 App 只有这一份：中性、不含任何角色台词）。
     *
     * 上架版**不内置任何角色**（2026-12-17 恢复 1.0 去角色化改造），示例只负责教
     * 「日本語|||中文」的格式和基本语气；具体角色语气由卡片 persona.txt 提供
     * （推荐在卡里写一个「例：」），或由模型从 persona 描述里自己推断。
     *
     * 历史（2026-11-28）：曾按 `system === DEFAULT_PROMPT` 在两份示例之间切换，
     * 内置那份是傲娇台词。切到别的卡后「人格说元气偶像、示例说傲娇」→ 两者冲突，
     * 模型干脆**直接复读示例**（实测 output 就是原文 `ふん、遅いわ。`）。
     * 内置角色移除后这份分支已无意义，合并成中性一份；保留上述经过供追溯，
     * **它描述的是已删除的旧行为，不再代表当前实现**。
     *
     * ⚠ `buildWarmPrefix` 和 `buildPrompt` 必须用**同一个**（快照前缀要一致）——所以抽成 buildFewshot()。
     */
    private static readonly FEWSHOT_NEUTRAL: string = 'おはよう。|||早上好。';

    /**
     * 取 few-shot 的 assistant 回复：全 App 只有一份，保证快照前缀和本轮 prompt 一致。
     *
     * 必须是 **static**：`buildWarmPrefix` 是 static，
     * ArkTS 不允许 static 方法里用 `this`（报 arkts-no-standalone-this）。
     */
    private static buildFewshot(): string {
      return PersonaEngine.FEWSHOT_NEUTRAL;
    }
    /**
     * 生成上限。
     *
     * 双语比单语长（要留够 JA+ZH），但也不能给太多：
     * 实测设备降频时每 token 要 465ms，生成长了就是几十秒的等待。
     * 2026-12-17 起 App 层热/内存门控已撤（用户决定交给系统）：不再按热档压上限，
     * 普通对话固定用完整 30。
     */
    static readonly MAX_TOKENS: number = 30;
    /**
     * 长按（摸头/摸身）单句生成上限：一句话就够，不必给满 30。
     *
     * 2026-12-14：长按仍走 LLM（产品要求贴人设），但把上限压到 20 token，
     * 减少「说完一句还继续吐」的 decode 尾巴；这是产品上限，与系统热档无关。
     */
    static readonly LONGPRESS_MAX_TOKENS: number = 20;
    isReady(): boolean {
        return this.ready;
    }
    getDesc(): string {
        return this.desc;
    }
    /**
     * 换人格（卡片切换 / 人格页编辑）。
     *
     * ⚠️ 只改 `this.system` 不够：
     *   1. C++ 侧的**状态快照**是用旧 system 建的（warmPrefix 含 system），
     *      不清掉的话后续生成会拿到不匹配的前缀（虽然有回退，但白走一次）；
     *   2. 更要命的是 **`loadPersona` 里的预热 `p.chat('おはよう')`**：
     *      它会在旧人格的 KV cache 上生成一段对话（包含「指揮官」这类旧称呼）。
     *      切换到星野爱后，模型仍能看到那段历史 → 继续叫「指揮官」。
     *
     * 所以 system 真变了就必须**作废快照 + 清 KV**，下一轮从干净状态重新 prefill。
     */
    setSystemPrompt(prompt: string): void {
        if (prompt.length === 0 || prompt === this.system) {
            return;
        }
        this.system = prompt;
        if (this.ctxId.length > 0) {
            // 2026-12-14：这里**不再同步调** llamaClearWarm。
            // C++ 的 clearWarmState 是同步 NAPI，会等 c->mtx；若此刻 warmup 或
            // generate 正在跑（最长十几秒），UI 线程会被直接卡死。
            // 只置脏标志即可：下一轮 chat 会先 warmup()（C++ 重写快照）；
            // 即使有生成抢在前，C++ Generate 校验前缀不匹配也会回退全量 prefill。
            // 关键：光清不够。实测（promptTokens 仍 94 + reused=74 命中旧快照）说明
            // 上一次的 warmState 还在。所以标记 warmDirty，下一次生成前**重建**快照。
            this.warmDirty = true;
            this.warmupDone = false;
        }
    }
    /**
     * 加载 GGUF 模型（只做 llama context 初始化，**不再自动 warmup**）。
     *
     * 为什么拆开（2026-12-14 真机事故）：
     *   原实现在 initModel 之后立刻 prefill 公共前缀（4 线程 × 15~18s），而 Index
     *   之后还会再跑一次 `p.chat('おはよう')`；两段 CPU 正好叠在 WebView/GPU 初始化上。
     *   设备发热/后台音乐时，UI 与输入线程会被挤到 8s 无响应（AppInputBlock）。
     *   现在由 Index 在 UI 稳定后（默认延后 2.5s）再调 warmup()；2026-12-17 起不再按内存跳过。
     *
     * `llm_mem.txt`（可选，默认 `ctx=1024,batch=128,ubatch=256`；ubatch 受 n_batch=128 限制实际为 128）由 C++ 解析；
     * 不写就用 C++ 默认（同样偏内存安全）。`llm_threads.txt` 机制不变。
     *
     * @param threads 线程数。**传 0 或负数表示自动**（C++ 侧按设备核心数决定）。
     *                也可以放一个 `filesDir/llm_threads.txt`（内容就是一个数字）来
     *                临时覆盖 —— 调优时不用重新编译。
     */
    async load(ggufPath: string, systemPrompt: string, filesDir: string = '', threads: number = 0): Promise<string> {
        this.system = systemPrompt.length > 0 ? systemPrompt : PersonaEngine.DEFAULT_PROMPT;
        this.filesDir = filesDir;
        const t0 = Date.now();
        // 调优开关：文件覆盖 > 参数 > 自动（0 交给 C++ 探测硬件）
        let nThreads: number = threads;
        if (nThreads <= 0) {
            nThreads = 0;
        }
        if (filesDir.length > 0) {
            try {
                const f = fileIo.openSync(filesDir + '/llm_threads.txt', fileIo.OpenMode.READ_ONLY);
                const st = fileIo.statSync(filesDir + '/llm_threads.txt');
                const buf = new ArrayBuffer(st.size);
                try {
                    fileIo.readSync(f.fd, buf);
                }
                finally {
                    fileIo.closeSync(f);
                }
                const txt: string = util.TextDecoder.create('utf-8').decodeToString(new Uint8Array(buf)).trim();
                const n: number = parseInt(txt, 10);
                if (!Number.isNaN(n) && n > 0 && n <= 32) {
                    nThreads = n;
                }
            }
            catch (e) { /* 文件不存在就用默认 */ }
        }
        // 内存参数（可选）：ctx=1024,batch=128,ubatch=256；没有文件时 C++ 用内置默认
        let memLimits: string = '';
        if (filesDir.length > 0) {
            try {
                const f2 = fileIo.openSync(filesDir + '/llm_mem.txt', fileIo.OpenMode.READ_ONLY);
                try {
                    const st2 = fileIo.statSync(filesDir + '/llm_mem.txt');
                    if (st2.size > 0 && st2.size <= 256) {
                        const buf2 = new ArrayBuffer(st2.size);
                        fileIo.readSync(f2.fd, buf2);
                        memLimits = util.TextDecoder.create('utf-8').decodeToString(new Uint8Array(buf2)).trim();
                    }
                }
                finally {
                    fileIo.closeSync(f2);
                }
            }
            catch (e) { /* 文件不存在就用 C++ 默认 */ }
        }
        try {
            const id: string = await initModel(ggufPath, nThreads, '', memLimits);
            if (id === undefined || id === null || id.length === 0) {
                throw new Error('initModel 返回空');
            }
            this.ctxId = id;
            this.threadsUsed = nThreads;
            let info: string | undefined = undefined;
            try {
                info = modelInfo(id);
            }
            catch (e) { /* 可选 */ }
            this.ready = true;
            this.warmupDone = false;
            this.warmDirty = true;
            this.desc = `LLM 就绪 ${Date.now() - t0}ms | threads=${nThreads === 0 ? 'auto' : nThreads} | ${info ?? 'unknown'}`;
            return this.desc;
        }
        catch (e) {
            const err = e as BusinessError;
            this.ready = false;
            this.warmupDone = false;
            throw new Error('LLM 加载失败: ' + err.message);
        }
    }

    /**
     * 预热状态快照：把 system + few-shot 的公共前缀 prefill 一次并保存。
     *
     * 为什么必须做：Qwen3.5 是 hybrid（DeltaNet + attention），DeltaNet 递归状态不能从中间截断，
     * 所以每轮要么全量 prefill（十几秒），要么用状态快照恢复（0.2~0.6 秒）。
     * 这个调用已经异步（napi_async_work），不会阻塞 ArkTS 主线程；但会占满
     * `threads` 个核 15~18s，所以 Index 把它延后到 UI 稳定之后（不再按内存/热档跳过）。
     * 幂等：定时器和首轮对话同时触发时只会跑一次。
     */
    async warmup(): Promise<string> {
        if (!this.ready || this.ctxId.length === 0) {
            return '';
        }
        if (this.warmupDone) {
            return 'done';
        }
        if (this.warmupInFlight !== null) {
            return this.warmupInFlight;
        }
        const p: Promise<string> = this.runWarmup();
        this.warmupInFlight = p;
        try {
            return await p;
        }
        finally {
            if (this.warmupInFlight === p) {
                this.warmupInFlight = null;
            }
        }
    }

    private async runWarmup(): Promise<string> {
        try {
            const warmPrefix: string = PersonaEngine.buildWarmPrefix(this.system);
            const wr: string = await llamaWarmup(this.ctxId, warmPrefix);
            this.warmupDone = true;
            this.warmDirty = false;
            if (wr.length > 0 && wr.indexOf('tokens=') >= 0) {
                this.desc += ' | warm ' + wr;
                // 快照实测日志（用于向上游报告时提供真实 stateBytes）；异步写，不卡主线程
                if (this.filesDir.length > 0) {
                    DiagLog.write(this.filesDir, `warmup ${wr} prefixChars=${warmPrefix.length}`);
                }
            }
            return wr;
        }
        catch (e) {
            /* warmup 失败不影响正常生成（回退全量 prefill） */
            return '';
        }
    }
    /**
     * Qwen 的 chat 模板（带一条多轮示例）。
     *
     * 两个关键设计：
     *  1. 示例走 `<|im_start|>user/assistant` 结构，不能塞进 system ——
     *     否则 1.7B 会把示例当成上文继续续写（实测复读 prompt 原文）。
     *  2. **时间/天气放进 user 消息，而不是 system**。
     *     因为 system 一旦固定，将来就能复用它的 KV cache（省掉整段 prefill）；
     *     而现在每轮都往 system 里塞时间，等于每轮都得重算。
     */
    private buildPrompt(userText: string, jaOnly: boolean = false): string {
        // jaOnly：只让模型输出日语（不带 ||| 双语）。
        // 用于实验开关 splitTranslate —— 主生成 token 减半，中文改由 translate() 补。
        const sys: string = jaOnly
            ? this.system.replace(/「日本語\|\|\|簡体字中国語」の1行のみ。右は漢字、動作描写禁止。/, '日本語の1行のみ。動作描写禁止。')
            : this.system;
        // 情境（时间/天气）+ 关于用户的记忆 + 最近对话都跟着本轮输入走（放在 warm 前缀之后），
        // 保持 system + few-shot 恒定以便复用缓存。空记忆/空历史时这三段的行为与旧版一致。
        const userPrefix: string = PersonaEngine.buildUserPrefix(this.context, this.memoryBlock, this.historyBlock);
        return '<|im_start|>system\n' + sys + '<|im_end|>\n' +
            // few-shot：一轮真实的问答，给模型定语气和输出格式
            '<|im_start|>user\n' + PersonaEngine.FEWSHOT_USER + '<|im_end|>\n' +
            '<|im_start|>assistant\n' + PersonaEngine.buildFewshot() + '<|im_end|>\n' +
            // 本轮真实输入（情境前置，模型会当成场景提示）
            '<|im_start|>user\n' + userPrefix + userText + '/no_think<|im_end|>\n' +
            // Qwen3.5 取消了 /no_think 软开关（Qwen3 才认），完全靠 Jinja 模板的
            // enable_thinking 变量控制。我们直接拼 prompt、绕过了模板渲染，
            // 所以必须手动塞一个「已完成」的空 think 块。
            // 形式用 <think>\n\n</think>\n\n（带换行）而不是紧贴的 <think></think>：
            // Qwen3.5 训练数据里的空 think 块带换行，带换行的形式在分布内，更稳。
            '<|im_start|>assistant\n<think>\n\n</think>\n\n';
    }
    /**
     * 长按（摸头/摸身）专用短 prompt。
     *
     * 与 buildWarmPrefix(this.system) **逐字节一致**地以公共前缀开头，保证 warm
     * snapshot 命中（reused≈99）——这是唯一能避免每轮十几秒全量 prefill 的路。
     * 在公共前缀之后只追加：
     *   情境（摸头/摸身）+ `<|im_end|>` + assistant 头 + 空 think 块。
     *
     * 与普通 buildPrompt 的差别（省前置 token）：
     *  - 不带时间/天气 context（长按前本来就没注入）；
     *  - 不带 `/no_think`：Qwen3.5 已取消该软开关（见 buildPrompt 注释），
     *    留着只是白占 prefill token（实测长按 prompt 从 119 降）。
     * 不再拼历史：每轮都从同一快照出发。
     */
    private buildLongPressPrompt(situation: string): string {
        return PersonaEngine.buildWarmPrefix(this.system) + situation +
            '<|im_end|>\n' +
            '<|im_start|>assistant\n<think>\n\n</think>\n\n';
    }
    /**
     * 判断一句话能否安全送去日语 VITS。
     *
     * 问题：模型偶尔会在日语位置吐中文
     * （例如 `ja="/|哼，你这副蠢样。"`），
     * 日语 VITS 吃进去后音素序列异常，轻则合成垃圾音，
     * 重则 **synth 卡死**（实测过）。所以在 onSentence 前拦截。
     *
     * 规则：日语安全句 = 无简体中文特征字 + 无中文标点。
     * 日语汉字（如「私」「現在」）与假名是允许的，
     * 所以不能用「有汉字就拒绝」，只拦简体字黑名单。
     */
    /**
     * 简体字黑名单——只收日语绝对不用的字。
     * ⚠ 踩过的坑（上一版误杀了整个日语台词）：
     *   早（早い）、会（会話）、能（能力）、要（必要）、有（有名）、
     *   不（不満）、好（好き）、在（現在）、中（中=里面）、文（文字）、与（与える）、
     *   是（是非）、因（原因）…全都不能收。
     *   还有日语顿号、（U+3001）和引号「」也不能收！
     */
    private static readonly CN_CHARS: string = '这那你我他她它们了么吗嘛啥吧哈哼嘿唉哦奢呀哇喔呐呐呐呐呐你们我们哪哦得赶咋俺您操奶副蠢样翻译提醒闹钟睡觉起床喝吃跑走看说道听';
    static isJaSafe(text: string): boolean {
        if (text.length === 0) {
            return false;
        }
        // 1) 简体字黑名单（出现一个就判中文）
        for (let i = 0; i < text.length; i++) {
            if (PersonaEngine.CN_CHARS.indexOf(text.charAt(i)) >= 0) {
                return false;
            }
        }
        // 2) 中文标点（、，；：「」（））也判中文
        if (/[，、；：「」（）]/.test(text)) {
            return false;
        }
        return true;
    }
    /** 让角色回一句话（双语） */
    /**
     * 流式对话：**边生成边吐出完整句子**，让合成与生成并行。
     *
     * 解决的问题：原先要等 24 个 token 全部生成完（3.7 秒）才开始合成，
     * 用户等 5.5 秒才听到第一个音。流式后第一句（约 8 token）就能送去合成，
     * 首字延迟降到 1.5 秒左右，而总时长基本不变。
     *
     * 实现：C++ 每产一个 token 就更新全局缓冲区，这里每 60ms 轮询一次。
     * 用轮询而不是 threadsafe_function —— 跨线程回调在 NAPI 里容易出生命周期问题。
     *
     * 注意：句子只取 `|||` 左侧的日语部分，右侧中文不念，只用于显示。
     */
    async chatStream(userText: string, h: StreamHandlers, longPress: boolean = false,
        maxTokensCap: number = 0): Promise<void> {
        if (!this.ready) {
            h.onError('LLM 未就绪');
            return;
        }
        // 2026-12-17 用户决定：App 层热/内存门控已撤，交给系统热管理与 LMK/OOM 回收。
        // 这里只读一次内存/热档写进 diag 供观察，不参与任何决策、不拦生成。
        const memS: MemorySnapshot = MemoryGuard.read();
        if (!this.acquire()) {
            h.onError('上一条还在生成');
            return;
        }
        const t0: number = Date.now();
        // 快照还没建好（刚 load / 换过 system / 上次 warmup 失败）：
        // 在生成前补上。warmup() 幂等，不会和 Index 的定时预热重复跑。
        if (!this.warmupDone && this.ctxId.length > 0) {
            try {
                await this.warmup();
            }
            catch (e) { /* 失败就走全量 prefill */ }
        }
        let emittedJa: number = 0; // 已经送出去合成的日语字符数
        let lastLen: number = 0; // 上一次轮询看到的缓冲区长度
        let snapshot: string = '';
        try {
            // 2026-12-17 起不再按热档/内存收紧：普通 30、长按传入的 cap 20（仅产品上限）。
            const baseMaxTokens: number = maxTokensCap > 0
                ? Math.min(maxTokensCap, PersonaEngine.MAX_TOKENS)
                : PersonaEngine.MAX_TOKENS;
            const genMaxTokens: number = baseMaxTokens;
            // 每次生成记一条观察行：内存/热档数值 + 实际 token 上限（只记录，不影响决策）。
            DiagLog.write(this.filesDir, 'LLM gen: ' + MemoryGuard.summary(memS)
                + ' maxTokens=' + genMaxTokens + ' (base=' + baseMaxTokens + ')'
                + (longPress ? ' mode=longpress' : ''));
            // 不 await：让生成在后台跑，这里轮询进度
            const prompt: string = longPress ? this.buildLongPressPrompt(userText) : this.buildPrompt(userText);
            const task: Promise<string> = generate(this.ctxId, prompt, genMaxTokens);
            let finished: boolean = false;
            const taskDone = (): void => { finished = true; };
            task.then(taskDone).catch(taskDone);
            // 生成结束的**立即**通知：与下面的 sleep 赛跑，谁先到就醒。
            // 原来只靠 sleep(60) 才发现 done，等于把 onDone（中文气泡、收尾句
            // 合成、busy 释放）无谓地推后最多 60ms —— 而 generate() 早已 resolve，
            // GenComplete 里也早就把 g_partialDone 置 true 了。
            const settled: Promise<void> = task.then((): void => {
            }).catch((): void => {
            });
            while (true) {
                const raw: string = getPartial();
                const done: boolean = raw.length > 0 && raw.charAt(0) === '0';
                snapshot = raw.length > 2 ? raw.substring(2) : '';
                if (snapshot.length > lastLen) {
                    lastLen = snapshot.length;
                    // 只处理 `|||` 左侧的日语
                    const sep: number = snapshot.indexOf('|||');
                    const jaRegion: string = sep >= 0 ? snapshot.substring(0, sep) : snapshot;
                    // 找新出现的完整句子（句末标点结尾）
                    const pending: string = jaRegion.substring(emittedJa);
                    const m: RegExpMatchArray | null = pending.match(/^[^。！？\n]*[。！？]/);
                    if (m !== null && m[0].length > 0) {
                        const sentence: string = PersonaEngine.firstSentence(m[0]);
                        if (sentence.length > 0) {
                            emittedJa += m[0].length;
                            // 拦截模块已移除（2026-11-28：isJaSafe 误杀日语+emi 句子，
                            // 且 emittedJa 先推进导致被拦句子连同收尾兜底一起丢失 -> first=0 无声）。
                            // 中文/怪句子的防线由 synth 8 秒超时兜底（见 speakTextInner）。
                            try {
                                h.onSentence(sentence);
                            }
                            catch (e) { /* 单句失败不影响后续 */ }
                        }
                    }
                }
                if (done) {
                    break;
                }
                // 轮询间隔**自适应**。
                // 依据：getPartial() 每次只是拷一份 <300 字节的字符串（几十微秒），
                // 开销可以忽略；真正受影响的是「检测粒度」—— 落盘到被发现之间
                // 平均多等 interval/2。而真机 decode 一个 token 要 91~159ms
                // （chat.log: decode=2748~4759ms / 30 token），所以 60ms 粒度
                // 等于首字延迟白等 0~60ms。
                // 故：首句还没吐出来就保持 25ms 粒度，直到首句出现（长按首句常要
                //     4~8s，旧逻辑 1.5s 后回到 60ms 会白等 0~60ms）；首句之后回到
                //     60ms —— 后面只是补中文/收尾，用户已在听声音。
                const interval: number = (emittedJa === 0) ? 25 : 60;
                const tick: Promise<void> =
                    new Promise<void>((r: () => void) => setTimeout(r, interval));
                await Promise.race([settled, tick]);
            }
            // 兜底：等 generate 真正 resolve，拿完整文本和性能统计
            const raw: string = await task;
            this.lastPerf = lastStats();
            const reply: PersonaReply = PersonaEngine.parseReply(raw, true);
            // 收尾：把最后一句不完整的也吐出去（如果还没吐过）
            const sepEnd: number = raw.indexOf('|||');
            const jaAll: string = sepEnd >= 0 ? raw.substring(0, sepEnd) : raw;
            const tail: string = PersonaEngine.stripTags(jaAll).substring(Math.min(emittedJa, PersonaEngine.stripTags(jaAll).length));
            const tailSentence: string = PersonaEngine.firstSentence(tail);
            if (tailSentence.length > 0 && tailSentence.length < 40) {
                try {
                    h.onSentence(tailSentence);
                }
                catch (e) { /* 忽略 */ }
            }
            h.onDone(reply);
        }
        catch (e) {
            const err = e as BusinessError;
            h.onError((err !== null && err !== undefined && err.message) ? err.message : String(e));
        }
        finally {
            this.releaseBusy();
            this.lastPerf = this.lastPerf.length > 0 ? this.lastPerf : `gen=${Date.now() - t0}ms`;
        }
    }
    /**
     * @param jaOnly 只生成日语（实验开关 splitTranslate 用）。
     *               开启后主生成 token 减半，中文由调用方再用 translate() 补。
     */
    async chat(userText: string, jaOnly: boolean = false): Promise<PersonaReply> {
        if (!this.ready) {
            throw new Error('LLM 未就绪');
        }
        const memS: MemorySnapshot = MemoryGuard.read();
        // 2026-12-17 起 App 层热/内存门控已撤：memS 只写 diag 供观察，不拦生成。
        if (!this.acquire()) {
            throw new Error('上一条还在生成');
        }
        try {
            // 与 chatStream 一致：快照没建好就先补（幂等；失败则 C++ 回退全量 prefill）
            if (!this.warmupDone && this.ctxId.length > 0) {
                try {
                    await this.warmup();
                }
                catch (e) { /* 忽略 */ }
            }
            const genMaxTokens: number = PersonaEngine.MAX_TOKENS;
            // 与 chatStream 一致：只记录内存/热档与实际上限，供 diag 观察。
            DiagLog.write(this.filesDir, 'LLM gen: ' + MemoryGuard.summary(memS)
                + ' maxTokens=' + genMaxTokens + ' (base=' + PersonaEngine.MAX_TOKENS + ')');
            const raw: string = await generate(this.ctxId, this.buildPrompt(userText, jaOnly), genMaxTokens);
            this.lastPerf = lastStats();
            const reply: PersonaReply = PersonaEngine.parseReply(raw, true);
            return reply;
        }
        finally {
            this.releaseBusy();
        }
    }
    /**
     * 让模型判断「这句话是不是在要求设定闹钟/提醒」，并抽时间短语。
     *
     * 为什么需要它：`IntentRouter` 是关键词正则，只能穷举说法；而且 ASR 会吃词
     * （实测「帮我定一个明天9点的闹铃」→ 识别成「定一个明天九点的」，闹铃两个字没了）。
     * 结果就是掉进人格闲聊、不设闹钟。这里用本地模型做一次**窄任务**分类，
     * 抽到结果再交给确定性的 `AssistantExt` 去执行（模型永远不直接操作系统能力）。
     *
     * 性能注意：decode 约 250ms/token，所以输出必须极短（一行 JSON，~15 token）。
     * 调用方只在「正则没命中 + 句子里有时间线索」时才进这里，日常闲聊不会付这个延迟。
     *
     * 解析不用 JSON.parse（ArkTS 里给 JSON 结果定型很别扭），直接正则抠字段，
     * 这样模型偶尔多吐几个字也不至于整条失败。
     */
    /**
     * 分类器熔断标志。
     *
     * 实测：`generate()` 在「warm snapshot 刚建好」的上下文里再调一次时，
     * 回调可能永远不来 —— 路由就卡死在 await 上，用户看到的是「说完毫无反应」。
     * 分类只是锦上添花，不能因此拖住对话。所以：一次超时 -> 本轮进程内永久停用分类器，
     * 直接退回正则 + 闲聊。
     */
    static classifyBroken: boolean = false;

    /** 上一次 classifyIntent 为什么跳过（broken/notready/busy/empty，空=真的跑了） */
    static lastSkip: string = '';

    async classifyIntent(text: string): Promise<IntentGuess> {
        const none: IntentGuess = { intent: 'chat', when: '', what: '' };
        // 记录「为什么没分类」，否则字段里只看到 intent=chat，无从判断是模型说的还是根本没跑
        PersonaEngine.lastSkip = '';
        if (PersonaEngine.classifyBroken) {
            PersonaEngine.lastSkip = 'broken';
            return none;
        }
        if (!this.ready) {
            PersonaEngine.lastSkip = 'notready';
            return none;
        }
        if (!this.acquire()) {
            PersonaEngine.lastSkip = 'busy';
            return none;
        }
        // acquire 成功即已置 busy，下面 finally 会释放
        if (text.length === 0) {
            PersonaEngine.lastSkip = 'empty';
            return none;
        }
        try {
            const prompt: string = '<|im_start|>system\n' +
                '意図分類器。ユーザーの文が「目覚まし時計・リマインダーを設定する要求」かを判定し、' +
                '一行のJSONだけを出力する。説明禁止。\n' +
                '例: {"intent":"alarm","when":"明天9点"}\n' +
                '例: {"intent":"reminder","when":"下午3点","what":"开会"}\n' +
                '例: {"intent":"chat"}\n' +
                '規則: 明確に「鳴らして/起こして/知らせて/設定して」を求める時だけalarmかreminder。' +
                '雑談・質問・予定の報告は chat。when は文中の時刻表現をそのまま抜き出す。' +
                '<|im_end|>\n' +
                '<|im_start|>user\n' + text + '<|im_end|>\n' +
                '<|im_start|>assistant\n<think>\n\n</think>\n\n';
            // 硬超时 6s：正常一次分类 ~10 个 token（约 3s）；超过 6s 视为卡死
            let timer: number = -1;
            const raw: string = await Promise.race([
                generate(this.ctxId, prompt, 48),
                new Promise<string>((_ok: (v: string) => void, bad: (e: Error) => void) => {
                    timer = setTimeout(() => {
                        bad(new Error('classify timeout'));
                    }, 6000);
                })
            ]);
            if (timer >= 0) {
                clearTimeout(timer);
            }
            const clean: string = PersonaEngine.stripTags(raw);
            const mi = /"intent"\s*:\s*"([a-zA-Z]+)"/.exec(clean);
            const mw = /"when"\s*:\s*"([^"]*)"/.exec(clean);
            const mt = /"what"\s*:\s*"([^"]*)"/.exec(clean);
            const intent: string = mi === null ? '' : mi[1];
            if (intent !== 'alarm' && intent !== 'reminder') {
                return none;
            }
            const when: string = mw === null ? '' : mw[1].trim();
            // 没有时间短语就不算指令 —— 宁可掉回闲聊，也不要瞎设一个闹钟
            if (when.length === 0 || when.length > 24) {
                return none;
            }
            const what: string = mt === null ? '' : mt[1].trim();
            return { intent: intent, when: when, what: what.length > 40 ? '' : what };
        }
        catch (e) {
            const err = e as Error;
            if (err !== null && err !== undefined && err.message === 'classify timeout') {
                // 见 classifyBroken 注释：宁可没有这个功能，也不能卡住对话
                PersonaEngine.classifyBroken = true;
            }
            return none;
        }
        finally {
            this.releaseBusy();
        }
    }
    /**
     * 把日语翻成中文（**独立一次简单调用**）。
     *
     * 为什么要单独做：模型同时「扮演角色」+「输出双语」时，实测经常只吐日语。
     * 拆成纯翻译任务后成功率高得多。
     *
     * ⚠️ prompt 必须**极严**：实测宽松写法会让模型复述指令
     * （`zh="好的，用户让我把日语翻译成简体中文..."`）。所以：
     *  - 用「译:」这种紧凑格式，不给它写解释的空间
     *  - 输出侧再做一次元词过滤兜底
     */
    async translate(ja: string): Promise<string> {
        if (!this.ready || ja.length === 0 || !this.acquire()) {
            return '';
        }
        try {
            const prompt: string = '<|im_start|>system\n翻訳機。日本語を簡体字中国語へ。訳文のみ、他の文字は禁止。<|im_end|>\n' +
                '<|im_start|>user\n訳: ' + ja + '<|im_end|>\n' +
                // Qwen3.5 取消了 /no_think 软开关（Qwen3 才认），完全靠 Jinja 模板的
                // enable_thinking 变量控制。我们直接拼 prompt、绕过了模板渲染，
                // 所以必须手动塞一个「已完成」的空 think 块。
                // 形式用 <think>\n\n</think>\n\n（带换行）而不是紧贴的 <think></think>：
                // Qwen3.5 训练数据里的空 think 块带换行，带换行的形式在分布内，更稳。
                '<|im_start|>assistant\n<think>\n\n</think>\n\n';
            const raw: string = await generate(this.ctxId, prompt, 40);
            const s: string = PersonaEngine.firstSentence(PersonaEngine.stripTags(raw));
            if (s.length === 0 || PersonaEngine.hasKana(s)) {
                return '';
            }
            // 兜底：把「复述指令」的脏输出挡掉
            if (PersonaEngine.looksLikeMeta(s)) {
                return '';
            }
            return s;
        }
        catch (e) {
            return '';
        }
        finally {
            this.releaseBusy();
        }
    }
    /**
     * 判断一段「中文」是不是模型在复述任务说明，而不是真的译文。
     *
     * 实测两种泄漏：
     *  - 4B 会说「好的，用户让我把日语翻译成简体中文…」（中文元话语）
     *  - 也会直接用英文思考「Okay, the user wants me to translate…」
     */
    static looksLikeMeta(s: string): boolean {
        // 中文元话语
        if (/用户(让|要|说|希望)|翻译成|只输出|译文|以下是|好的，|当然可以/.test(s)) {
            return true;
        }
        // 英文：译文不该有英文字母开头，也不该出现这些思考词
        if (/^[A-Za-z]/.test(s) || /the user|translate|Okay|Sure|I need|Japanese/i.test(s)) {
            return true;
        }
        return false;
    }
    /** 请求停止（当前生成会在下一个 token 边界退出） */
    requestStop(): void {
        if (this.ctxId.length > 0) {
            try {
                llamaStop(this.ctxId);
            }
            catch (e) { /* 忽略 */ }
        }
    }

    /**
     * 字符串里有没有假名。
     *
     * 用来识别「模型假装翻译」：1.7B 有时会把 `|||` 右侧也写成日语
     * （实测 `zh="今日はどうでしたか？"`），气泡主行就会显示成日语。
     * 这种「翻译」不如没有 —— 宁可留空。
     */
    static hasKana(s: string): boolean {
        return /[\u3040-\u309F\u30A0-\u30FF]/.test(s);
    }
    /**
     * 解析双语输出 `日本語|||中文`。
     *
     * 三条兜底（小模型不保证格式）：
     *  1. 有 `|||` -> 正常拆
     *  2. 没有   -> 整段当日语，中文留空（气泡只显示日语）
     *  3. 拆完一侧为空 / **右侧还是假名（没真翻译）** -> 中文留空
     */
    /**
     * 解析模型输出为「日语台词 + 中文翻译」。
     *
     * @param full 是否保留**完整多句**（不只取第一句）。
     *
     * ⚠ 2026-11-29 修复「声音三句、气泡一句」不一致：
     *   - **流式路径**（onSentence）把 `|||` 左侧的**每一句**都送去合成 → 声音连说三句；
     *   - **气泡路径**（onDone → parseReply）只取 firstSentence → 只显示一句。
     *   两边标准不一致，用户听到 3 句但看到 1 句。
     *
     *   所以：**气泡用 full=true**（和声音对齐）；
     *   其他需要「一句话」的场景（比如台词库兵底、短提示）用 full=false。
     */
    static parseReply(raw: string, full: boolean = false): PersonaReply {
        const s: string = PersonaEngine.stripTags(raw);
        const sep: string = '|||';
        const idx: number = s.indexOf(sep);
        if (idx > 0) {
            // 长按 maxTokens 收紧后模型可能在分隔符中途被截断（只剩 `||`）：
            // 把落单的竖线清掉，避免气泡里出现 `...||` / 语音尾句念出嘴形。
            const jaRaw: string = PersonaEngine.stripTags(s.substring(0, idx)).trim().replace(/\|+$/, '');
            const zhRawAll: string = PersonaEngine.stripTags(s.substring(idx + sep.length)).trim().replace(/^\|+/, '');
            const ja: string = full ? jaRaw : PersonaEngine.firstSentence(jaRaw);
            const zhCandidate: string = full ? zhRawAll : PersonaEngine.firstSentence(zhRawAll);
            if (ja.length > 0) {
                // 右侧若仍是假名，说明模型没真翻译 —— 别把日语当中文显示
                const zh: string = (zhCandidate.length > 0 && !PersonaEngine.hasKana(zhCandidate)) ? zhCandidate : '';
                return { ja: ja, zh: zh };
            }
        }
        const only: string = (full ? s.trim() : PersonaEngine.firstSentence(s)).replace(/\|+$/, '');
        return { ja: only, zh: '' };
    }
    /**
     * 剥离所有模板/特殊 token。
     *
     * Qwen3 实测会吐出各种形状的残留，而且经常不配对：
     *   正常:  thinking...<｜end▁of▁thinking｜>台词
     *   异常: </tool_call> <think> 台词
     * 所以不能只匹配成对块，直接按「尖括号包起来的东西」一刀切。
     * 台词里不可能出现尖括号，这么做是安全的。
     */
    static stripTags(raw: string): string {
        let s: string = raw;
        s = s.replace(/<\|[^|]{0,40}\|>/g, ' ');
        s = s.replace(/<\/?[A-Za-z_][^>]{0,60}>/g, ' ');
        s = s.replace(/<\/?｜[^｜]{0,60}｜>/g, ' ');
        s = s.replace(/[<>]{1,2}[A-Za-z_/｜][^<>\s]{0,40}[<>]{1,2}/g, ' ');
        s = s.replace(/[\r\n]+/g, ' ').trim();
        const stops: string[] = ['USER:', 'User:', '指挥'];
        for (let i = 0; i < stops.length; i++) {
            const idx: number = s.indexOf(stops[i]);
            if (idx > 0) {
                s = s.substring(0, idx);
            }
        }
        return s.trim();
    }
    /** 只留第一句，并去掉引号与开头的动作描述 */
    static firstSentence(s: string): string {
        let t: string = s.replace(/^["「『\s]+/, '').replace(/["」』\s]+$/, '');
        // 剥离开头的（动作描述）/ (action)，小模型爱写这个，念出来会很怪
        t = t.replace(/^[（(][^）)]{0,60}[）)][\s　]*/g, '');
        // 整句里夹着的中文/英文动作描述（如 "(cheeks were scratched by the commander)"）
        t = t.replace(/[（(][^）)]{0,80}[）)]/g, ' ');
        t = t.replace(/\s{2,}/g, ' ').trim();
        // ★ 2026-11-29：上限从 60 降到 30 字。
        // 依据（crash-hunt 报告）：上一次崩溃是 AppFreeze（主线程卡 10.12s），
        // 卡点是 MindSpore 的 Predict 回调。单句越长，声码器 predict 越久，
        // 被判定假死的风险越高。切成 30 字内的短句能把单次
        // predict 的最坏耗时砍一半以上（m2w 基本与音节数成正比）。
        // 代价：长句会被切得更碎，语音韵律略逊。
        const m: RegExpMatchArray | null = t.match(/^[^。！？!?]{1,30}[。！？!?]?/);
        if (m !== null && m[0].length > 0) {
            t = m[0];
        }
        return t.trim();
    }
    /** 兼容旧调用：只要日语文本 */
    static cleanup(raw: string): string {
        return PersonaEngine.parseReply(raw).ja;
    }
    free(): void {
        if (this.ctxId.length > 0) {
            try {
                llamaFree(this.ctxId);
            }
            catch (e) { /* 忽略 */ }
            this.ctxId = '';
        }
        this.ready = false;
        this.warmupDone = false;
        this.warmDirty = true;
        this.warmupInFlight = null;
        this.desc = '';
    }
}
