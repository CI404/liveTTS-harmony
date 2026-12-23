import { router, promptAction } from '@kit.ArkUI';
import { common } from '@kit.AbilityKit';
import { AppColors } from '../theme/AppTheme';
import { InferenceMode } from '../services/InferenceMode';
import { CloudLlmEngine, CloudLlmView } from '../services/CloudLlmEngine';
import { DiagLog } from '../services/DiagLog';

/**
 * 本页颜色别名（唯一真源：`theme/AppTheme.ets`）。
 * 页面里不写任何裸色值 —— `_tools/verify-ux-contrast.mjs` 会断言。
 */
class Skin {
  static readonly sidePad: number = 28;
  static readonly bg: string = AppColors.bg;
  static readonly panel: string = AppColors.panel;
  static readonly panelActive: string = AppColors.panelActive;
  static readonly panelSoft: string = AppColors.panelSoft;
  static readonly field: string = AppColors.field;
  static readonly line: string = AppColors.line;
  static readonly accent: string = AppColors.accent;
  static readonly onAccent: string = AppColors.onAccent;
  static readonly gold: string = AppColors.gold;
  static readonly warn: string = AppColors.warn;
  static readonly textMain: string = AppColors.textMain;
  static readonly textSub: string = AppColors.textSub;
  static readonly textDim: string = AppColors.textDim;
  static readonly textFaint: string = AppColors.textFaint;
  static readonly rCard: number = 16;
  static readonly btn: number = 40;
}

/**
 * 云端对话设置页（**仅联网版 cloud flavor 显示**）。
 *
 * 入口：角色卡页（设置集）→「云端对话」→ pages/CloudLlmSettings
 * （Cards 里由 `InferenceMode.isCloudFlavor()` 门控；商店版不渲染入口）。
 *
 * 内容：
 *   - 当前模式 / 就绪状态（本地模式下可预先配置，但不会发请求）；
 *   - Base URL / Model（OpenAI 兼容 POST {baseUrl}/chat/completions）；
 *   - API Key（密文输入；只存本机安全存储，不进 llm_cloud.json / 日志）；
 *   - 超时（5–120 秒）、失败回落本地开关；
 *   - 「保存配置」「测试连接」；首次使用 / 更换端点后弹隐私说明（对话会发送给端点 XXX）。
 *
 * local flavor：页面即使被深链，也只显示「纯本地版本」，不初始化、不读取云端配置与 Key。
 */
@Entry
@Component
struct CloudLlmSettings {
  /** 当前构建是否联网版（cloud flavor） */
  @State cloudAllowed: boolean = false;
  /** 当前模式是否为联网模式 */
  @State gateOpen: boolean = false;
  /** 当前模式名（展示用） */
  @State modeLabel: string = '';
  /** 云端对话是否就绪 */
  @State ready: boolean = false;
  /** 配置是否齐全（Base URL / Model / Key） */
  @State configured: boolean = false;
  /** 输入框草稿 */
  @State baseUrl: string = '';
  @State model: string = '';
  @State timeoutSec: string = '30';
  /** 失败回落本地开关 */
  @State fallbackLocal: boolean = true;
  /** 是否已同意隐私说明 */
  @State privacyAccepted: boolean = false;
  /** 是否已有 API Key（不展示 Key 本身） */
  @State hasApiKey: boolean = false;
  /** Key 存储方式说明 */
  @State keyStorageNote: string = '';
  /** API Key 输入草稿（密文；刷新后清空） */
  @State keyDraft: string = '';
  /** 隐私说明文案（含当前端点） */
  @State privacyText: string = '';
  /** 工具调用模式：auto（先 tools，失败降级注入）/ prompt（仅提示词）/ off（关闭） */
  @State toolMode: string = 'auto';
  /** 实际发送的 system prompt 预览（只读） */
  @State systemPreview: string = '';
  /** 是否正在测试连接 */
  @State testing: boolean = false;
  /** 页内提示 */
  @State note: string = '';

  aboutToAppear(): void {
    this.cloudAllowed = InferenceMode.isCloudFlavor();
    if (!this.cloudAllowed) {
      // local flavor：不初始化、不读取任何云端配置或密钥
      return;
    }
    this.loadPage();
  }

  onPageShow(): void {
    if (this.cloudAllowed) {
      this.refresh();
    }
  }

