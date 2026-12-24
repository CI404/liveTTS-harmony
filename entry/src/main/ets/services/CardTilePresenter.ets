import { CardInfo, AvatarBinding, CardManager } from './CardManager';
import { AppColors } from '../theme/AppTheme';

/** 卡片头像的「底 + 字」两色，由名字稳定散列得到 */
export interface CardTint {
  bg: string;
  fg: string;
}

/** 仅展示数据进入响应式列表。点击时按 id 读取最新的完整卡片。 */
export interface CardTileData {
  id: string;
  name: string;
  subtitle: string;
  fromRoot: boolean;
  active: boolean;
  tint: CardTint;
  initials: string;
  capability: string;
  capabilityColor: string;
  appearance: string;
  appearanceColor: string;
  key: string;
}

/** 将本轮卡片和模型快照投影为列表行，不保留角色文本、文件路径或绑定副本。 */
export class CardTilePresenter {
  static rows(cards: Map<string, CardInfo>, activeId: string, names: Map<string, string>,
    mgr: CardManager): CardTileData[] {
    const rows: CardTileData[] = [];
    cards.forEach((c: CardInfo) => {
      const embedded: boolean = c.isPmx() || c.live2d.length > 0;
      const binding: AvatarBinding | null = embedded ? null : mgr.getAvatarBinding(c.id);
      const hasAppearance: boolean = embedded || binding !== null;
      const row: CardTileData = {
        id: c.id, name: c.name, subtitle: c.subtitle, fromRoot: c.fromRoot,
        active: c.id === activeId, tint: CardTilePresenter.tintOf(c.name),
        initials: CardTilePresenter.initialsOf(c.name),
        capability: c.ok ? CardTilePresenter.capabilityLine(c, binding !== null) : c.detail,
        capabilityColor: !c.ok || !hasAppearance || c.vitsDir.length === 0 ? AppColors.warn : AppColors.textDim,
        appearance: CardTilePresenter.appearanceLine(c, binding, names),
        appearanceColor: hasAppearance ? AppColors.textSub : AppColors.warn, key: ''
      };
      // 同一 id 的内容、绑定或状态改变时才重建行。事件处理器另按 id 取最新卡片。
      row.key = JSON.stringify([row.id, row.name, row.subtitle, row.fromRoot ? '1' : '0',
        row.active ? '1' : '0', row.capability, row.capabilityColor, row.appearance, row.appearanceColor]);
      rows.push(row);
    });
    return rows;
  }

  /**
   * 卡片头像里的字：中日文取 1 个字，拉丁字母/数字取 2 个（HK416 → HK）。
   * 46vp 的方块里塞多了会挤，取 2 个是上限。
   */
  private static initialsOf(name: string): string {
    if (name.length === 0) {
      return '?';
    }
    const first: string = name.charAt(0);
    if (/[0-9A-Za-z]/.test(first) && name.length > 1) {
      return name.slice(0, 2).toUpperCase();
    }
    return first;
  }

  /**
   * 头像配色：按名字稳定散列到 3 套（主色 / 金色 / 深青）。
   *
   * 为什么必须稳定：色块是「这张卡」的身份锚点，同一张卡每次进来都得同一个颜色，
   * 否则图鉴感就变成了随机噪声。散列只影响显示，不落盘、不参与任何判断。
   */
  private static tintOf(name: string): CardTint {
    let h: number = 0;
    for (let i = 0; i < name.length; i++) {
      h = (h * 31 + name.charCodeAt(i)) % 9973;
    }
    const out: CardTint = { bg: AppColors.accentDeep, fg: AppColors.accent };
    if (h % 3 === 0) {
      out.bg = AppColors.tintAccent;
      out.fg = AppColors.accent;
    } else if (h % 3 === 1) {
      out.bg = AppColors.tintGold;
      out.fg = AppColors.gold;
    }
    return out;
  }

  /**
   * 能力标签行（不再复用 `c.detail`）。
   *
   * 为什么不直接用 detail：CardManager.summaryOf 里带着「公共目录」，
   * 而来源已经用独立角标显示了 —— 一行里出现两次同样的信息，就是视觉噪音。
   *
   * 2026-12-12：`'builtin'`（内置外观/语音）已随内置资产下线，标签改成
   * 「有自带 / 没自带」两态 —— 没有自带外观时画布是空的，必须让用户看出来。
   */
  private static capabilityLine(c: CardInfo, bound: boolean): string {
    const parts: string[] = [];
    if (c.isPmx()) {
      // PMX/MMD：3D 模型 + 动作，和 Live2D 不是一类，标签要能一眼分开
      parts.push(c.animMotion.length > 0 ? 'PMX 3D 外观 · 带动作' : 'PMX 3D 外观');
    } else {
      parts.push(c.live2d.length > 0 ? '自定义外观' : (bound ? '外部外观' : '无自带外观'));
    }
    if (c.vitsDir.length > 0) {
      parts.push('自带语音');
    } else {
      // 没有自带语音时必须说清楚：否则用户会以为听到的是卡自己的声音
      parts.push('无自带语音');
    }
    if (c.personaText.length > 0) {
      parts.push('自定义人格');
    }
    if (c.linesFile.length > 0) {
      parts.push('专属台词');
    } else {
      // 没有台词库时明确告知：长按仍走 LLM 生成；只有 LLM 失败才用内置通用短句兜底
      parts.push('无自带台词（长按走 LLM，失败兜底内置短句）');
    }
    return parts.join(' · ');
  }

  /**
   * 卡片上的「外观」一行：
   *   PMX → 3D 模型（卡内）；内嵌 live2d → Live2D（卡内）；
   *   有绑定 → 模型名（未确认的自动匹配标注「待确认」）；
   *   无绑定无 3D → 「未绑定外观」（点这行打开绑定面板，不崩）。
   */
  private static appearanceLine(c: CardInfo, b: AvatarBinding | null, names: Map<string, string>): string {
    if (c.isPmx()) {
      return '外观：3D 模型（卡内）';
    }
    if (c.live2d.length > 0) {
      return '外观：Live2D（卡内）';
    }
    if (b !== null) {
      const nm: string = names.get(b.modelId) ?? b.modelId;
      if (b.source !== 'user' && !b.confirmed) {
        return '外观：' + nm + '（待确认，点此绑定）';
      }
      return '外观：' + nm;
    }
    if (c.hasLive2dHint()) {
      return '未绑定外观 · 有 Live2D 线索（点此绑定）';
    }
    return '未绑定外观 · 点此选择 Live2D 模型';
  }
}
