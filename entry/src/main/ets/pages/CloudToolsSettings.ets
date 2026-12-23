import { router } from '@kit.ArkUI';
import { common } from '@kit.AbilityKit';
import { AppColors } from '../theme/AppTheme';
import { InferenceMode } from '../services/InferenceMode';
import {
  CloudTools, CloudToolSpec,
  SOURCE_PREF_AUTO, SOURCE_PREF_DOMESTIC, SOURCE_PREF_OVERSEAS
} from '../services/CloudTools';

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

/** 工具列表的一行（状态在 refresh 时算好，避免 @Builder 按值传参不刷新） */
interface ToolRow {
  id: string;
  label: string;
  desc: string;
  provider: string;
  sends: string;
  network: boolean;
  tag: string;
  tagTint: string;
  on: boolean;
}

/**
 * 联网智能设置页（**仅联网版 cloud flavor 显示**）。
 *
 * 入口：角色卡页（设置集）→ 联网智能（Cards 里由 InferenceMode.isCloudFlavor() 门控）。
 * 商店版（local flavor）：Cards 不渲染入口；本页即使被深链，也只显示
 * 「纯本地版本不包含联网智能」，不读取 CloudTools 配置、不渲染任何开关。
 *
 * 页面内容：
 *   - 总开关：首次开启弹 CloudTools.PRIVACY_MESSAGE（说明会向 Open-Meteo 等发送城市名/查询词）；
 *   - 「我的城市」：TextInput + 保存；CloudTools.validateCity 校验（最长 40 字符、禁控制字符/URL 符号）；
 *   - 工具列表：用户可在「联网智能」设置页逐个关掉；每个工具显示 联网 / 本机 标签与发送内容；
 *   - 数据与隐私说明：列出第三方、发送的数据与署名。
 *
 * 模式门控：cloud flavor 下如果当前仍是「本地模式」，本页可预先配置，但 CloudTools.requires()
 * 为 false，工具不会生效、也不会发任何网络请求；页面会明确提示。
 */
@Entry
@Component
struct CloudToolsSettings {
  /** 当前构建是否联网版（cloud flavor） */
  @State cloudAllowed: boolean = false;
  /** 当前模式门控是否满足（cloud flavor + 联网模式） */
  @State gateOpen: boolean = false;
  /** 当前模式名（展示用） */
  @State modeLabel: string = '';
  /** 总开关（已同意隐私说明且 enabled） */
  @State switchOn: boolean = false;
  /** 是否已同意隐私说明 */
  @State privacyAccepted: boolean = false;
  /** 已保存的城市 */
  @State city: string = '';
  /** 输入框里的城市草稿 */
  @State cityDraft: string = '';
  /** 城市名长度上限（refresh 时从 CloudTools.CITY_MAX_LEN 同步，避免 @Builder 直接引用服务常量） */
  @State cityMax: number = 0;
  /** 工具行 */
  @State tools: ToolRow[] = [];
  /** 页内提示 */
  @State note: string = '';
  /** 自动检测到的地区（i18n 系统区域/语言/时区，不联网不定位） */
  @State regionLabel: string = '';
  /** 数据源偏好：auto / domestic / overseas */
  @State sourcePref: string = SOURCE_PREF_AUTO;
  /** 已保存的和风 API Host */
  @State qweatherHostSaved: string = '';
  /** 和风 API Host 草稿 */
  @State qweatherHostDraft: string = '';
  /** 和风 API Key 草稿（Password 输入，不回显已保存值） */
  @State qweatherKeyDraft: string = '';
  /** 高德 Key 草稿（Password 输入） */
  @State amapKeyDraft: string = '';
  /** 和风配置状态（Host + Key 是否完整） */
  @State qweatherConfigured: boolean = false;
  /** 高德 Key 是否已配置 */
  @State amapConfigured: boolean = false;
  /** 是否已保存和风 Key / 高德 Key（用于占位文案） */
  @State hasQweatherKey: boolean = false;
  @State hasAmapKey: boolean = false;

