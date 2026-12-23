import { reminderAgentManager } from '@kit.BackgroundTasksKit';
import { notificationManager } from '@kit.NotificationKit';
import { fileIo } from '@kit.CoreFileKit';
import { util } from '@kit.ArkTS';
import { common } from '@kit.AbilityKit';
import { BusinessError } from '@kit.BasicServicesKit';
import { resourceManager } from '@kit.LocalizationKit';
import { router } from '@kit.ArkUI';
import { promptAction } from '@kit.ArkUI';
import { PersonaBridge } from '../services/PersonaBridge';
import { DiagLog } from '../services/DiagLog';
import { AppColors } from '../theme/AppTheme';
import { AppPaths } from '../services/AppPaths';
import { rawRingUri } from '../services/RawRing';

/**
 * 本页颜色别名（唯一真源：`theme/AppTheme.ets`）。
 *
 * 2026-12-14 华为应用市场色彩验收前，本页 70 多个色值全是裸写的（时间选择器未选中项
 * 还依赖系统默认灰）；现在页面里只允许出现 `Skin.xxx`，颜色调整全部收敛到主题文件。
 */
class Skin {
  static readonly bg: string = AppColors.bg;
  static readonly panel: string = AppColors.panel;
  static readonly panelSoft: string = AppColors.panelSoft;
  static readonly line: string = AppColors.line;
  static readonly field: string = AppColors.field;
  static readonly accent: string = AppColors.accent;
  static readonly accentDeep: string = AppColors.accentDeep;
  static readonly warn: string = AppColors.warn;
  static readonly danger: string = AppColors.danger;
  static readonly onAccent: string = AppColors.onAccent;
  static readonly textMain: string = AppColors.textMain;
  static readonly textSub: string = AppColors.textSub;
  static readonly textDim: string = AppColors.textDim;
  static readonly textFaint: string = AppColors.textFaint;
}

/**
 * 提醒设置（二级页面）—— 代理提醒（reminderAgentManager）的真实落地页。
 *
 * 入口：Cards.ets 顶栏的「⏰」按钮。
 *
 * ── 这个页面到底在干什么 ───────────────────────────────────────────────
 * 用系统「代理提醒」在固定时间弹出一条带角色台词的提醒。它和普通定时器的区别是：
 * 提醒被注册进**系统服务**，App 被冻结/被杀/没启动都会照常响 —— 这就是 AGC
 * 需要「代理提醒」权限（ohos.permission.PUBLISH_AGENT_REMINDER）的原因。
 *
 * ── 三条不能违反的硬规矩 ──────────────────────────────────────────────
 * 1. **开关 = 系统真实状态**。publishReminder 失败就把开关改回「关」并落盘，
 *    绝不允许出现「界面显示已开启、系统里其实没有这条提醒」的假成功。
 * 2. **失败原因必须显示出来**。每个 BusinessError 都映射成人话挂在红色横幅上，
 *    原始 code/message 也一并留着（排查用）。绝不 catch 完就当没事。
 * 3. **台词在设置时定稿**。系统后台响铃那一刻 App 的代码不会运行，所以在响铃时
 *    「现生成一句人格台词」在架构上不可能 —— 界面上必须把这句话说清楚。
 *
 * ── 台词从哪来（优先级）───────────────────────────────────────────────
 *   1. `PersonaBridge.trySay(kind)`（App 在跑 + 人格已加载）→ 让角色自己说一句
 *   2. 拿不到（引擎没加载 / 正在对话 / 这轮失败）→ 该槽位的内置默认台词
 * 优先级只在用户点「生成内容」时走一遍（要跑 LLM，3~10 秒）。**保存时绝不隐式调用**：
 * 用户点「确定」却干等十秒、最后台词还不是他刚写的那句，比不生成更糟。
 * 绝不在这里 `new PersonaEngine()`：全局唯一的实例挂在 Index 的 private host 上，
 * 而再开一个会多建一个 llama context（实测单 context ≈1.3 GB native 内存，
 * 见 Index.loadPersona 的注释：两个 context 时 VmHWM 冲到 5.71 GB 被系统杀）。
 */

// ============================================================================
// 常量
// ============================================================================

/** 提醒配置落盘位置（filesDir 下，和 persona_override.txt / active.txt 同级） */
const REMINDERS_FILE: string = '/reminders.json';

/**
 * wantAgent 指向自己的 EntryAbility。
 *
 * ⚠ 这两个名字必须和 AppScope/app.json5 的 bundleName、module.json5 的
 *   abilities[0].name 完全一致。写错时 publishReminder 直接报 1700004
 *   （bundle name does not exist）—— 表现为「点了开关、没报错感、但永远不响」，
 *   是本能力最容易踩的静默坑，所以抽成常量并在这里写明来源。
 */
const ABILITY_NAME: string = 'EntryAbility';

/**
 * 每天都触发：1=周一 … 7=周日（reminderAgentManager 的 daysOfWeek 约定）。
 * 抽成常量而不是每次现写字面量，避免「某处漏了某天」这种不一致。
 */
const EVERY_DAY: number[] = [1, 2, 3, 4, 5, 6, 7];

/** 三个槽位的下标（用常量而不是 enum：省掉「枚举 vs number 比较」的类型麻烦） */
const SLOT_MORNING: number = 0;
const SLOT_EVENING: number = 1;
const SLOT_CUSTOM: number = 2;

/** 内置默认台词：人格引擎不可用时，用户仍能一键得到一句像样的角色台词 */
const DEFAULT_MORNING: string = 'おはよう、今日も一緒に頑張ろうね|||早上好，今天也一起加油吧';
const DEFAULT_EVENING: string = 'おやすみ、ゆっくり休んでね|||晚安，好好休息哦';
const DEFAULT_CUSTOM: string = '時間だよ、ちょっと一息つこうか|||到时间啦，稍微歇一会儿吧';

// ============================================================================
// 自绘时间滚轮（替代系统 TimePicker）
// ============================================================================

/**
 * 为什么不用系统 TimePicker（2026-12-14 华为应用市场「色彩」复测）：
 *   系统 TimePicker 对整列做了纵向渐隐遮罩（ArkUI 源码 timepicker_column_layout_algorithm.cpp
 *   的 InitGradient：线性渐变 + BackBlendMode.SRC_IN），相邻候选行被压到约 45% 不透明度。
 *   实测 textStyle 用 textSub(#B6C0D2) 只有 2.6:1，用主题最亮的 textMain(#EDEFF5) 也只有
 *   4.18:1，纯白 #FFFFFF 才勉强 4.53:1；加大 TimePicker 高度也无效（渐隐随高度缩放）。
 *   所以这里自绘双列滚轮，颜色完全走主题令牌：
 *     未选中 textSub on panel = 9.51:1；中间选中行 accent on line = 8.16:1；
 *   不再受系统主题、系统渐隐或默认灰影响。
 *
 * 交互等价：
 *   - 时 0-23 / 分 0-59，各铺 3 份副本；滚到首/尾副本并停稳后静默跳回中间副本
 *     （同样数字、视觉无跳变）→ 可一直循环；
 *   - 中间行 = 当前值：scrollSnapAlign(CENTER) 吸附；onScrollIndex 的 center 实时写回父组件
 *     的同一状态（槽位是 pickHour/pickMinute，弹窗是 picked），失焦/重建不丢值；
 *   - 点击任一数字 = 把它滚到中间，和滚动走同一条写回路径。
 * 每列 List 都带 EdgeEffect.Spring：既是滚轮的边界反馈，也是华为「滑动动效」验收项。
 */
const WHEEL_ITEM_H: number = 48;
const WHEEL_VISIBLE: number = 3;
const WHEEL_HEIGHT: number = WHEEL_ITEM_H * WHEEL_VISIBLE;
const WHEEL_COPIES: number = 3;
const HOUR_COUNT: number = 24;
const MINUTE_COUNT: number = 60;

/** 生成「3 份循环副本」的数字表（0..count-1 重复 WHEEL_COPIES 次） */
function wheelOptions(count: number): number[] {
  const out: number[] = [];
  for (let copy = 0; copy < WHEEL_COPIES; copy++) {
    for (let i = 0; i < count; i++) {
      out.push(i);
    }
  }
  return out;
}

const HOUR_WHEEL: number[] = wheelOptions(HOUR_COUNT);
const MINUTE_WHEEL: number[] = wheelOptions(MINUTE_COUNT);

/** 两位补零（06 而不是 6，保持时间等宽观感） */
function two(n: number): string {
  return n < 10 ? '0' + n : '' + n;
}

/**
 * 初始滚动下标：让选中值落在中间行（中间那份副本里）。
 * 注意是 count + selected 而不是再减一：2026-12-14 真机实测，当 List 配了
 * scrollSnapAlign(CENTER) 时，initialIndex 指定的那一项会被吸到视口中间（而不是视口顶部）；
 * 减一反而会让初始选中变成前一个值（07 变成 06、30 变成 29）。闸门之外的真机用例会回归这一点。
 */
function wheelStartIndex(selected: number, count: number): number {
  return count + selected;
}

/** 把首/尾副本的居中下标映射回中间副本（相同数字，视觉上无跳变） */
function wheelMiddleIndex(center: number, count: number): number {
  if (center < count) {
    return center + count;
  }
  if (center >= count * 2) {
    return center - count;
  }
  return center;
}

// ============================================================================
// 数据模型
// ============================================================================

/**
 * 一个提醒槽位。
 *
 * `enabled` 的语义刻意收窄成「**系统里现在确实有这条提醒**」，而不是「用户想要它开」：
 * 代理提醒失败时两者会分离，页面必须显示前者（否则就是骗用户）。
 */
interface Slot {
  /** 槽位下标（SLOT_MORNING / SLOT_EVENING / SLOT_CUSTOM），同时是 slots 数组下标 */
  id: number;
  /** 界面标题：早安问候 / 晚间关怀 / 自定义提醒 */
  label: string;
  /** 一句话说明（副标题） */
  hint: string;
  /**
   * 系统通知 id。固定值（1001/1002/1003）而不是随机数：
   * 同一个 notificationId 的提醒会让系统「覆盖」而不是「新增」通知卡片，
   * 避免重启补注册后通知栏堆出一串重复卡片。
   */
  notificationId: number;
  /** 系统里现在有没有这条提醒（= 开关的真实值） */
  enabled: boolean;
  hour: number;
  minute: number;
  /** publishReminder 返回的系统 id；-1 = 从没注册成功过。cancelReminder 用的是它 */
  reminderId: number;
  /** 触发时显示的台词，格式 `日本語|||中文`（沿用全 App 的双语约定） */
  content: string;
}

/**
 * 一列数字滚轮（时或分）。
 *
 * 为什么拆成子组件而不用 @Builder：@Prop current 是响应式的 —— 滚动/点击后父组件更新值，
 * 本列的中间高亮文字和 accessibilityText 会跟着变（@Builder 按值传状态参数不会刷新，
 * 会把无障碍文案写死在旧值上）。
 *
 * 列表铺 3 份相同数字（options），初始定位在中间副本；滚到首/尾副本且惯性停止后，
 * 用无动画 scrollToIndex 静默跳回中间副本（数字相同，视觉无变化），实现无限循环。
 */
