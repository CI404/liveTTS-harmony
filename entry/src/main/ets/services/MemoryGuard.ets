import { fileIo } from '@kit.CoreFileKit';
import { util } from '@kit.ArkTS';
import { thermal } from '@kit.BasicServicesKit';

/** /proc/meminfo 里我们关心的几个量（单位 MB；读不到时为 -1） */
export interface MemorySnapshot {
  totalMB: number;
  availableMB: number;
  freeMB: number;
  swapTotalMB: number;
  swapFreeMB: number;
}

/**
 * 系统内存 / 热等级「观察」工具。
 *
 * 决策记录（用户 2026-12-17）：
 *  - 温控：「直接不要温控算了，撞系统墙系统自己会降频」—— App 层不再因
 *    @ohos.thermal 等级阻止 warmup、拒绝新生成、压缩 maxTokens 或强制 stop，
 *    交给系统热管理自行降频；系统热等级只写进 diag 供观察。
 *  - 内存：「内存门控有点影响体验了」—— App 层不再因 MemAvailable/SwapFree
 *    拒绝加载模型、跳过 warmup、阻止生成或限制其它功能，交给系统 LMK/OOM 回收；
 *    内存数值只写进 diag 供观察。
 *
 * 历史（2026-12-14 曾启用，现已撤销，仅供追溯）：加载 <2048MB 不加载、warmup <768MB
 * 跳过、生成 <640MB 拒绝、SwapFree 512/256/192MB 阈值、换模型按内存提前释放旧 context；
 * 温控 COOL(0)…ESCAPE(7) 八档里 OVERHEATED(4)+ 跳 warmup/拒新生成、WARNING(5)+ 强停、
 * HOT(3) 把单次 maxTokens 从 30 压到 24。详见 docs/THERMAL_POLICY_REVOKED_2026-12-17.md。
 *
 * 保留：
 *  - MemoryGuard.read()：读 /proc/meminfo 快照（只读只记，不参与任何决策）。
 *  - thermalLevel() / thermalName() / thermalTag()：读系统热档并格式化（只读只记）。
 *  - summary()：把 `mem avail=.. free=.. swapFree=../.. thermal=HOT(3)` 写进 diag。
 *  - 以下 *BlockReason() / can*() / thermal*() 门控 API 均为**恒放行空壳**，
 *    保留签名兼容旧调用点（CloudLlmEngine.ets 本轮按约束未动，仍调用它们）：
 *    block 一律返回 ''，can 一律 true，maxTokens 一律原样返回 baseTokens。
 *    行为上等于没有热/内存门控。
 *  - 读不到 /proc/meminfo 或 thermal.getLevel() 抛错时返回 -1 / '?'，不影响功能。
 */
export class MemoryGuard {
  /**
   * thermal.ThermalLevel 的数值（**以 DevEco SDK d.ts 为准**，2026-12-14 核对）：
   *   COOL=0, NORMAL=1, WARM=2, HOT=3, OVERHEATED=4, WARNING=5, EMERGENCY=6, ESCAPE=7。
   * SDK 文件：`sdk/default/openharmony/ets/api/@ohos.thermal.d.ts`（js/api 同名文件一致）。
   * 真机 diag 也验证过映射：WARM 打印 `(2)`、HOT 打印 `(3)`。
   * 2026-12-17 起这些常量**只用于 diag 档位名/观测**，不再参与任何闸门判断。
   */
  static readonly THERMAL_COOL: number = 0;
  static readonly THERMAL_NORMAL: number = 1;
  static readonly THERMAL_WARM: number = 2;
  static readonly THERMAL_HOT: number = 3;
  static readonly THERMAL_OVERHEATED: number = 4;
  static readonly THERMAL_WARNING: number = 5;
  static readonly THERMAL_EMERGENCY: number = 6;
  static readonly THERMAL_ESCAPE: number = 7;
  /**
   * 兼容常量：CloudLlmEngine.ets（本轮约束不改 CloudLlm*）里不可达的 thermalMessage
   * 仍引用它。MemoryGuard 自身不再用它做任何判定，仅保留以免编译失败。
   */
  static readonly THERMAL_FORCE_STOP: number = 5;

  private static readonly MEMINFO_PATH: string = '/proc/meminfo';

