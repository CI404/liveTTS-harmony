#!/usr/bin/env node
/**
 * 零依赖本地静态服务器（只用 node:http / node:fs）。
 *
 * 跑法：
 *   cd engine
 *   node test/serve.mjs
 *   浏览器打开 http://127.0.0.1:8787/  （会落到 test/index.html）
 *
 * 为什么要自己写：这个引擎没有 npm 依赖、没有构建步骤，
 * 浏览器又要求 ES module 的 .js 以 `text/javascript` 返回，
 * 所以起一个只认 MIME 和路径的小服务器就够了。
 */
import { createServer } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { extname, resolve, relative, sep, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const PORT = Number(process.env.PORT) || 8787;
const HOST = process.env.HOST || '127.0.0.1';

/** 注意：`.js` 的 Content-Type 必须是 text/javascript，否则浏览器拒绝执行 ES module */
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/plain; charset=utf-8',
};

function typeOf(filePath) {
  return MIME[extname(filePath).toLowerCase()] || 'application/octet-stream';
}

function send(res, status, body, headers = {}) {
  res.writeHead(status, {
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...headers,
  });
  res.end(body);
}

const server = createServer(async (req, res) => {
  const startedAt = process.hrtime.bigint();
  let loggedStatus = 500;
  const finish = () => {
    const ms = Number(process.hrtime.bigint() - startedAt) / 1e6;
    console.log(`[serve] ${req.method} ${req.url} → ${loggedStatus} (${ms.toFixed(1)}ms)`);
  };

  try {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      loggedStatus = 405;
      send(res, 405, '方法不支持：只允许 GET / HEAD\n', { 'Content-Type': 'text/plain; charset=utf-8', Allow: 'GET, HEAD' });
      return;
    }

    const requestUrl = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    let pathname;
    try {
      pathname = decodeURIComponent(requestUrl.pathname);
    } catch {
      loggedStatus = 400;
      send(res, 400, 'URL 解码失败\n', { 'Content-Type': 'text/plain; charset=utf-8' });
      return;
    }

    // 根路径直接给测试页，省得记住 /test/index.html
    if (pathname === '/') pathname = '/test/index.html';
    if (pathname.endsWith('/')) pathname += 'index.html';

    const target = resolve(ROOT, '.' + pathname);
    const rel = relative(ROOT, target);
    if (rel === '..' || rel.startsWith('..' + sep) || rel.includes(`..${sep}`)) {
      loggedStatus = 403;
      send(res, 403, '禁止访问项目目录之外的文件\n', { 'Content-Type': 'text/plain; charset=utf-8' });
      return;
    }

    let targetStat;
    try {
      targetStat = await stat(target);
    } catch {
      loggedStatus = 404;
      send(res, 404, `404 Not Found: ${pathname}\n提示：根路径 / 会打开 test/index.html\n`, {
        'Content-Type': 'text/plain; charset=utf-8',
      });
      return;
    }

    let filePath = target;
    if (targetStat.isDirectory()) {
      filePath = join(target, 'index.html');
      try {
        targetStat = await stat(filePath);
      } catch {
        loggedStatus = 404;
        send(res, 404, '目录下没有 index.html\n', { 'Content-Type': 'text/plain; charset=utf-8' });
        return;
      }
    }
    if (!targetStat.isFile()) {
      loggedStatus = 404;
      send(res, 404, '不是普通文件\n', { 'Content-Type': 'text/plain; charset=utf-8' });
      return;
    }

    const body = await readFile(filePath);
    loggedStatus = 200;
    send(res, 200, req.method === 'HEAD' ? undefined : body, {
      'Content-Type': typeOf(filePath),
      'Content-Length': body.length,
    });
  } catch (err) {
    console.error('[serve] 处理请求失败：', err);
    loggedStatus = 500;
    if (!res.headersSent) send(res, 500, '服务器内部错误\n', { 'Content-Type': 'text/plain; charset=utf-8' });
  } finally {
    finish();
  }
});

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`[serve] 端口 ${PORT} 已被占用。换个端口：$env:PORT=8788; node test/serve.mjs`);
  } else {
    console.error('[serve] 启动失败：', err);
  }
  process.exitCode = 1;
});

server.listen(PORT, HOST, () => {
  console.log('自研引擎 · 测试服务器');
  console.log(`  根目录 : ${ROOT}`);
  console.log(`  测试页 : http://${HOST}:${PORT}/test/index.html`);
  console.log(`  快捷入口: http://${HOST}:${PORT}/`);
  console.log('  Ctrl+C 退出');
});

const shutdown = () => {
  console.log('\n[serve] 正在关闭…');
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1000).unref();
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
