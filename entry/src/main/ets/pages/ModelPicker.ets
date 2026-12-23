import { fileIo } from '@kit.CoreFileKit';
import { util } from '@kit.ArkTS';
import { router } from '@kit.ArkUI';
import { promptAction } from '@kit.ArkUI';
import { BusinessError } from '@kit.BasicServicesKit';
import { CardManager, ResourceDir } from '../services/CardManager';
import { AppColors } from '../theme/AppTheme';
import { AppPaths } from '../services/AppPaths';

// ============================================================================
// 视觉令牌
// ============================================================================

/**
 * 本页色值/圆角。
 *
 * 颜色**全部来自 `theme/AppTheme.ets`（唯一真源）**，这里只保留 `Skin.xxx` 别名。
 * 2026-12-14 之前这里是一份逐字抄写的副本；改成别名后主题只改一处、全 App 生效。
 */
class Skin {
  /** 页面左右留白（vp）。只能写在**父容器**的 padding 上；
   *  不能用 width('100%') + margin（背景块会溢出被裁）。 */
  static readonly sidePad: number = 30;
  static readonly bg: string = AppColors.bg;
  static readonly panel: string = AppColors.panel;
  static readonly panelSoft: string = AppColors.panelSoft;
  /** 当前模型的底色（与 Cards 的「使用中」卡同一套） */
  static readonly panelActive: string = AppColors.panelActive;
  static readonly line: string = AppColors.line;
  static readonly accent: string = AppColors.accent;
  static readonly gold: string = AppColors.gold;
  static readonly warn: string = AppColors.warn;
  static readonly danger: string = AppColors.danger;
  static readonly onAccent: string = AppColors.onAccent;
  static readonly textMain: string = AppColors.textMain;
  static readonly textSub: string = AppColors.textSub;
  static readonly textDim: string = AppColors.textDim;
  static readonly textFaint: string = AppColors.textFaint;
  static readonly rCard: number = 16;
  static readonly rTile: number = 14;
  static readonly rPill: number = 5;
  static readonly btn: number = 36;
}

/**
 * 资源目录里的一个 `.gguf`（只用于显示）。
 * 写进 `persona/active.txt` 的**只有 name**（不含路径），和 Index.findPersonaModel 的约定一致。
 */
interface ModelItem {
  /** 文件名（含 .gguf） */
  name: string;
  /** 原始字节数；-1 = 清单没写且 stat 也拿不到（URI 上 stat 可能不可用） */
  size: number;
  /** 格式化体积，如「2.27 GB」 */
  sizeText: string;
  /** 一句人话说明（describeModel） */
  desc: string;
  /** 角标：推荐 / 保底 / 空 */
  badge: string;
  /** 沙箱 `persona/` 里已有同名文件 */
  copied: boolean;
  /** 同名且大小一致 → 切换只需重载，不必再复制 */
  copiedSame: boolean;
}

/**
 * 人格模型选择（二级页面）。
 *
 * 数据源是**资源目录**（`Download/com.livetts.app/models/*.gguf`），不是 `filesDir/persona/`。
 * 后者是「复制进沙箱后的副本」，只用于复用判断和「已复制」计数。
 *
 * 本页只做两件事：
 *  1. 把资源目录里的模型列出来（体积 + 一句说明 + 本地是否已有副本）；
 *  2. 用户点选后写 `filesDir/persona/active.txt` + `AppStorage.pendingPersonaModel`，
 *     然后返回首页 —— 真正的「复制进沙箱 + 重载 llama」由 Index.onPageShow → loadPersona
 *     → ResourceDir.resolveModel 完成（链路已实现，本页不重复实现）。
 */
@Entry
@Component
struct ModelPicker {
  private cards: CardManager | null = null;
  private filesDir: string = '';
  /** 资源目录引用：优先 root_dir.txt 的 URI；退回 download_dir.txt 的真实路径 */
  private rootRef: string = '';
  /** rootRef 对应的真实路径（URI 用 FileUri.path 转；拿不到 = 空串） */
  private rootPath: string = '';
  /** 给 UI 看的目录名（Download/com.livetts.app 或 com.livetts.app） */
  private rootLabel: string = '';

