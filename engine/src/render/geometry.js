/**
 * 2D 网格工具：三角化 / NDC 变换 / 包围盒剔除 / 网格数据校验。
 *
 * 定位：WebGL 渲染核心（`webgl.js`）与各后端适配器之间的「纯数据层」。
 * 这里**不碰 GL**，也不依赖浏览器 API —— node 里能直接单元测试，
 * 同一套代码也能在 ArkWeb 里跑（HarmonyOS / 麒麟 Mali 目标平台）。
 *
 * 坐标约定（不遵守就会画歪，务必统一）：
 *  - `positions`：**NDC / Clip Space**，x,y ∈ [-1, 1]，原点在画布中心，**y 轴向上**；
 *  - 像素坐标（Canvas2D 习惯，y 向下）进 GPU 前先过 `transformToNDC()`；
 *  - `uvs`：OpenGL / Cubism 习惯，v=0 是贴图底边（上传时 `UNPACK_FLIP_Y_WEBGL=true`，
 *    所以这里不要自己再翻一次）；
 *  - `indices`：三角形列表，长度必须是 3 的倍数。
 *
 * 为什么把校验/剔除放在 CPU 侧：Mali 是 TBDR（Tile-Based Deferred Rendering），
 * 提交一个完全在屏幕外的三角形，驱动仍要为它走一遍命令流、tiler 仍要记账；
 * 在 CPU 侧用一个 8 次比较的包围盒测试挡掉，永远比让 GPU 丢掉更便宜。
 */

/** 标准 NDC 视口（可被调用方换成更紧的裁剪框，比如 UI 子区域） */
export const NDC_VIEW = Object.freeze({ minX: -1, minY: -1, maxX: 1, maxY: 1 });

const EPS = 1e-9;

/** 只接受 Float32Array：GPU 上传路径要求紧凑 float32，Float64Array 会触发每帧转换 */
export function isFloat32Array(value) {
  return value instanceof Float32Array;
}

/** WebGL 索引只允许 Uint8/Uint16/Uint32（Uint32 需要 WebGL2 或 OES 扩展） */
export function isIndexArray(value) {
  return value instanceof Uint16Array || value instanceof Uint32Array || value instanceof Uint8Array;
}

/** 顶点数 = 位置浮点数 / 2（非法输入返回 0，不抛错） */
export function vertexCountOf(positions) {
  if (!positions || typeof positions.length !== 'number') return 0;
  return positions.length >>> 1;
}

/** 三角形数 = 索引数 / 3；也接受直接传数字 */
export function triangleCountOf(indices) {
  const n = typeof indices === 'number' ? indices : (indices && indices.length) || 0;
  return Math.floor(n / 3);
}

/**
 * 校验一份 mesh 输入。
 *
 * 返回对象可复用（`out`），渲染器热路径每帧校验 134 个 drawable 时不会制造垃圾。
 * 失败只写 `reason`，**不抛异常** —— 单个坏 mesh 不应该让整帧黑屏。
 *
 * @param {{positions:any,uvs?:any,indices?:any}} input
 * @param {{ok:boolean,reason:string,vertexCount:number,indexCount:number,triangles:number,badIndex:number}} [out]
 */
