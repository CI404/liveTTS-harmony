import { router } from '@kit.ArkUI';
import { promptAction } from '@kit.ArkUI';
import { BusinessError } from '@kit.BasicServicesKit';
import { fileIo } from '@kit.CoreFileKit';
import { util } from '@kit.ArkTS';
import { resourceManager } from '@kit.LocalizationKit';
import { CardManager, CardInfo, ResourceDir, AvatarBinding } from '../services/CardManager';
import { Live2DLibrary, Live2DModelInfo, Live2DMatch, Live2DSyncResult } from '../services/Live2DLibrary';
import { InferenceMode } from '../services/InferenceMode';
import { DevMode } from '../services/DevMode';
import { Live2DCore, CorePick } from '../services/Live2DCore';
import { AppColors } from '../theme/AppTheme';
import { AppPaths } from '../services/AppPaths';
import { PrivacyConsent } from '../services/PrivacyConsent';

// ============================================================================
// 视觉令牌
// ============================================================================

/**
 * 本页色值/圆角。
 *
 * 颜色**全部来自 `theme/AppTheme.ets`（唯一真源）**，这里只保留 `Skin.xxx` 别名，
 * 让页面里的 `Skin.textMain` 等写法不用改。2026-12-14 之前这里是一份逐字抄写的
 * 色值副本（Index 的 Theme → Cards 的 Skin → 其他页再抄），改主题必然漏页；
 * 华为应用市场色彩验收后已收敛成单一真源，页面里不再出现裸色值。
 * 圆角/留白/按钮尺寸仍是本页自有的布局令牌，不属于颜色主题。
 */
class Skin {
  /** 页面左右留白（vp）。
   *  2584px 宽的展开屏上 48vp ≈ 130px ≈ 5%，比原来的 30vp(82px) 更透气。
   *  注意：只能用 padding 实现，不能用 width('100%')+margin（会溢出被裁）。 */
  static readonly sidePad: number = 48;
  static readonly bg: string = AppColors.bg;
  static readonly panel: string = AppColors.panel;
  static readonly panelSoft: string = AppColors.panelSoft;
  /** 当前卡的底色（旧版就在用，保留） */
  static readonly panelActive: string = AppColors.panelActive;
  /** 边框 / 分隔线 / 次要角标底 */
  static readonly line: string = AppColors.line;
  static readonly accent: string = AppColors.accent;
  static readonly accentDeep: string = AppColors.accentDeep;
  static readonly gold: string = AppColors.gold;
  static readonly warn: string = AppColors.warn;
  static readonly danger: string = AppColors.danger;
  /** 主色底上的字（走深色，保证对比度） */
  static readonly onAccent: string = AppColors.onAccent;
  static readonly textMain: string = AppColors.textMain;
  static readonly textSub: string = AppColors.textSub;
  static readonly textDim: string = AppColors.textDim;
  static readonly textFaint: string = AppColors.textFaint;
  /** 面板遮罩 / 内嵌列表底（v3 外观绑定面板用） */
  static readonly overlay: string = AppColors.overlay;
  static readonly field: string = AppColors.field;
  /** 卡片头像底：主色 18% / 金色 20% */
  static readonly tintAccent: string = AppColors.tintAccent;
  static readonly tintGold: string = AppColors.tintGold;
  /** 圆角：卡片 16 / 小瓷片 14 / 角标 5 */
  static readonly rCard: number = 16;
  static readonly rTile: number = 14;
  static readonly rPill: number = 5;
  /** 顶栏圆形按钮直径（比首页的 40 小一号，二级页顶栏更轻） */
  static readonly btn: number = 36;
}

/** 卡片头像的「底 + 字」两色，由名字稳定散列得到 */
interface CardTint {
  bg: string;
  fg: string;
}

/**
 * 角色卡管理（二级页面）。
 *
 * ## 这次重构的设计意图
 *
 * 一屏里只有一件事是主线：**选卡**。其余全部降级或收起来。
 *
 * | 元素 | 改造前 | 改造后 |
 * |---|---|---|
 * | 顶栏 | 返回 + 标题 + 人格 + ⏰ + ＋添加（4 个可点元素） | 返回 + 标题 + ＋（只留选卡主线） |
 * | 卡片 | 名字 + 一行灰字 + 红色「删除」按钮 | 色块头像 + 名字 + 副标题 + 能力标签 + 行尾小图标 |
 * | 当前卡 | 只换背景色 | 左侧 3vp 主色条 + 深绿底 + 「使用中」角标 |
 * | 人格 / 提醒 | 挤在顶栏 | 列表下方四个入口瓷片（人格设置 · 人格模型 · 角色卡库 · 提醒） |
 * | NPU / 内存 / 资源目录 | 3 张平铺卡片 + 一排按钮，占半屏 | 默认折叠的「高级设置」，摘要常显 |
 * | 大屏 | 单列，右侧留白 | ≥600vp 两列网格 |
 *
 * 卡片 = 沙箱里的一个目录：meta.json + vits/*.ms + live2d/ + tts/
 */
@Entry
@Component
struct Cards {
  private cards: CardManager | null = null;

  @State list: CardInfo[] = [];
  @State status: string = '';
  @State busy: boolean = false;

  /**
   * 当前生效的卡 id（数据源是 `filesDir/cards/active.txt`，由 CardSession 每次切卡的
   * 第 1 步写入，Index 启动时也按它选卡）。
   *
   * ⚠ 顺手修了一处旧 bug：这里原来绑的是 `@StorageLink('currentCardRoot')`，
   * 但那个值的语义是「当前加载的**语音模型路径**」（`<cardRoot>/meta.json`），
   * 而且轻卡沿用旧引擎时压根不写 —— 所以 `c.id === this.current` 几乎永远不成立，
   * 「使用中」角标从来没亮过。现在改用和 Index 同一个数据源。
   */
  @State activeId: string = '';

  /** 实验性开关：用 NPU 跑 VITS（可能不支持算子或音质变化） */
  @StorageLink('useNpu') useNpu: boolean = false;

  /**
   * 内存优先：关掉 llama 的 CPU_REPACK（权重重排）。
   *
   * 为什么把它做成开关（而不是写死）：
   * repack 用「多一份权重副本（= 模型大小）」换「prefill 快 4 倍」。
   * 4B 实测：开 = prefill 660ms / 内存 4.96GB；关 = prefill 2700ms / 内存 3.16GB。
   * 这是硬性权衡，不同人选不同边，所以交给用户。
   *
   * 底层机制：写 `<filesDir>/persona/<当前模型>.repack.txt`，内容 `off` 或 `on`；
   * napi_init.cpp 的 InitExecute 读它覆盖自动判断（文件不存在 = 按模型大小自动）。
   */
  @StorageLink('repackOff') repackOff: boolean = false;


  /**
   * 公共资源目录（Download/com.livetts.app）。
   *
   * 为什么要这个：角色卡/人格模型以前每次都得走系统选择器逐个选文件，
   * 开发者没法用 `hdc file send`（只能写公共目录）自动化布置测试资源。
   * 现在用户点一次「选择目录」选中 Download/com.livetts.app，URI 存 filesDir/root_dir.txt，
   * 之后卡（cards/*.lcard）和模型（models/*.gguf）都从那里读。
   */
  @State rootUri: string = '';
  /** 资源目录这一块的状态/进度/诊断文案（只放这一块，不抢顶部 status） */
  @State rootNote: string = '';
  /** 正在选目录 / 同步 / 复制（期间禁用按钮，避免并发复制同一个 zip） */
  @State rootBusy: boolean = false;
  /** 取消标志：喂给 ResourceDir.copyAsync，跨页也生效（Index 复制模型时读 AppStorage） */
  private cancelCopy: boolean = false;

  /**
   * 「高级设置」默认折叠。
   *
   * 用户 99% 的时间只做一件事 —— 选卡。三个开关 + 资源目录属于「装好就再也不动」
   * 的东西，摊在首屏只会把卡片挤到中间。折叠起来，折叠头里用摘要显示当前状态，
   * 不展开也知道现在是 NPU 还是 CPU、资源目录设没设。
   */
  @State settingsOpen: boolean = false;
  /**
   * 「首次播放 AI 语音提示」开关（默认开）。
   *
   * 以磁盘为准（PrivacyConsent.isVoiceNoticeEnabled），进页面时读一次（见 aboutToAppear）。
   * 开关状态在 builder 体内直接读 this.aiVoiceOn，不按值传参（@Builder 按值传参
   * 在参数是状态变量时不保证刷新）。
   */
  @State aiVoiceOn: boolean = true;
  /**
   * 设置区里的就近反馈。
   *
   * 为什么需要：开关现在在屏幕中部偏下，而 `status` 显示在页面顶部 ——
   * 手机上一展开开关就滚出视口，用户会以为「点了没反应」。这里把同一条反馈
   * 在开关旁边再显示一次（内容复用 this.status，不另写文案）。
   */
  @State settingNote: string = '';
  /**
   * 开发者模式（files/dev_mode.txt，默认关）：
   * 开启后才允许从 Download/com.livetts.app/mods/ 加载用户自备的 Live2D Core。
   */
  @State devModeOn: boolean = false;
  /** Live2D Core 当前来源（内置 / 来自 mods / 未安装） */
  @State coreLabel: string = '未安装';
  /** Live2D Core 来源说明（rawfile 路径 / mods 文件路径 / 未找到） */
  @State coreDetail: string = '';

  // ---- 卡 v3：Live2D 外观绑定（卡 ↔ 用户 Live2D 库） ----
  /** 绑定状态刷新计数：每次绑定/同步后 +1，让卡片上的外观行重绘 */
  @State bindTick: number = 0;
  /** Live2D 库扫描摘要（进度/失败原因） */
  @State libNote: string = '';
  /** 外观绑定面板 */
  @State bindOpen: boolean = false;
  @State bindCardId: string = '';
  @State bindCardName: string = '';
  @State bindModels: Live2DModelInfo[] = [];
  @State bindCandidates: Live2DMatch[] = [];
  @State bindNote: string = '';
  /** 切卡前「发现匹配模型」确认面板（一次确认） */
  @State confirmOpen: boolean = false;
  @State confirmCardId: string = '';
  @State confirmCardName: string = '';
  @State confirmModelId: string = '';
  @State confirmModelName: string = '';
  @State confirmBasis: string = '';
  /** 最近一次扫描到的全部模型（非 UI 状态：供取名/候选兜底） */
  private allModels: Live2DModelInfo[] = [];

