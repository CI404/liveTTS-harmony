import { fileIo } from '@kit.CoreFileKit';

/** 只写调用方指定的暂存文件，提交与取消清理由各自业务负责。 */
export class FileTransfer {
  static async copy(srcRef: string, dstPath: string, onProgress: ((done: number) => void) | null,
    cancelled: (() => boolean) | null): Promise<number> {
    const src = fileIo.openSync(srcRef, fileIo.OpenMode.READ_ONLY);
    let out: fileIo.File | null = null;
    let total: number = 0;
    try {
      out = fileIo.openSync(dstPath,
        fileIo.OpenMode.CREATE | fileIo.OpenMode.READ_WRITE | fileIo.OpenMode.TRUNC);
      const buf = new ArrayBuffer(4 * 1024 * 1024);
      while (true) {
        if (cancelled !== null && cancelled()) {
          return -1;
        }
        const n: number = await fileIo.read(src.fd, buf);
        if (n <= 0) {
          break;
        }
        // 正常写入复用同一块缓冲区；仅短写时复制尚未写完的尾部。
        let done: number = 0;
        while (done < n) {
          const count: number = await fileIo.write(out.fd, done === 0 ? buf : buf.slice(done, n),
            { length: n - done });
          if (count <= 0 || count > n - done) {
            throw new Error('文件写入不完整');
          }
          done += count;
        }
        total += n;
        if (onProgress !== null) {
          onProgress(total);
        }
      }
      return total;
    } finally {
      try {
        fileIo.closeSync(src);
      } catch (e) { /* 忽略 */ }
      if (out !== null) {
        try {
          fileIo.closeSync(out);
        } catch (e) { /* 忽略 */ }
      }
    }
  }
}