  private async loadPage(): Promise<void> {
    if (!this.cloudAllowed) {
      return;
    }
    try {
      const ctx = this.getUIContext().getHostContext() as common.UIAbilityContext;
      if (ctx) {
        if (!InferenceMode.isLoaded()) {
          InferenceMode.init(ctx.filesDir, null);
        }
        // 传入真实日志出口：设置页里的保存/隐私/Key 操作要能在 diag.log 里看到（Key 只记 store 方式）。
        await CloudLlmEngine.init(ctx, (m: string): void => {
          DiagLog.write(ctx.filesDir, m);
        });
      }
    } catch (e) { /* 读不到上下文按默认值展示，保存时会提示写入失败 */ }
    this.refresh();
  }

  private refresh(): void {
    this.cloudAllowed = InferenceMode.isCloudFlavor();
    if (!this.cloudAllowed) {
      return;
    }
    this.gateOpen = InferenceMode.current() === InferenceMode.CLOUD;
    this.modeLabel = InferenceMode.currentLabel();
    const v: CloudLlmView = CloudLlmEngine.view();
    this.ready = v.ready;
    this.configured = v.configured;
    this.baseUrl = v.baseUrl;
    this.model = v.model;
    this.timeoutSec = String(Math.round(v.timeoutMs / 1000));
    this.fallbackLocal = v.fallbackLocal;
    this.privacyAccepted = v.privacyAccepted;
    this.hasApiKey = v.hasApiKey;
    this.toolMode = v.toolMode;
    this.keyStorageNote = CloudLlmEngine.keyStorageNote();
    this.keyDraft = '';
    this.privacyText = CloudLlmEngine.privacyMessageFor(this.baseUrl, this.model);
    this.systemPreview = CloudLlmEngine.previewSystemPromptFor(this.toolMode);
  }

  private statusText(): string {
    if (!this.cloudAllowed) {
      return '';
    }
    if (!this.gateOpen) {
      return '当前为' + this.modeLabel + '：云端对话不会生效，也不会发送任何请求。可在「推理方式」切到联网模式后再使用。';
    }
    if (!this.hasApiKey) {
      return '尚未保存 API Key：不会发送任何请求。';
    }
    if (!this.privacyAccepted) {
      return '尚未同意隐私说明：不会发送任何请求。';
    }
    if (!this.configured) {
      return '配置不完整，请检查 Base URL 与 Model。';
    }
    if (!this.ready) {
      return '当前不可用（请检查模式与配置）。';
    }
    return '已就绪：对话会发送给端点 ' + this.baseUrl;
  }

  private modeHint(): string {
    if (this.gateOpen) {
      return '当前为联网模式：配置完整并同意隐私说明后，对话会走云端；失败/超时可按下方开关回落本地。';
    }
    return '当前为' + this.modeLabel + '：可预先填写配置，但不会发送任何云端请求。';
  }

  // ---- 保存 / 测试 / 隐私 ----

  /**
   * 统一反馈：页内 note（显示在「保存配置」按钮下方）+ Toast。
   * 真机 bug 复盘：旧版 note 只渲染在整页最底部（超长 system prompt 预览之后）+ 保存流程没有 Toast，
   * 校验失败/写入失败时用户点「保存配置」完全看不到反应，被当成「保存不了」。
   * 注意：输入框 onChange 不再清空 note —— refresh() 回填输入框也会触发 onChange，
   * 旧实现会把刚显示的保存结果/错误立即清掉（真机复现：Toast 有、页内提示瞬间消失）。
   */
  private notify(msg: string): void {
    this.note = msg;
    if (msg.length > 0) {
      try {
        promptAction.showToast({ message: msg, duration: 2500 });
      } catch (e) { /* 无 UI 上下文时至少保留页内 note */ }
    }
  }

  private parseTimeoutSec(): number {
    const sec: number = Number(this.timeoutSec.trim());
    if (!Number.isFinite(sec)) {
      return NaN;
    }
    return sec;
  }

  private timeoutError(): string {
    if (!this.cloudAllowed) {
      return '';
    }
    const sec: number = this.parseTimeoutSec();
    const min: number = CloudLlmEngine.MIN_TIMEOUT_MS / 1000;
    const max: number = CloudLlmEngine.MAX_TIMEOUT_MS / 1000;
    if (!Number.isFinite(sec) || sec < min || sec > max) {
      return '超时范围为 ' + min + '–' + max + ' 秒';
    }
    return '';
  }

