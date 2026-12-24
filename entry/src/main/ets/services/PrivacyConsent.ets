/**
 * PrivacyConsent.ets —— 隐私同意 / AI 生成标识 / AI 语音提示 的**唯一**落盘约定。
 *
 * 2026-12-17 从 1.0 商店版恢复进 2.0 开发主仓（docs/COMPLIANCE_RESTORE_2026-12-17.md）。
 * 恢复时按 2.0 做了两处适配：
 *   1. POLICY_VERSION 升到 '2'：2.0 隐私政策（v2.0）新增了长程记忆 / 状态 / 日记 /
 *      主动问候 / 联网模式等处理项，属于**实质变更**，1.0 的旧同意（内容 '1'）不能静默沿用；
 *   2. 常驻文案按 flavor 区分：local（商店版）沿用 1.0 原文「内容由本机模型输出」；
 *      cloud（联网版）的回复也可能来自云端模型，改称「内容由人工智能模型生成」。
 *
 * ## 为什么单独一个文件
 *
 * 这三件事都要「跨进程记住状态」，而状态只该有一种读写方式。以前这类标记散落在
 * 各页面里（onboarding_seen.txt 在 Onboarding 写、Index 读，dev_mode.txt 在
 * Live2DRuntime），每加一个标记就多一份 openSync/closeSync 的样板。
 * 现在统一收在这里：页面只管调 `PrivacyConsent.xxx()`，文件名/内容格式/版本号
 * 只在本地改一次，不会出现「一边写 1、一边读 true」那类对不上的问题。
 *
 * ## 三个文件（全在应用沙箱 filesDir）
 *
 * | 文件 | 内容 | 语义 |
 * |---|---|---|
 * | `privacy_agreed.txt` | 政策版本号，如 `3` | 存在且**版本匹配**才算已同意 |
 * | `ai_voice_notice.txt` | `1` | 首次 AI 语音提示已经播过 |
 * | `ai_voice_notice_enabled.txt` | `on` / `off` | 用户开关；**文件不存在 = 开** |
 *
 * 为什么用「文件不存在 = 开」而不是写默认值：上架后老用户升级时沙箱里没有这个文件，
 * 默认必须是开（合规要求语音提示默认开启），让文件缺席直接等价于开，少一次写入时机。
 *
 * ## 读盘失败一律 fail-closed 还是 fail-open
 *
 * - `isAgreed()`：读盘异常 → **false**（宁可再弹一次，也不能在没同意的情况下放行）；
 * - `isVoiceNoticeEnabled()`：读盘异常 → **true**（宁可多播一次提示，不能漏播）；
 * - `voiceNoticeDone()`：读盘异常 → **false**（同上，提示宁可重复也不省略）。
 *
 * 三条都朝「更合规」的方向失败，而不是朝「更省事」的方向。
 */
import { fileIo } from '@kit.CoreFileKit';
import { util } from '@kit.ArkTS';
import { BusinessError } from '@kit.BasicServicesKit';
import { InferenceMode } from './InferenceMode';

export class PrivacyConsent {
  /**
   * 当前隐私政策文案版本。
   *
   * 什么时候 +1：政策正文有**实质**变更（新增/减少收集项、改变处理方式、换处理者）时。
   * 2.0 的隐私政策是 v2.0（新增长程记忆 / 状态 / 日记 / 主动问候 / 联网模式说明），
   * 所以这里从 1.0 的 '1' 升到 '2' —— 1.0 用户升级后会重新看到同意闸门。
   * 2026-12-25 隐私政策 v2.1 / 用户协议 v2.1 改为如实描述 GitHub（cloud）版：
   * 声明 INTERNET、可选联网模式与联网工具的数据外发范围、内置 Live2D 运行时等，属实质变更，
   * 因此从 '2' 升到 '3'，已同意 v2.0 的用户升级后会重新看到同意闸门。
   * 只改错别字/排版不用动 —— 否则每次发版都弹一次，用户只会点「同意」不再读。
   * 版本号不匹配时 isAgreed() 返回 false，启动时重新弹窗（见 Index 的隐私闸门）。
   */
  static readonly POLICY_VERSION: string = '3';

