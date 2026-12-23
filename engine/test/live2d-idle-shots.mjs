#!/usr/bin/env node
/**
 * Live2D 程序化待机证据帧抓取（同相机 3 帧）+ 像素差异统计。
 *
 * 跑法（在 engine）：
 *   node test/live2d-idle-shots.mjs
 *
 * 做四件事（零第三方依赖，Node 24 自带 fetch / WebSocket / zlib）：
 *   1) 起本地静态服务器（test/serve.mjs，端口 8799）和无头 Chrome（CDP）；
 *   2) 依次打开 test/live2d-idle-evidence.html?frame=1|2|3（固定 720×960 画布、固定相机、
 *      固定 seed=0x2f6e2b1、固定 16ms/帧步进），取 canvas.toDataURL() 存 PNG；
 *   3) 记录每帧的关键参数快照（AngleX/Y/Z、BodyX/Y/Z、Breath、EyeLOpen 等）→ frames.json；
 *   4) 纯 Node 解码三张 PNG，统计两两像素差（变化像素数/占比/最大通道差/变化包围盒）并写回 frames.json。
 *
 * 输出目录：docs/evidence/live2d-idle/
 */
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { mkdir, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { inflateSync } from 'node:zlib';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const OUT_DIR = join(ROOT, 'docs', 'evidence', 'live2d-idle');
const PORT = 8799;
const CHROME = process.env.CHROME_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const FRAMES = ['1', '2', '3'];

// ────────────────────────────── 最小 PNG 解码（仅 8bit RGB/RGBA、非隔行；Canvas 输出即是） ──────────────────────────────

function decodePng(buffer) {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  if (buf.length < 8 || buf.readUInt32BE(0) !== 0x89504e47) throw new Error('不是 PNG');
  let pos = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  const idat = [];
  while (pos + 8 <= buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString('ascii', pos + 4, pos + 8);
    const data = buf.subarray(pos + 8, pos + 8 + len);
    pos += 12 + len;
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
      interlace = data[12];
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
  }
  if (bitDepth !== 8 || interlace !== 0 || (colorType !== 2 && colorType !== 6)) {
    throw new Error(`不支持的 PNG 格式：bitDepth=${bitDepth} colorType=${colorType} interlace=${interlace}`);
  }
  const bpp = colorType === 6 ? 4 : 3;
  const stride = width * bpp;
  const raw = inflateSync(Buffer.concat(idat));
  const rgb = Buffer.alloc(width * height * 3);
  let prev = Buffer.alloc(stride);
  let cur = Buffer.alloc(stride);
  let p = 0;
  for (let y = 0; y < height; y++) {
    const filter = raw[p++];
    raw.copy(cur, 0, p, p + stride);
    p += stride;
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? cur[x - bpp] : 0;
      const b = prev[x];
      const c = x >= bpp ? prev[x - bpp] : 0;
      let v = cur[x];
      if (filter === 1) v = (v + a) & 255;
      else if (filter === 2) v = (v + b) & 255;
      else if (filter === 3) v = (v + ((a + b) >> 1)) & 255;
      else if (filter === 4) {
        const p0 = Math.abs(b - c);
        const p1 = Math.abs(a - c);
        const p2 = Math.abs(a + b - 2 * c);
        const pr = p0 <= p1 && p0 <= p2 ? a : p1 <= p2 ? b : c;
        v = (v + pr) & 255;
      }
      cur[x] = v;
    }
    for (let x = 0; x < width; x++) {
      const s = x * bpp;
      const d = (y * width + x) * 3;
      rgb[d] = cur[s];
      rgb[d + 1] = cur[s + 1];
      rgb[d + 2] = cur[s + 2];
    }
    const tmp = prev;
    prev = cur;
    cur = tmp;
  }
  return { width, height, bpp, rgb };
}