@Component
struct WheelColumn {
  /** 当前值（响应式，来自父组件） */
  @Prop current: number = 0;
  /** 无障碍前缀：'小时 ' / '分钟 '（跟着 current 一起更新） */
  @Prop prefix: string = '';
  /** 一周期数字个数（24 / 60）；以及 3 份副本的数组（构建后不变） */
  count: number = 24;
  options: number[] = [];
  /** 首次构建时的值：决定初始滚动位置（之后不再跟随 current 跳，避免把用户拽回去） */
  initialValue: number = 0;
  /** 中间行变化时通知父组件（回写业务状态） */
  onCenter: (center: number) => void = () => {};

  private scroller: Scroller = new Scroller();
  private center: number = -1;
  private startIndex: number = 0;

  aboutToAppear(): void {
    this.startIndex = wheelStartIndex(this.initialValue, this.count);
  }

  /** 惯性完全停下后才校正回中间副本：拖动/滑动中途不跳变（校正不带动画） */
  private settle(): void {
    if (this.center < 0) {
      return;
    }
    const target: number = wheelMiddleIndex(this.center, this.count);
    if (target !== this.center) {
      this.center = target;
      this.scroller.scrollToIndex(target, false, ScrollAlign.CENTER);
    }
  }

  build() {
    Stack({ alignContent: Alignment.Center }) {
      List({ space: 0, initialIndex: this.startIndex, scroller: this.scroller }) {
        ForEach(this.options, (n: number, idx: number) => {
          ListItem() {
            Row() {
              Text(two(n))
                .fontSize(16)
                .fontWeight(FontWeight.Normal)
                .fontColor(Skin.textSub)
                .textAlign(TextAlign.Center)
                .maxLines(1)
            }
            .width('100%')
            .height(WHEEL_ITEM_H)
            .justifyContent(FlexAlign.Center)
            .onClick(() => {
              // 点某个数字 = 把它滚到中间；写回统一走 onScrollIndex，避免两条路径不一致
              this.scroller.scrollToIndex(idx, true, ScrollAlign.CENTER);
            })
          }
          .width('100%')
        }, (n: number, idx: number) => idx + '|' + n)
      }
      .width('100%')
      .height(WHEEL_HEIGHT)
      .scrollBar(BarState.Off)
      .edgeEffect(EdgeEffect.Spring)
      .scrollSnapAlign(ScrollSnapAlign.CENTER)
      .accessibilityText(this.prefix + two(this.current))
      .onScrollIndex((start: number, end: number, center: number) => {
        if (center < 0) {
          return;
        }
        this.center = center;
        this.onCenter(center);
      })
      .onScrollStop(() => {
        this.settle();
      })

      // 固定的中间高亮胶囊：只展示当前值，不参与滚动；候选行统一 textSub
      // （这样 ForEach 的 key 不依赖选中态，滚动中不会重建列表项、不抖）。
      // 命中策略用 Transparent 而不是 None：2026-12-14 真机实测，None 会让胶囊区域
      // 「点得动但拖不动」（从选中行起手的滑动完全没反应）；Transparent 让命中继续传给
      // 兄弟节点 List，胶囊本身没有手势、不抢事件，整个列（含选中行）都能滑动。
      Row() {
        Text(two(this.current))
          .fontSize(16)
          .fontWeight(FontWeight.Medium)
          .fontColor(Skin.accent)
          .maxLines(1)
      }
      .width('76%')
      .height(WHEEL_ITEM_H - 8)
      .justifyContent(FlexAlign.Center)
      .backgroundColor(Skin.line)
      .borderRadius(12)
      .hitTestBehavior(HitTestMode.Transparent)
      .accessibilityLevel('no')
    }
    .width('100%')
    .height(WHEEL_HEIGHT)
  }
}

/**
 * 双列时间滚轮（时 + 分），替代系统 TimePicker。
 *
 * 两处复用：
 *   1. TimeEditDialog：改「系统里的提醒」时间，onPick 更新 picked；
 *   2. ReminderEdit.slotCard：改三个槽位的时间，onPick 更新 pickHour/pickMinute。
 * 初始值在 aboutToAppear 里固化（父组件先设好值再创建本组件），之后只通过 onPick 回写。
 */
@Component
struct TimeWheel {
  /** 当前值（父组件持有：弹窗是 picked，槽位是 pickHour/pickMinute） */
  @Prop hour: number = 0;
  @Prop minute: number = 0;
  /** 滚动/点击改变选值后回写父组件的同一个状态变量 */
  onPick: (h: number, m: number) => void = () => {};

  private startHour: number = 0;
  private startMinute: number = 0;

  aboutToAppear(): void {
    this.startHour = this.hour;
    this.startMinute = this.minute;
  }

  build() {
    Column() {
      Row() {
        Text('时')
          .fontSize(11)
          .fontColor(Skin.textDim)
          .layoutWeight(1)
          .textAlign(TextAlign.Center)
        Text('分')
          .fontSize(11)
          .fontColor(Skin.textDim)
          .layoutWeight(1)
          .textAlign(TextAlign.Center)
      }
      .width('100%')
      .margin({ bottom: 2 })

      Row() {
        // 每列必须包在带 layoutWeight(1) 的容器里：WheelColumn 根节点是 width('100%')，
        // 直接并排会让两列都抢满整行（真机实测：小时列占满、分钟列被挤到屏幕外）。
        Row() {
          WheelColumn({
            current: this.hour,
            prefix: '小时 ',
            count: HOUR_COUNT,
            options: HOUR_WHEEL,
            initialValue: this.startHour,
            onCenter: (center: number) => {
              const v: number = center % HOUR_COUNT;
              if (v !== this.hour) {
                this.onPick(v, this.minute);
              }
            }
          })
        }
        .layoutWeight(1)
        .height(WHEEL_HEIGHT)

        Row() {
          WheelColumn({
            current: this.minute,
            prefix: '分钟 ',
            count: MINUTE_COUNT,
            options: MINUTE_WHEEL,
            initialValue: this.startMinute,
            onCenter: (center: number) => {
              const v: number = center % MINUTE_COUNT;
              if (v !== this.minute) {
                this.onPick(this.hour, v);
              }
            }
          })
        }
        .layoutWeight(1)
        .height(WHEEL_HEIGHT)
      }
      .width('100%')
      .height(WHEEL_HEIGHT)
    }
    .width('100%')
  }
}

/**
 * 「系统里的提醒」列表项：包含语音临时设定的闹钟/提醒。
 * 和 Slot 的区别：Slot 是 App 自己维护的三个固定槽位（有台词/时间可编辑），
 * 这里是系统里真实存在的任意代理提醒，只能查看 / 取消。
 */
/**
 * 「改时间」弹窗。
 *
 * 为什么不用系统自带的 `TimePickerDialog.show()`：它的 options 里**没有 selected 字段**
 * （2026-12-11 核对 SDK），无法预置成「这条提醒原本的时间」，只能从当前时间开始转，
 * 用户体验上就是「我明明设的 22:30，打开却是 22:19」。
 * 2026-12-14 起连系统 `TimePicker` 组件也不用了：它自带纵向渐隐会把未选中行压到约 45%
 * 不透明度（源码依据与实测见本文件 TimeWheel 顶部注释），改用自绘 `TimeWheel`，
 * 初始值精确预置且所有文字对比度达标。
 */
@CustomDialog
struct TimeEditDialog {
  /**
   * ArkTS 编译期强制要求 @CustomDialog 必须有这个属性，否则报 10905211。
   * 但**不要调用它**：本项目里它没有被框架注入（实测是 undefined），
   * 一调用就是 `TypeError: Cannot read property close of undefined`，
   * 而且这个异常会直接把进程杀掉（实测 Kill Reason: Js Error）。
   * 关闭动作一律走 onOk / onCancel 回调，由外层 controller 关。
   */
  controller: CustomDialogController = new CustomDialogController({ builder: TimeEditDialog() });
  seedHour: number = 0;
  seedMinute: number = 0;
  onOk: (h: number, m: number) => void = () => {};
  onCancel: () => void = () => {};
  @State picked: Date = new Date();
  /**
   * 为什么要这个开关：TimeWheel 的初始滚动位置在 aboutToAppear 里从传入的 hour/minute 固化，
   * 必须在 aboutToAppear 把 picked 设成目标时间**之后**再创建它，否则会从 00:00 开始。
   * （旧 TimePicker 的 selected 首次构建不生效，也是同一个「先建组件再设值」的坑。）
   */
  @State ready: boolean = false;

  aboutToAppear(): void {
    const d: Date = new Date();
    d.setHours(this.seedHour, this.seedMinute, 0, 0);
    this.picked = d;
    this.ready = true;
  }

  build() {
    Column() {
      // 把「原来几点」写进标题：滚轮初始值来自 seedHour/seedMinute，标题让用户
      // 一眼知道在改哪一条，也方便和滚轮里的选中项对照。
      Text(this.seedHour >= 0
        ? ('改时间（原 ' + (this.seedHour < 10 ? '0' : '') + this.seedHour
            + ':' + (this.seedMinute < 10 ? '0' : '') + this.seedMinute + '）')
        : '改时间')
        .fontSize(16)
        .fontWeight(FontWeight.Medium)
        .fontColor(Skin.textMain)
        .margin({ bottom: 8 })

      if (this.ready) {
        // 自绘滚轮（原因见 TimeWheel 顶部注释）：滚动停稳即写回 picked，
        // 取消/确定仍走原来的 onCancel/onOk 回调。
        TimeWheel({
          hour: this.picked.getHours(),
          minute: this.picked.getMinutes(),
          onPick: (h: number, m: number) => {
            const d: Date = new Date(this.picked.getTime());
            d.setHours(h, m, 0, 0);
            this.picked = d;
          }
        })
      }

      Row() {
        Button('取消')
          .layoutWeight(1)
          .height(40)
          .fontSize(14)
          .fontColor(Skin.textSub)
          .backgroundColor(Skin.panelSoft)
          .onClick(() => {
            this.onCancel();
          })
        Button('确定')
          .layoutWeight(1)
          .height(40)
          .fontSize(14)
          .fontColor(Skin.onAccent)
          .backgroundColor(Skin.accent)
          .margin({ left: 10 })
          .onClick(() => {
            const h: number = this.picked.getHours();
            const m: number = this.picked.getMinutes();
            // 不要在这里碰 this.controller：@CustomDialog 的 controller 字段
            // 在本项目里没有被注入，实测点下去就是
            //   TypeError: Cannot read property close of undefined → 进程被杀。
            // 关闭动作交给外层传进来的回调。
            this.onOk(h, m);
          })
      }
      .width('100%')
      .margin({ top: 12 })
    }
    .width('86%')
    .padding(18)
    .backgroundColor(Skin.panel)
    .borderRadius(14)
  }
}

