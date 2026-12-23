// CDP 截图：node test/_cdp-shot.mjs <url> <out.png> [waitMs]
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const URL_ = process.argv[2];
const OUT = process.argv[3];
const WAIT = Number(process.argv[4] || 8000);
const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const PORT = 9411 + Math.floor(Math.random()*50);
const ud = path.join(os.tmpdir(), `cr-${Date.now()}`);

const child = spawn(CHROME, [
  '--headless=new','--no-sandbox','--disable-dev-shm-usage','--use-gl=swiftshader',
  `--remote-debugging-port=${PORT}`,`--user-data-dir=${ud}`,'--window-size=900,1200','about:blank'
], { stdio: 'ignore' });

async function version() {
  for (let i=0;i<80;i++) {
    try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); if (r.ok) return await r.json(); } catch {}
    await sleep(250);
  }
  throw new Error('CDP 未就绪');
}

const v = await version();
const ws = new WebSocket(v.webSocketDebuggerUrl);
let id = 0;
const pending = new Map();
ws.addEventListener('message', (ev) => {
  const msg = JSON.parse(ev.data);
  if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
});
await new Promise((res, rej) => { ws.addEventListener('open', res); ws.addEventListener('error', rej); });

function send(method, params = {}, sessionId) {
  return new Promise((resolve) => {
    const mid = ++id;
    pending.set(mid, resolve);
    ws.send(JSON.stringify({ id: mid, method, params, ...(sessionId ? { sessionId } : {}) }));
  });
}

// 新建 target
const t = await send('Target.createTarget', { url: 'about:blank' });
const targetId = t.result.targetId;
const att = await send('Target.attachToTarget', { targetId, flatten: true });
const sid = att.result.sessionId;

await send('Page.enable', {}, sid);
await send('Runtime.enable', {}, sid);
await send('Page.navigate', { url: URL_ }, sid);
await sleep(WAIT);
// 页内探针（如果页面暴露了 __shot 信息）
const probe = await send('Runtime.evaluate', { expression: 'JSON.stringify(window.__live2d ? {ready: window.__live2d.ready, error: window.__live2d.error} : (window.__ziyan ? {ok:1} : null))', returnByValue: true }, sid);
console.log('  probe: ' + (probe.result?.result?.value || 'null'));

const shot = await send('Page.captureScreenshot', { format: 'png' }, sid);
if (shot.result?.data) {
  fs.writeFileSync(OUT, Buffer.from(shot.result.data, 'base64'));
  console.log('  ✓ saved ' + OUT);
} else {
  console.log('  ✗ captureScreenshot failed: ' + JSON.stringify(shot).slice(0,200));
}

ws.close();
try { child.kill(); } catch {}
process.exit(0);