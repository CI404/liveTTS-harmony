import { fileIo } from '@kit.CoreFileKit';
import { util } from '@kit.ArkTS';

/**
 * 【调试通道】把「一句话」从沙箱文件投递给 App，走和用户输入完全相同的链路。
 *
 * 为什么要有它：用 `uitest uiInput` 在真机上模拟「打开输入框 → 打字 → 点发送」
 * 极不可靠（坐标会随列表高度变、弹窗还会挡住点击），实测十次有七八次打空，
 * 结果就是「测了半天其实什么都没发出去」。有了这个通道，用一条 hdc 命令就能驱动：
 *
 *     $hdc shell "echo 九点叫我 > <files>/debug_in.txt"
 *
 * 为什么是「轮询文件」而不是别的：
 *  - hdc shell 在那个目录里**只能覆盖已存在文件**（SELinux 禁新建），
 *    所以 debug_in.txt 必须由 App 启动时自己创建；
 *  - 没有可用的外部事件注入手段（无 USB socket、无广播接收需求），
 *    1.5s 轮询是成本最低且不会误触发的做法。
 *
 * ⚠️ 上架前删掉：把调用处（Index.boot 里的 DebugInbox.start）注释掉即可，
 * 并在 module.json5 里确认没有多余权限。常量 DEBUG_ENABLED 也一并改 false。
 */
export class DebugInbox {
  /** 上架前改成 false（或者直接删掉调用处） */
  static readonly DEBUG_ENABLED: boolean = true;

  private static path: string = '';
  private static timer: number = -1;
  private static lastRaw: string = '';
  /**
   * 上一次已经投递过的文本。
   *
   * 为什么需要：`clear()` 偶尔会失败（文件正被 shell 持有），
   * 于是下一次轮询又把同一句投递一遍 —— 实测就出现了「同一条发两次」。
   * 这里再兜一层：同一句只投一次，直到文件被清空过（size=0）才允许重复。
   */
  private static lastConsumed: string = '';
  private static pendingMs: number = 0;

  /**
   * 启动轮询。
   * @param filesDir 应用沙箱 files 目录
   * @param onText   收到文本时的回调（应当就是正常输入的处理函数）
   */
  static start(filesDir: string, onText: (t: string) => void): void {
    if (!DebugInbox.DEBUG_ENABLED || DebugInbox.timer >= 0) {
      return;
    }
    DebugInbox.path = filesDir + '/debug_in.txt';
    // 必须由 App 自己把文件建出来，否则 hdc shell 无法在该目录新建文件
    try {
      if (!fileIo.accessSync(DebugInbox.path)) {
        const f = fileIo.openSync(DebugInbox.path,
          fileIo.OpenMode.CREATE | fileIo.OpenMode.WRITE_ONLY);
        fileIo.closeSync(f);
      }
    } catch (e) {
      return;
    }
    DebugInbox.timer = setInterval(() => {
      DebugInbox.poll(onText);
    }, 1500);
  }

  /** 停掉轮询（页面销毁时调用） */
  static stop(): void {
    if (DebugInbox.timer >= 0) {
      clearInterval(DebugInbox.timer);
      DebugInbox.timer = -1;
    }
  }

  private static poll(onText: (t: string) => void): void {
    let text: string = '';
    try {
      const st = fileIo.statSync(DebugInbox.path);
      if (st.size <= 0) {
        DebugInbox.lastRaw = '';
        DebugInbox.pendingMs = 0;
        // 文件被清空 = 允许下次投递同样的文本
        DebugInbox.lastConsumed = '';
        return;
      }
      if (st.size > 4096) {
        // 异常大的内容（多半是误写），别把它当一句话
        DebugInbox.clear();
        return;
      }
      const buf = new ArrayBuffer(st.size);
      const f = fileIo.openSync(DebugInbox.path, fileIo.OpenMode.READ_ONLY);
      try {
        fileIo.readSync(f.fd, buf);
      } finally {
        fileIo.closeSync(f);
      }
      text = util.TextDecoder.create('utf-8')
        .decodeToString(new Uint8Array(buf)).trim();
    } catch (e) {
      return;
    }
    if (text.length === 0) {
      return;
    }
    if (text === DebugInbox.lastConsumed) {
      return;
    }
    // 防半截写入：`echo 文本 > file` 会先 TRUNC 再写，
    // 若刚好在写一半时读到，内容是不完整的。等它稳定一次再消费。
    if (text !== DebugInbox.lastRaw) {
      DebugInbox.lastRaw = text;
      DebugInbox.pendingMs = 0;
      return;
    }
    DebugInbox.pendingMs += 1500;
    if (DebugInbox.pendingMs < 1500) {
      return;
    }
    // 消费：先清空文件，再回调 —— 否则回调里如果重启/重建会读到同一条
    DebugInbox.clear();
    DebugInbox.lastConsumed = text;
    DebugInbox.lastRaw = '';
    DebugInbox.pendingMs = 0;
    onText(text);
  }

  private static clear(): void {
    try {
      const f = fileIo.openSync(DebugInbox.path,
        fileIo.OpenMode.CREATE | fileIo.OpenMode.WRITE_ONLY | fileIo.OpenMode.TRUNC);
      fileIo.closeSync(f);
    } catch (e) { /* 忽略 */ }
  }
}
