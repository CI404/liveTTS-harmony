import { resourceManager } from '@kit.LocalizationKit';

/**
 * 预置铃声文件 → 代理提醒的 `customRingUri`。
 *
 * 为什么必须有这个函数：
 *  1. `customRingUri` 官方约束只能指向 **resources/rawfile** 里的文件（沙箱 wav 不行）；
 *  2. 系统侧 publish/update 时**不会**友好地校验文件是否存在 —— 文件缺失时是
 *     「静默不响」或一条语焉不详的失败码，两种都很难从界面现象倒推；
 *  3. 本版（上架版）不内置角色，`ring_morning/evening/custom.wav` 已从包里删除，
 *     所以三个槽位必须**回退系统提示音**而不是继续指向不存在的文件。
 *
 * 行为：
 *   - 文件真实存在 → 返回文件名（保持「用角色语音当铃声」的能力，以后把 wav 放回 rawfile 即可恢复）；
 *   - 文件不存在 / 没拿到 resourceManager → 返回 undefined = 回退系统提示音（官方行为）。
 *
 * `resourceManager.getRawFileContentSync` 对不存在的文件会抛 BusinessError（9001005），
 * 所以这里必须 try/catch —— 这是本函数存在的核心，别“简化”成直接返回文件名。
 */
export function rawRingUri(rm: resourceManager.ResourceManager | null, name: string): string | undefined {
  if (rm === null || name.length === 0) {
    return undefined;
  }
  try {
    // 只用于探存在性；文件最大 120 KB，读一次的开销可以忽略（发布提醒是低频操作）
    rm.getRawFileContentSync(name);
    return name;
  } catch (e) {
    return undefined;
  }
}
