'use strict';

/* ============ 状态 ============ */
const state = {
  meta: null,
  status: null,
  currentStep: 1,
  selected: new Set(),
  paramValues: {},   // { actionId: { key: value } }
  scanResults: {},   // { scanTargetId: { bytes, files, exists } }
  scanning: false,
  running: false,
  stepStatus: {}     // { step: 'ok' | 'pending' }
};

/* ============ 工具 ============ */
const $ = (sel) => document.querySelector(sel);

const fmtBytes = (b) => {
  if (!b || b < 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0, n = b;
  while (n >= 1024 && i < units.length - 1) { n /= 1024; i++; }
  return (i >= 3 ? n.toFixed(2) : n.toFixed(n >= 100 ? 0 : 1)) + ' ' + units[i];
};

const stars = (n) => '★'.repeat(n) + '☆'.repeat(Math.max(0, 5 - n));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const esc = (s) => String(s == null ? '' : s)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;');

const timeStr = (ts) => {
  const d = new Date(ts);
  return [d.getHours(), d.getMinutes(), d.getSeconds()]
    .map((x) => String(x).padStart(2, '0')).join(':');
};

async function api(url, opts) {
  const res = await fetch(url, opts);
  if (!res.ok) throw new Error('HTTP ' + res.status);
  return res.json();
}

/* ============ 日志 ============ */
const logBody = () => $('#logBody');

function appendLog(level, msg) {
  const body = logBody();
  const empty = body.querySelector('.log-empty');
  if (empty) empty.remove();

  const line = document.createElement('div');
  line.className = 'log-line ' + level;
  line.innerHTML = `<span class="log-time">${timeStr(Date.now())}</span><span class="log-msg">${esc(msg)}</span>`;
  body.appendChild(line);

  while (body.children.length > 1500) body.removeChild(body.firstChild);
  body.scrollTop = body.scrollHeight;
}

function setLogDot(kind, text) {
  const dot = $('.log-dot');
  dot.className = 'log-dot' + (kind ? ' ' + kind : '');
  $('#logStatus').textContent = text || '就绪';
}

/* ============ 任务轮询 ============ */
async function pollTask(taskId, onLog) {
  let from = 0;
  let guard = 0;
  while (guard++ < 12000) {
    const r = await api(`/api/task?id=${encodeURIComponent(taskId)}&from=${from}`);
    for (const item of r.logs) {
      if (onLog) onLog(item);
    }
    from = r.total;
    if (r.status !== 'running') return r;
    await sleep(280);
  }
  return { status: 'error', result: null, logs: [] };
}

/* ============ 渲染：磁盘条 ============ */
function renderDisk() {
  const s = state.status;
  if (!s || !s.disks || !s.disks.length) return;

  const sys = s.systemDrive || 'C:';
  const disk = s.disks.find((d) => d.letter === sys) || s.disks[0];
  const total = disk.total || 0;
  const free = disk.free || 0;
  const used = total - free;
  const pct = total ? (used / total) * 100 : 0;

  $('#driveLetter').textContent = disk.letter;
  $('#diskText').innerHTML = `共 <b>${fmtBytes(total)}</b> · 已用 <b>${fmtBytes(used)}</b>`;
  $('#usedText').textContent = fmtBytes(used);
  $('#freeText').textContent = fmtBytes(free);
  $('#pctText').textContent = pct.toFixed(1) + '%';

  const fill = $('#barFill');
  fill.style.width = Math.min(100, pct).toFixed(1) + '%';
  fill.className = 'bar-fill' + (pct > 92 ? ' danger' : pct > 82 ? ' warn' : '');
}

/* ============ 渲染：步骤状态判定 ============ */
function computeStepStatus() {
  const s = state.status;
  const st = {};
  if (!s) return st;

  const sysDrive = (s.systemDrive || 'C:').toUpperCase();
  const onSys = (p) => p && String(p).toUpperCase().startsWith(sysDrive);

  // 步骤1：垃圾清理，永远有优化空间
  st[1] = 'pending';

  // 步骤2：分页文件是否已离开 C 盘
  const pf = Array.isArray(s.pagefiles) ? s.pagefiles : [];
  const cPage = pf.some((x) => x && x.name && x.name.toUpperCase().startsWith(sysDrive));
  st[2] = cPage ? 'pending' : 'ok';

  // 步骤3：TEMP 与用户文件夹
  const envC = onSys(s.envUser && s.envUser.temp) || onSys(s.envMachine && s.envMachine.temp);
  const kf = s.knownFolders || {};
  const kfOnC = ['desktop', 'documents', 'downloads'].some((k) => onSys(kf[k]));
  st[3] = (envC || kfOnC) ? 'pending' : 'ok';

  // 步骤4：习惯类，无状态
  st[4] = 'info';

  // 步骤5：休眠文件
  st[5] = s.hiberExists ? 'pending' : 'ok';

  return st;
}

/* ============ 渲染：左侧导航 ============ */
function renderNav() {
  const nav = $('#stepNav');
  nav.innerHTML = '';
  const statusMap = state.stepStatus;

  for (const step of state.meta.steps) {
    const st = statusMap[step.step];
    const item = document.createElement('div');
    item.className = 'step-nav-item' + (state.currentStep === step.step ? ' active' : '') +
      (st === 'ok' ? ' done' : '');
    item.dataset.step = step.step;

    const stateText = st === 'ok' ? '已优化' : st === 'info' ? '建议' : '待优化';

    item.innerHTML = `
      <div class="nav-num">${st === 'ok' ? '✓' : step.step}</div>
      <div class="nav-body">
        <div class="nav-name">${esc(step.name)}</div>
        <div class="nav-meta">
          <span class="nav-state ${st === 'ok' ? 'ok' : ''}">${stateText}</span>
          <span>危险 ${stars(step.danger)}</span>
        </div>
      </div>`;

    item.addEventListener('click', () => {
      state.currentStep = step.step;
      renderNav();
      renderStep();
    });

    nav.appendChild(item);
  }
}

/* ============ 渲染：参数控件 ============ */
function renderParams(action) {
  if (!action.params || !action.params.length) return '';
  const vals = state.paramValues[action.id] || {};

  const rows = action.params.map((p) => {
    if (p.type === 'drive') {
      const cur = vals[p.key] || p.default;
      const disks = (state.status && state.status.disks) || [];
      const sys = (state.status && state.status.systemDrive) || 'C:';
      const opts = disks
        .filter((d) => d.letter.toUpperCase() !== sys.toUpperCase())
        .map((d) => `<option value="${esc(d.letter)}" ${cur === d.letter ? 'selected' : ''}>${esc(d.letter)} （可用 ${fmtBytes(d.free)}）</option>`)
        .join('');
      return `<div class="param-row">
        <span class="param-label">${esc(p.label)}</span>
        <select class="param-select" data-action="${action.id}" data-key="${p.key}">${opts}</select>
      </div>`;
    }
    if (p.type === 'multiselect') {
      const cur = Array.isArray(vals[p.key]) ? vals[p.key] : (p.default || []);
      const boxes = (p.options || []).map((o) =>
        `<label><input type="checkbox" data-action="${action.id}" data-key="${p.key}" value="${esc(o.value)}" ${cur.includes(o.value) ? 'checked' : ''}>${esc(o.label)}</label>`
      ).join('');
      return `<div class="param-row">
        <span class="param-label">${esc(p.label)}</span>
        <div class="param-checks">${boxes}</div>
      </div>`;
    }
    const cur = vals[p.key] != null ? vals[p.key] : (p.default || '');
    return `<div class="param-row">
      <span class="param-label">${esc(p.label)}</span>
      <input class="param-input" type="text" data-action="${action.id}" data-key="${p.key}" value="${esc(cur)}">
    </div>`;
  }).join('');

  return `<div class="params">${rows}</div>`;
}

function bindParams(root) {
  root.querySelectorAll('[data-action][data-key]').forEach((el) => {
    const aid = el.dataset.action;
    const key = el.dataset.key;
    const action = findAction(aid);
    const p = (action.params || []).find((x) => x.key === key);
    if (!p) return;

    el.addEventListener('change', () => {
      if (p.type === 'multiselect') {
        const arr = (state.paramValues[aid][key] || []).slice();
        const i = arr.indexOf(el.value);
        if (el.checked && i < 0) arr.push(el.value);
        if (!el.checked && i >= 0) arr.splice(i, 1);
        state.paramValues[aid][key] = arr;
      } else {
        state.paramValues[aid][key] = el.value;
      }
      // 实时刷新命令预览
      const card = el.closest('.action');
      const pv = card && card.querySelector('.preview');
      if (pv) {
        pv.innerHTML = `<span class="p-title">将执行</span>${esc(previewFor(action))}`;
      }
    });
  });
}

function findAction(id) {
  return state.meta.actions.find((a) => a.id === id);
}

function getParams(actionId) {
  const a = findAction(actionId);
  const out = {};
  const vals = state.paramValues[actionId] || {};
  for (const p of a.params || []) {
    let v = vals[p.key];
    if (v == null) v = p.default;
    out[p.key] = v;
  }
  return out;
}

/* ============ 渲染：扫描结果文本 ============ */
const SCAN_MAP = {
  cleanmgr: ['windowsOld'],
  updateCache: ['updateCache'],
  tempFiles: ['systemTemp', 'userTemp'],
  dism: ['winsxs'],
  recycleBin: ['recycleBin']
};

function scanTextFor(actionId) {
  const keys = SCAN_MAP[actionId];
  if (!keys) return '';
  let total = 0;
  let known = false;
  let denied = 0;
  for (const k of keys) {
    const r = state.scanResults[k];
    if (r) { known = true; total += r.bytes || 0; denied += r.denied || 0; }
  }
  if (!known) return '';
  if (state.scanning) return `<span class="scanning">扫描中…</span>`;
  if (total === 0 && denied > 0) return `<span class="need-admin">需管理员权限才能统计</span>`;
  if (total === 0) return `<span>未发现可清理内容</span>`;
  return `<span class="saved">可释放约 ${fmtBytes(total)}</span>`;
}

/* ============ 渲染：步骤内容 ============ */
function renderStep() {
  const step = state.meta.steps.find((s) => s.step === state.currentStep);
  const actions = state.meta.actions.filter((a) => a.step === state.currentStep);
  const container = $('#stepList');

  const allSelected = actions.length > 0 && actions.every((a) => state.selected.has(a.id));
  const someSelected = actions.some((a) => state.selected.has(a.id));

  let html = `
    <div class="step-header">
      <div class="sh-top">
        <h2>${esc(step.name)}</h2>
        <label class="select-all">
          <input type="checkbox" id="stepAll" ${allSelected ? 'checked' : ''}>
          全选本步骤（${actions.length} 项）
        </label>
      </div>
      <p>${esc(step.summary)}</p>
      <div class="step-tags">
        <span class="tag risk-${step.difficulty}">难度 ${stars(step.difficulty)}</span>
        <span class="tag risk-${step.danger}">危险 ${stars(step.danger)}</span>
      </div>
    </div>`;

  for (const a of actions) {
    const checked = state.selected.has(a.id);
    const preview = previewFor(a);
    const scanTxt = scanTextFor(a.id);
    const adminBlocked = a.admin && state.status && state.status.isAdmin === false;

    html += `
      <div class="action ${checked ? 'checked' : ''}" data-id="${a.id}">
        <div class="act-head">
          <input type="checkbox" class="chk act-chk" data-id="${a.id}" ${checked ? 'checked' : ''}>
          <div class="act-title-wrap">
            <div class="act-title">${esc(a.title)}</div>
            <div class="act-sub">
              <span>危险 ${stars(a.risk)}</span>
              ${adminBlocked ? '<span class="need-admin">需管理员权限</span>' : ''}
              ${scanTxt}
            </div>
          </div>
          <button class="run-btn" data-run="${a.id}" ${adminBlocked ? 'disabled' : ''}>执行</button>
        </div>
        <div class="act-desc">${esc(a.desc)}</div>
        <div class="act-body">
          ${renderParams(a)}
          <div class="preview"><span class="p-title">将执行</span>${esc(preview)}</div>
        </div>
      </div>`;
  }

  container.innerHTML = html;

  const stepAll = $('#stepAll');
  if (stepAll) {
    stepAll.indeterminate = someSelected && !allSelected;
    stepAll.addEventListener('change', () => {
      actions.forEach((a) => {
        if (stepAll.checked) state.selected.add(a.id);
        else state.selected.delete(a.id);
      });
      renderStep();
      updateSelBar();
    });
  }

  container.querySelectorAll('.act-chk').forEach((el) => {
    el.addEventListener('change', () => {
      const id = el.dataset.id;
      if (el.checked) state.selected.add(id);
      else state.selected.delete(id);
      const card = container.querySelector(`.action[data-id="${id}"]`);
      if (card) card.classList.toggle('checked', el.checked);
      const sa = $('#stepAll');
      if (sa) {
        const all = actions.every((a) => state.selected.has(a.id));
        const some = actions.some((a) => state.selected.has(a.id));
        sa.checked = all;
        sa.indeterminate = some && !all;
      }
      updateSelBar();
    });
  });

  container.querySelectorAll('[data-run]').forEach((btn) => {
    btn.addEventListener('click', () => runSingle(btn.dataset.run));
  });

  bindParams(container);
  updateSelBar();
}

function previewFor(a) {
  const p = getParams(a.id);
  return (a.preview || [])
    .map((line) => String(line).replace(/\{(\w+)\}/g, (m, k) => (p[k] != null ? String(p[k]) : m)))
    .join('\n');
}

/* ============ 选择栏 ============ */
function updateSelBar() {
  const n = state.selected.size;
  $('#selCount').textContent = `已选 ${n} 项`;
  $('#btnRun').disabled = n === 0 || state.running;
  const hint = $('#selHint');
  if (state.running) hint.textContent = '正在执行，请稍候…';
  else if (n === 0) hint.textContent = '勾选需要执行的步骤或子项';
  else hint.textContent = '按步骤顺序依次执行';
}

/* ============ 状态加载 ============ */
async function loadStatus() {
  try {
    const s = await api('/api/status');
    state.status = s;
    state.stepStatus = computeStepStatus();

    const badge = $('#adminBadge');
    if (s.isAdmin) {
      badge.textContent = '管理员权限';
      badge.className = 'badge admin';
    } else {
      badge.textContent = '普通权限 · 部分功能受限';
      badge.className = 'badge normal';
    }
    renderDisk();
    renderNav();
    renderStep();
  } catch (e) {
    appendLog('err', '读取系统状态失败：' + e.message);
  }
}

/* ============ 扫描 ============ */
async function doScan() {
  if (state.scanning || state.running) return;
  state.scanning = true;
  state.scanResults = {};
  $('#btnScan').disabled = true;
  setLogDot('busy', '扫描中');
  appendLog('info', '开始扫描 C 盘可清理项目…');
  renderStep();

  try {
    const { taskId } = await api('/api/scan', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ targets: [] })
    });

    await pollTask(taskId, (item) => {
      const d = item.data;
      if (!d) return;
      if (d.phase === 'done') {
        state.scanResults[d.id] = { bytes: d.bytes, files: d.files, exists: d.exists, denied: d.denied || 0 };
        appendLog('out', `  ${item.msg}：${d.exists ? fmtBytes(d.bytes) : '不存在'}`);
        renderStep();
      } else if (d.phase === 'start') {
        appendLog('info', `扫描 ${item.msg} …`);
      }
    });

    const total = Object.values(state.scanResults).reduce((s, r) => s + (r.bytes || 0), 0);
    appendLog('ok', `扫描完成，可清理总量约 ${fmtBytes(total)}`);
    setLogDot('ok', '扫描完成');
  } catch (e) {
    appendLog('err', '扫描失败：' + e.message);
    setLogDot('err', '扫描失败');
  } finally {
    state.scanning = false;
    $('#btnScan').disabled = false;
    renderStep();
    setTimeout(() => setLogDot('', '就绪'), 3000);
  }
}

