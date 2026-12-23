import { fileIo } from '@kit.CoreFileKit';
import { util } from '@kit.ArkTS';
import { BusinessError } from '@kit.BasicServicesKit';
import { common } from '@kit.AbilityKit';
import { router } from '@kit.ArkUI';
import { promptAction } from '@kit.ArkUI';
import { AppColors } from '../theme/AppTheme';

/**
 * 本页颜色别名（唯一真源：`theme/AppTheme.ets`）。
 *
 * 2026-12-14 之前本页把色值裸写在 20 多处（改动/对比度调整要逐处找）；现在统一走
 * `Skin.xxx`，和其他页面同一套语义令牌 —— 华为应用市场色彩验收后不再有第二份色板。
 */
class Skin {
  static readonly bg: string = AppColors.bg;
  static readonly panel: string = AppColors.panel;
  static readonly panelSoft: string = AppColors.panelSoft;
  static readonly accent: string = AppColors.accent;
  static readonly warn: string = AppColors.warn;
  static readonly onAccent: string = AppColors.onAccent;
  static readonly textMain: string = AppColors.textMain;
  static readonly textSub: string = AppColors.textSub;
  static readonly textDim: string = AppColors.textDim;
  static readonly textFaint: string = AppColors.textFaint;
}

/**
 * 一个可选的人格模型（`persona/` 下的一个 `.gguf`）。
 * 为什么单独声明：ArkTS 不允许无类型的对象字面量，`models` 里必须有明确类型。
 */
interface PersonaModelItem {
  /** 文件名（含 .gguf）。**写进 active.txt 的就是它**，不含路径 */
  name: string;
  /** statSync().size 原始字节数，只用于排序 */
  size: number;
  /** 格式化后的体积，如「2.38 GB」 */
  sizeText: string;
  /** 一句人话说明（来自 describeModel） */
  desc: string;
}

/**
 * 人格设置（二级页面）。
 *
 * 为什么要「override 文件」这一层：
 *  - **内置卡**在 rawfile 里，只读，改不了
 *  - 所以用户的修改统一写到 `filesDir/persona_override.txt`
 *  - 加载时优先读 override，没有才用卡里的 `persona.txt`
 *
 * 这样内置卡也能被用户改，而不用重新打包 App。
 */
@Entry
@Component
struct PersonaEdit {
  @State text: string = '';
  @State status: string = '';
  @State saving: boolean = false;
  // ── 人格模型选择（2026-11-29 新增，与人格文本的 state 完全分开）──
  /** `persona/*.gguf` 列表，按体积从大到小 */
  @State models: PersonaModelItem[] = [];
  /** `active.txt` 里记住的文件名；'' = 用户还没选过 */
  @State activeModel: string = '';
  /** 模型区自己的状态行：切换成功/失败只写这里，不污染人格文本的 status */
  @State modelMsg: string = '';
  /** 沙箱根目录，仅本页用（模型相关读写在它下面拼） */
  private filesDir: string = '';
  /** 卡里自带的人格（用于「恢复默认」） */
  private cardDefault: string = '';
  private ctx: common.UIAbilityContext | null = null;
  private overridePath: string = '';

  aboutToAppear(): void {
    try {
      this.ctx = getContext(this) as common.UIAbilityContext;
      this.filesDir = this.ctx.filesDir;
      this.overridePath = this.ctx.filesDir + '/persona_override.txt';
    this.cardDefault = PersonaEdit.DEFAULT_PERSONA;
      this.loadCurrent();
      // 模型列表与人格文本互不影响：前者失败不该让页面白屏，
      // 所以它是独立方法、自己把原因写进 modelMsg（不是吞异常）。
      this.loadModels();
    } catch (e) {
      const err = e as BusinessError;
      this.status = '初始化失败: ' + err.message;
    }
  }