  /** 保存当前草稿（含 Key；Key 输入框留空表示不修改） */
  private async saveDraft(): Promise<boolean> {
    if (!this.cloudAllowed) {
      this.notify('当前安装包不支持云端对话');
      return false;
    }
    const terr: string = this.timeoutError();
    if (terr.length > 0) {
      this.notify(terr);
      return false;
    }
    const sec: number = this.parseTimeoutSec();
    const err: string = CloudLlmEngine.saveConfig(this.baseUrl, this.model,
      Math.round(sec * 1000), this.fallbackLocal, this.toolMode);
    if (err.length > 0 && err.indexOf('已保存') !== 0) {
      this.notify(err);
      return false;
    }
    if (this.keyDraft.trim().length > 0) {
      const kerr: string = await CloudLlmEngine.setApiKey(this.keyDraft);
      if (kerr.length > 0) {
        this.notify(kerr);
        return false;
      }
    }
    this.refresh();
    if (err.length > 0) {
      this.notify(err);
      return false;
    }
    return true;
  }

  /**
   * 「保存配置」：只依赖 cloudAllowed（= cloud flavor），**不依赖当前是否联网模式**（gateOpen）。
   * 本地模式下也允许预先保存配置；聊天是否走云端由 InferenceMode.current() 在运行时另行门控。
   */
  private async onSave(): Promise<void> {
    if (!this.cloudAllowed) {
      this.notify('当前安装包不支持云端对话');
      return;
    }
    this.note = '';
    const ok: boolean = await this.saveDraft();
    if (!ok) {
      return; // saveDraft() 已经用 note + Toast 给出可见提示
    }
    const v: CloudLlmView = CloudLlmEngine.view();
    if (v.configured && !v.privacyAccepted) {
      this.notify('配置已保存，请同意隐私说明');
      this.confirmPrivacy((): void => {
        this.refresh();
        this.notify('已保存配置并同意隐私说明：联网模式下云端对话生效');
      });
      return;
    }
    if (this.hasApiKey && CloudLlmEngine.keyStorageMode() === 'prefs') {
      this.notify('已保存配置；API Key 已降级为应用沙箱偏好存储（HUKS 不可用，待加固）');
      return;
    }
    this.notify(this.hasApiKey ? '已保存配置' : '已保存配置（尚未保存 API Key，不会发送请求）');
  }

  private async onTest(): Promise<void> {
    if (!this.cloudAllowed || this.testing) {
      return;
    }
    const ok: boolean = await this.saveDraft();
    if (!ok) {
      return;
    }
    if (!CloudLlmEngine.hasApiKey()) {
      this.notify('请先填写 API Key 并保存');
      return;
    }
    if (!CloudLlmEngine.isPrivacyAccepted()) {
      this.notify('测试前请先同意隐私说明（会向端点发送一条简短测试消息）');
      this.confirmPrivacy((): void => {
        this.runTest();
      });
      return;
    }
    await this.runTest();
  }

  private async runTest(): Promise<void> {
    if (!this.cloudAllowed || this.testing) {
      return;
    }
    this.testing = true;
    this.note = '正在测试连接…';
    const msg: string = await CloudLlmEngine.testConnection();
    this.testing = false;
    this.refresh();
    this.notify(msg);
  }

  private async onClearKey(): Promise<void> {
    if (!this.cloudAllowed) {
      return;
    }
    const err: string = await CloudLlmEngine.setApiKey('');
    this.refresh();
    this.notify(err.length > 0 ? err : '已清除 API Key');
  }

  /** 首次使用 / 更换端点：弹隐私说明（明确「对话会发送给端点 XXX」），同意后才落盘 */
  private confirmPrivacy(after: () => void): void {
    if (!this.cloudAllowed) {
      return;
    }
    AlertDialog.show({
      title: '云端对话隐私说明',
      message: CloudLlmEngine.privacyMessage(),
      autoCancel: false,
      primaryButton: {
        value: '取消',
        action: () => {
          this.notify('未同意隐私说明：不会发送任何云端请求');
        }
      },
      secondaryButton: {
        value: '我已知晓并同意',
        action: () => {
          this.acceptPrivacyThen(after);
        }
      }
    });
  }