/* ============ 弹窗 ============ */
function showModal(html) {
  $('#modal').innerHTML = html;
  $('#modalMask').classList.add('show');
}
function hideModal() {
  $('#modalMask').classList.remove('show');
}

/** 首次使用提示（仅展示一次，本地记录） */
function showFirstRunNotice() {
  const KEY = 'cdc.disclaimer.v1';
  try { if (localStorage.getItem(KEY) === '1') return; } catch (_) { /* 隐私模式忽略 */ }

  showModal(`
    <div class="modal-head">
      <h3>使用前请了解</h3>
      <p>本程序不只是"清理垃圾"，其中部分步骤会修改系统设置。</p>
    </div>
    <div class="modal-body">
      <div class="warn-box">
        <b>会改动系统的步骤：</b>转移虚拟内存、修改 TEMP 环境变量、移动桌面/文档等用户文件夹、关闭系统休眠。
        这些改动都可以还原，具体方法见同目录 <b>SHARING.md</b>。
      </div>
      <ul class="firstrun-list">
        <li><b>先扫描，再执行</b> — 点「扫描分析」只做只读统计，确认可释放空间后再勾选。</li>
        <li><b>会弹 UAC 提权</b> — 请点「是」，否则需要管理员的功能不可用。</li>
        <li><b>执行前关闭其他程序</b> — 被占用的文件会自动跳过，不会中断。</li>
        <li><b>虚拟内存改动需重启</b> — 重启后再执行后续步骤。</li>
      </ul>
      <label class="ack-row">
        <input type="checkbox" id="frAck">
        <span>我已阅读并了解上述说明</span>
      </label>
    </div>
    <div class="modal-foot">
      <button class="btn ghost" id="frLater">以后再说</button>
      <button class="btn primary" id="frOk" disabled>开始使用</button>
    </div>
  `);

  const ok = $('#frOk');
  $('#frAck').addEventListener('change', (e) => { ok.disabled = !e.target.checked; });
  $('#frLater').addEventListener('click', hideModal);
  ok.addEventListener('click', () => {
    try { localStorage.setItem(KEY, '1'); } catch (_) {}
    hideModal();
  });
}

