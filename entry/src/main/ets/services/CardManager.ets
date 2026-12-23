import { fileIo } from '@kit.CoreFileKit';
import { picker } from '@kit.CoreFileKit';
import { fileShare } from '@kit.CoreFileKit';
import { fileUri } from '@kit.CoreFileKit';
import { hash } from '@kit.CoreFileKit';
import { zlib } from '@kit.BasicServicesKit';
import { BusinessError } from '@kit.BasicServicesKit';
import { common } from '@kit.AbilityKit';
import { util } from '@kit.ArkTS';
import { DiagLog } from './DiagLog';
import { CardLanguage, CardLanguageEval, CardLangIssue, CardLangInput } from './CardLanguage';
import { AppPaths } from './AppPaths';

/** card.json / manifest.json 的 `anim` 块（PMX/MMD 3D 后端，2026-12-12 新增） */
interface LcardAnimEntry {
  /** 后端类型；目前只支持 'pmx'（PMX 是公开交换格式，不需要第三方运行时） */
  type?: string;
  /** 模型入口文件（相对卡根目录；PMX 二进制） */
  model?: string;
  /** 一次性动作（VMD，相对卡根目录；可选。播完淡出，不硬复位） */
  motion?: string;
  /** 循环待机动作（VMD；可选。一次性动作结束后按 0.35s 淡入它的时间轴） */
  idle?: string;
  /** v3 烘焙：语义骨表（rig.json，相对卡根；可选；缺失时引擎回退运行时推断） */
  rig?: string;
  /** v3 烘焙：语义组 → morph 映射（expressions.json，相对卡根；可选） */
  expressions?: string;
  /** v3 烘焙：材质提示（materials.json，相对卡根；可选；hidePatterns 默认不自动应用） */
  materials?: string;
  /** v3 烘焙：待机关键帧（idle.json，相对卡根；可选；有它时代替程序化待机） */
  idleBaked?: string;
  /** 语义组 → 实际 morph 名（现在就生效：语义名 → 卡内 morph 名） */
  expressionsMap?: Record<string, string>;
  /** 材质名子串隐藏规则（现在就生效；**显式配置**，不从 materials.json 自动抄） */
  hide?: string[];
}

/**
 * v3 卡的 `contents.live2dHint`（`PACKER_HANDOFF.md §12.2`）。
 *
 * Live2D 模型**不随卡分发**：卡里只写匹配线索（名字 / 动作组 / 参数指纹 / 贴图数），
 * 用户自己把模型放进 `Download/com.livetts.app/live2d/<modelId>/`，App 用这些线索
 * 在 Live2D 库里找候选并让用户确认绑定。字段**全部可选**；空对象 = 这张卡没有线索。
 */
interface LcardLive2dHint {
  /** 别名（中/日/英），如 ["HK416", "HK416_Upload", "416"] */
  names?: string[];
  /** 动作组名（model3.json 的 FileReferences.Motions 键），如 ["TapHead", "Idle"] */
  motionGroups?: string[];
  /** 标准参数集合哈希（如 "sha1:…"）；与模型清单的 paramSig 比对 */
  paramSig?: string;
  /** 贴图张数（辅助指纹） */
  textureCount?: number;
  /** 打包器推荐的 modelId */
  preferredModelId?: string;
}

/** card.json 的原始结构（字段都可缺省，缺省就用默认值） */
interface RawCardJson {
  id?: string;
  name?: string;
  subtitle?: string;
  author?: string;
  version?: string;
  /** 历史字段：老卡里可能还写着 true（内置卡），运行时不再读取 —— 卡在内置与否只看它在不在沙箱 */
  builtin?: boolean;
  voice?: string;
  /** 语音模型目录；旧卡可能写 'builtin'（= 用内置语音），读卡时归一化成空串 */
  vitsDir?: string;
  /** 外观入口（相对卡根目录）；旧卡可能写 'builtin'（= 用内置外观），读卡时归一化成空串 */
  live2d?: string;
  /** 取景提示：'bust' / 'full' / 'auto'（v2 新增，缺省 auto = 老的按 canvas 比例猜） */
  viewHint?: string;
  linesFile?: string;
  personaFile?: string;
  /** PMX/MMD 外观块（2026-12-12 新增）：与 live2d 互斥/优先；没有就是纯 Live2D 卡 */
  anim?: LcardAnimEntry;
  /** v3：Live2D 匹配线索（仅元信息，不含模型文件）；没有 = 这张卡没有 Live2D 线索 */
  live2dHint?: LcardLive2dHint;
  /** ⚠️ 历史遗留字段：只有老的内置卡里带，运行时不再读取。
   *  外观请用 live2d（入口路径）+ viewHint，别再往这里塞东西。 */
  avatar?: string;
  /** 2026-12-15：语言判定缓存（避免每次扫卡都重读 meta/persona/lines） */
  language?: string;
  voiceLang?: string;
  contentLang?: string;
  /** 2026-12-17 v2.3：persona / lines 各自文本语言 + 一致性（旧缓存没有 → 重算） */
  personaLang?: string;
  linesLang?: string;
  langConsistent?: boolean;
  /** manifest.language 原值（重算时保留原始声明；缺失 = ''） */
  langRaw?: string;
  /** 判定口径版本（CardLanguage.RULE_VERSION；旧缓存 ≠ 2.3 → 重算） */
  langRule?: string;
  langDeclared?: string;
  langSource?: string;
  langWarning?: string;
}

/**
 * `.lcard` 分发格式的清单（见 docs/LCARD_FORMAT.md）。
 *
 * 同一份类型同时描述两代格式：
 *  - **v2**：`contents.avatar`（带 type 的外观块）+ `contents.voice`
 *  - **v1**：`contents.live2d` + `contents.vits`
 *    —— 只读兼容：客户端读到 v1 就自动当 `avatar{type:'live2d'}` / `voice` 处理，
 *       但 materializeCardJson 产出的一律是统一的运行时格式。
 */
interface LcardContents {
  /** v2 外观块 */
  avatar?: LcardAvatarEntry;
  /** v2 语音块 */
  voice?: LcardVoiceEntry;
  /** v1 兼容：外观块（等价于 avatar.type === 'live2d'） */
  live2d?: LcardLive2dEntry;
  /** v1 兼容：语音块（结构同 voice） */
  vits?: LcardVitsEntry;
  /**
   * PMX/MMD 3D 外观块（2026-12-12 新增，v2 之外的纯新增可选块，不需要升 version）。
   *
   * 结构：`{ type: "pmx", model: "pmx/xx.pmx", motion: "motion/idle.vmd", idle: "motion/loop.vmd" }`
   *  - model  ：PMX 二进制入口（贴图按 PMX 里的相对路径，在卡目录内自动收集）
   *  - motion ：一次性动作（可选；播完 0.35s 淡出，不硬复位）
   *  - idle   ：循环动作（可选；一次性动作结束后淡入它自己的时间轴）
   *
   * 为什么放 contents 顶层而不是塞进 avatar：PMX 的外观 = 模型 + 动作两件事，
   * 塞进 avatar 会逼着老客户端把它当 Live2D（entry 必须是 .model3.json）。
   */
  anim?: LcardAnimEntry;
  persona?: string;
  lines?: string;
  /**
   * v3（2026-12-14）：Live2D 匹配线索（仅元信息，不含模型文件）。
   * 没有它 = 纯语音 / 2D / 3D 卡，App 不提示绑定。
   */
  live2dHint?: LcardLive2dHint;
}

/**
 * v2 外观块。
 *
 * `type` 是**扩展点**：将来加 vrm / gltf / spine 不需要再升版本号，
 * 老客户端见到不认识/未实现的 type 会明确报「暂不支持该外观类型」而不是崩。
 */
interface LcardAvatarEntry {
  /** live2d / vrm / gltf / spine；缺省或空 = 按 live2d 处理（v1 卡不会走到这里） */
  type?: string;
  /** 相对 lcard 根目录的入口文件；live2d 是 .model3.json */
  entry?: string;
  /** 取景提示：bust / full / auto（缺省 auto） */
  viewHint?: string;
  /**
   * PMX 专用可选字段（type='pmx' 时等价于 contents.anim.motion / .idle）。
   * 放在 avatar 里是兼容写法，推荐新卡直接写 contents.anim 块。
   */
  motion?: string;
  idle?: string;
}

/** v2 语音块 */
interface LcardVoiceEntry {
  dir?: string;
  sampleRate?: number;
}

/** v1 外观块：结构 = v2 的 avatar 去掉 type（这里也允许写 viewHint，见文档迁移一节） */
interface LcardLive2dEntry {
  entry: string;
  viewHint?: string;
}

/** v1 语音块：结构 = v2 的 voice */
interface LcardVitsEntry {
  dir: string;
  sampleRate?: number;
}

interface LcardManifest {
  format: string;
  version: number;
  id: string;
  name: string;
  subtitle?: string;
  author?: string;
  createdAt?: string;
  minAppVersion?: number;
  /** 2026-12-15 可选：角色语言 "ja" / "zh"（无语音纯外观卡允许 "other" 或省略；缺省由符号表 + 文本推断） */
  language?: string;
  contents: LcardContents;
}

/**
 * v1/v2 清单「归一化之后」的外观块。
 *
 * 为什么单独抽一个类：v1 的 live2d 没有 type、字段还都是可缺省的，
 * 直接在 validateManifest / materializeCardJson 里到处写 `!== undefined`
 * 会非常容易漏分支。归一化一次，后面只面对「有值 / 没值」两态。
 */
class ResolvedAvatar {
  /** 归一化后的类型：v1 卡固定为 'live2d' */
  type: string = 'live2d';
  /** 入口文件（相对卡根目录）；空串 = 没声明 */
  entry: string = '';
  /** 归一化后的取景提示：bust / full / auto */
  viewHint: string = 'auto';
  /** contents 里到底有没有外观块（v2 只要有 avatar 对象就算，便于报「缺 entry」） */
  present: boolean = false;
}

/** v1/v2 清单归一化之后的语音块 */
class ResolvedVoice {
  /** 模型目录（相对卡根目录）；空串 = 没声明 */
  dir: string = '';
  /** 采样率；0 = 没声明 */
  sampleRate: number = 0;
  /** contents 里到底有没有语音块 */
  present: boolean = false;
}

/**
 * v1/v2 清单归一化之后的 PMX/MMD 外观块。
 *
 * 为什么单独抽一个类（而不是直接用 LcardAnimEntry）：
 *  - manifest 里的字段全是可缺省的，而校验/落盘需要「有值/没值」两态；
 *  - 归一化后 `type` 只有 'pmx' 或 ''，`present` 表示「卡里到底有没有这一块」。
 */
class ResolvedAnim {
  /** 归一化后的类型；目前只支持 'pmx'（空串 = 没声明） */
  type: string = '';
  /** PMX 入口（相对卡根目录） */
  model: string = '';
  /** 一次性 VMD（相对卡根目录；空串 = 没有） */
  motion: string = '';
  /** 循环 VMD（相对卡根目录；空串 = 没有） */
  idle: string = '';
  /** v3 烘焙：rig.json / expressions.json / materials.json / idle.json（空串 = 没有） */
  rig: string = '';
  expressions: string = '';
  materials: string = '';
  idleBaked: string = '';
  /** 语义组 → morph 名映射（manifest anim.expressionsMap；已清洗） */
  expressionsMap: Record<string, string> = {};
  /** 材质名子串隐藏（manifest anim.hide；已去重） */
  hide: string[] = [];
  /** contents 里有没有 anim 块（或 avatar.type='pmx' 这种等价写法） */
  present: boolean = false;
}

/**
 * 归一化后的 Live2D 匹配线索（`CardInfo.live2dHint` / `card.json.live2dHint`）。
 *
 * 为什么单独一个类：manifest 的字段全可选，`present` 把「对象存在但字段全空」
 * 与「真的有线索」区分开 —— 后者才提示绑定。
 */
export class Live2dHint {
  names: string[] = [];
  motionGroups: string[] = [];
  paramSig: string = '';
  textureCount: number = 0;
  preferredModelId: string = '';
  /** 至少有一个非空字段才为 true */
  present: boolean = false;
}

/**
 * 卡 ↔ Live2D 模型的一条绑定（`files/cards/index.json` 的 `avatarBinding[cardId]`）。
 *
 * 合并优先级：用户选择（source='user' 或 confirmed=true） > 打包器 bindings.json（source='packager'）
 * > App 自动匹配（source='auto'）。用户选择永远不被覆盖。
 */
export class AvatarBinding {
  /** Live2D 库里的模型目录名（= live2d/<modelId>/） */
  modelId: string = '';
  /** high / medium / low */
  confidence: string = 'low';
  /** 命中依据：explicit / preferredModelId / paramSig / name / motionGroups / textures / user */
  basis: string[] = [];
  /** ISO8601 UTC */
  boundAt: string = '';
  /** auto（自动匹配） / packager（bindings.json） / user（用户选择或确认） */
  source: string = 'auto';
  /** 用户是否确认过；false 的 auto/packager 高置信绑定会在切卡时弹一次确认 */
  confirmed: boolean = false;
}

// ============================================================================
// 公共资源目录（Download/com.livetts.app）的清单与探测类型
// ============================================================================

/**
 * index.json 里的一条文件记录（由推包脚本生成，见 ResourceDir 的类注释）。
 *
 * 为什么要清单：`fileIo.listFile` 只接受沙箱路径、**不接受 URI**
 * （本机 SDK 的 @param 原文就是 "Application sandbox path"；OpenHarmony 源码
 * listfile_core.cpp 直接 `scandir(path)`，没有 URI 分支）。fs 里真正支持 URI 的
 * 只有 open/openSync、stat/statSync（22+）、lstat（22+）、copy(srcUri,destUri)。
 * → `listFileSync(<uri>)` 确实不可用（URI 没有枚举分支）。
 *   但**手机同样能枚举**：只要把它换成真实路径
 *   `listFileSync(FileUri(uri).path)` —— 2026-11-29 实测可用
 *   （diag 里 `syncCards: listFileSync(path) ok`；DOWNLOAD 专属目录实测能列出
 *   cards/models/mods/_probe.txt 四项）。
 *
 * 所以现在的自动发现顺序是：
 *   1) `listFileSync(rootUri)`        —— 桌面/2in1 上若 URI 可用则最快
 *   2) `listFileSync(FileUri.path)`   —— **手机上的主路线**
 *   3) `index.json`                   —— 兜底：前两条都失败时用清单
 * 三条都在，逐级降级；index.json **不再是唯一办法**。
 */
interface RootIndexEntry {
  /** 相对 cards/ 或 models/ 的文件名 */
  name?: string;
  /** 字节数；缺省 -1 = 未知（只有已知 size 时才做「变了没」的判断） */
  size?: number;
  /** 可选完整性校验（十六进制 sha256）；不填就跳过校验，只按 size 去重 */
  sha256?: string;
}

/** `<rootUri>/index.json` 的完整结构；除 cards/models 外都可缺省 */
interface RootIndex {
  version?: number;
  updated?: string;
  cards?: Array<RootIndexEntry>;
  models?: Array<RootIndexEntry>;
  mods?: Array<RootIndexEntry>;
}

/** 规范化后的候选文件：把「listFile 列出来的」和「index.json 写着的」抹平成一种形状 */
class RootItem {
  name: string = '';
  /** -1 = 未知（URI 上 stat 可能不可用，清单也可能没写 size） */
  size: number = -1;
  sha256: string = '';
}

/** v2 内嵌 live2d 解包到用户模型库时的复制统计（写 diag 用） */
class MigrateCopyState {
  files: number = 0;
  bytes: number = 0;
  failed: number = 0;
}

/** listFile 的尝试结果（A 级探测用） */
class ListResult {
  names: string[] = [];
  /** 'uri' = 直接传 URI 成功；'path' = 转成 /storage/Users/... 后成功；'none' = 都不行 */
  via: string = 'none';
  /** 给 diag.log 的说明（成功/失败都带 code） */
  detail: string = '';
}

/**
 * 【历史格式，只读】「哪些 .lcard 已经导入过、导成了哪个 sandbox id」（`cards/.from_root.json`）。
 *
 * 2026-12-13 起这份记录**只用于一次性迁移**进 `cards/index.json`（见 CardManager.loadIndex）。
 * 为什么不直接删：升级用户的沙箱里已经有它，丢掉就等于「所有卡都没导入过」→ 下次同步
 * 把 600MB 的卡全部重装一遍。迁移完会把它改名成 `.from_root.json.migrated`（不再参与判断）。
 *
 * 为什么这套记录本身就是重复卡的根因：它的键是**源 zip 的文件名**，不是卡片身份。
 * 同一个 manifest.id 换个 zip 名（或换个资源目录后 stamp 被清空、或走手选导入）就认不出来，
 * 于是又装一份 → 安装逻辑加 `_1` 后缀。身份判断必须按 manifest.id，见 CardIndexEntry。
 */
interface RootCardStamp {
  name?: string;
  /** 导入时的 zip 字节数；-1 = 当时也没拿到 */
  size?: number;
  /** install() 最终落盘的目录名（旧逻辑可能带 `_1` 后缀） */
  id?: string;
  /**
   * 墓碑：用户在 App 里主动删掉了这张卡。
   * 只要 zip 大小没变，下次同步就不再自动导入（否则「删了又回来」会让人抓狂）；
   * 换了个 zip（size 变了）就当新卡重新导入。
   */
  removed?: boolean;
}

/**
 * 卡片索引里的一张卡（`files/cards/index.json` 的 `cards[id]`）。
 *
 * ★ 2026-12-13「卡片文件管理体系」的唯一真相：
 *   - **身份 = manifest.id**（老格式卡用 card.json 的 id），目录名必须等于它；
 *   - 同 id 重复导入是 **upsert**（先装到 `cards/.tmp_<id>`，再 rename 覆盖），
 *     绝不允许再产生 `_1` / `_2` 副本（那正是用户看到的重复卡）；
 *   - 别的模块（UI 标签、删除、切换、冷启预判）都只信这份索引 + 目录实际内容。
 */
export class CardIndexEntry {
  /** 显示名（manifest.name；老卡 card.json 的 name） */
  name: string = '';
  /** manifest.json（或老卡 card.json）的 sha256 —— 「同名不同内容」能一眼看出来 */
  manifestHash: string = '';
  /** 安装完成时间（ISO8601，UTC） */
  installedAt: string = '';
  /** 来源 zip 文件名；空串 = 手选导入 / 直接推进沙箱（没有源 zip 可回溯） */
  sourceZip: string = '';
  /** 来源 zip 字节数；-1 = 未知（手选/推包） */
  sourceSize: number = -1;
  /** 安装后目录字节数（对账/展示用） */
  size: number = 0;
  /** 是否「公共资源目录」自动导入的（UI 标签 + 删除提示用） */
  fromRoot: boolean = false;
}

/** 墓碑：用户主动删掉的来源 zip（同名同大小不再自动导入；换 zip 会重新导入） */
export class CardTombstone {
  name: string = '';
  size: number = -1;
}

/** index.json 里 cards[id] 的原始形状（磁盘 JSON 只用来解析，字段全可选） */
interface RawIndexEntry {
  name?: string;
  manifestHash?: string;
  installedAt?: string;
  sourceZip?: string;
  sourceSize?: number;
  size?: number;
  fromRoot?: boolean;
}

/** index.json 里 `avatarBinding[cardId]` 的原始形状（字段全可选） */
interface RawAvatarBinding {
  modelId?: string;
  /** 兼容设计稿字段名（等价于 modelId） */
  live2d?: string;
  confidence?: string;
  basis?: string[];
  boundAt?: string;
  source?: string;
  confirmed?: boolean;
}

/** index.json 里 removed[] 的原始形状 */
interface RawTombstone {
  name?: string;
  size?: number;
}

/**
 * `files/cards/index.json` 的原始形状。
 *
 * 磁盘格式（人可读、可 diff、可手工修）：
 * {
 *   "version": 1,
 *   "active": "hk416pmx",
 *   "cards": {
 *     "hk416pmx": { "name": "...", "manifestHash": "…", "installedAt": "…",
 *                    "sourceZip": "hk416pmx.lcard", "sourceSize": 30646489,
 *                    "size": 33554432, "fromRoot": true }
 *   },
 *   "removed": [ { "name": "xya.lcard", "size": 6141039 } ]
 * }
 */
interface RawCardIndex {
  version?: number;
  active?: string;
  cards?: Record<string, RawIndexEntry>;
  removed?: Array<RawTombstone>;
  /** v3：卡 ↔ Live2D 模型绑定表（用户选择优先；见 AvatarBinding） */
  avatarBinding?: Record<string, RawAvatarBinding>;
  /** v3：用户拒绝过自动绑定提示的卡 id（不再自动绑定/提示） */
  avatarDismissed?: string[];
}

/** 语言检测用的最小 meta.json 形状（只读 symbols / g2p_type） */
interface CardLangMetaProbe {
  symbols?: string[];
  g2p_type?: string;
}

/** lines.json 最小形状（只读 text；zh 是翻译，不参与内容语言判定） */
interface CardLangLineProbe {
  text?: string;
}

interface CardLangLinesProbe {
  lines?: CardLangLineProbe[];
}

/** report.json 的 language 段（CardStudio 2.2+；App 只读来做 diag，不参与路由/校验） */
interface CardReportLangProbe {
  voice?: string | null;
  persona?: string;
  lines?: string;
  consistent?: boolean;
}

interface CardReportProbe {
  language?: CardReportLangProbe;
}

/**
 * 一张角色卡。
 *
 * 「角色」= 外观 + 声音 + 性格（+ 台词库）：
 *  1. 外观          (live2d)      —— 入口文件路径（相对卡根目录）；空串 = 没有自带外观
 *  2. 取景          (viewHint)    —— v2 新增：bust 半身特写 / full 全身 / auto 按比例猜
 *  3. 语音模型      (vitsDir)     —— .ms 模型目录；空串表示这张卡没有自带声音
 *  4. 台词库        (linesFile)   —— 可选，零延迟路径
 *  5. 人格 prompt   (personaFile) —— 可选，缺省用默认人设
 *
 * ⚠️ 2026-12-12 起**不再有内置卡**（HK416 已改为导入 `.lcard`），所以：
 *    - `live2d` / `vitsDir` 的 `'builtin'` 哨兵值已经废弃，读卡时会被归一化成空串；
 *    - `builtin` 字段保留但恒为 false（见字段注释）。
 */
