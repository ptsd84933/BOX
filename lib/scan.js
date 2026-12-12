'use strict';
/**
 * 系统状态探测 + 目录体积扫描（全部只读，不做任何修改）
 */
const fs = require('fs');
const path = require('path');
const ps = require('./ps');

const fsp = fs.promises;

/** 递归统计目录体积（跳过符号链接/junction，避免死循环）
 *  用同步 IO + 周期性让出事件循环：比逐文件 await 快 2~3 倍，
 *  同时保证进度回调仍能实时刷新。
 */
async function dirSize(root, onProgress) {
  let total = 0;
  let files = 0;
  let denied = 0;
  const stack = [root];
  let lastTick = Date.now();
  let dirs = 0;

  while (stack.length) {
    const dir = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (_) {
      denied++;
      continue;
    }
    const prefix = dir.endsWith('\\') ? dir : dir + '\\';
    for (const e of entries) {
      const full = prefix + e.name;
      if (e.isDirectory()) {
        stack.push(full);
      } else if (e.isFile()) {
        try {
          total += fs.statSync(full).size;
          files++;
        } catch (_) { /* 占用或无权限，跳过 */ }
      }
      // isSymbolicLink / 其他类型一律跳过
    }

    dirs++;
    if (onProgress && Date.now() - lastTick > 220) {
      lastTick = Date.now();
      onProgress({ total, files, current: dir });
      await new Promise((r) => setImmediate(r));
    }
  }
  return { total, files, denied, dirs };
}

/** 只检查存在性与体积，不做递归（用于 hiberfil.sys 这类单文件） */
function fileSize(p) {
  try {
    const st = fs.statSync(p, { bigint: false });
    return st.isFile() ? st.size : 0;
  } catch (_) {
    return 0;
  }
}

/* ------------------------------------------------------------------ */
/* 系统状态                                                            */
/* ------------------------------------------------------------------ */

const STATUS_SCRIPT = `
$ErrorActionPreference = 'SilentlyContinue'
$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)

$disks = @()
Get-CimInstance Win32_LogicalDisk -Filter "DriveType=3" | ForEach-Object {
  $disks += [pscustomobject]@{
    letter = $_.DeviceID
    label  = $_.VolumeName
    total  = [double]$_.Size
    free   = [double]$_.FreeSpace
  }
}

$pagefiles = @()
Get-CimInstance Win32_PageFileSetting | ForEach-Object {
  $pagefiles += [pscustomobject]@{
    name = $_.Name; initial = $_.InitialSize; maximum = $_.MaximumSize
  }
}
$autoManaged = [bool](Get-CimInstance Win32_ComputerSystem).AutomaticManagedPagefile

$sysDrive = $env:SystemDrive
$hiberFile = Join-Path $sysDrive 'hiberfil.sys'
$hiberExists = Test-Path $hiberFile
$hiberSize = 0
if ($hiberExists) { $hiberSize = (Get-Item $hiberFile -Force).Length }

$winOld = Join-Path $sysDrive 'Windows.old'
$winOldExists = Test-Path $winOld

$shell = Get-ItemProperty 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\Shell Folders'
$known = [pscustomobject]@{
  desktop   = $shell.Desktop
  documents = $shell.Personal
  downloads = $shell.'{374DE290-123F-4565-9164-39C4925E467B}'
  pictures  = $shell.'My Pictures'
  music     = $shell.'My Music'
  videos    = $shell.'My Video'
}

$envUser = [pscustomobject]@{
  temp = [Environment]::GetEnvironmentVariable('TEMP','User')
  tmp  = [Environment]::GetEnvironmentVariable('TMP','User')
}
$envMachine = [pscustomobject]@{
  temp = [Environment]::GetEnvironmentVariable('TEMP','Machine')
  tmp  = [Environment]::GetEnvironmentVariable('TMP','Machine')
}

[pscustomobject]@{
  isAdmin       = $isAdmin
  osVersion     = [System.Environment]::OSVersion.VersionString
  computerName  = $env:COMPUTERNAME
  userProfile   = $env:USERPROFILE
  systemDrive   = $sysDrive
  disks         = $disks
  pagefiles     = $pagefiles
  autoManaged   = $autoManaged
  hiberExists   = $hiberExists
  hiberSize     = $hiberSize
  winOldExists  = $winOldExists
  knownFolders  = $known
  envUser       = $envUser
  envMachine    = $envMachine
} | ConvertTo-Json -Depth 6 -Compress
`;