  private async acceptPrivacyThen(after: () => void): Promise<void> {
    if (!this.cloudAllowed) {
      return;
    }
    const saved: boolean = await CloudLlmEngine.acceptPrivacy();
    this.refresh();
    if (!saved) {
      this.notify('已同意，但写入文件失败（重启后需重新确认）');
      return;
    }
    after();
  }

  private onBaseUrlChange(v: string): void {
    if (!this.cloudAllowed) {
      return;
    }
    this.baseUrl = v;
    this.updatePrivacyText();
  }

  /** 隐私卡文案跟随草稿端点/模型（仍要求 cloud flavor；供 @Builder 调用以避免直接引用服务常量） */
  private updatePrivacyText(): void {
    if (!this.cloudAllowed) {
      return;
    }
    this.privacyText = CloudLlmEngine.privacyMessageFor(this.baseUrl, this.model);
  }

  private onToolMode(v: string): void {
    if (!this.cloudAllowed) {
      return;
    }
    this.toolMode = v;
    this.systemPreview = CloudLlmEngine.previewSystemPromptFor(this.toolMode);
  }

  private toolModeDesc(): string {
    if (this.toolMode === 'auto') {
      return '自动（推荐）：随请求发送 OpenAI tools（function calling）；端点不支持或首轮失败时自动降级为提示词注入模式。';
    }
    if (this.toolMode === 'prompt') {
      return '仅提示词：不发送 tools；请求前把联网智能查询到的工具结果（system/tool 文本）注入到 user 消息前。';
    }
    return '关闭：不发送 tools、也不注入工具结果；模型不得编造天气/汇率等实时数据。';
  }

  // ---- UI ----

  @Builder
  TopBar() {
    Row() {
      Stack() {
        Text('‹')
          .fontSize(22)
          .fontColor(Skin.textMain)
      }
      .width(Skin.btn)
      .height(Skin.btn)
      .alignContent(Alignment.Center)
      .backgroundColor(Skin.panelSoft)
      .borderRadius(Skin.btn / 2)
      .onClick(() => {
        router.back();
      })

      Text('云端对话')
        .fontSize(17)
        .fontWeight(FontWeight.Medium)
        .fontColor(Skin.textMain)
        .margin({ left: 12 })
        .layoutWeight(1)
    }
    .width('100%')
    .alignItems(VerticalAlign.Center)
    .padding({ left: Skin.sidePad, right: Skin.sidePad, top: 12, bottom: 8 })
  }

  @Builder
  SectionTitle(title: string) {
    Text(title)
      .fontSize(13)
      .fontWeight(FontWeight.Medium)
      .fontColor(Skin.textMain)
      .margin({ top: 22, bottom: 8 })
  }

  @Builder
  LocalOnlyCard() {
    Column() {
      Text('纯本地版本')
        .fontSize(15)
        .fontWeight(FontWeight.Medium)
        .fontColor(Skin.textMain)
      Text('这个安装包不申请网络权限，不包含云端对话（OpenAI 兼容 API）。所有能力都在本机运行；'
        + '如需云端对话请使用单独分发的联网版。')
        .fontSize(12)
        .lineHeight(20)
        .fontColor(Skin.textSub)
        .margin({ top: 8 })
    }
    .width('100%')
    .alignItems(HorizontalAlign.Start)
    .padding({ left: 16, right: 16, top: 14, bottom: 14 })
    .backgroundColor(Skin.panel)
    .borderRadius(Skin.rCard)
    .margin({ top: 12 })
  }

  @Builder
  ModeCard() {
    Column() {
      Row() {
        Text('当前模式')
          .fontSize(11)
          .fontColor(Skin.textDim)
          .layoutWeight(1)
        Text(this.modeLabel)
          .fontSize(11)
          .fontColor(this.gateOpen ? Skin.accent : Skin.warn)
      }
      .width('100%')

      Text(this.statusText())
        .fontSize(12)
        .lineHeight(20)
        .fontColor(Skin.textSub)
        .margin({ top: 6 })

      Text(this.modeHint())
        .fontSize(11)
        .lineHeight(18)
        .fontColor(Skin.textDim)
        .margin({ top: 6 })
    }
    .width('100%')
    .alignItems(HorizontalAlign.Start)
    .padding({ left: 16, right: 16, top: 14, bottom: 14 })
    .backgroundColor(Skin.panel)
    .borderRadius(Skin.rCard)
    .margin({ top: 8 })
  }

