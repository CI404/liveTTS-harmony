/** Web 口型帧。两种宿主共用帧间隔、归一化和幅度上限。 */
export class LipEnvelope {
  static readonly FRAME_MS: number = 20;

  static fromPcm(pcm: Float32Array, sr: number): number[] {
    const hop: number = Math.max(1, Math.floor(sr * (LipEnvelope.FRAME_MS / 1000)));
    const n: number = Math.floor(pcm.length / hop);
    const env: number[] = [];
    let max: number = 1e-6;
    for (let i = 0; i < n; i++) {
      let sum: number = 0;
      const base: number = i * hop;
      for (let j = 0; j < hop; j++) {
        const v: number = pcm[base + j];
        sum += v * v;
      }
      const r: number = Math.sqrt(sum / hop);
      env.push(r);
      if (r > max) {
        max = r;
      }
    }
    for (let k = 0; k < env.length; k++) {
      env[k] = Math.round((env[k] / max) * 0.85 * 100) / 100;
    }
    return env;
  }
}
