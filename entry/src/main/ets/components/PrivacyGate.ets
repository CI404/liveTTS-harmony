/**
 * PrivacyGate.ets —— 首次启动的隐私同意闸门（全屏覆盖，**不是** @CustomDialog）。
 *
 * 2026-12-17 从 1.0 商店版恢复进 2.0 开发主仓（docs/COMPLIANCE_RESTORE_2026-12-17.md）。
 * 恢复时按 2.0 调整了文案与色板：
 *   - 色值走 theme/AppTheme.ets 的 AppColors（2.0 UX 对比度闸门要求页面/组件不裸写色值）；
 *   - 文案覆盖 2.0 新增的本地数据（长程记忆 / 角色状态 / 每日日记 / 主动问候）与
 *     Live2D 运行时可用性；local / cloud 两种 flavor 用词不同：
 *       local（商店版）：无 INTERNET 权限，完全离线（1.0 口径）；
 *       cloud（联网版）：默认本机处理，只有用户主动选择联网模式并单独同意对应隐私说明后才发送；
 *     云端逐功能的「发送给第三方」提示仍在各自设置页（CloudLlmSettings / CloudToolsSettings /
 *     ModeSettings / OnboardingMode），本闸门不替代它们。
 *
 * ## 为什么不写 @CustomDialog
 *
 * 本项目历史踩过 CustomDialogController 注入的坑（在子组件/条件渲染里 new 出来的
 * controller 拿不到宿主、弹不出来甚至崩），所以这里按「普通自定义组件 + 全屏 Stack
 * 覆盖层」实现：由 Index 用 `if (!this.privacyAgreed) { PrivacyGate(...) }` 挂载。
 * 好处是渲染/销毁完全跟状态走，没有 controller 生命周期，也没有「弹窗被系统吞掉」
 * 的第二种失败路径。
 *
 * ## 时机（为什么由 Index 挂而不是自己抢入口）
 *
 * 合规要求：**在收集/使用任何权限之前**取得同意。Index 是应用唯一入口页，
 * 它把 boot()（加载卡、读沙箱、恢复目录授权、注册提醒）整段 gate 在同意之后；
 * 本组件只是在未同意时铺满全屏，把下层 WebView / 顶栏 / 输入栏的触摸全部吃掉。
 *
 * ## 交互
 *
 *   同意并继续 → 回调 onAgree（Index 写 privacy_agreed.txt 并启动 boot）
 *   暂不同意   → 切到第 2 态：只显示「未同意隐私政策无法使用」+ 退出应用
 *   《隐私政策》/《用户协议》 → 打开 pages/Legal 全文页（不离开本页，回来还在）
 *
 * 两个链接是**真可点**的文本（带下划线 + 主色），不是「已阅读并同意」那种
 * 把协议藏在勾选框里的做法 —— 审核会看这一点。
 */
import { router } from '@kit.ArkUI';
import { AppColors } from '../theme/AppTheme';
import { InferenceMode } from '../services/InferenceMode';

/**
 * 本页色值（唯一真源：theme/AppTheme.ets；不发明新颜色，也不裸写色值）。
 */
class Skin {
  static readonly bg: string = AppColors.bg;
  static readonly panel: string = AppColors.panel;
  static readonly panelSoft: string = AppColors.panelSoft;
  static readonly line: string = AppColors.line;
  static readonly accent: string = AppColors.accent;
  /** 主色底上的字（走深色，保证对比度） */
  static readonly onAccent: string = AppColors.onAccent;
  static readonly textMain: string = AppColors.textMain;
  static readonly textSub: string = AppColors.textSub;
  static readonly textDim: string = AppColors.textDim;
  static readonly danger: string = AppColors.danger;
  static readonly rCard: number = 18;
  static readonly rBtn: number = 14;
  static readonly sidePad: number = 24;
}

/**
 * 隐私同意覆盖层。
 *
 * 两个回调由宿主（Index）注入：
 *  - onAgree：写同意标记 + 放行启动。**写盘由宿主做**，组件只负责「用户点了同意」；
 *  - onExit：退出应用（terminateSelf）。组件不直接调 UIAbility 接口，
 *    这样它也能被别处复用（例如以后做「重新查看隐私政策」入口）。
 */
@Component
export struct PrivacyGate {
  /** 用户点了「同意并继续」 */
  onAgree: () => void = () => {};
  /** 用户点了「退出应用」（拒绝后） */
  onExit: () => void = () => {};

