#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const options = process.argv.slice(2);
const destinations = options.filter(arg => ['--desktop', '--all', '--start-menu'].includes(arg));
if (options.some(arg => !['--desktop', '--all', '--start-menu', '--force'].includes(arg)) ||
    new Set(destinations).size > 1) {
  console.error('用法：node scripts/shortcut.mjs [--start-menu | --desktop | --all] [--force]');
  process.exit(2);
}
if (process.platform !== 'win32') {
  console.error('创建 .lnk 快捷方式需要 Windows。');
  process.exit(1);
}

const repo = path.resolve(root);
const electron = path.join(repo, 'node_modules', 'electron', 'dist', 'electron.exe');
const fallback = path.join(repo, 'scripts', 'observatory-hidden.vbs');
const native = fs.existsSync(electron);
const target = native ? electron : path.join(process.env.SystemRoot, 'System32', 'wscript.exe');
const args = native ? '.' : `"${fallback}"`;
if (!native) console.warn('缺少 electron.exe，将通过隐藏式 WScript 启动本地浏览器入口。');

// Pass paths and arguments as environment data, including when the checkout contains spaces or apostrophes.
const script = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
$sh = New-Object -ComObject WScript.Shell
$dirs = @()
if ($env:OBS_DEST -ne '--desktop') { $dirs += Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs' }
if ($env:OBS_DEST -in '--desktop','--all') { $dirs += [Environment]::GetFolderPath('DesktopDirectory') }
$rc = 0
foreach ($dir in $dirs) {
  if (-not $dir) { throw 'Windows shortcut folder unavailable' }
  [IO.Directory]::CreateDirectory($dir) | Out-Null
  $link = Join-Path $dir 'Thaliris Observatory.lnk'
  $exists = Test-Path -LiteralPath $link
  $s = $sh.CreateShortcut($link)
  if ($exists) {
    $owned = ($s.TargetPath -ieq $env:OBS_LEGACY) -or
      ($s.TargetPath -ieq $env:OBS_ELECTRON -and $s.Arguments -eq '.' -and $s.WorkingDirectory -ieq $env:OBS_WD) -or
      ($s.TargetPath -ieq $env:OBS_WSCRIPT -and $s.Arguments -ieq $env:OBS_FALLBACK_ARGS)
    if (-not $owned -and $env:OBS_FORCE -ne '1') {
      Write-Output ('SKIPPED|' + $link + '|' + $s.TargetPath)
      $rc = 3
      continue
    }
    $same = $s.TargetPath -ieq $env:OBS_TARGET -and $s.Arguments -ceq $env:OBS_ARGS -and
      $s.WorkingDirectory -ieq $env:OBS_WD -and $s.IconLocation -ieq $env:OBS_ICON -and
      $s.Description -eq 'Thaliris Observatory' -and $s.WindowStyle -eq 1
    if ($same) { Write-Output ('SAME|' + $link); continue }
  }
  $s.TargetPath = $env:OBS_TARGET
  $s.Arguments = $env:OBS_ARGS
  $s.WorkingDirectory = $env:OBS_WD
  $s.Description = 'Thaliris Observatory'
  $s.WindowStyle = 1
  $s.IconLocation = $env:OBS_ICON
  $s.Save()
  if ($exists) { Write-Output ('UPDATED|' + $link) } else { Write-Output ('CREATED|' + $link) }
}
exit $rc
`;
const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
  windowsHide: true, encoding: 'utf8', env: {
    ...process.env, OBS_DEST: destinations[0] || '--start-menu', OBS_FORCE: options.includes('--force') ? '1' : '0',
    OBS_TARGET: target, OBS_ARGS: args, OBS_WD: repo, OBS_ICON: path.join(repo, 'assets', 'observatory.ico') + ',0',
    OBS_ELECTRON: electron, OBS_WSCRIPT: path.join(process.env.SystemRoot, 'System32', 'wscript.exe'),
    OBS_LEGACY: path.join(repo, 'Observatory.cmd'), OBS_FALLBACK_ARGS: `"${fallback}"`,
  },
});
const messages = { CREATED: '已创建', UPDATED: '已更新', SAME: '已一致', SKIPPED: '已跳过指向其他目标的快捷方式' };
for (const row of (result.stdout || '').trim().split(/\r?\n/).filter(Boolean)) {
  const [state, link, other] = row.split('|');
  console.log(`${messages[state] || state}：${link}${other ? `（现有目标：${other}）` : ''}`);
}
if (result.error || result.stderr?.trim()) console.error(result.error?.message || result.stderr.trim());
process.exitCode = result.status ?? 1;
