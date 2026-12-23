import { router } from '@kit.ArkUI';
import { common } from '@kit.AbilityKit';
import { AppColors } from '../theme/AppTheme';
import { InferenceMode } from '../services/InferenceMode';
import {
  Proactive, ProactiveConfig, FREQ_LOW, FREQ_MEDIUM, FREQ_HIGH, proactiveFrequencyLabel
} from '../services/Proactive';

/**
 * 本页颜色别名（唯一真源：`theme/AppTheme.ets`）。
 * 页面里不写任何裸色值 —— `_tools/verify-ux-contrast.mjs` 会断言。
 */
class Skin {
  static readonly sidePad: number = 28;
  static readonly bg: string = AppColors.bg;
  static readonly panel: string = AppColors.panel;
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
 * 「主动关怀」设置页（AI 助手升级第二批）。
 *
 * 入口：角色卡页设置集 →「主动关怀」（Cards.ets 的 EntryTiles，由 assistant-memory 统一加一行
 * `this.EntryTile('主动关怀', '问候 · 随机事件 · 提醒', Skin.accent, 'pages/ProactiveSettings')`）。
 * 主页面（Index）在冷启 / 回前台 / 前台定时器里调用 Proactive.ts 的 API 才会真的说话；
 * 本页只改配置（立即写 files/proactive.json）和跳转，不自己播音。
 *
 * 本页内容：
 *   - 主动问候开关；安静时段（HH:MM 起止，默认 23:30–07:30，跨午夜，[start,end)）；
 *   - 随机小事件开关 + 频率（低/中/高：对应冷却间隔、每次 tick 概率、每天上限）；
 *   - 天气感知开关（仅联网版 cloud flavor 可用；说明只有「联网智能」已开启时才会取天气，
 *     拿不到/超时自动按时间说话）；「我的城市」→ 跳转 pages/CloudToolsSettings 设置；
 *   - 云端 LLM 润色开关（可选，仅联网版注入后生效；失败/超时自动回落模板）；
 *   - 今日问候计数 + 「重置今日问候记录」；数据只存本机 files/proactive.json。
 *
 * 说明：本页**不 import CloudTools**（verify-cloud-tools 闸门只允许 Index / CloudToolsSettings /
 * CloudLlmEngine / CloudTools 引用它）；「我的城市」通过路由字符串跳到联网智能设置页。
 */
@Entry
@Component
struct ProactiveSettings {
  @State greetingOn: boolean = true;
  @State eventOn: boolean = true;
  @State frequency: string = FREQ_LOW;
  @State weatherOn: boolean = true;
  @State llmOn: boolean = true;
  @State quietStart: string = '23:30';
  @State quietEnd: string = '7:30';
  @State quietStartDraft: string = '23:30';
  @State quietEndDraft: string = '7:30';
  @State eventIntervalMin: number = 180;
  @State eventChance: number = 0.2;
  @State eventMaxPerDay: number = 2;
  @State cloudAllowed: boolean = false;
  @State greetedToday: number = 0;
  @State note: string = '';
  @State noteIsError: boolean = false;

  aboutToAppear(): void {
    this.cloudAllowed = InferenceMode.isCloudFlavor();
    try {
      const ctx = this.getUIContext().getHostContext() as common.UIAbilityContext;
      if (ctx) {
        Proactive.init(ctx.filesDir);
      }
    } catch (e) {
      // 拿不到 Context 时按内存默认值展示；保存时若写盘失败会由服务记录诊断，不崩
    }
    this.refresh();
  }

  onPageShow(): void {
    this.cloudAllowed = InferenceMode.isCloudFlavor();
    this.refresh();
  }

  /** 从服务读回配置（@State 逐字段赋值；不用对象展开，避免 ArkUI 观测不到） */
  private refresh(): void {
    const c: ProactiveConfig = Proactive.getConfig();
    this.greetingOn = c.greetingEnabled;
    this.eventOn = c.eventEnabled;
    this.frequency = c.eventFrequency;
    this.weatherOn = c.weatherEnabled;
    this.llmOn = c.llmEnabled;
    this.quietStart = c.quietStart;
    this.quietEnd = c.quietEnd;
    this.quietStartDraft = c.quietStart;
    this.quietEndDraft = c.quietEnd;
    this.eventIntervalMin = c.eventIntervalMin;
    this.eventChance = c.eventChance;
    this.eventMaxPerDay = c.eventMaxPerDay;
    this.greetedToday = Proactive.greetedTodayCount();
  }

