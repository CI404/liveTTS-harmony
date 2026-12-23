import { PersonaEngine, PersonaReply } from './PersonaEngine';

/**
 * 人格引擎的全局只读入口（桥接层）。
 *
 * 为什么需要它：
 * `PersonaEngine` 实例只挂在 `Index.ets` 的 `VitsHost.persona` 上，而 `VitsHost`
 * 是 Index 文件内的私有 class，二级页面（ReminderEdit / Cards / PersonaEdit）都拿不到。
 *
 * 而**绝不能**在二级页面 `new PersonaEngine().load()` —— 每次 load 都会在 C++ 侧
 * 建一个 llama context（≈1.3 GB native 内存），两个 context 就是 2.6 GB，
 * 加上模型 mmap 2.0 GB + Live2D GL 0.28 GB，峰值会冲到 5.7 GB 被系统杀掉
 * （实测 hilog: onAbilityDied / ThreadBlock6S）。
 *
 * 所以这个类**只保存引用，不创建引擎**。
 *
 * 用法：
 *   - Index 在 `loadPersona` 成功后调 `PersonaBridge.bind(engine)`
 *   - 二级页面调 `trySay(kind)`，返回 null 就回退到内置文案
 */
export class PersonaBridge {
  private static engine: PersonaEngine | null = null;

  /** Index 在人格加载成功后绑定（传 null 表示卸载） */
  static bind(p: PersonaEngine | null): void {
    PersonaBridge.engine = p;
  }

  /** 当前是否有人格引擎可用 */
  static available(): boolean {
    return PersonaBridge.engine !== null;
  }

  /**
   * 尝试让当前人格说一句（用于提醒文案）。
   *
   * @param kind 'morning' | 'evening' | 'custom'
   * @returns 生成的中文台词；**返回 null 表示不可用**（引擎未加载 / 生成失败 / 超时），
   *          调用方必须回退到内置默认文案，绝不能显示空字符串。
   *
   * 为什么要 try/catch 并把失败转成 null：提醒设置页是次要功能，
   * 人格引擎偶尔会因为「正在对话中（speakChain 占用）」而暂时不可用，
   * 这种情况不该让整个页面报错。
   */
  static async trySay(kind: string): Promise<string | null> {
    const e: PersonaEngine | null = PersonaBridge.engine;
    if (e === null) {
      return null;
    }
    try {
      const prompt: string = PersonaBridge.promptFor(kind);
      const reply: PersonaReply = await e.chat(prompt);
      // 优先用中文（用户看得懂）；模型没给中文时退回日语
      const text: string = reply.zh.length > 0 ? reply.zh : reply.ja;
      return text.length > 0 ? text : null;
    } catch (err) {
      return null;
    }
  }

  /**
   * 给模型的场景提示。
   *
   * 用小括号包住「场景」而不是直接写「说一句早安」——
   * 因为人格 prompt 里已经约定「（动作/场景）→ 用台词回应」，
   * 这样模型会按人格的语气回，而不是返回一句模板话。
   */
  private static promptFor(kind: string): string {
    if (kind === 'morning') {
      return '（朝、あなたから声をかけられた）';
    }
    if (kind === 'evening') {
      return '（夜、あなたから声をかけられた）';
    }
    return '（あなたから声をかけられた）';
  }
}
