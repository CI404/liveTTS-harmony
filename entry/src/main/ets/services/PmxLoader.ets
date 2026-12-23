import { fileIo } from '@kit.CoreFileKit';
import { util } from '@kit.ArkTS';
import { CardInfo } from './CardManager';

/**
 * PMX/MMD 资源加载器 —— Live2DLoader 的 3D 版本。
 *
 * 目标：把「卡目录里的一个 .pmx + 贴图 + 可选 VMD」变成可以直接注入 engine-host.html
 * 的形态。和 Live2DLoader 一样，**全部内联成 base64/data URL**：
 *
 *   - PMX 二进制 → base64（Web 侧 atob 解回 Uint8Array 交给 PmxAdapter.load）
 *   - 贴图       → data:image/png;base64,…（Web 侧 new Image() 解码，不需要任何网络请求）
 *   - VMD 动作   → base64（Web 侧解回字节交给 VmdPlayer）
 *
 * 为什么不让 Web 层直接 fetch 卡目录：
 *   卡片在应用沙箱里，ArkWeb 没有它的访问权限（`file://` 会被拦、`resource://rawfile`
 *   只认包内资源）。Live2D 已经验证过「端侧内联 + data URL」这条路，PMX 复用同一套思路。
 *
 * 为什么贴图要「按扩展名扫一遍」而不是只读 PMX 里声明的路径：
 *   PMX 里的贴图路径是**相对 PMX 所在目录**的（可能带 `tex\`、`sph/`、甚至中文/日文名），
 *   在 ArkTS 里为它写一个完整的 PMX 解析器（只为拿 40 个字符串）不值得 ——
 *   直接把卡内所有图片都打进去，由宿主页按「卡根相对 / PMX 目录相对 / 文件名」三种 key
 *   去匹配（见 engine-host.html 的 textureKeys）。代价是可能多传几张没用的图，
 *   收益是**中文/日文/子目录/反斜杠路径一律不用特殊处理**。
 *
 * 容量纪律（手机内存很紧，宁可少传也不能把主线程憋死）：
 *   - 单张贴图 ≤ 24MB、全卡 ≤ 96MB、最多 64 张、目录深度 ≤ 6；
 *   - 超限的图片记进 skipped（写 diag 日志），PMX 对应材质会降级成纯色，不整卡失败。
 */
export class PmxTexture {
  /** 相对卡根目录的路径（统一 `/` 分隔；宿主页据此生成匹配 key） */
  rel: string = '';
  /** 完整 data URL（image/png;base64,…） */
  dataUrl: string = '';
  /** 原始字节数（日志用） */
  bytes: number = 0;
}

/** 一张 PMX 卡注入 Web 层所需的全部数据 */
export class PmxPayload {
  /** PMX 二进制（base64） */
  pmxB64: string = '';
  /** 一次性动作 VMD（base64；空串 = 卡里没声明） */
  motionB64: string = '';
  /** 循环动作 VMD（base64；空串 = 卡里没声明） */
  idleB64: string = '';
  /**
   * v3 烘焙文件原文（JSON 文本；空串 = 卡里没有 / 读取失败 → 引擎回退运行时推断）：
   *   rig.json / expressions.json / materials.json / idle.json（+ report.json 只用于诊断）
   */
  bakedRig: string = '';
  bakedExpressions: string = '';
  bakedMaterials: string = '';
  bakedIdle: string = '';
  bakedReport: string = '';
  /** manifest anim.expressionsMap：语义组 → morph 名（显式配置，随 loadModel 交给宿主页） */
  expressionsMap: Record<string, string> = {};
  /** manifest anim.hide：材质名子串隐藏（显式配置；**不从 materials.json 自动抄**） */
  hide: string[] = [];
  /** PMX 所在目录（相对卡根，末尾不带 `/`；空串 = 卡根） */
  baseDir: string = '';
  /** PMX 相对卡根的路径（日志用） */
  modelPath: string = '';
  /** 动作相对卡根的路径（日志用） */
  motionPath: string = '';
  idlePath: string = '';
  textures: PmxTexture[] = [];
  /** PMX + 贴图 + 动作的原始字节合计 */
  totalBytes: number = 0;
  /** 被容量上限跳过的文件（写日志用） */
  skipped: string[] = [];

  /** 一行摘要（写 diag.log，别把 base64 打进去） */
  summary(): string {
    const mb: number = Math.round(this.totalBytes / 1048576 * 10) / 10;
    const baked: string[] = [];
    if (this.bakedRig.length > 0) {
      baked.push('rig');
    }
    if (this.bakedExpressions.length > 0) {
      baked.push('expressions');
    }
    if (this.bakedMaterials.length > 0) {
      baked.push('materials');
    }
    if (this.bakedIdle.length > 0) {
      baked.push('idle');
    }
    if (this.bakedReport.length > 0) {
      baked.push('report');
    }
    return 'pmx=' + this.modelPath + ' size=' + mb + 'MB tex=' + this.textures.length
      + ' motion=' + (this.motionB64.length > 0 ? this.motionPath : '-')
      + ' idle=' + (this.idleB64.length > 0 ? this.idlePath : '-')
      + (baked.length > 0 ? ' baked=' + baked.join('/') : '')
      + (this.skipped.length > 0 ? ' skipped=' + this.skipped.length : '');
  }
}