interface SysItem {
  id: number;
  label: string;
  /** 原始标题（如「アラーム」），改时间时沿用 */
  title: string;
  /** 原始内容（`日文|||中文`），改时间时沿用 */
  content: string;
  /** 当前时刻（日历型才有；Timer 型为 -1），用于改时间弹窗里 TimeWheel 的初始值 */
  hour: number;
  minute: number;
  /** 系统通知 id。槽位固定是 1001/1002/1003 —— 用它判断这条是不是三个槽位之一 */
  notificationId: number;
}

/** reminders.json 里的单个槽位（字段全可选：手改坏文件也不能让页面崩） */
interface RawSlot {
  enabled?: boolean;
  hour?: number;
  minute?: number;
  reminderId?: number;
  content?: string;
}

/** reminders.json 根结构（键名固定为 morning / evening / custom） */
interface RawCfg {
  morning?: RawSlot;
  evening?: RawSlot;
  custom?: RawSlot;
}

/** 读配置的结果：slots 一定可用（坏文件退回默认值），error 说明发生了什么 */
interface LoadResult {
  slots: Slot[];
  error: string;
}

/** 一次「和系统对账」的结果 */
interface ReconcileResult {
  /** 本次重新发布的条数 */
  published: number;
  /** 系统侧本来就在的条数 */
  alive: number;
  /** 0 = 没出错；否则是第一个失败的 BusinessError.code */
  errorCode: number;
  /** 对应的原始 message，排查用 */
  errorMsg: string;
}

// ============================================================================
// 纯工具函数
// ============================================================================

/** 07:30 这种两位格式（列表里时间必须一眼看全，不能出现 7:3） */
function fmtTime(hour: number, minute: number): string {
  const h: string = hour < 10 ? '0' + hour : '' + hour;
  const m: string = minute < 10 ? '0' + minute : '' + minute;
  return h + ':' + m;
}

/** 防止手改的 json 里出现 hour=99 这种值（原样塞给 publishReminder 会被判 401） */
function clampInt(v: number, min: number, max: number): number {
  const n: number = Math.round(v);
  if (n < min) {
    return min;
  }
  if (n > max) {
    return max;
  }
  return n;
}

/** 槽位 → PersonaBridge.trySay 约定的 kind 字符串 */
function slotKind(id: number): string {
  if (id === SLOT_MORNING) {
    return 'morning';
  }
  if (id === SLOT_EVENING) {
    return 'evening';
  }
  return 'custom';
}

function defaultContentFor(id: number): string {
  if (id === SLOT_MORNING) {
    return DEFAULT_MORNING;
  }
  if (id === SLOT_EVENING) {
    return DEFAULT_EVENING;
  }
  return DEFAULT_CUSTOM;
}

/** 槽位出厂默认值（也用于「配置文件不存在」和「配置文件坏了」两种情况） */
function defaultSlots(): Slot[] {
  // 早安/晚间的 enabled 默认 true：这是产品的默认意图（每天早晚各一次关怀）。
  // 注意它不代表「已经注册成功」—— 进页面会立刻尝试注册，失败就翻回 false。
  const morning: Slot = {
    id: SLOT_MORNING,
    label: '早安问候',
    hint: '起床后的第一句',
    notificationId: 1001,
    enabled: true,
    hour: 7,
    minute: 30,
    reminderId: -1,
    content: DEFAULT_MORNING
  };
  const evening: Slot = {
    id: SLOT_EVENING,
    label: '晚间关怀',
    hint: '睡前道一声晚安',
    notificationId: 1002,
    enabled: true,
    hour: 22,
    minute: 30,
    reminderId: -1,
    content: DEFAULT_EVENING
  };
  const custom: Slot = {
    id: SLOT_CUSTOM,
    label: '自定义提醒',
    hint: '你自己定的时间点',
    notificationId: 1003,
    enabled: false,
    hour: 12,
    minute: 0,
    reminderId: -1,
    content: DEFAULT_CUSTOM
  };
  return [morning, evening, custom];
}

function copySlot(s: Slot): Slot {
  const c: Slot = {
    id: s.id,
    label: s.label,
    hint: s.hint,
    notificationId: s.notificationId,
    enabled: s.enabled,
    hour: s.hour,
    minute: s.minute,
    reminderId: s.reminderId,
    content: s.content
  };
  return c;
}

/**
 * 把 `日本語|||中文` 拆成「主行 / 译文行」给界面显示。
 * 没有分隔符时整段当主行、译文留空 —— PersonaBridge 生成的就是这种单行台词。
 */
function mainLineOf(content: string): string {
  const idx: number = content.indexOf('|||');
  return idx >= 0 ? content.substring(0, idx).trim() : content.trim();
}

function subLineOf(content: string): string {
  const idx: number = content.indexOf('|||');
  return idx >= 0 ? content.substring(idx + 3).trim() : '';
}

/**
 * 拼给系统通知看的文案。
 *
 * 为什么要把 `|||` 换成 `｜`：`|||` 是 App 内部的双语分隔符，原样丢进系统通知
 * 只会显示成三个竖线（噪音）。通知里一行读完更自然。
 * 空台词（用户清空了输入框）一律回落到该槽位的默认台词 —— 否则通知正文是空的。
 */
function reminderContent(s: Slot): string {
  const c: string = s.content.trim().length > 0 ? s.content : defaultContentFor(s.id);
  return c.split('|||').join('｜');
}

/**
 * 把 BusinessError 码翻译成用户能看懂的一句话。
 *
 * 为什么分这么细：三种原因的处置方式完全不同，不能糊成一句 ——
 *   - 201     = 权限被拒（开放能力没开通时会报这个）→ 只能等审批
 *   - 1700001 = 通知没开 → 用户自己能解决
 *   - 1700002 = **提醒配额已满** → 用户删几条就好，跟权限无关
 *
 * 错误码含义以 SDK `@ohos.reminderAgentManager.d.ts` 为准（2026-12-11 核对）：
 *   201 Permission denied / 401 参数非法 /
 *   1700001 Notification is not enabled /
 *   1700002 The number of reminders exceeds the limit /
 *   1700003 reminder 不存在 / 1700004 包名或 Ability 名不存在
 */
function describeError(code: number, msg: string): string {
  if (code === 201) {
    return '系统未授予代理提醒权限（201），提醒暂时无法生效。';
  }
  if (code === 1700002) {
    // 两种完全不同的原因都会落到这个码上（2026-12-11 实测）：
    //   1) 真有 N 条提醒占满了配额 -> 关掉几条即可
    //   2) **代理提醒能力未授予** -> 系统侧配额直接是 0，与已有提醒条数无关
    //      系统日志对应：`ungranted capability: ...agentreminder` +
    //      `VerifyCloudCapability failed` + `The number of reminders exceeds the limit[0]`
    // 所以文案必须同时覆盖两种情况，否则会把用户引去删并不存在的提醒。
    return '提醒注册被系统拒绝（1700002）。可能原因：已有提醒占满配额，'
      + '或「代理提醒」能力尚未授予（此时配额为 0，删无可删）。';
  }
  if (code === 1700001) {
    return '系统通知未开启（1700001），提醒不会被弹出来。';
  }
  if (code === 1700003) {
    return '系统里找不到这条提醒（1700003），可能已被系统清理。';
  }
  if (code === 1700004) {
    return '包名 / Ability 名不存在（1700004），wantAgent 指向写错了。';
  }
  if (code === 401) {
    return '参数不合法（401），时间或字段超出范围。';
  }
  return '代理提醒调用失败（code=' + code + '）：' + msg;
}

/** 真正的「权限没批」只有 201；1700002 是配额问题，不能混为一谈 */
function isPermissionError(code: number): boolean {
  return code === 201;
}

// ============================================================================
// 持久化（filesDir/reminders.json）
// ============================================================================

/** 读整个文本文件（UTF-8）。失败直接抛，由调用方决定怎么降级 */
function readTextFile(path: string): string {
  const st = fileIo.statSync(path);
  const buf = new ArrayBuffer(st.size);
  const f = fileIo.openSync(path, fileIo.OpenMode.READ_ONLY);
  try {
    fileIo.readSync(f.fd, buf);
  } finally {
    fileIo.closeSync(f);
  }
  // 解码方式必须和写的时候一致（TextEncoder 默认 UTF-8）；trim 掉手改带的换行
  return util.TextDecoder.create('utf-8').decodeToString(new Uint8Array(buf));
}

/** 字段级合并：坏字段单独回落默认值，不让一个字段拖垮整张表 */
function mergeSlot(dst: Slot, src: RawSlot | undefined): void {
  if (src === undefined) {
    return;
  }
  if (src.enabled !== undefined) {
    dst.enabled = src.enabled;
  }
  if (src.hour !== undefined) {
    dst.hour = clampInt(src.hour, 0, 23);
  }
  if (src.minute !== undefined) {
    dst.minute = clampInt(src.minute, 0, 59);
  }
  if (src.reminderId !== undefined) {
    dst.reminderId = Math.round(src.reminderId);
  }
  if (src.content !== undefined) {
    dst.content = src.content;
  }
}

/**
 * 读提醒配置。
 *
 * 三种「不理想」的状态必须能区分，因为用户下一步动作不同：
 *  - 文件不存在  → 第一次装 / 还没设过，用默认值，**不算错**（error 为空）
 *  - 文件读不出  → 沙箱异常，error 里说明
 *  - JSON 坏了   → 手改过或写一半断电，error 里说明，仍退回默认值让页面可用
 */
/**
 * 系统通知 id -> 槽位下标（不是槽位返回 -1）。
 *
 * 为什么需要：`getAllValidReminders()` 只告诉我们「系统里有哪些提醒」，
 * 不告诉我们「它是不是 App 的三个固定槽位之一」。槽位的 notificationId
 * 是硬编码的 1001/1002/1003（见 DEFAULT_SLOTS），用它反查最可靠
 * （title 会被用户改台词影响，dateTime 对 Alarm 型不存在）。
 */
function slotOfNotificationId(nid: number): number {
  if (nid === 1001) {
    return SLOT_MORNING;
  }
  if (nid === 1002) {
    return SLOT_EVENING;
  }
  if (nid === 1003) {
    return SLOT_CUSTOM;
  }
  return -1;
}

/**
 * 往 diag.log 追一行。
 *
 * 为什么需要：开机对账（resyncRemindersOnBoot）的结果原来只进 hilog，
 * hilog 缓冲区一滚就查不到「为什么槽位被关掉了」。
 * 对账直接把槽位置为关闭（enabled=false / reminderId=-1），属于会改动用户配置的行为，
 * 失败原因必须留在能被 hdc 拉到的文件里。
 */
function appendDiag(filesDir: string, msg: string): void {
  // 2026-12-14：改为异步入队（DiagLog），不再在 UI 线程 sync open/write/close。
  DiagLog.write(filesDir, '[reminder] ' + msg);
}