  private setNote(msg: string, isError: boolean): void {
    this.note = msg;
    this.noteIsError = isError;
  }

  // ---- 事件处理 ----

  private onGreetingToggle(v: boolean): void {
    this.greetingOn = v;
    Proactive.setGreetingEnabled(v);
    this.setNote(v ? '主动问候已开启：冷启 / 回前台 / 前台定时时检查（同一时段每天最多一次）。'
      : '主动问候已关闭。', false);
  }

  private onEventToggle(v: boolean): void {
    this.eventOn = v;
    Proactive.setEventEnabled(v);
    this.setNote(v ? '随机小事件已开启（默认低频率，只在 App 前台）。' : '随机小事件已关闭。', false);
  }

  private onWeatherToggle(v: boolean): void {
    if (!this.cloudAllowed) {
      this.weatherOn = false;
      this.setNote('天气感知仅联网版（cloud flavor）可用；当前版本只按时间问候。', true);
      return;
    }
    this.weatherOn = v;
    Proactive.setWeatherEnabled(v);
    this.setNote(v ? '天气感知已开启：仅在「联网智能」已开启且能拿到天气时附加一句天气，拿不到/超时会按时间说。'
      : '天气感知已关闭：只按时间问候。', false);
  }

  private onLlmToggle(v: boolean): void {
    if (!this.cloudAllowed) {
      this.llmOn = false;
      this.setNote('云端 LLM 润色仅联网版可用；当前版本使用本地模板。', true);
      return;
    }
    this.llmOn = v;
    Proactive.setLlmEnabled(v);
    this.setNote(v ? '云端 LLM 润色已开启（可选）：超时/失败/格式不合规会自动回落模板，不阻塞。'
      : '云端 LLM 润色已关闭：问候使用本地模板。', false);
  }

  private onFrequency(level: string): void {
    if (!Proactive.setEventFrequency(level)) {
      this.setNote('未知的频率档位，未修改。', true);
      return;
    }
    this.refresh();
    this.setNote('随机事件频率：' + proactiveFrequencyLabel(level), false);
  }

  private saveQuiet(): void {
    const err: string = Proactive.setQuietHours(this.quietStartDraft, this.quietEndDraft);
    if (err.length > 0) {
      this.setNote(err, true);
      return;
    }
    this.refresh();
    this.setNote('安静时段已保存：' + this.quietStart + ' – ' + this.quietEnd + '（含起点、不含终点；跨午夜有效）。', false);
  }

  private resetToday(): void {
    Proactive.clearTodayGreetings();
    this.refresh();
    this.setNote('已清除今天的问候记录：下次触发时会重新问候。', false);
  }

