import { PlaybackPcm } from './audio/PlaybackPcm';
import { mindSporeLite } from '@kit.MindSporeLiteKit';
import { audio } from '@kit.AudioKit';
import { fileIo } from '@kit.CoreFileKit';
import { resourceManager } from '@kit.LocalizationKit';
import { util } from '@kit.ArkTS';

/** 说话人条目 */
export interface SpeakerEntry {
  name: string;
  id: number;
}

/**
 * 模型自描述（与具体模型无关）。由 PC 端 cardkit 生成。
 * 推理器只读这里，不认识任何具体模型。
 */
export interface ModelMeta {
  engine: string;
  name: string;
  sample_rate: number;
  hop_length: number;
  add_blank: boolean;
  n_speakers: number;
  speakers: SpeakerEntry[];
  symbols: string[];
  g2p_type: string;
  accent_dict: string;
  kana_table: string;
  /** v2 两段：时长预测合在 text2dur 内部 */
  model_text2dur: string;
  model_mel2wav: string;
  duration_mode: string;
}

/** 一次合成的结果与统计信息 */
export class SynthResult {
  audio: Float32Array = new Float32Array(0);
  sampleRate: number = 22050;
  tText: number = 0;
  tMel: number = 0;
  t2dMs: number = 0;
  m2wMs: number = 0;
  peak: number = 0;

  get duration(): number {
    return this.audio.length / this.sampleRate;
  }
}

/** rawfile / 沙箱读取结果 */
class RawBuf {
  buf: ArrayBuffer = new ArrayBuffer(0);
  read: number = 0;
  expect: number = 0;
}

/**
 * 通用 VITS 推理器（vits-mobile/v1，两段架构）。
 *
 *   A text2dur(x, x_lengths, sid) -> m_p, logs_p, x_mask, logw
 *   C mel2wav (z_p, y_mask, sid)  -> audio
 *
 * 时长预测合进 A 段（避免孤立输出被图优化删掉），g 由各模型内部算。
 * 对齐展开在这里用纯数组实现（ONNX 版那部分会引入 NonZero/ScatterND）。
 */
export class VitsEngine {
  /**
   * 明显不可用的模型文件（占位 / 全零 / 过小）的错误前缀。
   * Index.loadVoiceForCard 见到它不走「切卡失败」，而是按「文字卡」降级（不崩、气泡文本兜底）。
   */
  static readonly UNUSABLE_MODEL_PREFIX: string = 'VOICE_UNUSABLE:';
  /** 合法 .ms（MS Lite flatbuffer，实测 26MB / 92MB）远大于此；低于它视为占位/损坏 */
  private static readonly MIN_MODEL_BYTES: number = 4096;

  private meta: ModelMeta | null = null;
  private t2d: mindSporeLite.Model | null = null;
  private m2w: mindSporeLite.Model | null = null;
  private dim: number = 0;        // 隐层通道，首次推理后从 m_p 形状推断
  private ready: boolean = false;
  private rngState: number = 0x12345678;

  /** 最近一次推理的诊断（输出清单 / logw 统计），供界面或日志使用 */
  diag: string = '';
  /** 常驻的音频渲染器（每次播放新建会泄漏，实测两次后卡死） */
  private renderer: audio.AudioRenderer | null = null;
  /** 串行化播放，避免两次播放在同一个 renderer 上交错 */
  private playbackTail: Promise<void> = Promise.resolve();
  private synthesizing: boolean = false;

  /** FIFO 覆盖创建、写入、销毁。先占位再 await，避免两个首播各建一个 renderer。 */
  private async acquirePlayback(): Promise<() => void> {
    const previous = this.playbackTail;
    let unlock: () => void = () => {};
    this.playbackTail = new Promise<void>((resolve: () => void) => { unlock = resolve; });
    await previous;
    return unlock;
  }
  /**
   * 播放代次：每次 interrupt() 自增。正在等待「播完」或写循环中的 play 看到代次变化
   * 立即收尾（Promise resolve / onComplete(interrupted=true)），用于切卡/切后台/手动停。
   */
  private playGen: number = 0;
  /** 当前「等播完」的唤醒函数（interrupt 时调用它立刻结束等待） */
  private waitCancel: (() => void) | null = null;
  /** interrupt() 排入的 flush 链：下一次 play 写入前先等它清空旧缓冲 */
  private flushChain: Promise<void> = Promise.resolve();
  /** 输入张量的实际 dtype（排查 int32/int64 用） */
  inDtype: number = -1;

