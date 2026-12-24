import { speechRecognizer } from '@kit.CoreSpeechKit';
import { audio } from '@kit.AudioKit';
import { BusinessError } from '@kit.BasicServicesKit';

/**
 * 端侧语音输入：麦克风 -> 中文 ASR。
 *
 * 用的是 `@kit.CoreSpeechKit` 的 speechRecognizer，SDK 文档明确写着
 * **"available only in Chinese and supports only the offline model"** ——
 * 也就是**完全离线的中文识别**，不需要网络。
 *
 * 数据流：AudioCapturer(16k/mono/s16) -> writeAudio -> onResult -> 文本
 */
export class SpeechInput {
  private engine: speechRecognizer.SpeechRecognitionEngine | null = null;
  private capturer: audio.AudioCapturer | null = null;
  private listening: boolean = false;
  private sessionId: string = '';
  private serial: number = 0;
  private finalText: string = '';
  private finishing: boolean = false;
  private disposed: boolean = false;
  private cleanup: Promise<void> = Promise.resolve();
  private wake: (() => void) | null = null;
  private ended: ((text: string, error: string) => void) | null = null;

  isReady(): boolean {
    return this.engine !== null;
  }

  isListening(): boolean {
    return this.listening;
  }

  /** 初始化离线识别引擎（约需几百毫秒，建议启动时预热） */
  async init(): Promise<string> {
    if (this.engine !== null) {
      return 'ASR 已就绪';
    }
    try {
      const engine = await speechRecognizer.createEngine({
        language: 'zh-CN',
        online: 1,        // 1 = 离线模式（当前仅支持离模）
      });
      if (this.disposed) {
        engine.shutdown();
        throw new Error('识别器已关闭');
      }
      this.engine = engine;
      return 'ASR 就绪';
    } catch (e) {
      const err = e as BusinessError;
      this.engine = null;
      throw new Error('ASR 初始化失败: ' + err.message);
    }
  }

  /** 仅当前会话可写入结果。旧回调、延迟创建的采集器均不得接管新会话。 */
  async start(onText: (t: string, final: boolean) => void,
    ended: (text: string, error: string) => void): Promise<void> {
    if (this.engine === null || this.disposed) {
      throw new Error('ASR 未初始化');
    }
    if (this.sessionId.length > 0) {
      throw new Error('已有识别会话');
    }
    const id: string = 's' + Date.now().toString() + '_' + (++this.serial).toString();
    this.sessionId = id;
    this.finalText = '';
    this.ended = ended;
    await this.cleanup;
    if (this.sessionId !== id || this.engine === null) {
      return;
    }
    try {
      this.engine.setListener({
        onStart: (sid: string, message: string) => {},
        onEvent: (sid: string, code: number, message: string) => {},
        onResult: (sid: string, result: speechRecognizer.SpeechRecognitionResult) => {
          if (sid !== id || id !== this.sessionId || !result.result) {
            return;
          }
          if (result.isFinal) {
            this.finalText = result.result;
          }
          onText(result.result, result.isFinal);
          if (result.isFinal && this.finishing) {
            this.complete(id, '');
          }
        },
        onComplete: (sid: string, message: string) => {
          if (sid === id) {
            this.complete(id, '');
          }
        },
        onError: (sid: string, code: number, message: string) => {
          if (sid === id) {
            this.complete(id, '识别失败，请重试 (' + code + ')');
          }
        }
      });
      this.engine.startListening({
        sessionId: id,
        audioInfo: { audioType: 'pcm', sampleRate: 16000, soundChannel: 1, sampleBit: 16 }
      });
      if (id !== this.sessionId) {
        return;
      }
      const cap = await audio.createAudioCapturer({
        streamInfo: {
          samplingRate: audio.AudioSamplingRate.SAMPLE_RATE_16000,
          channels: audio.AudioChannel.CHANNEL_1,
          sampleFormat: audio.AudioSampleFormat.SAMPLE_FORMAT_S16LE,
          encodingType: audio.AudioEncodingType.ENCODING_TYPE_RAW,
        },
        capturerInfo: {
          source: audio.SourceType.SOURCE_TYPE_MIC,
          capturerFlags: 0,
        },
      });

      if (id !== this.sessionId) {
        await this.close(cap);
        return;
      }
      this.capturer = cap;
      cap.on('readData', (buffer: ArrayBuffer) => {
        if (id === this.sessionId && this.listening && this.engine !== null) {
          try {
            this.engine.writeAudio(id, new Uint8Array(buffer));
          } catch (e) { /* 丢弃失败帧 */ }
        }
      });
      await cap.start();
      if (id === this.sessionId) {
        this.listening = !this.finishing;
      }
    } catch (e) {
      if (id === this.sessionId) {
        await this.cancel();
        throw new Error('麦克风打开失败: ' + (e as BusinessError).message);
      }
    }
  }

  private complete(id: string, error: string): void {
    if (id !== this.sessionId || id.length === 0) {
      return;
    }
    this.sessionId = '';
    this.listening = false;
    this.finishing = false;
    const notify = this.ended;
    this.ended = null;
    this.releaseCapturer();
    if (this.wake !== null) {
      this.wake();
    }
    if (notify !== null) {
      notify(error.length > 0 ? '' : this.finalText, error);
    }
  }

  /** 结束时只提交最终结果。finish 允许同步或异步回调。 */
  async stop(): Promise<void> {
    const id: string = this.sessionId;
    if (!id || this.finishing || this.engine === null) {
      return;
    }
    this.finishing = true;
    this.listening = false;
    this.releaseCapturer();
    await new Promise<void>((resolve: () => void) => {
      const timer: number = setTimeout(() => {
        if (id === this.sessionId) {
          this.complete(id, '识别超时，请重试');
          this.cancelEngine(id);
        }
      }, 2500);
      this.wake = () => {
        clearTimeout(timer);
        this.wake = null;
        resolve();
      };
      try {
        if (this.engine !== null) {
          this.engine.finish(id);
        }
        if (this.finalText.length > 0) {
          this.complete(id, '');
        }
      } catch (e) {
        this.complete(id, '结束识别失败，请重试');
        this.cancelEngine(id);
      }
    });
    await this.cleanup;
  }

  private cancelEngine(id: string): void {
    try {
      if (id && this.engine !== null) {
        this.engine.cancel(id);
      }
    } catch (e) { /* 会话已结束 */ }
  }

  async cancel(): Promise<void> {
    const id: string = this.sessionId;
    this.ended = null;
    this.finalText = '';
    this.complete(id, '');
    this.cancelEngine(id);
    await this.cleanup;
  }

  private releaseCapturer(): void {
    const cap = this.capturer;
    if (cap !== null) {
      this.capturer = null;
      this.cleanup = this.close(cap);
    }
  }

  private async close(cap: audio.AudioCapturer): Promise<void> {
    try { cap.off('readData'); } catch (e) {}
    try { await cap.stop(); } catch (e) {}
    try { await cap.release(); } catch (e) {}
  }

  async destroy(): Promise<void> {
    this.disposed = true;
    await this.cancel();
    if (this.engine !== null) {
      try { this.engine.shutdown(); } catch (e) {}
      this.engine = null;
    }
  }
}
