#!/usr/bin/env node
/**
 * 生成可分发的分享包
 *   输出：dist/CDiskCleaner-Share/   （程序 + node.exe + 通用启动脚本）
 *         dist/CDiskCleaner-Share-<ver>.zip
 *
 * 用法：node build/mkshare.js
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const DIST_ROOT = path.join(ROOT, 'dist');
const OUT = path.join(DIST_ROOT, 'CDiskCleaner-Share');
const BAT_NAME = '启动清理助手.bat';
const VERSION = '1.0';

/* ---------------- 通用启动脚本（不再依赖任何私有路径） ---------------- */
const BAT = String.raw`@echo off
setlocal enabledelayedexpansion
cd /d "%~dp0"

set "NODE_EXE="

rem ---- 1) 优先使用包内自带的 node.exe ----
if exist "%~dp0node.exe" set "NODE_EXE=%~dp0node.exe"

rem ---- 2) 系统 PATH 中的 node ----
if not defined NODE_EXE (
  for /f "delims=" %%P in ('where node 2^>nul') do (
    if not defined NODE_EXE set "NODE_EXE=%%P"
  )
)

rem ---- 3) 常见安装位置 ----
if not defined NODE_EXE (
  for %%D in (
    "%ProgramFiles%\nodejs\node.exe"
    "%ProgramFiles(x86)%\nodejs\node.exe"
    "%LOCALAPPDATA%\Programs\nodejs\node.exe"
    "%USERPROFILE%\scoop\apps\nodejs\current\node.exe"
  ) do (
    if not defined NODE_EXE if exist %%D set "NODE_EXE=%%~D"
  )
)

if not defined NODE_EXE (
  echo.
  echo   [错误] 未找到 Node.js 运行环境。
  echo   本压缩包内应自带 node.exe，请确认已完整解压后再运行。
  echo   或自行安装 Node.js：https://nodejs.org/
  echo.
  pause
  exit /b 1
)

echo.
echo   ============================================
echo     C 盘清理助手
echo   ============================================
echo     本程序会修改部分系统设置，并非纯清理工具。
echo       - 先点「扫描分析」查看可释放空间
echo       - 会弹出 UAC 提权提示，请点「是」
echo       - 执行前请关闭正在运行的程序
echo       - 步骤作用与还原方法见 SHARING.md
echo   ============================================
echo.
echo   正在以管理员身份启动...
echo.

powershell -NoProfile -ExecutionPolicy Bypass -Command "Start-Process -FilePath '%NODE_EXE%' -ArgumentList 'server.js' -WorkingDirectory '%~dp0' -Verb RunAs -ErrorAction Stop" 2>nul

if errorlevel 1 (
  echo   [提示] 提权启动失败，可能取消了 UAC 授权。
  echo   将以普通权限启动，部分功能不可用。
  echo.
  "%NODE_EXE%" server.js
)

exit /b 0
`;

/* ---------------- 工具函数 ---------------- */
function log(msg) { console.log(msg); }
function fail(msg) { console.error('❌ ' + msg); process.exit(1); }

/** 以 GBK(936) 写出 bat，避免 cmd 默认代码页下中文乱码 */
function writeGbkBat(text, dest) {
  if (!fs.existsSync(DIST_ROOT)) fs.mkdirSync(DIST_ROOT, { recursive: true });
  const tmp = path.join(DIST_ROOT, '_bat.utf8.tmp');
  fs.writeFileSync(tmp, text.replace(/\r?\n/g, '\r\n'), 'utf8');

  const q = (s) => s.replace(/'/g, "''");
  const psScript =
    `$c = Get-Content -LiteralPath '${q(tmp)}' -Raw -Encoding UTF8; ` +
    `[IO.File]::WriteAllText('${q(dest)}', $c, [Text.Encoding]::GetEncoding(936))`;

  execFileSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-NonInteractive', '-Command', psScript], { stdio: 'pipe' });
  fs.unlinkSync(tmp);

  // 回读校验：必须能用 GBK 解码，且不含未替换的编码错误字符
  const back = new TextDecoder('gbk').decode(fs.readFileSync(dest));
  if (back.includes('\uFFFD')) fail(`${path.basename(dest)} 编码转换异常`);
  return back;
}

/* ---------------- 构建 ---------------- */
log('');
log('📦 生成分享包 v' + VERSION);
log('─────────────────────────────');

// 1. 清理
fs.rmSync(DIST_ROOT, { recursive: true, force: true });
fs.mkdirSync(OUT, { recursive: true });

// 2. 复制程序文件
const need = ['server.js', 'lib', 'public'];
for (const item of need) {
  const src = path.join(ROOT, item);
  if (!fs.existsSync(src)) fail(`缺少源文件：${item}`);
  fs.cpSync(src, path.join(OUT, item), { recursive: true });
}
for (const doc of ['README.md', 'SHARING.md']) {
  const src = path.join(ROOT, doc);
  if (fs.existsSync(src)) fs.copyFileSync(src, path.join(OUT, doc));
}
log('✅ 程序文件已复制');

// 3. 内置 node.exe
const nodeExe = process.execPath;
if (!/node(\.exe)?$/i.test(path.basename(nodeExe))) fail(`当前运行时不是 node：${nodeExe}`);
fs.copyFileSync(nodeExe, path.join(OUT, 'node.exe'));
log(`✅ 已内置 node.exe（${(fs.statSync(nodeExe).size / 1048576).toFixed(1)} MB，v${process.version}）`);

// 4. 启动脚本（dist 与源码目录各一份，保持两边一致）
writeGbkBat(BAT, path.join(OUT, BAT_NAME));
writeGbkBat(BAT, path.join(ROOT, BAT_NAME));
log('✅ 启动脚本已生成（GBK 编码，含通用 Node 检测）');

// 5. 体积统计
let total = 0;
let count = 0;
(function walk(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p);
    else { total += fs.statSync(p).size; count++; }
  }
})(OUT);
log(`✅ 共 ${count} 个文件，未压缩 ${(total / 1048576).toFixed(1)} MB`);

// 6. 打 zip
const zipPath = path.join(DIST_ROOT, `CDiskCleaner-Share-v${VERSION}.zip`);
const psZip =
  `Compress-Archive -Path '${OUT}\\*' -DestinationPath '${zipPath}' -CompressionLevel Optimal -Force`;
try {
  execFileSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-NonInteractive', '-Command', psZip], { stdio: 'pipe' });
  log(`✅ 已打包 ${path.basename(zipPath)}（${(fs.statSync(zipPath).size / 1048576).toFixed(1)} MB）`);
} catch (e) {
  fail('压缩失败：' + (e.stderr ? e.stderr.toString() : e.message));
}

log('');
log('📁 输出目录：' + OUT);
log('📁 分发文件：' + zipPath);
log('');