  @Builder
  EndpointCard() {
    Column() {
      Text('Base URL')
        .fontSize(12)
        .fontColor(Skin.textDim)
      TextInput({ text: this.baseUrl, placeholder: 'https://api.openai.com/v1' })
        .height(44)
        .fontSize(14)
        .fontColor(Skin.textMain)
        .placeholderColor(Skin.textDim)
        .backgroundColor(Skin.field)
        .borderRadius(12)
        .padding({ left: 12, right: 12 })
        .maxLength(512)
        .margin({ top: 6 })
        .onChange((v: string) => {
          this.onBaseUrlChange(v);
        })
      Text('需以 https:// 开头；兼容 OpenAI 的 POST {baseUrl}/chat/completions；不能带账号、查询串或片段。')
        .fontSize(10)
        .lineHeight(16)
        .fontColor(Skin.textDim)
        .margin({ top: 6 })
      Text('可填国内 OpenAI 兼容端点（示例，并非硬编码，用户自选）：DeepSeek https://api.deepseek.com/v1、'
        + '通义千问 https://dashscope.aliyuncs.com/compatible-mode/v1 等；模型名与 Key 以服务商文档为准。')
        .fontSize(10)
        .lineHeight(16)
        .fontColor(Skin.textDim)
        .margin({ top: 4 })

      Text('Model')
        .fontSize(12)
        .fontColor(Skin.textDim)
        .margin({ top: 14 })
      TextInput({ text: this.model, placeholder: '例如 gpt-4o-mini' })
        .height(44)
        .fontSize(14)
        .fontColor(Skin.textMain)
        .placeholderColor(Skin.textDim)
        .backgroundColor(Skin.field)
        .borderRadius(12)
        .padding({ left: 12, right: 12 })
        .maxLength(128)
        .margin({ top: 6 })
        .onChange((v: string) => {
          this.model = v;
          this.updatePrivacyText();
        })
    }
    .width('100%')
    .alignItems(HorizontalAlign.Start)
    .padding({ left: 16, right: 16, top: 14, bottom: 14 })
    .backgroundColor(Skin.panel)
    .borderRadius(Skin.rCard)
    .margin({ top: 8 })
  }

  @Builder
  KeyCard() {
    Column() {
      Row() {
        Text('API Key')
          .fontSize(13)
          .fontWeight(FontWeight.Medium)
          .fontColor(Skin.textMain)
          .layoutWeight(1)
        Text(this.hasApiKey ? '已保存' : '未保存')
          .fontSize(11)
          .fontColor(this.hasApiKey ? Skin.accent : Skin.warn)
      }
      .width('100%')

      TextInput({
        text: this.keyDraft,
        placeholder: this.hasApiKey ? '已保存（留空表示不修改）' : '粘贴 API Key（仅保存在本机）'
      })
        .type(InputType.Password)
        .height(44)
        .fontSize(14)
        .fontColor(Skin.textMain)
        .placeholderColor(Skin.textDim)
        .backgroundColor(Skin.field)
        .borderRadius(12)
        .padding({ left: 12, right: 12 })
        .maxLength(4096)
        .margin({ top: 8 })
        .onChange((v: string) => {
          this.keyDraft = v;
        })

      Row({ space: 10 }) {
        Button('保存配置')
          .height(42)
          .fontSize(14)
          .fontWeight(FontWeight.Medium)
          .fontColor(Skin.onAccent)
          .backgroundColor(Skin.accent)
          .borderRadius(12)
          .layoutWeight(1)
          .onClick(() => {
            this.onSave();
          })
        Button(this.testing ? '测试中…' : '测试连接')
          .height(42)
          .fontSize(14)
          .fontWeight(FontWeight.Medium)
          .fontColor(Skin.textMain)
          .backgroundColor(Skin.panelSoft)
          .borderRadius(12)
          .layoutWeight(1)
          .enabled(!this.testing)
          .onClick(() => {
            this.onTest();
          })
      }
      .width('100%')
      .margin({ top: 10 })

      if (this.note.length > 0) {
        Text(this.note)
          .fontSize(12)
          .lineHeight(20)
          .fontColor(Skin.warn)
          .width('100%')
          .margin({ top: 10 })
      }

      if (this.hasApiKey) {
        Button('清除已保存的 Key')
          .height(36)
          .fontSize(12)
          .fontColor(Skin.warn)
          .backgroundColor(Skin.panelSoft)
          .borderRadius(10)
          .margin({ top: 8 })
          .onClick(() => {
            this.onClearKey();
          })
      }

      Text(this.keyStorageNote)
        .fontSize(11)
        .lineHeight(18)
        .fontColor(Skin.textSub)
        .margin({ top: 10 })

      Text('API Key 只保存在本机（优先系统密钥库 HUKS），不会写入 llm_cloud.json、日志或 chat.log，'
        + '也不会发送给除上述端点之外的任何服务。')
        .fontSize(10)
        .lineHeight(16)
        .fontColor(Skin.textDim)
        .margin({ top: 6 })
    }
    .width('100%')
    .alignItems(HorizontalAlign.Start)
    .padding({ left: 16, right: 16, top: 14, bottom: 14 })
    .backgroundColor(Skin.panel)
    .borderRadius(Skin.rCard)
    .margin({ top: 12 })
  }