export class CardInfo {
  /** 目录名，唯一标识 */
  id: string = '';
  /** 显示名 */
  name: string = '';
  /** 副标题（作品名 / 性格标签） */
  subtitle: string = '';
  /**
   * 历史字段：这张卡是否来自 rawfile 内置（`cards/<id>/card.json`）。
   *
   * **恒为 false** —— 内置卡已整体移除（`CardManager.listBuiltin` 一并删除）。
   * 字段本身保留是因为 EngineBridge / Cards 页仍在读它：
   *  - EngineBridge 用它决定模型目录要不要拼 `rootPrefix`（false = 拼，正是现在的唯一情况）；
   *  - Cards 页用它决定显不显示删除按钮（false = 显示，正是想要的行为）。
   * 硬删字段会连带改这两个文件，而它们的行为在「永远 false」下已经是对的，
   * 所以留一个字段比改两处调用点更安全。将来确认没有外部读取再删。
   */
  builtin: boolean = false;
  /**
   * 是否来自公共资源目录（`Download/com.livetts.app/cards/*.lcard` 自动导入的）。
   *
   * 为什么需要：这类卡的**源文件在公共目录**，App 里删掉的只是沙箱副本；
   * UI 必须能区分「公共目录来的卡」和「用户用选择器导入的卡」，
   * 否则用户会以为删掉就彻底没了（其实源 zip 还在 Download 里）。
   */
  fromRoot: boolean = false;
  /** 语音模型目录：沙箱绝对路径（内置卡已移除，不再有 rawfile 相对路径这种形态） */
  vitsDir: string = '';
  /**
   * 外观入口文件（相对卡根目录，如 `live2d/xxx.model3.json`）。
   *
   * 空串 = 这张卡没有自带外观 → 切卡时**沿用当前模型**（不加载、也不清空）。
   * ⚠️ 旧值 `'builtin'`（= 沿用 rawfile 内置模型）已废弃：读卡时归一化成空串，
   *    因为内置模型数据 `web/live2d/hk416` 与 `web/model_data.js` 都已从包里删除。
   */
  live2d: string = '';
  /**
   * 取景提示：'bust'（半身特写）/ 'full'（全身完整可见）/ 'auto'（缺省，由渲染层按
   * canvas 宽高比自动判断）。v1 卡没有这个字段，一律 'auto' —— 与改动前行为一致。
   */
  viewHint: string = 'auto';
  /**
   * 外观后端类型（2026-12-12）：空串 = 纯 Live2D（旧卡）；'pmx' = PMX/MMD 3D。
   *
   * 两种外观**互斥**：PMX 卡不生成 model3.json，Live2D 卡也没有 .pmx。
   * 引擎宿主页按这个字段决定调 loadModel({type:'pmx'}) 还是 loadLive2D()。
   */
  animType: string = '';
  /** PMX 入口文件（相对卡根目录）；空串 = 这张卡没有 PMX 外观 */
  animModel: string = '';
  /** 一次性 VMD 动作（相对卡根目录，可为空） */
  animMotion: string = '';
  /**
   * 循环 VMD 动作（相对卡根目录，可为空）。
   * 非空时：一次性动作播完 → 0.35s 淡入循环动作（不硬复位、不跳回第 0 帧）。
   */
  animIdle: string = '';
  /** v3 烘焙文件（相对卡根目录；空串 = 这张卡没有对应烘焙文件 → 引擎回退运行时推断） */
  animRig: string = '';
  animExpressions: string = '';
  animMaterials: string = '';
  animIdleBaked: string = '';
  /** 语义组 → morph 名（manifest anim.expressionsMap；显式配置） */
  animExpressionsMap: Record<string, string> = {};
  /** 材质名子串隐藏（manifest anim.hide；显式配置，默认不从 materials.json 自动填） */
  animHide: string[] = [];
  /**
   * v3：Live2D 匹配线索（仅元信息，不含模型文件）。
   * `present=false` = 卡里没有线索，App 不提示绑定（纯语音 / 2D / 3D 卡）。
   */
  live2dHint: Live2dHint = new Live2dHint();
  /** 台词库路径（为空表示没有） */
  linesFile: string = '';
  /** 人格 prompt 文本（已读出内容，便于直接用） */
  personaText: string = '';
  /** 卡根目录前缀：永远是沙箱绝对路径（含末尾斜杠）；空串只出现在读卡失败时 */
  rootPrefix: string = '';
  /** 结构是否完整 */
  ok: boolean = false;
  /** 诊断信息 */
  detail: string = '';
  /** 角色语言（ja / zh / other）：manifest.language 优先，否则按符号表 + 内容推断；缓存在 card.json */
  language: string = '';
  /** 语音符号表语言（ja / zh / other） */
  voiceLang: string = '';
  /** 人格+台词合并文本语言（兼容旧字段；ja / zh / other） */
  contentLang: string = '';
  /** 人格文本语言（ja / zh / other；与打包器 report.language.persona 同口径） */
  personaLang: string = '';
  /** 台词文本语言（ja / zh / other；与打包器 report.language.lines 同口径） */
  linesLang: string = '';
  /** voice/persona/lines 一致性（无语音恒 true） */
  langConsistent: boolean = true;
  /** manifest.language 原值归一化（ja / zh；无语音纯外观卡还可能是 other / 空串） */
  langDeclared: string = '';
  /** manifest / inferred */
  langSource: string = '';
  /** 非空 = 语言不一致的说明（导入被拒的原因；读旧卡时仅记 diag） */
  langWarning: string = '';

  /**
   * 这张卡是不是 PMX/MMD 3D 外观。
   *
   * 调用方（Index / EngineBridge）只看这一个判断，不要去判 `live2d` 是否为空 ——
   * PMX 卡的 live2d 本来就是空串（两套外观互斥）。
   */
  isPmx(): boolean {
    return this.animType === 'pmx' && this.animModel.length > 0;
  }

  /** 卡里有没有 Live2D 匹配线索（v3 才可能有；用于提示「发现匹配模型」） */
  hasLive2dHint(): boolean {
    return this.live2dHint.present;
  }

  /** 这张 PMX 卡有没有 v3 烘焙文件（rig/expressions/materials/idleBaked 任一非空） */
  hasBakedAnim(): boolean {
    return this.animRig.length > 0 || this.animExpressions.length > 0
      || this.animMaterials.length > 0 || this.animIdleBaked.length > 0;
  }

  /** 给 UI 用的一行摘要（内置卡已移除，不再加「（内置）」后缀） */
  summary(): string {
    return this.name;
  }
}

/**
 * 公共资源目录：`Download/<rootFolderName>/{cards,live2d,models,mods}/ + README.txt`
 * （两个 flavor 同包名 com.livetts.app、同签名、同沙箱、同目录 Download/com.livetts.app；
 *  互相覆盖安装数据保留；统一走 AppPaths）。
 *
 * 用户/开发者在「角色卡」页点一次「选择目录」选中 `Download/com.livetts.app`，URI 存在
 * `filesDir/root_dir.txt`，之后卡和模型都从那里读 —— 不再走系统选择器逐个导入。
 * 配合 `hdc file send`（只能写公共目录、写不进 App 沙箱）就能全自动布置测试资源。
 *
 * ⚠️ 平台限制（2026-11-29 实机 + SDK 原文确认，别再"优化"掉这些兜底）：
 * 1. `fileIo.listFile` **不接受 URI**（本机 SDK @param 只写 "Application sandbox
 *    path"；OpenHarmony listfile_core.cpp 直接 scandir(path)）。
 * 2. `fileUri.FileUri(uri).path` 在 docs 授权目录上得到 `/storage/Users/currentUser/...`，
 *    手机**没有这个路径**（`hdc shell ls /storage` 只有 cloud/media），所以它只能做显示/日志，
 *    既不能 listFile，也不能喂给 llama 的 initModel()。
 * 3. 真正支持 URI 的 fs 接口只有 open/openSync、stat/statSync(22+)、lstat(22+)、copy。
 *    → 但**改成真实路径**后 listFileSync 可用（实测见类注释），所以文件名可以从
 *      目录枚举直接拿到；index.json 只作为兜底。
 * 4. `mkdirSync(uri)` 不支持 → 子目录要用**真实路径**建（DOWNLOAD 专属目录下实测成功）；
 *    不能用 URI 拼。
 */
export class ResourceDir {
  /** 选中目录的 URI（UTF-8 无 BOM，只存一行） */
  static readonly ROOT_FILE_NAME: string = 'root_dir.txt';
  /** 清单：列不出目录时（手机上）用它拿到文件名 */
  static readonly INDEX_NAME: string = 'index.json';
  /** 哪些 .lcard 导入过（卡片域内部 stamp，不对外） */
  static readonly CARD_STAMP_NAME: string = '.from_root.json';
  /** 从公共目录复制进来的模型名（「清除已复制模型」只按它删，不碰用户自己导入的） */
  static readonly COPIED_MODELS_NAME: string = '.from_root_models.txt';
  static readonly SUB_CARDS: string = 'cards';
  /** v3：用户自备 Live2D 模型库（每个模型一个子目录） */
  static readonly SUB_LIVE2D: string = 'live2d';
  static readonly SUB_MODELS: string = 'models';
  /** 用户 Live2D Cubism Core 的唯一目录（商店版开发者模式从 mods/ 读用户 Core；GitHub 版内置 rawfile Core，也允许 mods/ 兜底） */
  static readonly SUB_MODS: string = 'mods';
  /**
   * 首次安装 / 授权资源目录时一次性创建的子目录（顺序固定；README 与闸门按它断言）。
   * 2026-12-19 用户口径：只有 cards / live2d / models / mods 四个；旧版预留的 live2dcore/ 已删除，Core 只放 mods/。
   */
  static readonly LAYOUT_SUBDIRS: string[] = ['cards', 'live2d', 'models', 'mods'];
  /** 资源目录放置说明文件名 */
  static readonly README_NAME: string = 'README.txt';
  /**
   * 资源目录放置说明（中文）：每个目录放什么，一目了然。
   * 目录名不写死：走 AppPaths（两 flavor 都固定 Download/com.livetts.app）。
   */
  static readmeText(): string {
    let text: string = 'LiveTTS 资源目录放置说明\n'
      + '====================\n\n'
      + '本目录：' + AppPaths.downloadFolderLabel()
      + '（LiveTTS 本地版与联网版共用的公共资源目录）\n'
      + '本目录由 LiveTTS 自动创建，缺少的子目录会自动补建。\n'
      + '放好文件后，回到 App 的「角色卡」页点「同步」，或到「角色卡库」点「刷新」。\n\n'
      + 'cards/      角色卡 *.lcard（人格 + 语音 + 可选 3D 外观）。Live2D 模型不要打进卡里。\n'
      + 'live2d/     用户自行导入的 Live2D 模型。每个模型一个子目录，例如：\n'
      + '              live2d/my_model/my_model.model3.json\n'
      + '              live2d/my_model/my_model.moc3\n'
      + '              live2d/my_model/textures/...\n'
      + '              live2d/my_model/*.physics3.json / *.motion3.json / *.cdi3.json\n'
      + '            自动绑定：在模型目录里放 forCard.txt，内容只写角色卡 id（如 character_a）；\n'
      + '            也可以在 App 的卡片页点「外观绑定」手动选择。\n'
      + '            models.json 是 App 扫描后生成的模型清单（可删，会自动重建）。\n'
      + '            bindings.json 是 卡 <-> 模型 绑定表（打包器 CardStudio 与 App 共同读写）。\n'
      + 'Live2D Cubism Core：只有 mods/ 一个位置（不放在单独目录）。上架版不内置；GitHub 版内置 rawfile Core，也允许 mods/ 兜底。\n'
      + 'models/     人格模型 *.gguf（例如 persona.gguf）。\n'
      + 'mods/       开发者模式（设置 → 高级 → 开发者模式，默认关）开启后从这里加载 Live2D Core：\n'
      + '              在 mods/ 放入 live2dcubismcore.r5.min.js（或 live2dcubismcore.min.js）。\n'
      + '              缺失时 Live2D 外观显示提示，3D 与语音照常可用。\n';
    return text;
  }
  /** 复制分块 4MB：2.4GB 的模型也不会撑爆内存 */
  static readonly COPY_CHUNK: number = 4 * 1024 * 1024;
  /** 最近一次 listCards 的探测说明（给 UI/日志用） */
  static lastListDetail: string = '';
  /** 模型复制是否在进行（防重入：用户连点切换模型会同时写同一个 .part） */
  private static modelCopyBusy: boolean = false;

  // ---------------- root_dir.txt ----------------

  static rootFileOf(filesDir: string): string {
    return filesDir + '/' + ResourceDir.ROOT_FILE_NAME;
  }

  /** 读持久化的根目录 URI；没设置/读失败返回空串 */
  static readRoot(filesDir: string): string {
    if (filesDir.length === 0) {
      return '';
    }
    try {
      const p: string = ResourceDir.rootFileOf(filesDir);
      if (!fileIo.accessSync(p)) {
        return '';
      }
      // 手动用记事本编辑可能带 BOM/换行，读进来先规整一次
      return fileIo.readTextSync(p).replace(/^\uFEFF/, '').trim();
    } catch (e) {
      return '';
    }
  }

  /** 写 root_dir.txt；传空串 = 清除设置（回到「沙箱 + 内置」的旧行为） */
  static writeRoot(filesDir: string, uri: string): boolean {
    const clean: string = uri.replace(/^\uFEFF/, '').trim();
    try {
      if (clean.length === 0) {
        const p: string = ResourceDir.rootFileOf(filesDir);
        if (fileIo.accessSync(p)) {
          fileIo.unlinkSync(p);
        }
        return true;
      }
      const f = fileIo.openSync(ResourceDir.rootFileOf(filesDir),
        fileIo.OpenMode.CREATE | fileIo.OpenMode.WRITE_ONLY | fileIo.OpenMode.TRUNC);
      try {
        // 只写 URI 字符串（UTF-8 无 BOM）：writeSync(string) 按 UTF-8 编码落盘
        fileIo.writeSync(f.fd, clean);
      } finally {
        fileIo.closeSync(f);
      }
      return true;
    } catch (e) {
      return false;
    }
  }

  // ---------------- URI 基础工具 ----------------

  static isUri(s: string): boolean {
    return s.startsWith('file://');
  }

  /** 拼子路径：去掉 base 末尾的 '/' 再拼，避免 `//` */
  static join(base: string, name: string): string {
    const b: string = base.endsWith('/') ? base.substring(0, base.length - 1) : base;
    return b + '/' + name;
  }

  /** 给 UI 看的目录名：`file://docs/storage/Users/<user>/Download/com.livetts.app` → `Download/com.livetts.app` */
  static displayName(uri: string): string {
    let s: string = uri;
    const docsHead: string = 'file://docs/storage/Users/';
    if (s.startsWith(docsHead)) {
      // 去掉 <用户名>/，剩下的才是用户看得懂的相对路径
      const rest: string = s.substring(docsHead.length);
      const slash: number = rest.indexOf('/');
      if (slash >= 0) {
        s = rest.substring(slash + 1);
      }
    } else if (s.length > 0 && !s.startsWith('file://')) {
      const slash: number = s.lastIndexOf('/');
      if (slash >= 0 && slash + 1 < s.length) {
        s = s.substring(slash + 1);
      }
    }
    if (s.endsWith('/')) {
      s = s.substring(0, s.length - 1);
    }
    return s.length > 0 ? s : uri;
  }

  /**
   * URI → 路径字符串（官方 `FileUri.path`）。
   *
   * ⚠️ 这不是"真实可访问路径"：docs 授权目录得到 `/storage/Users/currentUser/...`，
   * 手机上不存在；只有当调用方 try/catch 后才能用（例如 2in1/PC 上 listFileSync 可用）。
   */
  static toFsPath(ref: string): string {
    if (!ResourceDir.isUri(ref)) {
      return ref;
    }
    try {
      return new fileUri.FileUri(ref).path;
    } catch (e) {
      return '';
    }
  }

  /**
   * 列目录：先按 URI 试（手机必失败），再按 FileUri 转换出的路径试（2in1/PC 可用）。
   * 两条都失败返回 via='none'，detail 里带 code，直接进 diag.log。
   */
  static listDir(dirRef: string): ListResult {
    const out: ListResult = new ListResult();
    const cands: string[] = [dirRef];
    if (ResourceDir.isUri(dirRef)) {
      const p: string = ResourceDir.toFsPath(dirRef);
      if (p.length > 0 && p !== dirRef) {
        cands.push(p);
      }
    }
    const tags: string[] = ['uri', 'path'];
    for (let i = 0; i < cands.length; i++) {
      try {
        const names: string[] = fileIo.listFileSync(cands[i]);
        out.names = names;
        out.via = tags[i];
        out.detail = 'listFileSync(' + tags[i] + ') ok, ' + names.length + ' entries';
        return out;
      } catch (e) {
        const err = e as BusinessError;
        out.detail = out.detail + (i === 0 ? '' : '; ')
          + 'listFileSync(' + tags[i] + ') fail code=' + err.code + ' ' + err.message;
      }
    }
    return out;
  }

  /** 文件大小；拿不到（URI 上 stat 可能不可用）返回 -1 */
  static sizeOf(ref: string): number {
    try {
      return fileIo.statSync(ref).size;
    } catch (e) {
      return -1;
    }
  }

  /**
   * 读文本：sandbox 路径和 URI 都支持。
   *
   * 为什么不用 fileIo.readTextSync：它只接受路径。而 openSync 支持 URI
   * （走文件管理服务代理，和「导入 zip」用的是同一条路），拿到 fd 再读最稳。
   */
  static readText(ref: string, maxBytes: number): string {
    const f = fileIo.openSync(ref, fileIo.OpenMode.READ_ONLY);
    try {
      const chunks: Uint8Array[] = [];
      let total: number = 0;
      const buf = new ArrayBuffer(64 * 1024);
      while (total < maxBytes) {
        const n: number = fileIo.readSync(f.fd, buf);
        if (n <= 0) {
          break;
        }
        chunks.push(new Uint8Array(buf.slice(0, n)));
        total += n;
      }
      // 一次性 decode：分块 decode 会把跨块的多字节 UTF-8 拆坏
      const all: Uint8Array = new Uint8Array(total);
      let off: number = 0;
      for (let i = 0; i < chunks.length; i++) {
        all.set(chunks[i], off);
        off += chunks[i].length;
      }
      return util.TextDecoder.create('utf-8').decodeToString(all);
    } finally {
      fileIo.closeSync(f);
    }
  }

  static readTextQuiet(path: string): string {
    try {
      return fileIo.readTextSync(path);
    } catch (e) {
      return '';
    }
  }

  static unlinkQuiet(path: string): void {
    try {
      if (fileIo.accessSync(path)) {
        fileIo.unlinkSync(path);
      }
    } catch (e) { /* 删不掉就算了，下次覆盖写 */ }
  }

  /**
   * 分块异步复制（sandbox 路径或 URI → 沙箱路径）。
   *
   * 为什么必须分块 + await：2.4GB 同步拷会把主线程卡 几十秒，系统判 AppFreeze
   * （本项目 2026-11-29 就因为主线程阻塞 10 秒被杀过，见 Index.loadPersona 注释）。
   * 为什么不用 fileIo.copyFile：FAQ 明确「copyfile 不支持 uri，先 open 拿 fd」。
   *
   * @returns 已复制字节数；-1 = 被取消
   */
  static async copyAsync(srcRef: string, dstPath: string,
    onProgress: ((done: number) => void) | null,
    cancelled: (() => boolean) | null): Promise<number> {
    const src = fileIo.openSync(srcRef, fileIo.OpenMode.READ_ONLY);
    let out: fileIo.File | null = null;
    let total: number = 0;
    try {
      out = fileIo.openSync(dstPath,
        fileIo.OpenMode.CREATE | fileIo.OpenMode.READ_WRITE | fileIo.OpenMode.TRUNC);
      const buf = new ArrayBuffer(ResourceDir.COPY_CHUNK);
      while (true) {
        if (cancelled !== null && cancelled()) {
          return -1;
        }
        const n: number = await fileIo.read(src.fd, buf);
        if (n <= 0) {
          break;
        }
        await fileIo.write(out.fd, buf.slice(0, n));
        total += n;
        if (onProgress !== null) {
          onProgress(total);
        }
      }
      return total;
    } finally {
      try {
        fileIo.closeSync(src);
      } catch (e) { /* 忽略 */ }
      if (out !== null) {
        try {
          fileIo.closeSync(out);
        } catch (e) { /* 忽略 */ }
      }
    }
  }

  /** sha256（十六进制小写）；算不了返回空串（清单没写 sha256 时根本不调） */
  static async sha256Of(path: string): Promise<string> {
    try {
      const h: string = await hash.hash(path, 'sha256');
      return h.toLowerCase();
    } catch (e) {
      return '';
    }
  }

  // ---------------- 子目录（App 尽力建，建不了就提示） ----------------

  private static tryMkdir(ref: string): boolean {
    try {
      fileIo.mkdirSync(ref);
      return true;
    } catch (e) {
      const err = e as BusinessError;
      // 13900015 = File exists：已存在就算成功
      return err.code === 13900015;
    }
  }

  /** 写一个 UTF-8 文本文件（ref 可为 URI 或真实路径）；失败返回 false */
  static writeText(ref: string, text: string): boolean {
    try {
      const f = fileIo.openSync(ref,
        fileIo.OpenMode.CREATE | fileIo.OpenMode.WRITE_ONLY | fileIo.OpenMode.TRUNC);
      try {
        fileIo.writeSync(f.fd, text);
      } finally {
        fileIo.closeSync(f);
      }
      return true;
    } catch (e) {
      return false;
    }
  }

  /** 路径/URI 是否存在（不抛异常） */
  private static existsQuiet(ref: string): boolean {
    try {
      return fileIo.accessSync(ref);
    } catch (e) {
      return false;
    }
  }

  /**
   * 一次性建齐资源目录结构并写 README（v3 / PACKER_HANDOFF §12.7）：
   *   Download/<rootFolderName>/{cards,live2d,models,mods} + README.txt（两 flavor 都是 Download/com.livetts.app）
   *
   * 幂等：已存在的目录 / README 不动（README 保留用户可能写下的备注），缺失的自动补建。
   * rootRef 可为 URI 或真实路径（DOWNLOAD 专属目录的授权由 Index 负责）。
   * ⚠️ `mkdirSync` 不支持 URI（SDK 只写 sandbox path），所以 URI 建失败时回落到 FileUri.path；
   * 两条都失败时**不抛异常**，返回失败项给 UI/diag（如 `live2d,README.txt 建不了/写不了`）。
   */
  static ensureLayout(rootRef: string): string {
    if (rootRef.length === 0) {
      return '资源目录为空';
    }
    const rootPath: string = ResourceDir.isUri(rootRef) ? ResourceDir.toFsPath(rootRef) : rootRef;
    const failed: string[] = [];
    for (let i = 0; i < ResourceDir.LAYOUT_SUBDIRS.length; i++) {
      const sub: string = ResourceDir.LAYOUT_SUBDIRS[i];
      if (ResourceDir.tryMkdir(ResourceDir.join(rootRef, sub))) {
        continue;
      }
      if (rootPath.length > 0 && rootPath !== rootRef
          && ResourceDir.tryMkdir(rootPath + '/' + sub)) {
        continue;
      }
      if (!ResourceDir.existsQuiet(ResourceDir.join(rootRef, sub))
          && !(rootPath.length > 0 && rootPath !== rootRef
            && ResourceDir.existsQuiet(rootPath + '/' + sub))) {
        failed.push(sub);
      }
    }
    // README：只在缺失时补写（用户可能在里面记过东西；不覆盖）
    const readmeRef: string = ResourceDir.join(rootRef, ResourceDir.README_NAME);
    let readmeThere: boolean = ResourceDir.existsQuiet(readmeRef);
    if (!readmeThere && rootPath.length > 0 && rootPath !== rootRef) {
      readmeThere = ResourceDir.existsQuiet(rootPath + '/' + ResourceDir.README_NAME);
    }
    if (!readmeThere) {
      let okReadme: boolean = ResourceDir.writeText(readmeRef, ResourceDir.readmeText());
      if (!okReadme && rootPath.length > 0 && rootPath !== rootRef) {
        okReadme = ResourceDir.writeText(rootPath + '/' + ResourceDir.README_NAME,
          ResourceDir.readmeText());
      }
      if (!okReadme) {
        failed.push(ResourceDir.README_NAME);
      }
    }
    return failed.length === 0 ? '' : failed.join(',') + ' 建不了/写不了';
  }

  /** 兼容旧调用名：等价于 ensureLayout（建齐四目录 + README）。 */
  static ensureSubdirs(rootUri: string): string {
    return ResourceDir.ensureLayout(rootUri);
  }

