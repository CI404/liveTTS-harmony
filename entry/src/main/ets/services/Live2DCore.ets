import { fileIo } from '@kit.CoreFileKit';
import { resourceManager } from '@kit.LocalizationKit';
import { InferenceMode } from './InferenceMode';
import { ResourceDir } from './CardManager';
import { AppPaths } from './AppPaths';

/** Core 来源 id（与 LOAD_ORDER 对应） */
export const CORE_SOURCE_RAW: string = 'rawfile';
export const CORE_SOURCE_MODS: string = 'mods';
export const CORE_SOURCE_NONE: string = 'none';

/**
 * 选中的 Core 描述（一个纯数据对象，UI 与加载链共用）。
 */
export class CorePick {
  /** rawfile | mods | none */
  source: string = CORE_SOURCE_NONE;
  /** 实际命中的文件名（live2dcubismcore.r5.min.js / live2dcubismcore.min.js） */
  file: string = '';
  /** rawfile 相对路径（例如 web/lib/live2dcubismcore.r5.min.js） */
  rawPath: string = '';
  /** 给宿主页的 script 相对 URL（例如 ./lib/live2dcubismcore.r5.min.js） */
  url: string = '';
  /** mods/ 下文件的 URI/路径（真实读取源） */
  ref: string = '';
  /** 命中说明（日志/排障用） */
  note: string = '';

  available(): boolean {
    return this.source !== CORE_SOURCE_NONE;
  }

  /** UI 显示名：内置 / 来自 mods / 未安装 */
  label(): string {
    if (this.source === CORE_SOURCE_RAW) {
      return Live2DCore.STATUS_RAW;
    }
    if (this.source === CORE_SOURCE_MODS) {
      return Live2DCore.STATUS_MODS;
    }
    return Live2DCore.STATUS_NONE;
  }

  /** 「Live2D Core：内置 / 来自 mods / 未安装」整行 */
  statusLine(): string {
    return 'Live2D Core：' + this.label();
  }

  /** 一行来源说明（放在状态/日志里） */
  detail(): string {
    if (this.source === CORE_SOURCE_RAW) {
      return 'rawfile/' + this.rawPath;
    }
    if (this.source === CORE_SOURCE_MODS) {
      return ResourceDir.displayName(this.ref);
    }
    return 'rawfile 内置与 mods/ 都没有找到 live2dcubismcore.r5.min.js';
  }
}

/**
 * Live2D Cubism Core 查找（唯一真源）。
 *
 * 最终口径 v2（docs/DESIGN_ONBOARDING_CARD_V3.md）：
 *   - cloud flavor（GitHub / 联网版）：构建时内置 `rawfile/web/lib/live2dcubismcore.r5.min.js`；
 *   - local flavor（商店版）：**不内置 Core**；只有开发者模式开启后，才从
 *     `Download/com.livetts.app/mods/` 加载用户手动放入的 Core；
 *   - 加载顺序固定：rawfile 内置 → mods/ 用户 → 都没有 → Live2D 后端不可用
 *     （3D / 语音照常，不崩）。
 *
 * 两个 flavor 共用同一套查找代码，只有 rawfile 那一步按 `InferenceMode.isCloudFlavor()`
 * 门控：local 即使包里误带 Core 也不会使用（构建时也会剔除，见 `_tools/build.ps1`）。
 * mods 那一步只在开发者模式开启时允许（`DevMode.isOn()`）。
 */
export class Live2DCore {
  static readonly SOURCE_RAW: string = CORE_SOURCE_RAW;
  static readonly SOURCE_MODS: string = CORE_SOURCE_MODS;
  static readonly SOURCE_NONE: string = CORE_SOURCE_NONE;

  /** 加载顺序（闸门断言）：先 rawfile 内置，再 mods 用户 Core */
  static readonly LOAD_ORDER: string[] = ['rawfile', 'mods'];
  /** 文件名约定（r5 优先，兼容旧名 min）；闸门断言顺序与字面量 */
  static readonly CORE_FILES: string[] = ['live2dcubismcore.r5.min.js', 'live2dcubismcore.min.js'];
  /** rawfile 相对路径（与 CORE_FILES 一一对应） */
  static readonly RAW_FILES: string[] = [
    'web/lib/live2dcubismcore.r5.min.js',
    'web/lib/live2dcubismcore.min.js'
  ];
  /** rawfile 里相对 engine-host.html 的目录前缀 */
  static readonly RAW_PAGE_PREFIX: string = './lib/';
  /** 用户 Core 目录（Download/com.livetts.app/mods/） */
  static readonly MODS_DIR: string = 'mods';
  static readonly MODS_PREFIX: string = 'mods/';
  /** 读取上限：Core 约 230KB，2MB 留足余量；超限直接失败而不是把内存打爆 */
  static readonly MAX_BYTES: number = 2 * 1024 * 1024;