function diffPng(a, b, threshold = 8) {
  if (a.width !== b.width || a.height !== b.height) throw new Error('尺寸不同，不能逐像素比较');
  const { width, height } = a;
  let changed = 0;
  let maxDelta = 0;
  let sumAbs = 0;
  let x0 = width;
  let y0 = height;
  let x1 = -1;
  let y1 = -1;
  for (let i = 0, p = 0; i < width * height; i++, p += 3) {
    const dr = Math.abs(a.rgb[p] - b.rgb[p]);
    const dg = Math.abs(a.rgb[p + 1] - b.rgb[p + 1]);
    const db = Math.abs(a.rgb[p + 2] - b.rgb[p + 2]);
    const d = Math.max(dr, dg, db);
    if (d > maxDelta) maxDelta = d;
    sumAbs += dr + dg + db;
    if (d > threshold) {
      changed++;
      const x = i % width;
      const y = (i / width) | 0;
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
    }
  }
  const total = width * height;
  return {
    threshold,
    changedPixels: changed,
    changedPct: +((changed / total) * 100).toFixed(3),
    maxChannelDelta: maxDelta,
    meanAbsDeltaPerPixel: +(sumAbs / total / 3).toFixed(3),
    changedBBox: changed > 0 ? { x0, y0, x1, y1 } : null,
    imageSize: { width, height },
  };
}

// ────────────────────────────── CDP ──────────────────────────────

function connectCdp(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    let id = 0;
    const pending = new Map();
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && pending.has(msg.id)) {
        const p = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) p.reject(new Error(`${p.method}: ${JSON.stringify(msg.error)}`));
        else p.resolve(msg.result);
      }
    });
    ws.addEventListener('open', () => {
      const send = (method, params = {}, sessionId) => new Promise((res, rej) => {
        const mid = ++id;
        pending.set(mid, { resolve: res, reject: rej, method });
        ws.send(JSON.stringify({ id: mid, method, params, ...(sessionId ? { sessionId } : {}) }));
      });
      resolve({ ws, send });
    });
    ws.addEventListener('error', reject);
  });
}

async function waitFor(fn, timeoutMs, intervalMs = 150) {
  const started = Date.now();
  let lastErr = null;
  while (Date.now() - started < timeoutMs) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (err) { lastErr = err; }
    await sleep(intervalMs);
  }
  throw new Error(`等待超时（${timeoutMs}ms）${lastErr ? `：${lastErr.message || lastErr}` : ''}`);
}

