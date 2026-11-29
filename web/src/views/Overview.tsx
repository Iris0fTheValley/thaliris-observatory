import { useRef, useState } from 'react';
import { Link } from 'wouter';
import { sessionHref } from '../components/domain.tsx';
import { IconAlert } from '../components/icons.tsx';
import { Shell } from '../components/Shell.tsx';
import { HarnessTag } from '../components/ui.tsx';
import type { Health, Overview } from '../lib/api.ts';
import { queryClient, resetWishCircuit, unlockRetryRelay, useHealth, useOverview, useWorkbench } from '../lib/api.ts';
import { ago, baseName, duration, int, readableTitle } from '../lib/format.ts';
import { withReturnContext } from '../lib/returnContext.ts';
import { attentionLabels, copy, interventionStatus, issueSummary, serviceStatus } from '../lib/statusModel.ts';
import type { Status } from '../lib/statusModel.ts';
import { useNow } from '../lib/store.ts';
import { harnesses, liveRows, loopStatus, names, nativeQuota, overviewAlerts, sentinelStatus, taskStage } from './overviewModel.ts';
import type { OverviewAlert } from './overviewModel.ts';
import './Overview.css';

const labels = { ...attentionLabels, sentinel_error: '哨兵异常' };
const alertKey = (a: OverviewAlert) => JSON.stringify([a.type, a.workspace, a.session, a.threadId, a.eventId]);

function Attention({ alerts, situation, service, readError }: { alerts: OverviewAlert[]; situation: string; service: Status; readError: boolean }) {
  const active = useRef(new Set<string>());
  const [pending, setPending] = useState(new Set<string>());
  const [message, setMessage] = useState<{ text: string; error?: boolean }>();
  async function act(alert: OverviewAlert) {
    const key = alertKey(alert);
    if (active.current.has(key)) return;
    active.current.add(key);
    setPending(new Set(active.current));
    setMessage(undefined);
    const target = { workspace: alert.workspace, session: alert.session };
    try {
      if (alert.type === 'relay_failed' && alert.eventId) {
        const result = await unlockRetryRelay({ ...target, eventId: alert.eventId });
        if (result.status === 'unlocked') setMessage({ text: result.cleared ? '已解锁，原唤醒投递状态仍未知' : '没有匹配的锁，原唤醒投递状态仍未知' });
      } else if (alert.type === 'circuit_open') await resetWishCircuit(target);
      void queryClient.invalidateQueries({ queryKey: ['overview'] });
    } catch {
      setMessage({ text: alert.type === 'relay_failed' ? '解锁重试失败' : '重置熔断失败', error: true });
    } finally {
      active.current.delete(key);
      setPending(new Set(active.current));
    }
  }
  return <section className="ov-attention" aria-label="当前态势" aria-live="polite">
    <div className="ov-situation"><span><Dot state={service.dot} /><strong>{service.label}</strong></span>
      <span>{situation}</span>
    </div>
    {readError && <p className="ov-error" role="alert">{copy.serviceError}</p>}
    {alerts.length > 0 && <div className="ov-alerts">
      <ul>
        {alerts.map((a, i) => {
          const key = alertKey(a);
          const serious = a.type === 'relay_failed' || a.type === 'sentinel_error' || a.type === 'audit_failed';
          return <li className={serious ? 'ov-serious' : ''} key={`${key}:${i}`}>
            <div className="ov-alert-label"><IconAlert /><strong>{labels[a.type]}</strong></div>
            {a.workspace && <span>{baseName(a.workspace)} / {a.session}</span>}
            {a.reason && <span>{a.reason}</span>}
            {a.type === 'audit_failed' && a.runId && <Link href={withReturnContext('/runs/' + encodeURIComponent(a.runId), 'overview')}>查看验收记录</Link>}
            {a.type === 'relay_failed' && a.eventId && <button type="button" className="btn ghost sm" aria-label="解锁并重试"
              disabled={pending.has(key)} onClick={() => void act(a)}>{pending.has(key) ? '正在解锁重试…' : '解锁并重试'}</button>}
            {a.type === 'circuit_open' && <button type="button" className="btn ghost sm" aria-label="重置熔断"
              disabled={pending.has(key)} onClick={() => void act(a)}>重置熔断</button>}
          </li>;
        })}
      </ul>
      <Link href="/workbench">前往工作台</Link>
    </div>}
    {message && <p className={message.error ? 'ov-error' : undefined} role={message.error ? 'alert' : 'status'}>{message.text}</p>}
  </section>;
}

