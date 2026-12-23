import { fileIo } from '@kit.CoreFileKit';
import { util } from '@kit.ArkTS';
import { router } from '@kit.ArkUI';
import { promptAction } from '@kit.ArkUI';
import { BusinessError } from '@kit.BasicServicesKit';
import { CardManager, CardInfo, ResourceDir } from '../services/CardManager';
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
  /** 当前卡的底色（与 Cards 的「使用中」卡同一套） */
  static readonly panelActive: string = AppColors.panelActive;
  static readonly line: string = AppColors.line;
  static readonly accent: string = AppColors.accent;
  static readonly accentDeep: string = AppColors.accentDeep;
  static readonly gold: string = AppColors.gold;
  static readonly warn: string = AppColors.warn;
  static readonly danger: string = AppColors.danger;
  static readonly onAccent: string = AppColors.onAccent;
  static readonly textMain: string = AppColors.textMain;
  static readonly textSub: string = AppColors.textSub;
  static readonly textDim: string = AppColors.textDim;
  static readonly textFaint: string = AppColors.textFaint;
  /** 卡片头像底：主色 18% / 金色 20%（与 Cards.ets 完全一致） */
  static readonly tintAccent: string = AppColors.tintAccent;
  static readonly tintGold: string = AppColors.tintGold;
  static readonly rCard: number = 16;
  static readonly rTile: number = 14;
  static readonly rPill: number = 5;
  static readonly btn: number = 36;
}

/** 卡片头像的「底 + 字」两色，由名字稳定散列得到（抄自 Cards.ets） */
interface CardTint {
  bg: string;
  fg: string;
}

/** 资源目录里的一个 `.lcard`，以及它和沙箱里那张卡的对账结果 */
interface CardItem {
  /** 文件名（含 .lcard）—— `.from_root.json` 的 name 字段就是它 */
  name: string;
  /** 原始字节数；-1 = 清单没写且 stat 也拿不到 */
  size: number;
  /** 格式化体积，如「118 MB」 */
  sizeText: string;
  /** 展示名：已导入用卡里 meta 的真名；未导入只能从文件名推 */
  label: string;
  /** 头像 1~2 个字 */
  initials: string;
  /** 沙箱里的卡 id（未导入/已删除 = 空串） */
  cardId: string;
  /** imported / updated / missing / removed（见本页 ST_* 常量） */
  state: string;
}

/**
 * `cards/.from_root.json` 的一条（CardManager 的内部 stamp，本页**只读不改**）。
 * 需要它是因为 CardManager 没有公开「文件名 → 沙箱 id」的映射，而本页必须做这个对账。
 */
interface StampLite {
  name?: string;
  /** 导入时 zip 的字节数；-1 = 当时也没拿到 */
  size?: number;
  /** install 最终落盘的目录名 */
  id?: string;
  /** 墓碑：用户在 App 里主动删过，同名同大小不再自动导入 */
  removed?: boolean;
}

/** 资源目录里枚举到的一个候选（只带名字和体积） */
interface CardRef {
  name: string;
  size: number;
}

/**
 * 角色卡库（二级页面）。
 *
 * 数据源是**资源目录**（`Download/com.livetts.app/cards/*.lcard`）。
 * 本页做三件事：
 *  1. 列出资源目录里的 .lcard，并和沙箱里已装的卡对账（已导入 / 有更新 / 未导入 / 已删除）；
 *  2. 点已导入的卡 → 写 `pendingCardId` 返回首页热切换（切卡链路已实现）；
 *  3. 点未导入的卡 / 底部「同步全部」→ `CardManager.syncPublicCards()`。
 *
 * 为什么单卡导入也走 syncPublicCards 而不是 install(uri)：
 * `install()` 是公开的，但它**不写 `.from_root.json` stamp**，下次 syncPublicCards 会把
 * 同一个 zip 再装一遍（变成 `<id>_1` 的重复卡）。syncPublicCards 只补新增/变化的、
 * 而且会自己打 stamp —— 所以这里统一走它（点一张 = 补齐 cards/ 下所有未导入的，
 * 已导入的一张都不会动）。
 */