  /** 读当前生效的人格：override > AppStorage 里缓存的卡默认值 */
  private loadCurrent(): void {
    const cached: string = (AppStorage.get<string>('cardPersona') ?? '') as string;
    if (cached.length > 0) {
      this.cardDefault = cached;
    }
    try {
      if (this.overridePath.length > 0 && fileIo.accessSync(this.overridePath)) {
        const st = fileIo.statSync(this.overridePath);
        const f = fileIo.openSync(this.overridePath, fileIo.OpenMode.READ_ONLY);
        const buf = new ArrayBuffer(st.size);
        try {
          fileIo.readSync(f.fd, buf);
        } finally {
          fileIo.closeSync(f);
        }
        const s: string = util.TextDecoder.create('utf-8').decodeToString(new Uint8Array(buf));
        if (s.trim().length > 0) {
          this.text = s;
          this.status = `已加载自定义人格（${s.length} 字）`;
          return;
        }
      }
    } catch (e) { /* 降级到默认 */ }
    this.text = this.cardDefault;
    this.status = '当前使用默认人格';
  }

  private save(): void {
    if (this.ctx === null) {
      return;
    }
    const t: string = this.text.trim();
    if (t.length === 0) {
      this.status = '人格不能为空';
      return;
    }
    this.saving = true;
    try {
      const enc = new util.TextEncoder();
      const buf = enc.encodeInto(t);
      const f = fileIo.openSync(this.overridePath,
        fileIo.OpenMode.CREATE | fileIo.OpenMode.READ_WRITE | fileIo.OpenMode.TRUNC);
      try {
        fileIo.writeSync(f.fd, buf.buffer);
      } finally {
        fileIo.closeSync(f);
      }
      // 通知首页立即生效
      AppStorage.setOrCreate('personaOverride', t);
      this.status = `已保存（${t.length} 字），返回后立即生效`;
      promptAction.showToast({ message: '人格已保存', duration: 1500 });
    } catch (e) {
      const err = e as BusinessError;
      this.status = '保存失败: ' + err.message;
    } finally {
      this.saving = false;
    }
  }

  private reset(): void {
    try {
      if (fileIo.accessSync(this.overridePath)) {
        fileIo.unlinkSync(this.overridePath);
      }
    } catch (e) { /* 忽略 */ }
    this.text = this.cardDefault;
    AppStorage.setOrCreate('personaOverride', '');
    this.status = '已恢复默认人格';
    promptAction.showToast({ message: '已恢复默认', duration: 1500 });
  }

  // ── 人格模型选择 ────────────────────────────────────────────────────
  //
  // 为什么让用户自己选而不是代码定：实测不同模型是**硬权衡**（见 docs/MODEL_MATRIX.md）——
  // 4B 中文不溢出但 prefill 2.7s，2B prefill 0.5s 但 20 次里有 5~6 次把中文说成日语。
  // 这个取舍不该由代码替用户做。App 侧机制已就绪：Index.findPersonaModel() 优先读
  // `persona/active.txt`，所以本页**只负责列出 + 写入这个文件**。

  /**
   * 扫描 `filesDir/persona/*.gguf`，并读出 `active.txt` 里记住的当前模型。
   *
   * 为什么只扫一层：模型就放在 `persona/` 这一层（Index.findPersonaModel 也只扫这层），
   * 一次 listFileSync + 每个文件一次 statSync 就够。递归扫 filesDir 会把 `cards/` 下
   * 几十个文件也带进来，又慢又没意义。
   */
  private loadModels(): void {
    if (this.filesDir.length === 0) {
      return;
    }
    const dir: string = this.filesDir + '/persona';
    this.activeModel = this.readActiveModel();
    const out: PersonaModelItem[] = [];
    let names: string[] = [];
    try {
      names = fileIo.listFileSync(dir);
    } catch (e) {
      // 「目录不存在」是预期内的（用户还没导入过模型），但必须显示出来：
      // 静默当成「没有模型」会让用户以为自己的文件丢了。
      const err = e as BusinessError;
      this.models = out;
      this.modelMsg = '读不到 persona 目录：' + err.message;
      return;
    }
    for (let i = 0; i < names.length; i++) {
      const name: string = names[i];
      if (!name.toLowerCase().endsWith('.gguf')) {
        continue;   // active.txt 和别的杂物直接跳过
      }
      const full: string = dir + '/' + name;
      let sz: number = 0;
      try {
        sz = fileIo.statSync(full).size;
      } catch (e2) {
        // 单个文件 stat 失败（刚被删 / 权限异常）不该让整张列表空白：
        // 跳过它，但把原因留在状态行，别假装一切正常。
        const err2 = e2 as BusinessError;
        this.modelMsg = '读不到 ' + name + ' 的大小：' + err2.message;
        continue;
      }
      const item: PersonaModelItem = {
        name: name,
        size: sz,
        // 0 字节的 .gguf 一定是坏的（导入中断），直说「空文件」而不是「0 MB」
        sizeText: sz > 0 ? this.fmtSize(sz) : '空文件',
        desc: this.describeModel(name)
      };
      out.push(item);
    }
    // 体积从大到小：本机上「4B 才安全（中文不溢出）、2B 会溢出」（见 docs/MODEL_MATRIX.md），
    // 把大的排前面 = 把安全档排前面。排序只影响显示顺序，不碰任何文件。
    out.sort((a: PersonaModelItem, b: PersonaModelItem) => b.size - a.size);
    this.models = out;   // 一次性替换数组，只触发一次重渲染
  }

