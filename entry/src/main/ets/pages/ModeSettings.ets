import { router, promptAction } from '@kit.ArkUI';
import { common } from '@kit.AbilityKit';
import { AppColors } from '../theme/AppTheme';
import { InferenceMode, InferenceFeature, MODE_LOCAL, MODE_CLOUD } from '../services/InferenceMode';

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
  static readonly btn: number = 40;
}

/** 能力清单的一行（状态在 refresh 时算好，避免 @Builder 按值传参不刷新）。 */
interface FeatureRow {
  id: string;
  label: string;
  desc: string;
  badge: string;
  tint: string;
  reqText: string;
}

/**
 * 推理方式（设置页）：显示当前模式、切换本地 / 联网、列出功能门控。
 *
 * 入口：角色卡页（设置集）→「推理方式」。
 *
 * ## local flavor（商店版）
 *   - 只显示当前模式（本地模式）+ 端侧能力清单；
 *   - **不渲染**模式切换控件、不列联网专属能力（没有网络权限，也不给联网入口）。
 *
 * ## cloud flavor（联网版）
 *   - 可切换：本地 ⇄ 联网；
 *   - 切到联网前弹隐私确认（InferenceMode.CLOUD_PRIVACY_*）；
 *   - 联网专属能力全部未实现 → 列表里标「即将上线」；当前为本地模式时再附「需联网模式」；
 *     本地能力在两种模式下都可用（作为兜底）。
 */
@Entry
@Component
struct ModeSettings {
  /** 当前生效模式（local | cloud） */
  @State mode: string = MODE_LOCAL;
  /** 本构建是否允许出现联网模式入口（cloud flavor 才为 true） */
  @State cloudAllowed: boolean = false;
  /** 能力清单（refresh 时重算） */
  @State rows: FeatureRow[] = [];
  /** 页内提示 */
  @State note: string = '';

  aboutToAppear(): void {
    try {
      const ctx = this.getUIContext().getHostContext() as common.UIAbilityContext;
      if (ctx && !InferenceMode.isLoaded()) {
        InferenceMode.init(ctx.filesDir, null);
      }
    } catch (e) { /* 读不到上下文按默认值展示；切模式时会再报错 */ }
    this.refresh();
  }

  /** 从其它页面返回时也刷新（模式可能在别处改过） */
  onPageShow(): void {
    this.refresh();
  }

  private refresh(): void {
    this.cloudAllowed = InferenceMode.isCloudFlavor();
    this.mode = InferenceMode.current();
    this.rows = this.buildRows();
  }

  private buildRows(): FeatureRow[] {
    const list: InferenceFeature[] = InferenceMode.featuresForUi();
    const out: FeatureRow[] = [];
    for (let i = 0; i < list.length; i++) {
      const f: InferenceFeature = list[i];
      let badge: string = '可用';
      let tint: string = Skin.accent;
      if (f.status !== 'ready') {
        badge = InferenceMode.requires(f.id) ? '即将上线' : '即将上线 · 需联网模式';
        tint = Skin.warn;
      } else if (!InferenceMode.requires(f.id)) {
        badge = '当前模式不可用';
        tint = Skin.textDim;
      }
      out.push({
        id: f.id,
        label: f.label,
        desc: f.desc,
        badge: badge,
        tint: tint,
        reqText: f.requirement === 'cloud' ? '联网专属' : '本地能力'
      });
    }
    return out;
  }

  // ---- 切换 ----

  private requestMode(target: string): void {
    if (!this.cloudAllowed || target === this.mode) {
      return;
    }
    if (target === MODE_CLOUD) {
      this.confirmCloud();
      return;
    }
    // 切回本地不需要隐私确认（更保护隐私）
    this.applyMode(MODE_LOCAL);
  }

  private confirmCloud(): void {
    AlertDialog.show({
      title: InferenceMode.CLOUD_PRIVACY_TITLE,
      message: InferenceMode.CLOUD_PRIVACY_MESSAGE,
      autoCancel: false,
      primaryButton: {
        value: InferenceMode.CLOUD_PRIVACY_KEEP,
        action: () => {
          this.note = '已取消，未切换';
        }
      },
      secondaryButton: {
        value: InferenceMode.CLOUD_PRIVACY_ACCEPT,
        action: () => {
          this.applyMode(MODE_CLOUD);
        }
      }
    });
  }

  private applyMode(target: string): void {
    const saved: boolean = InferenceMode.setMode(target);
    this.refresh();
    this.note = saved
      ? ('已切换为' + InferenceMode.modeLabel(target))
      : '已切换，但保存失败（重启后恢复上次选择）';
    promptAction.showToast({ message: this.note, duration: 1800 });
  }

