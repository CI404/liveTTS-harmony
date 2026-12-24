/**
 * Legal.ets —— 「关于与法律条款」页 + 隐私政策 / 用户协议 全文页。
 *
 * 2026-12-17 从 1.0 商店版恢复进 2.0 开发主仓（docs/COMPLIANCE_RESTORE_2026-12-17.md）。
 * 恢复时按 2.0 调整：
 *   - 色值全部走 theme/AppTheme.ets 的 AppColors（2.0 UX 对比度闸门：主题外不得裸写色值）；
 *   - 关于页补上 2.0 事实：本地数据（记忆/日记/状态/主动问候）、2D 运行时可用性（GitHub/cloud 版内置 Core）、
 *     联网只在用户主动开启联网模式并单独同意后发送；
 *   - 全文页正文以 rawfile/legal/*.md 为唯一来源。2026-12-25 起该正文按 GitHub（cloud）版口径描述
 *     （含 INTERNET 权限与可选联网），不再追加旧「联网版补充说明」。
 *
 * ## 一个页面三个形态
 *
 * | 入口 | 入参（AppStorage `legalDoc`） | 显示 |
 * |---|---|---|
 * | 角色卡 → 高级设置 → 关于与法律条款 | 空 | 关于页：版本、AI 生成说明、两份协议入口 |
 * | 隐私弹窗 →《隐私政策》 | `privacy` | `rawfile/legal/privacy.md` 全文 |
 * | 隐私弹窗 →《用户协议》 | `agreement` | `rawfile/legal/user-agreement.md` 全文 |
 *
 * 为什么不给两个文件各建一个页面：全文页的壳（顶栏 / 滚动 / 排版）完全一样，
 * 建两个页面等于把同一份排版维护两遍；用入参区分，文案仍以 rawfile 里的
 * 两份 .md 为**唯一来源**（应用内看到的就是随包分发的同一份文件，不会各改一边）。
 *
 * ## 为什么入参走 AppStorage 而不是 router.pushUrl 的 params
 *
 * 本项目所有跨页交接都是 AppStorage（pendingCardId / pendingPersonaModel /
 * pendingRuntimeInject …），router params 拿到的类型是 Object，还要再写一层
 * 类型断言和空判断。跟着既有约定走，少一处类型坑。
 *
 * ## Markdown 怎么显示
 *
 * 不做 Markdown 渲染（只要求「用户能在应用内看到完整条文」）。这里按行做
 * 极轻量的分块：`## 标题` 起一个小节、`| a | b |` 的表格行压成 `a · b` 一行、
 * `> ` 引用和 `- ` 列表保留成普通段落。粗体/反引号这类装饰符号直接去掉，
 * 保证**条文一个字不少**，只是不再有格式。
 */
import { router } from '@kit.ArkUI';
import { util } from '@kit.ArkTS';
import { BusinessError } from '@kit.BasicServicesKit';
import { bundleManager } from '@kit.AbilityKit';
import { resourceManager } from '@kit.LocalizationKit';
import { AppColors } from '../theme/AppTheme';
import { InferenceMode } from '../services/InferenceMode';

/** 与其它页面同一套色值（唯一真源 AppColors，逐个别名引用，不发明新颜色） */
class Skin {
  static readonly bg: string = AppColors.bg;
  static readonly panel: string = AppColors.panel;
  static readonly panelSoft: string = AppColors.panelSoft;
  static readonly line: string = AppColors.line;
  static readonly accent: string = AppColors.accent;
  static readonly onAccent: string = AppColors.onAccent;
  static readonly textMain: string = AppColors.textMain;
  static readonly textSub: string = AppColors.textSub;
  static readonly textDim: string = AppColors.textDim;
  static readonly textFaint: string = AppColors.textFaint;
  static readonly rCard: number = 16;
  static readonly rBtn: number = 14;
  static readonly btn: number = 36;
  static readonly sidePad: number = 24;
}

/** 一个排版块：小节标题 + 该节正文（已去掉 Markdown 记号） */
interface LegalBlock {
  title: string;
  body: string;
}

@Entry
@Component
struct Legal {
  /** '' = 关于页；'privacy' / 'agreement' = 对应全文 */
  @State mode: string = '';
  @State title: string = '关于与法律条款';
  @State blocks: LegalBlock[] = [];
  @State loadError: string = '';
  /** 版本号缓存（bundleManager 只查一次） */
  @State versionLine: string = '';