  // ---------------- index.json 清单 ----------------

  /** 读 `<rootUri>/index.json`；读不到/不是合法 JSON 都返回 null（A 级能列目录时不需要它） */
  static readIndex(rootUri: string): RootIndex | null {
    if (rootUri.length === 0) {
      return null;
    }
    try {
      const txt: string = ResourceDir.readText(
        ResourceDir.join(rootUri, ResourceDir.INDEX_NAME), 512 * 1024);
      return JSON.parse(txt) as RootIndex;
    } catch (e) {
      return null;
    }
  }

  private static countOf(list: Array<RootIndexEntry> | undefined): number {
    return list === undefined ? 0 : list.length;
  }

  /** 清单项 → 规范化候选（按后缀过滤；size 缺省 -1） */
  static itemsOf(list: Array<RootIndexEntry> | undefined, suffix: string): RootItem[] {
    const out: RootItem[] = [];
    if (list === undefined) {
      return out;
    }
    for (let i = 0; i < list.length; i++) {
      const e: RootIndexEntry = list[i];
      const name: string = e.name === undefined ? '' : e.name;
      if (name.length === 0 || name.indexOf('/') >= 0 || name === '.' || name === '..') {
        // 名单里只允许文件名：'/' 会拼出目录树外的路径，直接丢
        continue;
      }
      if (suffix.length > 0 && !name.toLowerCase().endsWith(suffix)) {
        continue;
      }
      const it: RootItem = new RootItem();
      it.name = name;
      it.size = e.size === undefined ? -1 : e.size;
      it.sha256 = e.sha256 === undefined ? '' : e.sha256.toLowerCase();
      out.push(it);
    }
    return out;
  }

  /** cards/ 下的候选 .lcard：优先枚举（A），枚举不了读清单（B） */
  static listCards(rootUri: string): RootItem[] {
    const out: RootItem[] = [];
    const dir: string = ResourceDir.join(rootUri, ResourceDir.SUB_CARDS);
    const listed: ListResult = ResourceDir.listDir(dir);
    ResourceDir.lastListDetail = listed.detail;
    if (listed.via !== 'none') {
      for (let i = 0; i < listed.names.length; i++) {
        const n: string = listed.names[i];
        if (!n.toLowerCase().endsWith('.lcard')) {
          continue;
        }
        const it: RootItem = new RootItem();
        it.name = n;
        it.size = ResourceDir.sizeOf(dir + '/' + n);
        out.push(it);
      }
      return out;
    }
    const idx: RootIndex | null = ResourceDir.readIndex(rootUri);
    if (idx === null) {
      return out;
    }
    return ResourceDir.itemsOf(idx.cards, '.lcard');
  }

  /** models/ 下的候选 .gguf（同样是 A 枚举 / B 清单） */
  static listModels(rootUri: string): RootItem[] {
    const out: RootItem[] = [];
    const dir: string = ResourceDir.join(rootUri, ResourceDir.SUB_MODELS);
    const listed: ListResult = ResourceDir.listDir(dir);
    if (listed.via !== 'none') {
      for (let i = 0; i < listed.names.length; i++) {
        const n: string = listed.names[i];
        if (!n.toLowerCase().endsWith('.gguf')) {
          continue;
        }
        const it: RootItem = new RootItem();
        it.name = n;
        it.size = ResourceDir.sizeOf(dir + '/' + n);
        out.push(it);
      }
      return out;
    }
    const idx: RootIndex | null = ResourceDir.readIndex(rootUri);
    if (idx === null) {
      return out;
    }
    return ResourceDir.itemsOf(idx.models, '.gguf');
  }

  // ---------------- 能力探针（结果写 diag.log，靠 `hdc shell cat` 判断） ----------------

  private static tryListText(tag: string, ref: string, convertPath: boolean): string {
    const target: string = convertPath ? ResourceDir.toFsPath(ref) : ref;
    if (target.length === 0) {
      return 'probe ' + tag + ' = fail(convert empty)';
    }
    try {
      const names: string[] = fileIo.listFileSync(target);
      return 'probe ' + tag + ' = ok(' + names.length + ' entries)';
    } catch (e) {
      const err = e as BusinessError;
      return 'probe ' + tag + ' = fail(code=' + err.code + ' ' + err.message + ')';
    }
  }

  /**
   * 一次性实测「这台机器上哪种读法可用」，拼成多行写进 diag.log。
   * A  = listFileSync(uri)          —— 期望失败（SDK 不支持 URI）
   * A2 = listFileSync(FileUri.path) —— **手机上的主路线**（实测可用）
   * B  = index.json                 —— 兜底
   */
  static probe(rootUri: string): string {
    const out: string[] = [];
    out.push(ResourceDir.tryListText('A(listFileSync uri)', rootUri, false));
    out.push(ResourceDir.tryListText('A2(listFileSync realpath)', rootUri, true));
    out.push(ResourceDir.tryListText('A-cards(listFileSync uri)',
      ResourceDir.join(rootUri, ResourceDir.SUB_CARDS), false));
    out.push(ResourceDir.tryListText('A2-cards(listFileSync realpath)',
      ResourceDir.join(rootUri, ResourceDir.SUB_CARDS), true));
    out.push(ResourceDir.tryListText('A-models(listFileSync uri)',
      ResourceDir.join(rootUri, ResourceDir.SUB_MODELS), false));
    try {
      ResourceDir.readText(ResourceDir.join(rootUri, ResourceDir.INDEX_NAME), 512 * 1024);
      const idx: RootIndex | null = ResourceDir.readIndex(rootUri);
      if (idx === null) {
        out.push('probe B(index.json) = fail(not valid json)');
      } else {
        out.push('probe B(index.json) = ok(cards=' + ResourceDir.countOf(idx.cards)
          + ' models=' + ResourceDir.countOf(idx.models) + ')');
      }
    } catch (e) {
      const err = e as BusinessError;
      out.push('probe B(index.json) = fail(code=' + err.code + ' ' + err.message + ')');
    }
    // stat 在 API22 起声称支持 URI，但 docs 授权目录上真机仍可能失败 —— 记下来
    try {
      const st = fileIo.statSync(rootUri);
      out.push('probe stat(uri) = ok(dir=' + st.isDirectory() + ' size=' + st.size + ')');
    } catch (e) {
      const err = e as BusinessError;
      out.push('probe stat(uri) = fail(code=' + err.code + ' ' + err.message + ')');
    }
    return out.join('\n');
  }

  // ---------------- 权限（持久化授权） ----------------

  static policiesOf(uri: string): Array<fileShare.PolicyInfo> {
    // 只申请读+写（和官方《授权持久化》示例一致）。
    // 为什么不要 CREATE_MODE（API 20 起有）：我们**不往公共目录写**任何东西
    // （mkdirSync 不支持 URI，建子目录的重任交给用户/推包脚本），多申请一个权限位
    // 只会多一个被系统判 INVALID_MODE 而整体持久化失败的风险。
    // 将来真要往里写，再补 fileShare.OperationMode.CREATE_MODE/DELETE_MODE。
    const info: fileShare.PolicyInfo = {
      uri: uri,
      operationMode: fileShare.OperationMode.READ_MODE | fileShare.OperationMode.WRITE_MODE
    };
    const arr: Array<fileShare.PolicyInfo> = [info];
    return arr;
  }

  private static canPersist(): boolean {
    return canIUse('SystemCapability.FileManagement.AppFileService.FolderAuthorization');
  }

  /** 选完目录立刻持久化；返回 '' 表示成功，否则是给用户看的失败原因 */
  static async persist(uri: string): Promise<string> {
    if (!ResourceDir.canPersist()) {
      return '本机不支持目录授权持久化（缺少 FolderAuthorization 系统能力）';
    }
    try {
      await fileShare.persistPermission(ResourceDir.policiesOf(uri));
      return '';
    } catch (e) {
      const err = e as BusinessError;
      return 'code=' + err.code + ' ' + err.message;
    }
  }

  /**
   * App 重启后必须「激活」已持久化的权限，否则 URI 仍然不可用。
   * 返回 '' = 已激活可用；否则是原因（'未持久化' 时让用户重新选目录）。
   */
  static async activate(uri: string): Promise<string> {
    if (!ResourceDir.canPersist()) {
      return '本机不支持目录授权持久化';
    }
    const policies: Array<fileShare.PolicyInfo> = ResourceDir.policiesOf(uri);
    try {
      const okArr: boolean[] = await fileShare.checkPersistentPermission(policies);
      if (okArr.length === 0 || !okArr[0]) {
        return '未持久化（需要重新选择目录）';
      }
      await fileShare.activatePermission(policies);
      return '';
    } catch (e) {
      const err = e as BusinessError;
      return 'code=' + err.code + ' ' + err.message;
    }
  }

  // ---------------- 选择器 ----------------

  /**
   * 选一个目录（FOLDER 模式）。
   *
   * ⚠️ 不要设 `authMode`：本机 SDK 注释写明它「can be used on 2-in-1 devices but has
   * no effect on other devices」，手机上无效；持久化统一交给 fileShare.persistPermission。
   * `multiAuthMode` 只对「一批文件」有意义（要 multiUriArray），我们不选文件。
   */
  static async pickFolder(ctx: common.Context): Promise<string> {
    const docPicker = new picker.DocumentViewPicker(ctx);
    const opt = new picker.DocumentSelectOptions();
    opt.selectMode = picker.DocumentSelectMode.FOLDER;
    // 只允许选一个根目录：多根会让「当前资源目录」变得不可判定
    opt.maxSelectNumber = 1;
    const uris: string[] = await docPicker.select(opt);
    return uris.length > 0 ? uris[0] : '';
  }

  /**
   * 取「本应用在 Download 下的专属子目录」——手机形态下的**唯一正确做法**。
   *
   * 为什么不用 pickFolder(FOLDER)：
   *   手机上手选目录拿到的授权是受限的，`fileShare.persistPermission` 报
   *   `13900001 Operation not permitted`、`mkdir(uri)` 报 `13900002`，
   *   整条路已被实测证伪（见 KNOWLEDGE.md §11）。
   *
   * DOWNLOAD 模式的行为：
   *   系统按 bundleName 分配一个固定的专属子目录（实测 `Download/com.livetts.app`），
   *   **不需要任何权限**，返回的目录可正常 mkdir / 读写 / listFileSync（真实路径）。
   *   首次调用时系统会弹一次确认窗，之后可复用（本类把路径存 download_dir.txt）。
   */
  static async pickDownloadDir(ctx: common.Context): Promise<string> {
    const docPicker = new picker.DocumentViewPicker(ctx);
    const saveOpt = new picker.DocumentSaveOptions();
    saveOpt.pickerMode = picker.DocumentPickerMode.DOWNLOAD;
    const uris: string[] = await docPicker.save(saveOpt);
    return (uris !== undefined && uris.length > 0) ? uris[0] : '';
  }

  // ---------------- 诊断日志 ----------------

  /** 写 filesDir/diag.log（和 Index.logDiag 同一个文件，靠 `hdc shell cat` 看真机结果） */
  static diag(filesDir: string, msg: string): void {
    // 2026-12-14：统一走异步队列；这里不再同步 open/write/close 卡 UI 线程。
    DiagLog.write(filesDir, msg);
  }

  // ---------------- 人格模型：公共目录 → 沙箱副本 ----------------

  private static copiedModelsFile(filesDir: string): string {
    return filesDir + '/persona/' + ResourceDir.COPIED_MODELS_NAME;
  }

  /** 记一笔「这份模型是从公共目录复制来的」（清除按钮只删这些） */
  private static recordCopiedModel(filesDir: string, name: string): void {
    try {
      fileIo.mkdirSync(filesDir + '/persona', true);
    } catch (e) { /* 已存在 */ }
    try {
      const p: string = ResourceDir.copiedModelsFile(filesDir);
      const old: string = ResourceDir.readTextQuiet(p);
      if (old.indexOf(name) >= 0) {
        return;
      }
      const f = fileIo.openSync(p,
        fileIo.OpenMode.CREATE | fileIo.OpenMode.READ_WRITE | fileIo.OpenMode.APPEND);
      try {
        fileIo.writeSync(f.fd, name + '\n');
      } finally {
        fileIo.closeSync(f);
      }
    } catch (e) { /* 记不上只是「清除按钮少删一个」，不影响加载 */ }
  }

  /** 选哪个模型：active.txt 指定 > persona.gguf > 最大（与 Index.findPersonaModel 同序） */
  private static chooseModel(items: RootItem[], filesDir: string): RootItem | null {
    const active: string = ResourceDir.readTextQuiet(filesDir + '/persona/active.txt').trim();
    if (active.length > 0) {
      for (let i = 0; i < items.length; i++) {
        if (items[i].name === active) {
          return items[i];
        }
      }
    }
    for (let i = 0; i < items.length; i++) {
      if (items[i].name === 'persona.gguf') {
        return items[i];
      }
    }
    let best: RootItem | null = null;
    for (let i = 0; i < items.length; i++) {
      if (best === null || items[i].size > best.size) {
        best = items[i];
      }
    }
    return best;
  }

  /**
   * 把公共目录里选中的 .gguf 复制进 `filesDir/persona/`，返回沙箱路径。
   *
   * 为什么必须复制：llama 的 `initModel(path)` 只认文件系统路径，而 URI→path 转出来的
   * `/storage/Users/currentUser/...` 在手机上是死路径（真机实测 /storage/Users 不存在）。
   * 缓存策略：同名且 size 相同 → 直接复用；变了 → 重拷。
   * 原子性：先写 `<name>.part`，校验后再 rename —— 半截文件永远不会被 llama 打开。
   *
   * @returns 沙箱绝对路径；'' = 公共目录没有可用模型 / 被取消 / 复制失败
   */
  static async resolveModel(rootUri: string, filesDir: string, log: (s: string) => void,
    onProgress: ((done: number, total: number) => void) | null,
    cancelled: (() => boolean) | null): Promise<string> {
    // 用户连着切两次模型（onPageShow 可能重入）会同时写同一个 .part → 锁一下
    if (ResourceDir.modelCopyBusy) {
      log('已有一个模型复制在进行，跳过本次');
      return '';
    }
    ResourceDir.modelCopyBusy = true;
    try {
      return await ResourceDir.resolveModelInner(rootUri, filesDir, log, onProgress, cancelled);
    } finally {
      ResourceDir.modelCopyBusy = false;
    }
  }

  /** resolveModel 的实际工作体 */
  private static async resolveModelInner(rootUri: string, filesDir: string, log: (s: string) => void,
    onProgress: ((done: number, total: number) => void) | null,
    cancelled: (() => boolean) | null): Promise<string> {
    if (rootUri.length === 0) {
      return '';
    }
    const items: RootItem[] = ResourceDir.listModels(rootUri);
    if (items.length === 0) {
      log('models/ 里没有 .gguf（枚举不可用且 index.json 也没写）');
      return '';
    }
    // 用户在人格页显式选过模型（active.txt），而那个文件只在沙箱里（不在公共目录）：
    // 这是「用户明确选择」，不能因为配置了资源目录就被公共目录的模型顶掉。
    const activeName: string = ResourceDir.readTextQuiet(filesDir + '/persona/active.txt').trim();
    if (activeName.length > 0 && fileIo.accessSync(filesDir + '/persona/' + activeName)) {
      let inPublic: boolean = false;
      for (let i = 0; i < items.length; i++) {
        if (items[i].name === activeName) {
          inPublic = true;
          break;
        }
      }
      if (!inPublic) {
        log('active.txt 指向沙箱里的 ' + activeName + '（公共目录没有同名文件），尊重用户选择');
        return '';
      }
    }
    const chosen: RootItem | null = ResourceDir.chooseModel(items, filesDir);
    if (chosen === null) {
      return '';
    }
    const src: string = ResourceDir.join(rootUri, ResourceDir.SUB_MODELS) + '/' + chosen.name;
    const dst: string = filesDir + '/persona/' + chosen.name;
    let size: number = chosen.size;
    if (size < 0) {
      size = ResourceDir.sizeOf(src);
    }
    log('候选 ' + chosen.name + ' size=' + size + '（共 ' + items.length + ' 个）');

    // 1) 已有同大小副本 → 直接用（2.4GB 不能每次开机都拷）
    const have: number = fileIo.accessSync(dst) ? ResourceDir.sizeOf(dst) : -1;
    if (have >= 0 && (size < 0 || have === size)) {
      log('复用沙箱副本 ' + chosen.name + '（' + have + 'B）');
      ResourceDir.recordCopiedModel(filesDir, chosen.name);
      return dst;
    }
    if (have >= 0) {
      log('沙箱副本大小 ' + have + ' 与源 ' + size + ' 不同，重新复制');
    }

    try {
      fileIo.mkdirSync(filesDir + '/persona', true);
    } catch (e) { /* 已存在 */ }
    const part: string = dst + '.part';
    ResourceDir.unlinkQuiet(part);
    const start: number = Date.now();
    let copied: number = 0;
    try {
      copied = await ResourceDir.copyAsync(src, part,
        (done: number) => {
          if (onProgress !== null) {
            onProgress(done, size);
          }
        }, cancelled);
    } catch (e) {
      const err = e as BusinessError;
      ResourceDir.unlinkQuiet(part);
      log('复制失败 code=' + err.code + ' ' + err.message);
      return '';
    }
    if (copied < 0) {
      ResourceDir.unlinkQuiet(part);
      log('复制已取消，已删除半截文件 ' + part);
      return '';
    }
    // 2) 清单里给了 sha256 才校验（2.4GB 算一次要几秒，默认不强制）
    if (chosen.sha256.length > 0) {
      const got: string = await ResourceDir.sha256Of(part);
      if (got.length === 0) {
        log('sha256 计算失败，跳过校验');
      } else if (got !== chosen.sha256) {
        ResourceDir.unlinkQuiet(part);
        log('sha256 不匹配（期望 ' + chosen.sha256 + '，实际 ' + got + '），已丢弃');
        return '';
      } else {
        log('sha256 校验通过');
      }
    }
    try {
      fileIo.renameSync(part, dst);
    } catch (e) {
      const err = e as BusinessError;
      ResourceDir.unlinkQuiet(part);
      log('rename 失败 code=' + err.code + ' ' + err.message);
      return '';
    }
    log('已复制 ' + chosen.name + ' ' + copied + 'B，用时 ' + (Date.now() - start) + 'ms');
    ResourceDir.recordCopiedModel(filesDir, chosen.name);
    return dst;
  }

  /**
   * 删掉「从公共目录复制进来的模型」+ 残留半截 .part；用户自己导入的模型绝不动。
   *
   * **正在使用的那一份不删**（`persona/active.txt` 指向的文件名）：
   *  - llama 已经 mmap 着它，删掉当前进程照样跑，但下次启动要重新复制 2 GB；
   *  - 用户点「清理」的本意是腾空间，不是把正在用的模型弄没；
   *  - 如果恰好在复制中途点清理，还可能删掉 .part 让本次复制失败。
   * 被跳过的名字会写回 stamp，保证它下次仍被认成「复制来的」，不会变成清不掉的孤儿。
   *
   * `.part` 只删「5 分钟没动过」的：正在复制的那份 mtime 一直在更新，
   * 不能被当成残留删掉（这是之前的隐患）。
   */
  static clearCopiedModels(filesDir: string): string {
    const persona: string = filesDir + '/persona';
    const stampPath: string = ResourceDir.copiedModelsFile(filesDir);
    const active: string = ResourceDir.readTextQuiet(persona + '/active.txt').trim();
    const names: string[] = ResourceDir.readTextQuiet(stampPath).split('\n');
    let removed: number = 0;
    let bytes: number = 0;
    let keptActive: string = '';
    for (let i = 0; i < names.length; i++) {
      const n: string = names[i].trim();
      // 只认纯文件名：防止 stamp 被人改成 ../xxx 删到别处
      if (n.length === 0 || n.indexOf('/') >= 0 || n === '.' || n === '..') {
        continue;
      }
      if (n === active) {
        keptActive = n;     // 正在用，跳过并留在 stamp 里
        continue;
      }
      const p: string = persona + '/' + n;
      const sz: number = ResourceDir.sizeOf(p);
      try {
        fileIo.unlinkSync(p);
        removed++;
        if (sz > 0) {
          bytes += sz;
        }
      } catch (e) { /* 已经不在了 */ }
    }
    // stamp：还有被跳过的名字就写回，否则整份删掉
    if (keptActive.length > 0) {
      try {
        const f = fileIo.openSync(stampPath,
          fileIo.OpenMode.CREATE | fileIo.OpenMode.WRITE_ONLY | fileIo.OpenMode.TRUNC);
        try {
          fileIo.writeSync(f.fd, keptActive);
        } finally {
          fileIo.closeSync(f);
        }
      } catch (e) { /* 写不进也不影响本次清理，只是下次会把这份算成孤儿 */ }
    } else {
      ResourceDir.unlinkQuiet(stampPath);
    }
    // 顺手清掉上次取消/失败留下的半截文件；5 分钟内还在变的说明可能正在写，跳过
    const staleBefore: number = Date.now() - 5 * 60 * 1000;
    try {
      const rest: string[] = fileIo.listFileSync(persona);
      for (let i = 0; i < rest.length; i++) {
        if (!rest[i].endsWith('.part')) {
          continue;
        }
        const partPath: string = persona + '/' + rest[i];
        let mtime: number = 0;
        try {
          mtime = fileIo.statSync(partPath).mtime * 1000;
        } catch (e) { /* stat 不到就按残留处理 */ }
        if (mtime > staleBefore) {
          continue;   // 可能正在复制，别动
        }
        ResourceDir.unlinkQuiet(partPath);
      }
    } catch (e) { /* 目录不存在 */ }
    const mb: number = Math.floor(bytes / (1024 * 1024));
    let msg: string = '已删除 ' + removed + ' 个复制来的模型（约 ' + mb
      + ' MB）；沙箱里自己导入的模型没动';
    if (keptActive.length > 0) {
      msg += '；正在使用的 ' + keptActive + ' 已保留';
    }
    return msg;
  }
}

/**
 * 角色卡管理。
 *
 * 两个来源：
 *  - **内置卡**：`rawfile/cards/<id>/card.json`，随 App 打包（至少带一张示例）
 *  - **用户卡**：`filesDir/cards/<id>/card.json`，由用户导入 zip 解压而来
 *
 * 当前激活哪张卡记在 `filesDir/cards/active.txt`，重启后恢复。
 */
export class CardManager {
  /**
   * 客户端支持的 .lcard 格式版本上限。
   *
   * v3 = 卡 v3 协议（format lcard / version 3）：Live2D 模型不再随卡分发，
   * 卡里只用 `contents.live2dHint` 给匹配线索（`PACKER_HANDOFF.md §12`）。
   * v1（live2d + vits）/ v2（avatar + voice）继续**只读兼容**（含 v2 内嵌 live2d：
   * 导入时保留并在沙箱里照旧加载，不强制迁移；v3 起才拒绝内嵌 live2d）。
   */
  static readonly SUPPORTED_FORMAT_VERSION: number = 3;