export function validateMeshInput(input, out) {
  const result = out || {
    ok: false, reason: '', vertexCount: 0, indexCount: 0, triangles: 0, badIndex: -1,
  };
  result.ok = false;
  result.reason = '';
  result.vertexCount = 0;
  result.indexCount = 0;
  result.triangles = 0;
  result.badIndex = -1;

  if (!input || typeof input !== 'object') {
    result.reason = 'mesh-not-object';
    return result;
  }
  const positions = input.positions;
  if (!isFloat32Array(positions)) {
    result.reason = 'positions-not-float32';
    return result;
  }
  if (positions.length < 6 || (positions.length & 1) !== 0) {
    result.reason = 'positions-length-invalid';
    return result;
  }
  for (let i = 0; i < positions.length; i++) {
    if (!Number.isFinite(positions[i])) {
      result.reason = 'positions-not-finite';
      result.badIndex = i;
      return result;
    }
  }
  const vertexCount = positions.length >>> 1;
  result.vertexCount = vertexCount;

  const uvs = input.uvs;
  if (uvs !== undefined && uvs !== null) {
    if (!isFloat32Array(uvs)) {
      result.reason = 'uvs-not-float32';
      return result;
    }
    if (uvs.length !== positions.length) {
      result.reason = 'uvs-length-mismatch';
      return result;
    }
    for (let i = 0; i < uvs.length; i++) {
      if (!Number.isFinite(uvs[i])) {
        result.reason = 'uvs-not-finite';
        result.badIndex = i;
        return result;
      }
    }
  }

  const indices = input.indices;
  if (indices !== undefined && indices !== null) {
    if (!isIndexArray(indices)) {
      result.reason = 'indices-not-typed-array';
      return result;
    }
    if (indices.length < 3 || indices.length % 3 !== 0) {
      result.reason = 'indices-length-invalid';
      return result;
    }
    for (let i = 0; i < indices.length; i++) {
      const index = indices[i];
      if (!Number.isInteger(index) || index < 0 || index >= vertexCount) {
        result.reason = 'index-out-of-range';
        result.badIndex = i;
        return result;
      }
    }
    result.indexCount = indices.length;
    result.triangles = indices.length / 3;
  } else {
    // 允许只给顶点（自动扇形三角化），但调用方要显式走 triangulate()
    result.triangles = Math.max(0, vertexCount - 2);
  }

  result.ok = true;
  return result;
}

/**
 * 计算 NDC 包围盒。会同时检查 NaN/Infinity；不合法时 `valid=false`。
 * @param {Float32Array} positions
 * @param {{minX:number,minY:number,maxX:number,maxY:number,valid:boolean}} [out]
 */
export function bounds2D(positions, out) {
  const result = out || { minX: 0, minY: 0, maxX: 0, maxY: 0, valid: false };
  result.minX = Infinity;
  result.minY = Infinity;
  result.maxX = -Infinity;
  result.maxY = -Infinity;
  result.valid = false;
  if (!isFloat32Array(positions) || positions.length < 2 || (positions.length & 1) !== 0) return result;
  for (let i = 0; i < positions.length; i += 2) {
    const x = positions[i];
    const y = positions[i + 1];
    if (!Number.isFinite(x) || !Number.isFinite(y)) return result;
    if (x < result.minX) result.minX = x;
    if (x > result.maxX) result.maxX = x;
    if (y < result.minY) result.minY = y;
    if (y > result.maxY) result.maxY = y;
  }
  result.valid = true;
  return result;
}

/**
 * 包围盒与视口是否相交（贴边仍算可见，避免动画到边缘时闪掉）。
 * @param {{minX:number,minY:number,maxX:number,maxY:number,valid?:boolean}} bounds
 * @param {{minX:number,minY:number,maxX:number,maxY:number}} [view]
 */
export function intersectsViewport(bounds, view = NDC_VIEW) {
  if (!bounds || bounds.valid === false) return false;
  if (!Number.isFinite(bounds.minX) || !Number.isFinite(bounds.maxX)) return false;
  return !(
    bounds.maxX < view.minX ||
    bounds.minX > view.maxX ||
    bounds.maxY < view.minY ||
    bounds.minY > view.maxY
  );
}

/**
 * 剔除捷径：给顶点数组，直接回答「还值得提交给 GPU 吗」。
 * @param {Float32Array} positions
 * @param {{minX:number,minY:number,maxX:number,maxY:number}} [view]
 * @param {object} [boundsOut] 复用包围盒对象
 */
export function cullMesh(positions, view = NDC_VIEW, boundsOut) {
  const bounds = bounds2D(positions, boundsOut);
  return intersectsViewport(bounds, view);
}

/**
 * 2D 仿射变换（就地写入 out）。
 * matrix 支持两种形态：
 *  - 6 元组 `[a,b,c,d,e,f]`：x' = a*x + c*y + e；y' = b*x + d*y + f（Canvas2D setTransform 顺序）
 *  - 9 元组 mat3（列主序）
 * @param {Float32Array} positions
 * @param {ArrayLike<number>} matrix
 * @param {Float32Array} [out] 省略则新分配（热路径务必传）
 */