function confirmRun(actions) {
  return new Promise((resolve) => {
    const maxRisk = Math.max(...actions.map((a) => a.risk));
    const needAck = maxRisk >= 3;

    const items = actions.map((a) => {
      const stepName = state.meta.steps.find((s) => s.step === a.step).name;
      return `<div class="confirm-item">
        <span class="ci-step">步骤${a.step}</span>
        <span class="ci-title">${esc(a.title)}</span>
        <span class="ci-risk tag risk-${a.risk}" style="border:none;padding:0">${stars(a.risk)}</span>
      </div>`;
    }).join('');

    const warnHtml = needAck ? `
      <div class="warn-box">
        <b>注意：</b>本次包含高风险操作。修改系统环境变量、移动用户文件夹、调整虚拟内存都可能影响系统正常使用，请确认已了解每一步的作用。
        建议先关闭所有正在运行的程序。
      </div>
      <label class="ack-row">
        <input type="checkbox" id="ackBox">
        <span>我已了解上述风险，确认执行</span>
      </label>` : '';

    showModal(`
      <div class="modal-head">
        <h3>确认执行 ${actions.length} 项操作</h3>
        <p>以下操作将按步骤顺序依次执行，过程中请勿关闭程序。</p>
      </div>
      <div class="modal-body">
        ${items}
        ${warnHtml}
      </div>
      <div class="modal-foot">
        <button class="btn ghost" id="mCancel">取消</button>
        <button class="btn primary" id="mOk" ${needAck ? 'disabled' : ''}>开始执行</button>
      </div>
    `);

    const okBtn = $('#mOk');
    if (needAck) {
      $('#ackBox').addEventListener('change', (e) => {
        okBtn.disabled = !e.target.checked;
      });
    }
    $('#mCancel').addEventListener('click', () => { hideModal(); resolve(false); });
    okBtn.addEventListener('click', () => { hideModal(); resolve(true); });
  });
}