function loadSlots(filesDir: string): LoadResult {
  const out: Slot[] = defaultSlots();
  const path: string = filesDir + REMINDERS_FILE;
  let exists: boolean = false;
  try {
    exists = fileIo.accessSync(path);
  } catch (e) {
    exists = false;
  }
  if (!exists) {
    return { slots: out, error: '' };
  }
  let txt: string = '';
  try {
    txt = readTextFile(path);
  } catch (e) {
    const err = e as BusinessError;
    return { slots: out, error: '读 reminders.json 失败：' + err.message + '（已改用默认值）' };
  }
  let raw: RawCfg | null = null;
  try {
    raw = JSON.parse(txt) as RawCfg;
  } catch (e) {
    return { slots: out, error: 'reminders.json 不是合法 JSON（已改用默认值）' };
  }
  if (raw !== null) {
    mergeSlot(out[SLOT_MORNING], raw.morning);
    mergeSlot(out[SLOT_EVENING], raw.evening);
    mergeSlot(out[SLOT_CUSTOM], raw.custom);
  }
  return { slots: out, error: '' };
}

function toRawSlot(s: Slot): RawSlot {
  const r: RawSlot = {
    enabled: s.enabled,
    hour: s.hour,
    minute: s.minute,
    reminderId: s.reminderId,
    content: s.content
  };
  return r;
}

/**
 * 写提醒配置。返回 '' = 成功，否则是人话错误。
 *
 * 为什么用 `fileIo.writeSync(fd, json字符串)` 而不是先 encodeInto 再写 buffer：
 * 直接写字符串走同一套 UTF-8 编码，而且**不会带 BOM**（BOM 会让 JSON.parse
 * 在其他工具里失败）；Cards.ets 写 repack 标记用的也是这条路径。
 */
function saveSlots(filesDir: string, slots: Slot[]): string {
  const cfg: RawCfg = {
    morning: toRawSlot(slots[SLOT_MORNING]),
    evening: toRawSlot(slots[SLOT_EVENING]),
    custom: toRawSlot(slots[SLOT_CUSTOM])
  };
  const json: string = JSON.stringify(cfg);
  try {
    const f = fileIo.openSync(filesDir + REMINDERS_FILE,
      fileIo.OpenMode.CREATE | fileIo.OpenMode.WRITE_ONLY | fileIo.OpenMode.TRUNC);
    try {
      fileIo.writeSync(f.fd, json);
    } finally {
      fileIo.closeSync(f);
    }
    return '';
  } catch (e) {
    const err = e as BusinessError;
    return '写 reminders.json 失败：' + err.message + '（重启后会丢掉这次的设置）';
  }
}

// ============================================================================
// 系统提醒（reminderAgentManager）
// ============================================================================

/**
 * 拼 ReminderRequestAlarm。
 *
 * 为什么 `daysOfWeek` 每天都显式给：ReminderRequestAlarm 不传 daysOfWeek 时
 * 文档只说「默认空」，实际语义在不同版本上不保证是「每天」；而这里三个槽位
 * 的语义都是「每天」。显式给全 1~7 才是确定的。
 */
/**
 * 每个槽位的**候选**铃声文件（若 resources/rawfile 下确实存在才用）。
 *
 * 为什么是「候选」而不是「就是它」：`customRingUri` 官方约束提示音必须放在
 * resources/rawfile 目录下；而本版（上架版，2026-12-17 恢复 1.0 做法）不内置角色，
 * `ring_morning/evening/custom.wav`（原 HK416 合成语音）已从包里删除。名字保留着，
 * 但**能不能用由 rawRingUri() 在运行期判定**：
 *   - 文件在 → 用角色本人的语音当铃声（恢复只需把三段 wav 放回 rawfile，不用改代码）；
 *   - 文件不在 → customRingUri = undefined，回退系统提示音（官方行为），不是静默不响。
 * 历史上这三段是：真机用 App 自带 VITS 合成（Index.dumpReminderVoices() 开发钩子）
 * -> hdc 拉出来 -> 放进 rawfile；台词改了铃声不会跟着变，要重跑一遍。
 */
const RING_FILES: string[] = ['ring_morning.wav', 'ring_evening.wav', 'ring_custom.wav'];
/** 对应语音时长（秒）：morning 2.71 / evening 2.17 / custom 2.32，各留一点余量 */
const RING_SECONDS: number[] = [3, 3, 3];

function buildRequest(s: Slot, hour: number, minute: number,
  rm: resourceManager.ResourceManager | null): reminderAgentManager.ReminderRequestAlarm {
  const wa: reminderAgentManager.WantAgent = {
    pkgName: AppPaths.bundleName(),
    abilityName: ABILITY_NAME
  };
  const req: reminderAgentManager.ReminderRequestAlarm = {
    reminderType: reminderAgentManager.ReminderType.REMINDER_TYPE_ALARM,
    hour: hour,
    minute: minute,
    daysOfWeek: EVERY_DAY.slice(),
    title: 'LiveTTS · ' + s.label,
    content: reminderContent(s),
    notificationId: s.notificationId,
    // SOCIAL_COMMUNICATION = LEVEL_HIGH：角色主动开口属于社交消息。
    // 用 LEVEL_MIN 的渠道会把提醒压成静默，表现为「到点了但什么都不响」。
    slotType: notificationManager.SlotType.SOCIAL_COMMUNICATION,
    // 响铃：有角色语音文件才用它，否则回退系统提示音。
    // 之前不设这几项时是「系统提示音响 1 秒」，听感像普通通知；
    // ringDuration / ringChannel 与铃声文件无关，必须保留（通道走闹钟，静音模式下也能响）。
    // customRingUri = undefined 是官方行为：不指定就用系统默认提示音，不是静默失败。
    ringDuration: (s.id >= 0 && s.id < RING_SECONDS.length) ? RING_SECONDS[s.id] : 6,
    ringChannel: reminderAgentManager.RingChannel.RING_CHANNEL_ALARM,
    customRingUri: (s.id >= 0 && s.id < RING_FILES.length)
      ? rawRingUri(rm, RING_FILES[s.id]) : undefined,
    wantAgent: wa
  };
  return req;
}

/**
 * 取消一条提醒。返回 '' = 已确认不存在；否则是人话错误。
 *
 * 1700003（reminder 不存在）**不算失败**：我们想要的终态就是「系统里没有它」，
 * 已经成立。但要在状态行里写出来，不能假装是我们取消成功的。
 */
async function cancelSlotReminder(s: Slot): Promise<string> {
  if (s.reminderId < 0) {
    return ''; // 从没注册过，没什么可取消的
  }
  try {
    await reminderAgentManager.cancelReminder(s.reminderId);
    return '';
  } catch (e) {
    const err = e as BusinessError;
    if (err.code === 1700003) {
      return '系统里本来就没有这条提醒（1700003），已标记为关闭';
    }
    return '取消提醒失败（code=' + err.code + '）：' + err.message;
  }
}

/**
 * 和系统对账：把 `enabled: true` 但系统里其实不存在的提醒重新注册。
 *
 * 为什么必须有这一步：publishReminder 返回的 reminderId 只活在系统侧。
 * 重装 / 清数据 / 系统重置后本地 json 还在、系统里的提醒已经没了，此时开关
 * 显示「开」但永远不会响 —— 正是最需要防的「假成功」。
 * 所以用 getAllValidReminders() 拿系统真实清单来校正本地状态。
 *
 * 失败处理：本函数**不抛异常**，把第一个错误码带回给调用方显示；
 * 并且发布失败的槽位一律把 enabled 改回 false（真实状态优先）。
 */
async function reconcileSlots(slots: Slot[],
  rm: resourceManager.ResourceManager | null): Promise<ReconcileResult> {
  const res: ReconcileResult = { published: 0, alive: 0, errorCode: 0, errorMsg: '' };

  // 1) 先问系统：你那边真实存在哪些提醒？
  let canQuery: boolean = false;
  const validIds: number[] = [];
  try {
    const infos: reminderAgentManager.ReminderInfo[] = await reminderAgentManager.getAllValidReminders();
    for (let i = 0; i < infos.length; i++) {
      validIds.push(infos[i].reminderId);
    }
    canQuery = true;
  } catch (e) {
    // ACL 没批时这个接口必然报 201，但**不能**因此认定「系统里没有」：
    // 真正的结论要看下面 publishReminder 的结果（1700002 才是配额 0）。
    // 所以退化成「相信本地的 reminderId」，而不是把所有提醒重发一遍。
  }

  // 2) 逐条核对 / 补注册
  for (let i = 0; i < slots.length; i++) {
    const s: Slot = slots[i];
    if (!s.enabled) {
      continue;
    }
    const present: boolean = canQuery ? validIds.indexOf(s.reminderId) >= 0 : (s.reminderId >= 0);
    if (present) {
      res.alive++;
      continue;
    }
    try {
      const id: number = await reminderAgentManager.publishReminder(
        buildRequest(s, s.hour, s.minute, rm));
      s.reminderId = id;
      res.published++;
    } catch (e) {
      const err = e as BusinessError;
      // 没发布成功 = 这条提醒现在就是关的。开关必须跟着变，否则界面在说谎。
      s.enabled = false;
      s.reminderId = -1;
      if (res.errorCode === 0) {
        res.errorCode = err.code !== undefined ? err.code : 0;
        res.errorMsg = err.message !== undefined ? err.message : String(e);
      }
    }
  }
  return res;
}

/**
 * App 启动时补注册 —— 给 EntryAbility.onCreate 用的入口。
 *
 * ⚠ 本函数目前**没有调用方**：EntryAbility.ets 不在本任务改动范围内。
 *   接线方式见交付说明里的 PATCH 块（2 行）。
 *   即使不接，页面每次打开也会做同样的对账（ReminderEdit.reconcile），
 *   只是「启动即修」变成「进页面才修」。
 *
 * 返回值是给日志看的一行摘要，不是给界面看的。
 */
export async function resyncRemindersOnBoot(ctx: common.UIAbilityContext): Promise<string> {
  // 开机路径不能弹通知授权窗（后台没有 UI）。通知没开时重注册必然失败，
  // 只会拿到 1700001/1700002，而 reminders.json 里还留着 enabled=true，
  // 用户会以为「已经开着」。所以这里直接跳过，把原因交给调用方写日志。
  try {
    if (!notificationManager.isNotificationEnabledSync()) {
      appendDiag(ctx.filesDir, 'resync: 通知未开启，跳过（这是 BUG-04 的保护，不是故障）');
      return '通知未开启，跳过重注册（用户首次开开关时会自动申请）';
    }
  } catch (e) { /* 查不到就继续，让 publish 去报真实错误 */ }
  const r: LoadResult = loadSlots(ctx.filesDir);
  if (r.error.length > 0) {
    return r.error;
  }
  const rr: ReconcileResult = await reconcileSlots(r.slots, ctx.resourceManager);
  const saveErr: string = saveSlots(ctx.filesDir, r.slots);
  // 失败一定要留证：publish 失败会把槽位置为关闭，用户会看到「开关自己关了」
  appendDiag(ctx.filesDir, 'resync: alive=' + rr.alive + ' published=' + rr.published
    + ' errCode=' + rr.errorCode + ' errMsg=' + rr.errorMsg
    + (saveErr.length > 0 ? ' saveErr=' + saveErr : ''));
  const parts: string[] = [];
  if (rr.alive > 0) {
    parts.push('系统侧已有 ' + rr.alive + ' 条');
  }
  if (rr.published > 0) {
    parts.push('重新注册 ' + rr.published + ' 条');
  }
  if (rr.errorCode !== 0) {
    parts.push(describeError(rr.errorCode, rr.errorMsg));
  }
  if (saveErr.length > 0) {
    parts.push(saveErr);
  }
  return parts.join(' | ');
}

