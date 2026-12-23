import { router } from '@kit.ArkUI';
import { fileIo } from '@kit.CoreFileKit';
import { BusinessError } from '@kit.BasicServicesKit';
import { AppColors } from '../theme/AppTheme';
import { AppPaths } from '../services/AppPaths';

// ============================================================================
// 视觉令牌
// ============================================================================

/**
 * 本页色值/圆角。
 *
 * 颜色**全部来自 `theme/AppTheme.ets`（唯一真源）**，这里只保留 `Skin.xxx` 别名。
 * 2026-12-14 之前这里是一份逐字抄写的副本；改成别名后主题只改一处、全 App 生效。
 * 本页仍只用 8 个语义色（bg/panel/panelSoft/line/accent/onAccent/textMain/textSub/textDim），
 * 不额外引入 gold/danger 或新的 alpha 色 —— 引导页最容易出现在验收截图里，色板要收住。
 */
class Skin {
  /**
   * 页面左右留白（vp）。
   *
   * 铁律：只写在**父容器**的 padding 上。
   * 不能用 `width('100%')` + 左右 margin —— 子组件宽度先撑满、再被 margin 顶出去，
   * 背景块会溢出并被裁（本项目为此踩过 6 轮）。本页所有子组件都是 width('100%')，
   * 因此留白统一落在三屏内容 Column 和底栏 Column 的 padding 上。
   */
  static readonly sidePad: number = 32;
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
  static readonly rCard: number = 16;
  static readonly rTile: number = 14;
  static readonly rBtn: number = 14;
}

/**
 * 首次启动引导（三屏）。
 *
 * ## 为什么需要这一页
 *
 * 上架版**不内置任何角色与模型**：装完是空壳，首页只会显示「未载入角色」。
 * 如果直接把新用户丢进空首页，他不知道「发生了什么」「该准备什么」「为什么不能点一下就用」。
 * 本页把这三件事按三屏讲清楚：
 *   1. 为什么模型要单独准备（完全本地运行 = 模型文件比商店安装包大）；
 *   2. 需要哪两样文件（人格模型 .gguf / 角色卡 .lcard），以及各自去哪导入；
 *   3. 收尾 + 进入应用。
 *
 * ## 本页刻意「不」做什么
 *
 *  - **不实现文件选择 / 解压 / 复制**：全部跳现有页面（ModelPicker / Cards）。
 *    同一个导入流程维护两份实现，迟早会出现「一边修了另一边没修」；
 *  - **不承诺下载**：应用没有 INTERNET 权限，文案只写「你自己准备文件后导入」；
 *  - **不把用户关在里面**：每一屏底部都有「跳过」（第三屏是「进入应用」），
 *    两条路都会写 onboarding_seen.txt 再 replaceUrl 回首页。
 *
 * ## 组件拆分
 *
 * ```
 * build
 * ├─ Swiper                     三屏横向滑动（onChange 同步 pageIndex）
 * │  ├─ ScreenWhat              屏 1：本地运行 + 模型为何要单独准备
 * │  │  └─ DeviceIcon           纯形状装饰（不占安装包）
 * │  ├─ ScreenPrepare           屏 2：两样东西 + 获取方式
 * │  │  ├─ ImportCard ×2        可点的导入入口 → ModelPicker / Cards
 * │  │  └─ HelpPanel            展开式「文件从哪来」（不联网，只讲真实路径）
 * │  └─ ScreenReady             屏 3：完成
 * │     └─ ReadyIcon
 * └─ BottomBar                  圆点 + 主按钮 + 跳过
 * ```
 *
 * 三屏内容都放在 Scroll 里：小屏 / 系统字体放大时不至于把「跳过」或按钮顶出屏幕。
 */
@Entry
@Component
struct Onboarding {
  /** 当前屏。Swiper.onChange 写入；底栏按钮文案、圆点、跳过是否显示都读它。 */
  @State pageIndex: number = 0;

  /**
   * 「获取方式」是否展开。
   *
   * 默认收起：屏 2 的主线是两条导入路径，一上来摊开一大段说明会把两个入口挤到首屏外。
   */
  @State helpOpen: boolean = false;