export function transformPoints(positions, matrix, out) {
  if (!isFloat32Array(positions) || (positions.length & 1) !== 0) return null;
  if (!matrix || (matrix.length !== 6 && matrix.length !== 9)) return null;
  const target = out || new Float32Array(positions.length);
  if (target.length !== positions.length) return null;

  let a; let b; let c; let d; let e; let f;
  if (matrix.length === 6) {
    a = matrix[0]; b = matrix[1]; c = matrix[2]; d = matrix[3]; e = matrix[4]; f = matrix[5];
  } else {
    // 列主序 mat3：m0,m1,m2, m3,m4,m5, m6,m7,m8
    a = matrix[0]; b = matrix[1]; c = matrix[3]; d = matrix[4]; e = matrix[6]; f = matrix[7];
  }
  // 逐项判有限（不用 `[a,b,c,d,e,f].every(...)`：transformPoints 是每帧每网格的热路径，
  // 数组字面量 + 回调会制造稳定垃圾）
  if (!Number.isFinite(a) || !Number.isFinite(b) || !Number.isFinite(c)
    || !Number.isFinite(d) || !Number.isFinite(e) || !Number.isFinite(f)) return null;

  for (let i = 0; i < positions.length; i += 2) {
    const x = positions[i];
    const y = positions[i + 1];
    target[i] = a * x + c * y + e;
    target[i + 1] = b * x + d * y + f;
  }
  return target;
}

/**
 * 像素坐标（原点左上、y 向下）→ NDC（原点中心、y 向上）。
 * width/height 用**CSS 像素**；dpr 由渲染器 `resize()` 统一处理，不要在这里乘。
 * @param {Float32Array} positions
 * @param {number} width
 * @param {number} height
 * @param {Float32Array} [out]
 */
export function transformToNDC(positions, width, height, out) {
  if (!isFloat32Array(positions) || (positions.length & 1) !== 0) return null;
  if (!(width > 0) || !(height > 0) || !Number.isFinite(width) || !Number.isFinite(height)) return null;
  const target = out || new Float32Array(positions.length);
  if (target.length !== positions.length) return null;
  const sx = 2 / width;
  const sy = 2 / height;
  for (let i = 0; i < positions.length; i += 2) {
    target[i] = positions[i] * sx - 1;
    target[i + 1] = 1 - positions[i + 1] * sy;
  }
  return target;
}

/**
 * 生成一个轴对齐矩形（像素坐标，y 向下），含 UV 与两个三角形。
 * 贴图 UV 按图片习惯（左上角 = 0,0），上传时由 UNPACK_FLIP_Y_WEBGL 统一翻成 GL 习惯。
 * @returns {{positions:Float32Array,uvs:Float32Array,indices:Uint16Array,vertexCount:number,triangles:number}}
 */
export function makeQuad(x = 0, y = 0, width = 1, height = 1) {
  const x1 = x + width;
  const y1 = y + height;
  return {
    positions: new Float32Array([x, y, x1, y, x1, y1, x, y1]),
    uvs: new Float32Array([0, 0, 1, 0, 1, 1, 0, 1]),
    indices: new Uint16Array([0, 1, 2, 0, 2, 3]),
    vertexCount: 4,
    triangles: 2,
  };
}

/**
 * 生成单个三角形（像素坐标）；uv 默认给重心附近，方便采样纯色贴图。
 */
export function makeTriangle(x0, y0, x1, y1, x2, y2, u = 0.5, v = 0.5) {
  return {
    positions: new Float32Array([x0, y0, x1, y1, x2, y2]),
    uvs: new Float32Array([u, v, u, v, u, v]),
    indices: new Uint16Array([0, 1, 2]),
    vertexCount: 3,
    triangles: 1,
  };
}

function indexArrayFor(maxIndex) {
  return maxIndex >= 65536 ? Uint32Array : Uint16Array;
}

/** 扇形三角化：n 个顶点 → n-2 个三角形（凸多边形/三角扇） */
export function triangulateFan(vertexCount, base = 0) {
  if (!Number.isInteger(vertexCount) || vertexCount < 3) {
    return { indices: new Uint16Array(0), vertexCount: 0, triangles: 0 };
  }
  const count = (vertexCount - 2) * 3;
  const Indices = indexArrayFor(base + vertexCount - 1);
  const indices = new Indices(count);
  let o = 0;
  for (let i = 1; i < vertexCount - 1; i++) {
    indices[o++] = base;
    indices[o++] = base + i;
    indices[o++] = base + i + 1;
  }
  return { indices, vertexCount, triangles: count / 3 };
}

