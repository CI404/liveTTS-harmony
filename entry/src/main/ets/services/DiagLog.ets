import { fileIo } from '@kit.CoreFileKit';
import { util } from '@kit.ArkTS';

/** 队列里的一条日志：目录 + 已带时间戳的正文（不含结尾换行） */
interface DiagItem {
  dir: string;
  line: string;
}

/**
 * diag.log 的异步入队写入器（2026-12-14，白天户外卡死排查）。
 *
 * 为什么不再直接 `fileIo.openSync/writeSync/closeSync`：
 *  - 原实现每次诊断都在 UI 线程同步 open+write+close。开机阶段几十条日志
 *    集中在几秒内，`web-diag` 一次又能带几百字。系统在换页/存储繁忙时，
 *    同步写会直接把 JS 主线程卡住；这正是 AppInputBlock（输入 8s 无响应）的一条候选路径。
 *  - 这里改成：调用方只做一次字符串入队（微秒级），写入由 250ms 后的
 *    异步文件 IO 批量完成；同一批合并成一次 open/write/close。
 *
 * 取舍：
 *  - 进程硬崩时，最后 <=250ms 的日志可能丢（诊断日志不是崩溃复原工具；
 *    真机故障靠 hidumper -e / HiAppEvent）。
 *  - 队列有界（512 条），溢出丢最旧的并记 dropped；不会因为日志刷爆内存。
 *  - Flush 频率天然被 250ms 节流限制在 <=4 次/秒。
 */
export class DiagLog {
  private static readonly FLUSH_MS: number = 250;
  private static readonly MAX_PENDING: number = 512;
  private static readonly MAX_MSG_CHARS: number = 4000;

  private static pending: DiagItem[] = [];
  private static timer: number = -1;
  private static flushing: boolean = false;
  private static dropped: number = 0;

  /** 入队一条日志；msg 不需要自带时间戳（可以含多行内部换行） */
  static write(filesDir: string, msg: string): void {
    if (filesDir.length === 0 || msg.length === 0) {
      return;
    }
    let body: string = msg;
    if (body.length > DiagLog.MAX_MSG_CHARS) {
      body = body.substring(0, DiagLog.MAX_MSG_CHARS) + '…[truncated]';
    }
    const line: string = `${new Date().toISOString()} ${body}`;
    DiagLog.pending.push({ dir: filesDir, line: line });
    while (DiagLog.pending.length > DiagLog.MAX_PENDING) {
      DiagLog.pending.shift();
      DiagLog.dropped++;
    }
    DiagLog.schedule();
  }

  private static schedule(): void {
    if (DiagLog.timer >= 0) {
      return;
    }
    DiagLog.timer = setTimeout((): void => {
      DiagLog.timer = -1;
      DiagLog.flush();
    }, DiagLog.FLUSH_MS);
  }

  private static async flush(): Promise<void> {
    if (DiagLog.flushing) {
      return;
    }
    DiagLog.flushing = true;
    try {
      while (DiagLog.pending.length > 0) {
        const batch: DiagItem[] = DiagLog.pending;
        DiagLog.pending = [];
        if (DiagLog.dropped > 0 && batch.length > 0) {
          const n: number = DiagLog.dropped;
          DiagLog.dropped = 0;
          const dropItem: DiagItem = {
            dir: batch[0].dir,
            line: `${new Date().toISOString()} [diag] dropped ${n} lines (queue full)`
          };
          batch.unshift(dropItem);
        }
        let i: number = 0;
        while (i < batch.length) {
          const dir: string = batch[i].dir;
          let text: string = '';
          while (i < batch.length && batch[i].dir === dir) {
            text += batch[i].line + '\n';
            i++;
          }
          await DiagLog.append(dir, text);
        }
      }
    } finally {
      DiagLog.flushing = false;
      if (DiagLog.pending.length > 0) {
        DiagLog.schedule();
      }
    }
  }

  private static async append(filesDir: string, text: string): Promise<void> {
    let file: fileIo.File | null = null;
    try {
      file = await fileIo.open(filesDir + '/diag.log',
        fileIo.OpenMode.CREATE | fileIo.OpenMode.WRITE_ONLY | fileIo.OpenMode.APPEND);
      const enc: util.TextEncoder = new util.TextEncoder();
      await fileIo.write(file.fd, enc.encodeInto(text).buffer);
    } catch (e) {
      /* 日志写失败不能影响功能；丢掉这一批，下一批还会继续尝试 */
    } finally {
      if (file !== null) {
        try {
          await fileIo.close(file);
        } catch (e) { /* 忽略 */ }
      }
    }
  }
}
