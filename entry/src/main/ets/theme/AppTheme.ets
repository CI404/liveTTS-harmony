/**
 * App 全局颜色令牌（唯一真源）。
 *
 * 为什么要有这个文件：
 *   以前每个页面各抄一份 `Skin` / `Theme`（Cards、CardPicker、ModelPicker、
 *   Onboarding、Index 各一份，PersonaEdit / ReminderEdit 干脆把色值写死在页面里）。
 *   华为应用市场「色彩」验收要求正文文字与背景 ≥ 4.5:1、图标/标题 ≥ 3:1，
 *   只改个别页面必然漏；修对比度时必须改一处、全 App 生效。
 *   现在各页面的 `Skin` / `Theme` 只保留名字（`static readonly textDim = AppColors.textDim`），
 *   页面里不再出现裸色值；`_tools/verify-ux-contrast.mjs` 会解析本文件并断言全部达标。
 *
 * 对比度（本文件里所有正文色对最浅的承载面 `line` 也 ≥ 4.5:1）：
 *   - 深色底：bg / panel / panelSoft / panelActive / line / field / accentDeep
 *   - 正文色：textMain / textSub / textDim / textFaint / accent / gold / warn / danger
 *   - 主色底上的深色字：onAccent on accent（≥ 4.5:1）
 * 具体数值见 `_tools/verify-ux-contrast.mjs` 的矩阵输出与 `_tools/ux-contrast-report.md`。
 *
 * 修改颜色后的规矩：
 *   1. 只改这里，不要在页面里写 '#RRGGBB'（闸门脚本会拒绝页面里的裸色值）；
 *   2. 改完跑 `node _tools/verify-ux-contrast.mjs`，低于阈值直接失败；
 *   3. 半透明色（tintAccent / tintGold / overlay）必须按「叠在实际底色上」算，
 *      脚本会分别合成 bg / panel / panelActive，以及 overlay 叠在纯白/纯黑上做最坏情况。
 */
export class AppColors {
  // ---- 承载面（由深到浅）----
  /** 页面底色（同时用作窗口底色与系统栏垫底） */
  static readonly bg: string = '#0E1016';
  /** 卡片/弹窗底色 */
  static readonly panel: string = '#161A22';
  /** 次级承载面（按钮底、输入框旁、胶囊） */
  static readonly panelSoft: string = '#1B2029';
  /** 当前选中卡片底色 */
  static readonly panelActive: string = '#1B2620';
  /** 最浅的承载面：角标底 / 小按钮底 / 分隔线（正文色对它的比值最低，是验收的硬骨头） */
  static readonly line: string = '#22262F';
  /** 内嵌输入区 / 列表底（比 panel 更深） */
  static readonly field: string = '#10141B';
  /** 主色深底（顶部图标按钮、错误横幅） */
  static readonly accentDeep: string = '#0E2433';

  // ---- 品牌色 / 语义色（全部按「可当文字色」设计）----
  /** 主色（薄荷绿）；对 bg 约 10.2:1 */
  static readonly accent: string = '#5FD3A0';
  /** 强调金（入口图标等） */
  static readonly gold: string = '#FFD166';
  /** 提醒/警示文字（比 gold 暗，仍 ≥ 4.5:1） */
  static readonly warn: string = '#E8C26A';
  /** 错误/危险文字 */
  static readonly danger: string = '#FF7B72';
  /** 主色实心底上的文字（深色）：on accent 约 5.4:1 */
  static readonly onAccent: string = '#0E1016';

  // ---- 文字色阶（从强到弱；最弱一档对最浅承载面也 ≥ 4.5:1）----
  /** 标题/正文主色 */
  static readonly textMain: string = '#EDEFF5';
  /** 副标题/说明（华为报告里偏暗的灰字就是这一档，2026-12-14 提亮到约 9.5:1 on panel） */
  static readonly textSub: string = '#B6C0D2';
  /** 次级说明/禁用态文字（旧值 #6B7385 只有 3.19~4.00:1，已废弃） */
  static readonly textDim: string = '#98A2B4';
  /** 最弱文字：脚注/id 等（旧值 #5A6274 只有 2.48~3.11:1，已废弃） */
  static readonly textFaint: string = '#8A93A6';

  // ---- 半透明承载面（对比度必须按合成后的实色算）----
  /** 卡片头像底：主色 18%（fg = accent） */
  static readonly tintAccent: string = '#2E5FD3A0';
  /** 卡片头像底：金色 20%（fg = gold） */
  static readonly tintGold: string = '#33FFD166';
  /**
   * 悬浮在 Live2D 画面上的状态条底（#E6 = 90% 不透明）。
   * 旧值 #B31B2029（70%）叠在纯白画面上时，warn 文字只有约 3.6:1、accent 约 3.3:1；
   * 提到 90% 后叠纯白也分别约 7.2:1 / 6.6:1，不再受角色画面亮度影响。
   */
  static readonly overlay: string = '#E61B2029';

  // ---- 系统栏（透明 + 白色图标；叠在 bg 上约 17.4:1）----
  static readonly systemBarBg: string = '#00000000';
  static readonly systemBarContent: string = '#FFFFFF';
}