  aboutToAppear(): void {
    const ctx = this.getUIContext().getHostContext();
    if (ctx) {
      this.cards = new CardManager(ctx);
      this.rootUri = this.cards.getRootUri();
      this.refresh();
      this.refreshDevMode();
      this.syncRepackFlagFromDisk();
      // 首次 AI 语音提示开关：以磁盘为准（默认开；文件不存在也按开显示）
      this.aiVoiceOn = PrivacyConsent.isVoiceNoticeEnabled(ctx.filesDir);
      // 卡 v3：扫 live2d/ 库、合并 bindings.json、自动匹配（只读小文件；失败只记 libNote）
      this.syncLive2d();
      // 进页面顺手同步一次公共目录：只补新增/变化的，没变化时很便宜（读清单 + 比 size）
      this.autoSync();
    } else {
      this.status = '无 context';
    }
  }

  /**
   * 把磁盘上的 `.repack.txt` 同步到开关状态。
   *
   * 为什么要同步：开关状态存在 AppStorage 里，但真正生效的是那个文件
   * （C++ 侧读文件）。若两者不一致（比如用户手改了文件、或换了模型），
   * UI 会说谎。这里以磁盘为准。
   */
  private syncRepackFlagFromDisk(): void {
    const ctx = this.getUIContext().getHostContext();
    if (!ctx) {
      return;
    }
    const filesDir: string = ctx.filesDir;
    const activePath: string = filesDir + '/persona/active.txt';
    let modelName: string = 'persona.gguf';
    try {
      if (fileIo.accessSync(activePath)) {
        const st = fileIo.statSync(activePath);
        if (st.size > 0) {
          const buf = new ArrayBuffer(st.size);
          const f = fileIo.openSync(activePath, fileIo.OpenMode.READ_ONLY);
          try {
            fileIo.readSync(f.fd, buf);
          } finally {
            fileIo.closeSync(f);
          }
          const n: string = util.TextDecoder.create('utf-8')
            .decodeToString(new Uint8Array(buf)).trim();
          if (n.length > 0) {
            modelName = n;
          }
        }
      }
    } catch (e) { /* 用默认名 */ }
    const flagPath: string = filesDir + '/persona/' + modelName + '.repack.txt';
    try {
      if (fileIo.accessSync(flagPath)) {
        const st2 = fileIo.statSync(flagPath);
        if (st2.size > 0) {
          const b2 = new ArrayBuffer(st2.size);
          const f2 = fileIo.openSync(flagPath, fileIo.OpenMode.READ_ONLY);
          try {
            fileIo.readSync(f2.fd, b2);
          } finally {
            fileIo.closeSync(f2);
          }
          const txt: string = util.TextDecoder.create('utf-8')
            .decodeToString(new Uint8Array(b2)).trim().toLowerCase();
          this.repackOff = txt.indexOf('off') >= 0;
          console.info('[repack] sync from disk: file="' + txt + '" -> UI switch='
            + (this.repackOff ? 'ON(memory-first, repack OFF)' : 'OFF(repack ON)'));
        }
      } else {
        // 没有文件 = 自动模式。小模型（<1.7GB）会自动开，大模型会自动关。
        // 开关显示「开」代表「强制关掉 repack」，所以此时不勾选。
        this.repackOff = false;
        console.info('[repack] sync from disk: no <model>.repack.txt -> UI switch=OFF (auto mode)');
      }
    } catch (e) { this.repackOff = false; }
  }

  /** 写 `<model>.repack.txt`（off/on），并同步 AppStorage */
  private setRepackOff(off: boolean): void {    const ctx = this.getUIContext().getHostContext();
    if (!ctx) {
      return;
    }
    const filesDir: string = ctx.filesDir;
    // 寻找当前加载的模型名（与 index 的 findPersonaModel 同一优先级）
    const activePath: string = filesDir + '/persona/active.txt';
    let modelName: string = 'persona.gguf';
    try {
      if (fileIo.accessSync(activePath)) {
        const st = fileIo.statSync(activePath);
        if (st.size > 0) {
          const buf = new ArrayBuffer(st.size);
          const f = fileIo.openSync(activePath, fileIo.OpenMode.READ_ONLY);
          try {
            fileIo.readSync(f.fd, buf);
          } finally {
            fileIo.closeSync(f);
          }
          const n: string = util.TextDecoder.create('utf-8')
            .decodeToString(new Uint8Array(buf)).trim();
          if (n.length > 0) {
            modelName = n;
          }
        }
      }
    } catch (e) { /* 用默认名 */ }
    const flagPath: string = filesDir + '/persona/' + modelName + '.repack.txt';
    try {
      const f3 = fileIo.openSync(flagPath,
        fileIo.OpenMode.CREATE | fileIo.OpenMode.WRITE_ONLY | fileIo.OpenMode.TRUNC);
      try {
        fileIo.writeSync(f3.fd, off ? 'off' : 'on');
      } finally {
        fileIo.closeSync(f3);
      }
      this.repackOff = off;
      console.info('[repack] user toggled -> writing "' + (off ? 'off' : 'on') + '" to ' + flagPath);
      this.status = off
        ? '已关掉权重重排：省约 1 份模型大小的内存，但生成会慢（重启后生效）'
        : '已开启权重重排：prefill 快 4 倍，内存多占一份模型复本（重启后生效）';
    } catch (e) {
      const err = e as BusinessError;
      this.status = '写入 repack 标记失败: ' + err.message;
    }
  }

  private refresh(): void {
    // 用局部引用而不是每次都 this.cards.xxx：和 chooseRoot / autoSync 同一个写法，
    // ArkTS 对「属性上的 null 收窄」不总是跟得住，局部变量最稳。
    const mgr: CardManager | null = this.cards;
    if (mgr === null) {
      return;
    }
    try {
      this.list = mgr.listAll();
      // 「使用中」以 active.txt 为准（和 Index 启动时选卡同一份数据源，见 activeId 的注释）
      this.activeId = mgr.getActiveId();
      // 数量交给列表上方的统计行；状态行只留「最近一次操作的结果」，
      // 否则每次刷新都会把「已导入 / 已删除 / 已切换」这类反馈冲掉。
      this.status = '';
    } catch (e) {
      const err = e as BusinessError;
      this.status = '扫描失败: ' + err.message;
    }
  }

  async addCard(): Promise<void> {
    if (this.cards === null || this.busy) {
      return;
    }
    this.busy = true;
    this.status = '选择 zip…';
    try {
      const info: CardInfo | null = await this.cards.addFromPicker();
      if (info === null) {
        this.status = '';
        return;
      }
      if (!info.ok) {
        this.status = '卡片无效：' + info.detail;
        promptAction.showToast({ message: '导入失败：' + info.detail, duration: 2500 });
        return;
      }
      // 先刷新再写状态：refresh() 会清空 status，顺序反了成功提示会被吞掉
      this.refresh();
      this.status = `已导入「${info.name}」`;
      promptAction.showToast({ message: '角色卡已导入', duration: 1500 });
    } catch (e) {
      const err = e as BusinessError;
      this.status = '导入失败：' + err.message;
    } finally {
      this.busy = false;
    }
  }

  private removeCard(c: CardInfo): void {
    if (this.cards === null) {
      return;
    }
    const msg: string = this.cards.remove(c.id);
    this.refresh();
    // refresh() 会清空 status，所以删除结果必须放在它后面写
    this.status = msg.length > 0 ? msg : `已删除「${c.name}」`;
  }

  // ---- 卡片呈现（纯计算，build 里不碰文件）----

  /** 统计行文案 */
  private countText(): string {
    return `共 ${this.list.length} 张卡`;
  }

  /**
   * 卡片头像里的字：中日文取 1 个字，拉丁字母/数字取 2 个（HK416 → HK）。
   * 46vp 的方块里塞多了会挤，取 2 个是上限。
   */
  private initialsOf(name: string): string {
    if (name.length === 0) {
      return '?';
    }
    const first: string = name.charAt(0);
    if (/[0-9A-Za-z]/.test(first) && name.length > 1) {
      return name.slice(0, 2).toUpperCase();
    }
    return first;
  }

  /**
   * 头像配色：按名字稳定散列到 3 套（主色 / 金色 / 深青）。
   *
   * 为什么必须稳定：色块是「这张卡」的身份锚点，同一张卡每次进来都得同一个颜色，
   * 否则图鉴感就变成了随机噪声。散列只影响显示，不落盘、不参与任何判断。
   */
  private tintOf(name: string): CardTint {
    let h: number = 0;
    for (let i = 0; i < name.length; i++) {
      h = (h * 31 + name.charCodeAt(i)) % 9973;
    }
    const out: CardTint = { bg: Skin.accentDeep, fg: Skin.accent };
    if (h % 3 === 0) {
      out.bg = Skin.tintAccent;
      out.fg = Skin.accent;
    } else if (h % 3 === 1) {
      out.bg = Skin.tintGold;
      out.fg = Skin.gold;
    }
    return out;
  }

  /**
   * 能力标签行（不再复用 `c.detail`）。
   *
   * 为什么不直接用 detail：CardManager.summaryOf 里带着「公共目录」，
   * 而来源已经用独立角标显示了 —— 一行里出现两次同样的信息，就是视觉噪音。
   *
   * 2026-12-12：`'builtin'`（内置外观/语音）已随内置资产下线，标签改成
   * 「有自带 / 没自带」两态 —— 没有自带外观时画布是空的，必须让用户看出来。
   */
  private capabilityLine(c: CardInfo): string {
    const parts: string[] = [];
    if (c.isPmx()) {
      // PMX/MMD：3D 模型 + 动作，和 Live2D 不是一类，标签要能一眼分开
      parts.push(c.animMotion.length > 0 ? 'PMX 3D 外观 · 带动作' : 'PMX 3D 外观');
    } else {
      parts.push(c.live2d.length > 0 ? '自定义外观' : '无自带外观');
    }
    if (c.vitsDir.length > 0) {
      parts.push('自带语音');
    } else {
      // 没有自带语音时必须说清楚：否则用户会以为听到的是卡自己的声音
      parts.push('无自带语音');
    }
    if (c.personaText.length > 0) {
      parts.push('自定义人格');
    }
    if (c.linesFile.length > 0) {
      parts.push('专属台词');
    } else {
      // 没有台词库时明确告知：长按仍走 LLM 生成；只有 LLM 失败才用内置通用短句兜底
      parts.push('无自带台词（长按走 LLM，失败兜底内置短句）');
    }
    return parts.join(' · ');
  }

  /** 「没有自带外观 / 语音」要给警示色，其他标签保持安静的灰色 */
  private capabilityWarn(c: CardInfo): boolean {
    // v3：外部 Live2D 库的绑定也算「有外观」，否则绑定后卡片还一直报缺外观
    const mgr: CardManager | null = this.cards;
    const hasAppearance: boolean = c.isPmx() || c.live2d.length > 0
      || (mgr !== null && mgr.getAvatarBinding(c.id) !== null);
    return c.ok && (c.vitsDir.length === 0 || !hasAppearance);
  }

