import { fileIo } from '@kit.CoreFileKit';
import { util } from '@kit.ArkTS';
import { BusinessError } from '@kit.BasicServicesKit';
import BuildProfile from 'entry/BuildProfile';

/**
 * 推理方式的构建 flavor（编译期常量，不是运行时设置）。
 *
 * 为什么把「构建 flavor」和「用户模式」拆成两层：
 *   - flavor 决定这个安装包**能不能**联网：商店版 local = 清单里没有 INTERNET 权限、
 *     没有可见的联网入口；联网版 cloud 单独分发（GitHub / 侧载）。
 *   - mode 是用户在「本地 / 联网」里选的**当前模式**，存在 files/inference_mode.txt。
 *     local flavor 下无论文件写什么都不可能进入 cloud 模式（强制回落 local）。
 *
 * 真源：BuildProfile.BUILD_FLAVOR（entry/build-profile.json5 的 buildProfileFields）。
 * 构建方式见 docs/BUILD_FLAVOR.md。
 */
export const FLAVOR_LOCAL: string = 'local';
export const FLAVOR_CLOUD: string = 'cloud';
export const MODE_LOCAL: string = 'local';
export const MODE_CLOUD: string = 'cloud';

/** 一个受推理方式门控的能力。 */
export interface InferenceFeature {
  /** 稳定 id（门控 key），如 'cloud-chat' */
  id: string;
  /** UI 显示名 */
  label: string;
  /** 一句说明 */
  desc: string;
  /**
   * 能力要求：
   *   - 'local'：端侧能力。**任何模式都可用**（联网模式下也保留，作为云端不可用时的兜底）；
   *   - 'cloud'：联网专属。必须同时满足「cloud flavor」+「当前模式 = cloud」。
   */
  requirement: string;
  /** 实现状态：'ready' = 已可用；'soon' = 规划中（UI 标「即将上线」） */
  status: string;
}

/**
 * 推理方式服务：持久化 + 门控 + 能力注册表。
 *
 * 存储：`<filesDir>/inference_mode.txt`，内容只有一行 `local` 或 `cloud`
 *（与 `files/engine.conf` 一样放沙箱 files/ 下，卸载前一直有效）。
 * 文件不存在 / 内容非法 → mode = local（默认），且 `chosen = false`
 *（首启引导据此弹「本地 / 联网」选择页；选过一次后不再出现）。
 *
 * 默认值：
 *   - 文件不存在：local；
 *   - 损坏 / 非法内容：local（按未选择处理，让用户重新选一次）；
 *   - local flavor 读到 cloud：local（构建不允许联网，不能只靠改文件绕过）。
 */
export class InferenceMode {
  /** 顶层导出的别名（避免调用方各写一份字面量） */
  static readonly LOCAL: string = MODE_LOCAL;
  static readonly CLOUD: string = MODE_CLOUD;
  static readonly FILE_NAME: string = 'inference_mode.txt';
  /** AppStorage 键：当前模式（UI 可用 @StorageProp 观察） */
  static readonly KEY_MODE: string = 'inferenceMode';
  /** AppStorage 键：本次运行是否已做过选择（磁盘写失败时防来回跳） */
  static readonly KEY_CHOSEN: string = 'inferenceModeChosen';

  // ---- 联网模式的隐私确认文案（引导页与设置页共用，改一处即可）----
  static readonly CLOUD_PRIVACY_TITLE: string = '开启联网模式？';
  static readonly CLOUD_PRIVACY_MESSAGE: string =
    '开启后，你的对话内容会发送给你配置的第三方云端服务商，用于生成回复。请勿在对话中输入敏感个人信息。你可以随时在「推理方式」中切回本地模式。';
  static readonly CLOUD_PRIVACY_KEEP: string = '取消';
  static readonly CLOUD_PRIVACY_ACCEPT: string = '我已知晓并开启';

  /**
   * 能力注册表（唯一真源）。
   *
   * 联网专属（候选，全部尚未实现 → status 'soon'，UI 标「即将上线」）：
   *   cloud-chat / cloud-tts / cloud-asr / online-card-lib / cloud-memory
   * 端侧能力（本地 / 联网模式下都可用，作为兜底）：
   *   local-chat / local-tts / local-live2d / local-reminder / local-asr
   */
  private static readonly FEATURES: InferenceFeature[] = [
    {
      id: 'local-chat', label: '端侧对话', desc: '4B 人格模型在本机运行，完全离线',
      requirement: 'local', status: 'ready'
    },
    {
      id: 'local-tts', label: '端侧语音合成', desc: 'VITS 声音模型，断网也能说话',
      requirement: 'local', status: 'ready'
    },
    {
      id: 'local-live2d', label: 'Live2D 外观', desc: '用户自导入的 Live2D 模型 + 绑定',
      requirement: 'local', status: 'ready'
    },
    {
      id: 'local-reminder', label: '每日提醒', desc: '本地代理提醒，不依赖网络',
      requirement: 'local', status: 'ready'
    },
    {
      id: 'local-asr', label: '端侧语音输入', desc: '离线中文识别（系统离线模型）',
      requirement: 'local', status: 'ready'
    },
    {
      id: 'cloud-chat', label: '云端对话', desc: '更高智能、更长上下文；用户自备 API Key 直连第三方',
      requirement: 'cloud', status: 'ready'
    },
    {
      id: 'cloud-tts', label: '云端语音合成', desc: '情感更丰富的云端 TTS',
      requirement: 'cloud', status: 'soon'
    },
    {
      id: 'cloud-asr', label: '云端语音识别', desc: '更准确的云端语音识别',
      requirement: 'cloud', status: 'soon'
    },
    {
      id: 'online-card-lib', label: '角色卡在线库', desc: '在线浏览 / 获取角色卡',
      requirement: 'cloud', status: 'soon'
    },
    {
      id: 'cloud-memory', label: '长程记忆同步', desc: '跨设备 / 云端的记忆与设定同步',
      requirement: 'cloud', status: 'soon'
    }
  ];