  /** 认识的外观类型（扩展点，见 LcardAvatarEntry） */
  static readonly KNOWN_AVATAR_TYPES: string[] = ['live2d', 'vrm', 'gltf', 'spine', 'pmx'];
  /** 真正实现了的外观类型 —— 目前只有 live2d（PMX 走上下文的 `anim` 块，不是 avatar） */
  static readonly SUPPORTED_AVATAR_TYPES: string[] = ['live2d'];
  /**
   * 认识的 anim 块类型。PMX 是公开交换格式（自研解析器，不分发第三方运行时），
   * 所以它是**已实现**的；v3 协议允许写 gltf / image（先给明确「暂不支持」而不是「未知」），
   * live2d 不在白名单里（另有专门报错：Live2D 模型请单独导入到 live2d/ 目录）。
   */
  static readonly KNOWN_ANIM_TYPES: string[] = ['pmx', 'gltf', 'image'];
  /** 真正实现了的 anim 类型 */
  static readonly SUPPORTED_ANIM_TYPES: string[] = ['pmx'];
  /** 2026-12-17：syncPublicCards 结果里最多列出多少条失败详情（其余折叠成计数；完整原因逐条进 diag） */
  static readonly SYNC_FAILURE_MAX: number = 6;
  /**
   * v3 / PACKER_HANDOFF §12.2：角色卡里出现 Live2D 模型时的统一拒绝文案。
   * 校验器（validateManifest）和闸门（verify-card-v3.mjs）都按这句断言。
   */
  static readonly LIVE2D_IN_CARD_ERROR: string = '这张卡内嵌了 Live2D 模型：Live2D 模型请单独导入到 live2d/ 目录（在角色卡页的「外观绑定」里选择）';

  /**
   * 进程级导入锁。
   *
   * 为什么需要：`cards/_import` 是**全局共享**的临时目录，而现在有三条路会调 install()
   * —— 用户手动「＋添加」、角色卡页自动同步、首页 boot 后台同步。三条路一旦并发，
   * 会互相删对方正在解压的临时目录，最后解出一张残缺的卡（甚至 id 冲突）。
   * 锁只在单进程内有效，够用：App 只有一个进程。
   */
  private static importBusy: boolean = false;

  private ctx: common.Context;
  private cardsDir: string;

  /** 公共资源目录 URI（空串 = 未设置，行为与旧版完全一致：只读沙箱） */
  private rootUri: string = '';

  /**
   * 卡片索引：id → 元数据。**这是「装了哪些卡」的唯一真相**（落盘 `files/cards/index.json`）。
   *
   * 为什么是 Map 而不是每次扫目录：UI 每次进页面都 listAll()，而「这是不是公共目录来的」
   * 「来源 zip 变没变」这些信息在目录里根本读不到。以前靠 `.from_root.json`（按 zip 名）
   * 补救，换个目录就全丢 —— 重复卡就是这么来的。索引按 id 存，和目录一一对应。
   */
  private index: Map<string, CardIndexEntry> = new Map<string, CardIndexEntry>();
  /** 墓碑：用户删掉的来源 zip（同名同大小不再自动导入，避免「删了又回来」） */
  private tombstones: CardTombstone[] = [];
  /** 当前激活卡 id（索引里的 active；空串 = 一张卡都没有） */
  private activeId: string = '';
  /** 卡 ↔ Live2D 模型绑定（index.json.avatarBinding；用户选择优先） */
  private avatarBindings: Map<string, AvatarBinding> = new Map<string, AvatarBinding>();
  /** 用户拒绝过自动绑定提示的卡 id（不再自动绑定 / 再提示） */
  private avatarDismissed: string[] = [];

  // 内置卡清单（`builtins`）已随内置资产一起删除：本版 App 包里没有任何 rawfile 角色卡，
  // 所有角色都来自 `files/cards/<id>/`（用户导入 / 公共目录同步）。

  constructor(ctx: common.Context) {
    this.ctx = ctx;
    this.cardsDir = ctx.filesDir + '/cards';
    try {
      if (!fileIo.accessSync(this.cardsDir)) {
        fileIo.mkdirSync(this.cardsDir, true);
      }
    } catch (e) { /* 已存在 */ }
    // 公共资源目录是「可选功能」：配置读不到就当作没设置，不能挡住卡片列表
    this.rootUri = ResourceDir.readRoot(ctx.filesDir);
    // 顺序有意义：先把旧格式记录迁进索引，再清重复目录，最后让索引和磁盘对账。
    //  1) 迁移：.from_root.json + active.txt → index.json（只读一次，迁完改名）
    //  2) 清理：`<id>_1` / `<id>_2` 这种同 id 副本 + 上次安装的残留（.tmp_/.old_）
    //  3) 对账：索引里有但目录没了 → 删条目；目录里有但索引没有 → 收编
    // 三步都必须容错：任何一步失败都只写 diag，绝不能让 CardManager 构造失败
    // （构造失败 = 整个 App 起不来 / 角色卡页白屏）。
    this.loadIndex();
    this.cleanupDuplicates();
    this.reconcileIndex();
  }

  getCardsDir(): string {
    return this.cardsDir;
  }

  // ---------------- 公共资源目录（Download/com.livetts.app） ----------------

  /** 当前资源目录 URI（空串 = 未设置） */
  getRootUri(): string {
    return this.rootUri;
  }

  /**
   * 设置资源目录（传空串 = 清除，回到旧行为）。
   *
   * 持久化只有 `filesDir/root_dir.txt` 一处：用户手工删掉它就能回到
   * 「只读沙箱 + 内置」，不需要在 UI 里点来点去。
   *
   * ★ 2026-12-13：这里**不再清空导入记录**。以前清空 `.from_root.json` 是为了「换目录后
   * 同名 zip 不被误判成已导入」，代价是每换一次目录就把所有卡重装一遍，而安装逻辑
   * 遇到同名 id 会加 `_1` → 重复卡。现在导入记录是**按卡片身份（manifest.id）**存的，
   * 换目录只影响「这次从哪个目录读 zip」，不影响「这个 id 装过没有」；
   * 来源 zip 变了（size 不同）由 syncPublicCards 按 size 判断重新装。
   */
  setRootUri(uri: string): boolean {
    const clean: string = uri.replace(/^\uFEFF/, '').trim();
    if (!ResourceDir.writeRoot(this.ctx.filesDir, clean)) {
      return false;
    }
    this.rootUri = clean;
    return true;
  }

  // ---------------- 卡片索引（files/cards/index.json） ----------------

  /** 索引文件路径 */
  getIndexPath(): string {
    return this.cardsDir + '/index.json';
  }

  /** 索引里的条目（没有返回 null）；UI/测试只读用（2026-12-17：先以磁盘为准刷新，旧实例不返回旧快照） */
  indexEntry(id: string): CardIndexEntry | null {
    this.reloadIndexFromDisk();
    return this.entryOf(id);
  }

  /** 内部读：不刷新磁盘的条目查询（调用方已 reload，或正在 saveIndex/applyRawIndex 中） */
  private entryOf(id: string): CardIndexEntry | null {
    const e: CardIndexEntry | undefined = this.index.get(id);
    return e === undefined ? null : e;
  }

  /** 索引里所有 id（排好序，UI/日志稳定；先以磁盘为准刷新） */
  indexIds(): string[] {
    this.reloadIndexFromDisk();
    return this.sortedIds();
  }

  /** 内部读：排序后的内存索引 id（不刷新磁盘） */
  private sortedIds(): string[] {
    const ids: string[] = Array.from(this.index.keys());
    ids.sort();
    return ids;
  }

  /** 索引里的卡数量（先以磁盘为准刷新） */
  indexCount(): number {
    this.reloadIndexFromDisk();
    return this.index.size;
  }

  // ---------------- 卡 ↔ Live2D 绑定（index.json.avatarBinding） ----------------

  /** 读一张卡的绑定；没有返回 null。返回的是副本，调用方改它不会影响索引。 */
  getAvatarBinding(cardId: string): AvatarBinding | null {
    const b: AvatarBinding | undefined = this.avatarBindings.get(cardId);
    if (b === undefined || b.modelId.length === 0) {
      return null;
    }
    return CardManager.copyBinding(b);
  }

  private static copyBinding(b: AvatarBinding): AvatarBinding {
    const c: AvatarBinding = new AvatarBinding();
    c.modelId = b.modelId;
    c.confidence = b.confidence;
    c.basis = b.basis.slice();
    c.boundAt = b.boundAt;
    c.source = b.source;
    c.confirmed = b.confirmed;
    return c;
  }

  /** index.json 的原始绑定项 → AvatarBinding；缺 modelId 返回 null */
  private static avatarBindingFromRaw(r: RawAvatarBinding | undefined): AvatarBinding | null {
    if (r === undefined) {
      return null;
    }
    const id: string = (r.modelId !== undefined && r.modelId.length > 0)
      ? r.modelId : (r.live2d !== undefined ? r.live2d : '');
    if (id.length === 0) {
      return null;
    }
    const b: AvatarBinding = new AvatarBinding();
    b.modelId = id;
    b.confidence = r.confidence !== undefined ? r.confidence : 'low';
    b.basis = r.basis !== undefined ? r.basis.slice() : [];
    b.boundAt = r.boundAt !== undefined ? r.boundAt : '';
    b.source = r.source !== undefined ? r.source : 'auto';
    b.confirmed = r.confirmed === true;
    return b;
  }

  /** 当前有绑定的卡 id（排序；UI / 测试只读用） */
  avatarBindingIds(): string[] {
    const ids: string[] = Array.from(this.avatarBindings.keys());
    ids.sort();
    return ids;
  }

  /**
   * 写入 / 覆盖一张卡的绑定（用户选择、自动匹配、确认弹窗都走这里）。
   *
   * source：'user'（用户手选 / 确认）| 'auto'（App 自动匹配）| 'packager'（bindings.json）。
   * 'user' 自动视为已确认，并清除这张卡的「拒绝自动绑定」标记。
   */
  setAvatarBinding(cardId: string, modelId: string, source: string, confidence: string,
    basis: string[]): boolean {
    this.reloadIndexFromDisk();          // 2026-12-17：先读后写，别把别人新装的卡/active 覆盖掉
    if (cardId.length === 0 || modelId.length === 0) {
      return false;
    }
    const b: AvatarBinding = new AvatarBinding();
    b.modelId = modelId;
    b.confidence = confidence.length > 0 ? confidence : 'low';
    b.basis = basis.slice();
    b.source = source;
    b.confirmed = source === 'user';
    b.boundAt = new Date().toISOString();
    this.avatarBindings.set(cardId, b);
    if (source === 'user') {
      this.avatarDismissed = this.avatarDismissed.filter((id: string) => id !== cardId);
    }
    this.saveIndex();
    ResourceDir.diag(this.ctx.filesDir, 'avatarBinding: ' + cardId + ' -> ' + modelId
      + ' source=' + source + ' confidence=' + b.confidence + ' basis=' + b.basis.join('/'));
    return true;
  }

  /** 解除绑定（不加进拒绝名单：之后同步的自动匹配仍可重新建议） */
  clearAvatarBinding(cardId: string): boolean {
    this.reloadIndexFromDisk();
    if (!this.avatarBindings.has(cardId)) {
      return false;
    }
    this.avatarBindings.delete(cardId);
    this.saveIndex();
    return true;
  }

  /**
   * 用户拒绝一次自动绑定（切卡确认弹窗里点「暂不绑定」）或手动解除绑定：
   * 清掉这张卡的绑定并记住它，之后不再自动绑定 / 不再弹窗；用户仍可手动绑定（source='user' 会清掉拒绝标记）。
   */
  declineAvatarBinding(cardId: string): void {
    this.reloadIndexFromDisk();
    this.avatarBindings.delete(cardId);
    if (this.avatarDismissed.indexOf(cardId) < 0) {
      this.avatarDismissed.push(cardId);
    }
    this.saveIndex();
  }

  /** 这张卡是否被用户拒绝过自动绑定 */
  isAvatarDismissed(cardId: string): boolean {
    return this.avatarDismissed.indexOf(cardId) >= 0;
  }

  /**
   * 合并外部绑定表（`live2d/bindings.json`）进 index.avatarBinding：
   *  - **用户选择优先**：已有 source='user' 或 confirmed=true 的绑定绝不被覆盖；
   *  - 被用户拒绝过的卡跳过；
   *  - 其余按 incoming 写入：incoming.source='user' → user（confirmed），否则 packager（未确认）。
   * 返回实际写入条数（0 = 无变化，不写盘）。
   */
  mergeAvatarBindings(incoming: Map<string, AvatarBinding>): number {
    this.reloadIndexFromDisk();
    let applied: number = 0;
    const ids: string[] = Array.from(incoming.keys());
    ids.sort();
    for (let i = 0; i < ids.length; i++) {
      const cardId: string = ids[i];
      const inc: AvatarBinding | undefined = incoming.get(cardId);
      if (inc === undefined || inc.modelId.length === 0) {
        continue;
      }
      if (this.avatarDismissed.indexOf(cardId) >= 0) {
        continue;
      }
      const cur: AvatarBinding | undefined = this.avatarBindings.get(cardId);
      if (cur !== undefined && (cur.source === 'user' || cur.confirmed)) {
        continue;
      }
      const b: AvatarBinding = CardManager.copyBinding(inc);
      b.source = inc.source === 'user' ? 'user' : 'packager';
      b.confirmed = inc.source === 'user';
      if (b.boundAt.length === 0) {
        b.boundAt = new Date().toISOString();
      }
      this.avatarBindings.set(cardId, b);
      applied++;
    }
    if (applied > 0) {
      this.saveIndex();
      ResourceDir.diag(this.ctx.filesDir, 'avatarBinding: 合并外部绑定 ' + applied + ' 条');
    }
    return applied;
  }

  /**
   * 读 `index.json` + 一次性迁移旧记录。
   *
   * 迁移内容：
   *  - `.from_root.json` 的每条 stamp → 索引条目（目录还在才收），removed=true → 墓碑；
   *  - `active.txt` 的内容 → 索引的 active；
   *  - 迁移完把这两个旧文件改名成 `*.migrated`（点开头的隐藏文件名，不再参与判断，
   *    但保留现场，方便出问题时人工回看）。
   * 索引已存在时**不迁移**（避免把用户后来删掉的卡又复活）。
   */
  private loadIndex(): void {
    const file: string = this.getIndexPath();
    let loaded: boolean = false;
    if (fileIo.accessSync(file)) {
      try {
        const raw: RawCardIndex = JSON.parse(this.readFileText(file)) as RawCardIndex;
        this.applyRawIndex(raw);
        loaded = true;
        ResourceDir.diag(this.ctx.filesDir, 'index: 读到 ' + this.index.size
          + ' 张卡 active=' + (this.activeId.length > 0 ? this.activeId : '-'));
      } catch (e) {
        // JSON 坏了：不删文件（留下现场），按「没索引」重建（见下面的对账）
        ResourceDir.diag(this.ctx.filesDir, 'index: 解析失败，按空索引重建（原文件保留）');
      }
    }
    if (!loaded) {
      // 没有索引 / 索引坏了 → 从旧格式迁移（老用户升级只走这一条路）
      this.migrateLegacyRecords();
      this.saveIndex();
    }
  }

  /**
   * 2026-12-17：多实例安全 —— 每次写盘/关键读之前**以磁盘 index.json 为准刷新内存**。
   *
   * 背景（真机验收）：Index / CardPicker / Cards / ModelPicker 各持一个 CardManager。
   * 旧实例的 index 快照在 `saveIndex()` 时会把别人新装的条目（以及 sourceZip / size /
   * installedAt）整份覆盖 → 下次同步把已装卡当「未装」重新 install 145MB。
   * 所有公开修改入口先调本方法（先读后写）：active / 绑定 / 删除 / 安装都只改最新磁盘状态的副本。
   * 只读、不写盘、不迁移；读不到 / 坏 JSON 时保持当前内存（返回 false）。
   */
  private reloadIndexFromDisk(): boolean {
    const file: string = this.getIndexPath();
    if (!fileIo.accessSync(file)) {
      return false;
    }
    try {
      const raw: RawCardIndex = JSON.parse(this.readFileText(file)) as RawCardIndex;
      this.applyRawIndex(raw);
      return true;
    } catch (e) {
      return false;
    }
  }

  /** 把磁盘 index.json 的原始结构灌进内存（loadIndex / reloadIndexFromDisk 共用；不写盘、不迁移） */
  private applyRawIndex(raw: RawCardIndex): void {
    this.index.clear();
    this.tombstones = [];
    this.avatarBindings.clear();
    this.avatarDismissed = [];
    this.activeId = raw.active === undefined ? '' : raw.active;
    const cards: Record<string, RawIndexEntry> | undefined = raw.cards;
    if (cards !== undefined) {
      const ids: string[] = Object.keys(cards);
      for (let i = 0; i < ids.length; i++) {
        const r: RawIndexEntry = cards[ids[i]];
        const e: CardIndexEntry = new CardIndexEntry();
        e.name = r.name === undefined ? ids[i] : r.name;
        e.manifestHash = r.manifestHash === undefined ? '' : r.manifestHash;
        e.installedAt = r.installedAt === undefined ? '' : r.installedAt;
        e.sourceZip = r.sourceZip === undefined ? '' : r.sourceZip;
        e.sourceSize = r.sourceSize === undefined ? -1 : r.sourceSize;
        e.size = r.size === undefined ? 0 : r.size;
        e.fromRoot = r.fromRoot === true;
        this.index.set(ids[i], e);
      }
    }
    const rm: Array<RawTombstone> | undefined = raw.removed;
    if (rm !== undefined) {
      for (let i = 0; i < rm.length; i++) {
        const r: RawTombstone = rm[i];
        const t: CardTombstone = new CardTombstone();
        t.name = r.name === undefined ? '' : r.name;
        t.size = r.size === undefined ? -1 : r.size;
        if (t.name.length > 0) {
          this.tombstones.push(t);
        }
      }
    }
    // v3：avatarBinding（卡 ↔ Live2D 模型）+ avatarDismissed（拒绝过的自动绑定）
    const ab: Record<string, RawAvatarBinding> | undefined = raw.avatarBinding;
    if (ab !== undefined) {
      const bids: string[] = Object.keys(ab);
      for (let i = 0; i < bids.length; i++) {
        const parsed: AvatarBinding | null = CardManager.avatarBindingFromRaw(ab[bids[i]]);
        if (parsed !== null) {
          this.avatarBindings.set(bids[i], parsed);
        }
      }
    }
    const dismissed: string[] | undefined = raw.avatarDismissed;
    if (dismissed !== undefined) {
      for (let i = 0; i < dismissed.length; i++) {
        if (dismissed[i].length > 0 && this.avatarDismissed.indexOf(dismissed[i]) < 0) {
          this.avatarDismissed.push(dismissed[i]);
        }
      }
    }
  }

  /**
   * 把 `.from_root.json` + `active.txt` 迁进索引（只在没有 index.json 时调用）。
   *
   * 迁移策略：**只收目录还在的卡**。stamp 里有、目录已经没了的 id 直接丢（那是历史垃圾），
   * 免得索引里出现一批「指向不存在目录」的条目。removed=true 的变成墓碑，
   * 这样用户之前删掉的卡不会被下一次同步复活。
   */
  private migrateLegacyRecords(): void {
    const stampPath: string = this.cardsDir + '/' + ResourceDir.CARD_STAMP_NAME;
    let stamps: RootCardStamp[] = [];
    if (fileIo.accessSync(stampPath)) {
      try {
        stamps = JSON.parse(this.readFileText(stampPath)) as RootCardStamp[];
      } catch (e) {
        stamps = [];
        ResourceDir.diag(this.ctx.filesDir, 'index: 旧 .from_root.json 解析失败，跳过迁移');
      }
    }
    let migrated: number = 0;
    for (let i = 0; i < stamps.length; i++) {
      const s: RootCardStamp = stamps[i];
      const sname: string = s.name !== undefined ? s.name : '';
      const sid: string = s.id !== undefined ? s.id : '';
      const ssize: number = s.size !== undefined ? s.size : -1;
      if (sname.length === 0 || sid.length === 0) {
        continue;
      }
      if (s.removed === true) {
        this.addTombstone(sname, ssize);
        continue;
      }
      const dir: string = this.cardsDir + '/' + sid;
      // 迁移后目录名可能还带 `_1` 后缀（旧 bug 的产物）：cleanupDuplicates 随后会把它删掉，
      // 所以这里按「目录名」收一条，等对账步骤再按真实 id 改名/丢弃 —— 迁移不猜。
      if (!fileIo.accessSync(dir) || !fileIo.accessSync(dir + '/card.json')) {
        continue;
      }
      if (this.index.has(sid)) {
        continue;
      }
      const e: CardIndexEntry = new CardIndexEntry();
      e.name = sid;
      e.installedAt = '';
      e.sourceZip = sname;
      e.sourceSize = ssize;
      e.size = this.dirBytes(dir);
      e.fromRoot = true;
      this.index.set(sid, e);
      migrated++;
    }
    // 迁移来的条目补一次 name / manifestHash（从 card.json 读，失败就留空）
    const ids: string[] = this.sortedIds();
    for (let i = 0; i < ids.length; i++) {
      const e: CardIndexEntry | null = this.entryOf(ids[i]);
      if (e === null) {
        continue;
      }
      try {
        const raw: RawCardJson = JSON.parse(this.readFileText(this.cardsDir + '/' + ids[i] + '/card.json')) as RawCardJson;
        if (raw.name !== undefined && raw.name.length > 0) {
          e.name = raw.name;
        }
        if (e.installedAt.length === 0) {
          e.installedAt = this.dirMtimeIso(this.cardsDir + '/' + ids[i]);
        }
      } catch (e2) { /* 读不到就保持默认 */ }
    }
    const activePath: string = this.cardsDir + '/active.txt';
    if (this.activeId.length === 0 && fileIo.accessSync(activePath)) {
      const a: string = ResourceDir.readTextQuiet(activePath).trim();
      if (a.length > 0 && this.index.has(a)) {
        this.activeId = a;
      }
    }
    if (stamps.length > 0) {
      try {
        fileIo.renameSync(stampPath, stampPath + '.migrated');
      } catch (e) { /* 改名失败不影响（下次启动又迁移一遍，幂等） */ }
    }
    if (this.activeId.length === 0 && fileIo.accessSync(activePath)) {
      // active 指向的卡不在索引里（多半已经删了）：不迁移
      try {
        fileIo.renameSync(activePath, activePath + '.migrated');
      } catch (e) { /* 忽略 */ }
    }
    ResourceDir.diag(this.ctx.filesDir, 'index: 迁移完成 cards=' + this.index.size
      + ' removed=' + this.tombstones.length + ' active=' + (this.activeId.length > 0 ? this.activeId : '-'));
  }