function Dot({ state, pulse }: { state: Status['dot']; pulse?: boolean }) {
  return <i className={`sdot ${state}${pulse ? ' pulse' : ''}`} aria-hidden="true" />;
}

function Metric({ name, label, dot, note, href }: { name: string; label: string | number; dot?: Status['dot']; note?: string; href?: string }) {
  return <div className="ov-metric">
    <h2>{name}</h2>
    <strong>{dot && <Dot state={dot} />}{href ? <Link href={withReturnContext(href, 'overview')}>{label}</Link> : label}</strong>
    {note && <p>{note}</p>}
  </div>;
}

function ActiveSessions({ rows, ready, error, now }: { rows: ReturnType<typeof liveRows>['rows']; ready: boolean; error: boolean; now: number }) {
  return <section className="ov-panel" aria-labelledby="ov-live-heading">
    <header className="ov-panel-head">
      <h2 id="ov-live-heading">正在运行的会话</h2>
      <nav aria-label="会话快捷入口"><Link href="/sessions">查看全部会话</Link><Link href="/workbench">打开工作台</Link></nav>
    </header>
    {rows.length ? <ul className="ov-session-list">
      {rows.map(row => <li key={`${row.harness}:${row.runId ?? row.id}`}>
        <Link className="ov-session-card" href={withReturnContext(row.runId ? `/runs/${encodeURIComponent(row.runId)}` : sessionHref(row), 'overview')}>
          <strong><Dot state="live" pulse /><span className="ellipsis" title={row.title}>{readableTitle(row.title, row.project ? baseName(row.project) : row.id.slice(0, 8))}</span></strong>
          <div className="ov-session-meta"><HarnessTag h={row.harness} />{row.model && <span>{row.model}</span>}
            {row.project && <span title={row.project}>{baseName(row.project)}</span>}
          </div>
          <div className="ov-session-meta">
            <time dateTime={row.at}>{ago(row.at, now)}</time><span>{row.source}</span>
          </div>
        </Link>
      </li>)}
    </ul> : <div className="ov-empty" role="status">
      <strong>{error ? copy.sessionsError : ready ? copy.noRunning : copy.loading}</strong>
    </div>}
  </section>;
}

function Service({ name, label, dot, note, limited }: Status & { name: string; limited?: boolean }) {
  return <li className="ov-service">
    <div><strong><Dot state={dot} />{name}</strong><span data-state={dot}>{label}</span></div>
    <p>{limited && <b className="ov-error">触发限流 · </b>}{note}</p>
  </li>;
}

