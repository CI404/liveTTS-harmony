import { fileIo } from '@kit.CoreFileKit';
import { BusinessError } from '@kit.BasicServicesKit';
import { cryptoFramework } from '@kit.CryptoArchitectureKit';
import { util } from '@kit.ArkTS';
import { CardManager, CardInfo, AvatarBinding, ResourceDir } from './CardManager';
import { AppPaths } from './AppPaths';

/**
 * Live2D 模型库（v3 / PACKER_HANDOFF.md §12）。
 *
 * 数据位置都在资源目录 `Download/com.livetts.app/` 下（URI 或真实路径都支持）：
 *   live2d/<modelId>/*.model3.json   用户自导入的模型（每个模型一个子目录）
 *   live2d/<modelId>/forCard.txt     可选：内容 = 角色卡 id（显式绑定线索）
 *   live2d/models.json               App 扫描后生成的模型清单（等价 §12.3；可删，自动重建）
 *   live2d/bindings.json             打包器/用户写的绑定表（§12.5；合并进 index.avatarBinding）
 *
 * 与卡的关系：
 *   - 卡 v3 只带 `contents.live2dHint`（names / motionGroups / paramSig / textureCount /
 *     preferredModelId，仅元信息）；Live2D 模型**不随卡分发**。
 *   - 匹配优先级（§12.4，简化实现但保留优先级与 confidence 标注）：
 *       显式（forCard.txt / 目录名 == 卡 id）
 *       > 打包器推荐 preferredModelId
 *       > 参数指纹 paramSig 相等
 *       > 名字（NFKC + 小写 + 去分隔符；相等/前缀 → high，仅包含 → medium）
 *       > 动作组交集 ≥ 0.6
 *       > 贴图数相同（仅弱佐证）
 *   - 只有 high 且明显领先的候选才会被自动写成 source='auto' 的绑定（待用户确认）；
 *     low / 多个并列候选不自动绑定，只作候选展示。用户选择（source='user'）永远优先。
 *   - 指纹 Jaccard 一项在 App 侧简化：`live2dHint` 不带完整参数表，只有 paramSig；
 *     App 扫描时用 `*.cdi3.json` 的 Parameters 生成 `sha1:` 签名（排序后逗号拼接）。
 *
 * ⚠️ 来源：_tools/verify-card-v3.mjs 里有本文件匹配/合并规则的夹具镜像，改规则请同步闸门。
 */

/** 模型清单一条（live2d/models.json 的 models[i]；§12.3） */
interface RawModelEntry {
  modelId?: string;
  name?: string;
  dir?: string;
  entry?: string;
  params?: string[];
  motionGroups?: string[];
  paramSig?: string;
  textures?: number;
  mocVersion?: number;
  source?: string;
}

interface RawModelsFile {
  version?: number;
  updated?: string;
  models?: RawModelEntry[];
}

interface RawBindingEntry {
  modelId?: string;
  /** 兼容字段名：等价于 modelId */
  live2d?: string;
  confidence?: string;
  basis?: string[];
  boundAt?: string;
  source?: string;
  confirmed?: boolean;
}

interface RawBindingsFile {
  version?: number;
  bindings?: Record<string, RawBindingEntry>;
}

interface Model3Refs {
  Moc?: string;
  Textures?: Object;
  Motions?: Record<string, Object>;
  Parameters?: Object;
}

interface Model3Json {
  Name?: string;
  FileReferences?: Model3Refs;
}

interface Cdi3Parameter {
  Id?: string;
}

interface Cdi3Json {
  Parameters?: Cdi3Parameter[];
}

interface ParamLike {
  Id?: string;
}

/** 扫描到的一个 Live2D 模型（UI / 匹配 / 绑定都用它） */
export class Live2DModelInfo {
  /** 目录名，也是 models.json / bindings.json 里的 modelId */
  modelId: string = '';
  /** 展示名（优先 models.json 的 name，其次 model3.json 的 Name，最后目录名） */
  name: string = '';
  /** 相对资源根目录的目录：live2d/<modelId> */
  dir: string = '';
  /** 相对模型目录的入口文件名：xxx.model3.json */
  entry: string = '';
  /** 参数名（来自 cdi3 / models.json；可空） */
  params: string[] = [];
  /** 动作组名（model3.json FileReferences.Motions 的键） */
  motionGroups: string[] = [];
  /** 参数集合签名：'sha1:…'（来自 models.json 或 App 扫描计算） */
  paramSig: string = '';
  /** 贴图张数（model3.json FileReferences.Textures） */
  textures: number = 0;
  /** moc3 版本（读 MOC3 头第 5 字节；拿不到 = 0） */
  mocVersion: number = 0;
  /** 来源：user / packager（保留现有 models.json 值） */
  source: string = 'user';
  /** 模型目录里 forCard.txt 的内容（显式绑定线索；空 = 没有） */
  forCard: string = '';
}