  private openCitySettings(): void {
    if (!this.cloudAllowed) {
      this.setNote('「我的城市」在联网版的「联网智能」设置里配置。', true);
      return;
    }
    router.pushUrl({ url: 'pages/CloudToolsSettings' });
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
      .accessibilityText('返回')

      Text('主动关怀')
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
  IntroCard() {
    Column() {
      Text('她会主动开口，但不会打扰')
        .fontSize(14)
        .fontWeight(FontWeight.Medium)
        .fontColor(Skin.textMain)
      Text('在 App 打开时，按时间（早 / 午 / 晚 / 深夜）主动说一句问候；偶尔冒出一句随机小事件。'
        + '同一时段每天最多一次，安静时段不开口；所有记录只存在本机 files/proactive.json。')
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
  GreetingCard() {
    Column() {
      Row() {
        Column() {
          Text('主动问候')
            .fontSize(14)
            .fontWeight(FontWeight.Medium)
            .fontColor(Skin.textMain)
          Text('冷启 / 回前台 / 前台定时器检查时触发；同一时段（早 / 午 / 晚 / 深夜）每天最多 1 次，'
            + '按角色语言（日语 / 中文）说对应台词。')
            .fontSize(11)
            .lineHeight(18)
            .fontColor(Skin.textSub)
            .margin({ top: 3 })
        }
        .alignItems(HorizontalAlign.Start)
        .layoutWeight(1)

        Toggle({ type: ToggleType.Switch, isOn: this.greetingOn })
          .selectedColor(Skin.accent)
          .margin({ left: 10 })
          .onChange((v: boolean) => {
            if (v !== this.greetingOn) {
              this.onGreetingToggle(v);
            }
          })
          .accessibilityText('主动问候开关')
      }
      .width('100%')
      .alignItems(VerticalAlign.Top)

      Divider()
        .strokeWidth(1)
        .color(Skin.line)
        .margin({ top: 12, bottom: 12 })

      Text('安静时段')
        .fontSize(13)
        .fontWeight(FontWeight.Medium)
        .fontColor(Skin.textMain)
      Text('这段时间里不问候、也不触发随机事件。默认 23:30–07:30；含开始时间、不含结束时间，支持跨午夜。')
        .fontSize(11)
        .lineHeight(18)
        .fontColor(Skin.textSub)
        .margin({ top: 4 })

      Row({ space: 8 }) {
        TextInput({ text: this.quietStartDraft, placeholder: '23:30' })
          .height(44)
          .fontSize(14)
          .fontColor(Skin.textMain)
          .placeholderColor(Skin.textDim)
          .backgroundColor(Skin.field)
          .borderRadius(12)
          .padding({ left: 12, right: 12 })
          .maxLength(5)
          .type(InputType.Normal)
          .layoutWeight(1)
          .onChange((v: string) => {
            this.quietStartDraft = v;
          })
          .accessibilityText('安静时段开始，时:分')
        Text('–')
          .fontSize(14)
          .fontColor(Skin.textSub)
        TextInput({ text: this.quietEndDraft, placeholder: '07:30' })
          .height(44)
          .fontSize(14)
          .fontColor(Skin.textMain)
          .placeholderColor(Skin.textDim)
          .backgroundColor(Skin.field)
          .borderRadius(12)
          .padding({ left: 12, right: 12 })
          .maxLength(5)
          .type(InputType.Normal)
          .layoutWeight(1)
          .onChange((v: string) => {
            this.quietEndDraft = v;
          })
          .accessibilityText('安静时段结束，时:分')
        Button('保存')
          .height(44)
          .fontSize(14)
          .fontWeight(FontWeight.Medium)
          .fontColor(Skin.onAccent)
          .backgroundColor(Skin.accent)
          .borderRadius(12)
          .onClick(() => {
            this.saveQuiet();
          })
      }
      .width('100%')
      .alignItems(VerticalAlign.Center)
      .margin({ top: 10 })

      Text('格式 HH:MM（例如 23:30 / 07:30）；起点与终点相同视为无效。')
        .fontSize(10)
        .lineHeight(16)
        .fontColor(Skin.textDim)
        .margin({ top: 8 })

      Row() {
        Text('今天已问候的时段数：' + this.greetedToday + ' / 4')
          .fontSize(11)
          .fontColor(Skin.textSub)
          .layoutWeight(1)
        Button('重置今日记录')
          .height(36)
          .fontSize(12)
          .fontColor(Skin.textMain)
          .backgroundColor(Skin.panelSoft)
          .borderRadius(10)
          .onClick(() => {
            this.resetToday();
          })
      }
      .width('100%')
      .alignItems(VerticalAlign.Center)
      .margin({ top: 10 })
    }
    .width('100%')
    .alignItems(HorizontalAlign.Start)
    .padding({ left: 16, right: 16, top: 14, bottom: 14 })
    .backgroundColor(Skin.panel)
    .borderRadius(Skin.rCard)
    .margin({ top: 10 })
  }

  @Builder
  FreqOption(level: string, title: string, desc: string) {
    Row() {
      Column() {
        Text(title)
          .fontSize(13)
          .fontWeight(FontWeight.Medium)
          .fontColor(Skin.textMain)
        Text(desc)
          .fontSize(11)
          .lineHeight(17)
          .fontColor(Skin.textSub)
          .margin({ top: 2 })
      }
      .alignItems(HorizontalAlign.Start)
      .layoutWeight(1)

      Text(this.frequency === level ? '已选择' : '')
        .fontSize(11)
        .fontColor(Skin.accent)
        .margin({ left: 8 })
    }
    .width('100%')
    .alignItems(VerticalAlign.Center)
    .padding({ left: 12, right: 12, top: 10, bottom: 10 })
    .backgroundColor(this.frequency === level ? Skin.line : Skin.panelSoft)
    .borderRadius(12)
    .margin({ top: 8 })
    .onClick(() => {
      this.onFrequency(level);
    })
    .accessibilityText('随机事件频率：' + title + (this.frequency === level ? '，已选择' : ''))
  }

  @Builder
  EventCard() {
    Column() {
      Row() {
        Column() {
          Text('随机小事件')
            .fontSize(14)
            .fontWeight(FontWeight.Medium)
            .fontColor(Skin.textMain)
          Text('按概率和间隔从事件池里挑一句（例如「突然想问你…今天有没有好好喝水？」「窗外好像下雨了？」）；'
            + '只在 App 前台触发，安静时段不触发。')
            .fontSize(11)
            .lineHeight(18)
            .fontColor(Skin.textSub)
            .margin({ top: 3 })
        }
        .alignItems(HorizontalAlign.Start)
        .layoutWeight(1)

        Toggle({ type: ToggleType.Switch, isOn: this.eventOn })
          .selectedColor(Skin.accent)
          .margin({ left: 10 })
          .onChange((v: boolean) => {
            if (v !== this.eventOn) {
              this.onEventToggle(v);
            }
          })
          .accessibilityText('随机小事件开关')
      }
      .width('100%')
      .alignItems(VerticalAlign.Top)

      Text('频率')
        .fontSize(12)
        .fontWeight(FontWeight.Medium)
        .fontColor(Skin.textMain)
        .margin({ top: 14 })

      this.FreqOption(FREQ_LOW, '低（默认）', '冷却 180 分钟 · 每次检查 20% 机会 · 每天最多 2 次')
      this.FreqOption(FREQ_MEDIUM, '中', '冷却 90 分钟 · 每次检查 30% 机会 · 每天最多 3 次')
      this.FreqOption(FREQ_HIGH, '高', '冷却 30 分钟 · 每次检查 50% 机会 · 每天最多 4 次')

      Text('当前：冷却 ' + this.eventIntervalMin + ' 分钟 · 概率 ' + Math.round(this.eventChance * 100)
        + '% · 每天最多 ' + this.eventMaxPerDay + ' 次。检查间隔为前台定时器 60 秒。')
        .fontSize(10)
        .lineHeight(16)
        .fontColor(Skin.textDim)
        .margin({ top: 10 })
    }
    .width('100%')
    .alignItems(HorizontalAlign.Start)
    .padding({ left: 16, right: 16, top: 14, bottom: 14 })
    .backgroundColor(Skin.panel)
    .borderRadius(Skin.rCard)
    .margin({ top: 10 })
  }

  @Builder
  CloudCard() {
    Column() {
      Row() {
        Column() {
          Row() {
            Text('天气感知')
              .fontSize(14)
              .fontWeight(FontWeight.Medium)
              .fontColor(Skin.textMain)
            Text(this.cloudAllowed ? '仅联网版' : '仅联网版可用')
              .fontSize(10)
              .fontColor(this.cloudAllowed ? Skin.accent : Skin.warn)
              .margin({ left: 8 })
          }
          .alignItems(VerticalAlign.Center)

          Text(this.cloudAllowed
            ? '需要同时满足：联网版（cloud flavor）+ 联网模式 + 「联网智能」已开启并有可用天气源。'
              + '能拿到天气时在问候后加一句（雨/雪/晴/多云）；拿不到、关闭或 1.2 秒超时则只按时间问候，不阻塞。'
            : '当前是纯本地版本（商店版），没有网络权限，只按时间问候，不会联网查询天气。')
            .fontSize(11)
            .lineHeight(18)
            .fontColor(Skin.textSub)
            .margin({ top: 3 })
        }
        .alignItems(HorizontalAlign.Start)
        .layoutWeight(1)

        Toggle({ type: ToggleType.Switch, isOn: this.weatherOn && this.cloudAllowed })
          .selectedColor(Skin.accent)
          .margin({ left: 10 })
          .enabled(this.cloudAllowed)
          .onChange((v: boolean) => {
            if (v !== this.weatherOn) {
              this.onWeatherToggle(v);
            }
          })
          .accessibilityText('天气感知开关')
      }
      .width('100%')
      .alignItems(VerticalAlign.Top)

      Divider()
        .strokeWidth(1)
        .color(Skin.line)
        .margin({ top: 12, bottom: 12 })

      Text('我的城市')
        .fontSize(13)
        .fontWeight(FontWeight.Medium)
        .fontColor(Skin.textMain)
      Text('天气感知使用的城市在「联网智能 → 我的城市」里设置（例如：东京 / Tokyo）；'
        + '城市名随天气查询发给所选天气源。')
        .fontSize(11)
        .lineHeight(18)
        .fontColor(Skin.textSub)
        .margin({ top: 4 })

      Button(this.cloudAllowed ? '去设置我的城市' : '仅联网版可设置城市')
        .height(40)
        .fontSize(13)
        .fontWeight(FontWeight.Medium)
        .fontColor(this.cloudAllowed ? Skin.onAccent : Skin.textDim)
        .backgroundColor(this.cloudAllowed ? Skin.accent : Skin.panelSoft)
        .borderRadius(12)
        .enabled(this.cloudAllowed)
        .margin({ top: 10 })
        .onClick(() => {
          this.openCitySettings();
        })

      Divider()
        .strokeWidth(1)
        .color(Skin.line)
        .margin({ top: 12, bottom: 12 })

      Row() {
        Column() {
          Text('云端 LLM 润色（可选）')
            .fontSize(13)
            .fontWeight(FontWeight.Medium)
            .fontColor(Skin.textMain)
          Text(this.cloudAllowed
            ? '联网版可让云端 LLM 生成一句更贴合角色的问候（返回 日本語|||中文）；超时 2.5 秒、失败、格式不合规或带阿拉伯数字都会自动回落本地模板，不阻塞。'
            : '仅联网版可用；当前版本使用本地模板。')
            .fontSize(11)
            .lineHeight(18)
            .fontColor(Skin.textSub)
            .margin({ top: 3 })
        }
        .alignItems(HorizontalAlign.Start)
        .layoutWeight(1)

        Toggle({ type: ToggleType.Switch, isOn: this.llmOn && this.cloudAllowed })
          .selectedColor(Skin.accent)
          .margin({ left: 10 })
          .enabled(this.cloudAllowed)
          .onChange((v: boolean) => {
            if (v !== this.llmOn) {
              this.onLlmToggle(v);
            }
          })
          .accessibilityText('云端 LLM 润色开关')
      }
      .width('100%')
      .alignItems(VerticalAlign.Top)
    }
    .width('100%')
    .alignItems(HorizontalAlign.Start)
    .padding({ left: 16, right: 16, top: 14, bottom: 14 })
    .backgroundColor(Skin.panel)
    .borderRadius(Skin.rCard)
    .margin({ top: 10 })
  }

  @Builder
  PrivacyCard() {
    Column() {
      Text('数据与隐私')
        .fontSize(13)
        .fontWeight(FontWeight.Medium)
        .fontColor(Skin.textMain)
      Text('· 问候去重、随机事件去重与全部配置只保存在本机沙箱 files/proactive.json；不上传、不写日志正文。')
        .fontSize(11)
        .lineHeight(18)
        .fontColor(Skin.textSub)
        .margin({ top: 8 })
      Text('· 本服务不申请定位权限；只有联网版、联网模式且「联网智能」已开启并打开「天气感知」时，'
        + '才由联网智能模块用你设置的城市查询天气（与直接问天气走同一套门控与数据源）。')
        .fontSize(11)
        .lineHeight(18)
        .fontColor(Skin.textSub)
        .margin({ top: 4 })
      Text('· 主动关怀只在 App 前台（页面可见）时触发，不使用后台任务、不弹系统通知；'
        + '定时提醒 / 闹钟请在「提醒设置」或对话里设置（走系统代理提醒）。')
        .fontSize(11)
        .lineHeight(18)
        .fontColor(Skin.textSub)
        .margin({ top: 4 })
      Text('· 关闭主动问候后不会再主动气泡或朗读；安静时段内不问候、不触发随机事件。')
        .fontSize(11)
        .lineHeight(18)
        .fontColor(Skin.textDim)
        .margin({ top: 4 })
    }
    .width('100%')
    .alignItems(HorizontalAlign.Start)
    .padding({ left: 16, right: 16, top: 14, bottom: 14 })
    .backgroundColor(Skin.panel)
    .borderRadius(Skin.rCard)
    .margin({ top: 22 })
  }

  build() {
    Column() {
      this.TopBar()

      Scroll() {
        Column() {
          this.IntroCard()
          this.SectionTitle('主动问候')
          this.GreetingCard()
          this.SectionTitle('随机小事件')
          this.EventCard()
          this.SectionTitle('天气与云端（仅联网版）')
          this.CloudCard()
          this.PrivacyCard()

          if (this.note.length > 0) {
            Text(this.note)
              .fontSize(12)
              .lineHeight(20)
              .fontColor(this.noteIsError ? Skin.warn : Skin.textSub)
              .margin({ top: 14 })
              .accessibilityText('提示：' + this.note)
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