  aboutToAppear(): void {
    const doc: string = (AppStorage.get<string>('legalDoc') ?? '') as string;
    this.mode = doc;
    if (doc === 'privacy') {
      this.title = '隐私政策';
      this.loadDoc('privacy.md', 'privacy');
      return;
    }
    if (doc === 'agreement') {
      this.title = '用户协议';
      this.loadDoc('user-agreement.md', 'agreement');
      return;
    }
    this.title = '关于与法律条款';
    this.versionLine = this.readVersion();
  }

  // ---- 数据 ----

  /**
   * 读 rawfile 里的文本。
   *
   * 路径固定为 `legal/xxx.md`：应用内展示的隐私政策/用户协议就是随 HAP 分发的
   * **同一份文件**，不另维护一份「应用内版本」。
   *
   * 2026-12-25 起正文直接按 GitHub（cloud）版口径描述：默认本地、可选联网、
   * 声明 INTERNET 权限；不再区分商店版并在末尾追加补充说明。
   */
  private loadDoc(name: string, doc: string): void {
    const ctx = this.getUIContext().getHostContext();
    if (!ctx) {
      this.loadError = '无法读取本地文件（无 Context）';
      return;
    }
    try {
      const rm: resourceManager.ResourceManager = ctx.resourceManager;
      const u8: Uint8Array = rm.getRawFileContentSync('legal/' + name);
      const text: string = util.TextDecoder.create('utf-8').decodeToString(u8);
      if (text.length === 0) {
        this.loadError = '法律文本为空，请重新安装应用';
        return;
      }
      this.blocks = Legal.parseDoc(text);
    } catch (e) {
      const err = e as BusinessError;
      this.loadError = '读取 legal/' + name + ' 失败：' + err.message;
    }
  }

  /** 版本号：优先 bundleManager，读不到用常量（不能因为读不到版本就空着） */
  private readVersion(): string {
    try {
      const info = bundleManager.getBundleInfoForSelfSync(
        bundleManager.BundleFlag.GET_BUNDLE_INFO_DEFAULT);
      return 'LiveTTS v' + info.versionName + ' (' + info.versionCode + ')';
    } catch (e) {
      return 'LiveTTS';
    }
  }

  /** 去掉内联装饰符号（粗体/反引号不渲染，但**文字一个不少**） */
  private static cleanInline(s: string): string {
    let t: string = s;
    while (t.indexOf('**') >= 0) {
      t = t.split('**').join('');
    }
    while (t.indexOf('`') >= 0) {
      t = t.split('`').join('');
    }
    return t.trim();
  }

  /**
   * 把 .md 切成「小节 = 标题 + 正文」。
   *
   * - `#` / `##` / `###` 起新小节（标题去掉 # 号）；
   * - `---` 分割线与表格的 `|---|` 行直接丢掉；
   * - `| a | b |` 表格行压成 `a · b`（表格在手机上本来也排不下，压成一行更好读）；
   * - `> ` 引用、`- ` 列表保留为普通段落（列表加 `· ` 前缀）。
   */
  private static parseDoc(raw: string): LegalBlock[] {
    const out: LegalBlock[] = [];
    const lines: string[] = raw.split('\n');
    let title: string = '';
    let body: string = '';

    const flush = (): void => {
      const b: LegalBlock = { title: title, body: body.trim() };
      // 首个块可能只有标题（文件第一行 # 标题），也要留
      if (title.length > 0 || b.body.length > 0) {
        out.push(b);
      }
      title = '';
      body = '';
    };

    for (let i = 0; i < lines.length; i++) {
      const ln: string = lines[i].trim();
      if (ln.length === 0) {
        // 连续空行压成一次换行（Text 自己会折行，空行只做段落间距）
        if (body.length > 0 && !body.endsWith('\n')) {
          body += '\n';
        }
        continue;
      }
      if (ln === '---') {
        continue;
      }
      if (ln.startsWith('|')) {
        // 表格分隔行 |---|---|
        if (ln.indexOf('---') >= 0) {
          continue;
        }
        const cells: string[] = [];
        const parts: string[] = ln.split('|');
        for (let k = 0; k < parts.length; k++) {
          const c: string = Legal.cleanInline(parts[k]);
          if (c.length > 0) {
            cells.push(c);
          }
        }
        body += cells.join(' · ') + '\n';
        continue;
      }
      if (ln.startsWith('### ')) {
        flush();
        title = Legal.cleanInline(ln.substring(4));
        continue;
      }
      if (ln.startsWith('## ')) {
        flush();
        title = Legal.cleanInline(ln.substring(3));
        continue;
      }
      if (ln.startsWith('# ')) {
        flush();
        title = Legal.cleanInline(ln.substring(2));
        continue;
      }
      if (ln.startsWith('> ')) {
        body += Legal.cleanInline(ln.substring(2)) + '\n';
        continue;
      }
      if (ln.startsWith('- ')) {
        body += '· ' + Legal.cleanInline(ln.substring(2)) + '\n';
        continue;
      }
      body += Legal.cleanInline(ln) + '\n';
    }
    flush();
    return out;
  }