  /** 写 index.json（原子：先写 index.json.tmp 再 rename 覆盖） */
  private saveIndex(): void {
    const ids: string[] = this.sortedIds();
    const parts: string[] = [];
    for (let i = 0; i < ids.length; i++) {
      const e: CardIndexEntry | null = this.entryOf(ids[i]);
      if (e === null) {
        continue;
      }
      parts.push(JSON.stringify(ids[i]) + ':{'
        + '"name":' + JSON.stringify(e.name)
        + ',"manifestHash":' + JSON.stringify(e.manifestHash)
        + ',"installedAt":' + JSON.stringify(e.installedAt)
        + ',"sourceZip":' + JSON.stringify(e.sourceZip)
        + ',"sourceSize":' + e.sourceSize
        + ',"size":' + e.size
        + ',"fromRoot":' + (e.fromRoot ? 'true' : 'false')
        + '}');
    }
    const rm: string[] = [];
    for (let i = 0; i < this.tombstones.length; i++) {
      rm.push('{"name":' + JSON.stringify(this.tombstones[i].name)
        + ',"size":' + this.tombstones[i].size + '}');
    }
    // v3：卡 ↔ Live2D 模型绑定。保留 `live2d` 别名（= modelId），兼容设计稿里的字段名。
    const bindIds: string[] = Array.from(this.avatarBindings.keys());
    bindIds.sort();
    const bindParts: string[] = [];
    for (let i = 0; i < bindIds.length; i++) {
      const b: AvatarBinding | undefined = this.avatarBindings.get(bindIds[i]);
      if (b === undefined || b.modelId.length === 0) {
        continue;
      }
      bindParts.push(JSON.stringify(bindIds[i]) + ':{'
        + '"modelId":' + JSON.stringify(b.modelId)
        + ',"live2d":' + JSON.stringify(b.modelId)
        + ',"confidence":' + JSON.stringify(b.confidence)
        + ',"basis":' + JSON.stringify(b.basis)
        + ',"boundAt":' + JSON.stringify(b.boundAt)
        + ',"source":' + JSON.stringify(b.source)
        + ',"confirmed":' + (b.confirmed ? 'true' : 'false')
        + '}');
    }
    const disParts: string[] = [];
    for (let i = 0; i < this.avatarDismissed.length; i++) {
      disParts.push(JSON.stringify(this.avatarDismissed[i]));
    }
    const text: string = '{\n'
      + '  "version": 1,\n'
      + '  "active": ' + JSON.stringify(this.activeId) + ',\n'
      + '  "cards": {' + (parts.length > 0 ? '\n    ' + parts.join(',\n    ') + '\n  ' : '') + '},\n'
      + '  "removed": [' + (rm.length > 0 ? '\n    ' + rm.join(',\n    ') + '\n  ' : '') + '],\n'
      + '  "avatarBinding": {'
      + (bindParts.length > 0 ? '\n    ' + bindParts.join(',\n    ') + '\n  ' : '') + '},\n'
      + '  "avatarDismissed": ['
      + (disParts.length > 0 ? '\n    ' + disParts.join(',\n    ') + '\n  ' : '') + ']\n'
      + '}\n';
    const dst: string = this.getIndexPath();
    const tmp: string = dst + '.tmp';
    let written: boolean = false;
    try {
      const f = fileIo.openSync(tmp,
        fileIo.OpenMode.CREATE | fileIo.OpenMode.WRITE_ONLY | fileIo.OpenMode.TRUNC);
      try {
        fileIo.writeSync(f.fd, text);
      } finally {
        fileIo.closeSync(f);
      }
      if (fileIo.accessSync(dst)) {
        fileIo.unlinkSync(dst);
      }
      fileIo.renameSync(tmp, dst);
      written = true;
    } catch (e) {
      // rename 覆盖在部分系统上会报「目标已存在」/ 偶发失败：退回直接写目标文件
      // （不是原子，但**一定**要把最新状态落盘 —— 索引丢了会退化成「重新对账」，
      //  索引写了一半更糟，所以这里宁愿再直写一次）。
      try {
        const f2 = fileIo.openSync(dst,
          fileIo.OpenMode.CREATE | fileIo.OpenMode.WRITE_ONLY | fileIo.OpenMode.TRUNC);
        try {
          fileIo.writeSync(f2.fd, text);
        } finally {
          fileIo.closeSync(f2);
        }
        written = true;
      } catch (e2) {
        written = false;
      }
    }
    if (!written) {
      ResourceDir.diag(this.ctx.filesDir, 'index: 写入失败（卡片仍可用，只是下次要重新对账）');
    }
  }

  /** 新增/更新一张卡的索引条目（调用方负责 saveIndex） */
  private putIndex(id: string, name: string, hash: string, size: number,
    sourceZip: string, sourceSize: number, fromRoot: boolean): void {
    const e: CardIndexEntry = new CardIndexEntry();
    e.name = name;
    e.manifestHash = hash;
    e.installedAt = new Date().toISOString();
    e.sourceZip = sourceZip;
    e.sourceSize = sourceSize;
    e.size = size;
    e.fromRoot = fromRoot;
    this.index.set(id, e);
  }

  /**
   * 只改「来源」三件套（sourceZip / sourceSize / fromRoot），其余字段保留。
   *
   * 为什么不让 syncPublicCards 直接 putIndex：那条路会把 manifestHash / installedAt
   * 一起重写（install 刚算好的指纹会被空串覆盖）。来源是**补充信息**，不该覆盖身份。
   */
  private setSource(id: string, zipName: string, zipSize: number, fromRoot: boolean): void {
    this.reloadIndexFromDisk();
    const e: CardIndexEntry | undefined = this.index.get(id);
    if (e === undefined) {
      return;
    }
    e.sourceZip = zipName;
    e.sourceSize = zipSize;
    e.fromRoot = fromRoot;
    this.saveIndex();
  }

  /** 从索引里删掉一张卡（调用方负责 saveIndex） */
  private dropIndex(id: string): void {
    this.index.delete(id);
    if (this.activeId === id) {
      // 删掉的正好是激活卡：清空激活记录，让 boot 走「回落到第一张卡」分支，
      // 而不是拿着一个已经不存在的 id 去加载（那是冷启黑屏的一种成因）。
      this.activeId = '';
    }
  }

  private addTombstone(name: string, size: number): void {
    for (let i = 0; i < this.tombstones.length; i++) {
      if (this.tombstones[i].name === name) {
        this.tombstones[i].size = size;
        return;
      }
    }
    const t: CardTombstone = new CardTombstone();
    t.name = name;
    t.size = size;
    this.tombstones.push(t);
  }

  /** 这个来源 zip（同名同大小）是不是被用户删过 */
  private isTombstoned(name: string, size: number): boolean {
    for (let i = 0; i < this.tombstones.length; i++) {
      if (this.tombstones[i].name === name && this.tombstones[i].size === size) {
        return true;
      }
    }
    return false;
  }

  /** 索引里「来源 = 这个 zip」的卡 id（没有返回空串） */
  private idBySourceZip(name: string): string {
    const ids: string[] = this.sortedIds();
    for (let i = 0; i < ids.length; i++) {
      const e: CardIndexEntry | null = this.entryOf(ids[i]);
      if (e !== null && e.sourceZip === name) {
        return ids[i];
      }
    }
    return '';
  }

  /**
   * 让索引和磁盘对账（构造时调用一次）。
   *
   *  - 索引里有、目录没了（或没有 card.json）→ 删条目（不删别的，目录本来就没）；
   *  - 目录有、索引里没有（手工 hdc push / 老版本装的）→ **收编**，按目录名当 id；
   *  - 索引里叫 `x` 但 card.json 里的 id 是 `y`（旧 bug 的残留）→ 写明 diag，交给
   *    cleanupDuplicates 去重，不在这里动目录（对账只改索引，不动用户文件）。
   */
  private reconcileIndex(): void {
    this.reloadIndexFromDisk();
    let dropped: number = 0;
    let adopted: number = 0;
    const ids: string[] = this.sortedIds();
    for (let i = 0; i < ids.length; i++) {
      const dir: string = this.cardsDir + '/' + ids[i];
      if (!fileIo.accessSync(dir) || !fileIo.accessSync(dir + '/card.json')) {
        this.dropIndex(ids[i]);
        dropped++;
      }
    }
    let names: string[] = [];
    try {
      names = fileIo.listFileSync(this.cardsDir);
    } catch (e) {
      names = [];
    }
    for (let i = 0; i < names.length; i++) {
      const name: string = names[i];
      if (name.startsWith('.') || name === 'active.txt' || name === 'index.json'
        || name === ResourceDir.CARD_STAMP_NAME || name === '_import'
        || name.indexOf('.tmp_') === 0 || name.indexOf('.old_') === 0) {
        continue;
      }
      const dir: string = this.cardsDir + '/' + name;
      let isDir: boolean = false;
      try {
        isDir = fileIo.statSync(dir).isDirectory();
      } catch (e) {
        isDir = false;
      }
      if (!isDir || this.index.has(name) || !fileIo.accessSync(dir + '/card.json')) {
        continue;
      }
      const e: CardIndexEntry = new CardIndexEntry();
      const card: CardInfo = this.readUser(dir, name);
      e.name = card.ok ? card.name : name;
      e.installedAt = this.dirMtimeIso(dir);
      e.size = this.dirBytes(dir);
      // 收编的卡没有来源 zip 可回溯：sourceZip 空 = 手选/推包，删除时不打墓碑
      this.index.set(name, e);
      adopted++;
      ResourceDir.diag(this.ctx.filesDir, 'index: 收编未登记的卡 ' + name
        + '（' + (card.ok ? 'ok' : 'card.json 读失败') + '）');
    }
    if (dropped > 0 || adopted > 0) {
      this.saveIndex();
      ResourceDir.diag(this.ctx.filesDir, 'index: 对账完成 删除条目=' + dropped + ' 收编=' + adopted
        + ' 现有=' + this.index.size);
    }
    // active 指向一张不存在的卡：清掉（boot 会回落到第一张）
    if (this.activeId.length > 0 && !this.index.has(this.activeId)) {
      ResourceDir.diag(this.ctx.filesDir, 'index: active=' + this.activeId + ' 已不存在，清空激活记录');
      this.activeId = '';
      this.saveIndex();
    }
    // active.txt 只是「冷启预判 PMX」用的兼容镜像：以索引为准回写一次
    this.mirrorActiveFile();
  }

  /**
   * 清理同 id 副本与安装残留（构造时调用一次）。
   *
   * 只删「能证明是同一个 manifest.id 的副本」：
   *   - 目录名形如 `<base>_<数字>`；
   *   - `<base>` 也存在、是卡（有 card.json）；
   *   - 两个 card.json 里的 id **完全相同**。
   * 不满足任何一条的都留着并写 diag（可能是用户自己起的名字，不能碰）。
   * 另外清掉 `.tmp_*` / `.old_*`（upsert 的中转目录，正常路径下不会残留）。
   */
  private cleanupDuplicates(): void {
    this.reloadIndexFromDisk();
    let names: string[] = [];
    try {
      names = fileIo.listFileSync(this.cardsDir);
    } catch (e) {
      return;
    }
    let removed: number = 0;
    let removedBytes: number = 0;
    for (let i = 0; i < names.length; i++) {
      const name: string = names[i];
      const dir: string = this.cardsDir + '/' + name;
      let isDir: boolean = false;
      try {
        isDir = fileIo.statSync(dir).isDirectory();
      } catch (e) {
        isDir = false;
      }
      if (!isDir) {
        continue;
      }
      if (name.indexOf('.tmp_') === 0 || name.indexOf('.old_') === 0) {
        // 上次安装中途被杀留下的中转目录：删掉（它从没被当成过卡）
        ResourceDir.diag(this.ctx.filesDir, 'cleanup: 删除安装残留 ' + name);
        this.rmrfQuiet(dir);
        continue;
      }
      const m: string[] | null = CardManager.splitSuffix(name);
      if (m === null || m.length < 2) {
        continue;
      }
      const base: string = m[0];
      if (base === name) {
        continue;
      }
      const baseDir: string = this.cardsDir + '/' + base;
      if (!fileIo.accessSync(baseDir + '/card.json') || !fileIo.accessSync(dir + '/card.json')) {
        // 基卡不在 / 自己不是卡：不动（可能是用户起的「xxx_1」名字）
        ResourceDir.diag(this.ctx.filesDir, 'cleanup: ' + name + ' 看起来像副本，但缺少可对照的 card.json，保留');
        continue;
      }
      const dupId: string = this.cardJsonId(dir);
      const baseId: string = this.cardJsonId(baseDir);
      if (dupId.length === 0 || dupId !== baseId) {
        ResourceDir.diag(this.ctx.filesDir, 'cleanup: ' + name + '（id=' + dupId + '）与 '
          + base + '（id=' + baseId + '）不是同一个 id，保留');
        continue;
      }
      // 删除前写 diag：留下「为什么删」的证据，真删错了也能从日志追溯
      const bytes: number = this.dirBytes(dir);
      ResourceDir.diag(this.ctx.filesDir, 'cleanup: 删除重复卡目录 ' + name
        + '（与 ' + base + ' 同为 manifest.id=' + dupId + '，' + Math.round(bytes / 1048576)
        + ' MB）—— 保留哪个由索引/目录名（不带后缀）决定');
      this.rmrfQuiet(dir);
      // 索引里如果记着这个副本（旧版本可能收编过它），一并删条目
      if (this.index.has(name)) {
        this.dropIndex(name);
      }
      removed++;
      removedBytes += bytes;
    }
    if (removed > 0) {
      this.saveIndex();
      ResourceDir.diag(this.ctx.filesDir, 'cleanup: 共删除 ' + removed + ' 个重复卡目录（约 '
        + Math.round(removedBytes / 1048576) + ' MB）');
    }
  }

  /**
   * `xya_1` → ['xya','1']；不是「名字_纯数字」形状返回 null。
   *
   * 为什么不用 `/^(.+)_(\d+)$/`：ArkTS 里 RegExpMatchArray 的可用性随 SDK 版本起伏，
   * 而这段逻辑只跑在启动清理路径上（几十个目录名），手写反而没有类型坑。
   */
  static splitSuffix(name: string): string[] | null {
    const at: number = name.lastIndexOf('_');
    if (at <= 0 || at >= name.length - 1) {
      return null;
    }
    const tail: string = name.substring(at + 1);
    for (let i = 0; i < tail.length; i++) {
      const c: string = tail.charAt(i);
      if (c < '0' || c > '9') {
        return null;
      }
    }
    return [name.substring(0, at), tail];
  }

  /** 读 card.json 里的 id（读不到返回空串）；只用于「是不是同一个 id」的判断 */
  private cardJsonId(dir: string): string {
    try {
      const raw: RawCardJson = JSON.parse(this.readFileText(dir + '/card.json')) as RawCardJson;
      return raw.id === undefined ? '' : raw.id;
    } catch (e) {
      return '';
    }
  }

  /** 目录字节数（递归；拿不到就返回 0） */
  private dirBytes(dir: string): number {
    let total: number = 0;
    let names: string[] = [];
    try {
      names = fileIo.listFileSync(dir);
    } catch (e) {
      return 0;
    }
    for (let i = 0; i < names.length; i++) {
      const p: string = dir + '/' + names[i];
      try {
        const st = fileIo.statSync(p);
        if (st.isDirectory()) {
          total += this.dirBytes(p);
        } else {
          total += st.size;
        }
      } catch (e) { /* 单个文件读不到就跳过 */ }
    }
    return total;
  }

  /** 目录 mtime → ISO8601（拿不到就用当前时间；只为让索引里的 installedAt 非空） */
  private dirMtimeIso(dir: string): string {
    try {
      return new Date(fileIo.statSync(dir).mtime * 1000).toISOString();
    } catch (e) {
      return new Date().toISOString();
    }
  }

  /** 把 active.txt 写成索引里的 active（冷启预判用；失败只写 diag，不影响切卡） */
  private mirrorActiveFile(): void {
    const p: string = this.cardsDir + '/active.txt';
    if (this.activeId.length === 0) {
      if (fileIo.accessSync(p)) {
        try {
          fileIo.unlinkSync(p);
        } catch (e) { /* 忽略 */ }
      }
      return;
    }
    try {
      const f = fileIo.openSync(p,
        fileIo.OpenMode.CREATE | fileIo.OpenMode.READ_WRITE | fileIo.OpenMode.TRUNC);
      try {
        fileIo.writeSync(f.fd, new util.TextEncoder().encodeInto(this.activeId).buffer);
      } finally {
        fileIo.closeSync(f);
      }
    } catch (e) {
      ResourceDir.diag(this.ctx.filesDir, 'index: active.txt 镜像写入失败（只影响冷启预判，不影响切卡）');
    }
  }

  /** 这个 sandbox id 是不是「公共目录导入来的」——UI 标签 & 删除提示都靠它 */
  isPublicId(id: string): boolean {
    const e: CardIndexEntry | undefined = this.index.get(id);
    return e !== undefined && e.fromRoot;
  }

  private rmrfQuiet(path: string): void {
    try {
      if (fileIo.accessSync(path)) {
        this.rmrf(path);
      }
    } catch (e) { /* 删不掉不影响索引：下次构造时对账会再试一次 */ }
  }

  /**
   * 从公共资源目录导入 .lcard。
   *
   * 发现方式三级（见 ResourceDir 类注释）：
   *  A.  `listFileSync(<rootUri>/cards)`      —— URI 可用时
   *  A2. `listFileSync(<真实路径>/cards)`      —— **手机主路线**
   *  B.  读 `<rootUri>/index.json`             —— 兜底
   *
   * 语义（启动自动同步与手动「同步」按钮同一套），2026-12-13 起按**卡片身份**判重：
   *  - **只补新增/变化的**：索引里「来源 = 这个 zip 名」的卡，size 没变且目录还在 → 跳过；
   *  - size 变了 → 交给 install 做 upsert（同 id 直接替换，不产生 `_1` 副本）；
   *    如果新版换了 manifest.id（老卡 id 与新卡不同），装完再把旧 id 那份删掉；
   *  - 用户在 App 里删过这张卡（墓碑：同名同大小）→ 不复活；
   *    想重新导入：换一个 zip（size 变了），或用「＋添加」手选一次。
   *  - 换资源目录（setRootUri）**不再清空任何记录**，所以不会因为「重选目录」把
   *    600MB 的卡全部重装一遍 —— 这是旧版产生重复卡的主路径之一。
   *
   * @param onProgress 给 UI 的进度文案（null = 不显示）
   * @param cancelled  复制中途取消（null = 不可取消）
   * @returns 一行结果，同时写 diag.log（格式固定，方便 `hdc shell cat` 对账）
   */
  async syncPublicCards(onProgress: ((s: string) => void) | null,
    cancelled: (() => boolean) | null, rootOverride: string = ''): Promise<string> {
    // rootOverride：未持久化授权时，页面用「默认路径回退」解析出的真实路径（Environment/Download）
    // 直接传进来 —— 否则明明列得出卡、点导入却永远报「未设置资源目录」。
    const root: string = rootOverride.length > 0 ? rootOverride : this.rootUri;
    if (root.length === 0) {
      return '未设置资源目录';
    }
    // 2026-12-17：多实例安全 —— 以磁盘 index.json 为准再决定「哪些已装/要跳过」（先读后写）
    this.reloadIndexFromDisk();
    const items: RootItem[] = ResourceDir.listCards(root);
    ResourceDir.diag(this.ctx.filesDir, 'syncPublicCards: root=' + root
      + ' found=' + items.length + ' via=' + ResourceDir.lastListDetail
      + ' index=' + this.index.size);
    if (items.length === 0) {
      return 'cards/ 里没有 .lcard（清单也没写）：' + ResourceDir.lastListDetail;
    }
    let copied: number = 0;
    let skipped: number = 0;
    let failed: number = 0;
    const failures: string[] = [];
    // 一次最多处理 32 张：宁可少同步一次，也不要在页面上干几分钟
    const max: number = 32;
    for (let i = 0; i < items.length && i < max; i++) {
      if (cancelled !== null && cancelled()) {
        break;
      }
      this.reloadIndexFromDisk();        // 每张卡前重读：安装期间别的页面写入的条目不丢
      const it: RootItem = items[i];
      const ref: string = ResourceDir.join(
        ResourceDir.join(root, ResourceDir.SUB_CARDS), it.name);
      let size: number = it.size;
      if (size < 0) {
        size = ResourceDir.sizeOf(ref);
      }
      // 判重只看两件事：这张 zip 之前装成了哪个 id（索引按 sourceZip 反查）、以及
      // 「这个 zip 是不是被用户删过」（墓碑）。**不再看 stamp**（旧格式已迁移）。
      const prevId: string = this.idBySourceZip(it.name);
      const prev: CardIndexEntry | null = prevId.length > 0 ? this.entryOf(prevId) : null;
      if (prev !== null) {
        const sizeSame: boolean = (size < 0 || prev.sourceSize === size);
        if (sizeSame && fileIo.accessSync(this.cardsDir + '/' + prevId)) {
          skipped++;
          continue;
        }
        // size 变了 / 目录没了：继续走 install（upsert 会覆盖同 id；不会有 _1）
      } else if (this.isTombstoned(it.name, size)) {
        // 用户主动删过这张、zip 又没变 → 不复活
        skipped++;
        continue;
      }
      if (onProgress !== null) {
        onProgress('导入 ' + it.name + '…');
      }
      const info: CardInfo = await this.installFrom(ref,
        (p: string) => {
          if (onProgress !== null) {
            onProgress(it.name + ' ' + p);
          }
        }, cancelled, it.sha256, true);
      if (!info.ok) {
        failed++;
        const detailText: string = info.detail.length > 0 ? info.detail : '未知错误';
        const failLine: string = it.name + ': ' + detailText;
        if (failures.length < CardManager.SYNC_FAILURE_MAX) {
          failures.push(failLine);
        }
        // 完整原因逐条进 diag（结果行只列前 SYNC_FAILURE_MAX 条，其余折叠成计数）
        ResourceDir.diag(this.ctx.filesDir, 'sync: 导入失败 ' + failLine);
        continue;
      }
      // 装完把「来源 zip / 大小 / fromRoot」补进索引条目（install 只知道 id/name/hash/size）
      this.setSource(info.id, it.name, size, true);
      // 新版换了 manifest.id（老版本叫 A、新版本叫 B）→ 旧 id 的目录已经没人引用，删掉。
      // 这是「同 id 一份」之外的另一半：**同一个来源 zip 也只允许留一份**。
      if (prevId.length > 0 && prevId !== info.id) {
        ResourceDir.diag(this.ctx.filesDir, 'sync: ' + it.name + ' 的 id 从 ' + prevId
          + ' 变成 ' + info.id + '，删除旧目录');
        this.rmrfQuiet(this.cardsDir + '/' + prevId);
        this.reloadIndexFromDisk();
        this.dropIndex(prevId);
        this.saveIndex();
      }
      copied++;
    }
    let failTail: string = '';
    if (failed > 0) {
      failTail = '；失败详情（' + failures.length + '/' + failed + '）：' + failures.join(' | ');
      if (failed > failures.length) {
        failTail += '；其余 ' + (failed - failures.length) + ' 张未列出（完整原因逐条见 diag）';
      }
    }
    const summary: string = 'syncPublicCards: copied ' + copied + ', skipped ' + skipped
      + ', failed ' + failed + failTail;
    ResourceDir.diag(this.ctx.filesDir, summary);
    return summary;
  }

  /** 删掉「从公共目录复制进来的模型」（转调 ResourceDir，卡片页按钮用） */
  clearCopiedModels(): string {
    return ResourceDir.clearCopiedModels(this.ctx.filesDir);
  }

  /**
   * 列出所有卡。
   *
   * 2026-12-12 起**只有沙箱卡**：内置卡（rawfile `cards/<id>/`）已整体移除，
   * 所以这里不再「内置在前」——`scanUser()` 的结果就是全部。
   */
  listAll(): CardInfo[] {
    return this.scanUser();
  }

  // `listBuiltin()` / `readBuiltin()` 已删除（2026-12-12）：
  // 本版 App 不内置任何角色卡，rawfile 里也没有 `cards/` 目录可扫。
  // 保留一个「永远返回空数组」的空方法没有意义 —— 调用方已全部改成只看沙箱卡。