@Entry
@Component
struct CardPicker {
  /** 已导入且 zip 大小没变 */
  static readonly ST_IMPORTED: string = 'imported';
  /** 资源目录里的 zip 换了（大小变了）→ 同步会重装 */
  static readonly ST_UPDATED: string = 'updated';
  /** 还没导入过（或沙箱里的副本没了） */
  static readonly ST_MISSING: string = 'missing';
  /** 用户在 App 内删过这张，且 zip 没变 → 同步不会复活 */
  static readonly ST_REMOVED: string = 'removed';

  private cards: CardManager | null = null;
  private filesDir: string = '';
  /** 资源目录引用：优先 root_dir.txt 的 URI；退回 download_dir.txt 的真实路径 */
  private rootRef: string = '';
  /** rootRef 对应的真实路径（URI 用 FileUri.path 转；拿不到 = 空串） */
  private rootPath: string = '';
  /** 给 UI 看的目录名（Download/com.livetts.app 或 com.livetts.app） */
  private rootLabel: string = '';

  @State items: CardItem[] = [];
  /** 当前激活卡的 id（`cards/active.txt`，与 Cards.ets / Index 同一数据源） */
  @State activeId: string = '';
  /** 固定的反馈行（刷新结果 / 同步进度 / 清空结果 / 空目录原因） */
  @State note: string = '';
  /** 资源目录没解析到 → 整页引导，而不是一屏空列表 */
  @State rootMissing: boolean = false;
  /** 同步 / 删除进行中（禁用按钮和整行点击，避免并发） */
  @State busy: boolean = false;
  /** 「清空已导入」二次确认 */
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
  // 资源目录定位（与 ModelPicker 同一套三级回退，两个页面各自一份小工具）
  // ==========================================================================