  // ---- 导航 ----

  /** 进一份全文。用 pushUrl 而不是 replaceUrl：看完返回还能回到「关于」或隐私弹窗。 */
  private openDoc(doc: string): void {
    AppStorage.setOrCreate('legalDoc', doc);
    router.pushUrl({ url: 'pages/Legal' });
  }

  // ---- UI ----

  /** 顶栏：返回 + 标题。返回键回到上一页（关于页 / 隐私弹窗所在的首页）。 */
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

      Text(this.title)
        .fontSize(17)
        .fontWeight(FontWeight.Medium)
        .fontColor(Skin.textMain)
        .margin({ left: 12 })
        .layoutWeight(1)
    }
    .width('100%')
    .padding({ left: Skin.sidePad, right: Skin.sidePad, top: 12, bottom: 8 })
  }

  /** 关于页里的一个可点行（隐私政策 / 用户协议） */
  @Builder
  EntryRow(label: string, hint: string, doc: string) {
    Row() {
      Column() {
        Text(label)
          .fontSize(14)
          .fontColor(Skin.textMain)
        Text(hint)
          .fontSize(11)
          .fontColor(Skin.textDim)
          .maxLines(1)
          .textOverflow({ overflow: TextOverflow.Ellipsis })
          .margin({ top: 3 })
      }
      .alignItems(HorizontalAlign.Start)
      .layoutWeight(1)

      Text('›')
        .fontSize(16)
        .fontColor(Skin.textFaint)
    }
    .width('100%')
    .alignItems(VerticalAlign.Center)
    .padding({ left: 16, right: 14, top: 13, bottom: 13 })
    .backgroundColor(Skin.panel)
    .borderRadius(Skin.rCard)
    .margin({ top: 10 })
    .onClick(() => {
      this.openDoc(doc);
    })
  }

  /** 关于页里的 AI 生成内容说明：文案必须同时含「AI」与「生成」，并覆盖 2.0 的生成场景 */
  private aiNote(): string {
    const who: string = InferenceMode.isCloudFlavor()
      ? '（本地模式下由本机运行的模型生成；联网模式下由你配置的第三方模型生成）'
      : '（由本机运行的人工智能模型生成）';
    return '· 对话回复、主动问候与朗读语音由人工智能模型生成' + who
      + '，都属于 AI 生成合成内容。\n'
      + '· 应用界面底部持续显示「AI 生成」标识，对话气泡内也标注「AI 生成」；'
      + '首次朗读前会播放一次「以下内容由人工智能生成」的语音提示（可在高级设置关闭，默认开启）。\n'
      + '· 生成内容可能不准确、不完整或与你预期不符，不构成任何专业建议；请自行判断。\n'
      + '· 本应用不提供 AI 生成内容的导出、分享或下载入口。';
  }

  /** 关于页正文：版本 + AI 生成说明 + 两份协议入口 + 分发边界 */
  @Builder
  AboutBody() {
    Column() {
      Text('LiveTTS')
        .fontSize(22)
        .fontWeight(FontWeight.Medium)
        .fontColor(Skin.textMain)
        .margin({ top: 8 })

      Text(this.versionLine)
        .fontSize(12)
        .fontColor(Skin.textDim)
        .margin({ top: 6 })

      // 「关于页的 AI 生成内容说明」是 50111-10 截图清单里的第 4 项，
      // 所以这块不是普通介绍文案，删掉会少一份材料。
      Column() {
        Text('AI 生成内容说明')
          .fontSize(13)
          .fontWeight(FontWeight.Medium)
          .fontColor(Skin.textMain)

        Text(this.aiNote())
          .fontSize(12)
          .lineHeight(21)
          .fontColor(Skin.textSub)
          .margin({ top: 8 })
      }
      .width('100%')
      .alignItems(HorizontalAlign.Start)
      .padding({ left: 16, right: 16, top: 14, bottom: 14 })
      .backgroundColor(Skin.panel)
      .borderRadius(Skin.rCard)
      .margin({ top: 18 })

      this.EntryRow('《隐私政策》', '数据怎么处理、权限逐条说明', 'privacy')
      this.EntryRow('《用户协议》', '服务内容、AI 内容与责任边界', 'agreement')

      Text('运行数据保存在应用私有目录或你授权的资源目录，卸载即删除；本应用不提供任何内置角色，'
        + '角色素材需你自行提供。'
        + (InferenceMode.isCloudFlavor()
          ? '应用随包内置 Live2D Cubism Core（R5）与渲染框架，仅在本机用于渲染你导入的 2D 模型，不联网、不上传；'
            + '3D 外观素材仍需你自行准备，对话、语音与 3D 外观不依赖 2D 模型。'
          : '2D 外观所需的 Live2D Core 未自备时只影响 2D 外观显示（界面会给出提示），'
            + '对话、语音与 3D 外观照常可用。'))
        .fontSize(11)
        .lineHeight(19)
        .fontColor(Skin.textFaint)
        .width('100%')
        .margin({ top: 18 })

      if (InferenceMode.isCloudFlavor()) {
        Text('联网功能默认关闭：只有你在「推理方式」中主动选择联网模式并单独同意对应功能的隐私说明后，'
          + '才会向你配置的云端 LLM 端点或联网工具数据源发送必要数据；可随时切回本地模式。'
          + 'INTERNET 权限用途与数据外发范围详见《隐私政策》。')
          .fontSize(11)
          .lineHeight(19)
          .fontColor(Skin.textFaint)
          .width('100%')
          .margin({ top: 10 })
      }
    }
    .width('100%')
    .alignItems(HorizontalAlign.Start)
    .padding({ top: 6, bottom: 24 })
  }

  build() {
    Column() {
      this.TopBar()

      Scroll() {
        Column() {
          if (this.loadError.length > 0) {
            Text(this.loadError)
              .fontSize(13)
              .lineHeight(22)
              .fontColor(Skin.textMain)
              .width('100%')
          } else if (this.mode === '') {
            this.AboutBody()
          } else {
            Text('生效日期与文档版本以本页正文为准 · 全文与随包分发的法律文本一致')
              .fontSize(11)
              .fontColor(Skin.textFaint)
              .width('100%')
              .margin({ top: 6, bottom: 6 })

            // 小节列表：标题 + 正文。条文里的字一个不少，只是去掉了 Markdown 记号。
            ForEach(this.blocks, (b: LegalBlock, i: number) => {
              Column() {
                if (b.title.length > 0) {
                  Text(b.title)
                    .fontSize(15)
                    .fontWeight(FontWeight.Medium)
                    .fontColor(Skin.textMain)
                    .width('100%')
                }
                if (b.body.length > 0) {
                  Text(b.body)
                    .fontSize(13)
                    .lineHeight(23)
                    .fontColor(Skin.textSub)
                    .width('100%')
                    .margin({ top: b.title.length > 0 ? 8 : 0 })
                }
              }
              .width('100%')
              .alignItems(HorizontalAlign.Start)
              .padding({ left: 16, right: 16, top: 14, bottom: 14 })
              .backgroundColor(Skin.panel)
              .borderRadius(Skin.rCard)
              .margin({ top: 10 })
            }, (b: LegalBlock, i: number) => i + '|' + b.title)
          }
        }
        .width('100%')
        .alignItems(HorizontalAlign.Start)
        .padding({ left: Skin.sidePad, right: Skin.sidePad, top: 4, bottom: 32 })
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