async function getStatus() {
  const { data } = await ps.runJson(STATUS_SCRIPT);
  if (!data) {
    return {
      ok: false,
      error: '无法读取系统状态（PowerShell 调用失败）',
      isAdmin: false,
      disks: []
    };
  }
  return { ok: true, ...data };
}

/* ------------------------------------------------------------------ */
/* 扫描目标定义                                                        */
/* ------------------------------------------------------------------ */

const SCAN_TARGETS = [
  {
    id: 'windowsOld',
    label: 'Windows.old（旧系统备份）',
    path: (s) => path.join(s.systemDrive + '\\', 'Windows.old'),
    hint: '升级 Windows 后遗留的旧系统，可安全删除'
  },
  {
    id: 'updateCache',
    label: 'Windows 更新缓存',
    path: () => 'C:\\Windows\\SoftwareDistribution\\Download',
    hint: '已下载的系统更新安装包，删除后需重新下载'
  },
  {
    id: 'systemTemp',
    label: '系统临时文件',
    path: () => 'C:\\Windows\\Temp',
    hint: '系统级临时目录'
  },
  {
    id: 'userTemp',
    label: '用户临时文件',
    path: () => process.env.TEMP || 'C:\\Windows\\Temp',
    hint: '当前用户临时目录'
  },
  {
    id: 'winsxs',
    label: 'WinSxS 组件存储',
    path: () => 'C:\\Windows\\WinSxS',
    hint: '组件存储，只能用 DISM 清理，禁止手动删除'
  },
  {
    id: 'installer',
    label: 'Windows Installer 缓存',
    path: () => 'C:\\Windows\\Installer',
    hint: 'MSI 安装缓存，清理可能影响程序修复/卸载'
  },
  {
    id: 'recycleBin',
    label: '回收站',
    path: () => 'C:\\$Recycle.Bin',
    hint: '已删除但未清空的文件'
  },
  {
    id: 'crashDumps',
    label: '系统日志与转储',
    path: () => 'C:\\Windows\\LiveKernelReports',
    hint: '内核转储与诊断日志'
  }
];

/**
 * 扫描指定目标
 * @param {string[]} ids 目标 id 列表；空数组表示全部
 * @param {(ev:object)=>void} onEvent 进度回调
 */
async function scanTargets(ids, onEvent) {
  const status = await getStatus();
  const list = SCAN_TARGETS.filter(
    (t) => !ids || ids.length === 0 || ids.includes(t.id)
  );
  const results = [];

  for (const t of list) {
    const target = t.path(status);
    if (onEvent) onEvent({ type: 'start', id: t.id, label: t.label, path: target });

    let exists = false;
    try {
      exists = fs.existsSync(target);
    } catch (_) { exists = false; }

    if (!exists) {
      results.push({ id: t.id, label: t.label, path: target, exists: false, bytes: 0, files: 0 });
      if (onEvent) onEvent({ type: 'done', id: t.id, label: t.label, exists: false, bytes: 0, files: 0 });
      continue;
    }

    const r = await dirSize(target, (p) => {
      if (onEvent) onEvent({ type: 'progress', id: t.id, label: t.label, bytes: p.total, files: p.files, current: p.current });
    });

    results.push({
      id: t.id, label: t.label, path: target, exists: true,
      bytes: r.total, files: r.files, denied: r.denied
    });
    if (onEvent) onEvent({ type: 'done', id: t.id, label: t.label, exists: true, bytes: r.total, files: r.files, denied: r.denied });
  }

  return results;
}

module.exports = { getStatus, scanTargets, dirSize, fileSize, SCAN_TARGETS };