  /**
   * 定位资源目录，三级（与首页的 DOWNLOAD 专属目录机制对齐）：
   *  1. `filesDir/root_dir.txt`（`CardManager.getRootUri()`，首页首次授权时写入）；
   *  2. `filesDir/download_dir.txt`（Index.probeDownloadModeDir 写的**真实路径**）——
   *     兼容「root_dir.txt 写失败 / 从旧版本升级上来」；
   *  3. `Environment.getUserDownloadDir()/<bundleName>` —— 系统分配的应用专属目录。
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

  /** 读一个小的 UTF-8 文本（download_dir.txt / stamp）；读不到返回空串 */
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
      return util.TextDecoder.create('utf-8').decodeToString(new Uint8Array(buf)).trim();
    } catch (e) {
      return '';
    }
  }

  // ==========================================================================
  // 列表 + 对账
  // ==========================================================================

  /** 重扫资源目录、已装卡、当前激活卡（只读，不写任何文件） */
  private refresh(): void {
    const mgr: CardManager | null = this.cards;
    if (mgr === null) {
      return;
    }
    this.activeId = mgr.getActiveId();
    if (this.rootRef.length === 0) {
      this.items = [];
      return;
    }
    const refs: CardRef[] = this.scanCardRefs();
    if (refs.length === 0) {
      this.items = [];
      this.note = this.emptyReason();
      return;
    }
    const stamps: StampLite[] = this.readStamps();
    // listAll 只调一次：拿「id → 真名」和一个「这张卡确实装好了」的旁证
    const installed: CardInfo[] = mgr.listAll();
    const rows: CardItem[] = [];
    for (let i = 0; i < refs.length; i++) {
      const ref: CardRef = refs[i];
      let size: number = ref.size;
      if (size < 0) {
        size = this.sizeOfCard(ref.name);
      }
      rows.push(this.cardItem(ref.name, size, stamps, installed));
    }
    this.items = this.orderItems(rows);
  }

  /**
   * 列 `<root>/cards/*.lcard`：
   *  1. `ResourceDir.listCards`（内部先试 URI、再试 FileUri.path；手机 DOWNLOAD 目录走后者）；
   *  2. 返回空时按真实路径 `listFileSync` 兜底（同 ModelPicker）；
   *  3. 还空 → emptyReason 里写出具体原因。
   */
  private scanCardRefs(): CardRef[] {
    const out: CardRef[] = [];
    const pub = ResourceDir.listCards(this.rootRef);
    for (let i = 0; i < pub.length; i++) {
      const it = pub[i];
      const r: CardRef = { name: it.name, size: it.size };
      out.push(r);
    }
    if (out.length > 0) {
      return out;
    }
    const dir: string = this.cardsDirPath();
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
      if (!names[i].toLowerCase().endsWith('.lcard')) {
        continue;
      }
      const r2: CardRef = { name: names[i], size: -1 };
      out.push(r2);
    }
    return out;
  }

  private cardsDirPath(): string {
    if (this.rootPath.length > 0) {
      return this.rootPath + '/cards';
    }
    if (this.rootRef.length > 0 && !ResourceDir.isUri(this.rootRef)) {
      return this.rootRef + '/cards';
    }
    // 兜底：URI 转真实路径失败时按系统 Download 下的 App 专属目录试着读
    const envPath: string = AppPaths.defaultRootPath();
    return envPath.length > 0 ? envPath + '/cards' : '';
  }

  /** 源 .lcard 大小；拿不到返回 -1（不编造数字） */
  private sizeOfCard(name: string): number {
    const dir: string = this.cardsDirPath();
    if (dir.length === 0) {
      return -1;
    }
    try {
      return fileIo.statSync(dir + '/' + name).size;
    } catch (e) {
      return -1;
    }
  }

  /** 读 `cards/.from_root.json`（CardManager 内部 stamp 格式；坏了就当没导入过） */
  private readStamps(): StampLite[] {
    const txt: string = this.readSmallText(
      this.filesDir + '/cards/' + ResourceDir.CARD_STAMP_NAME);
    if (txt.length === 0) {
      return [];
    }
    try {
      return JSON.parse(txt) as StampLite[];
    } catch (e) {
      return [];
    }
  }

  private stampOf(stamps: StampLite[], name: string): StampLite | null {
    for (let i = 0; i < stamps.length; i++) {
      // StampLite.name 是可选字段（name?: string），要显式兜底成 string：
      // 三元 `x === undefined ? '' : x` 在 ArkTS 里仍被推成 string | undefined，
      // 用 ?? 才能收窄。
      const n: string = stamps[i].name ?? '';
      if (n === name) {
        return stamps[i];
      }
    }
    return null;
  }

  private findCard(all: CardInfo[], id: string): CardInfo | null {
    for (let i = 0; i < all.length; i++) {
      if (all[i].id === id) {
        return all[i];
      }
    }
    return null;
  }

  /**
   * 一个 .lcard 的对账结果。
   *
   * 判定顺序（每一步都对应同步逻辑里的一个分支，不能省）：
   *  1. stamp 有 id 且沙箱目录在 → 看大小：变了 = 有更新（同步会重装），没变 = 已导入；
   *     （stamp.removed 但目录还在，说明后来又被装回来了 → 按已导入，墓碑只影响自动同步）
   *  2. 目录不在 + 墓碑 + 大小没变 → 已删除（同步不会复活）；大小变了 → 未导入（同步会重装）；
   *  3. 其它 → 未导入。
   */
  private cardItem(name: string, size: number, stamps: StampLite[], installed: CardInfo[]): CardItem {
    const stamp: StampLite | null = this.stampOf(stamps, name);
    let state: string = CardPicker.ST_MISSING;
    let cardId: string = '';
    let label: string = this.labelOfFile(name);
    if (stamp !== null) {
      const id: string = stamp.id === undefined ? '' : stamp.id;
      const stampSize: number = stamp.size === undefined ? -1 : stamp.size;
      if (id.length > 0 && this.exists(this.filesDir + '/cards/' + id)) {
        cardId = id;
        const info: CardInfo | null = this.findCard(installed, id);
        if (info !== null && info.name.length > 0) {
          label = info.name;
        }
        if (stamp.removed !== true && size >= 0 && stampSize >= 0 && size !== stampSize) {
          state = CardPicker.ST_UPDATED;
        } else {
          state = CardPicker.ST_IMPORTED;
        }
      } else if (stamp.removed === true
        && (size < 0 || stampSize < 0 || size === stampSize)) {
        state = CardPicker.ST_REMOVED;
      } else {
        state = CardPicker.ST_MISSING;
      }
    }
    const item: CardItem = {
      name: name,
      size: size,
      sizeText: size > 0 ? this.fmtSize(size) : (size === 0 ? '空文件' : '大小未知'),
      label: label,
      initials: this.initialsOf(label),
      cardId: cardId,
      state: state
    };
    return item;
  }

  /** 已导入的排前面（可用的先看到），其余保持资源目录里的顺序 */
  private orderItems(rows: CardItem[]): CardItem[] {
    const usable: CardItem[] = [];
    const rest: CardItem[] = [];
    for (let i = 0; i < rows.length; i++) {
      const it: CardItem = rows[i];
      if (it.state === CardPicker.ST_IMPORTED || it.state === CardPicker.ST_UPDATED) {
        usable.push(it);
      } else {
        rest.push(it);
      }
    }
    const out: CardItem[] = [];
    for (let i = 0; i < usable.length; i++) {
      out.push(usable[i]);
    }
    for (let i = 0; i < rest.length; i++) {
      out.push(rest[i]);
    }
    return out;
  }

  /** 一个 .lcard 都没有时给出**具体**原因 */
  private emptyReason(): string {
    const dir: string = this.cardsDirPath();
    if (dir.length === 0) {
      return '枚举不到 cards/（授权可能已失效，或目录里没有 .lcard；可在首页重启重新授权，或检查目录是否有文件）';
    }
    try {
      const names: string[] = fileIo.listFileSync(dir);
      if (names.length === 0) {
        return 'cards/ 目录是空的：放 .lcard 进去后点右上角「刷新」';
      }
      return 'cards/ 里没有 .lcard（现有 ' + names.length + ' 个其它文件）';
    } catch (e) {
      const err = e as BusinessError;
      return '读不到 ' + dir + '（code=' + err.code + '，目录可能不存在或授权已失效）';
    }
  }

  // ==========================================================================
  // 动作
  // ==========================================================================

  /** 行点击：已导入 = 切卡；未导入/有更新 = 同步；已删除 = 说明为什么同步不复活 */
  private onCardTap(it: CardItem): void {
    if (this.busy) {
      return;
    }
    if (it.state === CardPicker.ST_IMPORTED) {
      this.switchCard(it);
      return;
    }
    if (it.state === CardPicker.ST_MISSING || it.state === CardPicker.ST_UPDATED) {
      this.importAll();
      return;
    }
    this.note = '这张卡在 App 内被删过，同名同大小的文件不会被自动导入；'
      + '换一个新的 .lcard，或去「角色卡」页用右上角 ＋ 手动导入。';
  }

  /**
   * 切卡：只写 `pendingCardId` 然后返回。
   * 语音 / 外观 / 人格 / 台词库 / 持久化全在首页 CardSession.activate 里，这里不重复。
   */
  private switchCard(it: CardItem): void {
    if (it.cardId.length === 0) {
      return;
    }
    if (it.cardId === this.activeId) {
      this.note = '「' + it.label + '」正在使用中';
      return;
    }
    AppStorage.setOrCreate('pendingCardId', it.cardId);
    promptAction.showToast({ message: '正在切换到「' + it.label + '」…', duration: 1500 });
    router.back();
  }

  /**
   * 同步资源目录里的卡。
   *
   * 点一张未导入的卡和点「同步全部」是同一件事：`syncPublicCards` 只补新增/变化的，
   * 已导入且 zip 没变的一律跳过 —— 所以「只补你要的那张」和「补齐所有缺失」对它来说是
   * 同一个安全动作（而且它是唯一会写 stamp 的公开入口，见类注释）。
   */
  private async importAll(): Promise<void> {
    const mgr: CardManager | null = this.cards;
    if (mgr === null || this.busy) {
      return;
    }
    if (this.rootRef.length === 0) {
      this.note = '找不到资源目录：请回「角色卡」页 → 高级设置 → 重新获取目录（目标 '
        + AppPaths.downloadFolderLabel() + '）';
      return;
    }
    this.busy = true;
    this.confirmClear = false;
    this.note = '同步 cards/ 中…（只补新增/变化的卡，已导入的不动）';
    try {
      const msg: string = await mgr.syncPublicCards((s: string) => {
        // CardManager 的 Progress 文案：'导入 xxx.lcard…' / 'xxx.lcard 42%'
        this.note = s;
      }, () => false, this.rootRef);
      this.refresh();
      // refresh 可能写空目录原因；同步结果必须最后写
      this.note = this.humanSyncResult(msg);
    } catch (e) {
      const err = e as BusinessError;
      this.note = '同步失败 code=' + err.code + ' ' + err.message;
    } finally {
      this.busy = false;
    }
  }

  /** 把 CardManager 的英文结果行翻成一句人话（数字原样保留） */
  private humanSyncResult(msg: string): string {
    let s: string = msg;
    s = s.replace('syncPublicCards: copied ', '同步完成：新增 ');
    s = s.replace(', skipped ', '，跳过 ');
    s = s.replace(', failed ', '，失败 ');
    // 2026-12-17：多张失败时列出每张卡名 + 原因（CardManager 最多列 SYNC_FAILURE_MAX 条，其余折叠）；
    // note 里一条失败一行，避免后面的「角色语言不一致：…」等具体原因被折叠掉。
    s = s.replace(/；失败详情（/g, '\n失败详情（');
    s = s.replace(/ \| /g, '\n');
    s = s.replace(/；其余 /g, '\n其余 ');
    return s;
  }

  /**
   * 清空「从资源目录导入的」卡（只删 App 内副本，源 .lcard 一个字节都不动）。
   *
   * 两个必须说清楚的点：
   *  - `CardManager.remove()` 会打墓碑（removed=true）：删除后同名同大小的 zip
   *    **不会被自动重新导入**（换文件后才会）。这是现有机制，本页不改它。
   *  - 正在使用的那张跳过：删掉它会让首页当前卡没有文件可读。
   */
  private clearImported(): void {
    const mgr: CardManager | null = this.cards;
    if (mgr === null || this.busy) {
      return;
    }
    if (!this.confirmClear) {
      this.confirmClear = true;
      this.note = '再点一次「确认清空」：删除 App 内副本（源 .lcard 保留），正在使用的卡跳过；'
        + '删除后同名同大小的 zip 不会被自动重新导入。';
      return;
    }
    this.confirmClear = false;
    this.busy = true;
    const before: number = this.importedCount();
    let skippedActive: boolean = false;
    const failMsgs: string[] = [];
    let failTotal: number = 0;
    for (let i = 0; i < this.items.length; i++) {
      const it: CardItem = this.items[i];
      if (it.state !== CardPicker.ST_IMPORTED && it.state !== CardPicker.ST_UPDATED) {
        continue;
      }
      if (it.cardId.length === 0) {
        continue;
      }
      if (it.cardId === this.activeId) {
        skippedActive = true;
        continue;
      }
      // remove() 成功返回「已删除 App 内副本…」、失败返回「删除失败: …」/「卡不存在」。
      // 数量以刷新后为准，但失败原因必须留一句（否则用户看到的只有「没有删除任何卡」）。
      const r: string = mgr.remove(it.cardId);
      if (r.indexOf('删除失败') >= 0 || r.indexOf('卡不存在') >= 0) {
        failTotal++;
        if (failMsgs.length < CardManager.SYNC_FAILURE_MAX) {
          failMsgs.push(it.name + '：' + r);
        }
      }
    }
    this.refresh();
    this.busy = false;
    const removed: number = before - this.importedCount();
    const head: string = removed > 0
      ? '已删除 ' + removed + ' 张 App 内副本（源文件保留）'
      : '没有删除任何卡';
    let failTail: string = '';
    if (failTotal > 0) {
      failTail = '；失败详情（' + failMsgs.length + '/' + failTotal + '）：' + failMsgs.join(' | ');
      if (failTotal > failMsgs.length) {
        failTail += '；其余 ' + (failTotal - failMsgs.length) + ' 张未列出';
      }
    }
    this.note = head + (skippedActive ? '；正在使用的卡已跳过' : '')
      + failTail
      + '。同名同大小的 .lcard 之后不会被自动重新导入。';
  }

  /** 手动重扫 + 反馈（点了不能没反应） */
  private reload(): void {
    this.confirmClear = false;
    this.resolveRoot();
    this.refresh();
    if (this.rootMissing) {
      this.note = '';
      return;
    }
    if (this.items.length > 0) {
      this.note = '已刷新：找到 ' + this.items.length + ' 张 .lcard（已装入 '
        + this.importedCount() + ' 张）';
    }
  }

  // ---- 纯计算（build 里不碰文件） ----

  private importedCount(): number {
    let n: number = 0;
    for (let i = 0; i < this.items.length; i++) {
      const s: string = this.items[i].state;
      if (s === CardPicker.ST_IMPORTED || s === CardPicker.ST_UPDATED) {
        n++;
      }
    }
    return n;
  }

  private stateIcon(it: CardItem): string {
    if (it.state === CardPicker.ST_IMPORTED) {
      return '✓';
    }
    if (it.state === CardPicker.ST_UPDATED) {
      return '↑';
    }
    if (it.state === CardPicker.ST_REMOVED) {
      return '×';
    }
    return '○';
  }

  private stateText(it: CardItem): string {
    if (it.state === CardPicker.ST_IMPORTED) {
      return '已导入（可直接使用）';
    }
    if (it.state === CardPicker.ST_UPDATED) {
      return '资源目录的文件已更新（点一下重新导入）';
    }
    if (it.state === CardPicker.ST_REMOVED) {
      return '已从 App 内删除（同名同大小不会再自动导入）';
    }
    return '未导入（点一下导入）';
  }

  private stateColor(it: CardItem): string {
    if (it.state === CardPicker.ST_IMPORTED) {
      return Skin.accent;
    }
    if (it.state === CardPicker.ST_UPDATED) {
      return Skin.warn;
    }
    if (it.state === CardPicker.ST_REMOVED) {
      return Skin.danger;
    }
    return Skin.textDim;
  }

  /**
   * 头像里的字：中日文取 1 个字，拉丁字母/数字取 2 个（HK416 → HK）。抄自 Cards.ets。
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
   * 头像配色：按名字稳定散列到 3 套（抄自 Cards.ets.tintOf）。
   * 同一张卡每次进来必须同一个颜色 —— 色块是身份锚点，散列只影响显示、不落盘。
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

  /** 未导入时只能从文件名推展示名：xya_v2.lcard → xya；hk416_v2 → hk416 */
  private labelOfFile(name: string): string {
    let base: string = name;
    const dot: number = name.toLowerCase().lastIndexOf('.lcard');
    if (dot > 0) {
      base = name.substring(0, dot);
    }
    // 去掉版本后缀，再把下划线/连字符换成空格
    base = base.replace(/[_-]?v[0-9]+$/i, '');
    base = base.replace(/[_-]+/g, ' ').trim();
    return base.length > 0 ? base : name;
  }

  /** 字节 → 人类可读体积（与 PersonaEdit 同一套文案；.lcard 基本都在 MB 级） */
  private fmtSize(bytes: number): string {
    if (bytes >= 1073741824) {
      return (bytes / 1073741824).toFixed(2) + ' GB';
    }
    return (bytes / 1048576).toFixed(0) + ' MB';
  }

  // ==========================================================================
  // UI
  // ==========================================================================

  build() {
    Column() {
      this.TopBar()

      // 反馈行固定在顶栏下方：同步进度 / 刷新结果 / 清空结果都看得到
      if (this.note.length > 0) {
        this.NoteLine()
      }

      Scroll() {
        Column() {
          if (this.rootMissing) {
            this.RootMissing()
          } else {
            this.RootMeta()
            this.HintLine()

            if (this.items.length === 0) {
              this.EmptyState()
            } else {
              this.CardList()
            }

            this.FooterHint()
          }
        }
        .width('100%')
        .alignItems(HorizontalAlign.Start)
        // ★ 内容顶部对齐（Scroll 默认可能垂直居中）
        .justifyContent(FlexAlign.Start)
        // ★ 页面级左右留白放在这一层（父容器 padding），不放子组件身上
        .padding({ left: Skin.sidePad, right: Skin.sidePad, top: 2, bottom: 24 })
      }
      .width('100%')
      .layoutWeight(1)
      .scrollBar(BarState.Off)
      .edgeEffect(EdgeEffect.Spring)
      .align(Alignment.Top)

      // 底部操作栏只在有资源目录时出现（没有目录时这两个按钮没有意义）
      if (!this.rootMissing) {
        this.BottomBar()
      }
    }
    .width('100%')
    .height('100%')
    .backgroundColor(Skin.bg)
  }

  /** 顶栏：返回 + 标题 + 刷新（hdc 推完文件后手动重扫） */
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

      Text('选择角色卡')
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

  /** 固定反馈行（同步进度也走这里，按钮在底部也看得到） */
  @Builder
  NoteLine() {
    Text(this.note)
      .fontSize(11)
      .fontColor(Skin.warn)
      .width('100%')
      .maxLines(8)
      .textOverflow({ overflow: TextOverflow.Ellipsis })
      .padding({ left: Skin.sidePad, right: Skin.sidePad, top: 2, bottom: 6 })
  }

  /** 资源目录没解析到时的整页空状态 */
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
          // replaceUrl：避免「Cards → 本页 → Cards」叠两层 Cards
          router.replaceUrl({ url: 'pages/Cards' });
        })
    }
    .width('100%')
    .alignItems(HorizontalAlign.Center)
    .padding({ top: 48, bottom: 32 })
  }

  /** 资源目录一行：目录名 + 总数/已导入数 */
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
      Text('共 ' + this.items.length + ' 张 · 已装入 ' + this.importedCount() + ' 张')
        .fontSize(10)
        .fontColor(Skin.textFaint)
        .margin({ left: 8 })
    }
    .width('100%')
    .alignItems(VerticalAlign.Center)
    .padding({ top: 2, bottom: 6 })
  }

  /** 说清楚「点一下会发生什么」（点未导入的会顺带补齐别的，必须提前讲） */
  @Builder
  HintLine() {
    Text('点已导入的卡直接切换；点未导入的卡会补齐 cards/ 下所有未导入的卡（已导入的不受影响）。')
      .fontSize(9)
      .fontColor(Skin.textFaint)
      .width('100%')
      .maxLines(2)
      .padding({ bottom: 10 })
  }

  @Builder
  CardList() {
    Column({ space: 8 }) {
      ForEach(this.items, (it: CardItem) => {
        this.CardTile(it)
      },
        // key 带上状态和使用中：同步/切换后强制重建对应行
        (it: CardItem) => it.name + '|' + it.state + '|' + this.activeId)
    }
    .width('100%')
  }

  /**
   * 一张资源目录里的卡。
   *
   * 信息层级：色块头像 → 展示名 → 体积 → 文件名 → 对账状态。
   * 交互：整行点击（已导入切卡 / 未导入同步 / 已删除说明原因）；
   * 右侧「导入」只是视觉提示，点击由整行兜住（不放第二套 onClick，避免嵌套点击）。
   */
  @Builder
  CardTile(it: CardItem) {
    Row() {
      Stack() {
        Text(it.initials)
          .fontSize(17)
          .fontWeight(FontWeight.Medium)
          .fontColor(this.tintOf(it.label).fg)
          .maxLines(1)
      }
      .width(46)
      .height(46)
      .alignContent(Alignment.Center)
      .backgroundColor(this.tintOf(it.label).bg)
      .borderRadius(Skin.rTile)

      Column() {
        Row() {
          Text(it.label)
            .fontSize(15)
            .fontWeight(FontWeight.Medium)
            .fontColor(Skin.textMain)
            .maxLines(1)
            .textOverflow({ overflow: TextOverflow.Ellipsis })
            .layoutWeight(1)

          if (it.cardId.length > 0 && it.cardId === this.activeId) {
            Text('使用中')
              .fontSize(9)
              .fontColor(Skin.onAccent)
              .backgroundColor(Skin.accent)
              .borderRadius(Skin.rPill)
              .padding({ left: 5, right: 5, top: 2, bottom: 2 })
              .margin({ left: 6 })
          }

          Text(it.sizeText)
            .fontSize(11)
            .fontColor(Skin.textSub)
            .margin({ left: 8 })
        }
        .width('100%')
        .alignItems(VerticalAlign.Center)

        Text(it.name)
          .fontSize(10)
          .fontColor(Skin.textFaint)
          .maxLines(1)
          .textOverflow({ overflow: TextOverflow.Ellipsis })
          .width('100%')
          .margin({ top: 3 })

        Text(this.stateIcon(it) + ' ' + this.stateText(it))
          .fontSize(10)
          .fontColor(this.stateColor(it))
          .maxLines(2)
          .textOverflow({ overflow: TextOverflow.Ellipsis })
          .width('100%')
          .margin({ top: 3 })
      }
      .alignItems(HorizontalAlign.Start)
      .layoutWeight(1)
      .margin({ left: 12 })

      if (it.state === CardPicker.ST_IMPORTED) {
        Text('›')
          .fontSize(16)
          .fontColor(Skin.textFaint)
          .margin({ left: 6 })
      } else if (it.state === CardPicker.ST_MISSING || it.state === CardPicker.ST_UPDATED) {
        Text('导入')
          .fontSize(11)
          .fontColor(Skin.accent)
          .backgroundColor(Skin.panelSoft)
          .borderRadius(8)
          .padding({ left: 10, right: 10, top: 6, bottom: 6 })
          .margin({ left: 8 })
      }
    }
    .width('100%')
    .alignItems(VerticalAlign.Center)
    .padding({ left: 13, right: 11, top: 12, bottom: 12 })
    .backgroundColor(it.cardId.length > 0 && it.cardId === this.activeId
      ? Skin.panelActive : Skin.panel)
    .borderRadius(Skin.rCard)
    // 左侧强调条：非当前项也用底色填充（= 看不见），切换时文字不会横向跳
    .border({
      width: { left: 3 },
      color: { left: it.cardId.length > 0 && it.cardId === this.activeId
        ? Skin.accent : Skin.panel }
    })
    .onClick(() => {
      this.onCardTap(it);
    })
  }

  /** 资源目录已设、但一张 .lcard 都没有 */
  @Builder
  EmptyState() {
    Column() {
      Text('cards/ 里还没有 .lcard')
        .fontSize(14)
        .fontWeight(FontWeight.Medium)
        .fontColor(Skin.textMain)

      Text('把 .lcard 放进资源目录的 cards/，点右上角「刷新」；也可以在「角色卡」页用右上角 ＋ 手动导入 .zip。')
        .fontSize(11)
        .fontColor(Skin.textDim)
        .textAlign(TextAlign.Center)
        .maxLines(3)
        .margin({ top: 6 })
        .padding({ left: 16, right: 16 })
    }
    .width('100%')
    .alignItems(HorizontalAlign.Center)
    .padding({ top: 32, bottom: 24 })
  }

  /** 底部操作栏：同步全部 / 清空已导入（二次确认） */
  @Builder
  BottomBar() {
    Row({ space: 10 }) {
      Button(this.busy ? '同步中…' : '同步全部')
        .fontSize(13)
        .height(40)
        .layoutWeight(1)
        .fontColor(Skin.onAccent)
        .backgroundColor(Skin.accent)
        .opacity(this.busy ? 0.45 : 1)
        .enabled(!this.busy)
        .onClick(() => {
          this.importAll();
        })

      Button(this.confirmClear ? '确认清空？' : '清空已导入')
        .fontSize(13)
        .height(40)
        .layoutWeight(1)
        .fontColor(this.confirmClear ? Skin.onAccent : Skin.danger)
        .backgroundColor(this.confirmClear ? Skin.danger : Skin.panelSoft)
        // 一张都没装入时按钮不可点：避免「点了没反应」的死按钮
        .opacity(this.busy || this.importedCount() === 0 ? 0.45 : 1)
        .enabled(!this.busy && this.importedCount() > 0)
        .onClick(() => {
          this.clearImported();
        })
    }
    .width('100%')
    .padding({ left: Skin.sidePad, right: Skin.sidePad, top: 10, bottom: 16 })
  }

  /** 页脚：说清「导入 = 复制进沙箱」，源文件永远不动 */
  @Builder
  FooterHint() {
    Text('导入 = 把 .lcard 解压到 App 沙箱；源文件一直留在资源目录，删卡不会删源。')
      .fontSize(9)
      .fontColor(Skin.textFaint)
      .width('100%')
      .padding({ top: 14, bottom: 8 })
  }
}
