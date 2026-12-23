import { router, promptAction } from '@kit.ArkUI';
import { common } from '@kit.AbilityKit';
import { AppColors } from '../theme/AppTheme';
import { InferenceMode, MODE_LOCAL, MODE_CLOUD } from '../services/InferenceMode';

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
  static readonly line: string = AppColors.line;
  static readonly accent: string = AppColors.accent;
  static readonly onAccent: string = AppColors.onAccent;
  static readonly warn: string = AppColors.warn;
  static readonly textMain: string = AppColors.textMain;
  static readonly textSub: string = AppColors.textSub;
  static readonly textDim: string = AppColors.textDim;
  static readonly rCard: number = 16;
  static readonly rBtn: number = 14;
}

/**
 * 首次启动引导：本地 / 联网二选一（在现有 Onboarding 三屏之后出现）。
 *
 * ## 进入 / 退出条件
 *   - Index.boot()：`onboarding_seen.txt` 存在但 `inference_mode.txt` 不存在
 *     （或内容非法）→ replaceUrl 到本页；
 *   - 本页选完写盘（`InferenceMode.setMode`）→ replaceUrl 回 Index；
 *   - 之后不再出现（`InferenceMode.hasChosen()` 为 true）。
 *
 * ## 为什么商店版只有「本地模式」一张卡
 *   用户已拍板：商店版 = 纯本地（module.json5 无 INTERNET 权限、`BUILD_FLAVOR=local`），
 *   联网版单独分发。所以「联网模式」卡片只在 cloud flavor 构建里渲染
 *   （`InferenceMode.isCloudFlavor()`）；local flavor 里没有联网入口可点。
 *
 * ## 隐私确认
 *   本地卡默认选中（推荐）。选择联网卡后点「继续」会先弹隐私确认框，确认后才落盘
 *   `cloud`；取消则不保存（仍是本页）。设置页切到联网同样走这段文案。
 */
@Entry
@Component
struct OnboardingMode {
  /** 当前选中的模式（默认本地 = 推荐） */
  @State selected: string = MODE_LOCAL;
  /** 本构建是否提供联网模式（cloud flavor 才为 true） */
  @State cloudAllowed: boolean = false;
  /** 页内提示（例如取消确认后） */
  @State note: string = '';

  aboutToAppear(): void {
    // 正常情况下 Index 已经 init 过；直接进入本页（调试/深链）时兜底初始化一次。
    try {
      const ctx = this.getUIContext().getHostContext() as common.UIAbilityContext;
      if (ctx && !InferenceMode.isLoaded()) {
        InferenceMode.init(ctx.filesDir, null);
      }
    } catch (e) { /* 读不到上下文就按默认值渲染，落盘时再报错 */ }
    this.cloudAllowed = InferenceMode.isCloudFlavor();
    // 默认本地（推荐）；即使 cloud flavor 也不预选联网。
    this.selected = MODE_LOCAL;
  }

  // ---- 交互 ----

  private choose(mode: string): void {
    if (mode === MODE_CLOUD && !this.cloudAllowed) {
      return;
    }
    this.selected = mode;
    this.note = '';
  }

  private onContinue(): void {
    if (this.selected === MODE_CLOUD) {
      // 联网模式：先隐私确认，再落盘（副本与设置页共用 InferenceMode 里的文案）。
      this.confirmCloud();
      return;
    }
    this.saveAndFinish();
  }

  private confirmCloud(): void {
    AlertDialog.show({
      title: InferenceMode.CLOUD_PRIVACY_TITLE,
      message: InferenceMode.CLOUD_PRIVACY_MESSAGE,
      autoCancel: false,
      primaryButton: {
        value: InferenceMode.CLOUD_PRIVACY_KEEP,
        action: () => {
          // 取消：不保存，停在本页；用户可改选本地或再次点继续。
          this.note = '已取消，未开启联网模式';
        }
      },
      secondaryButton: {
        value: InferenceMode.CLOUD_PRIVACY_ACCEPT,
        action: () => {
          this.saveAndFinish();
        }
      }
    });
  }

  private saveAndFinish(): void {
    const saved: boolean = InferenceMode.setMode(this.selected);
    if (!saved) {
      // 沙箱写失败也不把用户困在引导里：AppStorage 已记录本次选择，Index 不会再弹回本页。
      promptAction.showToast({ message: '已选择，但保存失败（下次启动会再问一次）', duration: 2500 });
    }
    router.replaceUrl({ url: 'pages/Index' });
  }

  // ---- UI ----

  @Builder
  Bullet(text: string) {
    Row() {
      Text('·')
        .fontSize(14)
        .fontWeight(FontWeight.Medium)
        .fontColor(Skin.accent)
        .width(12)
      Text(text)
        .fontSize(12)
        .lineHeight(20)
        .fontColor(Skin.textSub)
        .layoutWeight(1)
    }
    .width('100%')
    .alignItems(VerticalAlign.Top)
    .margin({ top: 6 })
  }