  private swiper: SwiperController = new SwiperController();

  /**
   * 是否刚从本页跳去的导入页返回。
   *
   * 只对「本页发起的导入」检查 pending 标记，避免冷启动时误读上一轮会话的残留。
   * 这个字段不需要 @State：它不参与渲染，只影响 onPageShow 的判断。
   */
  private awaitingImport: boolean = false;

  // ---- 生命周期 ----

  /**
   * 从导入页返回时自动收尾。
   *
   * 屏 3 的文案承诺「导入完成后回到这个页面就会自动进入主界面」，这里兑现它：
   *  - Cards 里点选一张卡 → 写 AppStorage.pendingCardId（Cards.useCard 的既有约定）；
   *  - ModelPicker 里点选一个模型 → 写 AppStorage.pendingPersonaModel（同上）。
   * 本页只读这两个标记，不写、不复制、不加载 —— 真正的处理仍在 Index.onPageShow。
   *
   * 为什么必须 gate 在「用户真的做了选择」上：
   * 用户可能只是去 Cards 看一眼就返回，不能把他从引导里拽走。
   */
  onPageShow(): void {
    if (!this.awaitingImport) {
      return;
    }
    this.awaitingImport = false;
    const pendingCard: string = (AppStorage.get<string>('pendingCardId') ?? '') as string;
    const pendingModel: string = (AppStorage.get<string>('pendingPersonaModel') ?? '') as string;
    if (pendingCard.length === 0 && pendingModel.length === 0) {
      return;
    }
    this.finish();
  }

  // ---- 导航与标记 ----

  /**
   * 跳去现有的导入页面（不在这里重复实现选择器 / 解压）。
   *
   * 用 pushUrl 而不是 replaceUrl：用户从导入页按返回时必须回到引导页，
   * 否则如果先跳去 Cards 再返回时直接退出引导，用户会以为「导完就被踢走了」。
   */
  private openImport(url: string): void {
    this.awaitingImport = true;
    router.pushUrl({ url: url });
  }

  /** 底栏主按钮的文案：前两屏是下一步，最后一屏是进入应用 */
  private primaryLabel(): string {
    return this.pageIndex >= 2 ? '进入应用' : '下一步';
  }

  private onPrimary(): void {
    if (this.pageIndex >= 2) {
      this.finish();
      return;
    }
    // 先改 pageIndex 再驱动 Swiper：按钮文案/圆点立即响应，不必等动画结束的 onChange。
    this.pageIndex = Math.min(2, this.pageIndex + 1);
    this.swiper.changeIndex(this.pageIndex, true);
  }

  /**
   * 收尾：写「已看过」标记 → 回首页。
   *
   * 标记必须在导航**之前**写：Index.boot() 会读它，写晚了 Index 会把用户再踢回引导，
   * 形成「Index → 引导 → Index → 引导」的死循环。
   *
   * 用 replaceUrl 而不是 pushUrl：进入引导时 Index 已经被 replaceUrl 换掉了，
   * 这里替换回来，栈里只留一个首页，按返回键直接退出应用，而不是退回引导。
   */
  private finish(): void {
    this.markSeen();
    router.replaceUrl({ url: 'pages/Index' });
  }

  /**
   * 写 filesDir/onboarding_seen.txt（内容 '1'；Index 只判断文件存在）。
   *
   * 为什么用文件而不是 AppStorage 作为唯一依据：AppStorage 活不过进程重启，
   * 用户下次冷启动会再次看到引导；标记文件在沙箱里，卸载前一直有效。
   *
   * 同时立一个 AppStorage 标记作为**本次运行**的兜底：磁盘写失败（空间满、只读沙箱）
   * 时，Index.seenOnboarding() 仍能读到 true，至少不会当场来回跳；下次冷启动如果
   * 文件依旧不存在，最多再引导一次 —— 这比死循环可控。
   */
  private markSeen(): void {
    AppStorage.setOrCreate('onboardingSeen', true);
    const ctx = this.getUIContext().getHostContext();
    if (!ctx) {
      return;
    }
    try {
      const path: string = ctx.filesDir + '/onboarding_seen.txt';
      const f = fileIo.openSync(path,
        fileIo.OpenMode.READ_WRITE | fileIo.OpenMode.CREATE | fileIo.OpenMode.TRUNC);
      try {
        // 内容随意，Index 只判断文件在不在；写 '1' 是为了人肉排查时一眼能看懂。
        fileIo.writeSync(f.fd, '1');
      } finally {
        fileIo.closeSync(f);
      }
    } catch (e) {
      const err = e as BusinessError;
      console.error('[onboarding] write onboarding_seen.txt failed: ' + err.message);
    }
  }