/* ============ 执行 ============ */

/** 需要重启时的提示 */
function showRestartNotice() {
  showModal(`
    <div class="modal-head">
      <h3>需要重启电脑</h3>
      <p>虚拟内存设置已修改，必须重启后才能生效。</p>
    </div>
    <div class="modal-body">
      <div class="warn-box" style="color:var(--warn);background:var(--warn-soft);border-color:rgba(157,93,0,.25)">
        原文特别强调：请<b>先重启电脑</b>，再进行第三步（转移用户文件夹）的操作，
        否则可能出现文件夹被占用、路径异常等问题。
      </div>
    </div>
    <div class="modal-foot">
      <button class="btn ghost" id="mLater">稍后手动重启</button>
      <button class="btn primary" id="mReboot">立即重启</button>
    </div>
  `);
  $('#mLater').addEventListener('click', hideModal);
  $('#mReboot').addEventListener('click', async () => {
    hideModal();
    appendLog('warn', '系统将在 10 秒后重启…');
    try {
      await api('/api/reboot', { method: 'POST' });
    } catch (e) {
      appendLog('err', '重启命令发送失败，请手动重启电脑。');
    }
  });
}

async function executeAction(actionId) {
  const card = document.querySelector(`.action[data-id="${actionId}"]`);
  if (card) card.classList.add('running');
  const btn = document.querySelector(`[data-run="${actionId}"]`);
  if (btn) btn.disabled = true;

  try {
    const { taskId } = await api('/api/run', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: actionId, params: getParams(actionId) })
    });

    const r = await pollTask(taskId, (item) => {
      if (item.level === 'info' || item.level === 'ok' || item.level === 'warn' || item.level === 'err') {
        appendLog(item.level, item.msg);
      } else {
        appendLog('out', '  ' + item.msg);
      }
    });

    return {
      ok: r.status === 'done',
      needRestart: !!(r.result && r.result.needRestart)
    };
  } catch (e) {
    appendLog('err', '执行失败：' + e.message);
    return { ok: false, needRestart: false };
  } finally {
    if (card) card.classList.remove('running');
    if (btn) btn.disabled = false;
  }
}