/** 一条卡 ↔ 模型的匹配结果 */
export class Live2DMatch {
  modelId: string = '';
  modelName: string = '';
  /** 0~100 */
  score: number = 0;
  /** 命中依据：explicit / preferredModelId / paramSig / name / motionGroups / textures */
  basis: string[] = [];
  /** high / medium / low */
  confidence: string = 'low';
}

/** 一次库同步（扫描 + 写 models.json + 合并 bindings.json + 自动匹配）的结果 */
export class Live2DSyncResult {
  modelNames: Map<string, string> = new Map<string, string>();
  models: Live2DModelInfo[] = [];
  rootRef: string = '';
  modelsWritten: boolean = false;
  bindingsMerged: number = 0;
  /** 自动匹配写入的 'cardId→modelId'（source='auto'，待用户确认） */
  autoBound: string[] = [];
  note: string = '';
}

export class Live2DLibrary {
  static readonly MODELS_INDEX: string = 'models.json';
  static readonly BINDINGS_FILE: string = 'bindings.json';
  /** 旧/另写位置的兜底：资源根目录下的 live2d_bindings.json */
  static readonly LEGACY_BINDINGS_FILE: string = 'live2d_bindings.json';
  static readonly FOR_CARD_FILE: string = 'forCard.txt';
  static readonly MAX_JSON_BYTES: number = 512 * 1024;

  // ==========================================================================
  // 基础工具
  // ==========================================================================

  /**
   * 找资源目录引用（URI 或真实路径）：rootUri 优先；空则回退
   * `filesDir/download_dir.txt`（Index 授权 DOWNLOAD 目录时写的真实路径），
   * 最后回退系统 Download 下的 App 专属目录。
   */
  static resolveRootRef(filesDir: string, rootUri: string): string {
    if (rootUri.length > 0) {
      return rootUri;
    }
    if (filesDir.length > 0) {
      try {
        const saved: string = ResourceDir.readTextQuiet(filesDir + '/download_dir.txt').trim();
        if (saved.length > 0) {
          try {
            if (fileIo.accessSync(saved)) {
              return saved;
            }
          } catch (e) { /* 记录已失效，继续兜底 */ }
        }
      } catch (e2) { /* 读不到就继续兜底 */ }
    }
    // 系统 Download 下当前安装包的专属目录：Download/<运行期 bundleName>
    const cand: string = AppPaths.defaultRootPath();
    if (cand.length > 0) {
      try {
        if (fileIo.accessSync(cand)) {
          return cand;
        }
      } catch (e3) { /* 不存在 */ }
    }
    return '';
  }

  static live2dDirRef(rootRef: string): string {
    return ResourceDir.join(rootRef, ResourceDir.SUB_LIVE2D);
  }

  static modelDirRef(rootRef: string, modelId: string): string {
    return ResourceDir.join(Live2DLibrary.live2dDirRef(rootRef), modelId);
  }

  /** modelId 会拼进路径：只接受单段目录名，拒绝空 / . / .. / 路径分隔符 */
  static isSafeModelId(id: string): boolean {
    return id.length > 0 && id !== '.' && id !== '..'
      && id.indexOf('/') < 0 && id.indexOf('\\') < 0;
  }

  private static readJsonText(ref: string, maxBytes: number): string {
    try {
      return ResourceDir.readText(ref, maxBytes);
    } catch (e) {
      return '';
    }
  }

  private static listNames(ref: string): string[] {
    try {
      return ResourceDir.listDir(ref).names;
    } catch (e) {
      return [];
    }
  }

  private static isDirRef(ref: string): boolean {
    try {
      return fileIo.statSync(ref).isDirectory();
    } catch (e) {
      if (ResourceDir.isUri(ref)) {
        const p: string = ResourceDir.toFsPath(ref);
        if (p.length > 0) {
          try {
            return fileIo.statSync(p).isDirectory();
          } catch (e2) {
            return false;
          }
        }
      }
      return false;
    }
  }

  /**
   * 匹配用的归一化：NFKC + 小写 + 去掉空白与常见分隔符（`_ - . / · ・` 等）。
   * 与 §12.4「NFKC+小写+去分隔符」一致；闸门夹具按同一规则断言。
   */
  static normalizeTag(raw: string): string {
    let s: string = raw.trim().toLowerCase();
    try {
      s = s.normalize('NFKC');
    } catch (e) { /* 老运行时没有 normalize 时就用小写原串 */ }
    let out: string = '';
    const seps: string = ' \t\r\n_-./\\·・:：()（）[]【】';
    for (let i = 0; i < s.length; i++) {
      const ch: string = s.charAt(i);
      if (seps.indexOf(ch) >= 0) {
        continue;
      }
      out += ch;
    }
    return out;
  }

  /** `live2d/hk416_full/hk416.model3.json` → `hk416`（去目录、去 .model3.json） */
  static entryBase(entry: string): string {
    let base: string = entry;
    const slash: number = base.lastIndexOf('/');
    if (slash >= 0) {
      base = base.substring(slash + 1);
    }
    if (base.toLowerCase().endsWith('.model3.json')) {
      base = base.substring(0, base.length - 12);
    }
    return base;
  }