  @Builder
  LocalCard() {
    Column() {
      Row() {
        Text('本地模式')
          .fontSize(17)
          .fontWeight(FontWeight.Medium)
          .fontColor(Skin.textMain)
        if (this.selected === MODE_LOCAL) {
          Text('已选择')
            .fontSize(11)
            .fontColor(Skin.accent)
            .margin({ left: 8 })
        }
        Blank()
        Text('推荐')
          .fontSize(11)
          .fontColor(Skin.onAccent)
          .padding({ left: 8, right: 8, top: 3, bottom: 3 })
          .backgroundColor(Skin.accent)
          .borderRadius(8)
      }
      .width('100%')
      .alignItems(VerticalAlign.Center)

      this.Bullet('完全离线：对话与语音都在本机运行')
      this.Bullet('端侧 4B 模型 + VITS 语音，不需要账号与网络')
      this.Bullet('隐私最好：对话不会离开这台手机')
      this.Bullet('内存占用约 3~4.5 GB')
    }
    .width('100%')
    .alignItems(HorizontalAlign.Start)
    .padding({ left: 16, right: 16, top: 16, bottom: 16 })
    .backgroundColor(this.selected === MODE_LOCAL ? Skin.panelActive : Skin.panel)
    .borderRadius(Skin.rCard)
    .border({
      width: 1.5,
      color: this.selected === MODE_LOCAL ? Skin.accent : Skin.line
    })
    .margin({ top: 20 })
    .onClick(() => {
      this.choose(MODE_LOCAL);
    })
  }

  @Builder
  CloudCard() {
    Column() {
      Row() {
        Text('联网模式')
          .fontSize(17)
          .fontWeight(FontWeight.Medium)
          .fontColor(Skin.textMain)
        if (this.selected === MODE_CLOUD) {
          Text('已选择')
            .fontSize(11)
            .fontColor(Skin.accent)
            .margin({ left: 8 })
        }
        Blank()
        Text('会发送对话')
          .fontSize(11)
          .fontColor(Skin.warn)
      }
      .width('100%')
      .alignItems(VerticalAlign.Center)

      this.Bullet('云端大模型 API：更高智能、更长上下文')
      this.Bullet('需自备 API Key（官方服务规划中）')
      this.Bullet('对话内容会发送给第三方服务商，请勿输入敏感信息')
      this.Bullet('云端对话、云端语音、在线卡库等功能即将上线')
    }
    .width('100%')
    .alignItems(HorizontalAlign.Start)
    .padding({ left: 16, right: 16, top: 16, bottom: 16 })
    .backgroundColor(this.selected === MODE_CLOUD ? Skin.panelActive : Skin.panel)
    .borderRadius(Skin.rCard)
    .border({
      width: 1.5,
      color: this.selected === MODE_CLOUD ? Skin.accent : Skin.line
    })
    .margin({ top: 12 })
    .onClick(() => {
      this.choose(MODE_CLOUD);
    })
  }

  build() {
    Column() {
      Scroll() {
        Column() {
          Text('首次设置')
            .fontSize(12)
            .fontColor(Skin.textDim)

          Text('选择运行方式')
            .fontSize(22)
            .fontWeight(FontWeight.Medium)
            .fontColor(Skin.textMain)
            .margin({ top: 8 })

          Text('之后可以在「角色卡」页的「推理方式」中查看当前模式。')
            .fontSize(12)
            .lineHeight(20)
            .fontColor(Skin.textSub)
            .margin({ top: 8 })

          this.LocalCard()

          // 商店版（local flavor）不渲染联网卡：没有网络权限，也不给联网入口。
          if (this.cloudAllowed) {
            this.CloudCard()
          }

          if (this.note.length > 0) {
            Text(this.note)
              .fontSize(12)
              .lineHeight(20)
              .fontColor(Skin.warn)
              .margin({ top: 14 })
          }
        }
        .width('100%')
        .alignItems(HorizontalAlign.Start)
        .padding({ left: Skin.sidePad, right: Skin.sidePad, top: 28, bottom: 24 })
      }
      .width('100%')
      .layoutWeight(1)
      .scrollBar(BarState.Off)
      .edgeEffect(EdgeEffect.Spring)
      .align(Alignment.Top)

      Column() {
        Button('继续')
          .width('100%')
          .height(48)
          .fontSize(15)
          .fontWeight(FontWeight.Medium)
          .fontColor(Skin.onAccent)
          .backgroundColor(Skin.accent)
          .borderRadius(Skin.rBtn)
          .onClick(() => {
            this.onContinue();
          })
      }
      .width('100%')
      .padding({ left: Skin.sidePad, right: Skin.sidePad, top: 12, bottom: 20 })
    }
    .width('100%')
    .height('100%')
    .backgroundColor(Skin.bg)
  }
}