/** 三角带 → 三角形列表；自动交替绕序，保持与输入一致的正反面 */
export function triangulateStrip(vertexCount, base = 0) {
  if (!Number.isInteger(vertexCount) || vertexCount < 3) {
    return { indices: new Uint16Array(0), vertexCount: 0, triangles: 0 };
  }
  const count = (vertexCount - 2) * 3;
  const Indices = indexArrayFor(base + vertexCount - 1);
  const indices = new Indices(count);
  let o = 0;
  for (let i = 0; i < vertexCount - 2; i++) {
    if (i & 1) {
      indices[o++] = base + i + 1;
      indices[o++] = base + i;
      indices[o++] = base + i + 2;
    } else {
      indices[o++] = base + i;
      indices[o++] = base + i + 1;
      indices[o++] = base + i + 2;
    }
  }
  return { indices, vertexCount, triangles: count / 3 };
}

function pointInTriangle(px, py, ax, ay, bx, by, cx, cy) {
  const d1 = (px - bx) * (ay - by) - (ax - bx) * (py - by);
  const d2 = (px - cx) * (by - cy) - (bx - cx) * (py - cy);
  const d3 = (px - ax) * (cy - ay) - (cx - ax) * (py - ay);
  const hasNeg = d1 < -EPS || d2 < -EPS || d3 < -EPS;
  const hasPos = d1 > EPS || d2 > EPS || d3 > EPS;
  return !(hasNeg && hasPos);
}

function readPolygon(points) {
  const xs = [];
  const ys = [];
  if (!points || typeof points.length !== 'number') return { xs, ys };
  if (isFloat32Array(points)) {
    for (let i = 0; i + 1 < points.length; i += 2) {
      xs.push(points[i]);
      ys.push(points[i + 1]);
    }
    return { xs, ys };
  }
  for (let i = 0; i < points.length; i++) {
    const p = points[i];
    if (Array.isArray(p)) {
      xs.push(p[0]);
      ys.push(p[1]);
    } else if (p && typeof p === 'object') {
      xs.push(p.x);
      ys.push(p.y);
    } else if (i + 1 < points.length && typeof p === 'number' && typeof points[i + 1] === 'number') {
      xs.push(p);
      ys.push(points[i + 1]);
      i++;
    } else {
      return { xs: [], ys: [] };
    }
  }
  return { xs, ys };
}

function polygonSignedArea(xs, ys) {
  let sum = 0;
  for (let i = 0, n = xs.length; i < n; i++) {
    const j = (i + 1) % n;
    sum += xs[i] * ys[j] - xs[j] * ys[i];
  }
  return sum / 2;
}

/**
 * 任意简单多边形三角化（耳切法）。
 * 输入支持 Float32Array(x,y,...)、[[x,y],...]、[{x,y},...]；输出 Uint32Array 索引。
 * 退化输入（<3 点、零面积、重复点）返回空索引，不抛错 —— 调用方应降级而不是崩。
 */