  private static dirNameOf(dir: string): string {
    const slash: number = dir.lastIndexOf('/');
    return slash >= 0 ? dir.substring(slash + 1) : dir;
  }

  /** UTF-8 字符串的 sha1 十六进制；失败返回空串（paramSig 缺省为空，不影响其它匹配） */
  private static sha1Hex(text: string): string {
    try {
      const md = cryptoFramework.createMd('SHA1');
      const bytes: Uint8Array = new util.TextEncoder().encodeInto(text);
      const input: cryptoFramework.DataBlob = { data: bytes };
      md.updateSync(input);
      const out: cryptoFramework.DataBlob = md.digestSync();
      const data: Uint8Array = out.data;
      let hex: string = '';
      for (let i = 0; i < data.length; i++) {
        const b: number = data[i];
        hex += (b < 16 ? '0' : '') + b.toString(16);
      }
      return hex;
    } catch (e) {
      return '';
    }
  }

  // ==========================================================================
  // 扫描：live2d/*/ → models.json 同等清单
  // ==========================================================================

  private static readModelsIndex(rootRef: string): Map<string, RawModelEntry> {
    const out: Map<string, RawModelEntry> = new Map<string, RawModelEntry>();
    const ref: string = ResourceDir.join(Live2DLibrary.live2dDirRef(rootRef), Live2DLibrary.MODELS_INDEX);
    const txt: string = Live2DLibrary.readJsonText(ref, Live2DLibrary.MAX_JSON_BYTES);
    if (txt.length === 0) {
      return out;
    }
    let file: RawModelsFile | null = null;
    try {
      file = JSON.parse(txt) as RawModelsFile;
    } catch (e) {
      return out;
    }
    if (file === null || file.models === undefined) {
      return out;
    }
    for (let i = 0; i < file.models.length; i++) {
      const e: RawModelEntry = file.models[i];
      const id: string = e.modelId !== undefined ? e.modelId : '';
      if (id.length > 0) {
        out.set(id, e);
      }
    }
    return out;
  }

  /** 读模型目录里所有 cdi3 / model3 FileReferences.Parameters 的参数 Id（排序去重） */
  private static scanParams(dirRef: string, names: string[], model3: Model3Json | null): string[] {
    const collected: string[] = [];
    const add = (raw: string): void => {
      const s: string = raw.trim();
      if (s.length > 0 && collected.indexOf(s) < 0) {
        collected.push(s);
      }
    };
    if (model3 !== null) {
      const refs: Model3Refs | undefined = model3.FileReferences;
      if (refs !== undefined && refs.Parameters !== undefined && Array.isArray(refs.Parameters)) {
        const arr: Object[] = refs.Parameters as Object[];
        for (let i = 0; i < arr.length; i++) {
          const item: Object = arr[i];
          if (typeof item === 'string') {
            add(item as string);
          } else {
            const obj: ParamLike = item as ParamLike;
            if (obj.Id !== undefined) {
              add(obj.Id);
            }
          }
        }
      }
    }
    const sorted: string[] = names.slice();
    sorted.sort();
    for (let i = 0; i < sorted.length; i++) {
      const name: string = sorted[i];
      if (!name.toLowerCase().endsWith('.cdi3.json')) {
        continue;
      }
      const txt: string = Live2DLibrary.readJsonText(
        ResourceDir.join(dirRef, name), Live2DLibrary.MAX_JSON_BYTES);
      if (txt.length === 0) {
        continue;
      }
      try {
        const cdi: Cdi3Json = JSON.parse(txt) as Cdi3Json;
        const ps: Cdi3Parameter[] | undefined = cdi.Parameters;
        if (ps !== undefined) {
          for (let j = 0; j < ps.length; j++) {
            if (ps[j].Id !== undefined) {
              add(ps[j].Id as string);
            }
          }
        }
      } catch (e) { /* 坏 cdi3 跳过，接着扫 */ }
    }
    collected.sort();
    return collected;
  }

  /** moc3 头：前 4 字节 "MOC3"，第 5 字节是版本号；读不到返回 0 */
  private static readMocVersion(ref: string): number {
    try {
      const f = fileIo.openSync(ref, fileIo.OpenMode.READ_ONLY);
      try {
        const buf = new ArrayBuffer(8);
        const n: number = fileIo.readSync(f.fd, buf);
        if (n >= 5) {
          const b: Uint8Array = new Uint8Array(buf);
          if (b[0] === 0x4D && b[1] === 0x4F && b[2] === 0x43 && b[3] === 0x33) {
            return b[4];
          }
        }
      } finally {
        fileIo.closeSync(f);
      }
    } catch (e) { /* 读不到不算错，清单里 mocVersion=0 表示未知 */ }
    return 0;
  }