  /** 读 `active.txt`：Index 也读写这个文件，格式是「只写文件名、UTF-8 无 BOM」 */
  private readActiveModel(): string {
    const p: string = this.filesDir + '/persona/active.txt';
    try {
      if (!fileIo.accessSync(p)) {
        return '';   // 没选过 ≠ 出错
      }
      const st = fileIo.statSync(p);
      if (st.size <= 0) {
        return '';
      }
      const buf = new ArrayBuffer(st.size);
      const f = fileIo.openSync(p, fileIo.OpenMode.READ_ONLY);
      try {
        fileIo.readSync(f.fd, buf);
      } finally {
        fileIo.closeSync(f);
      }
      // 解码方式必须和写的时候一致；trim 掉手改文件时可能带的换行
      return util.TextDecoder.create('utf-8').decodeToString(new Uint8Array(buf)).trim();
    } catch (e) {
      const err = e as BusinessError;
      this.modelMsg = '读 active.txt 失败：' + err.message;
      return '';
    }
  }

  /** 字节 → 人类可读体积（模型都是 GB 级，MB 只用于残片） */
  private fmtSize(bytes: number): string {
    if (bytes >= 1073741824) {
      return (bytes / 1073741824).toFixed(2) + ' GB';
    }
    return (bytes / 1048576).toFixed(0) + ' MB';
  }

  /**
   * 按文件名给每个模型一句说明。
   * 为什么按文件名而不是解析 gguf 元数据：解析要读 2 GB 文件的 header + 维护一份
   * tensor 表，为了一句提示不值得；文件名是我们自己导入时起的，足够可靠。
   */
  private describeModel(name: string): string {
    const n: string = name.toLowerCase();
    if (n.indexOf('3.5') >= 0 && n.indexOf('4b') >= 0) {
      return '人情味好 · 格式稳（推荐）';
    }
    if (n.indexOf('3.5') >= 0) {
      return '人情味最好 · 偶尔把中文说成日语';
    }
    if (n.indexOf('4b') >= 0) {
      return '格式最稳 · 语气偏套路';
    }
    if (n.indexOf('2b') >= 0) {
      return '最快 · 偶尔把中文说成日语';
    }
    return '';
  }

  /** 「当前：xxx（2.38 GB）」一行。读的是 active.txt 的内容，不是内存里的引擎 */
  private currentLine(): string {
    if (this.activeModel.length === 0) {
      return '当前：未选择（启动时会自动用最大的 .gguf）';
    }
    const hit: PersonaModelItem | null = this.findModel(this.activeModel);
    if (hit === null) {
      // active.txt 指向的文件被删了：Index 会回退到「最大的 .gguf」，
      // 这里如实说明，不让用户以为还在用那个模型。
      return `当前：${this.activeModel}（文件已不在，启动时会自动回退）`;
    }
    return `当前：${hit.name}（${hit.sizeText}）`;
  }

  private findModel(name: string): PersonaModelItem | null {
    for (let i = 0; i < this.models.length; i++) {
      if (this.models[i].name === name) {
        return this.models[i];
      }
    }
    return null;
  }