  /**
   * 扫描沙箱里的用户卡。
   *
   * ★ 2026-12-13 起**以索引为主序**：先按索引列（顺序稳定，UI 不会每次进页面乱跳），
   * 再把磁盘上存在但索引没登记的目录补在后面（收编）。索引和目录不一致时以
   * 目录**能不能真的读出 card.json** 为准 —— 索引只是加速+记来源，不能凭它凭空造卡。
   */
  scanUser(): CardInfo[] {
    this.reloadIndexFromDisk();
    const out: CardInfo[] = [];
    const ids: string[] = this.sortedIds();
    const seen: Set<string> = new Set<string>();
    for (let i = 0; i < ids.length; i++) {
      const dir: string = this.cardsDir + '/' + ids[i];
      if (!fileIo.accessSync(dir)) {
        continue;
      }
      seen.add(ids[i]);
      const card: CardInfo = this.readUser(dir, ids[i]);
      if (card.ok) {
        out.push(card);
      }
    }
    let names: string[] = [];
    try {
      names = fileIo.listFileSync(this.cardsDir);
    } catch (e) {
      return out;
    }
    names.sort();
    for (let i = 0; i < names.length; i++) {
      const name: string = names[i];
      // active.txt / index.json / 点开头的内部元数据 / _import 临时目录 / .tmp_ .old_ 残留，
      // 都不是卡目录（点开头的先挡掉，剩下的按名字精确排除一遍，防止有人改成不带点的）
      if (name.startsWith('.') || name === 'active.txt' || name === 'index.json'
        || name === ResourceDir.CARD_STAMP_NAME || name === '_import' || seen.has(name)) {
        continue;
      }
      const root: string = this.cardsDir + '/' + name;
      try {
        if (!fileIo.statSync(root).isDirectory()) {
          continue;
        }
      } catch (e) {
        continue;
      }
      const card: CardInfo = this.readUser(root, name);
      if (card.ok) {
        out.push(card);
      }
    }
    return out;
  }

  private readUser(root: string, dirName: string): CardInfo {
    const card: CardInfo = new CardInfo();
    card.id = dirName;
    card.builtin = false;
    // 公共目录导入来的卡在 sandbox 里和手选的卡没有区别，只能靠索引的 fromRoot 认出来
    card.fromRoot = this.isPublicId(dirName);
    card.rootPrefix = root + '/';
    // ⚠️ 默认必须是空串（表示「没有自带语音」），不能给个路径。
    // 之前默认 root/vits，而没语音的卡 manifest.vitsDir 是空串、length>0 不成立，
    // 于是保留了默认值 → 上层误判为「有自带语音」→ 去加载不存在的 meta.json → 切换失败。
    card.vitsDir = '';
    try {
      const jsonPath: string = root + '/card.json';
      if (!fileIo.accessSync(jsonPath)) {
        card.ok = false;
        card.detail = '缺少 card.json';
        return card;
      }
      const raw: RawCardJson = JSON.parse(this.readFileText(jsonPath)) as RawCardJson;
      card.name = raw.name !== undefined ? raw.name : dirName;
      card.subtitle = raw.subtitle !== undefined ? raw.subtitle : '';
      // `'builtin'` 是**旧内置卡**的写法（= 用 rawfile 里的模型/外观）。内置资产已删除，
      // 所以这个哨兵值在这里就地归一化成空串（= 没有自带语音/外观），
      // 后面的所有分支就再也不会见到 'builtin' —— 「永不为真」是在这个唯一入口保证的。
      if (raw.vitsDir !== undefined && raw.vitsDir.length > 0 && raw.vitsDir !== 'builtin') {
        card.vitsDir = raw.vitsDir.startsWith('/') ? raw.vitsDir : (root + '/' + raw.vitsDir);
      } else if (fileIo.accessSync(root + '/vits/meta.json')) {
        // 老卡没写 vitsDir 但磁盘上确实有模型 —— 兜底认它
        card.vitsDir = root + '/vits';
      }
      const rawLive2d: string = raw.live2d !== undefined ? raw.live2d : '';
      card.live2d = rawLive2d === 'builtin' ? '' : rawLive2d;
      // v1 卡的 card.json 没有 viewHint → auto，与改动前（不传 hint）行为一致
      card.viewHint = CardManager.normalizeViewHint(raw.viewHint);
      // PMX/MMD 外观：运行时 card.json 里的 anim 块。没有这一块 = 纯 Live2D 卡（旧行为）
      const animEntry: LcardAnimEntry | undefined = raw.anim;
      if (animEntry !== undefined) {
        const at: string = animEntry.type !== undefined ? animEntry.type : '';
        card.animType = at.length > 0 ? at : 'pmx';
        card.animModel = animEntry.model !== undefined ? animEntry.model : '';
        card.animMotion = animEntry.motion !== undefined ? animEntry.motion : '';
        card.animIdle = animEntry.idle !== undefined ? animEntry.idle : '';
        card.animRig = animEntry.rig !== undefined ? animEntry.rig : '';
        card.animExpressions = animEntry.expressions !== undefined ? animEntry.expressions : '';
        card.animMaterials = animEntry.materials !== undefined ? animEntry.materials : '';
        card.animIdleBaked = animEntry.idleBaked !== undefined ? animEntry.idleBaked : '';
        card.animExpressionsMap = CardManager.stringMapOf(animEntry.expressionsMap);
        card.animHide = CardManager.stringListOf(animEntry.hide);
      }
      // v3：Live2D 匹配线索（仅元信息；没有就是空 hint，present=false）
      card.live2dHint = CardManager.hintFromRaw(raw.live2dHint);
      card.linesFile = raw.linesFile !== undefined ? raw.linesFile : '';
      const pf: string = root + '/persona.txt';
      card.personaText = fileIo.accessSync(pf) ? this.readFileText(pf) : '';
      // ---- 角色语言缓存（2026-12-15）：card.json 有就直读；没有（旧卡）就现算并写回缓存 ----
      // 2026-12-17 v2.3：口径对齐 CardStudio 2.3.0；缓存带 langRule，旧口径缓存（≠ 2.3）重算一次。
      const rawLang: string = raw.language !== undefined && raw.language !== null ? raw.language : '';
      if (rawLang.length > 0 && raw.voiceLang !== undefined && raw.contentLang !== undefined &&
        raw.langSource !== undefined && raw.langRule === CardLanguage.RULE_VERSION) {
        card.language = rawLang;
        card.voiceLang = raw.voiceLang;
        card.contentLang = raw.contentLang;
        card.personaLang = raw.personaLang !== undefined ? raw.personaLang : '';
        card.linesLang = raw.linesLang !== undefined ? raw.linesLang : '';
        card.langConsistent = raw.langConsistent !== undefined ? raw.langConsistent : true;
        card.langDeclared = raw.langDeclared !== undefined ? raw.langDeclared : '';
        card.langSource = raw.langSource;
        card.langWarning = raw.langWarning !== undefined ? raw.langWarning : '';
      } else {
        // 旧缓存只有 langDeclared（归一化后的值）；新缓存保留 manifest.language 原值 langRaw
        let declRaw: string | null = null;
        if (raw.langRaw !== undefined && raw.langRaw !== null && raw.langRaw.length > 0) {
          declRaw = raw.langRaw;
        } else if (raw.langDeclared !== undefined && raw.langDeclared !== null && raw.langDeclared.length > 0) {
          declRaw = raw.langDeclared;
        }
        let voiceRel: string = (raw.vitsDir !== undefined && raw.vitsDir.length > 0 &&
          raw.vitsDir !== 'builtin' && raw.vitsDir.charAt(0) !== '/') ? raw.vitsDir : '';
        // 老卡 vitsDir 为空但磁盘上有 vits/meta.json 时，card.vitsDir 已被兜底认出来
        if (voiceRel.length === 0 && card.vitsDir.length > root.length + 1 &&
          card.vitsDir.substring(0, root.length + 1) === root + '/') {
          voiceRel = card.vitsDir.substring(root.length + 1);
        }
        const readIsV3: boolean = raw.version !== undefined && raw.version !== null &&
          raw.version.indexOf('3.') === 0;
        const ev: CardLanguageEval = this.evaluateCardLanguage(root,
          declRaw,
          voiceRel,
          raw.personaFile !== undefined ? raw.personaFile : '',
          raw.linesFile !== undefined ? raw.linesFile : '',
          readIsV3);
        card.language = ev.language;
        card.voiceLang = ev.voiceLang;
        card.contentLang = ev.contentLang;
        card.personaLang = ev.personaLang;
        card.linesLang = ev.linesLang;
        card.langConsistent = ev.consistent;
        card.langDeclared = ev.declared;
        card.langSource = ev.source;
        card.langWarning = ev.warning;
        // 写回缓存（只写一次；失败不影响读卡）
        raw.language = ev.language;
        raw.voiceLang = ev.voiceLang;
        raw.contentLang = ev.contentLang;
        raw.personaLang = ev.personaLang;
        raw.linesLang = ev.linesLang;
        raw.langConsistent = ev.consistent;
        raw.langRaw = ev.declaredRaw;
        raw.langRule = CardLanguage.RULE_VERSION;
        raw.langDeclared = ev.declared;
        raw.langSource = ev.source;
        raw.langWarning = ev.warning;
        try {
          const f = fileIo.openSync(jsonPath,
            fileIo.OpenMode.CREATE | fileIo.OpenMode.READ_WRITE | fileIo.OpenMode.TRUNC);
          try {
            fileIo.writeSync(f.fd, new util.TextEncoder().encodeInto(JSON.stringify(raw)).buffer);
          } finally {
            fileIo.closeSync(f);
          }
        } catch (e) { /* 缓存写失败忽略 */ }
        // report.json.language 只做诊断（新口径缓存写回时记一次）
        this.logReportLanguage(root);
      }
      if (card.langWarning.length > 0) {
        ResourceDir.diag(this.ctx.filesDir, 'cardLanguage: id=' + dirName + ' warning=' + card.langWarning);
      }
      card.detail = CardManager.summaryOf(card);
      card.ok = true;
    } catch (e) {
      const err = e as BusinessError;
      card.ok = false;
      card.detail = '读取卡失败: ' + err.message;
    }
    return card;
  }

  // ---- v1 / v2 清单归一化 ----

  /** 归一化取景提示：只认 bust / full / auto，其它（含 undefined、空串、拼错）一律 auto */
  static normalizeViewHint(h: string | undefined): string {
    if (h === 'bust' || h === 'full' || h === 'auto') {
      return h;
    }
    return 'auto';
  }

  private static inList(list: string[], v: string): boolean {
    for (let i = 0; i < list.length; i++) {
      if (list[i] === v) {
        return true;
      }
    }
    return false;
  }

  /**
   * 从 contents 取外观块：v2 的 `avatar` 优先，回落到 v1 的 `live2d`。
   *
   * v1 的 live2d 块被等价翻译成 `avatar {type:'live2d', entry, viewHint}`，
   * 于是校验和落盘两条路径都只需要面对一种结构（ResolvedAvatar）。
   */
  private static resolveAvatar(c: LcardContents): ResolvedAvatar {
    const out: ResolvedAvatar = new ResolvedAvatar();
    // 先落到局部变量再判空：ArkTS 对「可选属性套可选属性」的收窄不如 TS 宽松
    const v2: LcardAvatarEntry | undefined = c.avatar;
    if (v2 !== undefined) {
      // v2：块存在就算一块，entry 缺了要在校验里明确报出来
      out.present = true;
      const t: string = v2.type !== undefined ? v2.type : '';
      out.type = t.length > 0 ? t : 'live2d';
      out.entry = v2.entry !== undefined ? v2.entry : '';
      out.viewHint = CardManager.normalizeViewHint(v2.viewHint);
      return out;
    }
    const v1: LcardLive2dEntry | undefined = c.live2d;
    if (v1 !== undefined) {
      // v1 兼容：老行为是「entry 为空就当没这块」，这里保持不变，避免老卡突然报错
      out.present = (v1.entry !== undefined && v1.entry.length > 0);
      out.type = 'live2d';
      out.entry = v1.entry !== undefined ? v1.entry : '';
      out.viewHint = CardManager.normalizeViewHint(v1.viewHint);
      return out;
    }
    return out;
  }

  /**
   * 从 contents 取 PMX/MMD 外观块：`contents.anim` 为主，兼容 `avatar.type === 'pmx'`。
   *
   * 兼容 avatar 写法的原因：第一批 PMX 卡作者很自然会把 .pmx 写进 avatar.entry
   * （那是「外观入口」字段）。与其让它们装不进来，不如在这里等价翻译成 anim 块；
   * 但 `avatar.type='pmx'` 不会进 SUPPORTED_AVATAR_TYPES —— 它只是 anim 的另一种写法。
   */
  private static resolveAnim(c: LcardContents): ResolvedAnim {
    const out: ResolvedAnim = new ResolvedAnim();
    const v2: LcardAnimEntry | undefined = c.anim;
    if (v2 !== undefined) {
      out.present = true;
      const t: string = v2.type !== undefined ? v2.type : '';
      out.type = t.length > 0 ? t : 'pmx';
      out.model = v2.model !== undefined ? v2.model : '';
      out.motion = v2.motion !== undefined ? v2.motion : '';
      out.idle = v2.idle !== undefined ? v2.idle : '';
      out.rig = v2.rig !== undefined ? v2.rig : '';
      out.expressions = v2.expressions !== undefined ? v2.expressions : '';
      out.materials = v2.materials !== undefined ? v2.materials : '';
      out.idleBaked = v2.idleBaked !== undefined ? v2.idleBaked : '';
      out.expressionsMap = CardManager.stringMapOf(v2.expressionsMap);
      out.hide = CardManager.stringListOf(v2.hide);
      return out;
    }
    // 兼容：avatar {type:'pmx', entry:'pmx/x.pmx', motion:'...'}（motion/idle 在扩展字段里）
    const av: LcardAvatarEntry | undefined = c.avatar;
    if (av !== undefined && av.type === 'pmx') {
      out.present = true;
      out.type = 'pmx';
      out.model = av.entry !== undefined ? av.entry : '';
      const m: string | undefined = av.motion;
      out.motion = m !== undefined ? m : '';
      const id: string | undefined = av.idle;
      out.idle = id !== undefined ? id : '';
      return out;
    }
    return out;
  }

  /** 从 contents 取语音块：v2 的 `voice` 优先，回落到 v1 的 `vits`（结构相同） */
  private static resolveVoice(c: LcardContents): ResolvedVoice {
    const out: ResolvedVoice = new ResolvedVoice();
    const v2: LcardVoiceEntry | undefined = c.voice;
    if (v2 !== undefined) {
      out.present = true;
      out.dir = v2.dir !== undefined ? v2.dir : '';
      out.sampleRate = v2.sampleRate !== undefined ? v2.sampleRate : 0;
      return out;
    }
    const v1: LcardVitsEntry | undefined = c.vits;
    if (v1 !== undefined) {
      out.present = true;
      out.dir = v1.dir !== undefined ? v1.dir : '';
      out.sampleRate = v1.sampleRate !== undefined ? v1.sampleRate : 0;
      return out;
    }
    return out;
  }

  /** 从 contents 取 v3 的 `live2dHint`（字段全可选；空 = 没有线索） */
  private static resolveLive2dHint(c: LcardContents): Live2dHint {
    return CardManager.hintFromRaw(c.live2dHint);
  }

  /**
   * 归一化 Live2D 匹配线索：去空白、过滤空名字 / 空动作组、非法贴图数按 0。
   * 任一字段非空才 `present=true`；未知 / 多写的字段一律忽略（向前兼容）。
   */
  private static hintFromRaw(raw: LcardLive2dHint | undefined): Live2dHint {
    const h: Live2dHint = new Live2dHint();
    if (raw === undefined) {
      return h;
    }
    const names: string[] = raw.names !== undefined ? raw.names : [];
    for (let i = 0; i < names.length; i++) {
      const s: string = names[i].trim();
      if (s.length > 0 && h.names.indexOf(s) < 0) {
        h.names.push(s);
      }
    }
    const groups: string[] = raw.motionGroups !== undefined ? raw.motionGroups : [];
    for (let i = 0; i < groups.length; i++) {
      const s: string = groups[i].trim();
      if (s.length > 0 && h.motionGroups.indexOf(s) < 0) {
        h.motionGroups.push(s);
      }
    }
    h.paramSig = raw.paramSig !== undefined ? raw.paramSig.trim() : '';
    const tc: number = raw.textureCount !== undefined ? raw.textureCount : 0;
    h.textureCount = tc > 0 ? Math.floor(tc) : 0;
    h.preferredModelId = raw.preferredModelId !== undefined ? raw.preferredModelId.trim() : '';
    h.present = h.names.length > 0 || h.motionGroups.length > 0 || h.paramSig.length > 0
      || h.textureCount > 0 || h.preferredModelId.length > 0;
    return h;
  }

  /** 语义组→morph 名映射规整：只保留非空字符串键值（坏卡里的脏数据忽略） */
  private static stringMapOf(raw: Record<string, string> | undefined): Record<string, string> {
    const out: Record<string, string> = {};
    if (raw === undefined) {
      return out;
    }
    const keys: string[] = Object.keys(raw);
    keys.sort();
    for (let i = 0; i < keys.length; i++) {
      const k: string = keys[i];
      if (k.length === 0) {
        continue;
      }
      const v: string = raw[k];
      if (typeof v === 'string' && v.length > 0) {
        out[k] = v;
      }
    }
    return out;
  }

  /** 字符串列表规整：去空白、过滤空串、去重（保持原顺序） */
  private static stringListOf(raw: string[] | undefined): string[] {
    const out: string[] = [];
    if (raw === undefined) {
      return out;
    }
    for (let i = 0; i < raw.length; i++) {
      const s: string = raw[i];
      if (typeof s !== 'string') {
        continue;
      }
      const t: string = s.trim();
      if (t.length > 0 && out.indexOf(t) < 0) {
        out.push(t);
      }
    }
    return out;
  }

  /**
   * 校验 `.lcard` 的 manifest。返回空串表示通过，否则是给用户看的错误说明。
   *
   * 同时支持 v1 / v2 / v3：
   *  - **v2**：`contents.avatar`（带 type）+ `contents.voice`
   *  - **v1**：`contents.live2d` + `contents.vits`
   *    —— 通过 resolveAvatar / resolveVoice 自动等价翻译，不需要用户重打包
   *  - **v3**（`PACKER_HANDOFF.md §12.2`）：Live2D 模型**不随卡分发**——
   *    `contents.anim.type === 'live2d'`（以及 v3 里任何内嵌 Live2D 外观写法）一律拒绝，
   *    提示用户把模型单独导入 `live2d/` 目录；`contents.live2dHint` 仅作匹配线索。
   *    v1 / v2 内嵌 live2d 的卡继续按兼容路径导入（不强制迁移）。
   *
   * 校验顺序按「用户最容易犯的错」排：
   *   格式标识 -> 版本 -> 必填字段 -> 内容块 -> 文件存在性
   *
   * `voice` 自 2026-12-13 起为**可选**（缺省沿用宿主声音）；外观 / 语音 / 人格 / 台词库
   * 至少要有一块，否则报「空卡」。`live2dHint` 只是元信息，不算内容块。
   */
  private validateManifest(root: string): string {
    let m: LcardManifest;
    try {
      m = JSON.parse(this.readFileText(root + '/manifest.json')) as LcardManifest;
    } catch (e) {
      return 'manifest.json 不是合法 JSON';
    }
    if (m.format !== 'lcard') {
      return `不是角色卡（format=${m.format}，应为 lcard）`;
    }
    if (m.version === undefined || m.version < 1) {
      return 'manifest 缺少合法的 version';
    }
    // 只认 <= 自己支持的版本：v1 走下面的兼容分支，v3+ 明确拒绝（而不是解析到一半崩）
    if (m.version > CardManager.SUPPORTED_FORMAT_VERSION) {
      return `这张卡需要更新的 App（格式 v${m.version}，本机支持到 v${CardManager.SUPPORTED_FORMAT_VERSION}）`;
    }
    if (m.id === undefined || m.id.length === 0) {
      return 'manifest 缺少 id';
    }
    if (!/^[a-z0-9_-]{1,32}$/.test(m.id)) {
      return `id「${m.id}」不合法（只允许小写字母、数字、下划线、短横线，≤32 字符）`;
    }
    if (m.name === undefined || m.name.length === 0) {
      return 'manifest 缺少 name';
    }
    if (m.contents === undefined) {
      return 'manifest 缺少 contents';
    }

    const c: LcardContents = m.contents;
    let blocks: number = 0;
    const isV3: boolean = m.version >= 3;

    // ---- PMX/MMD 3D 外观：contents.anim（或 avatar.type='pmx' 的兼容写法）----
    // 先于 avatar 校验：PMX 卡的 avatar 块只是「anim 的另一种写法」，不能再按 Live2D 规则验。
    const anim: ResolvedAnim = CardManager.resolveAnim(c);
    // v3 硬规则（PACKER_HANDOFF §12.2）：卡里禁止内嵌 Live2D 模型。
    // 这条不看版本：v2 及以前也没有合法的 anim.type='live2d' 写法，见到就按「请单独导入」处理。
    if (anim.type === 'live2d') {
      return CardManager.LIVE2D_IN_CARD_ERROR;
    }
    if (anim.present) {
      blocks++;
      if (!CardManager.inList(CardManager.SUPPORTED_ANIM_TYPES, anim.type)) {
        if (CardManager.inList(CardManager.KNOWN_ANIM_TYPES, anim.type)) {
          return `暂不支持该 3D 外观类型：${anim.type}（当前只支持 pmx）`;
        }
        return `未知的 3D 外观类型：${anim.type}（当前只支持 pmx；写成 anim: {type:'pmx', model:'xx.pmx'}）`;
      }
      if (anim.model.length === 0) {
        return 'anim 块缺少 model（应指向卡内 .pmx 文件，如 pmx/char.pmx）';
      }
      if (!fileIo.accessSync(root + '/' + anim.model)) {
        return `缺少 PMX 模型文件：${anim.model}`;
      }
      if (anim.motion.length > 0 && !fileIo.accessSync(root + '/' + anim.motion)) {
        return `缺少动作文件：${anim.motion}`;
      }
      if (anim.idle.length > 0 && !fileIo.accessSync(root + '/' + anim.idle)) {
        return `缺少循环动作文件：${anim.idle}`;
      }
      // v3 烘焙文件（PACKER_HANDOFF §3–§6）：manifest 声明了就要求卡内真的存在
      if (anim.rig.length > 0 && !fileIo.accessSync(root + '/' + anim.rig)) {
        return `缺少骨骼映射文件：${anim.rig}`;
      }
      if (anim.expressions.length > 0 && !fileIo.accessSync(root + '/' + anim.expressions)) {
        return `缺少表情映射文件：${anim.expressions}`;
      }
      if (anim.materials.length > 0 && !fileIo.accessSync(root + '/' + anim.materials)) {
        return `缺少材质映射文件：${anim.materials}`;
      }
      if (anim.idleBaked.length > 0 && !fileIo.accessSync(root + '/' + anim.idleBaked)) {
        return `缺少待机烘焙文件：${anim.idleBaked}`;
      }
    }

    // ---- 外观：v2 的 avatar / v1 的 live2d ----
    const avatar: ResolvedAvatar = CardManager.resolveAvatar(c);
    // v3：Live2D 不再随卡分发（v1/v2 的 avatar/live2d 块继续只读兼容，不在这里拒绝）
    if (isV3 && avatar.present && avatar.type === 'live2d') {
      return CardManager.LIVE2D_IN_CARD_ERROR;
    }
    if (avatar.present && avatar.type !== 'pmx') {   // 'pmx' 已在上面的 anim 分支校验过
      blocks++;
      // 1) type 必须是已实现的类型。已知但没实现 / 完全不认识，要分开说清楚 ——
      //    否则用户会以为是文件坏了，而不是「App 还没支持 3D」。
      if (!CardManager.inList(CardManager.SUPPORTED_AVATAR_TYPES, avatar.type)) {
        if (CardManager.inList(CardManager.KNOWN_AVATAR_TYPES, avatar.type)) {
          return `暂不支持该外观类型：${avatar.type}（当前只支持 live2d）`;
        }
        return `未知的外观类型：${avatar.type}（当前只支持 live2d，预留 ${CardManager.KNOWN_AVATAR_TYPES.join(' / ')}）`;
      }
      // 2) entry 必须声明且真的存在
      if (avatar.entry.length === 0) {
        return '外观块缺少 entry（应指向 .model3.json 这类入口文件）';
      }
      if (!fileIo.accessSync(root + '/' + avatar.entry)) {
        return `缺少外观入口文件：${avatar.entry}`;
      }
    }

    // ---- 语音：v2 的 voice / v1 的 vits ----
    // **2026-11-28 起强制必需**：明星野爱的 .ms 已转换好（_vits_xya），
    // 每张卡都能带上自己的声音；「沿用宿主声音」会让角色的声音不对应外观，
    // 对「角色卡」这个产品形态是不完整的。缺失时明确报错。
    const voice: ResolvedVoice = CardManager.resolveVoice(c);
    if (!voice.present || voice.dir.length === 0) {
      // 2026-12-13：语音改为**可选**。
      // 原因：MMD/PMX 这类「纯外观卡」不该被迫捆绑 100MB+ 语音；
      // 缺语音时运行时沿用宿主当前声音（既有能力，见 loadCardSummary 的「无自带语音 · 沿用宿主声音」），
      // 整张卡仍然可用 —— 只是不该被拒绝导入。
      // 仍保留「空卡」判定：下面 blocks 只在真有语音文件时才 +1，
      // 外观/人格/台词库至少有一个才算有效卡。
    } else {
      blocks++;
      const vdir: string = root + '/' + voice.dir;
      if (!fileIo.accessSync(vdir + '/text2dur.ms')) {
        return `缺少语音模型：${voice.dir}/text2dur.ms`;
      }
      if (!fileIo.accessSync(vdir + '/mel2wav.ms')) {
        return `缺少语音模型：${voice.dir}/mel2wav.ms`;
      }
      if (!fileIo.accessSync(vdir + '/meta.json')) {
        return `缺少语音模型元信息：${voice.dir}/meta.json`;
      }
    }
    // persona / lines
    if (c.persona !== undefined && c.persona.length > 0) {
      blocks++;
      if (!fileIo.accessSync(root + '/' + c.persona)) {
        return `缺少人格文件：${c.persona}`;
      }
    }
    if (c.lines !== undefined && c.lines.length > 0) {
      blocks++;
      if (!fileIo.accessSync(root + '/' + c.lines)) {
        return `缺少台词库：${c.lines}`;
      }
    }
    // ---- 角色语言校验（v2.3 对齐 CardStudio 2.3.0 §2.4；只对 v3 生效）----
    // E8104：manifest.language 不是精确的 ja/zh/other（不 trim、不认 jp/cn 等别名）→ 拒绝；
    // E8103：有语音时 manifest.language 与 vits/meta.json 推出的语音语言冲突 → 拒绝；
    // E8101：有语音时 voice 与 persona/lines 文本语言不一致（去掉 other 后取值不唯一）→ 拒绝；
    // W8102：meta 读不到 / 符号表认不出 → warning，**允许导入**（voice=other 不参与一致性）；
    // 无语音的纯外观卡不判语言（other / 缺失 / ja / zh 都允许，consistent=true）。
    // 判定逻辑与桌面端同源：CardLanguage.evaluateCard（_tools/verify-g2p-dict.mjs 用真实源码回归）。
    const hasVoice: boolean = voice.present && voice.dir.length > 0;
    if (isV3) {
      const rawLang: string | null = (m.language !== undefined && m.language !== null) ? m.language : null;
      if (rawLang !== null && !CardLanguage.isLanguageValue(rawLang)) {
        return 'manifest.language 只能是 "ja" / "zh" / "other"（E8104；当前=' + String(rawLang) + '）';
      }
      const langEval: CardLanguageEval = this.evaluateCardLanguage(root, rawLang,
        hasVoice ? voice.dir : '',
        c.persona !== undefined ? c.persona : '',
        c.lines !== undefined ? c.lines : '', true);
      if (langEval.errors.length > 0) {
        const msgs: string[] = [];
        for (let i = 0; i < langEval.errors.length; i++) {
          msgs.push(langEval.errors[i].message);
        }
        // 角色语言不一致：E8101 / E8103 都拒绝导入；W8102 只进 warnings（不在 errors）→ 放行
        return '角色语言不一致：' + msgs.join('；');
      }
    }
    if (blocks === 0) {
      return '这张卡是空的（外观 / 语音 / 人格 / 台词库都没有）';
    }
    return '';
  }