  @State models: ModelItem[] = [];
  /** active.txt 里记住的文件名；'' = 还没选过 */
  @State activeName: string = '';
  /** 固定的反馈行（刷新结果 / 切换失败 / 清理结果 / 空目录原因） */
  @State note: string = '';
  /** 沙箱里从资源目录复制来的模型数量（按 .from_root_models.txt 且文件真存在） */
  @State copiedCount: number = 0;
  /** 资源目录没解析到 → 显示引导面板，而不是一屏黑 */
  @State rootMissing: boolean = false;
  /** 「清理」二次确认：第一次点改文案，第二次才真删 */
  @State confirmClear: boolean = false;

  aboutToAppear(): void {
    const ctx = this.getUIContext().getHostContext();
    if (!ctx) {
      this.rootMissing = true;
      this.note = '读不到应用 context，无法访问沙箱目录';
      return;
    }
    this.filesDir = ctx.filesDir;
    this.cards = new CardManager(ctx);
    this.resolveRoot();
    this.refresh();
  }

  // ==========================================================================
  // 资源目录定位
  // ==========================================================================

  /**
   * 定位资源目录，三级（与首页那套 DOWNLOAD 专属目录机制对齐）：
   *  1. `filesDir/root_dir.txt`（`CardManager.getRootUri()`，首页首次授权时写入）；
   *  2. `filesDir/download_dir.txt`（Index.probeDownloadModeDir 写的**真实路径**）——
   *     兼容「root_dir.txt 写失败 / 从旧版本升级上来」的情形；
   *  3. `Environment.getUserDownloadDir()/<bundleName>` —— 系统分配的应用专属目录，
   *     只要还在就直接用（它本来就是按路径可读写的，Index 已实测）。
   */
  private resolveRoot(): void {
    const mgr: CardManager | null = this.cards;
    if (mgr === null) {
      return;
    }
    this.rootMissing = false;
    const uri: string = mgr.getRootUri();
    if (uri.length > 0) {
      this.rootRef = uri;
      this.rootPath = ResourceDir.toFsPath(uri);
      this.rootLabel = this.labelOfRef(uri);
      return;
    }
    const savedPath: string = this.readSmallText(this.filesDir + '/download_dir.txt');
    if (savedPath.length > 0 && this.exists(savedPath)) {
      this.rootRef = savedPath;
      this.rootPath = savedPath;
      this.rootLabel = this.labelOfRef(savedPath);
      return;
    }
    // 系统 Download 下当前安装包的专属目录：Download/<运行期 bundleName>（AppPaths 唯一真源）
    const envPath: string = AppPaths.defaultRootPath();
    if (envPath.length > 0 && this.exists(envPath)) {
      this.rootRef = envPath;
      this.rootPath = envPath;
      this.rootLabel = this.labelOfRef(envPath);
      return;
    }
    this.rootRef = '';
    this.rootPath = '';
    this.rootLabel = '';
    this.rootMissing = true;
  }

  /** 目录引用的短名字：真实路径取最后两段（Download/com.livetts.app） */
  private labelOfRef(ref: string): string {
    if (ref.length === 0) {
      return '';
    }
    if (ResourceDir.isUri(ref)) {
      const p: string = ResourceDir.toFsPath(ref);
      if (p.length > 0) {
        return this.shortPath(p);
      }
      return ResourceDir.displayName(ref);
    }
    return this.shortPath(ref);
  }

  private shortPath(p: string): string {
    const parts: string[] = p.split('/').filter((s: string) => s.length > 0);
    if (parts.length >= 2) {
      return parts[parts.length - 2] + '/' + parts[parts.length - 1];
    }
    return p.length > 0 ? p : '';
  }

  private exists(path: string): boolean {
    try {
      return fileIo.accessSync(path);
    } catch (e) {
      return false;
    }
  }