  aboutToAppear(): void {
    this.cloudAllowed = InferenceMode.isCloudFlavor();
    if (!this.cloudAllowed) {
      // local flavor：不初始化、不读取任何联网配置
      return;
    }
    try {
      const ctx = this.getUIContext().getHostContext() as common.UIAbilityContext;
      if (ctx) {
        if (!InferenceMode.isLoaded()) {
          InferenceMode.init(ctx.filesDir, null);
        }
        if (!CloudTools.isLoaded()) {
          CloudTools.init(ctx.filesDir, null);
        }
      }
    } catch (e) { /* 读不到上下文按默认值展示，保存时会提示写入失败 */ }
    this.refresh();
  }

  onPageShow(): void {
    if (this.cloudAllowed) {
      this.refresh();
    }
  }

  private refresh(): void {
    this.cloudAllowed = InferenceMode.isCloudFlavor();
    if (!this.cloudAllowed) {
      return;
    }
    this.gateOpen = CloudTools.requires();
    this.modeLabel = InferenceMode.currentLabel();
    this.switchOn = CloudTools.isConfiguredEnabled();
    this.privacyAccepted = CloudTools.isPrivacyAccepted();
    this.city = CloudTools.myCity();
    this.cityDraft = this.city;
    this.cityMax = CloudTools.CITY_MAX_LEN;
    this.regionLabel = CloudTools.regionLabel();
    this.sourcePref = CloudTools.sourcePref();
    this.qweatherHostSaved = CloudTools.qweatherHost();
    this.qweatherHostDraft = this.qweatherHostSaved;
    this.hasQweatherKey = CloudTools.hasQweatherKey();
    this.hasAmapKey = CloudTools.hasAmapKey();
    this.qweatherConfigured = CloudTools.qweatherConfigured();
    this.amapConfigured = CloudTools.amapConfigured();
    this.qweatherKeyDraft = '';
    this.amapKeyDraft = '';
    this.tools = this.buildRows();
  }

  private buildRows(): ToolRow[] {
    if (!this.cloudAllowed) {
      return [];
    }
    const specs: CloudToolSpec[] = CloudTools.toolSpecs();
    const out: ToolRow[] = [];
    for (let i = 0; i < specs.length; i++) {
      const s: CloudToolSpec = specs[i];
      out.push({
        id: s.id,
        label: s.label,
        desc: s.desc,
        provider: s.provider,
        sends: s.sends,
        network: s.network,
        tag: s.network ? '联网' : '本机',
        tagTint: s.network ? Skin.warn : Skin.accent,
        on: CloudTools.isToolConfigured(s.id)
      });
    }
    return out;
  }

  // ---- 交互 ----

  private onMasterToggle(v: boolean): void {
    if (!this.cloudAllowed) {
      return;
    }
    if (!v) {
      const saved: boolean = CloudTools.setEnabled(false);
      this.refresh();
      this.note = saved ? '已关闭联网智能：不会发起任何工具网络请求'
        : '已关闭，但保存失败（重启后会恢复上次选择）';
      return;
    }
    if (CloudTools.isPrivacyAccepted()) {
      const saved: boolean = CloudTools.setEnabled(true);
      this.refresh();
      this.note = saved ? '已开启联网智能' : '已开启，但保存失败（重启后会恢复关闭）';
      return;
    }
    this.confirmPrivacy();
  }

  /** 首次开启：先弹隐私说明（向 Open-Meteo 等第三方发送城市名/查询词），同意后才落盘 */
  private confirmPrivacy(): void {
    AlertDialog.show({
      title: CloudTools.PRIVACY_TITLE,
      message: CloudTools.PRIVACY_MESSAGE,
      autoCancel: false,
      primaryButton: {
        value: CloudTools.PRIVACY_CANCEL,
        action: () => {
          this.refresh();
          this.note = '已取消：未开启联网智能，不会发起网络请求';
        }
      },
      secondaryButton: {
        value: CloudTools.PRIVACY_ACCEPT,
        action: () => {
          if (!this.cloudAllowed) {
            return;
          }
          const saved: boolean = CloudTools.acceptPrivacyAndEnable();
          this.refresh();
          this.note = saved ? '已同意隐私说明并开启联网智能'
            : '已同意，但保存失败（重启后需重新开启）';
        }
      }
    });
  }

  private onToolToggle(id: string, v: boolean): void {
    if (!this.cloudAllowed) {
      return;
    }
    const saved: boolean = CloudTools.setToolEnabled(id, v);
    this.refresh();
    this.note = saved ? ('已' + (v ? '启用' : '关闭') + '「' + this.toolLabel(id) + '」')
      : '工具开关保存失败';
  }