  /**
   * 两段模型的推理精度（**分开配**）。
   *
   * 为什么 mel2wav 用 'preferred_fp16'：
   *  - 官方 ArkTS API 里 precisionMode 只有 'preferred_fp16' 会打开半精度，
   *    「其余设置情况均为不支持」，默认等价 'enforce_fp32'
   *    （OpenHarmony docs js-apis-mindSporeLite：设置是否使能 Float16 推理模式）。
   *    所以原来三处写的 'preferred_fp32' 实际等于「没开加速」。
   *  - 声码器占了合成的绝大部分耗时：真机 diag 实测
   *    `synth-done dur=0.99s t2d=54ms m2w=1186ms` / `t2d=47~67ms m2w=1186~2978ms`，
   *    即 t2d 只占 2~5%，m2w 占 95%+。
   *  - m2w 是**算力瓶颈不是带宽瓶颈**：同一个 .ms 在 PC 上
   *    NumThreads 1/2/4/8 = 1072/561/321/222ms（线性扩展）。
   *    纯卷积网络吃半精度能直接拿到 armv8.2+fp16 的 2× 峰值算力，
   *    权重读取量也减半（92.7MB 模型）。
   *  - t2d 保持 fp32：它只有 47~67ms，不值得为它冒「时长预测抖动 → 语调变味」的风险。
   *
   * ⚠️ 回滚：把下面两个字符串改回 'preferred_fp32' 即可（一行），
   *    听感对比 filesDir/last.wav 判断是否有底噪/音色变化。
   */
  private static readonly T2D_PRECISION: string = 'preferred_fp32';
  private static readonly M2W_PRECISION: string = 'preferred_fp16';

  /**
   * mel2wav 的线程数覆盖（0 = 用调用方传进来的 threadNum，当前 Index 传 4）。
   *
   * 为什么留这个口子：声码器是**算力瓶颈**且随线程近线性扩展 ——
   * 同一个 mel2wav.ms 在 PC 上 NumThreads 1/2/4/8 = 1072/561/321/222ms，
   * 4→8 还有 1.45×。但真机上「4」这个值是当初随手给的，从没验过：
   * 而且合成时 LLM 还占着 8 个线程（首句一出声，两边就重叠），
   * 给多了会互相抢核。所以 2 / 6 / 8 该怎么选必须真机 A/B。
   *
   * 改这一个数字就能测（不用动 Index.ets），看完 diag.log 里
   * `synth-done ... m2w=` 的毫秒数对比即可；测完把最优值写死/写回 0。
   */
  private static readonly M2W_THREAD_OVERRIDE: number = 0;

  getDiag(): string {
    return this.diag;
  }

  getMeta(): ModelMeta | null {
    return this.meta;
  }

  isReady(): boolean {
    return this.ready;
  }

  /**
   * 模型字节是否明显不可用（占位/损坏）：过小，或开头 4KB 全零。
   *
   * 为什么必须在 loadModelFromBuffer 之前查：zh_voice_test_v3 的 text2dur.ms / mel2wav.ms 是
   * 1024 字节全零占位。直接交给 MindSpore Lite 可能抛 native 异常甚至 abort（JS catch 不住）。
   * 真实 .ms 开头是 "MSL2" 魔数（ASCII），不会命中本判定。
   */
  static modelBytesUnusable(buf: ArrayBuffer): boolean {
    if (buf === null || buf === undefined) {
      return true;
    }
    if (buf.byteLength < VitsEngine.MIN_MODEL_BYTES) {
      return true;
    }
    const u8: Uint8Array = new Uint8Array(buf, 0, Math.min(buf.byteLength, 4096));
    for (let i = 0; i < u8.length; i++) {
      if (u8[i] !== 0) {
        return false;
      }
    }
    return true;
  }

  /** v2 架构时长预测内置，恒为 true */
  hasDurationModel(): boolean {
    return this.ready;
  }

  setSeed(seed: number): void {
    this.rngState = (seed | 0) === 0 ? 123456789 : (seed | 0);
  }

  /** 固定种子高斯（Box-Muller + xorshift），端侧可复现 */
  private gauss(): number {
    let s = this.rngState >>> 0;
    s ^= s << 13; s >>>= 0;
    s ^= s >>> 17;
    s ^= s << 5; s >>>= 0;
    this.rngState = s;
    const u1: number = ((s >>> 8) + 0.5) / 16777216.0;
    let s2 = s ^ 0x9E3779B9;
    s2 >>>= 0;
    s2 ^= s2 << 13; s2 >>>= 0;
    s2 ^= s2 >>> 17;
    s2 ^= s2 << 5; s2 >>>= 0;
    const u2: number = ((s2 >>> 8) + 0.5) / 16777216.0;
    return Math.sqrt(-2.0 * Math.log(u1)) * Math.cos(2.0 * Math.PI * u2);
  }