  /**
   * 评估一张卡的语言（导入校验 / materializeCardJson / readUser 缓存 共用）。
   * 只读文件、不写盘；任何读失败都按「缺该项」处理（不抛异常）。
   */
  private evaluateCardLanguage(root: string, declaredRaw: string | null, voiceDir: string,
    personaPath: string, linesPath: string, isV3: boolean): CardLanguageEval {
    const hasVoice: boolean = voiceDir.length > 0;
    let symbols: string[] = [];
    let g2pType: string = '';
    let metaReadable: boolean = false;
    if (hasVoice) {
      try {
        if (fileIo.accessSync(root + '/' + voiceDir + '/meta.json')) {
          const meta: CardLangMetaProbe =
            JSON.parse(this.readFileText(root + '/' + voiceDir + '/meta.json')) as CardLangMetaProbe;
          if (meta !== null && meta !== undefined && typeof meta === 'object' && !Array.isArray(meta)) {
            metaReadable = true;
            if (meta.symbols !== undefined && meta.symbols !== null && Array.isArray(meta.symbols)) {
              symbols = meta.symbols;
            }
            if (typeof meta.g2p_type === 'string') {
              g2pType = meta.g2p_type;
            }
          }
        }
      } catch (e) { /* meta 读不到 → metaReadable=false → W8102（other 放行） */ }
    }
    let personaText: string = '';
    try {
      if (personaPath.length > 0 && fileIo.accessSync(root + '/' + personaPath)) {
        personaText = this.readFileText(root + '/' + personaPath);
      }
    } catch (e) { /* 忽略 */ }
    const lineTexts: string[] = [];
    try {
      if (linesPath.length > 0 && fileIo.accessSync(root + '/' + linesPath)) {
        const lt: CardLangLinesProbe =
          JSON.parse(this.readFileText(root + '/' + linesPath)) as CardLangLinesProbe;
        if (lt !== null && lt !== undefined && lt.lines !== undefined && lt.lines !== null &&
          Array.isArray(lt.lines)) {
          for (let i = 0; i < lt.lines.length; i++) {
            const e: CardLangLineProbe = lt.lines[i];
            if (e !== null && e !== undefined && e.text !== undefined && e.text !== null) {
              lineTexts.push(e.text);
            }
          }
        }
      }
    } catch (e) { /* 忽略 */ }
    const langIn: CardLangInput = new CardLangInput();
    langIn.isV3 = isV3;
    langIn.hasVoice = hasVoice;
    langIn.metaReadable = metaReadable;
    langIn.declaredRaw = declaredRaw;
    langIn.symbols = symbols;
    langIn.g2pType = g2pType;
    langIn.personaText = personaText;
    langIn.linesText = lineTexts.join('\n');
    return CardLanguage.evaluateCard(langIn);
  }

  /**
   * 把分发格式的 manifest 翻译成运行时格式的 card.json。
   *
   * 为什么要两套：manifest 描述「包里有什么」（PC 和手机之间的契约），
   * card.json 描述「装在哪、怎么加载」（手机内部路径）。
   * 分开之后，将来改 manifest 结构不会影响已经装好的卡。
   *
   * v1 / v2 的差异**全部在这一层吃掉**：
   *   avatar.entry    → live2d   （运行时字段名不变，Index.ets / Cards.ets 不用改）
   *   avatar.viewHint → viewHint （新字段）
   *   voice.dir       → vitsDir
   * 所以同一张卡不论 v1 还是 v2 装完，产出的 card.json 结构完全一致。
   */
  private materializeCardJson(root: string, m: LcardManifest): void {
    const c: LcardContents = m.contents;
    const avatar: ResolvedAvatar = CardManager.resolveAvatar(c);
    const voice: ResolvedVoice = CardManager.resolveVoice(c);
    const anim: ResolvedAnim = CardManager.resolveAnim(c);
    const hint: Live2dHint = CardManager.resolveLive2dHint(c);
    const hasPmx: boolean = anim.present && anim.model.length > 0;
    // 'pmx' 写进 avatar.entry 是兼容写法：真正落盘时它走 anim 块，不再产生 live2d 字段
    const hasL2d: boolean = avatar.present && avatar.type !== 'pmx' && avatar.entry.length > 0;
    const hasVits: boolean = voice.present && voice.dir.length > 0;
    // 2026-12-15：语言判定结果随 card.json 落盘缓存（manifest.language 优先；否则符号+内容推断）
    // 2026-12-17：无语音纯外观卡的 manifest.language=other 保留进缓存（不参与语言一致性校验）
    // 2026-12-17 v2.3：判定/校验口径对齐 CardStudio 2.3.0；缓存带 langRule=2.3 与 persona/lines 分项。
    const langEval: CardLanguageEval = this.evaluateCardLanguage(root,
      (m.language !== undefined && m.language !== null) ? m.language : null,
      hasVits ? voice.dir : '',
      c.persona !== undefined ? c.persona : '',
      c.lines !== undefined ? c.lines : '',
      m.version >= 3);
    // 注意：Live2D 存的是「入口文件路径」，运行时由 Live2DLoader 处理
    const obj: RawCardJson = {
      id: m.id,
      name: m.name,
      subtitle: m.subtitle !== undefined ? m.subtitle : '',
      author: m.author !== undefined ? m.author : '',
      // 只用于展示：v1 卡与改动前逐字一致（'1.0'），v2 卡是 '2.0'，v3 卡是 '3.0'
      version: m.version >= 3 ? '3.0' : (m.version > 1 ? '2.0' : '1.0'),
      builtin: false,
      // voice / live2d 缺省一律写空串（以前写 'builtin'，表示沿用内置资源；内置已移除）。
      // 空串在 readUser 里的语义是「这张卡没有自带语音 / 外观」，行为与旧 'builtin' 之外的分支一致。
      voice: hasVits ? m.id : '',
      vitsDir: hasVits ? voice.dir : '',
      live2d: hasL2d ? avatar.entry : '',
      // 取景提示：v2 卡按卡声明；v1 卡没写就是 auto（= 老的按 canvas 比例猜）
      viewHint: hasL2d ? avatar.viewHint : 'auto',
      // PMX/MMD 外观（可选块）；字段全部显式写出，运行时读卡不再做缺省推断
      anim: hasPmx ? {
        type: 'pmx',
        model: anim.model,
        motion: anim.motion,
        idle: anim.idle,
        rig: anim.rig,
        expressions: anim.expressions,
        materials: anim.materials,
        idleBaked: anim.idleBaked,
        expressionsMap: Object.keys(anim.expressionsMap).length > 0 ? anim.expressionsMap : undefined,
        hide: anim.hide.length > 0 ? anim.hide : undefined
      } : undefined,
      // v3：Live2D 匹配线索（仅元信息；没有就不写）；运行时 readUser 读回 CardInfo.live2dHint
      live2dHint: hint.present ? {
        names: hint.names,
        motionGroups: hint.motionGroups,
        paramSig: hint.paramSig,
        textureCount: hint.textureCount,
        preferredModelId: hint.preferredModelId
      } : undefined,
      linesFile: c.lines !== undefined ? c.lines : '',
      personaFile: c.persona !== undefined ? c.persona : '',
      language: langEval.language,
      voiceLang: langEval.voiceLang,
      contentLang: langEval.contentLang,
      personaLang: langEval.personaLang,
      linesLang: langEval.linesLang,
      langConsistent: langEval.consistent,
      langRaw: langEval.declaredRaw,
      langRule: CardLanguage.RULE_VERSION,
      langDeclared: langEval.declared,
      langSource: langEval.source,
      langWarning: langEval.warning,
    };
    if (m.version < 3 && hasL2d) {
      // v2 → v3 迁移的兼容分支：不把内嵌模型搬出卡（公共目录写入权限因机型而异），
      // 沙箱里的卡照旧按内嵌 live2d 加载；只留一条诊断，方便排查「为什么 v3 卡还有外观」。
      ResourceDir.diag(this.ctx.filesDir, 'install: v' + m.version
        + ' 卡内嵌 live2d ' + avatar.entry + '，按兼容路径保留（v3 起 Live2D 模型请放 live2d/ 目录）');
    }
    const json: string = JSON.stringify(obj);
    const f = fileIo.openSync(root + '/card.json',
      fileIo.OpenMode.CREATE | fileIo.OpenMode.READ_WRITE | fileIo.OpenMode.TRUNC);
    try {
      fileIo.writeSync(f.fd, new util.TextEncoder().encodeInto(json).buffer);
    } finally {
      fileIo.closeSync(f);
    }
    // W8102 是 warning（允许导入）：只记 diag，不拒绝
    for (let i = 0; i < langEval.warnings.length; i++) {
      const w: CardLangIssue = langEval.warnings[i];
      ResourceDir.diag(this.ctx.filesDir, 'cardLanguage: id=' + m.id + ' ' + w.code + ' ' + w.message);
    }
    // report.json.language（CardStudio 2.2+）只读来打一行 diag；不参与路由/校验
    this.logReportLanguage(root);
  }

  /**
   * 读 report.json 的 language 段（可选），只写一行 diag：
   *   card lang report: voice=ja persona=ja lines=ja consistent=true
   * report.json 缺失 / 无 language 段 / 读失败 → 不写、不抛（旧卡/旧打包器没有这段）。
   * **不参与路由**：路由只看 manifest.language/推断（card.json 的 language/langSource）。
   */
  private logReportLanguage(root: string): void {
    try {
      if (!fileIo.accessSync(root + '/report.json')) {
        return;
      }
      const rep: CardReportProbe = JSON.parse(this.readFileText(root + '/report.json')) as CardReportProbe;
      if (rep === null || rep === undefined) {
        return;
      }
      const lang: CardReportLangProbe | undefined = rep.language;
      if (lang === undefined || lang === null) {
        return;
      }
      let voice: string | null = null;
      if (lang.voice !== undefined && lang.voice !== null) {
        voice = lang.voice;
      }
      let persona: string = 'other';
      if (lang.persona !== undefined && lang.persona !== null) {
        persona = lang.persona;
      }
      let lines: string = 'other';
      if (lang.lines !== undefined && lang.lines !== null) {
        lines = lang.lines;
      }
      const consistent: boolean = lang.consistent === true;
      ResourceDir.diag(this.ctx.filesDir,
        CardLanguage.formatReportLanguage(voice, persona, lines, consistent));
    } catch (e) { /* report.json 可选：读不到不记 */ }
  }

  /**
   * 一行摘要（给 UI 显示，不要塞整份 JSON，否则卡片会被撑高）。
   *
   * 2026-12-12：`'builtin'`（内置外观/语音）已不存在，标签按「有没有自带」两态显示。
   */
  static summaryOf(c: CardInfo): string {
    const parts: string[] = [];
    if (c.fromRoot) {
      // 第一个标签先说来源：用户要能一眼看出「这张是从 Download/com.livetts.app 来的」
      parts.push('公共目录');
    }
    if (c.isPmx()) {
      // PMX 卡：外观是 3D 模型 + 动作，摘要里要能一眼看出它和 Live2D 卡不是一类
      parts.push(c.animMotion.length > 0 ? 'PMX 3D 外观 · 带动作' : 'PMX 3D 外观');
    } else {
      parts.push(c.live2d.length > 0 ? '自定义外观' : '无自带外观');
    }
    if (c.vitsDir.length > 0) {
      parts.push('自带语音');
    } else {
      // v2 规范里 voice 是「强烈建议」但**允许缺失**（.pth → .ms 的转换工具还没做）。
      // 缺了必须让用户一眼看出「这张卡没自带声音」，不能悄悄用宿主声音装作正常。
      parts.push('无自带语音 · 沿用宿主声音');
    }
    if (c.personaText.length > 0) {
      parts.push('自定义人格');
    }
    return parts.join(' · ');
  }

  /** 按 id 找卡（只有沙箱卡；内置卡已移除） */
  find(id: string): CardInfo | null {
    const us: CardInfo[] = this.scanUser();
    for (let i = 0; i < us.length; i++) {
      if (us[i].id === id) {
        return us[i];
      }
    }
    return null;
  }

  /**
   * 当前激活的卡 id。
   *
   * 真相在索引的 `active`；`active.txt` 只是兼容镜像（Index 冷启预判 PMX 时直接读它）。
   * 返回**空串** = 「一张卡都没有」：⚠️ 以前这里回落到「第一张内置卡」，于是新用户一开机
   * 就被塞了张内置角色；内置卡移除后必须返回空串，Index.boot 才会走「空壳 + 导入引导」。
   */
  getActiveId(): string {
    this.reloadIndexFromDisk();
    if (this.activeId.length > 0) {
      return this.activeId;
    }
    // 索引里没有 active（老版本写的 active.txt / 手改过索引）→ 兼容读一次并收进索引
    try {
      const p: string = this.cardsDir + '/active.txt';
      if (fileIo.accessSync(p)) {
        const s: string = this.readFileText(p).trim();
        if (s.length > 0 && s.indexOf('/') < 0 && s.indexOf('..') < 0) {
          this.activeId = s;
          this.saveIndex();
          return s;
        }
      }
    } catch (e) { /* 忽略 */ }
    return '';
  }

  /**
   * 切换激活卡（只写记录，真正加载由调用方做）。
   *
   * 返回 false = **索引没写成功**（重启后会回到上一张卡），调用方必须让用户看见。
   * 为什么还写 active.txt：Index.activeCardIsPmx 冷启时只读这两个小文件，用它做
   * 「这次开机是不是 PMX 卡」的预判；镜像失败只影响那条预判，不影响切卡本身。
   */
  setActiveId(id: string): boolean {
    const clean: string = id.trim();
    if (clean.length === 0 || clean.indexOf('/') >= 0 || clean.indexOf('..') >= 0) {
      return false;
    }
    this.reloadIndexFromDisk();          // 2026-12-17：先读后写，active 写入不丢其它卡条目
    this.activeId = clean;
    try {
      this.saveIndex();
    } catch (e) {
      return false;
    }
    this.mirrorActiveFile();
    return fileIo.accessSync(this.getIndexPath());
  }

  /**
   * 删除一张卡。
   *
   * 2026-12-12：`if (c.builtin) return '内置卡不能删除'` 的保护已删除 ——
   * `find()` 只返回沙箱卡，而「内置卡」这个概念在包里已经不存在了。
   *
   * 2026-12-13：删除是「目录 + 索引条目 + （公共目录来的）墓碑」三件事一起做。
   * 只删目录不删索引 → 下次对账会把它收编回来（假删）；只删索引不删目录 → 目录永远
   * 占着几百 MB 且列表里看不见（最糟）。所以顺序是：先删目录（失败就整体失败），
   * 再删索引，最后打墓碑。
   */
  remove(id: string): string {
    this.reloadIndexFromDisk();
    const c: CardInfo | null = this.find(id);
    const entry: CardIndexEntry | null = this.entryOf(id);
    if (c === null && entry === null) {
      return '卡不存在';
    }
    const root: string = this.cardsDir + '/' + id;
    try {
      this.rmrf(root);
    } catch (e) {
      const err = e as BusinessError;
      return '删除失败: ' + err.message;
    }
    this.dropIndex(id);
    if (entry !== null && entry.sourceZip.length > 0) {
      // 公共目录来的卡：删掉的只是沙箱副本，源 .lcard 还在 Download/com.livetts.app/cards/。
      // 打个墓碑（同名同大小不再自动导入），否则下次同步会把它又装回来（"删了又回来"最招人烦）。
      this.addTombstone(entry.sourceZip, entry.sourceSize);
    }
    this.saveIndex();
    ResourceDir.diag(this.ctx.filesDir, 'remove: id=' + id
      + (entry !== null ? ' sourceZip=' + (entry.sourceZip.length > 0 ? entry.sourceZip : '-') : '')
      + '（索引条目已删' + (entry !== null && entry.sourceZip.length > 0 ? '，已打墓碑' : '') + '）');
    if (entry !== null && entry.fromRoot) {
      return '已删除 App 内副本；源文件仍在资源目录里（要彻底删请去 '
        + AppPaths.downloadFolderLabel() + '/cards/）';
    }
    return '';
  }

  private rmrf(path: string): void {
    let names: string[] = [];
    try {
      names = fileIo.listFileSync(path);
    } catch (e) {
      names = [];
    }
    for (let i = 0; i < names.length; i++) {
      const p: string = path + '/' + names[i];
      try {
        if (fileIo.statSync(p).isDirectory()) {
          this.rmrf(p);
        } else {
          fileIo.unlinkSync(p);
        }
      } catch (e) { /* 忽略单个失败 */ }
    }
    try {
      fileIo.rmdirSync(path);
    } catch (e) { /* 忽略 */ }
  }

  /**
   * 从文件选择器返回的 URI 复制到沙箱路径。
   *
   * 为什么不用 `fileIo.copyFile(src, dst)`：它只接受沙箱路径，
   * 拿到 `file://docs/storage/...` 这种 URI 会直接报
   * "No such file or directory"。
   * 而 `openSync(uri)` 是支持 URI 的，所以走 fd 流式复制。
   *
   * 分块 4 MB：1.3 GB 的模型也不会撑爆内存。
   */
  private copyFromUri(uri: string, dstPath: string): void {
    const CHUNK: number = 4 * 1024 * 1024;
    const src = fileIo.openSync(uri, fileIo.OpenMode.READ_ONLY);
    let out: fileIo.File | null = null;
    try {
      out = fileIo.openSync(dstPath,
        fileIo.OpenMode.CREATE | fileIo.OpenMode.READ_WRITE | fileIo.OpenMode.TRUNC);
      const buf = new ArrayBuffer(CHUNK);
      while (true) {
        const n: number = fileIo.readSync(src.fd, buf);
        if (n <= 0) {
          break;
        }
        fileIo.writeSync(out.fd, buf.slice(0, n));
      }
    } finally {
      try {
        fileIo.closeSync(src);
      } catch (e) { /* 忽略 */ }
      if (out !== null) {
        try {
          fileIo.closeSync(out);
        } catch (e) { /* 忽略 */ }
      }
    }
  }

  /**
   * 异步分块复制 zip（带进度、可取消）。
   *
   * 与 copyFromUri 的区别只在「让不让主线程让出」：自动同步是在启动/进页面时跑的，
   * 同步拷一个 100~300MB 的 zip 会卡住 UI（本工程有 AppFreeze 前科）。
   * 取消时抛错，让 installFrom 的调用方拿到「复制压缩包失败: 已取消」。
   */
  private async copyZipAsync(srcRef: string, dstPath: string,
    onProgress: ((s: string) => void) | null,
    cancelled: (() => boolean) | null): Promise<void> {
    const total: number = ResourceDir.sizeOf(srcRef);
    let lastPct: number = -10;
    const n: number = await ResourceDir.copyAsync(srcRef, dstPath, (done: number) => {
      if (total <= 0 || onProgress === null) {
        return;
      }
      const pct: number = Math.floor(done * 100 / total);
      // 每 10% 才回调一次：百分比每 1% 刷 UI 纯属浪费
      if (pct >= lastPct + 10) {
        lastPct = pct;
        onProgress('复制 ' + Math.floor(pct / 10) * 10 + '%');
      }
    }, cancelled);
    if (n < 0) {
      throw new Error('已取消');
    }
  }