  /**
   * 扫描单个模型目录（`live2d/<modelId>/`）：
   * 找 `*.model3.json` 作入口，读贴图数 / 动作组 / 参数签名 / moc 版本 / forCard.txt。
   * 没有 model3.json 的目录不算模型（返回 null）。
   * existing 是 models.json 里已有的同 modelId 条目：打包器可能写了 name / params / paramSig，
   * 扫描不到的字段用它的（「打包器产物可覆盖/合并」）。
   */
  static scanModel(rootRef: string, modelId: string, existing: RawModelEntry | null): Live2DModelInfo | null {
    if (!Live2DLibrary.isSafeModelId(modelId)) {
      return null;
    }
    const dirRef: string = Live2DLibrary.modelDirRef(rootRef, modelId);
    const names: string[] = Live2DLibrary.listNames(dirRef);
    if (names.length === 0) {
      return null;
    }
    const sorted: string[] = names.slice();
    sorted.sort();
    let entry: string = '';
    for (let i = 0; i < sorted.length; i++) {
      const lower: string = sorted[i].toLowerCase();
      if (!lower.startsWith('.') && lower.endsWith('.model3.json')) {
        entry = sorted[i];
        break;
      }
    }
    if (entry.length === 0) {
      return null;
    }
    const info: Live2DModelInfo = new Live2DModelInfo();
    info.modelId = modelId;
    info.dir = ResourceDir.SUB_LIVE2D + '/' + modelId;
    info.entry = entry;

    let model3: Model3Json | null = null;
    const txt: string = Live2DLibrary.readJsonText(ResourceDir.join(dirRef, entry),
      Live2DLibrary.MAX_JSON_BYTES);
    if (txt.length > 0) {
      try {
        model3 = JSON.parse(txt) as Model3Json;
      } catch (e) {
        model3 = null;
      }
    }
    let mocName: string = '';
    let model3Name: string = '';
    if (model3 !== null) {
      if (model3.Name !== undefined && model3.Name.trim().length > 0) {
        model3Name = model3.Name.trim();
      }
      const refs: Model3Refs | undefined = model3.FileReferences;
      if (refs !== undefined) {
        if (refs.Moc !== undefined) {
          mocName = refs.Moc;
        }
        if (refs.Textures !== undefined && Array.isArray(refs.Textures)) {
          const texArr: Object[] = refs.Textures as Object[];
          info.textures = texArr.length;
        }
        const motions: Record<string, Object> | undefined = refs.Motions;
        if (motions !== undefined) {
          const keys: string[] = Object.keys(motions);
          keys.sort();
          for (let i = 0; i < keys.length; i++) {
            info.motionGroups.push(keys[i]);
          }
        }
      }
    }
    if (existing !== null) {
      if (existing.name !== undefined && existing.name.length > 0) {
        info.name = existing.name;
      }
      if (existing.textures !== undefined && (info.textures === 0 || existing.textures > 0)) {
        info.textures = existing.textures;
      }
      if (info.motionGroups.length === 0 && existing.motionGroups !== undefined) {
        info.motionGroups = existing.motionGroups.slice();
      }
      if (existing.source !== undefined && existing.source.length > 0) {
        info.source = existing.source;
      }
      if (existing.mocVersion !== undefined && existing.mocVersion > 0) {
        info.mocVersion = existing.mocVersion;
      }
      if (existing.params !== undefined && existing.params.length > 0) {
        info.params = existing.params.slice();
      }
    }
    if (info.name.length === 0) {
      info.name = model3Name.length > 0 ? model3Name : modelId;
    }
    if (info.params.length === 0) {
      info.params = Live2DLibrary.scanParams(dirRef, names, model3);
    }
    const existingSig: string = existing !== null && existing.paramSig !== undefined ? existing.paramSig : '';
    if (existingSig.length > 0) {
      info.paramSig = existingSig;
    } else if (info.params.length > 0) {
      const hex: string = Live2DLibrary.sha1Hex(info.params.join(','));
      if (hex.length > 0) {
        info.paramSig = 'sha1:' + hex;
      }
    }
    if (info.mocVersion === 0) {
      if (mocName.length === 0) {
        for (let i = 0; i < sorted.length; i++) {
          if (sorted[i].toLowerCase().endsWith('.moc3')) {
            mocName = sorted[i];
            break;
          }
        }
      }
      if (mocName.length > 0) {
        info.mocVersion = Live2DLibrary.readMocVersion(ResourceDir.join(dirRef, mocName));
      }
    }
    const fcRaw: string = Live2DLibrary.readJsonText(
      ResourceDir.join(dirRef, Live2DLibrary.FOR_CARD_FILE), 1024);
    const fc: string = fcRaw.replace(/^\uFEFF/, '').trim();
    if (fc.length > 0) {
      const nl: number = fc.indexOf('\n');
      info.forCard = (nl >= 0 ? fc.substring(0, nl) : fc).trim();
    }
    return info;
  }