  /** 当前模式（local | cloud） */
  private static mode: string = MODE_LOCAL;
  /** 用户是否已经做过选择（inference_mode.txt 存在且合法，或本次运行选过） */
  private static chosen: boolean = false;
  private static filesDir: string = '';
  private static logSink: ((msg: string) => void) | null = null;
  private static loaded: boolean = false;

  // ---- flavor ----

  /** 当前构建 flavor：'local'（商店版纯本地）或 'cloud'（联网版单独分发） */
  static flavor(): string {
    return BuildProfile.BUILD_FLAVOR === FLAVOR_CLOUD ? FLAVOR_CLOUD : FLAVOR_LOCAL;
  }

  /** 是否为联网版构建（只有联网版才允许出现联网入口、才允许切到 cloud 模式） */
  static isCloudFlavor(): boolean {
    return InferenceMode.flavor() === FLAVOR_CLOUD;
  }

  // ---- 初始化 / 读取 ----

  /**
   * 启动时调一次：读 `files/inference_mode.txt`。
   *
   * @param filesDir 应用沙箱 files 目录
   * @param logSink  诊断日志出口（Index.logDiag）；可为 null
   * @returns 实际生效的模式（local | cloud）
   */
  static init(filesDir: string, logSink: ((msg: string) => void) | null): string {
    InferenceMode.filesDir = filesDir;
    InferenceMode.logSink = logSink;
    InferenceMode.loaded = true;
    let readMode: string = MODE_LOCAL;
    let readChosen: boolean = false;
    if (filesDir.length > 0) {
      const text: string = InferenceMode.readFile();
      if (text === MODE_CLOUD || text === MODE_LOCAL) {
        readMode = text;
        readChosen = true;
      }
    }
    // local flavor 强制本地：构建里没有网络权限，即使文件被写成 cloud 也不能生效。
    if (!InferenceMode.isCloudFlavor()) {
      readMode = MODE_LOCAL;
    }
    InferenceMode.mode = readMode;
    InferenceMode.chosen = readChosen;
    InferenceMode.syncAppStorage();
    InferenceMode.diag('inference: mode=' + InferenceMode.mode + ' chosen=' + readChosen
      + ' flavor=' + InferenceMode.flavor());
    return InferenceMode.mode;
  }

  /** 当前生效模式 */
  static current(): string {
    return InferenceMode.mode;
  }

  /** 当前模式的中文名 */
  static currentLabel(): string {
    return InferenceMode.modeLabel(InferenceMode.mode);
  }

  static modeLabel(mode: string): string {
    return mode === MODE_CLOUD ? '联网模式' : '本地模式';
  }

  /** 是否已经做过选择（false → 首启引导要弹模式选择页） */
  static hasChosen(): boolean {
    if (AppStorage.get<boolean>(InferenceMode.KEY_CHOSEN) === true) {
      return true;
    }
    return InferenceMode.chosen;
  }

  /** 本次运行是否已完成初始化（调试/测试用） */
  static isLoaded(): boolean {
    return InferenceMode.loaded;
  }

  // ---- 写入 ----

  /**
   * 切换并落盘模式。
   *
   * local flavor 下 `setMode('cloud')` 直接拒绝并返回 false（防御性：UI 里本来也不给入口）。
   *
   * @returns 是否成功写入磁盘。内存 / AppStorage 即使写盘失败也会更新，
   *          避免沙箱只读时用户卡在引导里；下次冷启动会重新询问。
   */
  static setMode(mode: string): boolean {
    if (mode !== MODE_LOCAL && mode !== MODE_CLOUD) {
      return false;
    }
    if (mode === MODE_CLOUD && !InferenceMode.isCloudFlavor()) {
      InferenceMode.diag('inference: 拒绝切到 cloud（当前是 local flavor，无网络权限）');
      return false;
    }
    InferenceMode.mode = mode;
    InferenceMode.chosen = true;
    InferenceMode.syncAppStorage();
    const saved: boolean = InferenceMode.writeFile(mode);
    InferenceMode.diag('inference: setMode(' + mode + ') persisted=' + saved);
    return saved;
  }

  // ---- 门控 ----