/** 目录遍历时往下传的状态（ArkTS 没有闭包外的可变捕获习惯，显式传对象） */
class CollectState {
  total: number = 0;
  count: number = 0;
  skipped: string[] = [];
}

export class PmxLoader {
  /** 单张贴图上限 */
  static readonly MAX_TEXTURE_BYTES: number = 24 * 1024 * 1024;
  /** 全部贴图上限（base64 会再涨 ~1.33 倍，注入字符串别超过 ~128MB） */
  static readonly MAX_TOTAL_TEXTURE_BYTES: number = 96 * 1024 * 1024;
  /** 贴图张数上限 */
  static readonly MAX_TEXTURES: number = 64;
  /** 目录递归深度上限 */
  static readonly MAX_DEPTH: number = 6;
  /** 单个烘焙 JSON 文本上限（正常 rig/expressions/materials/idle/report 都 < 100KB） */
  static readonly MAX_BAKED_BYTES: number = 2 * 1024 * 1024;

  /**
   * 卡 → 注入载荷。
   *
   * @param card 卡信息（必须带 animModel；沙箱卡）
   */
  static build(card: CardInfo): PmxPayload {
    const out: PmxPayload = new PmxPayload();
    const model: string = card.animModel;
    if (model.length === 0) {
      throw new Error('这张卡没有 PMX 模型入口（anim.model 为空）');
    }
    const root: string = card.rootPrefix;
    if (root.length === 0 || !root.startsWith('/')) {
      // 内置卡已移除；PMX 卡只可能来自沙箱（导入/推包）
      throw new Error('PMX 卡必须是沙箱卡（rootPrefix 为空或不是绝对路径）');
    }
    out.modelPath = model;
    out.baseDir = PmxLoader.dirOf(model);
    const pmxPath: string = root + model;
    if (!fileIo.accessSync(pmxPath)) {
      throw new Error('PMX 文件不存在：' + model);
    }
    out.pmxB64 = PmxLoader.base64OfFile(pmxPath);
    out.totalBytes += fileIo.statSync(pmxPath).size;

    if (card.animMotion.length > 0) {
      const p: string = root + card.animMotion;
      if (!fileIo.accessSync(p)) {
        throw new Error('动作文件不存在：' + card.animMotion);
      }
      out.motionPath = card.animMotion;
      out.motionB64 = PmxLoader.base64OfFile(p);
      out.totalBytes += fileIo.statSync(p).size;
    }
    if (card.animIdle.length > 0) {
      const p: string = root + card.animIdle;
      if (!fileIo.accessSync(p)) {
        throw new Error('循环动作文件不存在：' + card.animIdle);
      }
      out.idlePath = card.animIdle;
      out.idleB64 = PmxLoader.base64OfFile(p);
      out.totalBytes += fileIo.statSync(p).size;
    }

    // v3 烘焙文件（PACKER_HANDOFF §3–§6）：读成 JSON 文本随 PMX 数据一起注入宿主页。
    // manifest 校验已保证声明的文件存在；这里再兜一次（card.json 可能被手改 / 文件被删）。
    out.bakedRig = PmxLoader.readOptionalText(root, card.animRig, out.skipped);
    out.bakedExpressions = PmxLoader.readOptionalText(root, card.animExpressions, out.skipped);
    out.bakedMaterials = PmxLoader.readOptionalText(root, card.animMaterials, out.skipped);
    out.bakedIdle = PmxLoader.readOptionalText(root, card.animIdleBaked, out.skipped);
    // report.json 不在 manifest 字段里（卡 v3 约定放卡根）；有就读，只用于诊断
    // （老 PMX 卡没有 report.json 是正常的，不记 skipped；否则每张老卡都会多一条噪声）
    if (fileIo.accessSync(root + 'report.json')) {
      out.bakedReport = PmxLoader.readOptionalText(root, 'report.json', out.skipped);
    }
    // manifest 的显式配置（现在就生效）：语义组映射 / 材质隐藏子串
    out.expressionsMap = card.animExpressionsMap;
    out.hide = card.animHide;

    // 贴图：扫整张卡（见类注释：不解析 PMX，路径匹配交给宿主页）
    const st: CollectState = new CollectState();
    PmxLoader.collectImages(root, '', out.textures, st, 0);
    out.totalBytes += st.total;
    out.skipped = st.skipped;
    return out;
  }

