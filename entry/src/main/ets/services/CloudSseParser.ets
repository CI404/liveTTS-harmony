export interface CloudSseEvent {
  event: string;
  data: string;
}

/** 增量 SSE 解析器：按空行切事件，支持 CRLF、多行 data、注释行、event 字段，跨 chunk 缓冲 */
export class CloudSseParser {
  private buf: string = '';

  // 上一个分块尾部的 CR 已作为换行处理，下一块开头的 LF 不能再算一次。
  private afterCR: boolean = false;

  feed(chunk: string): CloudSseEvent[] {
    const out: CloudSseEvent[] = [];
    if (!chunk.length) {
      return out;
    }
    const skip: boolean = this.afterCR && chunk.startsWith('\n');
    this.afterCR = chunk.endsWith('\r');
    const incoming: string = skip ? chunk.substring(1) : chunk;
    const start: number = Math.max(0, this.buf.length - 1);
    this.buf += incoming.replace(/\r\n?/g, '\n');
    let cursor: number = 0;
    let idx: number = this.buf.indexOf('\n\n', start);
    while (idx >= 0) {
      const ev = CloudSseParser.parseBlock(this.buf.substring(cursor, idx));
      if (ev !== null) {
        out.push(ev);
      }
      cursor = idx + 2;
      idx = this.buf.indexOf('\n\n', cursor);
    }
    if (cursor > 0) {
      this.buf = this.buf.substring(cursor);
    }
    return out;
  }

  flush(): CloudSseEvent[] {
    const rest: string = this.buf;
    this.buf = '';
    this.afterCR = false;
    const ev = CloudSseParser.parseBlock(rest);
    return ev === null ? [] : [ev];
  }

  private static parseBlock(block: string): CloudSseEvent | null {
    const lines: string[] = block.split('\n');
    let event: string = 'message';
    const data: string[] = [];
    for (let i = 0; i < lines.length; i++) {
      const line: string = lines[i];
      if (line.length === 0) {
        continue;
      }
      if (line.charAt(0) === ':') {
        continue;
      }
      if (line.startsWith('event:')) {
        event = line.substring(6).trim();
      } else if (line.startsWith('data:')) {
        let d: string = line.substring(5);
        if (d.startsWith(' ')) {
          d = d.substring(1);
        }
        data.push(d);
      }
    }
    if (data.length === 0) {
      return null;
    }
    return { event: event, data: data.join('\n') };
  }
}