  /**
   * 当前构建 / 当前模式是否允许该功能。
   *
   *   - 未知 feature → false（宁可拦掉，不给未注册能力开门）
   *   - requirement = 'cloud' → 必须 cloud flavor **且** mode === cloud
   *   - requirement = 'local' → 始终 true（端侧能力在联网模式下也保留，作为回落）
   */
  static requires(feature: string): boolean {
    const f: InferenceFeature | null = InferenceMode.find(feature);
    if (f === null) {
      return false;
    }
    if (f.requirement === 'cloud') {
      return InferenceMode.isCloudFlavor() && InferenceMode.mode === MODE_CLOUD;
    }
    return true;
  }

  /**
   * 功能当前是否真正可用：门控通过 **且** 已经实现（status === 'ready'）。
   * 联网专属能力目前全部是 'soon'，所以即使联网版 + 联网模式也会返回 false，
   * 但 UI 仍应把它们列出来并标「即将上线」。
   */
  static available(feature: string): boolean {
    const f: InferenceFeature | null = InferenceMode.find(feature);
    if (f === null) {
      return false;
    }
    return InferenceMode.requires(feature) && f.status === 'ready';
  }

  /** 功能是否联网专属（UI 在商店版要隐藏这些条目，避免出现联网入口） */
  static isCloudFeature(feature: string): boolean {
    const f: InferenceFeature | null = InferenceMode.find(feature);
    return f !== null && f.requirement === 'cloud';
  }

  /**
   * UI 用的能力列表：
   *   - local flavor：只返回端侧能力（隐藏全部联网专属条目 → 商店版无联网入口）；
   *   - cloud flavor：返回全部（联网专属标「即将上线」）。
   */
  static featuresForUi(): InferenceFeature[] {
    const out: InferenceFeature[] = [];
    for (let i = 0; i < InferenceMode.FEATURES.length; i++) {
      const f: InferenceFeature = InferenceMode.FEATURES[i];
      if (!InferenceMode.isCloudFlavor() && f.requirement === 'cloud') {
        continue;
      }
      out.push(f);
    }
    return out;
  }

  /** 功能状态文案（UI 胶囊）：可用 / 即将上线 / 当前模式不可用 */
  static featureStateText(feature: string): string {
    const f: InferenceFeature | null = InferenceMode.find(feature);
    if (f === null || !InferenceMode.requires(feature)) {
      return '当前模式不可用';
    }
    return f.status === 'ready' ? '可用' : '即将上线';
  }

  private static find(feature: string): InferenceFeature | null {
    for (let i = 0; i < InferenceMode.FEATURES.length; i++) {
      if (InferenceMode.FEATURES[i].id === feature) {
        return InferenceMode.FEATURES[i];
      }
    }
    return null;
  }

  // ---- 持久化 ----

  private static syncAppStorage(): void {
    AppStorage.setOrCreate<string>(InferenceMode.KEY_MODE, InferenceMode.mode);
    AppStorage.setOrCreate<boolean>(InferenceMode.KEY_CHOSEN, InferenceMode.chosen);
  }

  private static confPath(): string {
    return InferenceMode.filesDir + '/' + InferenceMode.FILE_NAME;
  }

  /** 读文件并 trim；不存在 / 失败 / 空 → 空串 */
  private static readFile(): string {
    const path: string = InferenceMode.confPath();
    try {
      if (!fileIo.accessSync(path)) {
        return '';
      }
      const st = fileIo.statSync(path);
      if (st.size <= 0) {
        return '';
      }
      const buf = new ArrayBuffer(st.size);
      const f = fileIo.openSync(path, fileIo.OpenMode.READ_ONLY);
      try {
        fileIo.readSync(f.fd, buf);
      } finally {
        fileIo.closeSync(f);
      }
      const text: string = util.TextDecoder.create('utf-8')
        .decodeToString(new Uint8Array(buf)).trim().toLowerCase();
      return text;
    } catch (e) {
      const err = e as BusinessError;
      InferenceMode.diag(InferenceMode.FILE_NAME + ' 读取失败 code=' + err.code);
      return '';
    }
  }

  private static writeFile(mode: string): boolean {
    if (InferenceMode.filesDir.length === 0) {
      return false;
    }
    const path: string = InferenceMode.confPath();
    try {
      const f = fileIo.openSync(path,
        fileIo.OpenMode.CREATE | fileIo.OpenMode.READ_WRITE | fileIo.OpenMode.TRUNC);
      try {
        fileIo.writeSync(f.fd, new util.TextEncoder().encodeInto(mode + '\n').buffer);
      } finally {
        fileIo.closeSync(f);
      }
      return true;
    } catch (e) {
      const err = e as BusinessError;
      InferenceMode.diag('写 ' + InferenceMode.FILE_NAME + ' 失败 code=' + err.code + ' msg=' + err.message);
      return false;
    }
  }

  private static diag(msg: string): void {
    if (InferenceMode.logSink !== null) {
      try {
        InferenceMode.logSink(msg);
      } catch (e) { /* 日志失败不影响模式读写 */ }
    }
  }
}
