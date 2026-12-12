'use strict';
/**
 * PowerShell 执行封装
 * - 长脚本写临时 .ps1（UTF-8 BOM），规避 -Command 的 8191 字符限制与中文编码问题
 * - 统一 UTF-8 输出解码，按行回调
 */
const { spawn } = require('child_process');
const { StringDecoder } = require('string_decoder');
const fs = require('fs');
const os = require('os');
const path = require('path');

const PS_EXE = path.join(
  process.env.SystemRoot || 'C:\\Windows',
  'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'
);

const HEAD = [
  "$ErrorActionPreference = 'Continue'",
  '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
  '$OutputEncoding = [System.Text.Encoding]::UTF8',
  "$ProgressPreference = 'SilentlyContinue'",
  ''
].join('\r\n');

let seq = 0;

/**
 * 执行一段 PowerShell 脚本
 * @param {string} script
 * @param {{onLine?:(line:string)=>void, timeout?:number, cwd?:string}} [opts]
 * @returns {Promise<{code:number, out:string}>}
 */
function runScript(script, opts = {}) {
  const { onLine, timeout = 0, cwd } = opts;
  const tmpFile = path.join(
    os.tmpdir(),
    `cdc_${process.pid}_${Date.now()}_${seq++}.ps1`
  );

  // UTF-8 BOM：Windows PowerShell 5.1 依赖 BOM 才能正确识别非 ASCII 源文件
  fs.writeFileSync(tmpFile, '\uFEFF' + HEAD + script, 'utf8');

  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(PS_EXE, [
        '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
        '-File', tmpFile
      ], { windowsHide: true, cwd: cwd || undefined });
    } catch (e) {
      cleanup();
      return resolve({ code: -1, out: '无法启动 PowerShell: ' + e.message });
    }

    const dec = new StringDecoder('utf8');
    let out = '';
    let buf = '';
    let timer = null;

    if (timeout > 0) {
      timer = setTimeout(() => { try { child.kill(); } catch (_) {} }, timeout);
    }

    const onData = (chunk) => {
      const s = dec.write(chunk);
      out += s;
      buf += s;
      const parts = buf.split(/\r\n|\n|\r/);
      buf = parts.pop();
      for (const raw of parts) {
        const line = raw.replace(/\s+$/, '');
        if (line.trim() && onLine) onLine(line);
      }
    };

    child.stdout.on('data', onData);
    child.stderr.on('data', onData);

    child.on('error', (e) => {
      if (timer) clearTimeout(timer);
      cleanup();
      resolve({ code: -1, out: out + '\n' + e.message });
    });

    child.on('close', (code) => {
      if (timer) clearTimeout(timer);
      if (buf.trim() && onLine) onLine(buf.replace(/\s+$/, ''));
      cleanup();
      resolve({ code: typeof code === 'number' ? code : -1, out });
    });

    function cleanup() {
      try { fs.unlinkSync(tmpFile); } catch (_) {}
    }
  });
}

/** 执行脚本并把 stdout 当作 JSON 解析（失败返回 null） */
async function runJson(script, opts = {}) {
  const r = await runScript(script, opts);
  const text = r.out.replace(/^\uFEFF/, '').trim();
  if (!text) return { data: null, code: r.code, raw: r.out };
  // 容错：截取首个 { 或 [ 到最后一个 } 或 ]
  const start = text.search(/[[{]/);
  if (start < 0) return { data: null, code: r.code, raw: r.out };
  const end = Math.max(text.lastIndexOf('}'), text.lastIndexOf(']'));
  if (end < start) return { data: null, code: r.code, raw: r.out };
  try {
    return { data: JSON.parse(text.slice(start, end + 1)), code: r.code, raw: r.out };
  } catch (_) {
    return { data: null, code: r.code, raw: r.out };
  }
}

/** 当前进程是否为管理员 */
async function isAdmin() {
  const r = await runScript(
    '([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)'
  );
  return /true/i.test(r.out);
}

module.exports = { runScript, runJson, isAdmin, PS_EXE };