  /**
   * 整数输入张量。
   * converter_lite 会把 ONNX 的 int64 输入转成 int32，但 MTensor.dtype 会告诉我们真实类型，
   * 按 dtype 构造；如果按 int64 传 8 字节而模型期望 4 字节，数据会错位 →
   * embedding 查表全错 → enc_p 输出全 0（这正是端侧一直"哼哼唧唧"的根因）。
   */
  private static intBuffer(values: number[], dt: number): ArrayBuffer {
    if (dt === mindSporeLite.DataType.NUMBER_TYPE_INT64) {
      const buf = new ArrayBuffer(values.length * 8);
      const view = new DataView(buf);
      for (let i = 0; i < values.length; i++) {
        view.setBigInt64(i * 8, BigInt(values[i]), true);
      }
      return buf;
    }
    const buf = new ArrayBuffer(values.length * 4);
    const view = new DataView(buf);
    for (let i = 0; i < values.length; i++) {
      view.setInt32(i * 4, values[i], true);
    }
    return buf;
  }

  private static readRaw(rm: resourceManager.ResourceManager, path: string): RawBuf {
    const desc: resourceManager.RawFileDescriptor = rm.getRawFdSync(path);
    const total: number = desc.length;
    const buf = new ArrayBuffer(total);
    const view = new Uint8Array(buf);
    let done = 0;
    const tmp = new ArrayBuffer(4 * 1024 * 1024);
    while (done < total) {
      const want: number = Math.min(tmp.byteLength, total - done);
      const n: number = fileIo.readSync(desc.fd, tmp, { offset: desc.offset + done, length: want });
      if (n <= 0) {
        break;
      }
      view.set(new Uint8Array(tmp, 0, n), done);
      done += n;
    }
    rm.closeRawFd(path);
    const r = new RawBuf();
    r.buf = buf;
    r.read = done;
    r.expect = total;
    return r;
  }

  /** 读沙箱绝对路径（用户导入的角色卡） */
  private static readAbs(abspath: string): RawBuf {
    const st = fileIo.statSync(abspath);
    const total: number = st.size;
    const buf = new ArrayBuffer(total);
    const view = new Uint8Array(buf);
    let done = 0;
    const tmp = new ArrayBuffer(4 * 1024 * 1024);
    const f = fileIo.openSync(abspath, fileIo.OpenMode.READ_ONLY);
    try {
      while (done < total) {
        const want: number = Math.min(tmp.byteLength, total - done);
        const n: number = fileIo.readSync(f.fd, tmp, { offset: done, length: want });
        if (n <= 0) {
          break;
        }
        view.set(new Uint8Array(tmp, 0, n), done);
        done += n;
      }
    } finally {
      fileIo.closeSync(f);
    }
    const r = new RawBuf();
    r.buf = buf;
    r.read = done;
    r.expect = total;
    return r;
  }

  private static readAny(rm: resourceManager.ResourceManager, path: string): RawBuf {
    if (path.length > 0 && path.charAt(0) === '/') {
      return VitsEngine.readAbs(path);
    }
    return VitsEngine.readRaw(rm, path);
  }

  private static readText(rm: resourceManager.ResourceManager, path: string): string {
    if (path.length > 0 && path.charAt(0) === '/') {
      const st = fileIo.statSync(path);
      const buf = new ArrayBuffer(st.size);
      const f = fileIo.openSync(path, fileIo.OpenMode.READ_ONLY);
      try {
        fileIo.readSync(f.fd, buf);
      } finally {
        fileIo.closeSync(f);
      }
      return util.TextDecoder.create('utf-8').decodeToString(new Uint8Array(buf));
    }
    const u8: Uint8Array = rm.getRawFileContentSync(path);
    return util.TextDecoder.create('utf-8').decodeToString(u8);
  }

  private static desc(ts: mindSporeLite.MSTensor[]): string {
    let s = '';
    for (let i = 0; i < ts.length; i++) {
      s += (i === 0 ? '' : ',') + ts[i].name + ':' + ts[i].shape.join('x');
    }
    return '{' + s + '}';
  }

  /** 按名字取张量（MSLite 输出顺序不保证与 ONNX 一致），找不到退回按位置 */
  private static pick(ts: mindSporeLite.MSTensor[], name: string, fallback: number): mindSporeLite.MSTensor {
    for (let i = 0; i < ts.length; i++) {
      if (ts[i].name === name) {
        return ts[i];
      }
    }
    for (let i = 0; i < ts.length; i++) {
      if (ts[i].name.indexOf(name) >= 0) {
        return ts[i];
      }
    }
    return ts[fallback];
  }