// ============================================================================
// 页面
// ============================================================================

@Entry
@Component
struct ReminderEdit {
  /**
   * 三个槽位。
   *
   * ⚠ 每次改完都要 `this.slots = this.slots.slice()`：ArkUI 只观测 @State 的
   * **引用变化** + 顶层属性，普通 interface 对象的嵌套字段改动不会触发重渲染。
   * 重建引用是最不容易出错的做法（Cards.ets 的 refresh() 也是这个套路）。
   */
  @State slots: Slot[] = defaultSlots();
  /** 顶部状态行（最近一次操作的结果） */
  @State status: string = '';

  /**
   * 系统里「本应用」的全部代理提醒（含**语音临时设定**的闹钟/提醒）。
   *
   * 为什么需要：三个槽位只覆盖 App 自己的固定提醒；用户说「明天9点叫我」时
   * 走的是 AssistantExt 的一次性日历提醒，不出现在槽位里，用户会以为没设上。
   * 这里直接问系统要一遍（getAllValidReminders），把真实存在的都列出来。
   */
  @State sysItems: SysItem[] = [];
  /** 上面那块的状态行：共 N 条 / 读取失败原因 */
  @State sysNote: string = '';
  /** 「改时间」弹窗的 controller（必须留引用，否则被回收后弹窗不显示） */
  private timeDlg: CustomDialogController | null = null;
  /** 正在和系统打交道：期间按钮禁用，避免并发 publish 抢配额 */
  @State busy: boolean = false;

  /** 最近一次系统级错误的 code（0 = 没有）。红色横幅靠它决定显示什么 */
  @State permCode: number = 0;
  /** 原始 message，横幅里小字展示，排查用（不翻译、不丢） */
  @State permMsg: string = '';

  /** 当前展开的槽位（-1 = 全部收起） */
  @State openSlot: number = -1;
  /** 展开那一刻的时间（自绘滚轮替代 TimePicker 后仅作初始值留档，实际初值走 pickHour/pickMinute） */
  @State openHour: number = 0;
  @State openMinute: number = 0;
  /** 用户在滚轮里选出的值，点「确定」才写回 slot */
  @State pickHour: number = 0;
  @State pickMinute: number = 0;
  /** 展开时正在编辑的台词（确定前不落盘） */
  @State editContent: string = '';
  /** 台词来源提示（「生成内容」按钮做完必须告诉用户到底用了什么） */
  @State lineNote: string = '';

  /**
   * 正在等人格引擎生成台词。
   *
   * 为什么单独一个 flag：LLM 出话要 3~10 秒，不发「角色正在想…」这个信号，
   * 用户会以为按钮没反应而反复点（重复点击会撞上引擎的「上一条还在生成」）。
   * busy 仍然要一起置位 —— 否则生成中途点「确定」会把还没生成完的旧内容存下去。
   */
  @State generating: boolean = false;

  private ctx: common.UIAbilityContext | null = null;
  private filesDir: string = '';

  /**
   * 读 rawfile 用的 resourceManager（铃声存在性判定）。
   *
   * 拿不到 ctx 时返回 null → rawRingUri() 返回 undefined → 回退系统提示音。
   * 这是有意的降级：铃声文件是否存在都不该让「设置提醒」失败。
   */
  private ringRm(): resourceManager.ResourceManager | null {
    return this.ctx === null ? null : this.ctx.resourceManager;
  }

  aboutToAppear(): void {
    try {
      this.ctx = getContext(this) as common.UIAbilityContext;
      this.filesDir = this.ctx.filesDir;
    } catch (e) {
      const err = e as BusinessError;
      this.status = '拿不到 Context，提醒设置不可用：' + err.message;
      return;
    }
    const r: LoadResult = loadSlots(this.filesDir);
    this.slots = r.slots;
    if (r.error.length > 0) {
      this.status = r.error;
    }
    // 进页面先和系统对账：重装 / 清数据后 reminderId 失效，靠这一步自愈。
    this.reconcile().catch((e: Error) => {
      this.status = '和系统对账失败：' + e.message;
    });
    // 进页面就问一次系统：把语音临时设定的闹钟/提醒也列出来
    this.refreshSystemReminders().catch(() => {});
  }

  /** 重建数组引用（见 slots 的注释），只在这一处做，避免各处写法不一致 */
  private refreshSlots(): void {
    this.slots = this.slots.slice();
  }

  private persist(): void {
    const err: string = saveSlots(this.filesDir, this.slots);
    if (err.length > 0) {
      this.status = err;
    }
  }
  /** 问系统要一遍本应用的全部代理提醒，拼成可读行（失败如实回显） */
  /** 诊断落盘：把「查询系统提醒」的结果写到沙箱，hdc 可直接读 */
  private dumpSysDiag(msg: string): void {
    try {
      const f = fileIo.openSync(this.filesDir + '/sysreminders.txt',
        fileIo.OpenMode.CREATE | fileIo.OpenMode.WRITE_ONLY | fileIo.OpenMode.TRUNC);
      try {
        fileIo.writeSync(f.fd, msg);
      } finally {
        fileIo.closeSync(f);
      }
    } catch (e) { /* 写不了就放弃 */ }
  }
  /**
   * 取消一条「系统里的提醒」。
   *
   * 为什么必须有：语音说「明天九点叫我」建的是一次性日历提醒，
   * 不在三个槽位里 —— 以前只能看列表，**没有任何入口能取消**，
   * 用户设错了就只能等它响。
   *
   * 1700003 = 系统里本来就没有这条（可能刚响完自动清了），按成功处理。
   */
  private async cancelSysItem(id: number): Promise<void> {
    try {
      await reminderAgentManager.cancelReminder(id);
      this.sysNote = '已取消 #' + id;
      this.status = this.sysNote;
    } catch (e) {
      const err = e as BusinessError;
      if (err.code === 1700003) {
        this.sysNote = '#' + id + ' 已经不在了（可能刚响完）';
      } else {
        this.sysNote = '取消失败 code=' + err.code + ' ' + err.message;
      }
      this.status = this.sysNote;
    }
    // 无论成败都重新问一遍系统，界面永远显示真实状态
    await this.refreshSystemReminders();
  }

  /**
   * 改一条「系统里的提醒」的时间。
   *
   * 为什么用「取消旧的 + 发布新的」而不是原地改：
   * `reminderAgentManager` 没有 updateReminder —— 系统侧条目是只读的，
   * 想改时间只能 cancel 再 publish。（`reminders.json` 那三个槽位是另一套：
   * 它们有 reminderId 也能原地重建，但同样走 cancel+re-publish。）
   *
   * 统一转成**日历型**：Timer 型（"两分钟后"）没有绝对时间可改，
   * 一旦用户想改，语义就变成"改成几点" —— 所以取「今天或明天最近的这个时刻」。
   */
  /** 关闭「改时间」弹窗。空值保护：controller 可能已在别处关闭 */
  private closeTimeDlg(): void {
    const d = this.timeDlg;
    this.timeDlg = null;
    if (d !== null) {
      try {
        d.close();
      } catch (e) { /* 已关闭 */ }
    }
  }

  private editSysItem(it: SysItem): void {
    const now: Date = new Date();
    // 预置成这条提醒原本的时间（Timer 型没有绝对时间，退回当前时间）
    const sh: number = it.hour >= 0 ? it.hour : now.getHours();
    const sm: number = it.minute >= 0 ? it.minute : now.getMinutes();
    const dlg = new CustomDialogController({
      builder: TimeEditDialog({
        seedHour: sh,
        seedMinute: sm,
        onOk: (h: number, m: number) => {
          this.closeTimeDlg();
          this.applySysEdit(it, h, m, now).catch(() => {});
        },
        onCancel: () => {
          this.closeTimeDlg();
        }
      }),
      autoCancel: true,
      alignment: DialogAlignment.Center,
      // customStyle: 去掉弹窗默认的背景色/内边距。
      // 不设的话，系统那层白色容器会从我们自己 Column 的两侧露出来（截图里就是两条白边）。
      customStyle: true
    });
    // 必须留引用，否则 controller 被回收后弹窗不显示
    this.timeDlg = dlg;
    dlg.open();
  }

  /** 真正执行「取消旧的 + 按新时间发布」 */
  private async applySysEdit(it: SysItem, hour: number, minute: number,
    now: Date): Promise<void> {
    // 目标时刻：今天的 HH:MM 若已过，就顺延到明天（避免设成过去时间导致立即响/不响）
    const target: Date = new Date(now.getTime());
    target.setHours(hour, minute, 0, 0);
    if (target.getTime() <= now.getTime()) {
      target.setDate(target.getDate() + 1);
    }
    try {
      // 1) 先删旧的（1700003 = 已经不在，忽略）
      try {
        await reminderAgentManager.cancelReminder(it.id);
      } catch (e) {
        const err0 = e as BusinessError;
        if (err0.code !== 1700003) {
          this.status = '取消旧提醒失败 code=' + err0.code + ' ' + err0.message;
          return;
        }
      }
      // 2) 按新时间发布（日历型 + 角色语音铃声）
      const req: reminderAgentManager.ReminderRequestCalendar = {
        reminderType: reminderAgentManager.ReminderType.REMINDER_TYPE_CALENDAR,
        dateTime: {
          year: target.getFullYear(),
          month: target.getMonth() + 1,
          day: target.getDate(),
          hour: hour,
          minute: minute,
          second: 0
        },
        title: it.title,
        content: it.content,
        notificationId: 2002,
        slotType: notificationManager.SlotType.SOCIAL_COMMUNICATION,
        ringDuration: 3,
        ringChannel: reminderAgentManager.RingChannel.RING_CHANNEL_ALARM,
        customRingUri: rawRingUri(this.ringRm(), RING_FILES[SLOT_CUSTOM])
      };
      const newId: number = await reminderAgentManager.publishReminder(req);
      const hh: string = (hour < 10 ? '0' : '') + hour;
      const mi: string = (minute < 10 ? '0' : '') + minute;
      // getMonth() 是 0 基，显示要 +1（之前少加，12 月会显示成 11 月）
      this.status = '已改到 ' + (target.getMonth() + 1) + '月' + target.getDate() + '日 '
        + hh + ':' + mi + '（#' + newId + '）';

      // ★ 关键：如果这条属于三个槽位，必须把新的 reminderId / 时间写回 reminders.json。
      //   不写的话，下次开机 reconcileSlots 会发现「json 里的 id 在系统里不存在」
      //   → 又建一条 → 越改越多（实测踩过：系统里同时出现 #37 与 #38 两条重复）。
      const slotIdx: number = slotOfNotificationId(it.notificationId);
      if (slotIdx >= 0) {
        const loaded: LoadResult = loadSlots(this.filesDir);
        if (loaded.error.length === 0 && slotIdx < loaded.slots.length) {
          const s2: Slot = loaded.slots[slotIdx];
          s2.hour = hour;
          s2.minute = minute;
          s2.reminderId = newId;
          s2.enabled = true;
          const serr: string = saveSlots(this.filesDir, loaded.slots);
          if (serr.length > 0) {
            this.status += ' | 写回 json 失败：' + serr;
          } else {
            this.slots = loaded.slots.slice();
            this.status += ' | 已同步到槽位';
          }
        }
      }
    } catch (e) {
      const err = e as BusinessError;
      this.status = '改时间失败 code=' + err.code + ' ' + err.message;
    }
    // 无论如何都重新问一遍系统，界面显示真实状态
    await this.refreshSystemReminders();
  }