  /** 扫描 live2d 下所有子目录，找出含 *.model3.json 的模型目录 */
  static scanModels(filesDir: string, rootUri: string): Live2DModelInfo[] {
    const out: Live2DModelInfo[] = [];
    const rootRef: string = Live2DLibrary.resolveRootRef(filesDir, rootUri);
    if (rootRef.length === 0) {
      return out;
    }
    const dirRef: string = Live2DLibrary.live2dDirRef(rootRef);
    const existing: Map<string, RawModelEntry> = Live2DLibrary.readModelsIndex(rootRef);
    const names: string[] = Live2DLibrary.listNames(dirRef);
    names.sort();
    for (let i = 0; i < names.length; i++) {
      const name: string = names[i];
      if (name.startsWith('.') || name === Live2DLibrary.MODELS_INDEX
          || name === Live2DLibrary.BINDINGS_FILE || name === Live2DLibrary.LEGACY_BINDINGS_FILE) {
        continue;
      }
      if (!Live2DLibrary.isDirRef(ResourceDir.join(dirRef, name))) {
        continue;
      }
      const ex: RawModelEntry | undefined = existing.get(name);
      const m: Live2DModelInfo | null = Live2DLibrary.scanModel(rootRef, name,
        ex !== undefined ? ex : null);
      if (m !== null) {
        out.push(m);
      }
    }
    return out;
  }

  /** 把扫描结果写成 `live2d/models.json`（§12.3 同等清单）；写不了返回 false（不抛） */
  static writeModelsManifest(rootRef: string, models: Live2DModelInfo[]): boolean {
    const arr: RawModelEntry[] = [];
    for (let i = 0; i < models.length; i++) {
      const m: Live2DModelInfo = models[i];
      const e: RawModelEntry = {
        modelId: m.modelId,
        name: m.name,
        dir: m.dir,
        entry: m.entry,
        params: m.params,
        motionGroups: m.motionGroups,
        paramSig: m.paramSig,
        textures: m.textures,
        mocVersion: m.mocVersion,
        source: m.source
      };
      arr.push(e);
    }
    const file: RawModelsFile = {
      version: 1,
      updated: new Date().toISOString(),
      models: arr
    };
    const text: string = JSON.stringify(file);
    const ref: string = ResourceDir.join(Live2DLibrary.live2dDirRef(rootRef), Live2DLibrary.MODELS_INDEX);
    if (ResourceDir.writeText(ref, text)) {
      return true;
    }
    if (ResourceDir.isUri(ref)) {
      const p: string = ResourceDir.toFsPath(ref);
      if (p.length > 0 && p !== ref && ResourceDir.writeText(p, text)) {
        return true;
      }
    }
    return false;
  }

  static findModel(models: Live2DModelInfo[], modelId: string): Live2DModelInfo | null {
    for (let i = 0; i < models.length; i++) {
      if (models[i].modelId === modelId) {
        return models[i];
      }
    }
    return null;
  }

  // ==========================================================================
  // 绑定表读取（live2d/bindings.json）
  // ==========================================================================

  /**
   * 读 `live2d/bindings.json`（§12.5；兼容根目录 `live2d_bindings.json`）。
   * 结构：顶层 version / bindings；bindings 的键是 cardId，值是 modelId / confidence /
   * basis / boundAt / source 对象。
   * 返回 Map<cardId, AvatarBinding>；读不到/坏 JSON 返回空 Map。
   */
  static readBindings(filesDir: string, rootUri: string): Map<string, AvatarBinding> {
    const out: Map<string, AvatarBinding> = new Map<string, AvatarBinding>();
    const rootRef: string = Live2DLibrary.resolveRootRef(filesDir, rootUri);
    if (rootRef.length === 0) {
      return out;
    }
    let txt: string = Live2DLibrary.readJsonText(
      ResourceDir.join(Live2DLibrary.live2dDirRef(rootRef), Live2DLibrary.BINDINGS_FILE),
      Live2DLibrary.MAX_JSON_BYTES);
    if (txt.length === 0) {
      txt = Live2DLibrary.readJsonText(
        ResourceDir.join(rootRef, Live2DLibrary.LEGACY_BINDINGS_FILE), Live2DLibrary.MAX_JSON_BYTES);
    }
    if (txt.length === 0) {
      return out;
    }
    let file: RawBindingsFile | null = null;
    try {
      file = JSON.parse(txt.replace(/^\uFEFF/, '')) as RawBindingsFile;
    } catch (e) {
      return out;
    }
    if (file === null || file.bindings === undefined) {
      return out;
    }
    const ids: string[] = Object.keys(file.bindings);
    ids.sort();
    for (let i = 0; i < ids.length; i++) {
      const cardId: string = ids[i].trim();
      if (cardId.length === 0) {
        continue;
      }
      const r: RawBindingEntry = file.bindings[ids[i]];
      const modelId: string = (r.modelId !== undefined && r.modelId.length > 0)
        ? r.modelId.trim() : (r.live2d !== undefined ? r.live2d.trim() : '');
      if (!Live2DLibrary.isSafeModelId(modelId)) {
        continue;
      }
      const b: AvatarBinding = new AvatarBinding();
      b.modelId = modelId;
      b.confidence = r.confidence !== undefined && r.confidence.length > 0 ? r.confidence : 'high';
      b.basis = r.basis !== undefined ? r.basis.slice() : ['bindings.json'];
      b.boundAt = r.boundAt !== undefined ? r.boundAt : '';
      b.source = r.source === 'user' ? 'user' : 'packager';
      b.confirmed = b.source === 'user' || r.confirmed === true;
      out.set(cardId, b);
    }
    return out;
  }