  static readonly AGREED_FILE: string = 'privacy_agreed.txt';
  static readonly VOICE_NOTICE_FILE: string = 'ai_voice_notice.txt';
  static readonly VOICE_NOTICE_SWITCH: string = 'ai_voice_notice_enabled.txt';

  /**
   * 界面常驻的 AI 生成标识（50111-10 §7(6)），local / 商店版原文（1.0 沿用）。
   *
   * 硬要求：文字必须**同时**含「AI」+「生成」（或「人工智能」+「合成」）。
   * 放在这里而不是直接写死在 Index 的 Text 里，是为了让文档引用的文案和代码里的
   * 文案永远是同一句。
   */
  static readonly AI_LABEL: string = 'AI 生成 · 内容由本机模型输出，仅供参考';

  /**
   * 界面常驻的 AI 生成标识，cloud / 联网版：回复可能来自云端模型，
   * 不能再写「本机模型输出」（2.0 新增的云端回复同样要带标识）。
   */
  static readonly AI_LABEL_CLOUD: string = 'AI 生成 · 内容由人工智能模型生成，仅供参考';

  /** 当前 flavor 应显示的常驻 AI 标识（local 沿用 1.0 原文；cloud 用通用表述） */
  static aiLabel(): string {
    return InferenceMode.isCloudFlavor() ? PrivacyConsent.AI_LABEL_CLOUD : PrivacyConsent.AI_LABEL;
  }

  /** 首次语音提示：界面上同步显示的中文原句（合规要求的那一句） */
  static readonly AI_VOICE_TEXT: string = '以下内容由人工智能生成';

  /**
   * 首次语音提示：**真正送进 TTS 的句子**（日语卡 / 未知语言卡）。
   *
   * 为什么不是直接播上面那句中文：1.0 时的本机 TTS 是日语 VITS，配的 G2P 只有
   * 假名表 + 日语汉字读音词典，`toPhonemes()` 对**未收录汉字是直接跳过**的
   * （services/G2P.ets:266-272「未收录汉字：跳过（端侧无读音来源）」）。
   * 把「以下内容由人工智能生成」原样送进去 → 整句汉字全部被丢弃 → 音素为 0 →
   * speakTextInner 报「G2P 无有效音素」→ 实际**一声都不会出**，提示等于没播。
   *
   * 所以这里用假名写同一句意思（全假名 100% 能读出音）：
   *   これから ながれる ないよう は、エーアイ が せいせい した ものです。
   *   从现在起播放的内容，是由 AI 生成的。
   * 句子里同时有「エーアイ（AI）」和「せいせい（生成）」，满足 §7(3) 对音频标识
   * 「含人工智能/AI + 生成/合成」的要求。
   *
   * 2.0 起角色卡可以是中文（`cardLang === 'zh'`，中文 VITS + 中文 G2P），
   * 此时改用 `AI_VOICE_TEXT` 中文原句（`voiceSpokenFor()`）——中文 G2P 能正常读。
   */
  static readonly AI_VOICE_SPOKEN: string =
    'これからながれるないようは、エーアイがせいせいしたものです。';

  /**
   * 按当前卡的语言选首次语音提示的 TTS 文本。
   * zh → 中文原句（中文 VITS/G2P 可读）；ja / 空串 / 其他 → 日语假名同义句（1.0 行为）。
   */
  static voiceSpokenFor(cardLang: string): string {
    return cardLang === 'zh' ? PrivacyConsent.AI_VOICE_TEXT : PrivacyConsent.AI_VOICE_SPOKEN;
  }

  // ---- 隐私同意 ----

  /**
   * 是否已经同意过当前版本的隐私政策。
   *
   * 判断依据有三条，缺一不可：文件存在 / 内容非空 / 与 POLICY_VERSION 完全一致。
   * 只判断「文件存在」不够 —— 政策改版后旧版本号仍会让用户被静默放行，
   * 那正是「隐私政策更新后必须重新取得同意」要防的情况。
   */
  static isAgreed(filesDir: string): boolean {
    if (filesDir.length === 0) {
      return false;
    }
    const v: string = PrivacyConsent.readText(filesDir + '/' + PrivacyConsent.AGREED_FILE).trim();
    return v.length > 0 && v === PrivacyConsent.POLICY_VERSION;
  }