  private async refreshSystemReminders(): Promise<void> {
    try {
      const list: reminderAgentManager.ReminderInfo[] =
        await reminderAgentManager.getAllValidReminders();
      const out: SysItem[] = [];
      for (let i = 0; i < list.length; i++) {
        const req: reminderAgentManager.ReminderRequest = list[i].reminderReq;
        const title: string = (req.title !== undefined && req.title.length > 0)
          ? req.title : '（无标题）';
        const content: string = (req.content !== undefined) ? req.content : '';
        // content 可能是 `日文|||中文`，取中文那半更直观
        const parts: string[] = content.split('|||');
        const show: string = parts.length > 1 ? parts[1] : content;
        // 取「当前时刻」给「改时间」用。三种类型取法不同：
        //   Calendar（语音设的"明天9点"）→ dateTime
        //   Alarm（App 的三个槽位）      → hour / minute（**没有 dateTime**）
        //   Timer（"两分钟后"）          → 没有绝对时间，保持 -1
        let hh: number = -1;
        let mm: number = -1;
        try {
          const cal2 = req as reminderAgentManager.ReminderRequestCalendar;
          if (cal2.dateTime !== undefined && cal2.dateTime !== null) {
            hh = cal2.dateTime.hour;
            mm = cal2.dateTime.minute;
          }
        } catch (e) { /* 非 Calendar 型 */ }
        if (hh < 0) {
          try {
            const al = req as reminderAgentManager.ReminderRequestAlarm;
            if (al.hour !== undefined && al.hour >= 0) {
              hh = al.hour;
              mm = al.minute;
            }
          } catch (e) { /* 非 Alarm 型 */ }
        }
        const nid: number = (req.notificationId !== undefined) ? req.notificationId : -1;
        // 行里带上时刻：否则两条内容相同的提醒（槽位 + 测试留下的残留）无法区分
        const timeText: string = (hh >= 0 && mm >= 0)
          ? ((hh < 10 ? '0' : '') + hh + ':' + (mm < 10 ? '0' : '') + mm + '  ')
          : '';
        out.push({
          id: list[i].reminderId,
          label: timeText + title + (show.length > 0 ? ' · ' + show : ''),
          title: title,
          content: content,
          hour: hh,
          minute: mm,
          notificationId: nid
        });
      }
      this.sysItems = out;
      this.sysNote = out.length === 0
        ? '系统里没有本应用的提醒'
        : ('系统里共 ' + out.length + ' 条（含语音临时设定的）');
      // 诊断：把结果落一份到沙箱，便于 hdc 直接核对（页面渲染是否生效另说）
      this.dumpSysDiag('ok n=' + out.length);
      // 开机时 reconcile() 先跑完（那时还没问系统有哪些提醒），会把 status 写成
      // 「当前没有开启的提醒」；等这里拿到真实清单后要纠正回来，
      // 否则页面会出现「已设提醒 1 条」下面紧跟「当前没有开启的提醒」。
      if (this.status === '当前没有开启的提醒' && this.totalCount() > 0) {
        this.status = '和系统一致，提醒正常生效';
      }
    } catch (e) {
      const err = e as BusinessError;
      this.sysItems = [];
      this.sysNote = '读取系统提醒失败 code=' + err.code + ' ' + err.message;
      this.dumpSysDiag('fail code=' + err.code + ' ' + err.message);
    }
  }
  /**
   * 系统里「不属于三个槽位」的提醒条数（语音临时设的闹钟/提醒）。
   *
   * 为什么单列：下面的槽位统计（enabledCount）只看 App 自己的三条固定提醒，
   * 用语音说「明天九点叫我」建的一次性提醒不在里面 ——
   * 于是会出现「系统里明明有，大字却显示 0 条」的自相矛盾。
   */
  private sysExtraCount(): number {
    let cnt: number = 0;
    for (let i = 0; i < this.sysItems.length; i++) {
      if (slotOfNotificationId(this.sysItems[i].notificationId) < 0) {
        cnt++;
      }
    }
    return cnt;
  }

  /** 用户真正拥有几条提醒 = 已开启的槽位 + 系统里的非槽位提醒 */
  private totalCount(): number {
    return this.enabledCount() + this.sysExtraCount();
  }



  private enabledCount(): number {
    let n: number = 0;
    for (let i = 0; i < this.slots.length; i++) {
      if (this.slots[i].enabled) {
        n++;
      }
    }
    return n;
  }

  /** 把一次 BusinessError 记到横幅上（原始信息不丢） */
  private noteError(code: number, msg: string): void {
    this.permCode = code;
    this.permMsg = msg;
  }

  private clearError(): void {
    this.permCode = 0;
    this.permMsg = '';
  }

  /** 和系统对账 + 落盘 + 刷新界面（页面里所有「重新同步」入口都走它） */
  private async reconcile(): Promise<void> {
    if (this.busy) {
      return;
    }
    this.busy = true;
    // 直接传引用：reconcileSlots 会就地改（把失败的槽位 enabled 改成 false）
    const rr: ReconcileResult = await reconcileSlots(this.slots, this.ringRm());
    try {
      if (rr.errorCode !== 0) {
        this.noteError(rr.errorCode, rr.errorMsg);
        this.status = '有提醒没能注册到系统（原因见下方横幅）';
      } else {
        this.clearError();
        if (rr.published > 0) {
          this.status = '已和系统同步：重新注册 ' + rr.published + ' 条';
        } else {
          // 这里的判定也要用 totalCount：否则「已设提醒 1 条」下面紧跟着写「当前没有开启的提醒」，自相矛盾。
      this.status = this.totalCount() > 0 ? '和系统一致，提醒正常生效' : '当前没有开启的提醒';
        }
      }
      this.persist();
    } finally {
      this.refreshSlots();
      this.busy = false;
    }
  }

  /**
   * 确保系统通知是开的。
   *
   * 为什么必须有这一步：SDK 文档明确要求 publishReminder 之前先调
   * notificationManager.requestEnableNotification，否则直接 1700001。
   * 返回 '' = 已开启；否则是人话原因（调用方负责显示，不许吞）。
   */
  private async ensureNotifications(): Promise<string> {
    try {
      if (notificationManager.isNotificationEnabledSync()) {
        return '';
      }
    } catch (e) {
      const err = e as BusinessError;
      return '查询通知开关失败：' + err.message;
    }
    const c: common.UIAbilityContext | null = this.ctx;
    if (c === null) {
      return '拿不到 Context，无法申请通知权限';
    }
    try {
      await notificationManager.requestEnableNotification(c);
    } catch (e) {
      const err = e as BusinessError;
      return '用户拒绝或系统拦下了通知授权（code=' + err.code + '）：' + err.message;
    }
    try {
      return notificationManager.isNotificationEnabledSync() ? '' : '通知仍未开启（可能被系统策略拦下）';
    } catch (e) {
      const err2 = e as BusinessError;
      return '再次查询通知开关失败：' + err2.message;
    }
  }

  /**
   * 开关回调。
   *
   * ⚠ `cur.enabled === v` 时直接返回：程序化修改 isOn（下面失败时把开关改回关）
   * 同样会触发 onChange，不拦的话会自激成死循环。
   */
  private onToggle(s: Slot, v: boolean): void {
    const cur: Slot | undefined = this.slots[s.id];
    if (cur === undefined || cur.enabled === v) {
      return;
    }
    this.applyToggle(s.id, v).catch((e: Error) => {
      this.status = '切换提醒失败：' + e.message;
    });
  }

  private async applyToggle(id: number, want: boolean): Promise<void> {
    const s: Slot = this.slots[id];
    this.busy = true;
    try {
      if (!want) {
        const err: string = await cancelSlotReminder(s);
        // 无论取消是否报错，用户要的就是「关」：关掉后不再持有 id
        s.enabled = false;
        s.reminderId = -1;
        this.status = err.length > 0 ? ('已关闭「' + s.label + '」：' + err) : ('已关闭「' + s.label + '」');
        this.persist();
        return;
      }
      // 开启：先过通知开关这道前置，再发布
      const nErr: string = await this.ensureNotifications();
      if (nErr.length > 0) {
        this.noteError(1700001, nErr);
        this.status = '通知没有开启，提醒不会响（开关保持关闭）';
        return; // 没成功就不能显示「开」
      }
      const newId: number = await reminderAgentManager.publishReminder(
        buildRequest(s, s.hour, s.minute, this.ringRm()));
      s.reminderId = newId;
      s.enabled = true;
      this.clearError();
      this.status = '「' + s.label + '」已注册到系统，每天 ' + fmtTime(s.hour, s.minute)
        + ' 触发（id=' + newId + '）';
      this.persist();
      promptAction.showToast({ message: '已开启「' + s.label + '」', duration: 1500 });
    } catch (e) {
      const err = e as BusinessError;
      // 发布失败 ⇒ 系统里没有这条提醒 ⇒ 开关必须是关的
      s.enabled = false;
      s.reminderId = -1;
      this.noteError(err.code !== undefined ? err.code : 0,
        err.message !== undefined ? err.message : String(e));
      this.status = '发布「' + s.label + '」失败，开关已改回关闭';
      this.persist();
    } finally {
      this.refreshSlots();
      this.busy = false;
    }
  }

  /** 展开编辑面板：冻结当前时间作为滚轮初值，并把台词填进输入框 */
  private openEditor(s: Slot): void {
    if (this.busy) {
      return;
    }
    this.openSlot = s.id;
    this.openHour = s.hour;
    this.openMinute = s.minute;
    this.pickHour = s.hour;
    this.pickMinute = s.minute;
    this.editContent = s.content.length > 0 ? s.content : defaultContentFor(s.id);
    this.lineNote = '';
  }

