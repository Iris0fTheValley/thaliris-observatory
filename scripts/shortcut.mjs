#!/usr/bin/env node
// npm run shortcut: create "Thaliris Observatory.lnk" on the user's real Desktop, pointing at Observatory.cmd.
// Never overwrites an existing shortcut that points elsewhere (reports and skips). Windows only.
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

if (process.platform !== 'win32') {
  console.error('shortcut: only supported on Windows.');
  process.exit(1);
}
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const target = path.join(root, 'Observatory.cmd');
const icon = path.join(root, 'assets', 'observatory.ico');

// Paths go through the environment so quoting/non-ASCII characters never touch the PowerShell source.
const script = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$desk = [Environment]::GetFolderPath('Desktop')
$lnk = Join-Path $desk 'Thaliris Observatory.lnk'
$sh = New-Object -ComObject WScript.Shell
if (Test-Path -LiteralPath $lnk) {
  $e = $sh.CreateShortcut($lnk)
  if ($e.TargetPath -ieq $env:OBS_TARGET) { Write-Output ('SAME|' + $lnk); exit 0 }
  Write-Output ('DIFFERENT|' + $lnk + '|' + $e.TargetPath); exit 3
}
$s = $sh.CreateShortcut($lnk)
$s.TargetPath = $env:OBS_TARGET
$s.WorkingDirectory = $env:OBS_WD
$s.Description = 'Thaliris Observatory'
$s.WindowStyle = 1
if (Test-Path -LiteralPath $env:OBS_ICON) { $s.IconLocation = $env:OBS_ICON + ',0' }
$s.Save()
Write-Output ('CREATED|' + $lnk)
`;
const r = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], {
  encoding: 'utf8',
  env: { ...process.env, OBS_TARGET: target, OBS_WD: root, OBS_ICON: icon },
});
const out = (r.stdout ?? '').trim();
const [state, lnk, other] = out.split('|');
if (r.status === 0 && state === 'CREATED') console.log(`已创建桌面快捷方式：${lnk}\n  目标：${target}\n  起始位置：${root}`);
else if (r.status === 0 && state === 'SAME') console.log(`桌面快捷方式已存在且指向本仓库，未改动：${lnk}`);
else if (r.status === 3) {
  console.error(`桌面上已有同名快捷方式但指向别处，已跳过（未覆盖）：${lnk}\n  现有目标：${other}\n  本仓库目标：${target}`);
  process.exit(3);
} else {
  console.error(`创建快捷方式失败（exit ${r.status}）：${(r.stderr || out).trim()}`);
  process.exit(1);
}
