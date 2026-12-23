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
  /** 最近一次识别到的文本（onResult 会多次回调，取 isFinal 的那次） */
  private text: string = '';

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
      this.engine = await speechRecognizer.createEngine({
        language: 'zh-CN',
        online: 1,        // 1 = 离线模式（当前仅支持离模）
      });
      return 'ASR 就绪';
    } catch (e) {
      const err = e as BusinessError;
      this.engine = null;
      throw new Error('ASR 初始化失败: ' + err.message);
    }
  }

  /**
   * 开始收音识别。
   * @param onText 每次拿到识别结果时回调（可能是中间结果）
   */
  async start(onText: (t: string, final: boolean) => void): Promise<void> {
    if (this.engine === null) {
      throw new Error('ASR 未初始化');
    }
    if (this.listening) {
      return;
    }
    this.text = '';
    this.sessionId = 's' + Date.now().toString();

    // 1) 挂监听
    this.engine.setListener({
      onStart: (sid: string, eventMessage: string) => { /* 开始 */ },
      onEvent: (sid: string, eventCode: number, eventMessage: string) => { /* 中间事件 */ },
      onResult: (sid: string, result: speechRecognizer.SpeechRecognitionResult) => {
        if (result.result && result.result.length > 0) {
          this.text = result.result;
          onText(this.text, result.isFinal);
        }
      },
      onComplete: (sid: string, eventMessage: string) => {
        this.listening = false;
      },
      onError: (sid: string, errorCode: number, errorMessage: string) => {
        this.listening = false;
      },
    });

    // 2) 启动识别会话
    this.engine.startListening({
      sessionId: this.sessionId,
      audioInfo: {
        audioType: 'pcm',
        sampleRate: 16000,
        soundChannel: 1,
        sampleBit: 16,
      },
    });

    // 3) 开麦克风，边录边喂
    try {
      this.capturer = await audio.createAudioCapturer({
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

      this.capturer.on('readData', (buffer: ArrayBuffer) => {
        if (!this.listening || this.engine === null) {
          return;
        }
        try {
          this.engine.writeAudio(this.sessionId, new Uint8Array(buffer));
        } catch (e) { /* 单帧失败不影响整体 */ }
      });

      this.listening = true;
      await this.capturer.start();
    } catch (e) {
      const err = e as BusinessError;
      this.listening = false;
      await this.releaseCapturer();
      throw new Error('麦克风打开失败: ' + err.message);
    }
  }

  /** 结束录音并收尾（最终文本通过 onResult 给过了，这里返回累计值） */
  async stop(): Promise<string> {
    if (!this.listening) {
      return this.text;
    }
    this.listening = false;
    await this.releaseCapturer();
    try {
      if (this.engine !== null && this.sessionId.length > 0) {
        this.engine.finish(this.sessionId);
      }
    } catch (e) { /* 忽略 */ }
    return this.text;
  }

  /** 取消本次识别（不采用结果） */
  async cancel(): Promise<void> {
    this.listening = false;
    this.text = '';
    await this.releaseCapturer();
    try {
      if (this.engine !== null && this.sessionId.length > 0) {
        this.engine.cancel(this.sessionId);
      }
    } catch (e) { /* 忽略 */ }
  }

  private async releaseCapturer(): Promise<void> {
    if (this.capturer === null) {
      return;
    }
    try {
      await this.capturer.stop();
    } catch (e) { /* 忽略 */ }
    try {
      this.capturer.off('readData');
      await this.capturer.release();
    } catch (e) { /* 忽略 */ }
    this.capturer = null;
  }

  /** 彻底释放引擎（退出或切卡时） */
  async destroy(): Promise<void> {
    await this.cancel();
    if (this.engine !== null) {
      try {
        this.engine.shutdown();
      } catch (e) { /* 忽略 */ }
      this.engine = null;
    }
  }
}