  /**
   * 让当前人格现场说一句（PersonaBridge）。
   *
   * 契约（services/PersonaBridge.ets，已落地）：
   *   `available(): boolean` 同步探活；
   *   `trySay(kind): Promise<string | null>`，kind = 'morning'|'evening'|'custom'，
   *   返回**单行**台词（模型给了中文用中文，否则用日语），null = 不可用。
   *
   * 为什么先问 available() 再 trySay：trySay 要真跑一次 LLM（3~10 秒）。
   * 引擎明明没绑定时没必要让用户白等十秒才被告知「改用默认了」。
   */
  private async tryPersonaLine(id: number): Promise<string | null> {
    if (!PersonaBridge.available()) {
      return null;
    }
    const generated: string | null = await PersonaBridge.trySay(slotKind(id));
    if (generated === null || generated.trim().length === 0) {
      return null;
    }
    return generated.trim();
  }

  /**
   * 「生成内容」：优先人格引擎，拿不到就用内置默认，并把**真实来源**写在按钮下方。
   *
   * 为什么不做成「保存时自动生成」：trySay 要跑 LLM。用户点「确定」时突然卡十秒、
   * 而且最终台词不是他刚写的那句 —— 比不生成更糟。所以只在这个显式按钮上跑。
   */
  private async generateLine(s: Slot): Promise<void> {
    if (this.generating) {
      return;
    }
    this.generating = true;
    this.busy = true;
    this.lineNote = '角色正在想…（需要 3~10 秒）';
    try {
      const generated: string | null = await this.tryPersonaLine(s.id);
      if (generated !== null) {
        this.editContent = generated;
        // PersonaBridge 返回单行台词（中文优先），不含「|||」，所以不会有译文行
        this.lineNote = '已用当前人格生成';
      } else {
        this.editContent = defaultContentFor(s.id);
        // 不谎称「生成」：引擎没就绪时这确实只是一句内置文案
        this.lineNote = PersonaBridge.available()
          ? '人格引擎正忙或这轮生成失败，已填入内置默认台词'
          : '人格引擎未加载（App 刚启动或没有模型），已填入内置默认台词';
      }
    } catch (e) {
      const err = e as BusinessError;
      this.editContent = defaultContentFor(s.id);
      this.lineNote = '人格生成失败（' + err.message + '），已改用内置默认台词';
    } finally {
      this.generating = false;
      this.busy = false;
      this.refreshSlots();
    }
  }

  /**
   * 确定：先改系统，再改本地。
   *
   * 顺序为什么不能反：系统侧可能失败（配额 / 权限）。如果先把新时间写进 slot 并落盘，
   * 失败后页面显示新时间、系统里还是旧时间 —— 就是在骗用户。
   * 所以用 probe（副本）拼请求，成功之后才把值搬回真实槽位。
   */
  private async commitEdit(s: Slot): Promise<void> {
    if (this.busy) {
      return;
    }
    const hour: number = clampInt(this.pickHour, 0, 23);
    const minute: number = clampInt(this.pickMinute, 0, 59);
    const content: string = this.editContent;
    const probe: Slot = copySlot(s);
    probe.hour = hour;
    probe.minute = minute;
    probe.content = content;

    this.busy = true;
    try {
      if (!s.enabled) {
        // 没开启的槽位：只存配置，不碰系统
        s.hour = hour;
        s.minute = minute;
        s.content = content;
        this.openSlot = -1;
        this.status = '已保存「' + s.label + '」的设置（尚未开启，不会响）';
        this.persist();
        return;
      }
      const req: reminderAgentManager.ReminderRequestAlarm = buildRequest(probe, hour, minute, this.ringRm());
      if (s.reminderId >= 0) {
        // 已经在系统里跑着：优先用 updateReminder 原地改。
        // 为什么不一律「先 cancel 再 publish」：中间会有一段时间提醒不存在，
        // 多占一次配额（配额恰好为 1 时直接失败），还会让通知卡片闪一下。
        try {
          await reminderAgentManager.updateReminder(s.reminderId, req);
          s.hour = hour;
          s.minute = minute;
          s.content = content;
          this.clearError();
          this.status = '已更新「' + s.label + '」：每天 ' + fmtTime(hour, minute);
        } catch (e) {
          const err = e as BusinessError;
          if (isPermissionError(err.code)) {
            // ACL 没批：重发也一定失败，别绕那一圈，直接如实上报。
            // ⚠ ArkTS 的 arkts-limited-throw 禁止 throw 任意类型，
            // 这里必须显式转成 Error（BusinessError 继承自 Error，code/message 都保留）。
            throw err as Error;
          }
          // 原地更新在两种常见情况下会失败：
          //   1. 1700003 —— 系统里已经没有这条（重装 / 被清理）
          //   2. 通知卡片正显示在通知栏里 —— SDK 文档明确说「已显示的提醒不可更新」
          // 两种都可以用「取消 + 重新发布」救回来，而且要如实告诉用户走了这条路
          // （绝不能假装是原地更新成功的）。
          await cancelSlotReminder(s);
          const newId: number = await reminderAgentManager.publishReminder(req);
          s.reminderId = newId;
          s.hour = hour;
          s.minute = minute;
          s.content = content;
          this.clearError();
          this.status = '原地更新不可用（code=' + err.code + '），已取消旧提醒并重新发布'
            + '（id=' + newId + '）';
        }
      } else {
        const newId2: number = await reminderAgentManager.publishReminder(req);
        s.reminderId = newId2;
        s.hour = hour;
        s.minute = minute;
        s.content = content;
        this.clearError();
        this.status = '已注册「' + s.label + '」：每天 ' + fmtTime(hour, minute) + '（id=' + newId2 + '）';
      }
      this.openSlot = -1;
      this.persist();
      promptAction.showToast({ message: '已保存', duration: 1200 });
    } catch (e) {
      const err2 = e as BusinessError;
      this.noteError(err2.code !== undefined ? err2.code : 0,
        err2.message !== undefined ? err2.message : String(e));
      // 本地一个字节都没改，所以界面上的旧时间仍然是真的
      this.status = '保存失败，时间和台词保持原样（系统侧未更新）';
    } finally {
      this.refreshSlots();
      this.busy = false;
    }
  }

  /** 一键关闭：连系统侧的提醒一起清掉，然后把三个槽位都关掉 */
  private async disableAll(): Promise<void> {
    if (this.busy) {
      return;
    }
    this.busy = true;
    let cancelErr: string = '';
    try {
      await reminderAgentManager.cancelAllReminders();
    } catch (e) {
      const err = e as BusinessError;
      // 1700004 = bundle 不存在；其余也照实说。但即使报错，下面仍要关本地开关，
      // 否则「点了全部关闭，开关还亮着」更糟（那才是说谎）。
      cancelErr = 'cancelAllReminders 失败（code=' + err.code + '）：' + err.message;
    }
    try {
      for (let i = 0; i < this.slots.length; i++) {
        this.slots[i].enabled = false;
        this.slots[i].reminderId = -1;
      }
      this.status = cancelErr.length > 0 ? cancelErr : '已关闭全部提醒（系统侧也清掉了）';
      this.persist();
    } finally {
      this.refreshSlots();
      this.busy = false;
    }
  }

  build() {
    Column() {
      // ---- 顶栏 ----
      Row() {
        Button('‹')
          .fontSize(20)
          .width(34)
          .height(34)
          .fontColor(Skin.textMain)
          .backgroundColor(Skin.panelSoft)
          .onClick(() => {
            router.back();
          })
        Text('提醒设置')
          .fontSize(17)
          .fontColor(Skin.textMain)
          .fontWeight(FontWeight.Medium)
          .margin({ left: 12 })
        Blank()
        if (this.busy) {
          Text('处理中…')
            .fontSize(11)
            .fontColor(Skin.textSub)
        }
      }
      .width('100%')
      .padding({ left: 16, right: 16, top: 10, bottom: 4 })

      Scroll() {
        Column() {
          Text('让角色在你指定的时间主动开口。提醒由系统代理提醒触发，关掉 App 也会响。')
            .fontSize(11)
            .fontColor(Skin.textSub)
            .width('100%')
            .padding({ bottom: 10 })

          // ---- 三张提醒卡 ----
          this.slotCard(this.slots[SLOT_MORNING])
          this.slotCard(this.slots[SLOT_EVENING])
          this.slotCard(this.slots[SLOT_CUSTOM])

          // ---- 统计（AGC 截图要能一眼看到「已设提醒 N 条」）----
          Row() {
            Text('已设提醒')
              .fontSize(12)
              .fontColor(Skin.textSub)
            Text(this.totalCount() + ' 条')
              .fontSize(16)
              .fontWeight(FontWeight.Medium)
              .fontColor(this.totalCount() > 0 ? Skin.accent : Skin.textSub)
              .margin({ left: 6 })
            Blank()
            Text(this.permCode === 0 ? '系统状态正常' : '系统状态异常')
              .fontSize(10)
              .fontColor(this.permCode === 0 ? Skin.accent : Skin.danger)
          }
          .width('100%')
          .padding({ left: 4, right: 4, top: 2, bottom: 10 })

          // ---- 系统里的本应用提醒（含语音临时设定的闹钟）----
          // 槽位只覆盖 App 自己的三条固定提醒；语音说「明天9点叫我」走的是
          // AssistantExt 的一次性日历提醒，不在这三张卡里。没有这块用户会以为没设上。
          Column() {
            Row() {
              Text('系统里的提醒')
                .fontSize(12)
                .fontColor(Skin.textSub)
              Blank()
              Text('刷新')
                .fontSize(11)
                .fontColor(Skin.accent)
                .onClick(() => {
                  this.refreshSystemReminders().catch(() => {});
                })
            }
            .width('100%')

            if (this.sysNote.length > 0) {
              Text(this.sysNote)
                .fontSize(10)
                .fontColor(Skin.textDim)
                .width('100%')
                .margin({ top: 3 })
            }
            ForEach(this.sysItems, (it: SysItem) => {
              Row() {
                Text(it.label)
                  .fontSize(11)
                  .fontColor(Skin.textMain)
                  .maxLines(2)
                  .textOverflow({ overflow: TextOverflow.Ellipsis })
                  .layoutWeight(1)
                Text('改时间')
                  .fontSize(11)
                  .fontColor(Skin.accent)
                  .padding({ left: 10, right: 6, top: 4, bottom: 4 })
                  .onClick(() => {
                    this.editSysItem(it);
                  })
                Text('取消')
                  .fontSize(11)
                  .fontColor(Skin.danger)
                  .padding({ left: 6, right: 2, top: 4, bottom: 4 })
                  .onClick(() => {
                    this.cancelSysItem(it.id).catch(() => {});
                  })
              }
              .width('100%')
              .alignItems(VerticalAlign.Center)
              .margin({ top: 4 })
            }, (it: SysItem) => String(it.id) + '|' + it.label)
          }
          .width('100%')
          .alignItems(HorizontalAlign.Start)
          .padding(12)
          .backgroundColor(Skin.field)
          .borderRadius(10)
          .margin({ bottom: 10 })

          // ---- 权限 / 系统错误横幅 ----
          // 为什么不复用上面那行 status：status 会被每次操作覆盖，而「能力未开通 /
          // 配额已满」是一个持续存在的环境事实，必须一直在眼前，不能被下一次点击刷掉。
          if (this.permCode !== 0) {
            Column() {
              Text('⚠ ' + describeError(this.permCode, this.permMsg))
                .fontSize(12)
                .fontColor(Skin.danger)
                .width('100%')
              if (isPermissionError(this.permCode)) {
                // 只有 201 才是「能力没开通」，这时等审批才有意义。
                Text('AGC 开放能力审批通过后会恢复正常（当前已于 2026-11-30 通过，若仍报 201 请重装 App）。')
                  .fontSize(10)
                  .fontColor(Skin.warn)
                  .width('100%')
                  .margin({ top: 3 })
              }
              if (this.permCode === 1700002) {
                // 配额问题有两种：真占满了，或能力未授予导致配额恒为 0。
                Text('若是能力未授予（配额为 0），需重新签发 Profile；'
                  + '若确有条目占满，先关闭几条再试。')
                  .fontSize(10)
                  .fontColor(Skin.warn)
                  .width('100%')
                  .margin({ top: 3 })
              }
              if (this.permMsg.length > 0) {
                Text('原始错误：' + this.permMsg)
                  .fontSize(9)
                  .fontColor(Skin.textDim)
                  .width('100%')
                  .margin({ top: 3 })
              }
            }
            .width('100%')
            .alignItems(HorizontalAlign.Start)
            .padding(12)
            .backgroundColor(Skin.accentDeep)
            .borderRadius(12)
            .margin({ bottom: 10 })
          }

          // ---- 状态行 ----
          if (this.status.length > 0) {
            Text(this.status)
              .fontSize(10)
              .fontColor(Skin.warn)
              .width('100%')
              .padding({ left: 4, bottom: 8 })
          }

          // ---- 说明 ----
          Column() {
            Text('⚠ 提醒由系统代理提醒触发，关闭 App 后仍会响。')
              .fontSize(10)
              .fontColor(Skin.warn)
              .width('100%')
            Text('提醒内容在设置时定稿（系统代理提醒无法运行 App 代码）：响铃那一刻 App 的代码'
              + '不会执行，所以台词是保存好的固定一句，想改随时可改。')
              .fontSize(10)
              .fontColor(Skin.textDim)
              .width('100%')
              .margin({ top: 4 })
            Text('重复规则：每天（周一至周日）。')
              .fontSize(10)
              .fontColor(Skin.textFaint)
              .width('100%')
              .margin({ top: 4 })
          }
          .width('100%')
          .alignItems(HorizontalAlign.Start)
          .padding(12)
          .backgroundColor(Skin.panel)
          .borderRadius(12)
          .margin({ bottom: 10 })

          // ---- 底部操作 ----
          Row({ space: 10 }) {
            Button(this.busy ? '同步中…' : '重新同步到系统')
              .fontSize(12)
              .height(36)
              .layoutWeight(1)
              .fontColor(Skin.accent)
              .backgroundColor(Skin.line)
              .enabled(!this.busy)
              .onClick(() => {
                this.reconcile().catch((e: Error) => {
                  this.status = '同步失败：' + e.message;
                });
              })
            Button('全部关闭')
              .fontSize(12)
              .height(36)
              .layoutWeight(1)
              .fontColor(Skin.danger)
              .backgroundColor(Skin.line)
              .enabled(!this.busy)
              .onClick(() => {
                this.disableAll().catch((e: Error) => {
                  this.status = '关闭全部失败：' + e.message;
                });
              })
          }
          .width('100%')
          .margin({ bottom: 16 })
        }
        .width('100%')
        .padding({ left: 16, right: 16 })
        .alignItems(HorizontalAlign.Start)
      }
      .layoutWeight(1)
      .scrollBar(BarState.Off)
      // 滑动到顶/底的边界反馈（华为「滑动动效」验收项）：之前本页是唯一没设 edgeEffect 的
      // 滚动容器，滚到头是硬停的。Spring 和 Cards / CardPicker / ModelPicker 保持一致。
      .edgeEffect(EdgeEffect.Spring)
    }
    .width('100%')
    .height('100%')
    .backgroundColor(Skin.bg)
    .padding({ top: 8 })
  }

