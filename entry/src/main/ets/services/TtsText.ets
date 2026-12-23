/**
 * 文本切分与音频拼接工具。
 *
 * 背景（实测，见 docs/MODEL_CHOICE.md）：
 *   本项目用的 HK416 旧 VITS **对句末标点处理是正常的** —— 整段送进去时，
 *   模型自己在「。」处会产生约 0.5 s 停顿（实测 22 字句 30% 静音、3 段停顿）。
 *   这跟「旧VITS模型_APP开发指南.md」里 Tong 的赶字表现不同。
 *
 * 所以策略是：
 *   1. 短文本（≤ MAX_CHARS）整段合成，让模型自己处理停顿 —— 最自然；
 *   2. 超长文本才切分（避免 VITS 的长序列对齐失败），
 *      且段间间隔给到 GAP_MS（≈ 模型自己那种停顿的时长），否则听起来会赶。
 *   3. **不要**裁剪模型输出的首尾静音（会把自然停顿一起去掉）。
 */
export class TtsText {
  /** 单段最大字符数：实测 32 字整段仍然正常，40 作为安全线 */
  static readonly MAX_CHARS: number = 40;
  /** 切分段之间的静音：接近模型自己在句号处的停顿（约 0.5 s） */
  static readonly GAP_MS: number = 450;

  private static readonly SENT_END: string = '。！？!?\n';
  private static readonly TRAIL_OK: string = '。！？!?,.、';

  /** 基础清洗：去不可见字符、压缩空白 */
  static normalize(text: string): string {
    let s = text;
    const invisible: string = '\ufeff\u200b\u200c\u200d\u3000';
    for (let i = 0; i < invisible.length; i++) {
      s = s.split(invisible.charAt(i)).join(' ');
    }
    while (s.indexOf('  ') >= 0) {
      s = s.split('  ').join(' ');
    }
    return s.trim();
  }

  /** 按句末标点切分；超长段硬切；丢弃纯标点段 */
  static split(text: string, maxChars: number = TtsText.MAX_CHARS): string[] {
    const s = TtsText.normalize(text);
    if (s.length === 0) {
      return [];
    }
    const bySent: string[] = [];
    let buf: string = '';
    for (let i = 0; i < s.length; i++) {
      const ch: string = s.charAt(i);
      buf += ch;
      if (TtsText.SENT_END.indexOf(ch) >= 0 && buf.trim().length > 0) {
        bySent.push(buf.trim());
        buf = '';
      }
    }
    if (buf.trim().length > 0) {
      bySent.push(buf.trim());
    }

    // 只把「明显超长」的段再拆开
    const out: string[] = [];
    const hardLimit: number = maxChars * 2;
    for (let i = 0; i < bySent.length; i++) {
      let seg: string = bySent[i];
      while (seg.length > hardLimit) {
        out.push(seg.substring(0, hardLimit));
        seg = seg.substring(hardLimit);
      }
      if (seg.trim().length === 0) {
        continue;
      }
      // 纯标点段不要
      let hasContent: boolean = false;
      for (let k = 0; k < seg.length; k++) {
        if (TtsText.TRAIL_OK.indexOf(seg.charAt(k)) < 0) {
          hasContent = true;
          break;
        }
      }
      if (hasContent) {
        out.push(seg);
      }
    }
    return out;
  }

  /** 多段 PCM 拼接，中间插 gapMs 静音 */
  static concatWithGap(chunks: Float32Array[], sampleRate: number, gapMs: number): Float32Array {
    if (chunks.length === 0) {
      return new Float32Array(0);
    }
    if (chunks.length === 1) {
      return chunks[0];
    }
    const gapLen: number = Math.floor(sampleRate * gapMs / 1000);
    let total: number = 0;
    for (let i = 0; i < chunks.length; i++) {
      total += chunks[i].length;
    }
    total += gapLen * (chunks.length - 1);
    const out = new Float32Array(total);
    let pos: number = 0;
    for (let i = 0; i < chunks.length; i++) {
      out.set(chunks[i], pos);
      pos += chunks[i].length;
      if (i < chunks.length - 1) {
        pos += gapLen;   // 留 0（静音）
      }
    }
    return out;
  }

  /** 峰值归一化（避免削波爆音），返回是否改动过 */
  static normalizePeak(pcm: Float32Array, target: number = 0.95): Float32Array {
    let peak: number = 0;
    for (let i = 0; i < pcm.length; i++) {
      const v: number = Math.abs(pcm[i]);
      if (v > peak) {
        peak = v;
      }
    }
    if (peak <= 0.0001) {
      return pcm;
    }
    const g: number = target / peak;
    const out = new Float32Array(pcm.length);
    for (let i = 0; i < pcm.length; i++) {
      out[i] = pcm[i] * g;
    }
    return out;
  }
}
