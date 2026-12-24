import { SpeechInput } from './SpeechInput';

/** 管理权限、初始化和 UI 录音状态。只有用户主动结束才直接发送。 */
export class VoiceInputController {
  private speech: SpeechInput = new SpeechInput();
  private generation: number = 0;
  private pending: boolean = false;
  private stopping: boolean = false;
  private active: boolean = false;
  onState: ((listening: boolean) => void) | null = null;
  onDraft: ((text: string) => void) | null = null;

  private update(value: boolean): void {
    this.active = value;
    if (this.onState !== null) {
      this.onState(value);
    }
  }

  async toggle(permission: () => Promise<boolean>, report: (s: string) => void,
    submit: (text: string) => Promise<void>): Promise<void> {
    if (this.stopping || this.pending) {
      return;
    }
    if (this.active) {
      this.stopping = true;
      this.update(false);
      report('正在完成识别…');
      await this.speech.stop();
      return;
    }
    this.pending = true;
    const gen: number = ++this.generation;
    try {
      const allowed: boolean = await permission();
      if (gen !== this.generation) {
        return;
      }
      if (!allowed) {
        report('需要麦克风权限才能语音输入');
        return;
      }
      if (!this.speech.isReady()) {
        report('语音识别初始化中…');
        await this.speech.init();
      }
      if (gen !== this.generation) {
        return;
      }
      await this.speech.start((text: string, final: boolean) => {
        if (gen === this.generation) {
          report('识别中: ' + text);
        }
      }, (text: string, error: string) => {
        if (gen !== this.generation) {
          return;
        }
        const send: boolean = this.stopping;
        this.stopping = false;
        this.update(false);
        if (error.length > 0 || text.length === 0) {
          report(error || '没听清，请再试一次');
        } else if (send) {
          submit(text).catch((e: Error) => report('发送失败: ' + e.message));
        } else if (this.onDraft !== null) {
          this.onDraft(text);
          report('识别结束，请确认后发送');
        }
      });
      if (gen === this.generation && this.speech.isListening()) {
        this.update(true);
        report('请说话…（再点一次结束）');
      }
    } catch (e) {
      if (gen === this.generation) {
        this.update(false);
        report('语音输入失败: ' + (e as Error).message);
      }
    } finally {
      this.pending = false;
    }
  }

  cancel(): void {
    this.generation++;
    this.stopping = false;
    this.update(false);
    this.speech.cancel().catch(() => {});
  }

  destroy(): void {
    this.onState = null;
    this.onDraft = null;
    this.generation++;
    this.speech.destroy().catch(() => {});
  }
}