  /**
   * 0 = 提同意；1 = 已拒绝（只留「未同意…」+ 退出）。
   *
   * 用 @State 而不是再挂一层弹窗：拒绝态是同一张卡片换内容，
   * 不做页面跳转，用户后悔时点「重新阅读」即可原地回到 0。
   */
  @State stage: number = 0;

  /** 联网版（cloud flavor）：文案要说清楚「默认本机、主动开启联网后才发送」 */
  private cloud(): boolean {
    return InferenceMode.isCloudFlavor();
  }

  /** 打开全文页：入参走 AppStorage（本项目既有的跨页传参习惯，避免 router 参数的类型转换） */
  private openDoc(doc: string): void {
    AppStorage.setOrCreate('legalDoc', doc);
    router.pushUrl({ url: 'pages/Legal' });
  }

  // ---- 小组件 ----

  /** 正文小标题 */
  @Builder
  Head(text: string) {
    Text(text)
      .fontSize(13)
      .fontWeight(FontWeight.Medium)
      .fontColor(Skin.textMain)
      .width('100%')
      .margin({ top: 16 })
  }

  /** 正文段落 */
  @Builder
  Para(text: string) {
    Text(text)
      .fontSize(12)
      .lineHeight(21)
      .fontColor(Skin.textSub)
      .width('100%')
      .margin({ top: 5 })
  }

  /**
   * 协议链接。
   *
   * 参数是静态文案/常量，不会随状态变化，因此可以安全按值传给 @Builder
   * （@Builder 按值传参在「参数是状态变量」时才有刷新问题）。
   */
  @Builder
  DocLink(label: string, doc: string) {
    Text(label)
      .fontSize(13)
      .fontColor(Skin.accent)
      .decoration({ type: TextDecorationType.Underline, color: Skin.accent })
      // 文字按钮也要够大：上下各 8vp，左右留 4vp，避免小屏上点不中；
      // 两个链接之间留 12vp，防止误点（一个想看政策、一个想看协议）
      .padding({ left: 4, right: 4, top: 8, bottom: 8 })
      .margin({ right: 12 })
      .onClick(() => {
        this.openDoc(doc);
      })
  }

  // ---- 两态 ----

  /** 态 0：隐私保护提示 */
  @Builder
  Prompt() {
    Column() {
      Text('隐私保护提示')
        .fontSize(20)
        .fontWeight(FontWeight.Medium)
        .fontColor(Skin.textMain)
        .width('100%')

      Text('开始使用前，请花一分钟了解我们如何处理你的信息。')
        .fontSize(12)
        .lineHeight(20)
        .fontColor(Skin.textSub)
        .width('100%')
        .margin({ top: 8 })

      this.Head('一、你的数据只保存在本机')
      if (this.cloud()) {
        this.Para('LiveTTS 默认在本机运行：不开启联网模式时，不收集、不上传你的任何个人信息。'
          + '对话由本机模型生成，语音在本机合成；对话历史、长程记忆、角色状态、每日日记与提醒设置'
          + '都只保存在你的设备上。'
          + '只有你在「推理方式」中主动选择联网模式，并分别同意对应功能的隐私说明后，'
          + '才会把必要的对话内容或查询词发送给你配置的第三方服务商；你可以随时切回本地模式。')
      } else {
        this.Para('LiveTTS 没有网络权限，不收集、不上传你的任何个人信息 —— 它在技术上无法联网。'
          + '对话由本机模型生成，语音在本机合成；对话历史、长程记忆、角色状态、每日日记与提醒设置'
          + '全部只保存在你的设备上。')
      }

      this.Head('二、本机会用到的系统能力')
      this.Para('· 麦克风（语音输入）：仅在你点「语音输入」时使用，把说的话在本机转成文字；'
        + '音频不落盘、识别结束即丢弃。\n'
        + '· 文件访问（导入卡片/模型）：只读取你亲自选中的角色卡、人格模型、语音模型与 2D 外观素材。\n'
        + '· 后台代理提醒（定时提醒）：到你设定的时间弹出系统通知，内容只来自本机。'
        + (this.cloud() ? '\n· 网络访问（仅联网版）：仅在你主动开启联网模式并同意对应隐私说明后，'
          + '访问你配置的服务端点。' : ''))
      this.Para('权限只在你实际用到对应功能时申请；即使拒绝麦克风，文字输入仍可正常使用全部功能。')

      this.Head('三、关于 AI 生成内容')
      this.Para('对话回复、主动问候与朗读语音均由人工智能模型生成，属于 AI 生成合成内容'
        + (this.cloud() ? '（本地模式下由本机模型生成；联网模式下由你配置的第三方模型生成）'
          : '（由本机运行的模型生成）')
        + '。界面会持续显示「AI 生成」标识，气泡内也会标注，首次朗读前还会播放一次语音提示；'
        + '本应用不提供 AI 生成内容的导出或分享。')

      this.Head('四、关于角色外观与 Live2D 可用性')
      this.Para('角色卡、语音模型与 2D/3D 外观素材均由你自行导入或制作，应用不附带任何内置角色。'
        + '2D 外观所需的 Live2D Core 运行时不由应用内置：未自备运行时只影响 2D 外观显示（界面会给出提示），'
        + '对话、语音朗读与 3D 外观照常可用。')

      // 协议链接：两个真实可点的入口
      Row() {
        this.DocLink('《隐私政策》', 'privacy')
        this.DocLink('《用户协议》', 'agreement')
        Blank()
      }
      .width('100%')
      .margin({ top: 12 })

      Text('点击「同意并继续」，表示你已阅读并同意上述政策与协议。')
        .fontSize(11)
        .lineHeight(18)
        .fontColor(Skin.textDim)
        .width('100%')
        .margin({ top: 4 })

      Button('同意并继续')
        .width('100%')
        .height(46)
        .fontSize(15)
        .fontWeight(FontWeight.Medium)
        .fontColor(Skin.onAccent)
        .backgroundColor(Skin.accent)
        .borderRadius(Skin.rBtn)
        .margin({ top: 16 })
        .onClick(() => {
          this.onAgree();
        })

      Text('暂不同意')
        .fontSize(13)
        .fontColor(Skin.textSub)
        .textAlign(TextAlign.Center)
        .width('100%')
        .padding({ top: 12, bottom: 12 })
        .onClick(() => {
          this.stage = 1;
        })
    }
    .width('100%')
    .alignItems(HorizontalAlign.Start)
    .padding({ left: 20, right: 20, top: 22, bottom: 10 })
    .backgroundColor(Skin.panel)
    .borderRadius(Skin.rCard)
  }