  /** 读一个小的 UTF-8 文本（active.txt / download_dir.txt / 记录文件）；读不到返回空串 */
  private readSmallText(path: string): string {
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
      // 和写的时候一致：UTF-8 无 BOM；trim 掉手改文件时可能带的换行
      return util.TextDecoder.create('utf-8').decodeToString(new Uint8Array(buf)).trim();
    } catch (e) {
      return '';
    }
  }

  // ==========================================================================
  // 列表
  // ==========================================================================

  /** 重扫目录 + 当前模型 + 已复制数量（只读，不写任何文件） */
  private refresh(): void {
    const mgr: CardManager | null = this.cards;
    if (mgr === null) {
      return;
    }
    this.activeName = this.readSmallText(this.filesDir + '/persona/active.txt');
    this.copiedCount = this.countCopied();
    if (this.rootRef.length === 0) {
      this.models = [];
      return;
    }
    this.models = this.scanModels();
  }

  /**
   * 列 `<root>/models/*.gguf`：
   *  1. `ResourceDir.listModels`（它内部先试 URI、再试 FileUri.path；手机 DOWNLOAD 目录走后者）；
   *  2. 返回空时按本页解析出的**真实路径** `listFileSync` 兜底 ——
   *     和 Index 里「DOWNLOAD 专属目录可以按路径直接 listFileSync」是同一个实测结论；
   *  3. 还是空 → 把原因写进 note（目录空 / 目录不存在 / 授权失效，三种处理方式不同）。
   */
  private scanModels(): ModelItem[] {
    const rows: ModelItem[] = [];
    const items = ResourceDir.listModels(this.rootRef);
    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      let size: number = it.size;
      if (size < 0) {
        size = this.sizeOfModel(it.name);
      }
      rows.push(this.rowOf(it.name, size));
    }
    if (rows.length === 0) {
      const fallback: ModelItem[] = this.scanModelsByPath();
      if (fallback.length > 0) {
        return fallback;
      }
      this.note = this.emptyReason();
    }
    return rows;
  }

  /** 按真实路径枚举（listModels 列不出来时的兜底） */
  private scanModelsByPath(): ModelItem[] {
    const out: ModelItem[] = [];
    const dir: string = this.modelsDirPath();
    if (dir.length === 0) {
      return out;
    }
    let names: string[] = [];
    try {
      names = fileIo.listFileSync(dir);
    } catch (e) {
      return out;
    }
    for (let i = 0; i < names.length; i++) {
      const name: string = names[i];
      if (!name.toLowerCase().endsWith('.gguf')) {
        continue;
      }
      out.push(this.rowOf(name, this.sizeOfModel(name)));
    }
    return out;
  }

  private modelsDirPath(): string {
    if (this.rootPath.length > 0) {
      return this.rootPath + '/models';
    }
    if (this.rootRef.length > 0 && !ResourceDir.isUri(this.rootRef)) {
      return this.rootRef + '/models';
    }
    // 兜底：URI 转真实路径失败（个别设备上 FileUri.path 拿不到）时，
    // 按系统 Download 下的 App 专属目录试着读 —— DOWNLOAD 目录本来就能按路径访问。
    const envPath: string = AppPaths.defaultRootPath();
    return envPath.length > 0 ? envPath + '/models' : '';
  }

  /** 源文件大小；拿不到返回 -1（不编造数字） */
  private sizeOfModel(name: string): number {
    const dir: string = this.modelsDirPath();
    if (dir.length === 0) {
      return -1;
    }
    try {
      return fileIo.statSync(dir + '/' + name).size;
    } catch (e) {
      return -1;
    }
  }

  /** 造一行：文件名 + 体积 + 说明 + 本地副本状态 */
  private rowOf(name: string, size: number): ModelItem {
    const item: ModelItem = {
      name: name,
      size: size,
      sizeText: size > 0 ? this.fmtSize(size) : (size === 0 ? '空文件' : '大小未知'),
      desc: this.describeModel(name),
      badge: this.badgeFor(name),
      copied: false,
      copiedSame: false
    };
    try {
      const p: string = this.filesDir + '/persona/' + name;
      if (fileIo.accessSync(p)) {
        item.copied = true;
        // 源大小未知时只能按「有副本」算，不能断言一致
        item.copiedSame = size < 0 ? true : (fileIo.statSync(p).size === size);
      }
    } catch (e) { /* 当作没有副本 */ }
    return item;
  }

  /**
   * 「已复制到本地」数量：以 CardManager 写的 `persona/.from_root_models.txt` 为准
   * （它只记从资源目录复制来的；用户自己推进沙箱的模型不算、也不会被「清理」删掉）。
   */
  private countCopied(): number {
    const txt: string = this.readSmallText(
      this.filesDir + '/persona/' + ResourceDir.COPIED_MODELS_NAME);
    if (txt.length === 0) {
      return 0;
    }
    const names: string[] = txt.split('\n');
    let n: number = 0;
    for (let i = 0; i < names.length; i++) {
      const s: string = names[i].trim();
      // 只认纯文件名（和 clearCopiedModels 同一道防线）
      if (s.length === 0 || s.indexOf('/') >= 0) {
        continue;
      }
      if (this.exists(this.filesDir + '/persona/' + s)) {
        n++;
      }
    }
    return n;
  }

  /** 一个 .gguf 都没有时给出**具体**原因，不一句「暂无模型」糊过去 */
  private emptyReason(): string {
    const dir: string = this.modelsDirPath();
    if (dir.length === 0) {
      return '枚举不到 models/（授权可能已失效，或目录里没有 .gguf；可在首页重启重新授权，或检查目录是否有文件）';
    }
    try {
      const names: string[] = fileIo.listFileSync(dir);
      if (names.length === 0) {
        return 'models/ 目录是空的：放 .gguf 进去后点右上角「刷新」';
      }
      return 'models/ 里没有 .gguf（现有 ' + names.length + ' 个其它文件）';
    } catch (e) {
      const err = e as BusinessError;
      return '读不到 ' + dir + '（code=' + err.code + '，目录可能不存在或授权已失效）';
    }
  }

  // ==========================================================================
  // 动作
  // ==========================================================================

  /**
   * 切换模型：**只写 `persona/active.txt` + 设 pending 标记，然后返回**。
   *
   * 为什么不在这里复制 / 重载：llama context 归 Index 管（free/load 顺序、warm 快照、
   * 状态条都在 loadPersona 里）。从二级页面跨页去动它，等于把首页的加载时序抄一份，
   * 两边迟早不一致。这里只持久化「用户想要哪个」，复制与重载交给首页下一次 loadPersona。
   */
  private switchModel(m: ModelItem): void {
    if (m.name === this.activeName) {
      this.note = '这已经是当前模型';
      return;
    }
    if (m.size === 0) {
      this.note = m.name + ' 是空文件，无法加载';
      return;
    }
    try {
      fileIo.mkdirSync(this.filesDir + '/persona', true);
    } catch (e) { /* 已存在 */ }
    const activePath: string = this.filesDir + '/persona/active.txt';
    try {
      const f = fileIo.openSync(activePath,
        fileIo.OpenMode.CREATE | fileIo.OpenMode.WRITE_ONLY | fileIo.OpenMode.TRUNC);
      try {
        // 只写文件名（不含路径）：Index.findPersonaModel 会自己拼 `filesDir/persona/`。
        // writeSync(string) 按 UTF-8 落盘，不产生 BOM、不加换行。
        fileIo.writeSync(f.fd, m.name);
      } finally {
        fileIo.closeSync(f);
      }
    } catch (e) {
      // 写失败 = 用户的选择没保存住，必须说出来，不能装作成功
      const err = e as BusinessError;
      this.note = '写入 active.txt 失败：' + err.message;
      promptAction.showToast({ message: '切换失败，详见页面提示', duration: 2500 });
      return;
    }
    this.activeName = m.name;
    // 首页 onPageShow 读这个标记 → loadPersona()（链路已实现，本页不重复）
    AppStorage.setOrCreate('pendingPersonaModel', m.name);
    const tip: string = m.copiedSame
      ? '已切换，返回首页后重载（约 10~15 秒）'
      : '已切换，返回首页后开始复制' + (m.size > 0 ? '（' + m.sizeText + '，约 20~60 秒）' : '');
    promptAction.showToast({ message: tip, duration: 2800 });
    router.back();
  }

  /**
   * 清理沙箱里「从资源目录复制来的」模型（腾几 GB 空间时用）。
   *
   * 二次点击确认：这个动作会删掉几 GB，不能一戳就执行。
   * **正在使用的那一份不会被删**（CardManager.clearCopiedModels 会按 active.txt 跳过，
   * 并把名字留在 stamp 里），所以不会出现「清完下次启动要重拷 2 GB」的情况。
   */
  private clearCopied(): void {
    const mgr: CardManager | null = this.cards;
    if (mgr === null) {
      return;
    }
    if (!this.confirmClear) {
      this.confirmClear = true;
      this.note = '再点一次「确认清理」：删掉沙箱里的复制副本（正在使用的那份会保留）';
      return;
    }
    this.confirmClear = false;
    const msg: string = mgr.clearCopiedModels();
    // refresh 会重算「已复制/副本大小」，结果文案必须放在它之后写，否则被空目录原因盖掉
    this.refresh();
    this.note = msg;
  }

  /**
   * 手动重扫。
   *
   * 必须有反馈：用户先用 hdc 推完文件再来点「刷新」，如果界面没动静，会以为功能坏了。
   * 有模型 → 「已刷新：找到 N 个」留在 NoteLine 当状态；
   * 没有模型 → refresh 里已经写好具体原因（目录空 / 目录不存在 / 授权失效），保留它。
   */
  private reload(): void {
    this.confirmClear = false;
    this.resolveRoot();
    this.refresh();
    if (this.rootMissing) {
      this.note = '';
      return;
    }
    if (this.models.length > 0) {
      this.note = '已刷新：找到 ' + this.models.length + ' 个 .gguf';
    }
  }

  // ---- 纯计算（build 里不碰文件） ----

  private findModel(name: string): ModelItem | null {
    for (let i = 0; i < this.models.length; i++) {
      if (this.models[i].name === name) {
        return this.models[i];
      }
    }
    return null;
  }

  private currentLine(): string {
    if (this.activeName.length === 0) {
      return '当前：未选择（首页启动时会自动挑一个）';
    }
    const hit: ModelItem | null = this.findModel(this.activeName);
    if (hit !== null) {
      return '当前：' + hit.name + '（' + hit.sizeText + '）';
    }
    // active.txt 指向的文件不在资源目录里（可能是用户直接推进沙箱的模型）——如实说明
    return '当前：' + this.activeName + '（不在资源目录里）';
  }

  /** 每行第三行：本地副本状态 + 切换大概要多久 */
  private copyState(m: ModelItem): string {
    if (m.name === this.activeName) {
      return '当前使用中';
    }
    if (m.copiedSame) {
      return '本地已有副本 · 切换只重载（约 10~15 秒）';
    }
    if (m.copied) {
      return '本地副本与源大小不一致 · 切换会重新复制';
    }
    if (m.size > 0) {
      return '未复制 · 首次切换需复制 ' + m.sizeText + '（约 20~60 秒）';
    }
    return '未复制 · 首次切换会复制（大小未知）';
  }

  private copyColor(m: ModelItem): string {
    if (m.name === this.activeName) {
      return Skin.textSub;
    }
    if (m.copiedSame) {
      return Skin.accent;
    }
    return m.copied ? Skin.warn : Skin.textFaint;
  }

  /** 字节 → 人类可读体积（与 PersonaEdit 同一套文案；MB 只用于残片） */
  private fmtSize(bytes: number): string {
    if (bytes >= 1073741824) {
      return (bytes / 1073741824).toFixed(2) + ' GB';
    }
    return (bytes / 1048576).toFixed(0) + ' MB';
  }

  /**
   * 按文件名给一句说明（抄自 PersonaEdit.describeModel）。
   * 为什么不解析 gguf 元数据：为一句提示读 2 GB 文件的 header 不值得；文件名是我们自己起的。
   */
  private describeModel(name: string): string {
    const n: string = name.toLowerCase();
    if (n.indexOf('3.5') >= 0 && n.indexOf('4b') >= 0) {
      return '人情味好 · 格式稳（推荐）';
    }
    if (n.indexOf('3.5') >= 0) {
      return '人情味最好 · 偶尔把中文说成日语';
    }
    if (n.indexOf('4b') >= 0) {
      return '格式最稳 · 语气偏套路';
    }
    if (n.indexOf('2b') >= 0) {
      return '最快 · 偶尔把中文说成日语';
    }
    return '';
  }

  /** 角标（推荐 / 保底）；与说明文案分开，改动互不牵连 */
  private badgeFor(name: string): string {
    const n: string = name.toLowerCase();
    if (n.indexOf('3.5') >= 0 && n.indexOf('4b') >= 0) {
      return '推荐';
    }
    if (n.indexOf('4b') >= 0) {
      return '保底';
    }
    return '';
  }

  // ==========================================================================
  // UI
  // ==========================================================================

  build() {
    Column() {
      this.TopBar()

      // 反馈行固定在顶栏下方：滚动列表时也能看到「复制/切换/清理」的结果
      if (this.note.length > 0) {
        this.NoteLine()
      }

      Scroll() {
        Column() {
          if (this.rootMissing) {
            this.RootMissing()
          } else {
            this.RootMeta()
            this.CurrentBlock()

            if (this.models.length === 0) {
              this.EmptyState()
            } else {
              this.ModelList()
            }

            // 只有确实有「从资源目录复制来的」副本时才显示这一块；
            // 没有就整块不出现（不显示「0 个」+ 一个点了没用的清理按钮）
            if (this.copiedCount > 0) {
              this.CopiedBlock()
            }
            this.FooterHint()
          }
        }
        .width('100%')
        .alignItems(HorizontalAlign.Start)
        // ★ 内容顶部对齐（Scroll 默认可能垂直居中）
        .justifyContent(FlexAlign.Start)
        // ★ 页面级左右留白放在这一层（父容器 padding），不放子组件身上
        .padding({ left: Skin.sidePad, right: Skin.sidePad, top: 2, bottom: 32 })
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
  }

  /** 顶栏：返回 + 标题 + 刷新（用户可能刚用 hdc 推完文件，需要一个手动重扫） */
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

      Text('选择人格模型')
        .fontSize(17)
        .fontWeight(FontWeight.Medium)
        .fontColor(Skin.textMain)
        .margin({ left: 12 })
        .layoutWeight(1)

      Text('刷新')
        .fontSize(12)
        .fontColor(Skin.accent)
        .padding({ left: 10, right: 4, top: 8, bottom: 8 })
        .onClick(() => {
          this.reload();
        })
    }
    .width('100%')
    .padding({ left: Skin.sidePad, right: Skin.sidePad, top: 12, bottom: 8 })
  }

  /** 固定反馈行（只显示最近一次操作的结果，不抢列表空间） */
  @Builder
  NoteLine() {
    Text(this.note)
      .fontSize(11)
      .fontColor(Skin.warn)
      .width('100%')
      .maxLines(3)
      .textOverflow({ overflow: TextOverflow.Ellipsis })
      .padding({ left: Skin.sidePad, right: Skin.sidePad, top: 2, bottom: 6 })
  }

  /**
   * 资源目录没解析到时的**整页空状态**（不是一行灰字）。
   *
   * 三种情况会走到这里：用户第一次启动时拒绝了目录授权、root_dir.txt/download_dir.txt
   * 都被手工删了、换了包名导致旧目录不存在。给出可执行的下一步，不让人在空列表里猜。
   */
  @Builder
  RootMissing() {
    Column() {
      Stack() {
        Text('目录')
          .fontSize(13)
          .fontColor(Skin.textFaint)
      }
      .width(56)
      .height(56)
      .alignContent(Alignment.Center)
      .backgroundColor(Skin.panel)
      .borderRadius(18)

      Text('还没有设置资源目录')
        .fontSize(14)
        .fontWeight(FontWeight.Medium)
        .fontColor(Skin.textMain)
        .margin({ top: 14 })

      Text('角色卡和模型从这里读取。设置一次就行，之后 App 自动发现新文件。')
        .fontSize(11)
        .fontColor(Skin.textDim)
        .textAlign(TextAlign.Center)
        .maxLines(3)
        .margin({ top: 6 })
        .padding({ left: 12, right: 12 })

      Text('首次需要资源目录时，App 会弹出系统「保存到下载」授权，自动创建 '
        + AppPaths.downloadFolderLabel() + '/{cards,live2d,models,mods}；'
        + '也可以回「角色卡」页 → 高级设置 → 重新获取目录。')
        .fontSize(10)
        .fontColor(Skin.textFaint)
        .textAlign(TextAlign.Center)
        .maxLines(4)
        .margin({ top: 10 })
        .padding({ left: 6, right: 6 })

      Text('去设置')
        .fontSize(13)
        .fontColor(Skin.onAccent)
        .backgroundColor(Skin.accent)
        .borderRadius(10)
        .padding({ left: 22, right: 22, top: 10, bottom: 10 })
        .margin({ top: 16 })
        .onClick(() => {
          // 用 replaceUrl 而不是 pushUrl：避免「Cards → 本页 → Cards」叠出两层 Cards，
          // 从新 Cards 返回时又落回本页。
          router.replaceUrl({ url: 'pages/Cards' });
        })
    }
    .width('100%')
    .alignItems(HorizontalAlign.Center)
    .padding({ top: 48, bottom: 32 })
  }

  /** 资源目录一行：目录名 + 模型数量（排查「为什么列表是空的」时先看这里） */
  @Builder
  RootMeta() {
    Row() {
      Text('资源目录')
        .fontSize(10)
        .fontColor(Skin.textFaint)
      Text(this.rootLabel.length > 0 ? this.rootLabel : '（未解析到）')
        .fontSize(10)
        .fontColor(Skin.textSub)
        .maxLines(1)
        .textOverflow({ overflow: TextOverflow.Ellipsis })
        .layoutWeight(1)
        .margin({ left: 6 })
      Text(this.models.length + ' 个 .gguf')
        .fontSize(10)
        .fontColor(Skin.textFaint)
        .margin({ left: 8 })
    }
    .width('100%')
    .alignItems(VerticalAlign.Center)
    .padding({ top: 2, bottom: 10 })
  }

  /** 「当前：xxx（2.27 GB）」+ 使用中角标 */
  @Builder
  CurrentBlock() {
    Row() {
      Column() {
        Text(this.currentLine())
          .fontSize(12)
          .fontColor(Skin.textSub)
          .maxLines(2)
          .textOverflow({ overflow: TextOverflow.Ellipsis })
          .width('100%')

        if (this.models.length > 0) {
          Text('点一行切换；返回首页后生效')
            .fontSize(9)
            .fontColor(Skin.textFaint)
            .width('100%')
            .margin({ top: 2 })
        }
      }
      .alignItems(HorizontalAlign.Start)
      .layoutWeight(1)

      if (this.activeName.length > 0) {
        Text('使用中')
          .fontSize(9)
          .fontColor(Skin.onAccent)
          .backgroundColor(Skin.accent)
          .borderRadius(Skin.rPill)
          .padding({ left: 6, right: 6, top: 3, bottom: 3 })
          .margin({ left: 8 })
      }
    }
    .width('100%')
    .alignItems(VerticalAlign.Center)
    .padding({ left: 14, right: 14, top: 12, bottom: 12 })
    .backgroundColor(Skin.panel)
    .borderRadius(Skin.rCard)
    .margin({ bottom: 10 })
  }

  @Builder
  ModelList() {
    Column({ space: 8 }) {
      ForEach(this.models, (m: ModelItem) => {
        this.ModelTile(m)
      },
        // key 带上「是否当前 / 副本状态」：选中或复制状态变化时强制重建这一行，
        // 不依赖列表 diff 去猜哪个 Text 该换颜色（PersonaEdit 里踩过同样的坑）
        (m: ModelItem) => m.name + '|' + this.activeName + '|'
          + (m.copiedSame ? 'c' : (m.copied ? 'p' : 'n')))
    }
    .width('100%')
  }

  /**
   * 一个模型。
   *
   * 三行信息（从强到弱）：文件名 + 体积 / 说明 + 角标 / 本地副本状态。
   * 当前模型三重标记（● + 左侧 3vp 主色条 + 深绿底），和角色卡页的「使用中」是同一套语言。
   */
  @Builder
  ModelTile(m: ModelItem) {
    Row() {
      Column() {
        Row() {
          Text(m.name === this.activeName ? '●' : '○')
            .fontSize(12)
            .fontColor(m.name === this.activeName ? Skin.accent : Skin.textFaint)
            .width(16)

          Text(m.name)
            .fontSize(15)
            .fontWeight(FontWeight.Medium)
            .fontColor(Skin.textMain)
            .maxLines(1)
            .textOverflow({ overflow: TextOverflow.Ellipsis })
            .layoutWeight(1)

          Text(m.sizeText)
            .fontSize(11)
            .fontColor(Skin.textSub)
            .margin({ left: 8 })
        }
        .width('100%')
        .alignItems(VerticalAlign.Center)

        Row() {
          Text(m.desc.length > 0 ? m.desc : '（没有模型说明）')
            .fontSize(11)
            .fontColor(Skin.textDim)
            .maxLines(1)
            .textOverflow({ overflow: TextOverflow.Ellipsis })
            .layoutWeight(1)
            .margin({ left: 16 })

          if (m.badge.length > 0) {
            Text('（' + m.badge + '）')
              .fontSize(10)
              .fontColor(Skin.accent)
          }
        }
        .width('100%')
        .alignItems(VerticalAlign.Center)
        .margin({ top: 3 })

        Text(this.copyState(m))
          .fontSize(9)
          .fontColor(this.copyColor(m))
          .maxLines(1)
          .textOverflow({ overflow: TextOverflow.Ellipsis })
          .width('100%')
          .margin({ left: 16, top: 3 })
      }
      .alignItems(HorizontalAlign.Start)
      .layoutWeight(1)
    }
    .width('100%')
    .alignItems(VerticalAlign.Center)
    .padding({ left: 12, right: 12, top: 11, bottom: 11 })
    .backgroundColor(m.name === this.activeName ? Skin.panelActive : Skin.panel)
    .borderRadius(Skin.rCard)
    // 左侧强调条：非当前项也用底色填充（= 看不见），切换时文字不会横向跳
    .border({
      width: { left: 3 },
      color: { left: m.name === this.activeName ? Skin.accent : Skin.panel }
    })
    .onClick(() => {
      this.switchModel(m);
    })
  }

  /** 资源目录已设、但一个 .gguf 都没有 */
  @Builder
  EmptyState() {
    Column() {
      Text('还没有可用的人格模型')
        .fontSize(14)
        .fontWeight(FontWeight.Medium)
        .fontColor(Skin.textMain)

      Text('把 .gguf 放进资源目录的 models/，再点右上角「刷新」。')
        .fontSize(11)
        .fontColor(Skin.textDim)
        .textAlign(TextAlign.Center)
        .maxLines(2)
        .margin({ top: 6 })
    }
    .width('100%')
    .alignItems(HorizontalAlign.Center)
    .padding({ top: 28, bottom: 20 })
  }

  /**
   * 「已复制到本地：N 个（可清理）」+ 二次确认清理。
   *
   * 只有 N > 0 时 build 才会调它；N 是从 `.from_root_models.txt` 实数出来的，
   * 不是「persona/ 里 .gguf 的个数」—— 用户自己推进沙箱的模型不算、清理也不会删。
   */
  @Builder
  CopiedBlock() {
    Column() {
      Row() {
        Text('已复制到本地：' + this.copiedCount + ' 个')
          .fontSize(11)
          .fontColor(Skin.textSub)
          .layoutWeight(1)

        Text(this.confirmClear ? '确认清理？' : '清理')
          .fontSize(11)
          .fontColor(this.confirmClear ? Skin.danger : Skin.textSub)
          .backgroundColor(this.confirmClear ? Skin.panelSoft : Skin.line)
          .borderRadius(8)
          .padding({ left: 12, right: 12, top: 6, bottom: 6 })
          .onClick(() => {
            this.clearCopied();
          })
      }
      .width('100%')
      .alignItems(VerticalAlign.Center)

      if (this.confirmClear) {
        Text('再点一次确认：删掉沙箱里的复制副本（正在使用的那份会保留；其余下次切换时重新复制）')
          .fontSize(9)
          .fontColor(Skin.warn)
          .maxLines(3)
          .width('100%')
          .margin({ top: 6 })
      }
    }
    .width('100%')
    .alignItems(HorizontalAlign.Start)
    .padding({ top: 14, bottom: 4 })
  }

  /**
   * 页脚：把「切换要多久」说清楚。
   * 真正的复制不在本页发生（返回首页后 loadPersona 才做），所以这里不放假进度条，
   * 只给准确文案；首页状态条会显示「复制人格模型 N%」。
   */
  @Builder
  FooterHint() {
    Text('注意：切换模型需要复制到沙箱并重载（未复制约 20~60 秒；已复制的只重载约 10~15 秒）。复制期间请留在首页，别退出 App。')
      .fontSize(9)
      .fontColor(Skin.textFaint)
      .width('100%')
      .padding({ top: 12, bottom: 8 })
  }
}
