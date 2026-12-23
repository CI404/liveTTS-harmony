import { fileIo } from '@kit.CoreFileKit';
import { BusinessError } from '@kit.BasicServicesKit';

/**
 * 开发者模式（默认关）。
 *
 * 存储：`<filesDir>/dev_mode.txt`，内容只有一行 `on` 或 `off`。
 * 文件不存在 / 内容非法 → 视为 `off`（默认关闭）。
 *
 * 它控制的唯一行为：**是否允许从 `Download/com.livetts.app/mods/` 加载用户自备的
 * Live2D Cubism Core**（商店版/local flavor 不内置 Core，见 docs/BUILD_FLAVOR.md）。
 * 开启后，设置 → 高级 里显示「Live2D Core：来自 mods」和放置说明；
 * 关闭时即使 mods/ 里有 Core 也不加载。
 *
 * 与 `files/engine.conf` 一样放在沙箱 files/ 下（卸载前一直有效）；首次初始化时
 * 缺失会补一个 `off`（只在缺失时写），方便用 `hdc shell` 覆盖已存在文件来切换。
 */
export class DevMode {
  static readonly FILE_NAME: string = 'dev_mode.txt';
  static readonly ON: string = 'on';
  static readonly OFF: string = 'off';
  /** 默认值：关闭。闸门会断言它为 false。 */
  static readonly DEFAULT_ON: boolean = false;
  /** AppStorage 键：当前是否开启（UI 可用 @StorageProp 观察） */
  static readonly KEY_ON: string = 'devModeOn';

  private static filesDir: string = '';
  private static on: boolean = DevMode.DEFAULT_ON;
  private static loaded: boolean = false;
  private static logSink: ((msg: string) => void) | null = null;

  // ---- 初始化 / 读取 ----

  /**
   * 启动时调一次：读 `files/dev_mode.txt`（缺失补写 `off`）。
   *
   * @param filesDir 应用沙箱 files 目录
   * @param logSink 诊断日志出口；可为 null（null 不覆盖已注册的出口）
   * @returns 是否开启（默认 false）
   */
  static init(filesDir: string, logSink: ((msg: string) => void) | null): boolean {
    DevMode.filesDir = filesDir;
    if (logSink !== null) {
      DevMode.logSink = logSink;
    }
    if (filesDir.length > 0) {
      DevMode.seed(filesDir);
    }
    DevMode.on = DevMode.readFile();
    DevMode.loaded = true;
    DevMode.syncAppStorage();
    DevMode.diag('dev_mode: ' + (DevMode.on ? 'on' : 'off') + ' (file=' + DevMode.FILE_NAME + ')');
    return DevMode.on;
  }

  /** 是否已初始化过 */
  static isLoaded(): boolean {
    return DevMode.loaded;
  }

  /** 当前是否开启（未初始化按默认关闭处理） */
  static isOn(): boolean {
    return DevMode.loaded ? DevMode.on : DevMode.DEFAULT_ON;
  }

  /** 开关的中文状态（UI 提示用） */
  static statusText(): string {
    return DevMode.isOn() ? '已开启' : '已关闭';
  }

  /**
   * 写盘并更新内存 / AppStorage。
   *
   * @returns 是否写盘成功；内存状态无论写盘成败都会更新（避免 UI 卡死），
   *          但下次冷启会按磁盘重新读取。
   */
  static setOn(on: boolean): boolean {
    DevMode.on = on;
    DevMode.loaded = true;
    DevMode.syncAppStorage();
    const saved: boolean = DevMode.writeFile(on ? DevMode.ON : DevMode.OFF);
    DevMode.diag('dev_mode: setOn(' + on + ') persisted=' + saved);
    return saved;
  }

  /** 切换并返回新状态 */
  static toggle(): boolean {
    const next: boolean = !DevMode.isOn();
    DevMode.setOn(next);
    return next;
  }

  // ---- 内部 ----

  private static path(): string {
    return DevMode.filesDir + '/' + DevMode.FILE_NAME;
  }

  /** 只在文件缺失时补写默认值（`off`），不覆盖用户/调试写入的内容 */
  private static seed(filesDir: string): void {
    const path: string = filesDir + '/' + DevMode.FILE_NAME;
    try {
      if (fileIo.accessSync(path)) {
        return;
      }
      DevMode.writeText(path, (DevMode.DEFAULT_ON ? DevMode.ON : DevMode.OFF) + '\n');
    } catch (e) {
      const err = e as BusinessError;
      DevMode.diag('seed ' + DevMode.FILE_NAME + ' 失败 code=' + err.code);
    }
  }

  /** 读文件并归一成 on/off；不存在 / 空 / 非法 / 读失败都返回默认值（off） */
  private static readFile(): boolean {
    if (DevMode.filesDir.length === 0) {
      return DevMode.DEFAULT_ON;
    }
    try {
      const path: string = DevMode.path();
      if (!fileIo.accessSync(path)) {
        return DevMode.DEFAULT_ON;
      }
      const text: string = fileIo.readTextSync(path).replace(/^\uFEFF/, '').trim().toLowerCase();
      if (text === DevMode.ON || text === 'true' || text === '1') {
        return true;
      }
      if (text === DevMode.OFF || text === 'false' || text === '0') {
        return false;
      }
      DevMode.diag(DevMode.FILE_NAME + ' 内容非法（' + text + '），按 off 处理');
      return DevMode.DEFAULT_ON;
    } catch (e) {
      const err = e as BusinessError;
      DevMode.diag('读 ' + DevMode.FILE_NAME + ' 失败 code=' + err.code);
      return DevMode.DEFAULT_ON;
    }
  }

  private static writeFile(value: string): boolean {
    if (DevMode.filesDir.length === 0) {
      return false;
    }
    try {
      DevMode.writeText(DevMode.path(), value + '\n');
      return true;
    } catch (e) {
      const err = e as BusinessError;
      DevMode.diag('写 ' + DevMode.FILE_NAME + ' 失败 code=' + err.code + ' msg=' + err.message);
      return false;
    }
  }

  private static writeText(path: string, text: string): void {
    const f = fileIo.openSync(path,
      fileIo.OpenMode.CREATE | fileIo.OpenMode.WRITE_ONLY | fileIo.OpenMode.TRUNC);
    try {
      fileIo.writeSync(f.fd, text);
    } finally {
      fileIo.closeSync(f);
    }
  }

  private static syncAppStorage(): void {
    AppStorage.setOrCreate<boolean>(DevMode.KEY_ON, DevMode.on);
  }

  private static diag(msg: string): void {
    if (DevMode.logSink !== null) {
      try {
        DevMode.logSink(msg);
      } catch (e) { /* 日志失败不影响模式读写 */ }
    }
  }
}