  /** 态 1：拒绝 */
  @Builder
  Declined() {
    Column() {
      Text('无法继续使用')
        .fontSize(19)
        .fontWeight(FontWeight.Medium)
        .fontColor(Skin.textMain)
        .width('100%')

      Text('未同意隐私政策无法使用本应用。')
        .fontSize(13)
        .lineHeight(22)
        .fontColor(Skin.textSub)
        .width('100%')
        .margin({ top: 10 })

      Text('本应用不收集、不上传你的个人信息；但麦克风、文件访问'
        + (this.cloud() ? '、联网功能' : '')
        + '与提醒等功能都需要在你知晓并同意隐私政策后才能启用。')
        .fontSize(12)
        .lineHeight(20)
        .fontColor(Skin.textDim)
        .width('100%')
        .margin({ top: 8 })

      Button('退出应用')
        .width('100%')
        .height(46)
        .fontSize(15)
        .fontWeight(FontWeight.Medium)
        .fontColor(Skin.textMain)
        .backgroundColor(Skin.panelSoft)
        .borderRadius(Skin.rBtn)
        .margin({ top: 18 })
        .onClick(() => {
          this.onExit();
        })

      // 不把用户逼进死路：拒绝之后仍然可以回来读一遍再决定（不是暗色模式逼退）
      Text('重新阅读隐私提示')
        .fontSize(12)
        .fontColor(Skin.accent)
        .textAlign(TextAlign.Center)
        .width('100%')
        .padding({ top: 14, bottom: 12 })
        .onClick(() => {
          this.stage = 0;
        })
    }
    .width('100%')
    .alignItems(HorizontalAlign.Start)
    .padding({ left: 20, right: 20, top: 22, bottom: 10 })
    .backgroundColor(Skin.panel)
    .borderRadius(Skin.rCard)
  }

  build() {
    Stack() {
      // 遮罩层：**不透明**。既挡住下层画面，也吃掉所有触摸
      // （不同意就进不了主界面，且下层 WebView 收不到点击）。
      Column()
        .width('100%')
        .height('100%')
        .backgroundColor(Skin.bg)

      Scroll() {
        Column() {
          if (this.stage === 0) {
            this.Prompt()
          } else {
            this.Declined()
          }
        }
        .width('100%')
        .padding({ left: Skin.sidePad, right: Skin.sidePad, top: 24, bottom: 24 })
      }
      .width('100%')
      .height('100%')
      .scrollBar(BarState.Off)
      .edgeEffect(EdgeEffect.Spring)
      // 内容不满一屏时垂直居中；小屏 / 大字体下内容超屏则从顶部开始滚
      .align(Alignment.Center)
    }
    .width('100%')
    .height('100%')
  }
}