  /**
   * 能力行 / 错误行的颜色。
   *
   * 三种情况分开写在这里，而不是在 build 里套嵌套三元 ——
   * 语义是「卡没问题 = 灰；卡没语音 = 黄；卡读不出来 = 黄（必须显眼）」，
   * 阅读时一眼能对上。
   */
  private capabilityColor(c: CardInfo): string {
    if (!c.ok) {
      return Skin.warn;
    }
    return this.capabilityWarn(c) ? Skin.warn : Skin.textDim;
  }

  /** 折叠头摘要：不展开也能确认三个开关的现状 */
  private settingsSummary(): string {
    const npu: string = this.useNpu ? 'NPU 开' : 'NPU 关';
    const mem: string = this.repackOff ? '内存优先' : '速度优先';
    const dev: string = this.devModeOn ? '开发者开' : '开发者关';
    const dir: string = this.rootUri.length > 0 ? '资源目录已设置' : '资源目录未设置';
    return npu + ' · ' + mem + ' · ' + dev + ' · ' + dir;
  }

  // ---- 开发者模式 / Live2D Core 状态 ----

  /**
   * 刷新「开发者模式 + Live2D Core：内置 / 来自 mods / 未安装」。
   * 纯读取（files/dev_mode.txt + rawfile 探测 + mods/ stat），失败按未安装显示，不抛。
   */
  private refreshDevMode(): void {
    const ctx = this.getUIContext().getHostContext();
    if (!ctx) {
      return;
    }
    if (!DevMode.isLoaded()) {
      DevMode.init(ctx.filesDir, null);
    }
    this.devModeOn = DevMode.isOn();
    try {
      const rm: resourceManager.ResourceManager | null = ctx.resourceManager;
      const pick: CorePick = Live2DCore.pick(rm, ctx.filesDir, this.devModeOn);
      this.coreLabel = pick.label();
      this.coreDetail = pick.detail();
    } catch (e) {
      this.coreLabel = Live2DCore.STATUS_NONE;
      this.coreDetail = '查找 Live2D Core 失败';
    }
  }

  /** 切换开发者模式（写 files/dev_mode.txt，并立刻刷新 Core 状态显示） */
  private setDevMode(on: boolean): void {
    const ctx = this.getUIContext().getHostContext();
    if (!ctx) {
      this.settingNote = '无 context，无法切换开发者模式';
      return;
    }
    if (!DevMode.isLoaded()) {
      DevMode.init(ctx.filesDir, null);
    }
    const saved: boolean = DevMode.setOn(on);
    this.refreshDevMode();
    if (on) {
      this.settingNote = saved
        ? '开发者模式已开启：下次切卡时从 ' + AppPaths.downloadFolderLabel() + '/mods/ 加载 Live2D Core'
        : '开发者模式已开启（写盘失败，重启后会恢复关闭）';
    } else {
      this.settingNote = saved
        ? '开发者模式已关闭：不会再从 mods/ 加载 Live2D Core'
        : '开发者模式已关闭（写盘失败）';
    }
    this.status = this.settingNote;
  }

  /**
   * 点整行 = 切卡。
   *
   * 保持原有行为不变：写 AppStorage.pendingCardId，由 Index.onPageShow 做热切换
   * （语音 / 外观 / 人格 / 台词库 / 持久化全在 CardSession.activate 里）。
   *
   * 卡 v3：若这张卡带 live2dHint、没有内嵌外观/3D，且 index.avatarBinding 里有一条
   * 尚未确认的高置信绑定（自动匹配 / 打包器 bindings.json）→ 先弹一次确认面板；
   * 用户确认后才写 source='user' 并切卡，拒绝则记入 avatarDismissed 不再自动提示。
   */
  private useCard(c: CardInfo): void {
    const mgr: CardManager | null = this.cards;
    if (mgr !== null && c.hasLive2dHint() && !c.isPmx() && c.live2d.length === 0) {
      const b: AvatarBinding | null = mgr.getAvatarBinding(c.id);
      if (b !== null && b.confidence === 'high' && !b.confirmed
          && (b.source === 'auto' || b.source === 'packager')) {
        this.confirmCardId = c.id;
        this.confirmCardName = c.name;
        this.confirmModelId = b.modelId;
        this.confirmModelName = this.modelNameOf(b.modelId);
        this.confirmBasis = Live2DLibrary.basisText(b.basis, b.confidence);
        this.confirmOpen = true;
        return;
      }
    }
    this.switchToCard(c.id, c.name);
  }

  /** 真正写 pendingCardId 并返回首页（热切换由 Index.onPageShow 触发） */
  private switchToCard(cardId: string, cardName: string): void {
    AppStorage.setOrCreate('pendingCardId', cardId);
    this.status = `正在切换到「${cardName}」…`;
    router.back();
  }

  // ---- 卡 v3：Live2D 库 / 外观绑定 ----

  /**
   * 扫描资源目录 live2d/ 库（生成 models.json）、合并 live2d/bindings.json 进
   * index.avatarBinding、给带 live2dHint 的卡自动匹配（只写 high 且唯一领先的 auto 绑定）。
   * 任何失败只更新 libNote，不影响卡片列表 / 切卡。
   */
  private syncLive2d(): void {
    const mgr: CardManager | null = this.cards;
    const ctx = this.getUIContext().getHostContext();
    if (mgr === null || !ctx) {
      return;
    }
    try {
      const res: Live2DSyncResult = Live2DLibrary.sync(ctx.filesDir, mgr);
      this.allModels = res.models;
      this.libNote = res.note;
      this.bindTick++;
    } catch (e) {
      const err = e as BusinessError;
      this.libNote = 'Live2D 库扫描失败：' + err.message;
    }
  }

  /** 模型展示名（找不到用 modelId 兜底） */
  private modelNameOf(modelId: string): string {
    for (let i = 0; i < this.allModels.length; i++) {
      if (this.allModels[i].modelId === modelId) {
        const nm: string = this.allModels[i].name;
        return nm.length > 0 ? nm : modelId;
      }
    }
    return modelId;
  }

  /**
   * 卡片上的「外观」一行：
   *   PMX → 3D 模型（卡内）；内嵌 live2d → Live2D（卡内）；
   *   有绑定 → 模型名（未确认的自动匹配标注「待确认」）；
   *   无绑定无 3D → 「未绑定外观」（点这行打开绑定面板，不崩）。
   */
  private appearanceLine(c: CardInfo): string {
    if (c.isPmx()) {
      return '外观：3D 模型（卡内）';
    }
    if (c.live2d.length > 0) {
      return '外观：Live2D（卡内）';
    }
    const mgr: CardManager | null = this.cards;
    if (mgr !== null) {
      const b: AvatarBinding | null = mgr.getAvatarBinding(c.id);
      if (b !== null) {
        const nm: string = this.modelNameOf(b.modelId);
        if (b.source !== 'user' && !b.confirmed) {
          return '外观：' + nm + '（待确认，点此绑定）';
        }
        return '外观：' + nm;
      }
    }
    if (c.hasLive2dHint()) {
      return '未绑定外观 · 有 Live2D 线索（点此绑定）';
    }
    return '未绑定外观 · 点此选择 Live2D 模型';
  }

  /** 外观行颜色：未绑定 = 警示色；自带外观 / 已绑定 = 次要说明色 */
  private appearanceColor(c: CardInfo): string {
    if (c.isPmx() || c.live2d.length > 0) {
      return Skin.textSub;
    }
    const mgr: CardManager | null = this.cards;
    if (mgr !== null && mgr.getAvatarBinding(c.id) !== null) {
      return Skin.textSub;
    }
    return Skin.warn;
  }

  /** 打开「外观绑定」面板：先扫库，再按 §12.4 优先级算候选 */
  private openBind(c: CardInfo): void {
    this.bindCardId = c.id;
    this.bindCardName = c.name;
    this.bindNote = '';
    this.syncLive2d();
    this.bindModels = this.allModels;
    const mgr: CardManager | null = this.cards;
    this.bindCandidates = mgr !== null ? Live2DLibrary.matchCard(c, this.bindModels) : [];
    if (this.bindModels.length === 0) {
      this.bindNote = '还没有扫描到 Live2D 模型：请把模型目录放到 '
        + AppPaths.downloadFolderLabel() + '/live2d/<modelId>/（里面要有 *.model3.json），然后重新打开本页。';
    } else if (this.bindCandidates.length === 0) {
      this.bindNote = '没有自动匹配到候选：可从下面全部模型里手动选择。';
    } else {
      this.bindNote = '候选按「显式 > 打包器推荐 / 参数指纹 / 名字 / 动作组 / 贴图数」给出；点一个即绑定，随时可改。';
    }
    this.bindOpen = true;
  }

  /** 当前绑定的一行说明（绑定面板顶部） */
  private currentBindingText(): string {
    const mgr: CardManager | null = this.cards;
    if (mgr === null || this.bindCardId.length === 0) {
      return '当前：未绑定外观';
    }
    const b: AvatarBinding | null = mgr.getAvatarBinding(this.bindCardId);
    if (b === null) {
      return '当前：未绑定外观';
    }
    const src: string = b.source === 'user' ? '用户选择'
      : (b.source === 'packager' ? '打包器' : '自动匹配');
    return '当前绑定：' + this.modelNameOf(b.modelId) + '（' + b.modelId + ' · '
      + Live2DLibrary.basisText(b.basis, b.confidence) + ' · ' + src + '）';
  }

  private hasBindingFor(cardId: string): boolean {
    const mgr: CardManager | null = this.cards;
    return mgr !== null && mgr.getAvatarBinding(cardId) !== null;
  }

  private isBoundTo(cardId: string, modelId: string): boolean {
    const mgr: CardManager | null = this.cards;
    if (mgr === null) {
      return false;
    }
    const b: AvatarBinding | null = mgr.getAvatarBinding(cardId);
    return b !== null && b.modelId === modelId;
  }

  /** 模型一行的小字：入口 / 动作组数 / 贴图数 / 参数指纹前 12 位 */
  private modelMetaText(m: Live2DModelInfo): string {
    const parts: string[] = [];
    parts.push(m.entry);
    if (m.motionGroups.length > 0) {
      parts.push('动作组 ' + m.motionGroups.length);
    }
    if (m.textures > 0) {
      parts.push('贴图 ' + m.textures);
    }
    if (m.paramSig.length > 0) {
      parts.push('指纹 ' + m.paramSig.substring(0, 12) + (m.paramSig.length > 12 ? '…' : ''));
    }
    return parts.join(' · ');
  }

  /** 用户点选模型 → 写 index.avatarBinding（source='user'，用户选择优先） */
  private chooseBinding(modelId: string): void {
    const mgr: CardManager | null = this.cards;
    if (mgr === null || modelId.length === 0) {
      return;
    }
    const nm: string = this.modelNameOf(modelId);
    mgr.setAvatarBinding(this.bindCardId, modelId, 'user', 'high', ['user']);
    this.bindOpen = false;
    this.bindTick++;
    this.refresh();
    this.status = '已绑定外观：' + nm;
    promptAction.showToast({ message: '已绑定外观：' + nm, duration: 1500 });
  }