  /**
   * 一张提醒卡。
   *
   * 为什么用 @Builder 而不是写三遍：「早安 / 晚间 / 自定义」只有标题和时间不同，
   * 三份复制粘贴的卡片以后改样式必然漏改一处。@Builder 每次 build() 重跑都会用
   * 新的 slot 对象调用，所以刷新是可靠的（不需要 @Observed / @ObjectLink）。
   */
  @Builder
  slotCard(s: Slot) {
    Column() {
      Row() {
        Column() {
          // 标题 + 状态角标
          Row() {
            Text(s.label)
              .fontSize(15)
              .fontColor(Skin.textMain)
              .fontWeight(FontWeight.Medium)
            if (s.enabled) {
              Text('已生效')
                .fontSize(9)
                .fontColor(Skin.onAccent)
                .backgroundColor(Skin.accent)
                .borderRadius(4)
                .padding({ left: 5, right: 5, top: 1, bottom: 1 })
                .margin({ left: 8 })
            } else if (s.reminderId < 0) {
              // 「未注册」而不是「已关闭」：系统里从来没有过这条，
              // 说「已关闭」会让人以为它曾经生效过。
              Text('未注册')
                .fontSize(9)
                .fontColor(Skin.textSub)
                .backgroundColor(Skin.line)
                .borderRadius(4)
                .padding({ left: 5, right: 5, top: 1, bottom: 1 })
                .margin({ left: 8 })
            }
          }
          .width('100%')

          // 时间：AGC 截图里最需要「一眼可辨」的信息，所以给最大字号
          Row() {
            Text('每天')
              .fontSize(11)
              .fontColor(Skin.textDim)
              .margin({ right: 6 })
            Text(fmtTime(s.hour, s.minute))
              .fontSize(24)
              .fontWeight(FontWeight.Medium)
              .fontColor(Skin.accent)
            Text(s.hint)
              .fontSize(10)
              .fontColor(Skin.textDim)
              .margin({ left: 8 })
          }
          .width('100%')
          .alignItems(VerticalAlign.Center)
          .margin({ top: 2 })

          // 台词主行：内置默认是「日文|||中文」，PersonaBridge 生成的是单行中文。
          // 有「|||」时第二行再显示译文（和首页气泡的展示方式一致）。
          Text(mainLineOf(s.content))
            .fontSize(12)
            .fontColor(Skin.textMain)
            .width('100%')
            .maxLines(2)
            .textOverflow({ overflow: TextOverflow.Ellipsis })
            .margin({ top: 6 })
          if (subLineOf(s.content).length > 0) {
            Text(subLineOf(s.content))
              .fontSize(10)
              .fontColor(Skin.textDim)
              .width('100%')
              .maxLines(1)
              .textOverflow({ overflow: TextOverflow.Ellipsis })
              .margin({ top: 2 })
          }

          Row({ space: 8 }) {
            Button(this.openSlot === s.id ? '收起' : '改时间 / 台词')
              .fontSize(11)
              .height(28)
              .fontColor(Skin.accent)
              .backgroundColor(Skin.line)
              .onClick(() => {
                if (this.openSlot === s.id) {
                  this.openSlot = -1;
                } else {
                  this.openEditor(s);
                }
              })
            if (s.reminderId >= 0) {
              // 把系统 id 露出来：排查「到底注册上没有」时这是唯一的硬证据，
              // 也让截图里的「已生效」可被追溯。
              Text('id ' + s.reminderId)
                .fontSize(9)
                .fontColor(Skin.textFaint)
            }
          }
          .margin({ top: 8 })
        }
        .alignItems(HorizontalAlign.Start)
        .layoutWeight(1)

        Toggle({ type: ToggleType.Switch, isOn: s.enabled })
          .selectedColor(Skin.accent)
          .enabled(!this.busy)
          .onChange((v: boolean) => {
            this.onToggle(s, v);
          })
      }
      .width('100%')

      // ---- 展开面板：改时间 + 改台词 ----
      if (this.openSlot === s.id) {
        Column() {
          Row() {
            Text('触发时间')
              .fontSize(12)
              .fontColor(Skin.textMain)
            Blank()
            Text(fmtTime(this.pickHour, this.pickMinute))
              .fontSize(16)
              .fontWeight(FontWeight.Medium)
              .fontColor(Skin.accent)
          }
          .width('100%')

          // 自绘滚轮（原因见 TimeWheel 顶部注释）：初始位置取 pickHour/pickMinute
          // （openEditor 里已设成槽位当前值，并会按 openHour/openMinute 冻结给滚轮）；
          // 滚动停稳即写回 pickHour/pickMinute，点「确定」才落盘（commitEdit 语义不变）。
          TimeWheel({
            hour: this.pickHour,
            minute: this.pickMinute,
            onPick: (h: number, m: number) => {
              this.pickHour = h;
              this.pickMinute = m;
            }
          })

          Text('台词（格式：日文 ||| 中文；系统通知里显示成「日文｜中文」）')
            .fontSize(10)
            .fontColor(Skin.textDim)
            .width('100%')
            .margin({ top: 4 })
          TextArea({ text: this.editContent, placeholder: defaultContentFor(s.id) })
            .fontSize(12)
            .fontColor(Skin.textMain)
            .placeholderColor(Skin.textDim)
            .backgroundColor(Skin.field)
            .borderRadius(8)
            .width('100%')
            .height(72)
            .padding(10)
            .margin({ top: 4 })
            .onChange((v: string) => {
              this.editContent = v;
            })

          if (this.lineNote.length > 0) {
            Text(this.lineNote)
              .fontSize(9)
              .fontColor(Skin.textSub)
              .width('100%')
              .margin({ top: 4 })
          }

          Row({ space: 8 }) {
            Button(this.generating ? '角色正在想…' : '生成内容')
              .fontSize(11)
              .height(30)
              .fontColor(Skin.onAccent)
              .backgroundColor(Skin.accent)
              .enabled(!this.busy && !this.generating)
              .onClick(() => {
                this.generateLine(s).catch((e: Error) => {
                  this.lineNote = '生成失败：' + e.message;
                });
              })
            Button('用默认台词')
              .fontSize(11)
              .height(30)
              .fontColor(Skin.textSub)
              .backgroundColor(Skin.panelSoft)
              .onClick(() => {
                this.editContent = defaultContentFor(s.id);
                this.lineNote = '已填入内置默认台词';
              })
            Blank()
            Button('确定')
              .fontSize(11)
              .height(30)
              .fontColor(Skin.onAccent)
              .backgroundColor(Skin.accent)
              .enabled(!this.busy)
              .onClick(() => {
                this.commitEdit(s).catch((e: Error) => {
                  this.status = '保存失败：' + e.message;
                });
              })
          }
          .width('100%')
          .margin({ top: 8 })
        }
        .width('100%')
        .alignItems(HorizontalAlign.Start)
        .padding({ top: 10 })
      }
    }
    .width('100%')
    .padding(14)
    .backgroundColor(Skin.panel)
    .borderRadius(12)
    .margin({ bottom: 10 })
  }
}
