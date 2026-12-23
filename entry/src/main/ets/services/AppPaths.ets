import { common } from '@kit.AbilityKit';
import { Environment } from '@kit.CoreFileKit';
import { BusinessError } from '@kit.BasicServicesKit';
import BuildProfile from 'entry/BuildProfile';

/**
 * AppPaths —— 应用包名 / 公共资源目录名的**唯一真源**。
 *
 * 2026-12-19 用户最终口径：**上架版（local）与不上架版（cloud）是同一个应用包、同一套签名证书**：
 *   - bundleName 都是 `com.livetts.app`，label 都是 `$string:app_name`（「LiveTTS」）；
 *   - 两种形态只是同一工程的两个构建 flavor，**不能同机并存**：安装其中一个会覆盖另一个，
 *     但同一个沙箱 `files/` 与公共目录 `Download/com.livetts.app` 都会保留
 *     （记忆 / Key / 卡片 / 模型不丢）；
 *   - local = 上架商店版（无 INTERNET、无内置 Live2D 运行时、无云入口）；
 *     cloud = 不上架版（GitHub Release 分发；INTERNET + 内置 Core + 云端 LLM / 联网工具）。
 *
 * 路径规则：
 *   - 公共资源目录固定为 `Download/com.livetts.app`（= bundleName；文件管理器里显示「livetts」）；
 *   - 旧云端独立包名时期的 `Download/com.livetts.app.cloud` 与中间试验的 `livetts.cloud` 均已作废，
 *     不再有任何云端专属目录 / 迁移分支（原 CloudRootDir 已删除）。
 *   - 运行期仍用 context.applicationInfo.name 记录当前包名，BuildProfile.BUNDLE_NAME 作兜底；
 *     两 flavor 构建期的 bundleName 都是 com.livetts.app。
 *
 * 用法：
 *   - EntryAbility.onCreate / Index.boot 调一次 AppPaths.init(context)；
 *   - 其它任何地方一律 AppPaths.bundleName() / AppPaths.downloadFolderLabel() / AppPaths.defaultRootPath()；
 *   - 禁止再写死 'com.livetts.app' / 'Download/...' 作为运行期路径/文案（目录名常量只在本文件定义）。
 */
export class AppPaths {
  /** 两个 flavor 共用的应用包名 */
  static readonly BUNDLE_NAME: string = 'com.livetts.app';
  /** 两 flavor 共用的公共 Download 资源目录名（= bundleName，也是文件管理器里显示「livetts」的目录） */
  static readonly SHARED_ROOT_FOLDER: string = 'com.livetts.app';

  /** 运行期包名；空 = 尚未 init，回落到构建期生成的 BuildProfile.BUNDLE_NAME */
  private static runtimeBundleName: string = '';

  /** 启动时调用：记录当前安装包的真实 bundleName（失败不抛，保留构建期兜底） */
  static init(ctx: common.Context): void {
    try {
      const name: string = ctx.applicationInfo.name;
      if (name !== undefined && name !== null && name.length > 0) {
        AppPaths.runtimeBundleName = name;
      }
    } catch (e) {
      /* 取不到就沿用 BuildProfile.BUNDLE_NAME（与 app.json5 一致） */
    }
  }

  /** 当前安装包 bundleName：运行期优先，未初始化时用构建期生成的常量 */
  static bundleName(): string {
    if (AppPaths.runtimeBundleName.length > 0) {
      return AppPaths.runtimeBundleName;
    }
    return BuildProfile.BUNDLE_NAME;
  }

  /**
   * 系统 Download 下公共资源子目录名：两个 flavor 都固定 `com.livetts.app`（同一个包、同一份数据）。
   */
  static rootFolderName(): string {
    return AppPaths.SHARED_ROOT_FOLDER;
  }

  /** 给 UI / README / 报错文案看的公共资源目录名：Download/<rootFolderName> */
  static downloadFolderLabel(): string {
    return 'Download/' + AppPaths.rootFolderName();
  }

  /**
   * 系统 Download 下当前 App 的专属目录真实路径（Environment.getUserDownloadDir() + '/' + rootFolderName()）。
   * 取不到系统 Download 目录时返回空串（调用方按「无资源目录」处理）。
   */
  static defaultRootPath(): string {
    try {
      const envRoot: string = Environment.getUserDownloadDir();
      if (envRoot.length > 0) {
        const base: string = envRoot.endsWith('/') ? envRoot.substring(0, envRoot.length - 1) : envRoot;
        return base + '/' + AppPaths.rootFolderName();
      }
    } catch (e) {
      /* 系统接口不可用：返回空串 */
    }
    return '';
  }

  /**
   * 诊断用：直接读一次系统 Download 根目录并返回可读结果（不抛异常、不参与正常路径拼接）。
   *
   * 为什么单独留这个探针：SDK 的 @permission 写明 `Environment.getUserDownloadDir()` 需要
   * `ohos.permission.READ_WRITE_DOWNLOAD_DIRECTORY`（本 App 不声明该受限权限，商店清单
   * 只保留 4 条 + cloud 的 INTERNET）。所以「直接 mkdir Download/<目录名>」这条路必须真机实测并留证据
   * （实测 13900001），不能只看它编译通过。
   * 结果只写 diag；正常流程失败后回落到系统 DOWNLOAD picker（两 flavor 同包名，系统自动分配 Download/com.livetts.app）。
   */
  static probeEnvDownloadDir(): string {
    try {
      const p: string = Environment.getUserDownloadDir();
      return p.length > 0 ? p : '(empty)';
    } catch (e) {
      const err = e as BusinessError;
      return 'ERR code=' + err.code + ' msg=' + err.message;
    }
  }

  /** 测试/排查用：清除运行期缓存（正常业务流程不调用） */
  static resetForTest(): void {
    AppPaths.runtimeBundleName = '';
  }
}