  /**
   * 加载一个模型包。metaPath 例如 'models/hk416/meta.json'。
   * onProgress 用于给界面报进度（大模型加载要十来秒，没反馈会像卡死）。
   */
  async init(rm: resourceManager.ResourceManager, metaPath: string,
             threadNum: number = 4, target: string[] = ['cpu'],
             onProgress: ((s: string) => void) | null = null): Promise<string> {
    const report = (s: string): void => {
      if (onProgress !== null) {
        onProgress(s);
      }
    };
    report('读取模型描述…');
    const metaText: string = VitsEngine.readText(rm, metaPath);
    const meta: ModelMeta = JSON.parse(metaText) as ModelMeta;
    this.meta = meta;
    // meta 里的相对路径如果 metaPath 带目录，做一次拼接（沙箱卡会用到）
    const slash: number = metaPath.lastIndexOf('/');
    const prefix: string = slash > 0 ? metaPath.substring(0, slash + 1) : '';

    // NPU 正确打开方式（2026-11-28 官方 API 核实）：
    // 旧写法 target:['npu'] 不走 NPU；要用 Context 的 nnrt 字段。
    const wantNpu: boolean = target.indexOf('npu') >= 0 || target.indexOf('nnrt') >= 0;
    // t2d / m2w 各建一个 Context：精度分开配（见 T2D_PRECISION / M2W_PRECISION）。
    // 其它参数必须完全一致，否则两个模型的运行条件不可比。
    const makeCtx = (precision: string, threads: number): mindSporeLite.Context => {
      const c: mindSporeLite.Context = {
        target: wantNpu ? ['nnrt', 'cpu'] : target,
        cpu: {
          threadNum: threads,
          threadAffinityMode: mindSporeLite.ThreadAffinityMode.BIG_CORES_FIRST,
          precisionMode: precision
        }
      };
      if (wantNpu) {
        c.nnrt = {
          performanceMode: mindSporeLite.PerformanceMode.PERFORMANCE_HIGH
        };
      }
      return c;
    };
    const m2wThreads: number = VitsEngine.M2W_THREAD_OVERRIDE > 0
      ? VitsEngine.M2W_THREAD_OVERRIDE : threadNum;
    const mctx: mindSporeLite.Context = makeCtx(VitsEngine.T2D_PRECISION, threadNum);
    const m2wCtx: mindSporeLite.Context = makeCtx(VitsEngine.M2W_PRECISION, m2wThreads);

    const t0 = Date.now();
    report('读取 text2dur 模型（26 MB）…');
    const aRaw: RawBuf = VitsEngine.readAny(rm, prefix + meta.model_text2dur);
    if (VitsEngine.modelBytesUnusable(aRaw.buf)) {
      throw new Error(VitsEngine.UNUSABLE_MODEL_PREFIX + ' ' + meta.model_text2dur
        + ' 是占位/损坏模型（' + aRaw.read + ' 字节，过小或开头全零），不送 MindSpore Lite');
    }
    report('加载 text2dur…');
    // NPU 加载失败回退 CPU（动态 Shape 模型在 ArkTS NPU 接口下可能被拒）
    try {
      this.t2d = await mindSporeLite.loadModelFromBuffer(aRaw.buf, mctx);
      report(wantNpu ? 'text2dur 走 NPU/异构' : 'text2dur 走 CPU');
    } catch (e) {
      report('text2dur NPU 加载失败，回退 CPU');
      const cpuCtx: mindSporeLite.Context = {
        target: ['cpu'],
        cpu: {
          threadNum: threadNum,
          threadAffinityMode: mindSporeLite.ThreadAffinityMode.BIG_CORES_FIRST,
          precisionMode: VitsEngine.T2D_PRECISION
        }
      };
      this.t2d = await mindSporeLite.loadModelFromBuffer(aRaw.buf, cpuCtx);
    }
    const t1 = Date.now();
    if (!this.t2d) {
      throw new Error('text2dur 加载失败: ' + meta.model_text2dur);
    }
    report('读取声码器模型（88 MB，稍慢）…');
    const cRaw: RawBuf = VitsEngine.readAny(rm, prefix + meta.model_mel2wav);
    if (VitsEngine.modelBytesUnusable(cRaw.buf)) {
      throw new Error(VitsEngine.UNUSABLE_MODEL_PREFIX + ' ' + meta.model_mel2wav
        + ' 是占位/损坏模型（' + cRaw.read + ' 字节，过小或开头全零），不送 MindSpore Lite');
    }
    report('加载声码器…');
    try {
      this.m2w = await mindSporeLite.loadModelFromBuffer(cRaw.buf, m2wCtx);
      report(wantNpu ? 'mel2wav 走 NPU/异构' : ('mel2wav 走 CPU ' + VitsEngine.M2W_PRECISION));
    } catch (e) {
      report('mel2wav NPU 加载失败，回退 CPU');
      const cpuCtx2: mindSporeLite.Context = {
        target: ['cpu'],
        cpu: {
          threadNum: m2wThreads,
          threadAffinityMode: mindSporeLite.ThreadAffinityMode.BIG_CORES_FIRST,
          precisionMode: VitsEngine.M2W_PRECISION
        }
      };
      this.m2w = await mindSporeLite.loadModelFromBuffer(cRaw.buf, cpuCtx2);
    }
    const t2 = Date.now();
    if (!this.m2w) {
      throw new Error('mel2wav 加载失败: ' + meta.model_mel2wav);
    }
    this.ready = true;
    return `${meta.name} ${meta.sample_rate}Hz ${meta.symbols.length}符号 ${meta.n_speakers}说话人 | ` +
      `read=${t1 - t0} load=${t1 - t0}+${t2 - t1}ms a=${aRaw.read}/${aRaw.expect} c=${cRaw.read}/${cRaw.expect}`;
  }

