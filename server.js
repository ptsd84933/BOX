'use strict';
/**
 * C 盘清理助手 — 本地服务
 * 零第三方依赖，仅使用 Node 内置模块。
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { URL } = require('url');

const scan = require('./lib/scan');
const { ACTIONS, STEPS, listActions } = require('./lib/actions');
const ps = require('./lib/ps');

const PUBLIC_DIR = path.join(__dirname, 'public');
const BASE_PORT = Number(process.env.PORT || 8765);
const OPEN_BROWSER = process.env.NO_OPEN !== '1';

/* ------------------------------------------------------------------ */
/* 任务管理                                                            */
/* ------------------------------------------------------------------ */

const tasks = new Map();
let taskSeq = 0;

function createTask(type) {
  const id = `t${Date.now().toString(36)}${(taskSeq++).toString(36)}`;
  const task = {
    id,
    type,
    status: 'running',
    logs: [],
    result: null,
    startedAt: Date.now(),
    endedAt: null
  };
  tasks.set(id, task);
  // 保留最近 40 个任务，避免内存膨胀
  if (tasks.size > 40) {
    const oldest = [...tasks.keys()].slice(0, tasks.size - 40);
    oldest.forEach((k) => tasks.delete(k));
  }
  return task;
}

function log(task, level, msg, data) {
  task.logs.push({ t: Date.now(), level, msg: String(msg), data: data || null });
}

/* ------------------------------------------------------------------ */
/* HTTP 工具                                                           */
/* ------------------------------------------------------------------ */

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon'
};

function sendJson(res, code, obj) {
  const body = Buffer.from(JSON.stringify(obj), 'utf8');
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store'
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve) => {
    let buf = '';
    req.on('data', (c) => {
      buf += c;
      if (buf.length > 2 * 1024 * 1024) req.destroy();
    });
    req.on('end', () => {
      if (!buf) return resolve({});
      try { resolve(JSON.parse(buf)); } catch (_) { resolve({}); }
    });
    req.on('error', () => resolve({}));
  });
}

function serveStatic(res, urlPath) {
  let rel = urlPath === '/' ? '/index.html' : urlPath;
  rel = decodeURIComponent(rel.split('?')[0]);
  const full = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!full.startsWith(PUBLIC_DIR)) {
    res.writeHead(403); return res.end('Forbidden');
  }
  fs.readFile(full, (err, data) => {
    if (err) { res.writeHead(404); return res.end('Not Found'); }
    const ext = path.extname(full).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Content-Length': data.length,
      'Cache-Control': 'no-store'
    });
    res.end(data);
  });
}

/* ------------------------------------------------------------------ */
/* 路由                                                                */
/* ------------------------------------------------------------------ */

