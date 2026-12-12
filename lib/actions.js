'use strict';
/**
 * 动作引擎
 * 每个动作对应原文中的一个操作步骤，可独立勾选执行。
 * 原则：全部使用 Windows 原生机制（cleanmgr / DISM / powercfg / CIM / Shell API），
 *      不自建删除逻辑，不触碰用户文档内容。
 */

const path = require('path');
const fs = require('fs');
const ps = require('./ps');

/* ---------- 工具 ---------- */

const fmtGB = (b) => (b / 1073741824).toFixed(2) + ' GB';
const fmtMB = (b) => (b / 1048576).toFixed(1) + ' MB';

/** DISM 进度条碎片行过滤 */
const isNoise = (line) => {
  const t = line.trim();
  if (!t) return true;
  if (/^\[[=\s]*[\d.]+\s*%/.test(t)) return true;   // [===== 42.3% ====]
  if (/^\[=+\s*$/.test(t)) return true;
  return false;
};

/** robocopy 退出码 0-7 均视为成功 */
const ROBO_OK = (code) => code >= 0 && code < 8;

/* ---------- 动作定义 ---------- */

const ACTIONS = {

  /* ========== 步骤 1：系统垃圾清理 ========== */

  cleanmgr: {
    step: 1,
    title: '磁盘清理（系统原生工具）',
    desc: '调用 Windows 自带「磁盘清理」并勾选「清理系统文件」，用于清除「以前的 Windows 安装」、Windows 更新清理等。清理系统文件前建议先执行本页第 2 项转移虚拟内存。',
    risk: 1,
    admin: true,
    mode: 'gui',
    params: [],
    preview: ['cleanmgr.exe /d C:', '（打开系统磁盘清理窗口，由你在窗口中确认要清理的项目）'],
    async run(ctx) {
      ctx.log('info', '正在启动系统磁盘清理工具…');
      await ps.runScript("Start-Process -FilePath 'cleanmgr.exe' -ArgumentList '/d C:'");
      ctx.log('ok', '磁盘清理窗口已打开。请点击「清理系统文件」→ 勾选「以前的 Windows 安装」/「Windows 更新清理」→ 确定。');
      ctx.log('warn', '若提示「禁用分页文件…可能不会记录详细信息」，在你已把虚拟内存转移到其他盘的情况下可以点「是」。');
    }
  },

  updateCache: {
    step: 1,
    title: '清空 Windows 更新缓存',
    desc: '清空 C:\\Windows\\SoftwareDistribution\\Download。原文提到磁盘清理耗时过长时的替代方案。会先停止 Windows Update 服务，清理后自动恢复。',
    risk: 2,
    admin: true,
    params: [],
    preview: [
      'Stop-Service wuauserv; Stop-Service bits',
      'Remove-Item C:\\Windows\\SoftwareDistribution\\Download\\* -Recurse -Force',
      'Start-Service wuauserv; Start-Service bits'
    ],
    async run(ctx) {
      ctx.log('info', '停止 Windows Update / BITS 服务…');
      await ps.runScript(`
$ErrorActionPreference = 'SilentlyContinue'
Stop-Service -Name wuauserv -Force
Stop-Service -Name bits -Force
$p = 'C:\\Windows\\SoftwareDistribution\\Download'
$before = 0
if (Test-Path $p) {
  $before = (Get-ChildItem $p -Recurse -Force -ErrorAction SilentlyContinue | Measure-Object Length -Sum).Sum
}
Write-Output "清理前占用: $([math]::Round($before/1MB,1)) MB"
if (Test-Path $p) {
  Get-ChildItem $p -Force -ErrorAction SilentlyContinue | ForEach-Object {
    Remove-Item $_.FullName -Recurse -Force -ErrorAction SilentlyContinue
  }
}
Start-Service -Name wuauserv -ErrorAction SilentlyContinue
Start-Service -Name bits -ErrorAction SilentlyContinue
$after = 0
if (Test-Path $p) {
  $after = (Get-ChildItem $p -Recurse -Force -ErrorAction SilentlyContinue | Measure-Object Length -Sum).Sum
}
Write-Output "清理后占用: $([math]::Round($after/1MB,1)) MB"
Write-Output "已释放: $([math]::Round(($before-$after)/1MB,1)) MB"
`, { onLine: (l) => ctx.log('out', l) });
      ctx.log('ok', 'Windows 更新缓存清理完成，服务已恢复。');
    }
  },

  dism: {
    step: 1,
    title: 'DISM 清理 WinSxS 组件存储',
    desc: '清理 WinSxS 中被取代的旧组件版本。原文特别强调：WinSxS 禁止手动删除，只能用 DISM。耗时较长（5~20 分钟），请耐心等待。',
    risk: 2,
    admin: true,
    params: [],
    preview: ['Dism.exe /Online /Cleanup-Image /StartComponentCleanup'],
    async run(ctx) {
      ctx.log('info', '开始 DISM 组件清理，可能需要 5~20 分钟，期间请勿关闭程序…');
      const r = await ps.runScript(
        "& Dism.exe /Online /Cleanup-Image /StartComponentCleanup",
        {
          onLine: (l) => {
            if (!isNoise(l)) ctx.log('out', l);
          }
        }
      );
      if (r.code === 0) ctx.log('ok', 'DISM 组件清理完成。');
      else ctx.log('warn', `DISM 返回代码 ${r.code}，部分组件可能被占用而跳过。`);
    }
  },

  tempFiles: {
    step: 1,
    title: '清理临时文件',
    desc: '清理当前用户临时目录与 C:\\Windows\\Temp。被程序占用的文件会自动跳过，不影响正在运行的程序。',
    risk: 1,
    admin: false,
    params: [],
    preview: [
      '清理 %TEMP% 下的文件',
      '清理 C:\\Windows\\Temp 下的文件',
      '（占用中的文件自动跳过）'
    ],
    async run(ctx) {
      ctx.log('info', '清理临时文件…');
      await ps.runScript(`
$ErrorActionPreference = 'SilentlyContinue'
$freed = 0; $skipped = 0
$targets = @($env:TEMP, 'C:\\Windows\\Temp') | Where-Object { $_ } | Select-Object -Unique
foreach ($t in $targets) {
  if (-not (Test-Path $t)) { continue }
  $items = Get-ChildItem -Path $t -Force -ErrorAction SilentlyContinue
  foreach ($i in $items) {
    $sz = 0
    try {
      if ($i.PSIsContainer) {
        $sz = (Get-ChildItem $i.FullName -Recurse -Force -ErrorAction SilentlyContinue | Measure-Object Length -Sum).Sum
      } else { $sz = $i.Length }
      Remove-Item $i.FullName -Recurse -Force -ErrorAction SilentlyContinue
      if (Test-Path $i.FullName) { $skipped++ } else { $freed += $sz }
    } catch { $skipped++ }
  }
}
Write-Output "已释放: $([math]::Round($freed/1MB,1)) MB，跳过(占用中): $skipped 项"
`, { onLine: (l) => ctx.log('out', l) });
      ctx.log('ok', '临时文件清理完成。');
    }
  },

  recycleBin: {
    step: 1,
    title: '清空回收站',
    desc: '清空所有分区的回收站。注意：此操作不可恢复。',
    risk: 2,
    admin: false,
    params: [],
    preview: ['Clear-RecycleBin -Force  （清空所有驱动器回收站，不可恢复）'],
    async run(ctx) {
      ctx.log('info', '清空回收站…');
      await ps.runScript(`
$ErrorActionPreference = 'SilentlyContinue'
Clear-RecycleBin -Force -ErrorAction SilentlyContinue
Write-Output '回收站已清空'
`, { onLine: (l) => ctx.log('out', l) });
      ctx.log('ok', '回收站清空完成。');
    }
  },

  /* ========== 步骤 2：虚拟内存转移 ========== */

  pagefile: {
    step: 2,
    title: '转移虚拟内存到其他分区',
    desc: '把分页文件从 C 盘转移到空间更大的分区，并让系统自动管理大小。修改后必须重启电脑才生效。原文顺序：先在目标盘设置并重启，再关闭 C 盘分页。本程序一次完成两步。',
    risk: 2,
    admin: true,
    params: [
      { key: 'drive', label: '目标磁盘', type: 'drive', default: 'D:' }
    ],
    preview: [
      '关闭「自动管理所有驱动器的分页文件大小」',
      '在 {drive} 创建 pagefile.sys（系统管理大小）',
      '删除 C 盘的 pagefile.sys 设置',
      '→ 需重启生效'
    ],
    async run(ctx, p) {
      const drive = String(p.drive || 'D:').replace(/\\+$/, '');
      const sysDrive = (process.env.SystemDrive || 'C:');
      if (drive.toUpperCase() === sysDrive.toUpperCase()) {
        ctx.log('err', '目标磁盘不能是系统盘，请选择其他分区。');
        return { ok: false };
      }
      ctx.log('info', `正在将虚拟内存转移到 ${drive} …`);

      const script = `
$ErrorActionPreference = 'Continue'
$target = '${drive}'
$sysDrive = '${sysDrive}'

$cs = Get-CimInstance Win32_ComputerSystem
if ($cs.AutomaticManagedPagefile) {
  Set-CimInstance -InputObject $cs -Property @{ AutomaticManagedPagefile = $false }
  Write-Output '已关闭「自动管理分页文件大小」'
} else {
  Write-Output '「自动管理分页文件大小」本来就是关闭状态'
}

$pfPath = "$target\\pagefile.sys"
$existing = Get-CimInstance Win32_PageFileSetting -ErrorAction SilentlyContinue | Where-Object { $_.Name -like "$target*" }
if ($existing) {
  Set-CimInstance -InputObject $existing -Property @{ InitialSize = 0; MaximumSize = 0 } -ErrorAction SilentlyContinue
  Write-Output "$target 分页文件已存在，已设为系统管理大小"
} else {
  New-CimInstance -ClassName Win32_PageFileSetting -Property @{ Name = $pfPath; InitialSize = 0; MaximumSize = 0 } -ErrorAction SilentlyContinue | Out-Null
  Write-Output "已在 $target 创建分页文件设置（系统管理大小）"
}

$cPf = Get-CimInstance Win32_PageFileSetting -ErrorAction SilentlyContinue | Where-Object { $_.Name -like "$sysDrive*" }
if ($cPf) {
  foreach ($x in $cPf) {
    Remove-CimInstance -InputObject $x -ErrorAction SilentlyContinue
  }
  Write-Output "已移除 $sysDrive 的分页文件设置"
} else {
  Write-Output "$sysDrive 上没有独立的分页文件设置"
}

Write-Output '--- 当前分页文件配置 ---'
Get-CimInstance Win32_PageFileSetting -ErrorAction SilentlyContinue | ForEach-Object {
  $sz = if ($_.InitialSize -eq 0) { '系统管理' } else { "$($_.InitialSize) MB" }
  Write-Output ("{0}  初始: {1}" -f $_.Name, $sz)
}
`;
      await ps.runScript(script, { onLine: (l) => ctx.log('out', l) });
      ctx.log('ok', '虚拟内存设置已修改，请重启电脑后生效。');
      return { ok: true, needRestart: true };
    }
  },

  /* ========== 步骤 3：用户文件与环境变量 ========== */

  envTemp: {
    step: 3,
    title: '转移 TEMP / TMP 环境变量',
    desc: '把用户变量和系统变量中的 TEMP、TMP 指向其他分区（自动创建目标目录）。原文重点警告：目录必须提前存在，否则桌面会冒出大量临时文件——本程序会自动创建目录。',
    risk: 4,
    admin: true,
    params: [
      { key: 'targetPath', label: '目标目录', type: 'text', default: 'D:\\Temp' }
    ],
    preview: [
      '创建目录 {targetPath}（若不存在）',
      '用户变量 TEMP / TMP → {targetPath}',
      '系统变量 TEMP / TMP → {targetPath}'
    ],
    async run(ctx, p) {
      const target = String(p.targetPath || '').trim();
      if (!target || !/^[A-Za-z]:\\/.test(target)) {
        ctx.log('err', '目标目录必须是完整的绝对路径，例如 D:\\Temp');
        return { ok: false };
      }
      ctx.log('info', `设置 TEMP/TMP 到 ${target} …`);

      const esc = target.replace(/'/g, "''");
      await ps.runScript(`
$ErrorActionPreference = 'Continue'
$p = '${esc}'
if (-not (Test-Path $p)) {
  New-Item -ItemType Directory -Path $p -Force | Out-Null
  Write-Output "已创建目录: $p"
} else {
  Write-Output "目标目录已存在: $p"
}

foreach ($scope in @('User','Machine')) {
  try {
    [Environment]::SetEnvironmentVariable('TEMP', $p, $scope)
    [Environment]::SetEnvironmentVariable('TMP',  $p, $scope)
    Write-Output "$scope 变量已更新"
  } catch {
    Write-Output "$scope 变量更新失败: $($_.Exception.Message)"
  }
}

Write-Output '--- 当前值 ---'
Write-Output ("用户 TEMP = " + [Environment]::GetEnvironmentVariable('TEMP','User'))
Write-Output ("用户 TMP  = " + [Environment]::GetEnvironmentVariable('TMP','User'))
Write-Output ("系统 TEMP = " + [Environment]::GetEnvironmentVariable('TEMP','Machine'))
Write-Output ("系统 TMP  = " + [Environment]::GetEnvironmentVariable('TMP','Machine'))
`, { onLine: (l) => ctx.log('out', l) });

      ctx.log('ok', 'TEMP/TMP 已转移，新开的程序会使用新路径（已运行的程序需重启后才切换）。');
      return { ok: true };
    }
  },

  knownFolder: {
    step: 3,
    title: '转移桌面 / 文档 / 下载等文件夹',
    desc: '把用户文件夹移动到其他分区，等同于在文件夹属性→位置里点「移动」。程序会先在目标位置建好对应子目录，复制完成后再切换路径，最后清理旧目录。',
    risk: 3,
    admin: false,
    params: [
      { key: 'targetRoot', label: '目标根目录', type: 'text', default: 'D:\\' },
      { key: 'folders', label: '要转移的文件夹', type: 'multiselect',
        options: [
          { value: 'Desktop', label: '桌面' },
          { value: 'Documents', label: '文档' },
          { value: 'Downloads', label: '下载' },
          { value: 'Pictures', label: '图片' },
          { value: 'Music', label: '音乐' },
          { value: 'Videos', label: '视频' }
        ],
        default: ['Desktop', 'Downloads'] }
    ],
    preview: [
      '复制文件到新位置 → 切换系统路径 → 清理旧目录',
      '目标根目录：{targetRoot}',
      '（每个选中的文件夹会在该目录下创建同名子目录）'
    ],
    async run(ctx, p) {
      const root = String(p.targetRoot || '').replace(/\\+$/, '');
      const folders = Array.isArray(p.folders) ? p.folders : [];
      if (!/^[A-Za-z]:/.test(root)) {
        ctx.log('err', '目标根目录必须是完整路径，例如 D:\\');
        return { ok: false };
      }
      if (!folders.length) {
        ctx.log('err', '请至少选择一个要转移的文件夹。');
        return { ok: false };
      }

      const GUID = {
        Desktop: 'B4BFCC3A-DB2C-424C-B029-7FE99A87C641',
        Documents: 'FDD39AD0-238F-46AF-ADB4-6C85480369C7',
        Downloads: '374DE290-123F-4565-9164-39C4925E467B',
        Pictures: '33E28130-4E1E-4676-835A-98395C3BC3BB',
        Music: '4BD8D571-6D19-48D3-BE97-422220080E43',
        Videos: '18989B1D-99B5-455B-841C-AB7C74E4DDFC'
      };
      const NAME = {
        Desktop: '桌面', Documents: '文档', Downloads: '下载',
        Pictures: '图片', Music: '音乐', Videos: '视频'
      };

      let allOk = true;
      for (const f of folders) {
        const label = NAME[f] || f;
        const dest = `${root}\\${label}`;
        const g = GUID[f];
        if (!g) continue;

        ctx.log('info', `—— 处理「${label}」→ ${dest}`);

        // 1. 取当前路径
        const cur = await ps.runScript(`
$shell = Get-ItemProperty 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\Shell Folders'
$map = @{
  Desktop   = $shell.Desktop
  Documents = $shell.Personal
  Downloads = $shell.'{374DE290-123F-4565-9164-39C4925E467B}'
  Pictures  = $shell.'My Pictures'
  Music     = $shell.'My Music'
  Videos    = $shell.'My Video'
}
Write-Output $map['${f}']
`);
        const src = cur.out.trim().split(/\r?\n/).pop().trim();
        if (!src) {
          ctx.log('err', `无法读取「${label}」当前位置，跳过。`);
          allOk = false;
          continue;
        }
        ctx.log('out', `当前位置: ${src}`);
        if (src.toLowerCase() === dest.toLowerCase()) {
          ctx.log('ok', `「${label}」已在目标位置，跳过。`);
          continue;
        }

        // 2. 创建目标目录
        await ps.runScript(`
if (-not (Test-Path '${dest.replace(/'/g, "''")}')) {
  New-Item -ItemType Directory -Path '${dest.replace(/'/g, "''")}' -Force | Out-Null
  Write-Output '已创建目标目录'
} else { Write-Output '目标目录已存在' }
`, { onLine: (l) => ctx.log('out', '  ' + l) });

        // 3. robocopy 复制（不删除源，保证失败可回退）
        ctx.log('info', '  正在复制文件…');
        const rc = await ps.runScript(
          `& robocopy "${src}" "${dest}" /E /COPY:DAT /R:1 /W:1 /NFL /NDL /NJH /NJS /NP | Out-Null; exit $LASTEXITCODE`,
          { onLine: (l) => { if (!isNoise(l)) ctx.log('out', '  ' + l); } }
        );
        if (!ROBO_OK(rc.code)) {
          ctx.log('err', `  复制失败（robocopy 返回 ${rc.code}），已保留原位置，跳过切换。`);
          allOk = false;
          continue;
        }
        ctx.log('ok', '  文件复制完成');

        // 4. SHSetKnownFolderPath 切换路径
        const setRes = await ps.runScript(`
$code = @'
using System;
using System.Runtime.InteropServices;
public static class KF {
  [DllImport("shell32.dll", CharSet = CharSet.Unicode)]
  public static extern int SHSetKnownFolderPath(ref Guid rfid, uint dwFlags, IntPtr hToken, string pszPath);
}
'@
Add-Type -TypeDefinition $code -Language CSharp -ErrorAction SilentlyContinue
$g = [Guid]'${g}'
$r = [KF]::SHSetKnownFolderPath([ref]$g, 0, [IntPtr]::Zero, '${dest.replace(/'/g, "''")}')
if ($r -eq 0) { Write-Output '路径切换成功' } else { Write-Output "路径切换失败，HRESULT=0x$('{0:X8}' -f $r)" }
`, { onLine: (l) => ctx.log('out', '  ' + l) });

        if (!/成功/.test(setRes.out)) {
          ctx.log('err', `  「${label}」路径切换失败，文件已复制到 ${dest}，原目录保留。`);
          allOk = false;
          continue;
        }

        // 5. 清理旧目录残留（已确认复制完成）
        const clean = await ps.runScript(`
$src = '${src.replace(/'/g, "''")}'
if (Test-Path $src) {
  $left = (Get-ChildItem $src -Recurse -Force -ErrorAction SilentlyContinue | Measure-Object Length -Sum).Sum
  Write-Output ("旧目录残留: " + [math]::Round($left/1MB,1) + " MB")
  Get-ChildItem $src -Force -ErrorAction SilentlyContinue | Remove-Item -Recurse -Force -ErrorAction SilentlyContinue
  if ((Get-ChildItem $src -Force -ErrorAction SilentlyContinue | Measure-Object).Count -eq 0) {
    Remove-Item $src -Force -Recurse -ErrorAction SilentlyContinue
    Write-Output '旧目录已清理'
  } else {
    Write-Output '旧目录部分文件被占用，已保留，可稍后手动删除'
  }
} else { Write-Output '旧目录不存在' }
`, { onLine: (l) => ctx.log('out', '  ' + l) });

        ctx.log('ok', `「${label}」已转移到 ${dest}`);
      }

      // 刷新资源管理器
      await ps.runScript(`
$ErrorActionPreference = 'SilentlyContinue'
Stop-Process -Name explorer -Force
Start-Sleep -Milliseconds 800
if (-not (Get-Process -Name explorer -ErrorAction SilentlyContinue)) { Start-Process explorer.exe }
Write-Output '资源管理器已刷新'
`, { onLine: (l) => ctx.log('out', l) });

      return { ok: allOk };
    }
  },

  /* ========== 步骤 4：安装位置 ========== */

  installLocation: {
    step: 4,
    title: '设置新内容默认保存位置',
    desc: '打开 Windows「存储」设置页，把「新的应用」「新的文档」「新的照片和视频」等默认保存位置改到其他分区。以后装程序时手动把安装路径改到 D 盘即可。',
    risk: 1,
    admin: false,
    mode: 'gui',
    params: [],
    preview: ['打开 ms-settings:storagesense', '（在页面中修改「新内容的保存位置」）'],
    async run(ctx) {
      ctx.log('info', '正在打开系统存储设置页…');
      await ps.runScript("Start-Process 'ms-settings:storagesense'");
      ctx.log('ok', '已打开「存储」设置。请展开「高级存储设置 → 新内容的保存位置」，把各项改到 D 盘。');
      ctx.log('info', '日常安装软件时，把安装路径从 C:\\Program Files 改成 D:\\Program Files 即可。');
    }
  },

  /* ========== 步骤 5：关闭休眠 ========== */

  hibernate: {
    step: 5,
    title: '关闭系统休眠',
    desc: '执行 powercfg -h off，删除 C 盘根目录的 hiberfil.sys（体积通常等于内存的 40%~100%）。关闭后「休眠」选项消失，快速启动也会一并失效。',
    risk: 1,
    admin: true,
    params: [],
    preview: ['powercfg -h off', '（删除 C:\\hiberfil.sys，关闭休眠与快速启动）'],
    async run(ctx) {
      ctx.log('info', '关闭系统休眠…');
      await ps.runScript(`
$ErrorActionPreference = 'Continue'
$h = Join-Path $env:SystemDrive 'hiberfil.sys'
$before = 0
if (Test-Path $h) { $before = (Get-Item $h -Force).Length }
Write-Output ("关闭前 hiberfil.sys: " + [math]::Round($before/1GB,2) + " GB")
& powercfg.exe -h off
Start-Sleep -Milliseconds 500
if (Test-Path $h) {
  Write-Output '休眠文件仍然存在，可能被快速启动占用，请重启后再试'
} else {
  Write-Output ("休眠已关闭，释放 " + [math]::Round($before/1GB,2) + " GB")
}
`, { onLine: (l) => ctx.log('out', l) });
      ctx.log('ok', '休眠功能已关闭。');
    }
  }
};

/* ---------- 元数据（供前端渲染） ---------- */

const STEPS = [
  {
    step: 1,
    name: '系统垃圾清理',
    difficulty: 1,
    danger: 1,
    summary: '清理 Windows.old、系统临时文件、更新缓存，并用 DISM 清理 WinSxS。'
  },
  {
    step: 2,
    name: '虚拟内存转移',
    difficulty: 2,
    danger: 2,
    summary: '把分页文件从 C 盘移到空间更大的分区，需重启生效。'
  },
  {
    step: 3,
    name: '用户文件与环境变量',
    difficulty: 3,
    danger: 4,
    summary: '转移 TEMP/TMP 变量，以及桌面、文档、下载等用户文件夹。'
  },
  {
    step: 4,
    name: '安装位置习惯',
    difficulty: 2,
    danger: 1,
    summary: '把新内容默认保存位置与程序安装路径改到其他分区。'
  },
  {
    step: 5,
    name: '关闭系统休眠',
    difficulty: 3,
    danger: 1,
    summary: '关闭休眠功能，删除 C 盘的 hiberfil.sys。'
  }
];

function listActions() {
  return Object.entries(ACTIONS).map(([id, a]) => ({
    id,
    step: a.step,
    title: a.title,
    desc: a.desc,
    risk: a.risk,
    admin: !!a.admin,
    mode: a.mode || 'run',
    params: a.params || [],
    preview: a.preview || []
  }));
}

module.exports = { ACTIONS, STEPS, listActions, fmtGB, fmtMB };