  // ---- 屏 1 ----

  /** 屏 1 装饰：手机轮廓 + 主色指示点。纯形状，不引入图片资源（上架包越小越好）。 */
  @Builder
  DeviceIcon() {
    Stack() {
      Rect()
        .width(36)
        .height(58)
        .radius(10)
        .fillOpacity(0)
        .stroke(Skin.textSub)
        .strokeWidth(1.6)
      Circle()
        .width(5)
        .height(5)
        .fill(Skin.accent)
        .offset({ x: 0, y: 21 })
    }
    .width(96)
    .height(96)
    .alignContent(Alignment.Center)
    .backgroundColor(Skin.panel)
    .borderRadius(30)
    .border({ width: 1, color: Skin.line })
  }

  @Builder
  ScreenWhat() {
    Scroll() {
      Column() {
        this.DeviceIcon()

        Text('完全在你手机里运行')
          .fontSize(21)
          .fontWeight(FontWeight.Medium)
          .fontColor(Skin.textMain)
          .textAlign(TextAlign.Center)
          .margin({ top: 26 })

        Text('对话由一个小型语言模型驱动，跑在你自己的设备上 —— 不需要联网，你的对话不会离开这台手机。')
          .fontSize(13)
          .lineHeight(22)
          .fontColor(Skin.textSub)
          .textAlign(TextAlign.Center)
          .margin({ top: 12 })

        // 「正因如此」是小字强调，用左侧主色条的浅底块和正文分层。
        Row() {
          Divider()
            .vertical(true)
            .height(40)
            .strokeWidth(3)
            .color(Skin.accent)
          Text('正因如此，模型文件需要单独准备：它比应用商店允许的安装包大得多。')
            .fontSize(12)
            .lineHeight(20)
            .fontColor(Skin.textSub)
            .layoutWeight(1)
            .margin({ left: 12 })
        }
        .width('100%')
        .alignItems(VerticalAlign.Center)
        .padding({ left: 14, right: 14, top: 12, bottom: 12 })
        .backgroundColor(Skin.panel)
        .borderRadius(Skin.rTile)
        .margin({ top: 24 })
      }
      .width('100%')
      .alignItems(HorizontalAlign.Center)
      .padding({ left: Skin.sidePad, right: Skin.sidePad, top: 24, bottom: 24 })
    }
    .width('100%')
    .height('100%')
    .scrollBar(BarState.Off)
    .edgeEffect(EdgeEffect.Spring)
    // 内容不满一屏时垂直居中；放大字体后内容超屏时自动从顶部开始滚。
    .align(Alignment.Center)
  }

  // ---- 屏 2 ----

  /**
   * 一个导入入口卡。
   *
   * 整张卡可点（触区比一行「现在导入」大得多）；文案只描述「需要什么」，
   * 不描述「下载」—— 应用没有网络权限，也不能替用户拿文件。
   */
  @Builder
  ImportCard(no: string, title: string, desc: string, url: string) {
    Column() {
      Row() {
        Stack() {
          Text(no)
            .fontSize(13)
            .fontWeight(FontWeight.Medium)
            .fontColor(Skin.onAccent)
        }
        .width(28)
        .height(28)
        .alignContent(Alignment.Center)
        .backgroundColor(Skin.accent)
        .borderRadius(14)

        Column() {
          Text(title)
            .fontSize(14)
            .fontWeight(FontWeight.Medium)
            .fontColor(Skin.textMain)
          Text(desc)
            .fontSize(11)
            .fontColor(Skin.textDim)
            .margin({ top: 3 })
        }
        .alignItems(HorizontalAlign.Start)
        .layoutWeight(1)
        .margin({ left: 12 })
      }
      .width('100%')
      .alignItems(VerticalAlign.Center)

      Text('现在导入  →')
        .fontSize(12)
        .fontWeight(FontWeight.Medium)
        .fontColor(Skin.accent)
        .padding({ left: 40 })
        .margin({ top: 10 })
    }
    .width('100%')
    .alignItems(HorizontalAlign.Start)
    .padding({ left: 16, right: 16, top: 14, bottom: 14 })
    .backgroundColor(Skin.panel)
    .borderRadius(Skin.rCard)
    .margin({ top: 12 })
    .onClick(() => {
      this.openImport(url);
    })
  }