  /** 解除当前绑定（同时记入拒绝名单，避免下次同步被自动绑回来；手动再选可恢复） */
  private unbindCurrent(): void {
    const mgr: CardManager | null = this.cards;
    if (mgr === null || this.bindCardId.length === 0) {
      return;
    }
    const had: boolean = this.hasBindingFor(this.bindCardId);
    mgr.declineAvatarBinding(this.bindCardId);
    this.bindTick++;
    this.bindOpen = false;
    this.refresh();
    this.status = had ? '已解除外观绑定（之后不再自动绑定，可随时手动重选）' : '这张卡本来就没有绑定';
  }

  /** 确认面板：「绑定并切换」→ 写 user 绑定并切卡 */
  private acceptPendingBinding(): void {
    const mgr: CardManager | null = this.cards;
    if (mgr === null) {
      this.confirmOpen = false;
      return;
    }
    mgr.setAvatarBinding(this.confirmCardId, this.confirmModelId, 'user', 'high',
      ['user', 'confirmed']);
    this.confirmOpen = false;
    this.bindTick++;
    this.status = '已绑定外观：' + this.confirmModelName + '，正在切换…';
    this.switchToCard(this.confirmCardId, this.confirmCardName);
  }

  /** 确认面板：「暂不绑定」→ 清自动绑定 + 记入拒绝名单（不再自动提示），照常切卡 */
  private declinePendingBinding(): void {
    const mgr: CardManager | null = this.cards;
    if (mgr !== null) {
      mgr.declineAvatarBinding(this.confirmCardId);
    }
    this.confirmOpen = false;
    this.bindTick++;
    this.switchToCard(this.confirmCardId, this.confirmCardName);
  }

  // ---- 公共资源目录 ----

  /** 资源目录的名字（给 UI 用）：未设置时说明只看本机已导入的卡 */
  private rootTitle(): string {
    return this.rootUri.length > 0 ? ResourceDir.displayName(this.rootUri)
      : '未设置（只显示本机已导入的角色卡）';
  }

  /**
   * 把「取消标志」同时写到 AppStorage。
   *
   * 为什么要跨页：2.4GB 的 GGUF 是首页（Index.loadPersona）在后台复制的，
   * 用户可能已经回到首页了，这个按钮在角色卡页也得能取消那边正在跑的复制。
   */
  private setCancel(v: boolean): void {
    this.cancelCopy = v;
    AppStorage.setOrCreate('rootCopyCancel', v);
  }

  /**
   * 选目录 → 持久化授权 → 落 root_dir.txt → 试建子目录 → 探针 → 首次同步。
   *
   * 这里每一步都可能失败，但**失败原因一律显示在界面上**（不吞）：
   * 手机上「建子目录」和「枚举目录」大概率都不被支持，用户必须看到真实原因。
   */
  async chooseRoot(): Promise<void> {
    const mgr: CardManager | null = this.cards;
    if (mgr === null || this.rootBusy) {
      return;
    }
    const ctx = this.getUIContext().getHostContext();
    if (!ctx) {
      this.rootNote = '无 context，选不了目录';
      return;
    }
    this.rootBusy = true;
    this.setCancel(false);
    this.rootNote = '选择目录…';
    try {
      // 用 DOWNLOAD 模式（不是 FOLDER）：手机上手选目录的授权受限，
      // persistPermission / mkdir(uri) 都会失败；DOWNLOAD 由系统分配专属子目录，
      // 不需要权限，且拿到的是可读写的真实目录。
      const uri: string = await ResourceDir.pickDownloadDir(ctx);
      if (uri.length === 0) {
        this.rootNote = '已取消（系统没有分配目录）';
        return;
      }
      // 1) 立刻持久化：不持久化的话 App 一重启 URI 就失效（authMode 在手机上无效）
      const perr: string = await ResourceDir.persist(uri);
      ResourceDir.diag(ctx.filesDir, 'rootDir: persistPermission '
        + (perr.length === 0 ? 'ok' : 'fail ' + perr) + ' uri=' + uri);
      // 2) 无论如何先把 URI 记下来（持久化失败也能下次再激活/重选）
      if (!mgr.setRootUri(uri)) {
        this.rootNote = '写入 root_dir.txt 失败（沙箱不可写？）';
        return;
      }
      this.rootUri = uri;
      // 3) 建子目录：URI 上 mkdir 官方不支持，失败只提示不阻断
      const mk: string = ResourceDir.ensureSubdirs(uri);
      // 4) 探针：把「A/A2/B 哪条路能用」实测结果写进 diag.log（hdc shell cat 可查）
      const probe: string = ResourceDir.probe(uri);
      ResourceDir.diag(ctx.filesDir, 'rootDir: uri=' + uri + '\n' + probe);
      // 5) 首次同步（失败也照样刷新列表，已导入的卡不受影响）
      const msg: string = await mgr.syncPublicCards(
        (s: string) => {
          this.rootNote = s;
        }, () => this.cancelCopy);
      this.rootNote = (perr.length > 0 ? '持久化失败：' + perr + ' | ' : '')
        + (mk.length > 0 ? '子目录 ' + mk + '（用文件管理器手动建） | ' : '')
        + msg;
      this.refresh();
      this.refreshDevMode();
      this.syncLive2d();
    } catch (e) {
      const err = e as BusinessError;
      this.rootNote = '选择目录失败 code=' + err.code + ' ' + err.message;
    } finally {
      this.rootBusy = false;
    }
  }

  /** 进页面自动同步：只补新增/变化的 zip，没变化时几乎零成本 */
  private async autoSync(): Promise<void> {
    const mgr: CardManager | null = this.cards;
    if (mgr === null || this.rootUri.length === 0) {
      return;
    }
    this.rootBusy = true;
    this.setCancel(false);
    try {
      const msg: string = await mgr.syncPublicCards(
        (s: string) => {
          this.rootNote = s;
        }, () => this.cancelCopy);
      this.rootNote = msg;
      this.refresh();
      this.refreshDevMode();
      this.syncLive2d();
    } catch (e) {
      const err = e as BusinessError;
      this.rootNote = '同步失败 code=' + err.code + ' ' + err.message;
    } finally {
      this.rootBusy = false;
    }
  }

  /** 手动「同步」：语义与自动同步一致 —— 只补新增/变化的，不做无脑重装 */
  private syncRoot(): void {
    this.autoSync();
  }

  /** 清除设置：回到「只看本机沙箱里的卡」的行为（已导入的卡/模型一个都不删） */
  private clearRoot(): void {
    if (this.cards === null) {
      return;
    }
    if (!this.cards.setRootUri('')) {
      this.rootNote = '清除失败：root_dir.txt 删不掉';
      return;
    }
    this.rootUri = '';
    this.rootNote = '已清除资源目录设置；已导入的卡和模型不受影响';
    this.refresh();
    this.refreshDevMode();
  }

  /** 删掉从公共目录复制进来的模型（2.4GB 一份，换模型后想腾空间用） */
  private clearCopied(): void {
    if (this.cards === null) {
      return;
    }
    this.rootNote = this.cards.clearCopiedModels();
  }

  /** 取消正在进行的复制（在首页跑的 GGUF 复制也会停，因为它读 AppStorage 标志） */
  private requestCancel(): void {
    this.setCancel(true);
    this.rootNote = '已请求取消复制（正在写的 .part 会被删掉）';
  }

  // ==========================================================================
  // UI
  // ==========================================================================

  build() {
    Stack({ alignContent: Alignment.Bottom }) {
      Column() {
        this.TopBar()

        // 主体整体滚动：卡片少时不需要滚，设置展开时也不会把列表挤没（旧版是 List 定高 + 下面堆开关）
        Scroll() {
          Column() {
            this.ListMeta()

            if (this.list.length === 0) {
              this.EmptyState()
            } else {
              this.CardsGrid()
            }

            this.EntryTiles()
            this.SettingsPanel()
            this.FooterHint()
          }
          .width('100%')
          .alignItems(HorizontalAlign.Start)
          // ★ 内容顶部对齐（实测曾被 Scroll 垂直居中，内容起始点下移 140px）
          .justifyContent(FlexAlign.Start)
          // ★★ 页面级左右留白放在这一层：
          //   各子组件都是 width('100%')，如果留白写在它们自己身上（padding），
          //   只有**文字**缩进、**背景色块**仍是满屏 —— 高级设置的胶囊会贴死屏幕两边。
          //   30vp 约 82px（展开屏宽 2584px）。这个值是试出来的：
          //   16vp(44px) 太贴边，30vp(82px) 刚好，再大就显得空。
          .padding({ left: 30, right: 30 })
        }
        .width('100%')
        .layoutWeight(1)
        .scrollBar(BarState.Off)
        .edgeEffect(EdgeEffect.Spring)
        .align(Alignment.Top)
      }
      .width('100%')
      .height('100%')
      .backgroundColor(Skin.bg)

      // 卡 v3：外观绑定面板 / 切卡确认面板（覆盖层，后声明者在上）
      if (this.bindOpen) {
        this.BindSheet()
      }
      if (this.confirmOpen) {
        this.ConfirmSheet()
      }
    }
    .width('100%')
    .height('100%')
    .backgroundColor(Skin.bg)
  }

  /**
   * 顶栏：只剩 [返回][标题][＋添加]。
   *
   * 改造前这里有 4 个可点元素（返回 / 人格 / ⏰ / ＋添加），右侧三个按钮互相抢
   * 注意力，而这页的主线是「选一张卡」。所以：
   *  - 「人格」「提醒」下沉到列表下方的入口瓷片（EntryTiles）—— 它们是配置，不是选卡；
   *  - 「＋添加」从带文字的宽按钮改成主色实心圆形图标按钮，成为顶栏唯一的强调色。
   */
  @Builder
  TopBar() {
    Row() {
      Stack() {
        Text('‹')
          .fontSize(22)
          .fontColor(Skin.textMain)
      }
      .width(Skin.btn)
      .height(Skin.btn)
      .alignContent(Alignment.Center)
      .backgroundColor(Skin.panelSoft)
      .borderRadius(Skin.btn / 2)
      .onClick(() => {
        router.back();
      })

      Text('角色卡')
        .fontSize(17)
        .fontWeight(FontWeight.Medium)
        .fontColor(Skin.textMain)
        .margin({ left: 12 })
        .layoutWeight(1)

      // ＋ 添加：唯一的强调色，图标化（旧版是「＋ 添加」文字按钮，占掉半条顶栏）
      Stack() {
        Text('+')
          .fontSize(22)
          .fontWeight(FontWeight.Medium)
          .fontColor(Skin.onAccent)
      }
      .width(Skin.btn)
      .height(Skin.btn)
      .alignContent(Alignment.Center)
      .backgroundColor(Skin.accent)
      // 导入中（busy）整体压暗：不换色（换深色会让深色的 ＋ 看不见），避免连点开两个选择器
      .opacity(this.busy ? 0.45 : 1)
      .borderRadius(Skin.btn / 2)
      .onClick(() => {
        if (!this.busy) {
          this.addCard();
        }
      })
    }
    .width('100%')
    // 左右留白对齐内容区（Scroll 内部那层是 left/right: 30）：
    // 之前这里只有上下 padding，返回键和＋会贴在屏幕边缘，比卡片还靠外。
    .padding({ left: 30, right: 30, top: 12, bottom: 8 })
  }