  // ==========================================================================
  // 匹配（§12.4 优先级，简化 + confidence）
  // ==========================================================================

  private static confidenceRank(c: string): number {
    if (c === 'high') {
      return 3;
    }
    if (c === 'medium') {
      return 2;
    }
    return 1;
  }

  /** 单个 卡 ↔ 模型 的匹配；没有任何依据返回 null */
  static matchModel(card: CardInfo, model: Live2DModelInfo): Live2DMatch | null {
    const hint = card.live2dHint;
    const basis: string[] = [];
    let best: number = 0;
    let strong: boolean = false;

    // 1) 显式：forCard.txt == 卡 id，或模型目录名 == 卡 id
    if ((model.forCard.length > 0 && model.forCard === card.id) || model.modelId === card.id) {
      basis.push('explicit');
      best = 100;
      strong = true;
    }

    // 2) 打包器推荐 preferredModelId
    if (hint.preferredModelId.length > 0 && hint.preferredModelId === model.modelId) {
      basis.push('preferredModelId');
      if (best < 96) {
        best = 96;
      }
      strong = true;
    }

    // 3) 指纹：paramSig 相等（最高置信证据之一）
    if (hint.paramSig.length > 0 && model.paramSig.length > 0
        && hint.paramSig.toLowerCase() === model.paramSig.toLowerCase()) {
      basis.push('paramSig');
      best = 100;
      strong = true;
    }

    // 4) 名字：卡 names / id / name ↔ 模型 modelId / name / entry 基名 / 目录名
    //    相等或互为前缀 → high；只有包含关系 → medium
    const cardTokens: string[] = [];
    for (let i = 0; i < hint.names.length; i++) {
      cardTokens.push(hint.names[i]);
    }
    cardTokens.push(card.id);
    cardTokens.push(card.name);
    const modelTokens: string[] = [];
    modelTokens.push(model.modelId);
    modelTokens.push(model.name);
    modelTokens.push(Live2DLibrary.entryBase(model.entry));
    modelTokens.push(Live2DLibrary.dirNameOf(model.dir));
    let nameKind: number = 0;   // 1 = 相等，2 = 前缀，3 = 仅包含
    for (let i = 0; i < cardTokens.length; i++) {
      const c: string = Live2DLibrary.normalizeTag(cardTokens[i]);
      if (c.length === 0) {
        continue;
      }
      for (let j = 0; j < modelTokens.length; j++) {
        const m: string = Live2DLibrary.normalizeTag(modelTokens[j]);
        if (m.length === 0) {
          continue;
        }
        if (c === m) {
          nameKind = 1;
          break;
        }
        const shorter: number = c.length < m.length ? c.length : m.length;
        if (shorter >= 2 && (c.startsWith(m) || m.startsWith(c))) {
          if (nameKind === 0 || nameKind > 2) {
            nameKind = 2;
          }
        } else if (shorter >= 3 && (c.indexOf(m) >= 0 || m.indexOf(c) >= 0)) {
          if (nameKind === 0) {
            nameKind = 3;
          }
        }
      }
      if (nameKind === 1) {
        break;
      }
    }
    if (nameKind === 1) {
      basis.push('name');
      if (best < 90) {
        best = 90;
      }
      strong = true;
    } else if (nameKind === 2) {
      basis.push('name');
      if (best < 84) {
        best = 84;
      }
      strong = true;
    } else if (nameKind === 3) {
      basis.push('name');
      if (best < 68) {
        best = 68;
      }
    }

    // 5) 动作组：卡 hint.motionGroups 与模型动作组交集占卡侧比例 ≥ 0.6
    if (hint.motionGroups.length > 0 && model.motionGroups.length > 0) {
      let hit: number = 0;
      for (let i = 0; i < hint.motionGroups.length; i++) {
        const g: string = Live2DLibrary.normalizeTag(hint.motionGroups[i]);
        if (g.length === 0) {
          continue;
        }
        for (let j = 0; j < model.motionGroups.length; j++) {
          if (g === Live2DLibrary.normalizeTag(model.motionGroups[j])) {
            hit++;
            break;
          }
        }
      }
      const ratio: number = hit / hint.motionGroups.length;
      if (ratio >= 0.6) {
        basis.push('motionGroups');
        const score: number = 60 + Math.round((ratio - 0.6) * 50);
        if (best < score) {
          best = score;
        }
      }
    }

    // 6) 贴图数相同：弱佐证（单独出现时 score=30 / low，不自动绑定）
    if (hint.textureCount > 0 && model.textures === hint.textureCount) {
      basis.push('textures');
      if (basis.length === 1 && best < 30) {
        best = 30;
      }
    }

    if (basis.length === 0) {
      return null;
    }
    const m: Live2DMatch = new Live2DMatch();
    m.modelId = model.modelId;
    m.modelName = model.name.length > 0 ? model.name : model.modelId;
    m.basis = basis;
    let score: number = best + Math.max(0, basis.length - 1) * 5;
    if (score > 100) {
      score = 100;
    }
    m.score = score;
    if (strong || (basis.length >= 2 && score >= 80)) {
      m.confidence = 'high';
    } else if (score >= 50) {
      m.confidence = 'medium';
    } else {
      m.confidence = 'low';
    }
    return m;
  }

