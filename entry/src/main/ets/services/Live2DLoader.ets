import { webview } from '@kit.ArkWeb';
import { fileIo } from '@kit.CoreFileKit';
import { util } from '@kit.ArkTS';
import { resourceManager } from '@kit.LocalizationKit';
import { BusinessError } from '@kit.BasicServicesKit';

/**
 * Live2D 资源加载器：把「一个模型目录」变成可以直接喂给 Web 层的 data URL。
 *
 * 为什么要内联：
 *   ArkWeb 加载 `file://` 或相对路径会受沙箱限制（`resource://rawfile` 又要求资源在包内），
 *   所以最稳的办法是**全部转成 data: URL**，Web 侧零网络请求。
 *
 * 这套逻辑原来只存在于 PC 脚本 `tools/build_model_data.js`（生成 10MB 的 model_data.js），
 * 现在移植到端侧 —— 这样角色卡里的 Live2D 才能跟着卡走，而不是写死在 rawfile。
 *
 * 端侧移植的两个关键点：
 *  1. 用 `util.Base64Helper.encodeToStringSync` 做 base64（比手写快得多）
 *  2. 读文件走 `fileIo`（沙箱）或 `resourceManager`（rawfile），两种来源都要支持
 */
export class Live2DLoader {
  /** 扩展名 -> MIME。注意 moc3 是二进制，用 octet-stream */
  private static mimeOf(rel: string): string {
    const lower: string = rel.toLowerCase();
    if (lower.endsWith('.png')) {
      return 'image/png';
    }
    if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) {
      return 'image/jpeg';
    }
    if (lower.endsWith('.webp')) {
      return 'image/webp';
    }
    if (lower.endsWith('.moc3')) {
      return 'application/octet-stream';
    }
    if (lower.endsWith('.json')) {
      return 'application/json';
    }
    if (lower.endsWith('.wav')) {
      return 'audio/wav';
    }
    if (lower.endsWith('.mp3')) {
      return 'audio/mpeg';
    }
    return 'application/octet-stream';
  }

  /** 把字节数组转成 data URL */
  private static bytesToDataUrl(bytes: Uint8Array, rel: string): string {
    const b64: string = new util.Base64Helper().encodeToStringSync(bytes);
    return 'data:' + Live2DLoader.mimeOf(rel) + ';base64,' + b64;
  }

  /**
   * 构建 `window.LIVE2D_MODEL_URL` 需要的那个 data URL。
   *
   * @param modelDir 模型目录绝对路径（沙箱卡）或 rawfile 相对路径
   * @param entry    入口 json 的相对路径，如 `live2d/hk416.model3.json`
   * @param rm       resourceManager（读 rawfile 用；沙箱路径传 null）
   * @returns 形如 `data:application/json;base64,...` 的长字符串
   */
  static buildModelUrl(modelDir: string, entry: string, rm: resourceManager.ResourceManager | null): string {
    const isRaw: boolean = !modelDir.startsWith('/');
    // 1) 读入口 json
    const settingsText: string = Live2DLoader.readText(modelDir, entry, rm, isRaw);
    // 2) 解析并就地替换所有外部引用
    const root: Record<string, Object> = JSON.parse(settingsText) as Record<string, Object>;
    const refs: Record<string, Object> | undefined = root.FileReferences as Record<string, Object> | undefined;
    if (refs === undefined) {
      throw new Error('model3.json 缺少 FileReferences');
    }

    // 基础目录：入口 json 所在目录（引用都是相对它的）
    const lastSlash: number = entry.lastIndexOf('/');
    const baseDir: string = lastSlash >= 0 ? entry.substring(0, lastSlash + 1) : '';

    const conv = (rel: string): string => {
      const full: string = baseDir + rel;
      return Live2DLoader.toDataUrl(modelDir, full, rm, isRaw);
    };

    // Moc / Physics / Pose / UserData / DisplayInfo 是单文件
    const singles: string[] = ['Moc', 'Physics', 'Pose', 'UserData', 'DisplayInfo'];
    for (let i = 0; i < singles.length; i++) {
      const key: string = singles[i];
      const v: Object | undefined = refs[key];
      if (typeof v === 'string' && (v as string).length > 0 && !(v as string).startsWith('data:')) {
        refs[key] = conv(v as string);
      }
    }

    // Textures 是数组
    const tex: Object | undefined = refs['Textures'];
    if (Array.isArray(tex)) {
      const arr: string[] = tex as string[];
      const out: string[] = [];
      for (let i = 0; i < arr.length; i++) {
        out.push(arr[i].startsWith('data:') ? arr[i] : conv(arr[i]));
      }
      refs['Textures'] = out;
    }

    // Expressions 是对象数组，字段名 File
    const exps: Object | undefined = refs['Expressions'];
    if (Array.isArray(exps)) {
      const arr: Record<string, Object>[] = exps as Record<string, Object>[];
      for (let i = 0; i < arr.length; i++) {
        const f: Object | undefined = arr[i]['File'];
        if (typeof f === 'string' && (f as string).length > 0 && !(f as string).startsWith('data:')) {
          arr[i]['File'] = conv(f as string);
        }
      }
    }

    // Motions 是 分组 -> 数组，字段名 File（动作音频 Sound 也一起内联）
    const motions: Object | undefined = refs['Motions'];
    if (motions !== undefined && typeof motions === 'object') {
      const groups: Record<string, Object> = motions as Record<string, Object>;
      const keys: string[] = Object.keys(groups);
      for (let g = 0; g < keys.length; g++) {
        const list: Object | undefined = groups[keys[g]];
        if (!Array.isArray(list)) {
          continue;
        }
        const arr: Record<string, Object>[] = list as Record<string, Object>[];
        for (let i = 0; i < arr.length; i++) {
          const f: Object | undefined = arr[i]['File'];
          if (typeof f === 'string' && (f as string).length > 0 && !(f as string).startsWith('data:')) {
            arr[i]['File'] = conv(f as string);
          }
          const s: Object | undefined = arr[i]['Sound'];
          if (typeof s === 'string' && (s as string).length > 0 && !(s as string).startsWith('data:')) {
            arr[i]['Sound'] = conv(s as string);
          }
        }
      }
    }

    // 3) 整份 json 再 base64 成 data URL
    const finalJson: string = JSON.stringify(root);
    const jsonBytes: Uint8Array = new util.TextEncoder().encodeInto(finalJson);
    return 'data:application/json;base64,' + new util.Base64Helper().encodeToStringSync(jsonBytes);
  }

  /** 读一个文件并转 data URL */
  private static toDataUrl(modelDir: string, rel: string, rm: resourceManager.ResourceManager | null,
    isRaw: boolean): string {
    if (isRaw) {
      if (rm === null) {
        throw new Error('读 rawfile 需要 resourceManager');
      }
      const bytes: Uint8Array = rm.getRawFileContentSync(modelDir + '/' + rel);
      return Live2DLoader.bytesToDataUrl(bytes, rel);
    }
    const abs: string = modelDir + '/' + rel;
    const st = fileIo.statSync(abs);
    const f = fileIo.openSync(abs, fileIo.OpenMode.READ_ONLY);
    const buf = new ArrayBuffer(st.size);
    try {
      fileIo.readSync(f.fd, buf);
    } finally {
      fileIo.closeSync(f);
    }
    return Live2DLoader.bytesToDataUrl(new Uint8Array(buf), rel);
  }

  /** 读文本文件（沙箱或 rawfile） */
  private static readText(modelDir: string, rel: string, rm: resourceManager.ResourceManager | null,
    isRaw: boolean): string {
    if (isRaw) {
      if (rm === null) {
        throw new Error('读 rawfile 需要 resourceManager');
      }
      const bytes: Uint8Array = rm.getRawFileContentSync(modelDir + '/' + rel);
      return util.TextDecoder.create('utf-8').decodeToString(bytes);
    }
    const abs: string = modelDir + '/' + rel;
    const st = fileIo.statSync(abs);
    const f = fileIo.openSync(abs, fileIo.OpenMode.READ_ONLY);
    const buf = new ArrayBuffer(st.size);
    try {
      fileIo.readSync(f.fd, buf);
    } finally {
      fileIo.closeSync(f);
    }
    return util.TextDecoder.create('utf-8').decodeToString(new Uint8Array(buf));
  }

  /**
   * 把模型注入到 Web 层。
   *
   * 注入后调用方需要让前端重新加载模型（刷新页面或调用约定的钩子）。
   */
  static inject(ctrl: object | null, modelUrl: string): void {
    // 通过 webview 的 runJavaScript 注入，调用方负责拿到 ctrl
    // （这里不直接依赖 webview 类型，保持本类只做「字符串生产」）
    if (ctrl === null) {
      return;
    }
    const js: string = 'window.LIVE2D_MODEL_URL = "' + modelUrl + '";';
    (ctrl as webview.WebviewController).runJavaScript(js);
  }
}