async function handleApi(req, res, url) {
  const p = url.pathname;

  if (p === '/api/ping') {
    return sendJson(res, 200, { app: 'CDiskCleaner', pid: process.pid });
  }

  if (p === '/api/meta') {
    return sendJson(res, 200, { steps: STEPS, actions: listActions() });
  }

  if (p === '/api/status') {
    const status = await scan.getStatus();
    return sendJson(res, 200, status);
  }

  if (p === '/api/task') {
    const id = url.searchParams.get('id');
    const from = Number(url.searchParams.get('from') || 0);
    const task = tasks.get(id);
    if (!task) return sendJson(res, 404, { error: '任务不存在' });
    return sendJson(res, 200, {
      id: task.id,
      type: task.type,
      status: task.status,
      total: task.logs.length,
      logs: task.logs.slice(from),
      result: task.result,
      startedAt: task.startedAt,
      endedAt: task.endedAt
    });
  }

  if (p === '/api/scan' && req.method === 'POST') {
    const body = await readBody(req);
    const ids = Array.isArray(body.targets) ? body.targets : [];
    const task = createTask('scan');
    sendJson(res, 200, { taskId: task.id });

    (async () => {
      try {
        const results = await scan.scanTargets(ids, (ev) => {
          if (ev.type === 'start') {
            log(task, 'scan', ev.label, { phase: 'start', id: ev.id, path: ev.path });
          } else if (ev.type === 'progress') {
            log(task, 'scan', ev.label, { phase: 'progress', id: ev.id, bytes: ev.bytes, files: ev.files });
          } else if (ev.type === 'done') {
            log(task, 'scan', ev.label, { phase: 'done', id: ev.id, bytes: ev.bytes, files: ev.files, exists: ev.exists, denied: ev.denied || 0 });
          }
        });
        task.result = { results };
        task.status = 'done';
      } catch (e) {
        log(task, 'err', '扫描失败: ' + e.message);
        task.status = 'error';
      } finally {
        task.endedAt = Date.now();
      }
    })();
    return;
  }

  if (p === '/api/run' && req.method === 'POST') {
    const body = await readBody(req);
    const actionId = body.action;
    const params = body.params || {};
    const action = ACTIONS[actionId];
    if (!action) return sendJson(res, 400, { error: '未知动作: ' + actionId });

    const task = createTask('run');
    sendJson(res, 200, { taskId: task.id });

    (async () => {
      const ctx = {
        log: (level, msg) => log(task, level, msg)
      };
      try {
        log(task, 'info', `开始执行：${action.title}`);
        const r = await action.run(ctx, params);
        task.result = r || { ok: true };
        task.status = (r && r.ok === false) ? 'error' : 'done';
        log(task, task.status === 'done' ? 'ok' : 'err',
          task.status === 'done' ? '执行完毕' : '执行未完全成功，请查看上方日志');
      } catch (e) {
        log(task, 'err', '执行异常: ' + (e && e.message ? e.message : String(e)));
        task.status = 'error';
        task.result = { ok: false };
      } finally {
        task.endedAt = Date.now();
      }
    })();
    return;
  }

  if (p === '/api/reboot' && req.method === 'POST') {
    sendJson(res, 200, { ok: true });
    setTimeout(() => {
      try {
        spawn('shutdown.exe', ['/r', '/t', '10', '/c', 'C 盘清理助手：系统将在 10 秒后重启，可用 shutdown /a 取消'], {
          windowsHide: true, detached: true, stdio: 'ignore'
        }).unref();
      } catch (_) {}
    }, 300);
    return;
  }

  if (p === '/api/open' && req.method === 'POST') {
    const body = await readBody(req);
    const target = String(body.target || '');
    if (!target) return sendJson(res, 400, { error: '缺少 target' });

    const isSettings = /^ms-settings:[a-z]+$/i.test(target);
    let exists = false;
    if (!isSettings) {
      try { exists = fs.existsSync(target); } catch (_) { exists = false; }
    }
    if (!isSettings && !exists) {
      return sendJson(res, 400, { error: '路径不存在' });
    }

    try {
      if (isSettings) {
        spawn('cmd', ['/c', 'start', '', target], { windowsHide: true, detached: true }).unref();
      } else {
        spawn('explorer.exe', [target], { windowsHide: true, detached: true }).unref();
      }
      return sendJson(res, 200, { ok: true });
    } catch (e) {
      return sendJson(res, 500, { error: e.message });
    }
  }

  return sendJson(res, 404, { error: '未知接口' });
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  if (url.pathname.startsWith('/api/')) {
    handleApi(req, res, url).catch((e) => {
      try { sendJson(res, 500, { error: e.message }); } catch (_) {}
    });
  } else {
    serveStatic(res, url.pathname);
  }
});

/* ------------------------------------------------------------------ */
/* 启动                                                                */
/* ------------------------------------------------------------------ */

function findBrowser() {
  const candidates = [
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe'
  ];
  for (const c of candidates) {
    try { if (fs.existsSync(c)) return c; } catch (_) {}
  }
  return null;
}

function openUI(port) {
  if (!OPEN_BROWSER) return;
  const url = `http://127.0.0.1:${port}/`;
  const browser = findBrowser();
  if (browser) {
    try {
      spawn(browser, [`--app=${url}`, '--window-size=1260,880'], {
        windowsHide: false, detached: true, stdio: 'ignore'
      }).unref();
      return;
    } catch (_) {}
  }
  spawn('cmd', ['/c', 'start', '', url], { windowsHide: true, detached: true }).unref();
}

/** 端口被占用时，判断是否为本程序已在运行 */
function probeExisting(port) {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/api/ping', timeout: 800 }, (res) => {
      let b = '';
      res.on('data', (c) => (b += c));
      res.on('end', () => {
        try { resolve(JSON.parse(b).app === 'CDiskCleaner'); }
        catch (_) { resolve(false); }
      });
    });
    req.on('error', () => resolve(false));
    req.on('timeout', () => { req.destroy(); resolve(false); });
  });
}

async function start(port, attempt = 0) {
  if (attempt > 20) {
    console.error('无法找到可用端口，程序退出。');
    process.exit(1);
  }
  server.once('error', async (err) => {
    if (err.code === 'EADDRINUSE') {
      const isMine = await probeExisting(port);
      if (isMine) {
        console.log(`程序已在运行，端口 ${port}，直接打开界面。`);
        openUI(port);
        setTimeout(() => process.exit(0), 1200);
        return;
      }
      start(port + 1, attempt + 1);
    } else {
      console.error('服务启动失败:', err.message);
      process.exit(1);
    }
  });
  server.listen(port, '127.0.0.1', async () => {
    const admin = await ps.isAdmin();
    console.log('');
    console.log('  C 盘清理助手 已启动');
    console.log('  ─────────────────────────────');
    console.log(`  地址：http://127.0.0.1:${port}/`);
    console.log(`  权限：${admin ? '管理员' : '普通用户（部分功能不可用）'}`);
    console.log('  关闭此窗口即可退出程序');
    console.log('');
    openUI(port);
  });
}

start(BASE_PORT);

process.on('SIGINT', () => process.exit(0));
process.on('SIGTERM', () => process.exit(0));