  /**
   * 启发式时长：按符号类型分配帧数（仅当模型没给出可用时长时兜底）。
   * blank / 声调符号(↑↓) / 空格 不占时长，元音最长，辅音次之。
   */
  private heuristicDurations(ids: number[], lengthScale: number): number[] {
    const syms: string[] = this.meta === null ? [] : this.meta.symbols;
    const out: number[] = [];
    for (let i = 0; i < ids.length; i++) {
      const id: number = ids[i];
      const sym: string = (id >= 0 && id < syms.length) ? syms[id] : '';
      let d: number = 3;
      if (id === 0 || sym === '↑' || sym === '↓' || sym === ' ' || sym === '_') {
        d = 1;
      } else if (sym === 'a' || sym === 'i' || sym === 'u' || sym === 'e' || sym === 'o' ||
        sym === 'ɯ' || sym === 'I' || sym === 'U') {
        d = 6;
      } else if (sym === 'N') {
        d = 4;
      } else if (sym === 'Q') {
        d = 2;
      }
      out.push(Math.max(1, Math.round(d * lengthScale)));
    }
    return out;
  }

  /**
   * 合成一段音频。
   * durations 传 null -> 用模型自带时长预测（text2dur 的 logw）。
   */
  async synth(ids: number[], durations: number[] | null, speakerId: number = 0,
              lengthScale: number = 1.0, noiseScale: number = 0.667,
              onStage: ((s: string) => void) | null = null): Promise<SynthResult> {
    // UI 超时不等于 native predict 结束。只有原任务 settle 才能再次使用相同张量。
    if (this.synthesizing) {
      throw new Error('语音引擎仍在处理上一句，请稍后重试');
    }
    this.synthesizing = true;
    try {
      return await this.synthImpl(ids, durations, speakerId, lengthScale, noiseScale, onStage);
    } finally {
      this.synthesizing = false;
    }
  }