async function main() {
  if (!existsSync(CHROME)) throw new Error(`找不到 Chrome：${CHROME}（可用 CHROME_PATH 覆盖）`);
  await mkdir(OUT_DIR, { recursive: true });

  const server = spawn(process.execPath, ['test/serve.mjs'], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(PORT) },
    stdio: 'ignore',
  });
  let chrome = null;
  let cdp = null;
  try {
    const base = `http://127.0.0.1:${PORT}`;
    await waitFor(async () => {
      const r = await fetch(`${base}/test/live2d-idle-evidence.html`);
      return r.ok;
    }, 15000);
    console.log(`  serve: ${base}`);

    const debugPort = 9500 + Math.floor(Math.random() * 300);
    const userDataDir = join(tmpdir(), `cr-live2d-idle-${Date.now()}`);
    chrome = spawn(CHROME, [
      '--headless=new', '--no-sandbox', '--disable-dev-shm-usage', '--use-gl=swiftshader',
      `--remote-debugging-port=${debugPort}`, `--user-data-dir=${userDataDir}`, '--window-size=900,1100',
      'about:blank',
    ], { stdio: 'ignore' });
    const version = await waitFor(async () => {
      const r = await fetch(`http://127.0.0.1:${debugPort}/json/version`);
      return r.ok ? r.json() : null;
    }, 20000, 250);
    console.log(`  chrome: ${version.Browser}`);
    cdp = await connectCdp(version.webSocketDebuggerUrl);
    const target = await cdp.send('Target.createTarget', { url: 'about:blank' });
    const attached = await cdp.send('Target.attachToTarget', { targetId: target.targetId, flatten: true });
    const sid = attached.sessionId;
    await cdp.send('Page.enable', {}, sid);
    await cdp.send('Runtime.enable', {}, sid);

    const snapshots = {};
    for (const frame of FRAMES) {
      const url = `${base}/test/live2d-idle-evidence.html?frame=${frame}`;
      await cdp.send('Page.navigate', { url }, sid);
      await sleep(150);
      await waitFor(async () => {
        const r = await cdp.send('Runtime.evaluate', {
          expression: `window.__idleEvidence && window.__idleEvidence.frame === '${frame}' `
            + '? JSON.stringify({ ready: window.__idleEvidence.ready, error: window.__idleEvidence.error }) : null',
          returnByValue: true,
        }, sid);
        const raw = r.result ? r.result.value : null;
        if (!raw) return false;
        const st = JSON.parse(raw);
        if (st.error) throw new Error(`页面加载失败：${st.error}`);
        return st.ready;
      }, 45000, 200);
      const snap = await cdp.send('Runtime.evaluate', {
        expression: 'JSON.stringify(window.__idleEvidence.snapshot)',
        returnByValue: true,
      }, sid);
      snapshots[frame] = JSON.parse(snap.result.value);
      const dataUrl = await cdp.send('Runtime.evaluate', {
        expression: "document.getElementById('canvas').toDataURL('image/png')",
        returnByValue: true,
      }, sid);
      const m = /^data:image\/png;base64,(.+)$/.exec(dataUrl.result.value || '');
      if (!m) throw new Error(`frame ${frame} 没有拿到 PNG data URL`);
      const png = Buffer.from(m[1], 'base64');
      const file = join(OUT_DIR, `frame-${frame}.png`);
      await writeFile(file, png);
      const s = snapshots[frame];
      console.log(`  frame ${frame}: t=${s.seconds}s updates=${s.updates} Angle=(${s.AngleX.toFixed(2)},${s.AngleY.toFixed(2)},${s.AngleZ.toFixed(2)}) `
        + `Body=(${s.BodyX.toFixed(2)},${s.BodyY.toFixed(2)},${s.BodyZ.toFixed(2)}) Breath=${s.Breath.toFixed(3)} EyeL=${s.EyeL.toFixed(3)} `
        + `→ ${file} (${png.length} bytes)`);
    }

    // 像素差异（纯 Node 解码 PNG）
    const imgs = {};
    for (const frame of FRAMES) imgs[frame] = decodePng(await (await import('node:fs/promises')).readFile(join(OUT_DIR, `frame-${frame}.png`)));
    const diffs = {
      '1-2': diffPng(imgs['1'], imgs['2']),
      '1-3': diffPng(imgs['1'], imgs['3']),
      '2-3': diffPng(imgs['2'], imgs['3']),
    };
    for (const key of Object.keys(diffs)) {
      const d = diffs[key];
      console.log(`  diff ${key}: changed=${d.changedPixels} (${d.changedPct}%) maxΔ=${d.maxChannelDelta} bbox=${JSON.stringify(d.changedBBox)}`);
    }
    const payload = {
      generatedAt: new Date().toISOString(),
      node: process.version,
      chrome: version.Browser,
      model: 'Hiyori.model3.json',
      canvas: { width: 720, height: 960, dpr: 1 },
      camera: { zoom: 1, offsetX: 0, offsetY: 0 },
      background: '#0b0f16',
      seed: 0x2f6e2b1,
      stepMs: 16,
      frames: snapshots,
      pixelDiffs: diffs,
    };
    await writeFile(join(OUT_DIR, 'frames.json'), JSON.stringify(payload, null, 2));
    console.log(`  ✔ 写入 ${OUT_DIR}\\frames.json`);
  } finally {
    try { if (cdp) cdp.ws.close(); } catch { /* ignore */ }
    try { if (chrome) chrome.kill(); } catch { /* ignore */ }
    try { server.kill(); } catch { /* ignore */ }
  }
}

main().then(() => process.exit(0)).catch((err) => {
  console.error('证据帧抓取失败：', err);
  process.exit(1);
});