  /**
   * 「文件从哪来」面板。
   *
   * 为什么写得这么直白：应用没有 INTERNET 权限，这里不可能放一个「去下载」按钮。
   * 只能把真实路径说清楚：文件自己准备 → 角色卡走系统文件选择器，
   * 人格模型走资源目录 models/，或进入应用后用首页右上角的黄色方块直接选。
   */
  @Builder
  HelpPanel() {
    Column() {
      Text('文件从哪来？')
        .fontSize(12)
        .fontWeight(FontWeight.Medium)
        .fontColor(Skin.textMain)

      Text('本应用不联网，也不能替你下载。角色卡（.lcard）和人格模型（.gguf）要你自己准备，请只使用你有权使用的文件。')
        .fontSize(11)
        .lineHeight(19)
        .fontColor(Skin.textSub)
        .margin({ top: 6 })

      Text('角色卡：点上面的「现在导入」，在角色卡页用右上角「+」选中 .lcard。')
        .fontSize(11)
        .lineHeight(19)
        .fontColor(Skin.textSub)
        .margin({ top: 6 })

      Text('人格模型：点上面的「现在导入」；列表为空时，先把 .gguf 放进 '
        + AppPaths.downloadFolderLabel() + '/models。进入应用后，首页右上角的黄色方块也能直接选文件。')
        .fontSize(11)
        .lineHeight(19)
        .fontColor(Skin.textSub)
        .margin({ top: 6 })
    }
    .width('100%')
    .alignItems(HorizontalAlign.Start)
    .padding({ left: 14, right: 14, top: 12, bottom: 12 })
    .backgroundColor(Skin.panel)
    .borderRadius(Skin.rTile)
    .margin({ top: 8 })
  }

  @Builder
  ScreenPrepare() {
    Scroll() {
      Column() {
        Text('需要准备两样')
          .fontSize(20)
          .fontWeight(FontWeight.Medium)
          .fontColor(Skin.textMain)

        Text('都可以稍后再做')
          .fontSize(11)
          .fontColor(Skin.textDim)
          .margin({ top: 4 })

        this.ImportCard('1', '人格模型 .gguf', '决定她怎么说话，约 1~2.5 GB', 'pages/ModelPicker')
        this.ImportCard('2', '角色卡 .lcard', '外观 + 语音 + 台词', 'pages/Cards')

        Text(this.helpOpen ? '收起获取方式' : '还没有文件？点这里看获取方式')
          .fontSize(12)
          .fontColor(Skin.textSub)
          .textAlign(TextAlign.Center)
          .width('100%')
          .padding({ top: 16, bottom: 6 })
          .decoration({ type: TextDecorationType.Underline, color: Skin.line })
          .onClick(() => {
            this.helpOpen = !this.helpOpen;
          })

        if (this.helpOpen) {
          this.HelpPanel()
        }
      }
      .width('100%')
      .alignItems(HorizontalAlign.Start)
      .padding({ left: Skin.sidePad, right: Skin.sidePad, top: 24, bottom: 24 })
    }
    .width('100%')
    .height('100%')
    .scrollBar(BarState.Off)
    .edgeEffect(EdgeEffect.Spring)
    .align(Alignment.Center)
  }

  // ---- 屏 3 ----