  /** 统计行 + 状态行：数量常显，状态只留最近一次操作的结果 */
  @Builder
  ListMeta() {
    Column() {
      if (this.list.length > 0) {
        Row() {
          Text(this.countText())
            .fontSize(12)
            .fontColor(Skin.textSub)
          Blank()
          Text('点一下切换')
            .fontSize(10)
            .fontColor(Skin.textFaint)
        }
        .width('100%')
      }

      if (this.status.length > 0) {
        Text(this.status)
          .fontSize(11)
          .fontColor(Skin.textDim)
          .maxLines(2)
          .textOverflow({ overflow: TextOverflow.Ellipsis })
          .width('100%')
          .margin({ top: 4 })
      }
    }
    .width('100%')
    .alignItems(HorizontalAlign.Start)
    .padding({ top: 2, bottom: this.list.length > 0 ? 10 : 0 })
  }

  /**
   * 空状态：一张卡都没有时把「怎么开始」说清楚，而不是留一屏黑 + 一行灰字。
   */
  @Builder
  EmptyState() {
    Column() {
      Stack() {
        Text('＋')
          .fontSize(24)
          .fontColor(Skin.textFaint)
      }
      .width(56)
      .height(56)
      .alignContent(Alignment.Center)
      .backgroundColor(Skin.panel)
      .borderRadius(18)

      Text('还没有角色卡')
        .fontSize(14)
        .fontWeight(FontWeight.Medium)
        .fontColor(Skin.textMain)
        .margin({ top: 14 })

      Text('点右上角 ＋ 导入 .zip；或把 .lcard 放进资源目录的 cards/ 后同步')
        .fontSize(11)
        .fontColor(Skin.textDim)
        .textAlign(TextAlign.Center)
        .maxLines(2)
        .margin({ top: 6 })
        .padding({ left: 24, right: 24 })
    }
    .width('100%')
    .alignItems(HorizontalAlign.Center)
    .padding({ top: 40, bottom: 28 })
  }

  /**
   * 卡片网格。
   *
   * 为什么用 GridRow/GridCol 而不是单列 List：折叠屏展开后（≈800-860vp）单列会让
   * 整页只剩中间一条、右侧全空。这里自定义断点：
   *   < 600vp  → 每行 1 张（手机竖屏）
   *   ≥ 600vp  → 每行 2 张（折叠屏展开 / 平板）
   *
   * 阈值取 600vp 而不是 840vp：一张卡里有头像(46) + 名字 + 两行标签 + 删除图标，
   * 低于 ~300vp 就开始截断，600vp 正好是「两张都不挤」的下限；
   * 而 2584×1828 展开屏约 800-860vp，用 840 做阈值会让这类机器仍然是单列，等于白改。
   * span 把 xs 之外也写成 6，是为了万一自定义断点不生效时仍落到两列（不会退回挤成一条）。
   */
  @Builder
  CardsGrid() {
    GridRow({
      columns: 12,
      gutter: { x: 10, y: 10 },
      breakpoints: { value: ['600vp'] }
    }) {
      ForEach(this.list, (c: CardInfo) => {
        GridCol({ span: { xs: 12, sm: 6, md: 6, lg: 6, xl: 6, xxl: 6 } }) {
          this.CardTile(c)
        }
        // key 里带上「是否当前卡」：切卡后强制重建这一行，
        // 不依赖列表 diff 去猜哪个边框/角标该换（PersonaEdit 里踩过同样的坑）
      }, (c: CardInfo) => c.id + '|' + (c.id === this.activeId ? 'on' : 'off'))
    }
    .width('100%')
    
  }

  /**
   * 一张角色卡。
   *
   * 信息层级（从强到弱）：色块头像 → 名字 → 使用中角标 → 副标题 → 能力标签。
   * 交互：整行点击 = 切换；行尾小图标 = 删除（只有用户卡才有）。
   * 当前卡三重标记：左侧 3vp 主色条 + 深绿底 + 「使用中」角标 —— 不用点开就知道在用谁。
   */
  @Builder
  CardTile(c: CardInfo) {
    Column() {
      Row() {
        // 头像：没有缩略图就用名字首字 + 稳定散列的色块。
        // 为什么不做图片缩略图：卡里的 live2d 目录要真加载才知道长什么样，
        // 这里只读 meta.json（listAll 已经读过一次），不能再为每张卡开图 —— 会拖慢进页。
        Stack() {
          Text(this.initialsOf(c.name))
            .fontSize(17)
            .fontWeight(FontWeight.Medium)
            .fontColor(this.tintOf(c.name).fg)
            .maxLines(1)
        }
        .width(46)
        .height(46)
        .alignContent(Alignment.Center)
        .backgroundColor(this.tintOf(c.name).bg)
        .borderRadius(Skin.rTile)

        Column() {
          Row() {
            Text(c.name)
              .fontSize(15)
              .fontWeight(FontWeight.Medium)
              .fontColor(Skin.textMain)
              .maxLines(1)
              .textOverflow({ overflow: TextOverflow.Ellipsis })
              .layoutWeight(1)

            if (c.id === this.activeId) {
              Text('使用中')
                .fontSize(9)
                .fontColor(Skin.onAccent)
                .backgroundColor(Skin.accent)
                .borderRadius(Skin.rPill)
                .padding({ left: 5, right: 5, top: 2, bottom: 2 })
                .margin({ left: 6 })
            }
            if (c.fromRoot) {
              // 公共目录来的卡：源 zip 在 Download/com.livetts.app/cards/ 里，删的只是 App 内副本
              Text('公共目录')
                .fontSize(9)
                .fontColor(Skin.textSub)
                .backgroundColor(Skin.line)
                .borderRadius(Skin.rPill)
                .padding({ left: 5, right: 5, top: 2, bottom: 2 })
                .margin({ left: 6 })
            }
          }
          .width('100%')

          if (c.subtitle.length > 0) {
            Text(c.subtitle)
              .fontSize(11)
              .fontColor(Skin.textSub)
              .maxLines(1)
              .textOverflow({ overflow: TextOverflow.Ellipsis })
              .width('100%')
              .margin({ top: 3 })
          }

          // 读不到卡结构（!ok）时 detail 里是**真实错误原因**，必须原样显示且变色，
          // 不能和正常卡的能力标签混成一样的灰。
          Text(c.ok ? this.capabilityLine(c) : c.detail)
            .fontSize(10)
            .fontColor(this.capabilityColor(c))
            .maxLines(2)
            .textOverflow({ overflow: TextOverflow.Ellipsis })
            .width('100%')
            .margin({ top: 2 })
        }
        .alignItems(HorizontalAlign.Start)
        .layoutWeight(1)
        .margin({ left: 12 })

        // 删除：列表里出现的**永远是用户卡**（2026-12-12 起 App 不内置任何角色卡，
        // 所以原来那层 `if (!c.builtin)` 判断恒为真，已去掉）。
        // 刻意做小、做暗 —— 它不是主线操作，但误触代价很高；
        // 点完的结果（含「源文件仍在资源目录」这种提示）由状态行如实显示。
        Stack() {
          Text('×')
            .fontSize(16)
            .fontColor(Skin.textFaint)
        }
        .width(28)
        .height(28)
        .alignContent(Alignment.Center)
        .borderRadius(14)
        .margin({ left: 6 })
        .onClick(() => {
          this.removeCard(c);
        })
      }
      .width('100%')
      .alignItems(VerticalAlign.Center)
      // 内容区 = 切卡（整行可点）
      .padding({ left: 13, right: 9, top: 12, bottom: 6 })
      .onClick(() => {
        this.useCard(c);
      })

      // 卡 v3：外观绑定行（独立可点，不与切卡嵌套；本 SDK 的 ClickEvent 没有 stopPropagation）。
      // 没有绑定也没有 3D 时显示「未绑定外观」，不崩，也不阻塞切卡。
      Row() {
        Text(this.appearanceLine(c))
          .fontSize(10)
          .fontColor(this.appearanceColor(c))
          .maxLines(1)
          .textOverflow({ overflow: TextOverflow.Ellipsis })
          .layoutWeight(1)
        Text('外观绑定 ›')
          .fontSize(10)
          .fontColor(Skin.textSub)
          .margin({ left: 8 })
      }
      .width('100%')
      .alignItems(VerticalAlign.Center)
      .padding({ left: 13, right: 11, top: 4, bottom: 11 })
      .onClick(() => {
        this.openBind(c);
      })
    }
    .width('100%')
    .backgroundColor(c.id === this.activeId ? Skin.panelActive : Skin.panel)
    .borderRadius(Skin.rCard)
    // 左侧强调条：两种状态都占 3vp，非当前卡用底色填充（= 看不见），
    // 这样切换时文字不会横向跳一下。
    .border({
      width: { left: 3 },
      color: { left: c.id === this.activeId ? Skin.accent : Skin.panel }
    })
  }