  /** UI 状态文案（设置里显示：「Live2D Core：内置 / 来自 mods / 未安装」） */
  static readonly STATUS_RAW: string = '内置';
  static readonly STATUS_MODS: string = '来自 mods';
  static readonly STATUS_NONE: string = '未安装';
  /**
   * 未安装时给用户看的明确提示（与宿主页占位一致）。
   * 目录名走 AppPaths：两个 flavor 同包名，都是 Download/com.livetts.app/mods/。
   */
  static missingMessage(): string {
    return 'Live2D Core 未安装：请开启开发者模式并把 live2dcubismcore.r5.min.js 放入 '
      + AppPaths.downloadFolderLabel() + '/mods/';
  }

  /**
   * 按 LOAD_ORDER 查找 Core。
   *
   * @param rm 应用 resourceManager（可 null：读不到 rawfile 就跳过 rawfile 一步）
   * @param filesDir 应用沙箱 files 目录（用于读 `root_dir.txt` 拿资源目录 URI）
   * @param devOn 开发者模式是否开启（关闭时完全跳过 mods/）
   */
  static pick(rm: resourceManager.ResourceManager | null, filesDir: string, devOn: boolean): CorePick {
    for (let i = 0; i < Live2DCore.LOAD_ORDER.length; i++) {
      const step: string = Live2DCore.LOAD_ORDER[i];
      if (step === CORE_SOURCE_RAW) {
        // 商店版（local）不内置 Core：即使包里误带也不读
        if (!InferenceMode.isCloudFlavor()) {
          continue;
        }
        const rawPick: CorePick = Live2DCore.pickRaw(rm);
        if (rawPick.available()) {
          return rawPick;
        }
      } else if (step === CORE_SOURCE_MODS) {
        // mods/ 是开发/自备用：只有开发者模式开启才加载
        if (!devOn) {
          continue;
        }
        const modsPick: CorePick = Live2DCore.pickMods(filesDir);
        if (modsPick.available()) {
          return modsPick;
        }
      }
    }
    const none: CorePick = new CorePick();
    none.source = CORE_SOURCE_NONE;
    none.note = 'no live2dcubismcore in rawfile (cloud only) or mods (dev mode only)';
    return none;
  }

  /**
   * 读取 mods/ 里 Core 的文本（~230KB）。
   * 只对 `source === 'mods'` 有效；任何读失败返回空串（调用方按「不可用」提示，不崩）。
   */
  static readModsText(pick: CorePick): string {
    if (pick.source !== CORE_SOURCE_MODS || pick.ref.length === 0) {
      return '';
    }
    try {
      return ResourceDir.readText(pick.ref, Live2DCore.MAX_BYTES);
    } catch (e) {
      return '';
    }
  }

  private static pickRaw(rm: resourceManager.ResourceManager | null): CorePick {
    const out: CorePick = new CorePick();
    if (rm === null) {
      return out;
    }
    for (let i = 0; i < Live2DCore.RAW_FILES.length; i++) {
      const raw: string = Live2DCore.RAW_FILES[i];
      try {
        // 只探测存在（sync 读一次 ~230KB，只在切卡/状态刷新时发生）
        rm.getRawFileContentSync(raw);
        out.source = CORE_SOURCE_RAW;
        out.file = Live2DCore.CORE_FILES[i];
        out.rawPath = raw;
        out.url = Live2DCore.RAW_PAGE_PREFIX + Live2DCore.CORE_FILES[i];
        out.note = 'rawfile 内置 ' + raw;
        return out;
      } catch (e) {
        /* 这个文件名不存在，试下一个 */
      }
    }
    return out;
  }

  private static pickMods(filesDir: string): CorePick {
    const out: CorePick = new CorePick();
    const root: string = ResourceDir.readRoot(filesDir);
    if (root.length === 0) {
      return out;
    }
    const modsDir: string = ResourceDir.join(root, Live2DCore.MODS_DIR);
    for (let i = 0; i < Live2DCore.CORE_FILES.length; i++) {
      const ref: string = ResourceDir.join(modsDir, Live2DCore.CORE_FILES[i]);
      try {
        const st = fileIo.statSync(ref);
        if (st.size > 0) {
          out.source = CORE_SOURCE_MODS;
          out.file = Live2DCore.CORE_FILES[i];
          out.ref = ref;
          out.note = 'mods 用户 Core ' + Live2DCore.MODS_PREFIX + Live2DCore.CORE_FILES[i];
          return out;
        }
      } catch (e) {
        /* 不存在 / 不可访问：试下一个文件名 */
      }
    }
    return out;
  }
}
