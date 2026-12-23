/** 按写入块转换单声道 PCM，游标始终以输出采样点为单位。 */
export class PlaybackPcm {
  private static readonly RATE: number = 48000;
  private static readonly BLOCK_SAMPLES: number = 4096;
  private readonly src: Float32Array;
  private readonly ratio: number;
  private readonly count: number;
  readonly durationMs: number;
  private readonly scratch: Float32Array;
  private offset: number = 0;

  constructor(src: Float32Array, sampleRate: number) {
    if (!Number.isFinite(sampleRate) || sampleRate <= 0) {
      throw new Error('Invalid PCM sample rate');
    }
    this.src = src;
    this.ratio = PlaybackPcm.RATE / sampleRate;
    this.count = Math.floor(src.length * this.ratio);
    this.scratch = new Float32Array(this.ratio === 1 ? 0 : Math.min(this.count, PlaybackPcm.BLOCK_SAMPLES));
    this.durationMs = (this.count / PlaybackPcm.RATE) * 1000;
  }

  /** 每块独立交给 AudioRenderer，空块表示结束。 */
  nextBlock(): ArrayBuffer {
    const size: number = Math.min(PlaybackPcm.BLOCK_SAMPLES, this.count - this.offset);
    const out = new Int16Array(size);
    const src: Float32Array = this.src;
    const ratio: number = this.ratio;
    const samples: Float32Array = ratio === 1 ? src : this.scratch;
    const start: number = ratio === 1 ? this.offset : 0;
    if (ratio !== 1) {
      // 保留 Float32 舍入，按全局采样位置插值，跨块不累积误差。
      const last: number = src.length - 1;
      for (let i = 0; i < size; i++) {
        const pos: number = (this.offset + i) / ratio;
        const left: number = Math.floor(pos);
        const right: number = left < last ? left + 1 : last;
        const f: number = pos - left;
        samples[i] = src[left] * (1 - f) + src[right] * f;
      }
    }
    for (let i = 0; i < size; i++) {
      let v: number = samples[start + i];
      if (v > 1) {
        v = 1;
      } else if (v < -1) {
        v = -1;
      }
      out[i] = Math.round(v * 32767);
    }
    this.offset += size;
    return out.buffer;
  }
}