  /** 目录路径：`a/b/c.png` → `a/b`；没有斜杠 → 空串 */
  private static dirOf(rel: string): string {
    const s: string = rel.split('\\').join('/');
    const i: number = s.lastIndexOf('/');
    return i >= 0 ? s.substring(0, i) : '';
  }

  /** 扩展名 → MIME；只收 WebView 一定能解码的格式（tga/dds 交给材质降级） */
  private static mimeOf(name: string): string {
    const lower: string = name.toLowerCase();
    if (lower.endsWith('.png')) {
      return 'image/png';
    }
    if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) {
      return 'image/jpeg';
    }
    if (lower.endsWith('.bmp')) {
      return 'image/bmp';
    }
    if (lower.endsWith('.webp')) {
      return 'image/webp';
    }
    return '';
  }

  /** 读文件 → base64（util.Base64Helper 是端侧最快的实现） */
  private static base64OfFile(path: string): string {
    const st = fileIo.statSync(path);
    const f = fileIo.openSync(path, fileIo.OpenMode.READ_ONLY);
    const buf = new ArrayBuffer(st.size);
    try {
      fileIo.readSync(f.fd, buf);
    } finally {
      fileIo.closeSync(f);
    }
    return new util.Base64Helper().encodeToStringSync(new Uint8Array(buf));
  }

  /** 读可选文本文件：缺失 / 空 / 超限 / 读失败都返回空串并记进 skipped（不中断整卡加载） */
  private static readOptionalText(root: string, rel: string, skipped: string[]): string {
    if (rel.length === 0) {
      return '';
    }
    const p: string = root + rel;
    let size: number = 0;
    try {
      size = fileIo.statSync(p).size;
    } catch (e) {
      skipped.push(rel + '(缺失)');
      return '';
    }
    if (size <= 0) {
      skipped.push(rel + '(空)');
      return '';
    }
    if (size > PmxLoader.MAX_BAKED_BYTES) {
      skipped.push(rel + '(超过' + PmxLoader.MAX_BAKED_BYTES + 'B)');
      return '';
    }
    try {
      // 有些打包器/编辑器会写 UTF-8 BOM；JSON.parse 不接受 BOM，读进来先去
      return fileIo.readTextSync(p).replace(/^\uFEFF/, '');
    } catch (e2) {
      skipped.push(rel + '(读取失败)');
      return '';
    }
  }

  /** 读文件 → data URL（贴图） */
  private static dataUrlOfFile(path: string, rel: string): string {
    const mime: string = PmxLoader.mimeOf(rel);
    if (mime.length === 0) {
      return '';
    }
    return 'data:' + mime + ';base64,' + PmxLoader.base64OfFile(path);
  }

  /**
   * 递归收集图片。
   *
   * @param dir       当前绝对目录（含末尾无 `/`）
   * @param relPrefix 相对卡根的前缀（如 `pmx/tex/`，末尾带 `/`；卡根是空串）
   */
  private static collectImages(dir: string, relPrefix: string, out: PmxTexture[],
    st: CollectState, depth: number): void {
    if (depth > PmxLoader.MAX_DEPTH || out.length >= PmxLoader.MAX_TEXTURES) {
      return;
    }
    let names: string[] = [];
    try {
      names = fileIo.listFileSync(dir);
    } catch (e) {
      return;
    }
    // 排序保证每次打包的 key 顺序稳定（真机日志可对比）
    names.sort();
    for (let i = 0; i < names.length; i++) {
      if (out.length >= PmxLoader.MAX_TEXTURES) {
        st.skipped.push(relPrefix + '(目录项超出上限)');
        return;
      }
      const name: string = names[i];
      if (name.startsWith('.')) {
        continue;
      }
      const abs: string = dir + '/' + name;
      const rel: string = relPrefix + name;
      let isDir: boolean = false;
      let size: number = 0;
      try {
        const s = fileIo.statSync(abs);
        isDir = s.isDirectory();
        size = s.size;
      } catch (e) {
        continue;
      }
      if (isDir) {
        PmxLoader.collectImages(abs, rel + '/', out, st, depth + 1);
        continue;
      }
      if (PmxLoader.mimeOf(name).length === 0) {
        continue;
      }
      if (size <= 0 || size > PmxLoader.MAX_TEXTURE_BYTES) {
        st.skipped.push(rel + '(' + size + 'B)');
        continue;
      }
      if (st.total + size > PmxLoader.MAX_TOTAL_TEXTURE_BYTES) {
        st.skipped.push(rel + '(总量超限)');
        continue;
      }
      let url: string = '';
      try {
        url = PmxLoader.dataUrlOfFile(abs, rel);
      } catch (e) {
        st.skipped.push(rel + '(读取失败)');
        continue;
      }
      if (url.length === 0) {
        continue;
      }
      const t: PmxTexture = new PmxTexture();
      t.rel = rel;
      t.dataUrl = url;
      t.bytes = size;
      out.push(t);
      st.total += size;
      st.count++;
    }
  }
}