  @Builder
  ReadyIcon() {
    Stack() {
      Text('✓')
        .fontSize(34)
        .fontWeight(FontWeight.Medium)
        .fontColor(Skin.accent)
    }
    .width(84)
    .height(84)
    .alignContent(Alignment.Center)
    .backgroundColor(Skin.panel)
    .borderRadius(42)
    .border({ width: 1, color: Skin.line })
  }

  @Builder
  ScreenReady() {
    Scroll() {
      Column() {
        this.ReadyIcon()

        Text('准备好了')
          .fontSize(21)
          .fontWeight(FontWeight.Medium)
          .fontColor(Skin.textMain)
          .textAlign(TextAlign.Center)
          .margin({ top: 24 })

        Text('导入完成后回到这个页面就会自动进入主界面。随时可以在左上角更换角色。')
          .fontSize(13)
          .lineHeight(22)
          .fontColor(Skin.textSub)
          .textAlign(TextAlign.Center)
          .margin({ top: 12 })
      }
      .width('100%')
      .alignItems(HorizontalAlign.Center)
      .padding({ left: Skin.sidePad, right: Skin.sidePad, top: 24, bottom: 24 })
    }
    .width('100%')
    .height('100%')
    .scrollBar(BarState.Off)
    .edgeEffect(EdgeEffect.Spring)
    .align(Alignment.Center)
  }

  // ---- 底栏 ----

  /** 一个指示圆点；当前页拉长成小胶囊。三个点各调一次，参数是常量，不存在传值刷新问题。 */
  @Builder
  Dot(i: number) {
    Row()
      .width(this.pageIndex === i ? 18 : 6)
      .height(6)
      .borderRadius(3)
      .backgroundColor(this.pageIndex === i ? Skin.accent : Skin.line)
  }

  /**
   * 底部操作区：进度点 + 主按钮 + 跳过。
   *
   * 「跳过」在第三屏隐藏（主按钮已经是同一个动作）；但外层 Stack 固定 38vp 高，
   * 保证切页时底栏高度不跳、Swiper 不跟着重新布局。
   */
  @Builder
  BottomBar() {
    Column() {
      Row({ space: 6 }) {
        this.Dot(0)
        this.Dot(1)
        this.Dot(2)
      }
      .height(6)
      .alignItems(VerticalAlign.Center)

      Button(this.primaryLabel())
        .width('100%')
        .height(48)
        .fontSize(15)
        .fontWeight(FontWeight.Medium)
        .fontColor(Skin.onAccent)
        .backgroundColor(Skin.accent)
        .borderRadius(Skin.rBtn)
        .margin({ top: 14 })
        .onClick(() => {
          this.onPrimary();
        })

      Stack() {
        if (this.pageIndex < 2) {
          Text('跳过')
            .fontSize(12)
            .fontColor(Skin.textDim)
            // 9vp 上下 padding + 17vp 行高 ≈ 35vp 触区：文字按钮也要按得到，
            // 但不能像主按钮那么大，否则会抢「下一步」的注意力。
            .padding({ left: 18, right: 18, top: 9, bottom: 9 })
            .onClick(() => {
              // 跳过和「进入应用」走同一条收尾路径：先写标记，再回首页。
              this.finish();
            })
        }
      }
      .height(38)
      .alignContent(Alignment.Center)
      .margin({ top: 4 })
    }
    .width('100%')
    .padding({ left: Skin.sidePad, right: Skin.sidePad, top: 12, bottom: 20 })
  }

  build() {
    Column() {
      Swiper(this.swiper) {
        this.ScreenWhat()
        this.ScreenPrepare()
        this.ScreenReady()
      }
      .width('100%')
      .layoutWeight(1)
      .indicator(false)
      .loop(false)
      .duration(280)
      // 横向滑到首/末屏时的边界反馈：Swiper 的 API 叫 effectMode（不是 Scroll 的 edgeEffect），
      // 默认值虽是 Spring，这里显式写出并接受闸门脚本检查，避免以后改 loop/indicator 时被连带改掉。
      .effectMode(EdgeEffect.Spring)
      .onChange((index: number) => {
        this.pageIndex = index;
      })

      this.BottomBar()
    }
    .width('100%')
    .height('100%')
    .backgroundColor(Skin.bg)
  }
}