  /**
   * 「人格设置」「人格模型」「角色卡库」「提醒设置」入口。
   *
   * 前两个 + 后两个原来分别挤在顶栏和「人格设置」瓷片里。它们属于「配置」而不是「选卡」，
   * 统一下沉到列表下方：不抢顶栏主位，但仍然是首屏可见的一级入口。
   *
   * 为什么拆成两行：4 个瓷片挤一行会窄到 hint 被截成省略号；两行两列既保留
   * 「人格」和「卡/资源」的语义分组，也不牺牲可读性。
   */
  @Builder
  EntryTiles() {
    Column({ space: 10 }) {
      Row({ space: 10 }) {
        this.EntryTile('人格设置', '改人设文本', Skin.accent, 'pages/PersonaEdit')
        this.EntryTile('人格模型', '选 .gguf 模型', Skin.accent, 'pages/ModelPicker')
      }
      .width('100%')

      Row({ space: 10 }) {
        this.EntryTile('角色卡库', '导入 .lcard', Skin.gold, 'pages/CardPicker')
        this.EntryTile('提醒设置', '每日定时问候', Skin.gold, 'pages/ReminderEdit')
      }
      .width('100%')

      // AI 助手（2026-12-15）：主动关怀 + 记忆与日记。两项都是商店版可用的纯本地能力，
      // 放在非 cloud 门控的公共区域；「记忆与日记」返回首页并打开记忆面板（openMemoryPanel 标记）。
      Row({ space: 10 }) {
        this.EntryTile('主动关怀', '问候 · 随机事件 · 提醒', Skin.accent, 'pages/ProactiveSettings')
        this.EntryTile('记忆与日记', '她的心情 / 记忆管理', Skin.gold, 'back:memory')
      }
      .width('100%')

      // 推理方式（本地 / 联网）：设置项入口 → pages/ModeSettings。
      // 商店版（local flavor）只显示「纯本地模式」，且设置页里没有切换/联网入口。
      Row({ space: 10 }) {
        this.EntryTile('推理方式',
          InferenceMode.isCloudFlavor() ? '本地 / 联网可切换' : '纯本地模式',
          Skin.accent, 'pages/ModeSettings')
        // 联网智能（天气 / 百科 / 汇率等）：仅联网版显示；商店版没有网络权限，也不给入口。
        if (InferenceMode.isCloudFlavor()) {
          this.EntryTile('联网智能', '天气 / 百科 / 汇率', Skin.accent, 'pages/CloudToolsSettings')
        }
      }
      .width('100%')

      // 云端对话（OpenAI 兼容 API，用户自备 Key）：仅联网版显示。
      // 商店版没有网络权限、不渲染入口（页面本身也会显示「纯本地版本」并拒绝读取配置）。
      if (InferenceMode.isCloudFlavor()) {
        Row({ space: 10 }) {
          this.EntryTile('云端对话', 'OpenAI 兼容 API', Skin.accent, 'pages/CloudLlmSettings')
        }
        .width('100%')
      }
    }
    .width('100%')
    .padding({ top: 12 })
  }

  /**
   * 一个入口瓷片。
   *
   * 这里可以安全地按值传参：4 个入参都是**静态文案/色值/路由**，不随状态变化，
   * 所以不会踩「@Builder 按值传参时状态改变不触发刷新」那个坑（开关类 builder 就不这样写）。
   */
  @Builder
  EntryTile(title: string, hint: string, tint: string, url: string) {
    Row() {
      // 3vp 竖条：和卡片左侧强调条同一套语言，让这两块看起来是「同族」的入口
      Divider()
        .vertical(true)
        .height(26)
        .strokeWidth(3)
        .color(tint)

      Column() {
        Text(title)
          .fontSize(13)
          .fontWeight(FontWeight.Medium)
          .fontColor(Skin.textMain)
        Text(hint)
          .fontSize(10)
          .fontColor(Skin.textDim)
          .maxLines(1)
          .textOverflow({ overflow: TextOverflow.Ellipsis })
          .margin({ top: 2 })
      }
      .alignItems(HorizontalAlign.Start)
      .layoutWeight(1)
      .margin({ left: 10 })

      Text('›')
        .fontSize(15)
        .fontColor(Skin.textFaint)
    }
    .layoutWeight(1)
    .alignItems(VerticalAlign.Center)
    .padding({ left: 12, right: 10, top: 10, bottom: 10 })
    .backgroundColor(Skin.panel)
    .borderRadius(Skin.rTile)
    .onClick(() => {
      if (url === 'back:memory') {
        // 从角色卡页回首页并打开「记忆与日记」面板（Index.onPageShow 消费后用后即清）
        AppStorage.setOrCreate('openMemoryPanel', true);
        router.back();
      } else {
        router.pushUrl({ url: url });
      }
    })
  }

  /**
   * 高级设置（默认折叠）。
   *
   * 改造前：NPU 开关一张卡、内存优先一张卡、资源目录一张卡 + 4 个按钮 + 1 个「清除已复制模型」，
   * 全部平铺在列表下方，首屏一半是低频技术开关。
   * 现在收进一个折叠区，折叠时只占 40vp 高，并且摘要里直接给出三者的当前值。
   */
  @Builder
  SettingsPanel() {
    Column() {
      // 折叠头：整行可点（触区 40vp 高，符合最小点击尺寸）
      Row() {
        Text('高级设置')
          .fontSize(13)
          .fontWeight(FontWeight.Medium)
          .fontColor(Skin.textMain)

        Text(this.settingsSummary())
          .fontSize(10)
          .fontColor(Skin.textDim)
          .maxLines(1)
          .textOverflow({ overflow: TextOverflow.Ellipsis })
          .layoutWeight(1)
          .margin({ left: 10 })

        // ★ 折叠箭头必须给固定宽度（并靠右）。
        //   之前它只有内容自然宽度，被 layoutWeight(1) 的摘要挤到了屏幕外
        //   （实测 bounds 右边界 2577/2584，箭头完全不可见）。
        Text(this.settingsOpen ? '▾' : '▸')
          .fontSize(12)
          .fontColor(Skin.textSub)
          .width(20)
          .textAlign(TextAlign.Center)
          .margin({ left: 6 })
      }
      .width('100%')
      .height(40)
      .alignItems(VerticalAlign.Center)
      .onClick(() => {
        this.settingsOpen = !this.settingsOpen;
      })

      if (this.settingsOpen) {
        Divider()
          .color(Skin.line)
          .strokeWidth(1)
          .margin({ bottom: 2 })

        this.NpuRow()

        Divider()
          .color(Skin.line)
          .strokeWidth(1)

        this.MemoryRow()

        Divider()
          .color(Skin.line)
          .strokeWidth(1)

        this.DevModeRow()

        Divider()
          .color(Skin.line)
          .strokeWidth(1)

        this.CoreStatusBlock()

        // 开关的反馈就近显示（顶栏那条此时多半已经滚出视口）
        if (this.settingNote.length > 0) {
          Text(this.settingNote)
            .fontSize(10)
            .fontColor(Skin.warn)
            .maxLines(2)
            .textOverflow({ overflow: TextOverflow.Ellipsis })
            .width('100%')
            .margin({ top: 8 })
        }

        Divider()
          .color(Skin.line)
          .strokeWidth(1)
          .margin({ top: 12 })

        this.RootDirBlock()

        Divider()
          .color(Skin.line)
          .strokeWidth(1)
          .margin({ top: 12 })

        // AI 语音提示开关放在资源目录之后：同属「装好就不动」的合规/偏好项
        this.AiVoiceNoticeRow()
      }

      // 「关于与法律条款」：**始终渲染**（既不随折叠收起，也不需要任何隐藏解锁）。
      // 合规要求「用户能在应用内随时看到隐私政策与用户协议全文」，
      // 普通用户必须找得到，所以它不在 if (this.settingsOpen) 里。
      Divider()
        .color(Skin.line)
        .strokeWidth(1)
        .margin({ top: 12 })
      this.LegalRow()
    }
    // 宽度回到 100%，靠 margin 左右各 16vp 留白。
    // （试过 calc(100% - 32vp)：容器变窄但左对齐，右侧反而多出 ~170px，
    //   比原来的 0px 更难看。）
    .width('100%')
    .alignItems(HorizontalAlign.Start)
    // ★ 两级留白分工（这轮踩坑踩明白的）：
    //   - 父级（Scroll 内 Column）的 padding 30vp → 让**胶囊背景块本身**缩进，
    //     这才是「胶囊左右留白」；
    //   - 这里自己的 padding 16vp → 让**文字离胶囊边缘**有内边距。
    //   两级缺一不可：只有父级 → 文字顶边；只有这里 → 胶囊贴屏。
    .padding({ left: 16, right: 16, top: 12, bottom: this.settingsOpen ? 12 : 12 })
    .backgroundColor(Skin.panel)
    .borderRadius(Skin.rCard)
    .margin({ top: 16 })
  }

  /**
   * NPU 开关行。
   *
   * 为什么每种开关各写一个 Builder 而不是 `switchRow(title, desc, on, onChange)`：
   * @Builder 按值传参时，参数（尤其是状态变量）变化**不一定**触发该 builder 内的刷新，
   * 这是官方文档写明的限制。开关是最不能「显示和实际不一致」的控件，
   * 所以这里让 builder 内部直接读 `this.useNpu`，把状态依赖留在组件自己的渲染里。
   */
  @Builder
  NpuRow() {
    Row() {
      Column() {
        Text('NPU 加速（实验）')
          .fontSize(13)
          .fontColor(Skin.textMain)
        Text('用麒麟 NPU 跑语音模型；不支持时可能加载失败或音质变化')
          .fontSize(10)
          .fontColor(Skin.textDim)
          .maxLines(2)
          .textOverflow({ overflow: TextOverflow.Ellipsis })
          .margin({ top: 2 })
      }
      .alignItems(HorizontalAlign.Start)
      .layoutWeight(1)

      Toggle({ type: ToggleType.Switch, isOn: this.useNpu })
        // 开关也走主色：系统默认蓝不在本页色板里
        .selectedColor(Skin.accent)
        .onChange((v: boolean) => {
          this.useNpu = v;
          this.status = v ? '下次加载将尝试 NPU（可能失败，失败请关掉）' : '已改回 CPU 推理';
          this.settingNote = this.status;
        })
    }
    .width('100%')
    .padding({ top: 12, bottom: 12 })
  }

  /** 内存优先开关行（同 NpuRow 的理由：状态在 builder 体内读，不按值传参） */
  @Builder
  MemoryRow() {
    Row() {
      Column() {
        Text('内存优先（关掉权重重排）')
          .fontSize(13)
          .fontColor(Skin.textMain)
        Text('开：省一份模型大小的内存，生成慢约 4 倍 · 关：prefill 快，多占内存')
          .fontSize(10)
          .fontColor(Skin.textDim)
          .maxLines(2)
          .textOverflow({ overflow: TextOverflow.Ellipsis })
          .margin({ top: 2 })
      }
      .alignItems(HorizontalAlign.Start)
      .layoutWeight(1)

      Toggle({ type: ToggleType.Switch, isOn: this.repackOff })
        .selectedColor(Skin.accent)
        .onChange((v: boolean) => {
          // 原有语义不变：开关「开」= 强制关掉 repack（写 off 到标记文件）
          this.setRepackOff(v);
          // setRepackOff 已经把结果写进 this.status，这里原样搬一份到就近的反馈行
          this.settingNote = this.status;
        })
    }
    .width('100%')
    .padding({ top: 12, bottom: 12 })
  }

  /**
   * 开发者模式开关行（设置 → 高级）。
   *
   * 默认关；开启后才允许从 Download/com.livetts.app/mods/ 加载用户自备 Live2D Core
   *（商店版不内置 Core，见 docs/BUILD_FLAVOR.md）。状态在 builder 体内直接读
   * `this.devModeOn`（同 NpuRow 的理由：@Builder 按值传参不保证刷新）。
   */
  @Builder
  DevModeRow() {
    Row() {
      Column() {
        Text('开发者模式')
          .fontSize(13)
          .fontColor(Skin.textMain)
        Text('开启后可从 ' + AppPaths.downloadFolderLabel() + '/mods/ 加载 Live2D Core（默认关）')
          .fontSize(10)
          .fontColor(Skin.textDim)
          .maxLines(2)
          .textOverflow({ overflow: TextOverflow.Ellipsis })
          .margin({ top: 2 })
      }
      .alignItems(HorizontalAlign.Start)
      .layoutWeight(1)

      Toggle({ type: ToggleType.Switch, isOn: this.devModeOn })
        .selectedColor(Skin.accent)
        .onChange((v: boolean) => {
          this.setDevMode(v);
        })
    }
    .width('100%')
    .padding({ top: 12, bottom: 12 })
  }