  private toolLabel(id: string): string {
    for (let i = 0; i < this.tools.length; i++) {
      if (this.tools[i].id === id) {
        return this.tools[i].label;
      }
    }
    return id;
  }

  private onCityChange(v: string): void {
    this.cityDraft = v;
    if (this.note.length > 0) {
      this.note = '';
    }
  }

  private saveCity(): void {
    if (!this.cloudAllowed) {
      return;
    }
    const err: string = CloudTools.setCity(this.cityDraft);
    if (err.length > 0) {
      // 「已设置，但写入文件失败」也要刷新显示；其余是校验错误（不改值）
      if (err.indexOf('已设置') === 0) {
        this.refresh();
      }
      this.note = err;
      return;
    }
    this.refresh();
    this.note = this.city.length > 0 ? ('已保存城市：' + this.city)
      : '已清空城市（问天气时会提示先设置「我的城市」）';
  }

  // ---- 数据源偏好 / 用户自备 Key ----

  private onSourcePref(pref: string): void {
    if (!this.cloudAllowed) {
      return;
    }
    const saved: boolean = CloudTools.setSourcePref(pref);
    this.refresh();
    this.note = saved ? ('数据源偏好：' + CloudTools.sourcePrefLabel(pref))
      : '数据源偏好保存失败（重启后恢复上次选择）';
  }

  private onQWeatherHostChange(v: string): void {
    this.qweatherHostDraft = v;
    if (this.note.length > 0) {
      this.note = '';
    }
  }

  private onQWeatherKeyChange(v: string): void {
    this.qweatherKeyDraft = v;
    if (this.note.length > 0) {
      this.note = '';
    }
  }

  private onAmapKeyChange(v: string): void {
    this.amapKeyDraft = v;
    if (this.note.length > 0) {
      this.note = '';
    }
  }

  private saveQWeather(): void {
    if (!this.cloudAllowed) {
      return;
    }
    const err: string = CloudTools.setQweatherConfig(this.qweatherHostDraft, this.qweatherKeyDraft);
    if (err.length > 0) {
      if (err.indexOf('已保存') === 0) {
        this.refresh();
      }
      this.note = err;
      return;
    }
    this.refresh();
    this.note = '已保存和风天气配置（API Host + API Key 只存本机沙箱）';
  }

  private clearQWeather(): void {
    if (!this.cloudAllowed) {
      return;
    }
    const saved: boolean = CloudTools.clearQweather();
    this.refresh();
    this.note = saved ? '已清空和风天气配置' : '已清空，但保存失败（重启后可能恢复）';
  }

  private saveAmap(): void {
    if (!this.cloudAllowed) {
      return;
    }
    const err: string = CloudTools.setAmapKey(this.amapKeyDraft);
    if (err.length > 0) {
      if (err.indexOf('已保存') === 0) {
        this.refresh();
      }
      this.note = err;
      return;
    }
    this.refresh();
    this.note = '已保存高德 Web 服务 Key（只存本机沙箱）';
  }

  private clearAmap(): void {
    if (!this.cloudAllowed) {
      return;
    }
    const saved: boolean = CloudTools.clearAmap();
    this.refresh();
    this.note = saved ? '已清空高德 Key' : '已清空，但保存失败（重启后可能恢复）';
  }

  private toolCountText(): string {
    let on: number = 0;
    for (let i = 0; i < this.tools.length; i++) {
      if (this.tools[i].on) {
        on++;
      }
    }
    return '已启用 ' + on + ' / ' + this.tools.length + ' 个工具';
  }

