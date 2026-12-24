import { fileIo } from '@kit.CoreFileKit';
import { FileTransfer } from './FileTransfer';

/** 旧 GGUF 可能仍在 mmap。只在新模型已加载后，同目录 rename 提交；失败保留原文件。 */
export class PersonaImport {
  readonly destination: string;
  readonly staged: string;
  private dir: string;
  private committed: boolean = false;

  constructor(filesDir: string) {
    this.dir = filesDir + '/persona';
    this.destination = this.dir + '/persona.gguf';
    this.staged = this.destination + '.new-' + Date.now().toString();
  }

  async prepare(uri: string, progress: (mb: number) => void): Promise<void> {
    if (!fileIo.accessSync(this.dir)) {
      fileIo.mkdirSync(this.dir, true);
    }
    let next: number = 64;
    const total: number = await FileTransfer.copy(uri, this.staged, (bytes: number) => {
      const mb: number = Math.floor(bytes / 1048576);
      if (mb >= next) {
        progress(mb);
        next = mb + 64;
      }
    }, null);
    if (total < 500 * 1048576 || fileIo.statSync(this.staged).size !== total) {
      throw new Error('模型不足 500 MB 或复制不完整，原模型未替换');
    }
    const f = fileIo.openSync(this.staged, fileIo.OpenMode.READ_ONLY);
    try {
      const header = new ArrayBuffer(4);
      if (fileIo.readSync(f.fd, header) !== 4 || new DataView(header).getUint32(0, false) !== 0x47475546) {
        throw new Error('不是有效的 GGUF 文件');
      }
    } finally {
      fileIo.closeSync(f);
    }
  }

  commit(): void {
    fileIo.renameSync(this.staged, this.destination);
    this.committed = true;
  }

  discard(): void {
    if (!this.committed) {
      try { fileIo.unlinkSync(this.staged); } catch (e) {}
    }
  }
}