  /**
   * Live2D Core 状态 + 放置说明（开发者模式下显示怎么放）。
   *   有内置（cloud）：Live2D Core：内置
   *   开发者模式 + mods/ 有文件：Live2D Core：来自 mods
   *   都没有：Live2D Core：未安装 + 明确提示
   */
  @Builder
  CoreStatusBlock() {
    Column() {
      Row() {
        Text('Live2D Core：' + this.coreLabel)
          .fontSize(13)
          .fontWeight(FontWeight.Medium)
          .fontColor(this.coreLabel === Live2DCore.STATUS_NONE ? Skin.warn : Skin.textMain)
        Blank()
      }
      .width('100%')

      Text(this.coreDetail)
        .fontSize(10)
        .fontColor(Skin.textDim)
        .maxLines(2)
        .textOverflow({ overflow: TextOverflow.Ellipsis })
        .width('100%')
        .margin({ top: 4 })

      if (this.coreLabel === Live2DCore.STATUS_NONE) {
        Text(Live2DCore.missingMessage())
          .fontSize(11)
          .lineHeight(18)
          .fontColor(Skin.warn)
          .width('100%')
          .margin({ top: 6 })
      }

      // 开发者模式开启：显示放置说明（关闭时不显示详细步骤，避免商店版出现 Live2D 引导）
      if (this.devModeOn) {
        Text('放置说明：把 live2dcubismcore.r5.min.js（或 live2dcubismcore.min.js）放到 '
          + AppPaths.downloadFolderLabel() + '/mods/，然后重新切一次卡或重开 App。'
          + '没有 Core 时 Live2D 卡只显示占位说明，3D 与语音照常可用。')
          .fontSize(11)
          .lineHeight(18)
          .fontColor(Skin.textSub)
          .width('100%')
          .margin({ top: 8 })
      } else {
        Text('商店版不内置 Live2D Core；开启开发者模式后可把 live2dcubismcore.r5.min.js 放到 '
          + AppPaths.downloadFolderLabel() + '/mods/。')
          .fontSize(10)
          .lineHeight(17)
          .fontColor(Skin.textDim)
          .width('100%')
          .margin({ top: 8 })
      }
    }
    .width('100%')
    .alignItems(HorizontalAlign.Start)
    .padding({ top: 12, bottom: 12 })
  }

  /**
   * 资源目录（Download/com.livetts.app）：选一次，之后卡/模型都从那里读。
   *
   * ⚠ 这里**只重排 UI**：chooseRoot / syncRoot / clearRoot / clearCopied / requestCancel
   *   的业务逻辑（含每一步的失败原因收集）一行都没动。
   */
  /**
   * 资源目录的可读印象（用于 UI 展示）。
   *
   * 为什么不写死字符串：目录名由系统分配（实测是 `com.livetts.app`），
   * 硬编码的话一旦系统改了分配规则，界面就会说假话。
   */
  rootDirHint(): string {
    if (this.rootUri.length === 0) {
      return '未设置';
    }
    // 复用 ResourceDir.displayName：它会把
    //   file://docs/storage/Users/currentUser/Download/com.livetts.app
    // 归一成用户看得懂的 Download/com.livetts.app
    return ResourceDir.displayName(this.rootUri) + '/{cards,live2d,models,mods}/ + README.txt';
  }

  @Builder
  RootDirBlock() {
    Column() {
      Row() {
        Text('资源目录')
          .fontSize(13)
          .fontColor(Skin.textMain)
        Text(this.rootUri.length > 0 ? '已设置' : '未设置')
          .fontSize(9)
          .fontColor(this.rootUri.length > 0 ? Skin.accent : Skin.textSub)
          .backgroundColor(this.rootUri.length > 0 ? Skin.tintAccent : Skin.line)
          .borderRadius(Skin.rPill)
          .padding({ left: 5, right: 5, top: 2, bottom: 2 })
          .margin({ left: 8 })
        Blank()
      }
      .width('100%')

      Text(this.rootTitle())
        .fontSize(11)
        .fontColor(Skin.textSub)
        .maxLines(2)
        .textOverflow({ overflow: TextOverflow.Ellipsis })
        .width('100%')
        .margin({ top: 4 })

      // 目录结构提示：不自动删/搬用户的文件，只把「该放哪」说清楚
      // ✗ 之前写死了 'Download/com.livetts.app/{cards,models,mods}/'，
      //   而实际路径是 Download/com.livetts.app/（系统分配的应用专属子目录）。
      //   这里直接用 ResourceDir 解析出的目录名，避免文案与实际脱节。
      Text(this.rootDirHint())
        .fontSize(10)
        .fontColor(Skin.textFaint)
        .width('100%')
        .margin({ top: 2 })

      // 卡 v3：Live2D 库扫描摘要（模型数 / models.json / bindings.json 合并 / 自动匹配）
      if (this.libNote.length > 0) {
        Text(this.libNote)
          .fontSize(10)
          .fontColor(Skin.textFaint)
          .maxLines(2)
          .textOverflow({ overflow: TextOverflow.Ellipsis })
          .width('100%')
          .margin({ top: 2 })
      }

      // 按钮区：Flex wrap —— 手机上 4~5 个按钮一行放不下，换行比横向滚动好
      //
      // ⚠ 已移除「选择/更换目录」按钮（2026-12-11）：
      //   资源目录由 App 首次启动时用 picker 的 DOWNLOAD 模式**自动获取**，
      //   系统按 bundleName 分配固定的应用专属子目录（Download/com.livetts.app），
      //   用户既不需要、也无法"另选一个"。
      //   原先那个按钮走的是 FOLDER 选择器 + persistPermission —— 手机上实测
      //   persistPermission 报 13900001、mkdir(uri) 报 13900002，纯属假入口。
      Flex({ wrap: FlexWrap.Wrap }) {
        if (this.rootUri.length === 0) {
          // 只在「目录还没拿到」时给一个补救入口：App 启动会自动尝试，
          // 失败时（比如用户当时取消了系统弹窗）需要能重来一次。
          this.DirAction('重新获取目录',
            Skin.onAccent, Skin.accent, true, () => {
              this.chooseRoot();
            })
        }
        if (this.rootUri.length > 0) {
          this.DirAction(this.rootBusy ? '同步中…' : '同步',
            Skin.accent, Skin.panelSoft, true, () => {
              this.syncRoot();
            })
        }
        if (this.rootBusy) {
          // 这个按钮本来就是给 busy 用的，不能被 gate 关掉
          this.DirAction('取消复制', Skin.warn, Skin.panelSoft, false, () => {
            this.requestCancel();
          })
        }
        if (this.rootUri.length > 0) {
          this.DirAction('清除设置', Skin.danger, Skin.panelSoft, false, () => {
            this.clearRoot();
          })
          // 复制进来的模型占几百 MB~几 GB：给一个明确的清理入口（不碰用户自己导入的）
          this.DirAction('清除已复制模型', Skin.textDim, Skin.panelSoft, false, () => {
            this.clearCopied();
          })
        }
      }
      .width('100%')

      if (this.rootNote.length > 0) {
        Text(this.rootNote)
          .fontSize(10)
          .fontColor(Skin.textSub)
          .maxLines(3)
          .textOverflow({ overflow: TextOverflow.Ellipsis })
          .width('100%')
          .margin({ top: 8 })
      }
    }
    .width('100%')
    .alignItems(HorizontalAlign.Start)
    .padding({ top: 12 })
  }

  /**
   * 设置区的小按钮（5 个按钮共用一套样式，避免内联五份几乎一样的配置）。
   *
   * `gated=true` → 在 rootBusy（选目录 / 同步 / 复制中）期间禁用并变暗，
   * 防止并发复制同一个 zip；「取消复制」必须传 false，它本来就是给 busy 状态准备的。
   * busy 在 builder 体内直接读 this.rootBusy（不按值传参），理由同 NpuRow。
   */
  @Builder
  DirAction(label: string, fg: string, bg: string, gated: boolean, action: () => void) {
    Text(label)
      .fontSize(11)
      .fontColor(fg)
      .backgroundColor(bg)
      .borderRadius(8)
      .padding({ left: 12, right: 12, top: 7, bottom: 7 })
      .margin({ right: 8, top: 8 })
      .opacity(gated && this.rootBusy ? 0.45 : 1)
      .enabled(!(gated && this.rootBusy))
      .onClick(() => {
        if (!(gated && this.rootBusy)) {
          action();
        }
      })
  }