  /** 一张卡对所有模型的候选，按 score 降序（同分按置信度、modelId 稳定排序） */
  static matchCard(card: CardInfo, models: Live2DModelInfo[]): Live2DMatch[] {
    const out: Live2DMatch[] = [];
    for (let i = 0; i < models.length; i++) {
      const m: Live2DMatch | null = Live2DLibrary.matchModel(card, models[i]);
      if (m !== null) {
        out.push(m);
      }
    }
    out.sort((a: Live2DMatch, b: Live2DMatch): number => {
      if (b.score !== a.score) {
        return b.score - a.score;
      }
      const rc: number = Live2DLibrary.confidenceRank(b.confidence)
        - Live2DLibrary.confidenceRank(a.confidence);
      if (rc !== 0) {
        return rc;
      }
      if (a.modelId < b.modelId) {
        return -1;
      }
      return a.modelId > b.modelId ? 1 : 0;
    });
    return out;
  }

  /**
   * 只取「可自动绑定」的候选：high 且明显领先（唯一候选，或比第二名高 ≥10 分）。
   * 多个并列/接近的候选时不猜，留给用户选（§12.4）。
   */
  static bestAutoBind(matches: Live2DMatch[]): Live2DMatch | null {
    if (matches.length === 0) {
      return null;
    }
    const top: Live2DMatch = matches[0];
    if (top.confidence !== 'high' || top.score < 80) {
      return null;
    }
    if (matches.length > 1 && matches[1].score > top.score - 10) {
      return null;
    }
    return top;
  }

  /** 给 UI 的一行依据文案：'显式 + 参数指纹（高置信）' */
  static basisText(basis: string[], confidence: string): string {
    const parts: string[] = [];
    for (let i = 0; i < basis.length; i++) {
      const b: string = basis[i];
      if (b === 'explicit') {
        parts.push('显式绑定（forCard/目录名）');
      } else if (b === 'preferredModelId') {
        parts.push('打包器推荐');
      } else if (b === 'paramSig') {
        parts.push('参数指纹');
      } else if (b === 'name') {
        parts.push('名字');
      } else if (b === 'motionGroups') {
        parts.push('动作组');
      } else if (b === 'textures') {
        parts.push('贴图数');
      } else if (b === 'user') {
        parts.push('用户选择');
      } else if (b === 'bindings.json') {
        parts.push('打包器绑定表');
      } else {
        parts.push(b);
      }
    }
    const conf: string = confidence === 'high' ? '高置信'
      : (confidence === 'medium' ? '中置信' : '低置信');
    return (parts.length > 0 ? parts.join(' + ') + ' · ' : '') + conf;
  }

  // ==========================================================================
  // 库同步（Index 启动 / 卡片页进入时调用）
  // ==========================================================================