  private modeDesc(): string {
    if (this.mode === MODE_CLOUD) {
      return '对话与联网能力走云端服务商；端侧能力仍保留，作为不可用时的兜底。';
    }
    return '完全离线运行：端侧 4B 模型 + VITS，语音与对话都在本机完成。';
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

      Text('推理方式')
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
  CurrentCard() {
    Column() {
      Row() {
        Text('当前模式')
          .fontSize(11)
          .fontColor(Skin.textDim)
          .layoutWeight(1)
        Text(InferenceMode.modeLabel(this.mode))
          .fontSize(11)
          .fontColor(Skin.accent)
      }
      .width('100%')

      Text(InferenceMode.modeLabel(this.mode))
        .fontSize(22)
        .fontWeight(FontWeight.Medium)
        .fontColor(Skin.textMain)
        .margin({ top: 6 })

      Text(this.modeDesc())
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
    .margin({ top: 8 })
  }

  @Builder
  ModeOption(target: string, title: string, desc: string, recommend: boolean) {
    Row() {
      Column() {
        Row() {
          Text(title)
            .fontSize(15)
            .fontWeight(FontWeight.Medium)
            .fontColor(Skin.textMain)
          if (recommend) {
            Text('推荐')
              .fontSize(10)
              .fontColor(Skin.onAccent)
              .padding({ left: 6, right: 6, top: 2, bottom: 2 })
              .backgroundColor(Skin.accent)
              .borderRadius(6)
              .margin({ left: 8 })
          }
        }
        .alignItems(VerticalAlign.Center)

        Text(desc)
          .fontSize(11)
          .lineHeight(18)
          .fontColor(Skin.textSub)
          .margin({ top: 4 })
      }
      .alignItems(HorizontalAlign.Start)
      .layoutWeight(1)

      Text(this.mode === target ? '已选择' : '')
        .fontSize(11)
        .fontColor(Skin.accent)
        .margin({ left: 8 })
    }
    .width('100%')
    .alignItems(VerticalAlign.Center)
    .padding({ left: 16, right: 16, top: 13, bottom: 13 })
    .backgroundColor(this.mode === target ? Skin.panelActive : Skin.panel)
    .borderRadius(Skin.rCard)
    .border({
      width: 1.5,
      color: this.mode === target ? Skin.accent : Skin.line
    })
    .margin({ top: 10 })
    .onClick(() => {
      this.requestMode(target);
    })
  }

  build() {
    Column() {
      this.TopBar()

      Scroll() {
        Column() {
          this.CurrentCard()

          // 商店版（local flavor）：没有切换入口，只说明固定为本地模式。
          if (!this.cloudAllowed) {
            Column() {
              Text('纯本地版本')
                .fontSize(13)
                .fontWeight(FontWeight.Medium)
                .fontColor(Skin.textMain)
              Text('这个安装包不申请网络权限，推理方式固定为本地模式，所有能力都在本机运行。')
                .fontSize(12)
                .lineHeight(20)
                .fontColor(Skin.textSub)
                .margin({ top: 6 })
            }
            .width('100%')
            .alignItems(HorizontalAlign.Start)
            .padding({ left: 16, right: 16, top: 13, bottom: 13 })
            .backgroundColor(Skin.panel)
            .borderRadius(Skin.rCard)
            .margin({ top: 12 })
          }

          // 联网版（cloud flavor）：可切换；切到联网先隐私确认。
          if (this.cloudAllowed) {
            this.SectionTitle('选择模式')
            this.ModeOption(MODE_LOCAL, '本地模式', '完全离线、隐私最好，内存占用约 3~4.5 GB', true)
            this.ModeOption(MODE_CLOUD, '联网模式', '云端 API，需自备 Key；对话会发送给第三方服务商', false)
          }

          this.SectionTitle('能力清单')
          Text(this.cloudAllowed
            ? '联网专属能力尚未接入，先标注「即将上线」；本地能力在两种模式下都可用。'
            : '当前安装包提供的能力（全部在本机运行）。')
            .fontSize(11)
            .lineHeight(18)
            .fontColor(Skin.textDim)

          ForEach(this.rows, (r: FeatureRow) => {
            Row() {
              Column() {
                Text(r.label)
                  .fontSize(13)
                  .fontWeight(FontWeight.Medium)
                  .fontColor(Skin.textMain)
                Text(r.desc)
                  .fontSize(11)
                  .lineHeight(17)
                  .fontColor(Skin.textSub)
                  .margin({ top: 3 })
              }
              .alignItems(HorizontalAlign.Start)
              .layoutWeight(1)

              Column() {
                Text(r.badge)
                  .fontSize(11)
                  .fontColor(r.tint)
                Text(r.reqText)
                  .fontSize(10)
                  .fontColor(Skin.textDim)
                  .margin({ top: 3 })
              }
              .alignItems(HorizontalAlign.End)
              .margin({ left: 10 })
            }
            .width('100%')
            .alignItems(VerticalAlign.Top)
            .padding({ left: 16, right: 16, top: 12, bottom: 12 })
            .backgroundColor(Skin.panel)
            .borderRadius(Skin.rCard)
            .margin({ top: 10 })
          }, (r: FeatureRow) => r.id + '|' + r.badge)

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