export function triangulatePolygon(points) {
  const raw = readPolygon(points);
  let xs = raw.xs;
  let ys = raw.ys;
  if (xs.length < 3) return new Uint32Array(0);

  // 去掉相邻重复点（重复点在耳切里会造成零面积三角形和死循环）
  const px = [];
  const py = [];
  for (let i = 0; i < xs.length; i++) {
    const x = xs[i];
    const y = ys[i];
    if (!Number.isFinite(x) || !Number.isFinite(y)) return new Uint32Array(0);
    const last = px.length - 1;
    if (last >= 0 && Math.abs(px[last] - x) < EPS && Math.abs(py[last] - y) < EPS) continue;
    px.push(x);
    py.push(y);
  }
  if (px.length > 1 && Math.abs(px[0] - px[px.length - 1]) < EPS && Math.abs(py[0] - py[py.length - 1]) < EPS) {
    px.pop();
    py.pop();
  }
  xs = px;
  ys = py;
  const n = xs.length;
  if (n < 3) return new Uint32Array(0);

  const area = polygonSignedArea(xs, ys);
  if (Math.abs(area) < EPS) return new Uint32Array(0);

  // 统一成 CCW，耳切测试才有一致的叉积符号
  let order = [];
  for (let i = 0; i < n; i++) order.push(area < 0 ? n - 1 - i : i);

  const out = [];
  let guard = 0;
  const guardLimit = n * n + 16;
  while (order.length > 3 && guard++ < guardLimit) {
    const len = order.length;
    let earFound = false;
    for (let i = 0; i < len; i++) {
      const i0 = order[(i - 1 + len) % len];
      const i1 = order[i];
      const i2 = order[(i + 1) % len];
      const cross = (xs[i1] - xs[i0]) * (ys[i2] - ys[i1]) - (ys[i1] - ys[i0]) * (xs[i2] - xs[i1]);
      if (cross <= EPS) continue; // 凹点/退化点不是耳
      let contains = false;
      for (let j = 0; j < len; j++) {
        const k = order[j];
        if (k === i0 || k === i1 || k === i2) continue;
        if (pointInTriangle(xs[k], ys[k], xs[i0], ys[i0], xs[i1], ys[i1], xs[i2], ys[i2])) {
          contains = true;
          break;
        }
      }
      if (contains) continue;
      out.push(i0, i1, i2);
      order.splice(i, 1);
      earFound = true;
      break;
    }
    if (!earFound) break;
  }
  if (order.length === 3) {
    out.push(order[0], order[1], order[2]);
  } else if (order.length > 3) {
    // 兜底：找不到耳（自交/重合顶点）时扇形铺完，宁可三角形重叠也不白屏
    for (let i = 1; i < order.length - 1; i++) out.push(order[0], order[i], order[i + 1]);
  }
  return Uint32Array.from(out);
}

/**
 * 统一入口：给定顶点 + 可选索引，返回三角形索引。
 *  - 有 indices：只做校验并原样返回（`mode` 默认 triangles）
 *  - 无 indices：`mode='fan'`（默认）或 `'strip'`
 *  - `mode='polygon'`：把顶点当成简单多边形做耳切
 *
 * @param {Float32Array} positions
 * @param {ArrayLike<number>|null} [indices]
 * @param {{mode?:'triangles'|'fan'|'strip'|'polygon'}} [options]
 * @returns {{indices:Uint16Array|Uint32Array,vertexCount:number,triangles:number}}
 */
export function triangulate(positions, indices = null, options = {}) {
  const vertexCount = vertexCountOf(positions);
  if (!isFloat32Array(positions) || (positions.length & 1) !== 0 || vertexCount < 3) {
    return { indices: new Uint16Array(0), vertexCount: 0, triangles: 0 };
  }
  const mode = options.mode || (indices ? 'triangles' : 'fan');

  if (mode === 'triangles' || (indices && mode === 'triangles')) {
    if (!indices) return triangulateFan(vertexCount);
    const validation = validateMeshInput({ positions, indices });
    if (!validation.ok) return { indices: new Uint16Array(0), vertexCount: 0, triangles: 0 };
    return {
      indices: indices.slice(),
      vertexCount,
      triangles: triangleCountOf(indices),
    };
  }
  if (mode === 'strip') return triangulateStrip(vertexCount);
  if (mode === 'polygon') {
    const polygonIndices = triangulatePolygon(positions);
    return {
      indices: polygonIndices,
      vertexCount,
      triangles: triangleCountOf(polygonIndices),
    };
  }
  return triangulateFan(vertexCount);
}

/** 三角形面积总和（校验三角化是否覆盖了原多边形，测试/调试用） */
export function triangleArea(positions, indices) {
  if (!isFloat32Array(positions) || !indices) return 0;
  const vertexCount = positions.length >>> 1;
  let area = 0;
  for (let i = 0; i + 2 < indices.length; i += 3) {
    const a = indices[i];
    const b = indices[i + 1];
    const c = indices[i + 2];
    if (a >= vertexCount || b >= vertexCount || c >= vertexCount) continue;
    const ax = positions[a * 2];
    const ay = positions[a * 2 + 1];
    const bx = positions[b * 2];
    const by = positions[b * 2 + 1];
    const cx = positions[c * 2];
    const cy = positions[c * 2 + 1];
    area += Math.abs((bx - ax) * (cy - ay) - (cx - ax) * (by - ay)) / 2;
  }
  return area;
}
