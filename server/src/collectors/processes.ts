// Live process detection (read-only). Windows: one Get-CimInstance query for claude*/codex* processes.
import { execFile } from 'node:child_process';

export interface ProcInfo {
  pid: number;
  ppid?: number;
  name: string;
  /** Windows FILETIME (100ns since 1601) of process creation, as a decimal string */
  startFiletime?: string;
}

export interface ProcSnapshot {
  at: number;
  ok: boolean;
  procs: Map<number, ProcInfo>;
  error?: string;
}

const PS_SCRIPT =
  "$ErrorActionPreference='Stop'; " +
  "Get-CimInstance Win32_Process -Filter \"Name like 'claude%' or Name like 'codex%' or Name like 'ChatGPT%' or Name like 'antigravity%' or Name like 'language[_]server%'\" | " +
  "ForEach-Object { [pscustomobject]@{ pid=$_.ProcessId; ppid=$_.ParentProcessId; name=$_.Name; start=[string]$_.CreationDate.ToFileTimeUtc() } } | " +
  'ConvertTo-Json -Compress';

export function snapshotProcesses(timeoutMs = 15000, signal?: AbortSignal): Promise<ProcSnapshot> {
  if (process.platform !== 'win32') return Promise.resolve({ at: Date.now(), ok: false, procs: new Map(), error: 'process snapshot only implemented on Windows; using pid liveness' });
  return new Promise((resolve) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', PS_SCRIPT],
      { timeout: timeoutMs, signal, windowsHide: true, maxBuffer: 4 * 1024 * 1024 },
      (err, stdout) => {
        const procs = new Map<number, ProcInfo>();
        if (err) return resolve({ at: Date.now(), ok: false, procs, error: String(err.message ?? err).slice(0, 200) });
        try {
          const txt = stdout.trim();
          if (txt) {
            const j = JSON.parse(txt);
            for (const p of Array.isArray(j) ? j : [j]) {
              procs.set(Number(p.pid), { pid: Number(p.pid), ppid: Number(p.ppid), name: String(p.name), startFiletime: p.start ? String(p.start) : undefined });
            }
          }
          resolve({ at: Date.now(), ok: true, procs });
        } catch (e: any) {
          resolve({ at: Date.now(), ok: false, procs, error: String(e?.message ?? e) });
        }
      },
    );
  });
}

export function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e: any) {
    return e?.code === 'EPERM';
  }
}

/** Is `pid` alive and (when known) the same process that registered `procStart` (PID-reuse check)? */
export function claudePidMatches(snap: ProcSnapshot | undefined, pid: number, procStart?: string): boolean {
  if (snap?.ok) {
    const p = snap.procs.get(pid);
    if (!p) return false;
    if (procStart && p.startFiletime && /^\d+$/.test(procStart)) {
      const diff = Math.abs(Number(BigInt(p.startFiletime) - BigInt(procStart)));
      return diff < 50_000_000; // 5 s tolerance in 100ns units
    }
    return true;
  }
  return pidAlive(pid);
}

export function codexProcessRunning(snap: ProcSnapshot | undefined): boolean | undefined {
  if (!snap?.ok) return undefined;
  for (const p of snap.procs.values()) if (/^codex/i.test(p.name)) return true;
  return false;
}

export function antigravityProcessRunning(snap: ProcSnapshot | undefined): boolean | undefined {
  if (!snap?.ok) return undefined;
  return Array.from(snap.procs.values()).some(p => /^(?:antigravity|language_server)/i.test(p.name));
}