  build() {
    Column() {
      // 标题栏
      Row() {
        Text('‹')
          .fontSize(26)
          .fontColor(Skin.accent)
          .width(40)
          .textAlign(TextAlign.Center)
          .onClick(() => {
            router.back();
          })
        Text('人格设置')
          .fontSize(17)
          .fontWeight(FontWeight.Medium)
          .fontColor(Skin.textMain)
          .layoutWeight(1)
        Text('保存')
          .fontSize(15)
          .fontColor(this.saving ? Skin.textDim : Skin.accent)
          .padding({ left: 10, right: 4 })
          .onClick(() => {
            if (!this.saving) {
              this.save();
            }
          })
      }
      .width('100%')
      .height(52)
      .padding({ left: 6, right: 14 })

    Text('决定对话伙伴说话的方式和性格。改完点右上角保存，返回首页立即生效。')
        .fontSize(11)
        .fontColor(Skin.textSub)
        .width('100%')
        .padding({ left: 16, right: 16, bottom: 8 })

      // 编辑区
    TextArea({ text: this.text, placeholder: '在这里写对话伙伴的人设…' })
        .fontSize(13)
        .fontColor(Skin.textMain)
        .placeholderColor(Skin.textDim)
        .backgroundColor(Skin.panel)
        .borderRadius(12)
        .width('100%')
        .layoutWeight(1)
        .padding(12)
        .onChange((v: string) => {
          this.text = v;
        })

      // 状态
      Text(this.status)
        .fontSize(11)
        .fontColor(Skin.warn)
        .width('100%')
        .padding({ left: 16, right: 16, top: 8, bottom: 4 })

      // ── 人格模型入口 ─────────────────────────────────────────────
      // 这里原来内嵌了一份模型列表（扫沙箱 persona/*.gguf）。
      // 现在模型有两个来源：沙箱副本 + 资源目录 Download/com.livetts.app/models，
      // 只在 PersonaEdit 里列沙箱那一份，会和「人格模型」页（ModelPicker，读资源目录）
      // 打架：同一个 gguf 两处都能点、数据源却不是同一个，用户会以为是两个文件。
      // 所以收敛成一个入口，列表与切换统一交给 ModelPicker。
      Row() {
        Column() {
          Text('人格模型')
            .fontSize(13)
            .fontWeight(FontWeight.Medium)
            .fontColor(Skin.textMain)
          Text(this.currentLine())
            .fontSize(11)
            .fontColor(Skin.textSub)
            .margin({ top: 3 })
            .maxLines(1)
            .textOverflow({ overflow: TextOverflow.Ellipsis })
        }
        .alignItems(HorizontalAlign.Start)
        .layoutWeight(1)

        Text('›')
          .fontSize(16)
          .fontColor(Skin.textDim)
      }
      .width('100%')
      .height(56)
      .padding({ left: 14, right: 14 })
      .margin({ left: 16, right: 16, top: 8, bottom: 4 })
      .backgroundColor(Skin.panel)
      .borderRadius(12)
      .onClick(() => {
        router.pushUrl({ url: 'pages/ModelPicker' });
      })

      // 底部按钮
      Row() {
        Button('恢复默认')
          .fontSize(13)
          .height(38)
          .layoutWeight(1)
          .fontColor(Skin.textSub)
          .backgroundColor(Skin.panelSoft)
          .onClick(() => {
            this.reset();
          })
        Button('保存人格')
          .fontSize(13)
          .height(38)
          .layoutWeight(2)
          .fontColor(Skin.onAccent)
          .backgroundColor(Skin.accent)
          .margin({ left: 10 })
          .onClick(() => {
            this.save();
          })
      }
      .width('100%')
      .padding({ left: 16, right: 16, top: 4, bottom: 16 })
    }
    .width('100%')
    .height('100%')
    .backgroundColor(Skin.bg)
    .padding({ top: 8 })
  }

  /**
   * 默认人格模板（也是「恢复默认」的目标；2026-12-17 从 1.0 商店版恢复去角色化）。
   *
   * 上架版**不内置任何角色**：这里给的是中性通用人设，只规定输出格式；
   * 角色名/性格/口头禅由用户导入的角色卡或自己改写提供。
   * 第二行的双语格式说明是引擎契约（`日本語|||中文`），改模板时不要删。
   */
  static readonly DEFAULT_PERSONA: string =
    'あなたは親切で簡潔な会話相手。\n' +
    '返答は「日本語|||中国語」の1行だけ。動作描写は禁止。\n' +
    '例:「おはよう」→「おはよう。|||早上好。」\n' +
    '/no_think';
}
