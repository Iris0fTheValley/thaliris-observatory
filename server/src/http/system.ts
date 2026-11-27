import fs from 'node:fs';
import type { Overview, OverviewSidecarStatus, OverviewSystemStatus } from '../../../shared/api.ts';
import { antigravityProcessRunning, codexProcessRunning } from '../collectors/processes.ts';
import type { Config } from '../config.ts';
import type { Indexer } from '../index/indexer.ts';
import type { WishBridge } from '../wish/bridge.ts';
import { reworkCount, sentinelState } from '../wish/loop.ts';
import { classifyRelayFailure } from '../wish/relay.ts';
import { trustedLoopback } from '../wish/wake.ts';

/** Cached, background-only health probe. Resolve only the numeric loopback origin and never read response data. */
export function sidecarProbe(config: Config) {
  let endpoint: string | undefined;
  let probeAt = -Infinity;
  let pending = false;
  let cached: OverviewSidecarStatus = { configured: false, ok: false, checkedAt: new Date().toISOString() };
  return () => {
    const legacy = config.wish_loop?.wake?.targets?.antigravity;
    const raw = process.env.WISH_RELAY_ANTIGRAVITY_URL ?? config.wish_relay?.antigravity_url
      ?? (legacy?.mode === 'webhook' ? legacy.url : 'http://127.0.0.1:8123/wish');
    if (raw !== endpoint) {
      endpoint = raw;
      probeAt = -Infinity;
      cached = { configured: !!raw, ok: false, checkedAt: new Date().toISOString() };
    }
    if (!raw || pending || Date.now() - probeAt < 5000) return cached;
    probeAt = Date.now();
    let url: string;
    try { url = new URL('/health', trustedLoopback(raw).origin).href; }
    catch { return cached = { configured: true, ok: false, error: 'sidecar_url_invalid', checkedAt: new Date().toISOString() }; }
    cached = { ...cached, url };
    pending = true;
    const start = Date.now();
    void (async () => {
      let update: Pick<OverviewSidecarStatus, 'ok' | 'statusCode' | 'error'>;
      try {
        const result = await fetch(url, { signal: AbortSignal.timeout(1500), redirect: 'error' });
        void result.body?.cancel().catch(() => undefined);
        update = { ok: result.ok, statusCode: result.status, ...(!result.ok && { error: 'sidecar_http_error' }) };
      } catch {
        update = { ok: false, error: 'sidecar_unreachable' };
      } finally { pending = false; }
      if (endpoint === raw) cached = { configured: true, url, latencyMs: Date.now() - start, checkedAt: new Date().toISOString(), ...update };
    })();
    return cached;
  };
}

export function systemStatus(ix: Indexer, wish: WishBridge, overview: Overview, sidecar: OverviewSidecarStatus,
  backend: OverviewSystemStatus['backend']): OverviewSystemStatus {
  const collectors = ix.collectorStatus();
  const harness = (name: keyof OverviewSystemStatus['harnesses'], home: string, running?: boolean) => {
    const liveSessions = overview.live.filter(s => s.harness === name && s.status === 'live').length;
    const windows = overview.quota.filter(w => w.harness === name && !w.stale);
    const native = windows.flatMap(w => w.usedPercent.provenance === 'native' && w.usedPercent.value !== null ? [w.usedPercent.value] : []);
    const quotaStatus = native.some(pct => pct >= 100)
      ? 'rate_limited' as const : native.length ? 'ok' as const : 'unknown' as const;
    const installed = !!running || fs.existsSync(home);
    return { installed, running: running ?? null, liveSessions, quotaStatus, ok: installed && !!collectors.find(c => c.source === name)?.ok,
      ...(name === 'antigravity' && { note: windows[0]?.usedPercent.note }) };
  };
  const procs = ix.procs?.ok ? ix.procs.procs : undefined;
  const config = ix.rt.config;
  const bindings = Object.values(wish.bindings);
  let runningTurns = 0;
  let circuitOpenCount = 0;
  let sentinel = sentinelState();
  const stageByThread = new Map<string, string>();
  for (const task of overview.thaliris) {
    if (task.harness === 'codex' && task.controllerSessionId && !stageByThread.has(task.controllerSessionId)) {
      stageByThread.set(task.controllerSessionId, task.milestone ?? task.status);
    }
  }
  const rows = bindings.map(b => {
    const status = b.runId ? wish.runs.get(b.runId)?.status ?? 'unknown' : 'idle';
    runningTurns += [b, ...b.audits].filter(t => {
      const run = t.runId ? wish.runs.get(t.runId) : undefined;
      return run?.status === 'running' || run?.status === 'starting';
    }).length;
    const circuitOpen = !!b.loop?.circuit_open;
    if (circuitOpen) circuitOpenCount++;
    const observed = sentinelState(b.loop);
    if ((observed.last_at ?? '') > (sentinel.last_at ?? '')) sentinel = observed;
    const relay = wish.relay.latest(b);
    const failure = relay?.sender === 'relay' && relay.final && (relay.status === 'failed' || relay.status === 'unknown')
      ? relay : undefined;
    return {
      workspace: b.workspace, session: b.session, status, taskStage: stageByThread.get(b.threadId) ?? null,
      loopEnabled: wish.loop.enabled, circuitOpen, reworkCount: reworkCount(b.loop), wakeCount: b.loop?.wake_count ?? 0,
      sentinelStatus: observed.status, lastAuditVerdict: b.audits.findLast(t => t.auditSnapshot?.result)?.auditSnapshot?.result?.verdict ?? null,
      ...(failure && { relayFailed: true, relayError: classifyRelayFailure({ status: failure.status as 'failed' | 'unknown',
        reason: failure.terminal_code ?? failure.reason ?? '', http_status: failure.http_status }) }),
    };
  });
  return {
    backend, sidecar,
    harnesses: {
      claude: harness('claude', config.claudeHome, procs && Array.from(procs.values()).some(p => /^claude/i.test(p.name))),
      codex: harness('codex', config.codexHome, codexProcessRunning(ix.procs)),
      antigravity: harness('antigravity', config.antigravityHome, antigravityProcessRunning(ix.procs)),
    },
    loop: { enabled: wish.loop.enabled, activeBindings: bindings.length, runningTurns, circuitOpenCount,
      sentinel: { ...sentinel, last_reason: sentinel.last_code ? sentinel.last_reason?.slice(0, 160) : undefined },
      bindings: rows.slice(0, 100) },
  };
}