async function runSingle(actionId) {
  if (state.running) return;
  const a = findAction(actionId);
  if (a.risk >= 3) {
    const ok = await confirmRun([a]);
    if (!ok) return;
  }
  state.running = true;
  updateSelBar();
  setLogDot('busy', '执行中');
  const res = await executeAction(actionId);
  state.running = false;
  updateSelBar();
  setLogDot(res.ok ? 'ok' : 'err', res.ok ? '完成' : '有错误');
  await loadStatus();
  setTimeout(() => setLogDot('', '就绪'), 3000);
  if (res.needRestart) showRestartNotice();
}

async function runSelected() {
  if (state.running || state.selected.size === 0) return;

  const actions = state.meta.actions
    .filter((a) => state.selected.has(a.id))
    .sort((x, y) => x.step - y.step);

  const ok = await confirmRun(actions);
  if (!ok) return;

  state.running = true;
  updateSelBar();
  $('#btnScan').disabled = true;
  setLogDot('busy', `执行中 0/${actions.length}`);

  appendLog('info', `━━ 开始执行 ${actions.length} 项操作 ━━`);

  let success = 0;
  let failed = 0;
  let needRestart = false;

  for (let i = 0; i < actions.length; i++) {
    const a = actions[i];
    appendLog('info', `【${i + 1}/${actions.length}】步骤${a.step} · ${a.title}`);
    setLogDot('busy', `执行中 ${i + 1}/${actions.length}`);
    const res = await executeAction(a.id);
    if (res.ok) success++; else failed++;
    if (res.needRestart) needRestart = true;
    await sleep(150);
  }

  state.running = false;
  appendLog('ok', `━━ 执行结束：成功 ${success} 项${failed ? `，失败 ${failed} 项` : ''} ━━`);
  setLogDot(failed ? 'err' : 'ok', '完成');

  state.selected.clear();
  await loadStatus();
  setTimeout(() => setLogDot('', '就绪'), 4000);
  if (needRestart) showRestartNotice();
}