  /** 读一次 /proc/meminfo；失败返回全 -1（只读观测） */
  static read(): MemorySnapshot {
    const snap: MemorySnapshot = {
      totalMB: -1, availableMB: -1, freeMB: -1, swapTotalMB: -1, swapFreeMB: -1
    };
    let fd: number = -1;
    try {
      fd = fileIo.openSync(MemoryGuard.MEMINFO_PATH, fileIo.OpenMode.READ_ONLY).fd;
      const buf: ArrayBuffer = new ArrayBuffer(8192);
      const n: number = fileIo.readSync(fd, buf);
      if (n <= 0) {
        return snap;
      }
      const text: string = util.TextDecoder.create('utf-8')
        .decodeToString(new Uint8Array(buf, 0, n));
      const lines: string[] = text.split('\n');
      for (let i = 0; i < lines.length; i++) {
        const ln: string = lines[i];
        if (ln.startsWith('MemTotal:')) {
          snap.totalMB = MemoryGuard.kbToMb(ln);
        } else if (ln.startsWith('MemAvailable:')) {
          snap.availableMB = MemoryGuard.kbToMb(ln);
        } else if (ln.startsWith('MemFree:')) {
          snap.freeMB = MemoryGuard.kbToMb(ln);
        } else if (ln.startsWith('SwapTotal:')) {
          snap.swapTotalMB = MemoryGuard.kbToMb(ln);
        } else if (ln.startsWith('SwapFree:')) {
          snap.swapFreeMB = MemoryGuard.kbToMb(ln);
        }
      }
    } catch (e) {
      /* 读不到就保持 -1，调用方只记 '?'，不阻断 */
    } finally {
      if (fd >= 0) {
        try {
          fileIo.closeSync(fd);
        } catch (e) { /* 忽略 */ }
      }
    }
    return snap;
  }

  /** 从 "MemAvailable:   3593216 kB" 取 kB → MB */
  private static kbToMb(line: string): number {
    const m: RegExpMatchArray | null = line.match(/(\d+)\s*kB/);
    if (m === null) {
      return -1;
    }
    return Math.floor(parseInt(m[1], 10) / 1024);
  }

  // ---------- 以下门控 API 均为恒放行空壳（2026-12-17 用户决定撤销热/内存门控） ----------

  /** 恒放行（原内存加载门控，已撤）；空串 = 允许 */
  static llmLoadBlockReason(snap: MemorySnapshot): string {
    return '';
  }

  static canLoadLLM(snap: MemorySnapshot): boolean {
    return true;
  }

  /** 恒放行（原 warmup 内存门控，已撤）；空串 = 允许 */
  static warmupBlockReason(snap: MemorySnapshot): string {
    return '';
  }

  static canWarmup(snap: MemorySnapshot): boolean {
    return true;
  }

  /** 恒放行（原生成内存门控，已撤）；空串 = 允许 */
  static generateBlockReason(snap: MemorySnapshot): string {
    return '';
  }

  static canGenerate(snap: MemorySnapshot): boolean {
    return true;
  }

  /** 恒允许重叠加载（原「内存不够先释放旧模型」门控，已撤）：换模型始终先保留旧实例直到新加载成功 */
  static canOverlapModels(snap: MemorySnapshot, modelBytes: number): boolean {
    return true;
  }

  /** 系统温控档位（@ohos.thermal）；取不到返回 -1（只读观察，不参与决策） */
  static thermalLevel(): number {
    try {
      return thermal.getLevel() as number;
    } catch (e) {
      return -1;
    }
  }

  static thermalName(level: number): string {
    switch (level) {
      case 0: return 'COOL';
      case 1: return 'NORMAL';
      case 2: return 'WARM';
      case 3: return 'HOT';
      case 4: return 'OVERHEATED';
      case 5: return 'WARNING';
      case 6: return 'EMERGENCY';
      case 7: return 'ESCAPE';
      default: return '?';
    }
  }

  /** diag 用的热档标签，如 `HOT(3)`；取不到（-1）为 `?` */
  static thermalTag(level: number): string {
    return level < 0 ? '?' : MemoryGuard.thermalName(level) + '(' + level + ')';
  }

  /** 恒放行空壳（原 warmup 温控闸门，已撤）：任意热等级返回 '' */
  static thermalWarmupBlockReason(level: number): string {
    return '';
  }

  /** 恒放行空壳（原新生成温控闸门，已撤）：任意热等级返回 '' */
  static thermalGenerateBlockReason(level: number): string {
    return '';
  }

  /** 恒放行空壳（原进行中生成强制停止闸门，已撤）：任意热等级返回 '' */
  static thermalForceStopReason(level: number): string {
    return '';
  }

  /** 恒不压 token 上限（原 HOT(3) 30→24 已撤）：原样返回 baseTokens */
  static thermalMaxTokens(level: number, baseTokens: number): number {
    return baseTokens;
  }

  /**
   * diag 观察摘要（只记录，不参与决策）：
   *   `mem avail=..MB free=..MB swapFree=..MB/..MB thermal=HOT(3)`
   * 取不到的项显示 `?`。
   */
  static summary(snap: MemorySnapshot): string {
    const fmt = (v: number): string => v < 0 ? '?' : `${v}MB`;
    const t: number = MemoryGuard.thermalLevel();
    return `mem avail=${fmt(snap.availableMB)} free=${fmt(snap.freeMB)}`
      + ` swapFree=${fmt(snap.swapFreeMB)}/${fmt(snap.swapTotalMB)}`
      + ` thermal=${MemoryGuard.thermalTag(t)}`;
  }
}