  /**
   * 扫描模型 → 写 models.json → 读 bindings.json 并合并进 index.avatarBinding
   * → 给「有 live2dHint 且没有外观/绑定的卡」做自动匹配（只写 high 且唯一领先的）。
   *
   * 幂等、可重复调用；全程不抛（调用方也可再 try/catch）。返回摘要给 UI/diag。
   */
  static sync(filesDir: string, cards: CardManager, snapshot?: CardInfo[]): Live2DSyncResult {
    const out: Live2DSyncResult = new Live2DSyncResult();
    const rootRef: string = Live2DLibrary.resolveRootRef(filesDir, cards.getRootUri());
    out.rootRef = rootRef;
    if (rootRef.length === 0) {
      out.note = '未设置资源目录：Live2D 库未扫描';
      return out;
    }
    const models: Live2DModelInfo[] = Live2DLibrary.scanModels(filesDir, cards.getRootUri());
    out.models = models;
    // 与 findModel 保持相同的首次命中语义。校验绑定和显示名称共用索引。
    for (const model of models) {
      if (!out.modelNames.has(model.modelId)) {
        out.modelNames.set(model.modelId, model.name.length > 0 ? model.name : model.modelId);
      }
    }
    out.modelsWritten = Live2DLibrary.writeModelsManifest(rootRef, models);

    // 1) 打包器 / 用户 bindings.json → index.avatarBinding（用户选择优先）
    const incoming: Map<string, AvatarBinding> = Live2DLibrary.readBindings(filesDir, cards.getRootUri());
    const valid: Map<string, AvatarBinding> = new Map<string, AvatarBinding>();
    const incIds: string[] = Array.from(incoming.keys());
    incIds.sort();
    for (let i = 0; i < incIds.length; i++) {
      const b: AvatarBinding | undefined = incoming.get(incIds[i]);
      if (b === undefined) {
        continue;
      }
      // 模型不在库里（还没拷进来 / 名字写错）→ 不合并悬空绑定
      if (!out.modelNames.has(b.modelId)) {
        continue;
      }
      valid.set(incIds[i], b);
    }
    out.bindingsMerged = cards.mergeAvatarBindings(valid);

    // 2) 自动匹配：只给「没有既有绑定 + 有 hint + 没有内嵌外观/3D + 没被拒绝过」的卡
    // 仅复用调用方在本次同步调用链中刚读取的卡片，单独同步仍读盘。
    const all: CardInfo[] = snapshot ?? cards.listAll();
    for (let i = 0; i < all.length; i++) {
      const card: CardInfo = all[i];
      if (!card.hasLive2dHint() || card.isPmx() || card.live2d.length > 0) {
        continue;
      }
      if (cards.isAvatarDismissed(card.id)) {
        continue;
      }
      if (cards.getAvatarBinding(card.id) !== null) {
        continue;
      }
      const matches: Live2DMatch[] = Live2DLibrary.matchCard(card, models);
      const auto: Live2DMatch | null = Live2DLibrary.bestAutoBind(matches);
      if (auto !== null) {
        cards.setAvatarBinding(card.id, auto.modelId, 'auto', auto.confidence, auto.basis);
        out.autoBound.push(card.id + '→' + auto.modelId);
      }
    }
    out.note = 'Live2D 库：' + models.length + ' 个模型'
      + (out.modelsWritten ? ' · models.json 已更新' : '')
      + (out.bindingsMerged > 0 ? ' · 合并外部绑定 ' + out.bindingsMerged + ' 条' : '')
      + (out.autoBound.length > 0 ? ' · 自动匹配 ' + out.autoBound.length + ' 张卡（待确认）' : '');
    return out;
  }

  /**
   * 取「绑定到用户 Live2D 库」的运行时外观卡（给 Index.applyLive2dNow 用）。
   *
   * 适用条件：卡没有内嵌外观（live2d 为空）、不是 PMX、且 index 里有绑定、模型与入口真实存在。
   * 返回的 CardInfo 是**外观专用副本**：rootPrefix 指向资源根目录，live2d 写成
   * `live2d/<modelId>/<entry>` —— 这样现有 Live2DLoader / EngineBridge 的内联逻辑不用改。
   * 任一条件不满足返回 null（调用方按「没有自带外观」的旧行为处理，不崩）。
   */
  static boundCardFor(filesDir: string, cards: CardManager, card: CardInfo): CardInfo | null {
    if (card.isPmx() || card.live2d.length > 0) {
      return null;
    }
    const binding: AvatarBinding | null = cards.getAvatarBinding(card.id);
    if (binding === null) {
      return null;
    }
    const rootRef: string = Live2DLibrary.resolveRootRef(filesDir, cards.getRootUri());
    if (rootRef.length === 0) {
      return null;
    }
    const rootPath: string = ResourceDir.isUri(rootRef) ? ResourceDir.toFsPath(rootRef) : rootRef;
    if (rootPath.length === 0) {
      return null;
    }
    try {
      if (!fileIo.accessSync(rootPath)) {
        return null;
      }
    } catch (e) {
      return null;
    }
    if (!Live2DLibrary.isSafeModelId(binding.modelId)) {
      return null;
    }
    const model: Live2DModelInfo | null = Live2DLibrary.scanModel(rootRef, binding.modelId, null);
    if (model === null) {
      return null;
    }
    const entryAbs: string = rootPath + '/' + ResourceDir.SUB_LIVE2D + '/'
      + model.modelId + '/' + model.entry;
    try {
      if (!fileIo.accessSync(entryAbs)) {
        return null;
      }
    } catch (e2) {
      return null;
    }
    const out: CardInfo = new CardInfo();
    out.id = card.id;
    out.name = card.name;
    out.subtitle = card.subtitle;
    out.builtin = false;
    out.fromRoot = card.fromRoot;
    // 外观专用副本：rootPrefix 换成资源根目录；live2d 入口相对它
    out.rootPrefix = rootPath + '/';
    out.live2d = ResourceDir.SUB_LIVE2D + '/' + model.modelId + '/' + model.entry;
    out.viewHint = card.viewHint;
    out.personaText = card.personaText;
    out.detail = card.detail;
    out.ok = true;
    return out;
  }
}