  /**
   * 卡 v3：外观绑定面板（覆盖层，底部弹出）。
   * 显示「当前绑定 / 未绑定外观」+ 候选推荐 + 全部扫描到的模型；点一行 = 写入绑定（用户选择优先）。
   */
  @Builder
  BindSheet() {
    Stack({ alignContent: Alignment.Bottom }) {
      Column()
        .width('100%')
        .height('100%')
        .backgroundColor(Skin.overlay)
        .onClick(() => {
          this.bindOpen = false;
        })

      Column() {
        Row() {
          Column() {
            Text('外观绑定 · ' + this.bindCardName)
              .fontSize(15)
              .fontWeight(FontWeight.Medium)
              .fontColor(Skin.textMain)
              .maxLines(1)
              .textOverflow({ overflow: TextOverflow.Ellipsis })
            Text(this.currentBindingText())
              .fontSize(11)
              .fontColor(Skin.textSub)
              .maxLines(2)
              .textOverflow({ overflow: TextOverflow.Ellipsis })
              .margin({ top: 3 })
          }
          .alignItems(HorizontalAlign.Start)
          .layoutWeight(1)

          Text('关闭')
            .fontSize(12)
            .fontColor(Skin.accent)
            .padding({ left: 10, right: 2, top: 8, bottom: 8 })
            .onClick(() => {
              this.bindOpen = false;
            })
        }
        .width('100%')

        if (this.bindCandidates.length > 0) {
          Text('候选推荐')
            .fontSize(11)
            .fontColor(Skin.textSub)
            .width('100%')
            .margin({ top: 10, bottom: 4 })
          Scroll() {
            Column() {
              ForEach(this.bindCandidates, (m: Live2DMatch) => {
                this.BindRow(m.modelId, m.modelName, Live2DLibrary.basisText(m.basis, m.confidence), true)
              }, (m: Live2DMatch) => 'cand|' + m.modelId + '|' + m.score)
            }
            .width('100%')
          }
          .width('100%')
          .constraintSize({ maxHeight: 180 })
          .scrollBar(BarState.Off)
          .edgeEffect(EdgeEffect.Spring)
        }

        Text('Live2D 模型库（live2d/）')
          .fontSize(11)
          .fontColor(Skin.textSub)
          .width('100%')
          .margin({ top: 10, bottom: 4 })

        if (this.bindModels.length === 0) {
          Text('（空）')
            .fontSize(11)
            .fontColor(Skin.textDim)
            .width('100%')
        } else {
          Scroll() {
            Column() {
              ForEach(this.bindModels, (m: Live2DModelInfo) => {
                this.BindRow(m.modelId, m.name, this.modelMetaText(m), false)
              }, (m: Live2DModelInfo) => 'all|' + m.modelId + '|' + this.bindTick)
            }
            .width('100%')
          }
          .width('100%')
          .constraintSize({ maxHeight: 260 })
          .scrollBar(BarState.Off)
          .edgeEffect(EdgeEffect.Spring)
        }

        if (this.bindNote.length > 0) {
          Text(this.bindNote)
            .fontSize(10)
            .fontColor(Skin.textDim)
            .maxLines(3)
            .textOverflow({ overflow: TextOverflow.Ellipsis })
            .width('100%')
            .margin({ top: 8 })
        }

        Row() {
          if (this.bindCardId.length > 0 && this.hasBindingFor(this.bindCardId)) {
            Text('解除绑定')
              .fontSize(12)
              .fontColor(Skin.danger)
              .backgroundColor(Skin.panelSoft)
              .borderRadius(8)
              .padding({ left: 12, right: 12, top: 8, bottom: 8 })
              .onClick(() => {
                this.unbindCurrent();
              })
          }
          Blank()
          Text('点模型即可绑定')
            .fontSize(10)
            .fontColor(Skin.textFaint)
        }
        .width('100%')
        .margin({ top: 10 })
      }
      .width('100%')
      .alignItems(HorizontalAlign.Start)
      .padding({ left: 20, right: 20, top: 16, bottom: 24 })
      .backgroundColor(Skin.panel)
      .borderRadius({ topLeft: 18, topRight: 18 })
    }
    .width('100%')
    .height('100%')
  }

  /** 绑定面板里的一行模型（推荐 / 当前绑定 角标 + 绑定按钮；整行可点） */
  @Builder
  BindRow(modelId: string, name: string, meta: string, recommended: boolean) {
    Row() {
      Column() {
        Row() {
          Text(name.length > 0 ? name : modelId)
            .fontSize(13)
            .fontColor(Skin.textMain)
            .maxLines(1)
            .textOverflow({ overflow: TextOverflow.Ellipsis })
          if (recommended) {
            Text('推荐')
              .fontSize(9)
              .fontColor(Skin.onAccent)
              .backgroundColor(Skin.accent)
              .borderRadius(Skin.rPill)
              .padding({ left: 5, right: 5, top: 2, bottom: 2 })
              .margin({ left: 6 })
          }
          if (this.isBoundTo(this.bindCardId, modelId)) {
            Text('当前绑定')
              .fontSize(9)
              .fontColor(Skin.accent)
              .backgroundColor(Skin.tintAccent)
              .borderRadius(Skin.rPill)
              .padding({ left: 5, right: 5, top: 2, bottom: 2 })
              .margin({ left: 6 })
          }
        }

        Text(modelId + (meta.length > 0 ? ' · ' + meta : ''))
          .fontSize(10)
          .fontColor(Skin.textDim)
          .maxLines(2)
          .textOverflow({ overflow: TextOverflow.Ellipsis })
          .margin({ top: 2 })
      }
      .alignItems(HorizontalAlign.Start)
      .layoutWeight(1)

      Text('绑定')
        .fontSize(11)
        .fontColor(Skin.accent)
        .backgroundColor(Skin.panelSoft)
        .borderRadius(8)
        .padding({ left: 10, right: 10, top: 6, bottom: 6 })
        .margin({ left: 8 })
    }
    .width('100%')
    .padding({ top: 8, bottom: 8 })
    .onClick(() => {
      this.chooseBinding(modelId);
    })
  }

  /**
   * 卡 v3：切卡时的一次确认面板。
   * 仅在「卡有 live2dHint + 绑定了尚未确认的高置信候选（auto / packager）」时出现。
   * 确认 → user 绑定并切换；暂不绑定 → 记入 avatarDismissed（不再自动提示）并照常切换。
   */
  @Builder
  ConfirmSheet() {
    Stack({ alignContent: Alignment.Bottom }) {
      Column()
        .width('100%')
        .height('100%')
        .backgroundColor(Skin.overlay)
        .onClick(() => {
          this.declinePendingBinding();
        })

      Column() {
        Text('发现匹配的 Live2D 模型')
          .fontSize(15)
          .fontWeight(FontWeight.Medium)
          .fontColor(Skin.textMain)

        Text('角色卡「' + this.confirmCardName + '」带有 Live2D 线索，库里找到了高置信候选：')
          .fontSize(11)
          .fontColor(Skin.textSub)
          .width('100%')
          .margin({ top: 6 })

        Text(this.confirmModelName + '（' + this.confirmModelId + '）')
          .fontSize(14)
          .fontWeight(FontWeight.Medium)
          .fontColor(Skin.accent)
          .width('100%')
          .margin({ top: 8 })

        Text(this.confirmBasis)
          .fontSize(10)
          .fontColor(Skin.textDim)
          .width('100%')
          .margin({ top: 3 })

        Row({ space: 10 }) {
          Button('暂不绑定')
            .fontSize(13)
            .height(40)
            .layoutWeight(1)
            .fontColor(Skin.textMain)
            .backgroundColor(Skin.panelSoft)
            .onClick(() => {
              this.declinePendingBinding();
            })
          Button('绑定并切换')
            .fontSize(13)
            .height(40)
            .layoutWeight(1)
            .fontColor(Skin.onAccent)
            .backgroundColor(Skin.accent)
            .onClick(() => {
              this.acceptPendingBinding();
            })
        }
        .width('100%')
        .margin({ top: 14 })

        Text('绑定结果写入 index.avatarBinding；之后可在卡片页「外观绑定」里随时更换或解除。')
          .fontSize(10)
          .fontColor(Skin.textFaint)
          .width('100%')
          .margin({ top: 8 })
      }
      .width('100%')
      .alignItems(HorizontalAlign.Start)
      .padding({ left: 20, right: 20, top: 16, bottom: 24 })
      .backgroundColor(Skin.panel)
      .borderRadius({ topLeft: 18, topRight: 18 })
    }
    .width('100%')
    .height('100%')
  }

  /**
   * 「首次播放 AI 语音提示」开关行（50111-10 §7(3) 音频标识的「可关闭」要求；1.0 实现恢复）。
   *
   * 为什么必须给关闭入口：语音提示是一次性事项，用户可能因隐私/体验偏好不想听；
   * 不可关闭的强制语音既不好用，也容易被投诉。**默认仍是开**（合规要求默认开启），
   * 关掉只影响这一句语音，界面常驻的「AI 生成」标识不受影响、也不能被关闭。
   *
   * 同 NpuRow：状态在 builder 体内直接读 this.aiVoiceOn，不按值传参
   * （@Builder 按值传参在参数是状态变量时不保证刷新）。
   */
  @Builder
  AiVoiceNoticeRow() {
    Row() {
      Column() {
        Text('首次播放 AI 语音提示')
          .fontSize(13)
          .fontColor(Skin.textMain)
        Text('首次朗读前先播一句「以下内容由人工智能生成」；界面「AI 生成」标识始终显示')
          .fontSize(10)
          .fontColor(Skin.textDim)
          .maxLines(2)
          .textOverflow({ overflow: TextOverflow.Ellipsis })
          .margin({ top: 2 })
      }
      .alignItems(HorizontalAlign.Start)
      .layoutWeight(1)

      Toggle({ type: ToggleType.Switch, isOn: this.aiVoiceOn })
        .selectedColor(Skin.accent)
        .onChange((v: boolean) => {
          this.aiVoiceOn = v;
          const ok: boolean = this.setAiVoiceNotice(v);
          if (ok) {
            this.status = v ? '已开启：首次朗读前会先播一句 AI 提示'
              : '已关闭：不再播放 AI 语音提示（界面标识仍保留）';
          } else {
            this.status = 'AI 语音提示开关写入失败（本次改动无效）';
            // 写盘失败：把开关退回磁盘上的真实状态，不让 UI 说谎
            this.aiVoiceOn = !v;
          }
          this.settingNote = this.status;
        })
    }
    .width('100%')
    .padding({ top: 12, bottom: 12 })
  }

  /** 写 AI 语音提示开关（走 PrivacyConsent 的统一落盘约定）。返回是否成功。 */
  private setAiVoiceNotice(on: boolean): boolean {
    const ctx = this.getUIContext().getHostContext();
    if (!ctx) {
      return false;
    }
    return PrivacyConsent.setVoiceNoticeEnabled(ctx.filesDir, on);
  }

  /**
   * 「关于与法律条款」入口（**始终可见**：不随折叠收起，也不需要连点版本号解锁）。
   *
   * 进 pages/Legal（入参 '' = 关于页）：关于页里有版本号、AI 生成内容说明，
   * 以及《隐私政策》《用户协议》两个全文入口。
   * 「应用内可查看隐私政策/用户协议」本身就是上架审核项。
   */
  @Builder
  LegalRow() {
    Row() {
      Column() {
        Text('关于与法律条款')
          .fontSize(13)
          .fontColor(Skin.textMain)
        Text('隐私政策 · 用户协议 · AI 生成内容说明')
          .fontSize(10)
          .fontColor(Skin.textDim)
          .maxLines(1)
          .textOverflow({ overflow: TextOverflow.Ellipsis })
          .margin({ top: 2 })
      }
      .alignItems(HorizontalAlign.Start)
      .layoutWeight(1)

      Text('›')
        .fontSize(15)
        .fontColor(Skin.textFaint)
    }
    .width('100%')
    .alignItems(VerticalAlign.Center)
    .padding({ top: 10, bottom: 10 })
    .onClick(() => {
      AppStorage.setOrCreate('legalDoc', '');
      router.pushUrl({ url: 'pages/Legal' });
    })
  }

  /** 页脚：卡片 / 资源目录结构说明（原来是页面最底下的大段文字，降级成脚注） */
  @Builder
  FooterHint() {
    Text('资源目录 = ' + AppPaths.downloadFolderLabel() + '/{cards,live2d,models,mods}（README.txt 有放置说明）')
      .fontSize(9)
      .fontColor(Skin.textFaint)
      .width('100%')
      .textAlign(TextAlign.Center)
      .padding({ left: 24, right: 24, top: 16, bottom: 24 })
  }
}