  async synthWithTimeout(ids: number[], speakerId: number, timeoutMs: number): Promise<SynthResult> {
    let timer: number = -1;
    try {
      return await Promise.race([
        this.synth(ids, null, speakerId),
        new Promise<SynthResult>((_: (value: SynthResult) => void, reject: (err: Error) => void) => {
          timer = setTimeout(() => reject(new Error('synth timeout')), timeoutMs);
        })
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  private async synthImpl(ids: number[], durations: number[] | null, speakerId: number = 0,
              lengthScale: number = 1.0, noiseScale: number = 0.667,
              onStage: ((s: string) => void) | null = null): Promise<SynthResult> {
    if (!this.ready || this.meta === null || this.t2d === null || this.m2w === null) {
      throw new Error('推理器未加载');
    }
    if (ids.length === 0) {
      throw new Error('空 token');
    }
    const report = (s: string): void => {
      if (onStage !== null) {
        onStage(s);
      }
    };
    const res = new SynthResult();
    res.sampleRate = this.meta.sample_rate;
    res.tText = ids.length;
    const T: number = ids.length;

    let stage: string = 'A';
    try {
      // ---------- A: text2dur ----------
      const tA = Date.now();
      let ain: mindSporeLite.MSTensor[] = this.t2d.getInputs();
      this.t2d.resize(ain, [[1, T], [1], [1]]);
      ain = this.t2d.getInputs();
      this.inDtype = ain[0].dtype;
      ain[0].setData(VitsEngine.intBuffer(ids, ain[0].dtype));
      ain[1].setData(VitsEngine.intBuffer([T], ain[1].dtype));
      ain[2].setData(VitsEngine.intBuffer([speakerId], ain[2].dtype));
      report('text2dur 推理中… T=' + T);
      const aout: mindSporeLite.MSTensor[] = await this.t2d.predict(ain);
      res.t2dMs = Date.now() - tA;

      const outDesc: string = VitsEngine.desc(aout);
      const mP: Float32Array = new Float32Array(VitsEngine.pick(aout, 'm_p', 0).getData());
      const logsP: Float32Array = new Float32Array(VitsEngine.pick(aout, 'logs_p', 1).getData());
      const xMask: Float32Array = new Float32Array(VitsEngine.pick(aout, 'x_mask', 2).getData());
      const logw: Float32Array = new Float32Array(VitsEngine.pick(aout, 'logw', 3).getData());
      if (this.dim <= 0) {
        this.dim = VitsEngine.pick(aout, 'm_p', 0).shape[1];
      }
      const D: number = this.dim;

      // 诊断：m_p / logs_p 的数值范围（与 PC 对比，判断 encp 部分是否正常）
      let mpMin: number = mP[0];
      let mpMax: number = mP[0];
      let lpMin: number = logsP[0];
      let lpMax: number = logsP[0];
      for (let i = 0; i < mP.length; i++) {
        const a: number = mP[i];
        if (a < mpMin) { mpMin = a; }
        if (a > mpMax) { mpMax = a; }
      }
      for (let i = 0; i < logsP.length; i++) {
        const a: number = logsP[i];
        if (a < lpMin) { lpMin = a; }
        if (a > lpMax) { lpMax = a; }
      }

      // ---------- 时长 ----------
      stage = 'B';
      let wCeil: number[] = [];
      let usedModelDur: boolean = false;
      let lwMin: number = 0;
      let lwMax: number = 0;
      let lwSum: number = 0;
      if (durations !== null && durations.length === T) {
        wCeil = durations;
      } else {
        lwMin = logw[0];
        lwMax = logw[0];
        for (let i = 0; i < T; i++) {
          const v: number = logw[i];
          if (v < lwMin) { lwMin = v; }
          if (v > lwMax) { lwMax = v; }
          let w: number = Math.exp(v) * xMask[i] * lengthScale;
          if (w !== w) {
            w = 0;
          }
          const c: number = Math.ceil(w);
          const ci: number = c >= 1 ? c : 1;   // 每个 token 至少 1 帧，杜绝 yLen=0
          wCeil.push(ci);
          lwSum += v;
        }
        usedModelDur = true;
      }
      let yLen = 0;
      for (let i = 0; i < T; i++) {
        yLen += wCeil[i];
      }
      if (yLen < 16) {
        // 时长明显异常 -> 启发式兜底
        wCeil = this.heuristicDurations(ids, lengthScale);
        yLen = 0;
        for (let i = 0; i < T; i++) {
          yLen += wCeil[i];
        }
        usedModelDur = false;
      }
      res.tMel = yLen;
      this.diag = `out=${outDesc} m_p[${mpMin.toFixed(2)},${mpMax.toFixed(2)}] ` +
        `logs_p[${lpMin.toFixed(2)},${lpMax.toFixed(2)}] dt=${this.inDtype} ` +
        `mean=${(lwSum / T).toFixed(2)} yLen=${yLen} modelDur=${usedModelDur}`;
      report(`时长 yLen=${yLen} modelDur=${usedModelDur} logw[${lwMin.toFixed(2)},${lwMax.toFixed(2)}]`);

      // ---------- 对齐展开（纯数组） ----------
      stage = 'align';
      const mExp = new Float32Array(D * yLen);
      const logsExp = new Float32Array(D * yLen);
      let pos = 0;
      for (let i = 0; i < T; i++) {
        const c: number = wCeil[i];
        for (let k = 0; k < c; k++) {
          for (let d = 0; d < D; d++) {
            mExp[d * yLen + pos] = mP[d * T + i];
            logsExp[d * yLen + pos] = logsP[d * T + i];
          }
          pos++;
        }
      }
      const zP = new Float32Array(D * yLen);
      for (let i = 0; i < zP.length; i++) {
        zP[i] = mExp[i] + this.gauss() * Math.exp(logsExp[i]) * noiseScale;
      }
      const yMask = new Float32Array(yLen);
      yMask.fill(1.0);

      // ---------- C: mel2wav ----------
      stage = 'C';
      const tC = Date.now();
      let cin: mindSporeLite.MSTensor[] = this.m2w.getInputs();
      this.m2w.resize(cin, [[1, D, yLen], [1, 1, yLen], [1]]);
      cin = this.m2w.getInputs();
      cin[0].setData(zP.buffer as ArrayBuffer);
      cin[1].setData(yMask.buffer as ArrayBuffer);
      cin[2].setData(VitsEngine.intBuffer([speakerId], cin[2].dtype));
      report('mel2wav 中… yLen=' + yLen);
      const cout: mindSporeLite.MSTensor[] = await this.m2w.predict(cin);
      res.m2wMs = Date.now() - tC;

      stage = 'read';
      const pcm: Float32Array = new Float32Array(VitsEngine.pick(cout, 'audio', 0).getData());
      res.audio = pcm;
      let peak = 0;
      for (let i = 0; i < pcm.length; i++) {
        const v: number = Math.abs(pcm[i]);
        if (v > peak) {
          peak = v;
        }
      }
      res.peak = peak;
      return res;
    } catch (e) {
      const err = e as Error;
      const msg: string = (err !== null && err !== undefined && err.message) ? err.message : String(e);
      throw new Error(`[${stage}] ${msg}`);
    }
  }

  /** 把 PCM 写成 16bit 单声道 wav，返回路径 */
  writeWav(pcm: Float32Array, path: string): string {
    const sr: number = this.meta === null ? 22050 : this.meta.sample_rate;
    const n: number = pcm.length;
    const dataBytes: number = n * 2;
    const buf = new ArrayBuffer(44 + dataBytes);
    const view = new DataView(buf);
    const wr = (off: number, s: string): void => {
      for (let i = 0; i < s.length; i++) {
        view.setUint8(off + i, s.charCodeAt(i));
      }
    };
    wr(0, 'RIFF');
    view.setUint32(4, 36 + dataBytes, true);
    wr(8, 'WAVE');
    wr(12, 'fmt ');
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, 1, true);
    view.setUint32(24, sr, true);
    view.setUint32(28, sr * 2, true);
    view.setUint16(32, 2, true);
    view.setUint16(34, 16, true);
    wr(36, 'data');
    view.setUint32(40, dataBytes, true);
    for (let i = 0; i < n; i++) {
      let v: number = pcm[i];
      if (v > 1) {
        v = 1;
      } else if (v < -1) {
        v = -1;
      }
      view.setInt16(44 + i * 2, Math.round(v * 32767), true);
    }
    const f = fileIo.openSync(path, fileIo.OpenMode.CREATE | fileIo.OpenMode.READ_WRITE | fileIo.OpenMode.TRUNC);
    fileIo.writeSync(f.fd, buf);
    fileIo.closeSync(f);
    return path;
  }

  private async flushRenderer(r: audio.AudioRenderer): Promise<void> {
    try {
      await r.flush();
    } catch (e) { /* 状态不允许 flush（已停止/已释放）时忽略 */ }
  }

  /**
   * 打断当前播放（切卡/切页面/手动停止）：唤醒「等播完」、让写循环尽快退出，
   * 并排一次 renderer.flush 清空已写入缓冲（避免停下后还残留尾音）。
   * 排队中的旧句由调用方（VitsHost.speechEpoch）负责不再播放。
   */
  interrupt(): void {
    this.playGen++;
    const cancel: (() => void) | null = this.waitCancel;
    this.waitCancel = null;
    if (cancel !== null) {
      cancel();
    }
    const r: audio.AudioRenderer | null = this.renderer;
    if (r !== null) {
      // 串行执行，play() 写入前会 await 这条链，避免 flush 把新写入的音频清掉
      this.flushChain = this.flushChain.then(() => this.flushRenderer(r));
    }
  }

  /**
   * 播放 PCM（统一重采样到 48000，避免设备不支持 22050 时变速变调）。
   *
   * `onAudioStart`（可选）：renderer 就绪、**首次写入 AudioRenderer 之前**触发，
   * 让调用方（长按延迟日志）拿到「即将出声」的时间点。
   * `onComplete(interrupted)`（可选）：**整段播完**（写完 + 等完整段时长 + 余量）后触发；
   * 被打断时 interrupted=true 也会触发（Promise 同样 resolve），保证调用方不会漏收尾。
   * 返回的 Promise 在播完（或被 interrupt 打断）时 resolve；气泡隐藏由 VitsHost 绑定在这里。
   */
  async play(pcm: Float32Array, onAudioStart?: () => void,
             onComplete?: (interrupted: boolean) => void): Promise<void> {
    const myGen: number = this.playGen;
    const srcRate: number = this.meta === null ? 22050 : this.meta.sample_rate;
    const unlock = await this.acquirePlayback();
    let interrupted: boolean = false;
    try {
      await this.flushChain;
      if (myGen !== this.playGen) {
        interrupted = true;
        return;
      }
      if (this.renderer === null) {
        const opts: audio.AudioRendererOptions = {
          streamInfo: {
            samplingRate: audio.AudioSamplingRate.SAMPLE_RATE_48000,
            channels: audio.AudioChannel.CHANNEL_1,
            sampleFormat: audio.AudioSampleFormat.SAMPLE_FORMAT_S16LE,
            encodingType: audio.AudioEncodingType.ENCODING_TYPE_RAW
          },
          rendererInfo: {
            usage: audio.StreamUsage.STREAM_USAGE_VOICE_ASSISTANT,
            rendererFlags: 0
          }
        };
        const created = await audio.createAudioRenderer(opts);
        try {
          await created.start();
        } catch (e) {
          try { await created.release(); } catch (ignored) {}
          throw new Error((e as Error).message);
        }
        this.renderer = created;
      }
      const renderer: audio.AudioRenderer = this.renderer;
      if (myGen !== this.playGen) {
        interrupted = true;
        return;
      }
      const stream = new PlaybackPcm(pcm, srcRate);
      let block: ArrayBuffer = stream.nextBlock();
      if (onAudioStart !== undefined) {
        onAudioStart();
      }
      const t0: number = Date.now();
      while (block.byteLength > 0) {
        if (myGen !== this.playGen) {
          interrupted = true;
          return;
        }
        let offset: number = 0;
        while (offset < block.byteLength && myGen === this.playGen) {
          const bytes: number = await renderer.write(offset === 0 ? block : block.slice(offset));
          if (bytes <= 0 || bytes > block.byteLength - offset) {
            throw new Error('音频输出写入失败');
          }
          offset += bytes;
        }
        if (myGen !== this.playGen) {
          interrupted = true;
          return;
        }
        block = stream.nextBlock();
      }
      // write() 只是把数据塞进缓冲区，不代表播完。
      // 必须等"整段时长 + 余量"，否则函数提前返回 → busy 提前释放 →
      // 用户能立刻发下一次，两段音频在同一个 renderer 里排队，
      // 听感就是"上一句没说完就被打断"。
      // 现在从「开始写入」起算，扣除写循环本身阻塞掉的时间；
      // 完成事件（onComplete + Promise resolve）驱动气泡隐藏，不再由 Web 的固定 4.2s 计时器决定。
      const durMs: number = stream.durationMs;
      const remain: number = Math.ceil(durMs) + 250 - (Date.now() - t0);
      if (remain > 0 && myGen === this.playGen) {
        await new Promise<void>((resolve: () => void) => {
          let done: boolean = false;
          let timer: number = -1;
          const finish = (): void => {
            if (done) {
              return;
            }
            done = true;
            if (timer !== -1) {
              clearTimeout(timer);
            }
            if (this.waitCancel === finish) {
              this.waitCancel = null;
            }
            resolve();
          };
          this.waitCancel = finish;
          timer = setTimeout(finish, remain);
        });
      }
      if (myGen !== this.playGen) {
        interrupted = true;
      }
    } catch (e) {
      if (myGen !== this.playGen) {
        // interrupt() 后 flush/write 的异常按「被打断」收尾，不冒泡成播放失败
        interrupted = true;
      } else {
        const err = e as Error;
        const msg: string = (err !== null && err !== undefined && err.message) ? err.message : String(e);
        throw new Error(msg);
      }
    } finally {
      unlock();
      if (onComplete !== undefined) {
        try {
          onComplete(interrupted);
        } catch (e) { /* 回调异常不影响播放状态 */ }
      }
    }
  }

  /** 释放音频渲染器（页面销毁时调用） */
  async releaseAudio(): Promise<void> {
    this.interrupt();
    const unlock = await this.acquirePlayback();
    try {
      await this.flushChain;
      const r = this.renderer;
      this.renderer = null;
      if (r !== null) {
        try { await r.stop(); } catch (e) {}
        try { await r.release(); } catch (e) {}
      }
    } finally {
      unlock();
    }
  }
}