  /**
   * 记录同意（写当前版本号）。返回是否写盘成功。
   *
   * 调用方（Index 的隐私闸门）即使拿到 false 也应放行本次使用：
   * 拒绝放行会让用户永久卡在同意页（写不进去就永远进不去），
   * 代价只是下次冷启动再弹一次 —— 这是可接受的降级。
   */
  static agree(filesDir: string): boolean {
    if (filesDir.length === 0) {
      return false;
    }
    return PrivacyConsent.writeText(filesDir + '/' + PrivacyConsent.AGREED_FILE,
      PrivacyConsent.POLICY_VERSION);
  }

  // ---- AI 语音提示（首次播放，可关闭） ----

  /** 首次语音提示是否已经播过（播过就不再播） */
  static voiceNoticeDone(filesDir: string): boolean {
    if (filesDir.length === 0) {
      return false;
    }
    return PrivacyConsent.readText(filesDir + '/' + PrivacyConsent.VOICE_NOTICE_FILE).trim() === '1';
  }

  /** 记「已播过」。写入失败不影响本次播放，只是下次会再播一遍（可接受）。 */
  static markVoiceNoticeDone(filesDir: string): boolean {
    if (filesDir.length === 0) {
      return false;
    }
    return PrivacyConsent.writeText(filesDir + '/' + PrivacyConsent.VOICE_NOTICE_FILE, '1');
  }

  /**
   * 语音提示开关。**文件不存在 = 开**（默认开是合规要求，见文件头）。
   *
   * 只有明确写了 `off` 才算关：这样「用户从没进过设置页」和「文件被误删」
   * 都会回到默认开，而不是悄悄关掉。
   */
  static isVoiceNoticeEnabled(filesDir: string): boolean {
    if (filesDir.length === 0) {
      return true;
    }
    const v: string = PrivacyConsent.readText(filesDir + '/' + PrivacyConsent.VOICE_NOTICE_SWITCH)
      .trim().toLowerCase();
    return v !== 'off';
  }

  /** 写开关（`on` / `off`）。返回是否写盘成功。 */
  static setVoiceNoticeEnabled(filesDir: string, on: boolean): boolean {
    if (filesDir.length === 0) {
      return false;
    }
    return PrivacyConsent.writeText(filesDir + '/' + PrivacyConsent.VOICE_NOTICE_SWITCH,
      on ? 'on' : 'off');
  }

  // ---- 底层读写（只在本文件内用） ----

  /**
   * 读一个小文本文件；不存在/读失败一律返回空串。
   *
   * 只用来读我们自己写的几字节标记文件，所以整读进内存没有问题
   * （不要拿它读模型/卡片那种大小不可控的文件）。
   */
  private static readText(path: string): string {
    try {
      if (!fileIo.accessSync(path)) {
        return '';
      }
      const st = fileIo.statSync(path);
      if (st.size <= 0) {
        return '';
      }
      const buf = new ArrayBuffer(st.size);
      const f = fileIo.openSync(path, fileIo.OpenMode.READ_ONLY);
      let n: number = 0;
      try {
        n = fileIo.readSync(f.fd, buf);
      } finally {
        fileIo.closeSync(f);
      }
      if (n <= 0) {
        return '';
      }
      return util.TextDecoder.create('utf-8').decodeToString(new Uint8Array(buf).subarray(0, n));
    } catch (e) {
      const err = e as BusinessError;
      console.error('[privacy] read ' + path + ' failed: ' + err.message);
      return '';
    }
  }

  /** 覆盖写一个小文本文件；返回是否成功。 */
  private static writeText(path: string, text: string): boolean {
    try {
      const f = fileIo.openSync(path,
        fileIo.OpenMode.READ_WRITE | fileIo.OpenMode.CREATE | fileIo.OpenMode.TRUNC);
      try {
        fileIo.writeSync(f.fd, text);
      } finally {
        fileIo.closeSync(f);
      }
      return true;
    } catch (e) {
      const err = e as BusinessError;
      console.error('[privacy] write ' + path + ' failed: ' + err.message);
      return false;
    }
  }
}