/* ============ 初始化 ============ */
async function init() {
  try {
    const meta = await api('/api/meta');
    state.meta = meta;

    // 预填参数默认值
    for (const a of meta.actions) {
      state.paramValues[a.id] = {};
      for (const p of a.params || []) {
        state.paramValues[a.id][p.key] = p.default;
      }
    }

    await loadStatus();
    appendLog('info', '程序已就绪。建议先点「扫描分析」了解可释放空间，再勾选要执行的步骤。');
    showFirstRunNotice();
  } catch (e) {
    $('#stepList').innerHTML = `<div class="loading">加载失败：${esc(e.message)}</div>`;
  }
}

/* ============ 事件绑定 ============ */
$('#btnScan').addEventListener('click', doScan);
$('#btnRefresh').addEventListener('click', loadStatus);
$('#btnRun').addEventListener('click', runSelected);
$('#btnReset').addEventListener('click', () => {
  state.selected.clear();
  renderStep();
  updateSelBar();
});
$('#btnClearLog').addEventListener('click', () => {
  logBody().innerHTML = '<div class="log-empty">日志已清空</div>';
});
$('#btnToggleLog').addEventListener('click', () => {
  const bar = $('#logbar');
  bar.classList.toggle('collapsed');
  $('#btnToggleLog').textContent = bar.classList.contains('collapsed') ? '展开' : '收起';
});
$('#modalMask').addEventListener('click', (e) => {
  if (e.target === $('#modalMask')) hideModal();
});

init();