function Services({ overview, health, offline, pending, now }: { overview?: Overview; health?: Health; offline: boolean; pending: boolean; now: number }) {
  const system = overview?.system;
  const backend = system?.backend;
  const backendOnline = backend?.ok ?? !!health;
  const port = backend?.port;
  const uptime = backend?.uptimeSec !== undefined ? backend.uptimeSec * 1000 : now - Date.parse(health?.startedAt ?? '');
  const backendNote = backendOnline
    ? [port === undefined ? copy.portUnknown : `端口 ${port}`, Number.isFinite(uptime) && `运行 ${duration(uptime)}`, backend && (backend.managedByElectron ? 'Electron 托管' : '独立运行')].filter(Boolean).join(' · ')
    : offline ? '等待本地服务重新连接' : pending ? copy.serviceLoading : copy.portUnknown;
  const sidecar = system?.sidecar;
  const sidecarStatus: Status = !sidecar ? { label: copy.unknown, dot: 'unknown', note: '尚无健康探测数据' }
    : !sidecar.configured ? { label: '未配置', dot: 'ended', note: '请前往配置中心查看 Sidecar 地址' }
    : sidecar.ok ? { label: '在线', dot: 'live', note: sidecar.latencyMs === undefined ? '延迟未知' : `${sidecar.latencyMs} ms` }
    : sidecar.error || sidecar.statusCode ? { label: '离线', dot: 'err', note: sidecar.statusCode ? `HTTP ${sidecar.statusCode}` : '健康检查失败' }
    : { label: copy.unknown, dot: 'unknown', note: '等待健康探测' };
  const agRequests = overview?.totals?.antigravity?.requests;
  return <section className="ov-panel" aria-labelledby="ov-service-heading">
    <header className="ov-panel-head">
      <h2 id="ov-service-heading">必要服务状态</h2>
      <nav aria-label="服务快捷入口"><Link href="/health">详细健康</Link><Link href="/quota">额度详情</Link></nav>
    </header>
    <ul className="ov-service-list">
      <Service name="Observatory 后端" label={backendOnline ? '在线' : offline || backend ? '离线' : copy.unknown}
        dot={backendOnline ? 'live' : offline || backend ? 'err' : 'unknown'} note={backendNote} />
      <Service name="Antigravity Sidecar" {...sidecarStatus} />
      {(['codex', 'claude', 'antigravity'] as const).map(harness => {
        const data = system?.harnesses[harness];
        const ag = harness === 'antigravity';
        const observedOnline = data?.running === true || (ag && !!data?.ok);
        const state = observedOnline ? 'live' : data?.running === false ? 'ended' : 'unknown';
        const quota = nativeQuota(overview?.quota ?? [], harness, now);
        const note = ag && Number.isFinite(agRequests) ? `${quota} · 近 5h 活动请求 ${int(agRequests)}` : quota;
        return <Service key={harness} name={names[harness]} label={observedOnline ? ag ? '在线' : '运行中' : state === 'ended' ? '未运行' : copy.unknown}
          dot={state} note={note} limited={ag && data?.quotaStatus === 'rate_limited'} />;
      })}
    </ul>
  </section>;
}

export function OverviewView() {
  const overview = useOverview('5h');
  const workbench = useWorkbench();
  const health = useHealth();
  const now = useNow(15_000);
  const data = overview.isError ? undefined : overview.data;
  const wb = workbench.isError ? undefined : workbench.data;
  const { rows, total, counts } = liveRows(data);
  const loop = data?.system?.loop;
  const observedHealth = health.isError ? undefined : health.data;
  const offline = health.isError && health.error instanceof TypeError;
  const servicePending = health.isPending || overview.isPending;
  const service = serviceStatus(data?.system, observedHealth, offline, servicePending);
  const situation = issueSummary(wb) || (workbench.isError ? copy.workbenchError : workbench.isPending ? copy.workbenchLoading :
    interventionStatus(wb?.attention).label);
  return <Shell title="总览">
    <div className="ov-page">
      <Attention alerts={overviewAlerts(wb, loop)} situation={situation} service={service} readError={health.isError || overview.isError} />
      <section className="ov-metrics" aria-label="核心态势">
        <Metric name="运行中会话" label={data ? total : overview.isPending ? copy.loading : copy.unknown}
          note={data && harnesses.map(h => `${names[h]} ${counts[h]}`).join(' · ')} />
        <Metric name="哨兵状态" {...sentinelStatus(loop?.sentinel, now)} />
        <Metric name="任务阶段" {...taskStage(data, wb)} />
        <Metric name="任务循环状态" {...loopStatus(loop, wb)} />
      </section>
      <div className="ov-columns">
        <ActiveSessions rows={rows} ready={!!data} error={overview.isError} now={now} />
        <Services overview={data} health={observedHealth} offline={offline} pending={servicePending} now={now} />
      </div>
    </div>
  </Shell>;
}
