/**
 * 渲染后端契约。
 *
 * 引擎只认这 7 个方法。新增一种格式 = 新增一个实现文件，核心不改。
 *
 * 硬约束：
 *  - `update(dt, params)` 里 params 是**只读快照**，适配器不得写回总线；
 *  - `init` 只做资源准备，不要在里面画东西；
 *  - 任何异步加载失败都应抛出，让引擎决定降级策略（而不是静默白屏）。
 */
export class RendererAdapter {
  get name() { return 'abstract'; }

  /** @param {{canvas:any,width:number,height:number,dpr:number}} ctx */
  async init(ctx) { throw new Error('init() 未实现'); }

  /** @param {any} bundle 由调用方提供的资源描述（格式各自定义） */
  async load(bundle) { throw new Error('load() 未实现'); }

  /** 每帧：只读 params，更新内部状态（不要在这里做重资源加载） */
  update(dtMs, params) {}

  /** 每帧：把当前状态画出来 */
  render() {}

  resize(width, height, dpr) {}

  async dispose() {}

  getInfo() { return { name: this.name, loaded: false }; }
}

/** 适配器能力位（用于 UI 提示，例如「此卡需要 Live2D 授权后端」） */
export const CAP = {
  MESH: 1 << 0,
  PHYSICS: 1 << 1,
  MORPH: 1 << 2,
  TEXTURE_SWAP: 1 << 3,
};