  @Builder
  OptionsCard() {
    Column() {
      Row() {
        Column() {
          Text('请求超时（秒）')
            .fontSize(12)
            .fontColor(Skin.textDim)
          Text('5–120 秒；超时/断网/HTTP 错误会按下方开关处理。')
            .fontSize(10)
            .lineHeight(16)
            .fontColor(Skin.textDim)
            .margin({ top: 3 })
        }
        .alignItems(HorizontalAlign.Start)
        .layoutWeight(1)

        TextInput({ text: this.timeoutSec, placeholder: '30' })
          .type(InputType.Number)
          .width(76)
          .height(40)
          .fontSize(14)
          .fontColor(Skin.textMain)
          .placeholderColor(Skin.textDim)
          .backgroundColor(Skin.field)
          .borderRadius(10)
          .padding({ left: 10, right: 10 })
          .maxLength(4)
          .textAlign(TextAlign.Center)
          .onChange((v: string) => {
            this.timeoutSec = v;
          })
      }
      .width('100%')
      .alignItems(VerticalAlign.Center)

      Row() {
        Column() {
          Text('失败时自动回落本地')
            .fontSize(13)
            .fontWeight(FontWeight.Medium)
            .fontColor(Skin.textMain)
          Text('云端失败/超时/断网时切到本地人格模型并提示「云端失败，已切本地」；关闭后只显示错误。')
            .fontSize(11)
            .lineHeight(17)
            .fontColor(Skin.textSub)
            .margin({ top: 4 })
        }
        .alignItems(HorizontalAlign.Start)
        .layoutWeight(1)

        Toggle({ type: ToggleType.Switch, isOn: this.fallbackLocal })
          .selectedColor(Skin.accent)
          .margin({ left: 10 })
          .onChange((v: boolean) => {
            this.fallbackLocal = v;
          })
      }
      .width('100%')
      .alignItems(VerticalAlign.Top)
      .margin({ top: 14 })
    }
    .width('100%')
    .alignItems(HorizontalAlign.Start)
    .padding({ left: 16, right: 16, top: 14, bottom: 14 })
    .backgroundColor(Skin.panel)
    .borderRadius(Skin.rCard)
    .margin({ top: 12 })
  }

  @Builder
  PrivacyCard() {
    Column() {
      Text('首次使用隐私说明')
        .fontSize(13)
        .fontWeight(FontWeight.Medium)
        .fontColor(Skin.textMain)
      Text(this.privacyText)
        .fontSize(11)
        .lineHeight(18)
        .fontColor(Skin.textSub)
        .margin({ top: 8 })
      Text(this.privacyAccepted
        ? '已同意隐私说明：首次使用前不再重复弹窗；更换端点后会重新确认。'
        : '尚未同意：点击「保存配置」或「测试连接」时会弹出确认，同意前不会发送任何请求。')
        .fontSize(10)
        .lineHeight(16)
        .fontColor(Skin.textDim)
        .margin({ top: 8 })
    }
    .width('100%')
    .alignItems(HorizontalAlign.Start)
    .padding({ left: 16, right: 16, top: 14, bottom: 14 })
    .backgroundColor(Skin.panel)
    .borderRadius(Skin.rCard)
    .margin({ top: 12 })
  }