  private modeHint(): string {
    if (this.gateOpen) {
      return '当前为联网模式：工具可用（取决于总开关与单工具开关）。';
    }
    return '当前为' + this.modeLabel + '：联网智能不会生效，也不会发起任何网络请求。'
      + '可在「推理方式」里切到联网模式后再使用。';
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

      Text('联网智能')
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
      Text('这个安装包不申请网络权限，不包含联网智能（天气 / 百科 / 汇率等），所有能力都在本机运行。')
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

      Text(this.modeHint())
        .fontSize(12)
        .lineHeight(20)
        .fontColor(Skin.textSub)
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
  RegionCard() {
    Column() {
      Text('自动检测到的地区')
        .fontSize(11)
        .fontColor(Skin.textDim)
      Text(this.regionLabel)
        .fontSize(14)
        .fontWeight(FontWeight.Medium)
        .fontColor(Skin.accent)
        .margin({ top: 4 })
      Text('只用系统区域 / 系统语言 / 系统时区判定（本地信息，不申请定位、不做 IP 定位）；'
        + '换地区或系统语言后下次启动重新判定。')
        .fontSize(11)
        .lineHeight(18)
        .fontColor(Skin.textSub)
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
  PrefOption(pref: string, title: string, desc: string) {
    Column() {
      Row() {
        Text(title)
          .fontSize(14)
          .fontWeight(FontWeight.Medium)
          .fontColor(Skin.textMain)
          .layoutWeight(1)
        Text(this.sourcePref === pref ? '已选择' : '')
          .fontSize(11)
          .fontColor(Skin.accent)
      }
      .width('100%')
      .alignItems(VerticalAlign.Center)

      Text(desc)
        .fontSize(11)
        .lineHeight(18)
        .fontColor(Skin.textSub)
        .margin({ top: 4 })
    }
    .width('100%')
    .alignItems(HorizontalAlign.Start)
    .padding({ left: 14, right: 14, top: 11, bottom: 11 })
    .backgroundColor(this.sourcePref === pref ? Skin.panelActive : Skin.panel)
    .borderRadius(12)
    .border({
      width: 1.5,
      color: this.sourcePref === pref ? Skin.accent : Skin.line
    })
    .margin({ top: 8 })
    .onClick(() => {
      this.onSourcePref(pref);
    })
  }

  @Builder
  SourcePrefCard() {
    Column() {
      this.PrefOption(SOURCE_PREF_AUTO, '自动（按地区，推荐）',
        '国内地区：和风/高德优先，无 Key 或失败/超时回落海外；海外地区：海外源优先，失败可回落国内（若已配置）。'
          + '结果会标明「数据来源=国内/海外」。')
      this.PrefOption(SOURCE_PREF_DOMESTIC, '仅国内',
        '只用和风 / 高德；不向境外服务发送任何数据。维基百科 / 汇率暂无可靠免费国内源，会明确提示不可用。')
      this.PrefOption(SOURCE_PREF_OVERSEAS, '仅海外',
        '只用 Open-Meteo（+ OSM Nominatim）/ Wikipedia / Frankfurter；不请求和风/高德（即使配置了 Key）。')
    }
    .width('100%')
    .alignItems(HorizontalAlign.Start)
  }

  @Builder
  QWeatherCard() {
    Column() {
      Row() {
        Text('和风天气 QWeather（国内主源）')
          .fontSize(13)
          .fontWeight(FontWeight.Medium)
          .fontColor(Skin.textMain)
          .layoutWeight(1)
        Text(this.qweatherConfigured ? '已配置' : '未配置')
          .fontSize(11)
          .fontColor(this.qweatherConfigured ? Skin.accent : Skin.warn)
      }
      .width('100%')
      .alignItems(VerticalAlign.Center)

      Text('申请：console.qweather.com → 控制台「设置」查看 API Host →「项目管理」创建 API Key。'
        + '按量计费每月 50,000 次以内 0 元；需注册并完成开发者认证（以官网为准）。')
        .fontSize(11)
        .lineHeight(18)
        .fontColor(Skin.textSub)
        .margin({ top: 6 })

      TextInput({ text: this.qweatherHostDraft, placeholder: 'API Host，例如 xxxx.qweatherapi.com' })
        .height(42)
        .fontSize(13)
        .fontColor(Skin.textMain)
        .placeholderColor(Skin.textDim)
        .backgroundColor(Skin.field)
        .borderRadius(10)
        .padding({ left: 10, right: 10 })
        .maxLength(100)
        .margin({ top: 8 })
        .onChange((v: string) => {
          this.onQWeatherHostChange(v);
        })

      TextInput({
        text: this.qweatherKeyDraft,
        placeholder: this.hasQweatherKey ? 'API Key 已保存（留空保持不变）' : 'API Key'
      })
        .height(42)
        .fontSize(13)
        .fontColor(Skin.textMain)
        .placeholderColor(Skin.textDim)
        .backgroundColor(Skin.field)
        .borderRadius(10)
        .padding({ left: 10, right: 10 })
        .type(InputType.Password)
        .maxLength(128)
        .margin({ top: 8 })
        .onChange((v: string) => {
          this.onQWeatherKeyChange(v);
        })

      Row({ space: 10 }) {
        Button('保存和风配置')
          .height(40)
          .fontSize(13)
          .fontWeight(FontWeight.Medium)
          .fontColor(Skin.onAccent)
          .backgroundColor(Skin.accent)
          .borderRadius(10)
          .onClick(() => {
            this.saveQWeather();
          })
        Button('清除')
          .height(40)
          .fontSize(13)
          .fontColor(Skin.textSub)
          .backgroundColor(Skin.panelSoft)
          .borderRadius(10)
          .onClick(() => {
            this.clearQWeather();
          })
      }
      .width('100%')
      .margin({ top: 10 })

      Text('Key 只保存在本机沙箱，密文输入、不写日志、不回显；请求时只通过 X-QW-Api-Key 发送给和风 API Host。')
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
  AmapCard() {
    Column() {
      Row() {
        Text('高德地图（国内备源）')
          .fontSize(13)
          .fontWeight(FontWeight.Medium)
          .fontColor(Skin.textMain)
          .layoutWeight(1)
        Text(this.amapConfigured ? '已配置' : '未配置')
          .fontSize(11)
          .fontColor(this.amapConfigured ? Skin.accent : Skin.warn)
      }
      .width('100%')
      .alignItems(VerticalAlign.Center)

      Text('申请：lbs.amap.com 注册并完成个人认证开发者 → 控制台创建 Web 服务 Key。'
        + '个人认证：天气预报 5,000 次/月（QPS 3），地理编码按控制台配额（以官网定价页为准）。')
        .fontSize(11)
        .lineHeight(18)
        .fontColor(Skin.textSub)
        .margin({ top: 6 })

      TextInput({
        text: this.amapKeyDraft,
        placeholder: this.hasAmapKey ? 'Web 服务 Key 已保存（留空保持不变）' : '高德 Web 服务 Key'
      })
        .height(42)
        .fontSize(13)
        .fontColor(Skin.textMain)
        .placeholderColor(Skin.textDim)
        .backgroundColor(Skin.field)
        .borderRadius(10)
        .padding({ left: 10, right: 10 })
        .type(InputType.Password)
        .maxLength(128)
        .margin({ top: 8 })
        .onChange((v: string) => {
          this.onAmapKeyChange(v);
        })

      Row({ space: 10 }) {
        Button('保存高德 Key')
          .height(40)
          .fontSize(13)
          .fontWeight(FontWeight.Medium)
          .fontColor(Skin.onAccent)
          .backgroundColor(Skin.accent)
          .borderRadius(10)
          .onClick(() => {
            this.saveAmap();
          })
        Button('清除')
          .height(40)
          .fontSize(13)
          .fontColor(Skin.textSub)
          .backgroundColor(Skin.panelSoft)
          .borderRadius(10)
          .onClick(() => {
            this.clearAmap();
          })
      }
      .width('100%')
      .margin({ top: 10 })

      Text('Key 只保存在本机沙箱，密文输入、不写日志；请求时只发送给 restapi.amap.com。')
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
  OverseasCard() {
    Column() {
      Text('海外源（兜底 / 仅海外，无需 Key）')
        .fontSize(13)
        .fontWeight(FontWeight.Medium)
        .fontColor(Skin.textMain)
      Text('· 天气：Open-Meteo（+ OpenStreetMap Nominatim 中文城市名兜底，© OpenStreetMap contributors）')
        .fontSize(11)
        .lineHeight(18)
        .fontColor(Skin.textSub)
        .margin({ top: 6 })
      Text('· 百科：Wikipedia；汇率：Frankfurter（欧洲央行参考汇率）')
        .fontSize(11)
        .lineHeight(18)
        .fontColor(Skin.textSub)
        .margin({ top: 4 })
      Text('· 自动模式：国内源未配置/失败/超时 → 自动回落海外，结果标「数据来源=海外」；'
        + '仅国内模式：绝不请求这些服务；仅海外模式：只走这些服务。')
        .fontSize(11)
        .lineHeight(18)
        .fontColor(Skin.textSub)
        .margin({ top: 4 })
    }
    .width('100%')
    .alignItems(HorizontalAlign.Start)
    .padding({ left: 16, right: 16, top: 14, bottom: 14 })
    .backgroundColor(Skin.panel)
    .borderRadius(Skin.rCard)
    .margin({ top: 12 })
  }

  @Builder
  MasterCard() {
    Column() {
      Row() {
        Column() {
          Text('联网智能')
            .fontSize(15)
            .fontWeight(FontWeight.Medium)
            .fontColor(Skin.textMain)
          Text('天气 / 时间 / 维基百科 / 汇率 / 算式 / 单位换算；国内源优先，自动模式可回落海外')
            .fontSize(11)
            .lineHeight(18)
            .fontColor(Skin.textSub)
            .margin({ top: 4 })
        }
        .alignItems(HorizontalAlign.Start)
        .layoutWeight(1)

        Toggle({ type: ToggleType.Switch, isOn: this.switchOn })
          .selectedColor(Skin.accent)
          .onChange((v: boolean) => {
            this.onMasterToggle(v);
          })
      }
      .width('100%')
      .alignItems(VerticalAlign.Center)

      Text(this.privacyAccepted
        ? '已同意隐私说明：按数据源设置向对应服务发送城市名 / 查询词 / 货币代码；Key 只存本机。'
        : '首次开启前会先弹出隐私说明（含国内源与可能回落的海外源）。')
        .fontSize(11)
        .lineHeight(18)
        .fontColor(Skin.textDim)
        .margin({ top: 8 })
    }
    .width('100%')
    .alignItems(HorizontalAlign.Start)
    .padding({ left: 16, right: 16, top: 14, bottom: 14 })
    .backgroundColor(this.switchOn ? Skin.panelActive : Skin.panel)
    .borderRadius(Skin.rCard)
    .border({
      width: 1.5,
      color: this.switchOn ? Skin.accent : Skin.line
    })
    .margin({ top: 12 })
  }

  @Builder
  CityCard() {
    Column() {
      Text('我的城市')
        .fontSize(13)
        .fontWeight(FontWeight.Medium)
        .fontColor(Skin.textMain)
      Text('问天气时使用；也可以在对话里直接说「北京天气怎么样」临时指定城市。')
        .fontSize(11)
        .lineHeight(18)
        .fontColor(Skin.textSub)
        .margin({ top: 4 })

      Row({ space: 10 }) {
        TextInput({ text: this.cityDraft, placeholder: '例如：东京 / Tokyo' })
          .height(44)
          .fontSize(14)
          .fontColor(Skin.textMain)
          .placeholderColor(Skin.textDim)
          .backgroundColor(Skin.field)
          .borderRadius(12)
          .padding({ left: 12, right: 12 })
          .maxLength(this.cityMax)
          .layoutWeight(1)
          .onChange((v: string) => {
            this.onCityChange(v);
          })

        Button('保存')
          .height(44)
          .fontSize(14)
          .fontWeight(FontWeight.Medium)
          .fontColor(Skin.onAccent)
          .backgroundColor(Skin.accent)
          .borderRadius(12)
          .onClick(() => {
            this.saveCity();
          })
      }
      .width('100%')
      .alignItems(VerticalAlign.Center)
      .margin({ top: 10 })

      Text('城市名最多 ' + this.cityMax + ' 个字符；只允许文字、空格与 . , \' - ( ) ·')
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
  ToolsSection() {
    Column() {
      Row() {
        Text('工具')
          .fontSize(13)
          .fontWeight(FontWeight.Medium)
          .fontColor(Skin.textMain)
          .layoutWeight(1)
        Text(this.toolCountText())
          .fontSize(10)
          .fontColor(Skin.textDim)
      }
      .width('100%')
      .alignItems(VerticalAlign.Center)
      .margin({ top: 22, bottom: 8 })

      ForEach(this.tools, (r: ToolRow) => {
        Column() {
          Row() {
            Column() {
              Row() {
                Text(r.label)
                  .fontSize(13)
                  .fontWeight(FontWeight.Medium)
                  .fontColor(Skin.textMain)
                Text(r.tag)
                  .fontSize(10)
                  .fontColor(r.tagTint)
                  .margin({ left: 8 })
              }
              .alignItems(VerticalAlign.Center)

              Text(r.desc)
                .fontSize(11)
                .lineHeight(17)
                .fontColor(Skin.textSub)
                .margin({ top: 3 })

              Text('提供方：' + r.provider + ' · 发送：' + r.sends)
                .fontSize(10)
                .lineHeight(16)
                .fontColor(Skin.textDim)
                .margin({ top: 4 })
            }
            .alignItems(HorizontalAlign.Start)
            .layoutWeight(1)

            Toggle({ type: ToggleType.Switch, isOn: r.on })
              .selectedColor(Skin.accent)
              .margin({ left: 10 })
              .onChange((v: boolean) => {
                this.onToolToggle(r.id, v);
              })
          }
          .width('100%')
          .alignItems(VerticalAlign.Top)
        }
        .width('100%')
        .alignItems(HorizontalAlign.Start)
        .padding({ left: 16, right: 16, top: 12, bottom: 12 })
        .backgroundColor(Skin.panel)
        .borderRadius(Skin.rCard)
        .margin({ top: 10 })
      }, (r: ToolRow) => r.id + '|' + (r.on ? '1' : '0'))
    }
    .width('100%')
    .alignItems(HorizontalAlign.Start)
  }

  @Builder
  PrivacyCard() {
    Column() {
      Text('数据与隐私')
        .fontSize(13)
        .fontWeight(FontWeight.Medium)
        .fontColor(Skin.textMain)
      Text('· 地区判定：只用系统区域 / 系统语言 / 系统时区（本地信息），不申请定位、不做 IP 定位、不外发')
        .fontSize(11)
        .lineHeight(18)
        .fontColor(Skin.textSub)
        .margin({ top: 8 })
      Text('· 国内优先：天气/城市解析 → 和风天气（API Host + API Key）或高德地图（Web 服务 Key），均为用户自备 Key')
        .fontSize(11)
        .lineHeight(18)
        .fontColor(Skin.textSub)
        .margin({ top: 4 })
      Text('· 海外兜底（自动模式可能回落 / 仅海外）：Open-Meteo、OpenStreetMap Nominatim（© OpenStreetMap contributors，ODbL）、'
        + 'Wikipedia（CC BY-SA 4.0）、Frankfurter（欧洲央行参考汇率）；结果标「数据来源=海外」')
        .fontSize(11)
        .lineHeight(18)
        .fontColor(Skin.textSub)
        .margin({ top: 4 })
      Text('· 仅国内模式：不会发起任何境外请求；维基百科 / 汇率暂无国内源，会明确提示不可用')
        .fontSize(11)
        .lineHeight(18)
        .fontColor(Skin.textSub)
        .margin({ top: 4 })
      Text('· 发送内容：城市名（天气，不发定位）、查询词（百科）、货币代码（汇率，不发金额）；不发送对话全文/账号/Key')
        .fontSize(11)
        .lineHeight(18)
        .fontColor(Skin.textSub)
        .margin({ top: 4 })
      Text('· 时间 / 算式 / 单位换算：本机完成，不联网')
        .fontSize(11)
        .lineHeight(18)
        .fontColor(Skin.textSub)
        .margin({ top: 4 })
      Text('· Key 只保存在本机沙箱文件 files/cloud_tools.json（界面密文输入、不写日志、不进 LLM 消息）；'
        + '日志只记 tool/source/provider/成功与否/耗时，不记城市名、查询词、Key')
        .fontSize(11)
        .lineHeight(18)
        .fontColor(Skin.textSub)
        .margin({ top: 4 })
      Text('· 关闭总开关或切回本地模式后不会发起任何工具网络请求；第三方条款与数据出境说明见 docs/CLOUD_TOOLS.md')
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
          if (!this.cloudAllowed) {
            this.LocalOnlyCard()
          } else {
            this.ModeCard()
            this.MasterCard()
            this.RegionCard()
            this.SectionTitle('数据源偏好')
            this.SourcePrefCard()
            this.CityCard()
            this.SectionTitle('数据源与 Key')
            this.QWeatherCard()
            this.AmapCard()
            this.OverseasCard()
            this.ToolsSection()
            this.PrivacyCard()

            if (this.note.length > 0) {
              Text(this.note)
                .fontSize(12)
                .lineHeight(20)
                .fontColor(Skin.warn)
                .margin({ top: 14 })
            }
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