  // ---- 文件读取工具 ----

  // `readRawText` / `readRawTextOrEmpty` 已删除（2026-12-12）：
  // 它们唯一的调用方是已删除的 `readBuiltin()`（读 rawfile 里的内置卡）。
  // 现在所有卡都从沙箱读，统一走下面的 readFileText。

  private readFileText(path: string): string {
    const stat = fileIo.statSync(path);
    const size: number = stat.size;
    const f = fileIo.openSync(path, fileIo.OpenMode.READ_ONLY);
    const buf = new ArrayBuffer(size);
    try {
      fileIo.readSync(f.fd, buf);
    } finally {
      fileIo.closeSync(f);
    }
    return util.TextDecoder.create('utf-8').decodeToString(new Uint8Array(buf));
  }

  // ---- 导入（保留原有能力） ----

  async addFromPicker(): Promise<CardInfo | null> {
    const opts = new picker.DocumentSelectOptions();
    opts.maxSelectNumber = 1;
    const p = new picker.DocumentViewPicker(this.ctx);
    const uris: string[] = await p.select(opts);
    if (uris === undefined || uris.length === 0) {
      return null;
    }
    return await this.install(uris[0]);
  }

  /**
   * 把用户选的压缩包解压成一张卡。
   *
   * 流程：选中的 zip → 临时目录 → `zlib.decompressFile` → 校验 card.json
   *      → 移动到 `cards/<id>/` → 返回 CardInfo
   *
   * 兼容两种打包方式：zip 根目录直接是 card.json，或者多套了一层文件夹。
   */
  async install(uri: string): Promise<CardInfo> {
    // 用户手动选的 zip：沿用老的同步复制（本来就是用户点在等，行为不变）
    return await this.installFrom(uri, null, null, '', false);
  }

  /**
   * install 的真实实现（手动导入 / 公共目录自动导入共用一条流水线）。
   *
   * @param onProgress 非 null = 回报进度（同时强制走异步分块复制）
   * @param cancelled  异步复制时是否被取消（null = 不可取消）
   * @param sha256     清单里给了才做完整性校验（空串 = 跳过，只按 size 去重）
   * @param asyncCopy  **自动同步必须传 true**：同步拷 100~300MB 的 zip 会卡主线程，
   *                   本工程 2026-11-29 就因主线程阻塞 10 秒被判 AppFreeze 杀掉过
   */
  private async installFrom(srcRef: string, onProgress: ((s: string) => void) | null,
    cancelled: (() => boolean) | null, sha256: string, asyncCopy: boolean): Promise<CardInfo> {
    // 三条路共用 _import 临时目录，并发会互相踩；这里是唯一的入口锁
    if (CardManager.importBusy) {
      const busyBad: CardInfo = new CardInfo();
      busyBad.detail = '另一个导入正在进行，请稍后再试';
      return busyBad;
    }
    CardManager.importBusy = true;
    try {
      return await this.installOne(srcRef, onProgress, cancelled, sha256, asyncCopy);
    } finally {
      CardManager.importBusy = false;
    }
  }

  /** installFrom 的实际工作体（调用前必须已持有 importBusy） */
  private async installOne(srcRef: string, onProgress: ((s: string) => void) | null,
    cancelled: (() => boolean) | null, sha256: string, asyncCopy: boolean): Promise<CardInfo> {
    const tmp: string = this.cardsDir + '/_import';
    // 清理上次的残留
    try {
      this.rmrf(tmp);
    } catch (e) { /* 忽略 */ }
    try {
      fileIo.mkdirSync(tmp, true);
    } catch (e) { /* 已存在 */ }

    const zipPath: string = tmp + '/in.zip';
    // ⚠️ 不能用 fileIo.copyFile(uri, dst)：文件选择器给的是 file:// URI，
    // copyFile 只接受沙箱路径，会报 "No such file or directory"。
    // 必须 openSync(uri) 拿到 fd 再流式复制（importPersonaModel 一直这么写）。
    try {
      if (asyncCopy) {
        // 自动同步走异步分块 + 让出主线程（100~300MB 同步拷会踩 AppFreeze）
        await this.copyZipAsync(srcRef, zipPath, onProgress, cancelled);
      } else {
        this.copyFromUri(srcRef, zipPath);
      }
    } catch (e) {
      const err = e as BusinessError;
      const bad: CardInfo = new CardInfo();
      const msg: string = (err !== null && err !== undefined && err.message) ? err.message : String(e);
      bad.detail = '复制压缩包失败: ' + msg;
      return bad;
    }

    // 清单给了 sha256 才校验（推包脚本算得出，App 侧覆盖「传输出错/换了一半」）
    if (sha256.length > 0) {
      const got: string = await ResourceDir.sha256Of(zipPath);
      if (got.length === 0) {
        ResourceDir.diag(this.ctx.filesDir, 'installFrom: sha256 计算失败，跳过校验 ' + srcRef);
      } else if (got !== sha256) {
        const bad: CardInfo = new CardInfo();
        bad.detail = 'sha256 不匹配（期望 ' + sha256 + '，实际 ' + got + '），已丢弃压缩包';
        try {
          this.rmrf(tmp);
        } catch (e2) { /* 忽略 */ }
        return bad;
      }
    }

    const outDir: string = tmp + '/out';
    try {
      fileIo.mkdirSync(outDir, true);
    } catch (e) { /* 已存在 */ }

    // 1) 解压
    try {
      await zlib.decompressFile(zipPath, outDir);
    } catch (e) {
      const err = e as BusinessError;
      const bad: CardInfo = new CardInfo();
      bad.detail = '解压失败（可能不是 zip）: ' + err.message;
      return bad;
    }

    // 2) 找出真正的卡根目录（兼容"多套一层文件夹"）
    let root: string = outDir;
    let entries: string[] = [];
    try {
      entries = fileIo.listFileSync(outDir);
    } catch (e) {
      entries = [];
    }
    const visible: string[] = entries.filter((n: string) => !n.startsWith('.') && n !== '__MACOSX');
    if (visible.length === 1) {
      const only: string = outDir + '/' + visible[0];
      try {
        if (fileIo.statSync(only).isDirectory() &&
            (fileIo.accessSync(only + '/manifest.json') || fileIo.accessSync(only + '/card.json'))) {
          root = only;
        }
      } catch (e) { /* 就当是单文件卡 */ }
    }

    // 3) 校验：新格式认 manifest.json，旧格式认 card.json
    const hasManifest: boolean = fileIo.accessSync(root + '/manifest.json');
    const hasCard: boolean = fileIo.accessSync(root + '/card.json');
    if (!hasManifest && !hasCard) {
      const bad: CardInfo = new CardInfo();
      bad.detail = '压缩包里找不到 manifest.json（新格式）或 card.json（旧格式），不是有效的角色卡';
      return bad;
    }

    // 3.5) 新格式：校验 manifest 并生成运行时用的 card.json
    let manifestId: string = '';
    let manifestName: string = '';
    /** v2 卡内嵌 live2d 的入口（v2 → v3 迁移用；空串 = 不需要迁移） */
    let embeddedLive2d: string = '';
    if (hasManifest) {
      const v: string = this.validateManifest(root);
      if (v.length > 0) {
        const bad: CardInfo = new CardInfo();
        bad.detail = v;
        return bad;
      }
      try {
        const m: LcardManifest = JSON.parse(this.readFileText(root + '/manifest.json')) as LcardManifest;
        manifestId = m.id;
        manifestName = m.name;
        const av: ResolvedAvatar = CardManager.resolveAvatar(m.contents);
        if (m.version < 3 && av.present && av.type === 'live2d' && av.entry.length > 0) {
          embeddedLive2d = av.entry;
        }
        this.materializeCardJson(root, m);
      } catch (e) {
        const err = e as BusinessError;
        const bad: CardInfo = new CardInfo();
        bad.detail = 'manifest 转换失败: ' + err.message;
        return bad;
      }
    }

    // 4) 决定 id（**卡片身份 = manifest.id**，老格式用 card.json 的 id）
    let id: string = 'card' + Date.now().toString();
    let name: string = id;
    if (hasManifest) {
      id = manifestId.length > 0 ? manifestId : id;
      name = manifestName.length > 0 ? manifestName : id;
    } else {
      try {
        const raw: RawCardJson = JSON.parse(this.readFileText(root + '/card.json')) as RawCardJson;
        if (raw.id !== undefined && raw.id.length > 0) {
          id = raw.id;
        }
        if (raw.name !== undefined && raw.name.length > 0) {
          name = raw.name;
        }
      } catch (e) { /* 用默认 id */ }
    }
    id = CardManager.sanitizeId(id);
    // 指纹：manifest.json（老卡 card.json）的 sha256。用来区分「同名不同内容」，
    // 也让索引能回答「这份是不是从别的 zip 装出来的同一个 id」。
    let manifestHash: string = '';
    try {
      const hashOf: string = hasManifest ? (root + '/manifest.json') : (root + '/card.json');
      manifestHash = await ResourceDir.sha256Of(hashOf);
    } catch (e) { /* 算不出来就留空，不影响安装 */ }

    // 5) 落盘：**按 id upsert + 原子替换**（绝不再产生 `_1` / `_2` 副本）
    //
    // 旧逻辑（已删）：`while (accessSync(finalDir)) finalDir = id + '_' + n`
    //   —— 它把「同一个 id 又装了一次」偷换成「再存一份」，于是沙箱里出现
    //   xya / xya_1、hk416 / hk416_1（每份 120MB），而且两份里哪份是坏的根本没人知道。
    //
    // 新逻辑（三步，都在 cards/ 同一个文件系统里，rename 是原子的）：
    //   ① 解压结果 rename → cards/.tmp_<id>（点开头，不会被当卡；中途失败只留垃圾）
    //   ② 旧目录（同 id）rename → cards/.old_<id>（**先挪走再装**，旧卡这一刻还完整）
    //   ③ .tmp_<id> rename → cards/<id>（成功才算装完）
    // ③ 失败 → 把 .old_<id> 挪回去（旧卡恢复原状），返回错误；
    // 全程成功才删 .old_<id> 与 _import 临时目录。
    const finalDir: string = this.cardsDir + '/' + id;
    const stageDir: string = this.cardsDir + '/.tmp_' + id;
    const oldDir: string = this.cardsDir + '/.old_' + id;
    // 上次残留（被杀在 ②③ 之间）：先清掉，避免 rename 目标已存在
    this.rmrfQuiet(stageDir);
    this.rmrfQuiet(oldDir);
    try {
      fileIo.renameSync(root, stageDir);
    } catch (e) {
      const err = e as BusinessError;
      const bad: CardInfo = new CardInfo();
      bad.detail = '安装失败（暂存目录）: ' + err.message;
      return bad;
    }
    let hadOld: boolean = false;
    if (fileIo.accessSync(finalDir)) {
      try {
        fileIo.renameSync(finalDir, oldDir);
        hadOld = true;
      } catch (e) {
        // 旧卡挪不走 = 不能覆盖（宁可保留旧卡，也不能删了装不上）：把暂存目录清掉再失败
        const err = e as BusinessError;
        this.rmrfQuiet(stageDir);
        const bad: CardInfo = new CardInfo();
        bad.detail = '安装失败（旧卡无法让位，已保留旧卡）: ' + err.message;
        return bad;
      }
    }
    try {
      fileIo.renameSync(stageDir, finalDir);
    } catch (e) {
      const err = e as BusinessError;
      // 回滚：旧卡挪回来，暂存目录删掉
      if (hadOld) {
        try {
          fileIo.renameSync(oldDir, finalDir);
        } catch (e2) {
          ResourceDir.diag(this.ctx.filesDir, 'install: 回滚失败，旧卡在 ' + oldDir
            + '（启动时 cleanup 会把它清掉，需要人工放回）');
        }
      }
      this.rmrfQuiet(stageDir);
      const bad: CardInfo = new CardInfo();
      bad.detail = '安装失败（旧卡已保留）: ' + err.message;
      return bad;
    }
    this.rmrfQuiet(oldDir);

    try {
      this.rmrf(tmp);
    } catch (e) { /* 忽略 */ }

    // 6) 写索引：同 id 的旧条目直接被覆盖（name/hash/installedAt 全部刷新）
    const dirBytes: number = this.dirBytes(finalDir);
    // 2026-12-17：解压/复制耗时期间别的 CardManager 可能已写盘 → 写前重读，只 upsert 本卡
    this.reloadIndexFromDisk();
    const prev: CardIndexEntry | null = this.entryOf(id);
    // 来源信息（sourceZip）属于「谁装的」：手选安装时没有来源 zip，但如果是同 id 覆盖，
    // 保留原来的来源（否则用户删卡时的方言提示/墓碑会丢）。
    this.putIndex(id, name, manifestHash, dirBytes,
      prev !== null ? prev.sourceZip : '', prev !== null ? prev.sourceSize : -1,
      prev !== null ? prev.fromRoot : false);
    this.saveIndex();
    ResourceDir.diag(this.ctx.filesDir, 'install: id=' + id + ' size=' + Math.round(dirBytes / 1048576)
      + 'MB hash=' + (manifestHash.length > 0 ? manifestHash.substring(0, 12) : '-')
      + (hadOld ? '（upsert：已替换旧卡）' : '（新装）'));

    // v2 → v3 迁移（PACKER_HANDOFF §12.2 最后一条）：内嵌 live2d → 用户模型库 + 绑定表。
    // 卡内嵌入口保留（v2 兼容加载路径不变）；迁移失败只写 diag，不影响安装结果。
    if (embeddedLive2d.length > 0) {
      this.migrateEmbeddedLive2d(id, finalDir, embeddedLive2d);
    }

    const card: CardInfo = this.readUser(finalDir, id);
    if (!card.ok) {
      card.detail = card.detail.length > 0 ? card.detail : `已安装「${name}」，但结构可能不完整`;
    }
    return card;
  }

  // ---------------- v2 → v3 迁移（内嵌 live2d → 用户模型库 + 绑定表） ----------------

  /**
   * 迁移用的资源根引用：优先 root_dir.txt，其次 download_dir.txt（Index 授权 DOWNLOAD 目录时写）。
   * 都没有返回空串（迁移跳过，卡内嵌外观继续可用）。
   */
  private migrationRootRef(): string {
    // 写文件需要真实路径：优先 Index 授权 DOWNLOAD 目录时落盘的 download_dir.txt（实测可写），
    // 再退回 root_dir.txt 的 URI（FileUri.path 能转出真实路径时也可用）。
    try {
      const saved: string = ResourceDir.readTextQuiet(this.ctx.filesDir + '/download_dir.txt').trim();
      if (saved.length > 0) {
        try {
          if (fileIo.accessSync(saved)) {
            return saved;
          }
        } catch (e) { /* 记录已失效 */ }
      }
    } catch (e2) { /* 读不到 */ }
    if (this.rootUri.length > 0) {
      return this.rootUri;
    }
    return '';
  }

  /**
   * v2 → v3 迁移（PACKER_HANDOFF §12.2 / LCARD_FORMAT §7.5）：
   * 把 v2 卡内嵌的 Live2D 模型**复制**到用户模型库 `Download/com.livetts.app/live2d/<modelId>/`，
   * 并在 `index.json.avatarBinding` 写一条 source='user'（已确认）的绑定。
   *
   * 约束（都是刻意的）：
   *  - 卡内嵌 `live2d` 入口**保留**：运行时优先级 = 卡内嵌外观 > 绑定模型，v2 兼容加载路径不变；
   *  - 幂等：目标模型目录已有入口文件时不重复复制（重装/重复导入不反复拷）；
   *  - 已有用户绑定（source='user' 或 confirmed）不覆盖；
   *  - 资源目录未授权 / 写不进去 / 文件缺失 → 只写 diag，不影响安装结果（卡照常可用）。
   */
  private migrateEmbeddedLive2d(cardId: string, cardDir: string, entry: string): void {
    const tag: string = 'v2→v3 迁移(' + cardId + '): ';
    try {
      const rootRef: string = this.migrationRootRef();
      if (rootRef.length === 0) {
        ResourceDir.diag(this.ctx.filesDir, tag + '未设置资源目录（'
          + AppPaths.downloadFolderLabel() + '），跳过解包；卡内嵌外观继续可用');
        return;
      }
      const rootPath: string = ResourceDir.isUri(rootRef) ? ResourceDir.toFsPath(rootRef) : rootRef;
      if (rootPath.length === 0) {
        ResourceDir.diag(this.ctx.filesDir, tag + '资源目录 URI 无法转真实路径，跳过解包');
        return;
      }
      const rel: string = entry.split('\\').join('/');
      if (rel.startsWith('/') || rel.split('/').indexOf('..') >= 0) {
        ResourceDir.diag(this.ctx.filesDir, tag + '内嵌入口路径不合法（拒绝越界）：' + entry);
        return;
      }
      const lastSlash: number = rel.lastIndexOf('/');
      const dirRel: string = lastSlash >= 0 ? rel.substring(0, lastSlash) : '';
      const fileRel: string = lastSlash >= 0 ? rel.substring(lastSlash + 1) : rel;
      let modelId: string = fileRel;
      if (modelId.toLowerCase().endsWith('.model3.json')) {
        modelId = modelId.substring(0, modelId.length - 12);
      }
      modelId = modelId.trim();
      if (modelId.length === 0 || modelId === '.' || modelId === '..'
          || modelId.indexOf('/') >= 0 || modelId.indexOf('\\') >= 0) {
        ResourceDir.diag(this.ctx.filesDir, tag + '内嵌入口文件名不能当 modelId：' + entry);
        return;
      }
      const srcDir: string = cardDir + '/' + dirRel;
      if (!fileIo.accessSync(srcDir)) {
        ResourceDir.diag(this.ctx.filesDir, tag + '卡内模型目录不存在：' + dirRel);
        return;
      }
      const dstDir: string = rootPath + '/' + ResourceDir.SUB_LIVE2D + '/' + modelId;
      const dstEntry: string = dstDir + '/' + fileRel;
      let dstEntryHere: boolean = false;
      try {
        dstEntryHere = fileIo.accessSync(dstEntry);
      } catch (e) {
        dstEntryHere = false;
      }
      if (!dstEntryHere) {
        try {
          fileIo.mkdirSync(dstDir, true);
        } catch (e2) { /* 已存在 */ }
        const st: MigrateCopyState = new MigrateCopyState();
        this.copyTree(srcDir, dstDir, st, 0);
        let okEntry: boolean = false;
        try {
          okEntry = fileIo.accessSync(dstEntry);
        } catch (e3) {
          okEntry = false;
        }
        if (st.failed > 0 || !okEntry) {
          ResourceDir.diag(this.ctx.filesDir, tag + '复制失败（files=' + st.files
            + ' failed=' + st.failed + '），未写绑定；卡内嵌外观继续可用');
          return;
        }
        ResourceDir.diag(this.ctx.filesDir, tag + '已解包到 live2d/' + modelId
          + '（files=' + st.files + ' bytes=' + st.bytes + '）');
      } else {
        ResourceDir.diag(this.ctx.filesDir, tag + 'live2d/' + modelId + ' 已存在，跳过复制');
      }
      const cur: AvatarBinding | null = this.getAvatarBinding(cardId);
      if (cur !== null && (cur.source === 'user' || cur.confirmed)) {
        ResourceDir.diag(this.ctx.filesDir, tag + '已有用户绑定 ' + cur.modelId + '，保留');
        return;
      }
      const ok: boolean = this.setAvatarBinding(cardId, modelId, 'user', 'high', ['v2-migration']);
      ResourceDir.diag(this.ctx.filesDir, tag + (ok ? '已写 avatarBinding → ' + modelId : '写 avatarBinding 失败'));
    } catch (e) {
      const err = e as BusinessError;
      const msg: string = (err !== null && err !== undefined && err.message) ? err.message : String(e);
      ResourceDir.diag(this.ctx.filesDir, tag + '异常：' + msg);
    }
  }

  /** 递归复制目录（卡沙箱 → 资源目录真实路径）；跳过点开头的隐藏项；上限 500 文件 / 8 层 */
  private copyTree(srcDir: string, dstDir: string, st: MigrateCopyState, depth: number): void {
    if (depth > 8 || st.files >= 500) {
      st.failed++;
      return;
    }
    let names: string[] = [];
    try {
      names = fileIo.listFileSync(srcDir);
    } catch (e) {
      st.failed++;
      return;
    }
    names.sort();
    for (let i = 0; i < names.length; i++) {
      const name: string = names[i];
      if (name.startsWith('.')) {
        continue;
      }
      const srcAbs: string = srcDir + '/' + name;
      const dstAbs: string = dstDir + '/' + name;
      let isDir: boolean = false;
      let size: number = 0;
      try {
        const s = fileIo.statSync(srcAbs);
        isDir = s.isDirectory();
        size = s.size;
      } catch (e) {
        st.failed++;
        continue;
      }
      if (isDir) {
        try {
          fileIo.mkdirSync(dstAbs, true);
        } catch (e2) { /* 已存在 */ }
        this.copyTree(srcAbs, dstAbs, st, depth + 1);
        continue;
      }
      try {
        this.copyFileRaw(srcAbs, dstAbs);
        st.files++;
        st.bytes += size;
      } catch (e3) {
        st.failed++;
      }
    }
  }

  /** 同步按块复制文件（源在卡沙箱、目标在资源目录真实路径；两边都是普通路径，不走 URI） */
  private copyFileRaw(src: string, dst: string): void {
    const input = fileIo.openSync(src, fileIo.OpenMode.READ_ONLY);
    let output: fileIo.File | null = null;
    try {
      output = fileIo.openSync(dst,
        fileIo.OpenMode.CREATE | fileIo.OpenMode.READ_WRITE | fileIo.OpenMode.TRUNC);
      const buf = new ArrayBuffer(256 * 1024);
      while (true) {
        const n: number = fileIo.readSync(input.fd, buf);
        if (n <= 0) {
          break;
        }
        fileIo.writeSync(output.fd, buf.slice(0, n));
      }
    } finally {
      try {
        fileIo.closeSync(input);
      } catch (e) { /* 忽略 */ }
      if (output !== null) {
        try {
          fileIo.closeSync(output);
        } catch (e2) { /* 忽略 */ }
      }
    }
  }

  /**
   * 把 manifest 里的 id 变成「能安全当目录名」的 id。
   *
   * 为什么必须做：id 来自压缩包（外部输入）。`../../x`、`a/b`、空串、`.`、`..`
   * 都会让 `cards/<id>` 变成任意路径 —— 这不是理论问题（自己打的包里已经出现过
   * 带空格和括号的 id）。规则：只留 [A-Za-z0-9._-]，其它字符换成 `_`；
   * 首字符不能是 `.`；空串 → 回退成 `card<时间戳>`。**同一个 manifest.id 永远得到同一个目录名**，
   * 这是 upsert 能按 id 命中的前提。
   */
  static sanitizeId(raw: string): string {
    let s: string = raw.trim();
    let out: string = '';
    for (let i = 0; i < s.length; i++) {
      const ch: string = s.charAt(i);
      const ok: boolean = (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z')
        || (ch >= '0' && ch <= '9') || ch === '.' || ch === '_' || ch === '-';
      out += ok ? ch : '_';
    }
    while (out.startsWith('.')) {
      out = out.substring(1);
    }
    if (out.length === 0) {
      return 'card' + Date.now().toString();
    }
    // 目录名上限 64 字符：太长的 id 在部分文件系统上会 ENOMEM/EINVAL
    return out.length > 64 ? out.substring(0, 64) : out;
  }
}