  @Builder
  ToolModeChip(mode: string, label: string) {
    Text(label)
      .fontSize(13)
      .fontWeight(this.toolMode === mode ? FontWeight.Medium : FontWeight.Normal)
      .fontColor(this.toolMode === mode ? Skin.onAccent : Skin.textMain)
      .textAlign(TextAlign.Center)
      .padding({ top: 9, bottom: 9 })
      .layoutWeight(1)
      .backgroundColor(this.toolMode === mode ? Skin.accent : Skin.field)
      .borderRadius(10)
      .onClick(() => {
        this.onToolMode(mode);
      })
  }

  @Builder
  ToolsCard() {
    Column() {
      Text('工具调用')
        .fontSize(13)
        .fontWeight(FontWeight.Medium)
        .fontColor(Skin.textMain)
      Text('工具清单：weather（天气，参数 city 可选）/ time（时间，无参）/ wiki（百科，参数 query）/ fx（汇率，参数 from/to）/ '
        + 'calc（算式，参数 expr）/ unit（单位换算，参数 value/from/to）。工具 id 与参数不随数据源变化；'
        + '数据源由「联网智能」设置决定，结果会标明来源或不可用说明。')
        .fontSize(11)
        .lineHeight(18)
        .fontColor(Skin.textSub)
        .margin({ top: 6 })

      Row({ space: 8 }) {
        this.ToolModeChip('auto', '自动')
        this.ToolModeChip('prompt', '仅提示词')
        this.ToolModeChip('off', '关闭')
      }
      .width('100%')
      .margin({ top: 10 })

      Text(this.toolModeDesc())
        .fontSize(11)
        .lineHeight(18)
        .fontColor(Skin.textSub)
        .margin({ top: 8 })
      Text('自动模式还会做一次安全降级：若端点返回 400/404/422/500/501 或流式错误，会改用「仅提示词」重试一次；'
        + '仍失败才按「失败回落本地」处理。工具结果只来自用户已在「联网智能」里开启的工具。')
        .fontSize(10)
        .lineHeight(16)
        .fontColor(Skin.textDim)
        .margin({ top: 6 })
    }
    .width('100%')
    .alignItems(HorizontalAlign.Start)
    .padding({ left: 16, right: 16, top: 14, bottom: 14 })
    .backgroundColor(Skin.panel)
    .borderRadius(Skin.rCard)
    .margin({ top: 8 })
  }

  @Builder
  PreviewCard() {
    Column() {
      Text('环境说明预览（只读）')
        .fontSize(13)
        .fontWeight(FontWeight.Medium)
        .fontColor(Skin.textMain)
      Text('实际发送给云端模型的 system prompt：角色人格 → 运行环境/身份 → 输出格式 → 可用工具与调用模式 → 事实与安全。'
        + '切换上方「自动 / 仅提示词 / 关闭」会实时更新；保存配置后生效。')
        .fontSize(11)
        .lineHeight(18)
        .fontColor(Skin.textSub)
        .margin({ top: 6 })
      Text(this.systemPreview)
        .fontSize(11)
        .lineHeight(17)
        .fontColor(Skin.textSub)
        .margin({ top: 10 })
    }
    .width('100%')
    .alignItems(HorizontalAlign.Start)
    .padding({ left: 16, right: 16, top: 14, bottom: 14 })
    .backgroundColor(Skin.panel)
    .borderRadius(Skin.rCard)
    .margin({ top: 8 })
  }

  build() {
    Column() {
      this.TopBar()

      Scroll() {
        Column() {
          if (!this.cloudAllowed) {
            this.LocalOnlyCard()
          } else {
            this.ModeCard()
            this.SectionTitle('端点与模型')
            this.EndpointCard()
            this.SectionTitle('API Key')
            this.KeyCard()
            this.SectionTitle('超时与回落')
            this.OptionsCard()
            this.SectionTitle('工具调用')
            this.ToolsCard()
            this.SectionTitle('隐私')
            this.PrivacyCard()
            this.SectionTitle('环境说明预览')
            this.PreviewCard()
          }
        }
        .width('100%')
        .alignItems(HorizontalAlign.Start)
        .padding({ left: Skin.sidePad, right: Skin.sidePad, top: 4, bottom: 28 })
      }
      .width('100%')
      .layoutWeight(1)
      .scrollBar(BarState.Off)
      .edgeEffect(EdgeEffect.Spring)
      .align(Alignment.Top)
    }
    .width('100%')
    .height('100%')
    .backgroundColor(Skin.bg)
  }
}
