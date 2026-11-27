import { useRef, useState } from 'react';
import { Link } from 'wouter';
import { sessionHref } from '../components/domain.tsx';
import { IconAlert } from '../components/icons.tsx';
import { Shell } from '../components/Shell.tsx';
import { HarnessTag } from '../components/ui.tsx';
import { attentionLabels } from '../components/workbenchModel.ts';
import type { Health, Overview } from '../lib/api.ts';
import { queryClient, resetWishCircuit, unlockRetryRelay, useConfigCenter, useHealth, useOverview, useWorkbench } from '../lib/api.ts';
import { ago, baseName, duration, int } from '../lib/format.ts';
import { useNow } from '../lib/store.ts';
import { harnesses, liveRows, loopStatus, names, nativeQuota, overviewAlerts, sentinelStatus, taskStage } from './overviewModel.ts';
import type { OverviewAlert, Status } from './overviewModel.ts';
import './Overview.css';

const labels = { ...attentionLabels, sentinel_error: '哨兵异常' };
const alertKey = (a: OverviewAlert) => JSON.stringify([a.type, a.workspace, a.session, a.threadId, a.eventId]);

function Attention({ alerts, known, error }: { alerts: OverviewAlert[]; known: boolean; error: boolean }) {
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
  return <section className="ov-attention" aria-label="异常告警" aria-live="polite">
    {alerts.length ? <div className="ov-alerts">
      <ul>
        {alerts.map((a, i) => {
          const key = alertKey(a);
          const serious = a.type === 'relay_failed' || a.type === 'sentinel_error';
          return <li className={serious ? 'ov-serious' : ''} key={`${key}:${i}`}>
            <div className="ov-alert-label"><IconAlert /><strong>{labels[a.type]}</strong></div>
            {a.workspace && <span>{baseName(a.workspace)} / {a.session}</span>}
            {a.reason && <span>{a.reason}</span>}
            {a.type === 'relay_failed' && <button type="button" className="btn ghost sm" aria-label="解锁并重试"
              disabled={!a.eventId || pending.has(key)} onClick={() => void act(a)}>{pending.has(key) ? '正在解锁重试…' : '解锁并重试'}</button>}
            {a.type === 'circuit_open' && <button type="button" className="btn ghost sm" aria-label="重置熔断"
              disabled={pending.has(key)} onClick={() => void act(a)}>重置熔断</button>}
          </li>;
        })}
      </ul>
      <Link href="/workbench">前往工作台</Link>
    </div> : <div className="ov-quiet"><Dot state={error ? 'err' : known ? 'live' : 'unknown'} />
      {error ? '异常状态暂不可用' : known ? '系统运行正常 · 当前无待介入异常' : '正在读取异常状态…'}</div>}
    {message && <p className={message.error ? 'ov-error' : undefined} role={message.error ? 'alert' : 'status'}>{message.text}</p>}
  </section>;
}

function Dot({ state, pulse }: { state: Status['dot']; pulse?: boolean }) {
  return <i className={`sdot ${state}${pulse ? ' pulse' : ''}`} aria-hidden="true" />;
}

function Metric({ name, label, dot, note }: { name: string; label: string | number; dot?: Status['dot']; note?: string }) {
  return <div className="ov-metric">
    <h2>{name}</h2>
    <strong>{dot && <Dot state={dot} />}{label}</strong>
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
        <Link className="ov-session-card" href={row.runId ? `/runs/${encodeURIComponent(row.runId)}` : sessionHref(row)}>
          <strong><Dot state="live" pulse />{row.title?.trim() || (row.project ? baseName(row.project) : row.id.slice(0, 8))}</strong>
          <div className="ov-session-meta"><HarnessTag h={row.harness} />{row.model && <span>{row.model}</span>}
            {row.project && <span title={row.project}>{baseName(row.project)}</span>}
          </div>
          <div className="ov-session-meta">
            <time dateTime={row.at}>{ago(row.at, now)}</time><span>{row.source}</span>
          </div>
        </Link>
      </li>)}
    </ul> : <div className="ov-empty" role="status">
      <strong>{error ? '会话状态暂不可用' : ready ? '当前没有正在运行的会话' : '正在读取会话状态…'}</strong>
      {ready && <p>当 Claude、Codex 或 Antigravity 启动新会话时，将在此实时显示。</p>}
    </div>}
  </section>;
}

function Service({ name, label, dot, note, limited }: Status & { name: string; limited?: boolean }) {
  return <li className="ov-service">
    <div><strong><Dot state={dot} />{name}</strong><span data-state={dot}>{label}</span></div>
    <p>{limited && <b className="ov-error">触发限流 · </b>}{note}</p>
  </li>;
}

function Services({ overview, health, port, offline, now }: { overview?: Overview; health?: Health; port?: number; offline: boolean; now: number }) {
  const system = overview?.system;
  const backend = system?.backend;
  const backendOnline = !offline && (backend?.ok ?? !!(health || overview));
  const uptime = backend?.uptimeSec !== undefined ? backend.uptimeSec * 1000 : now - Date.parse(health?.startedAt ?? '');
  const backendNote = backendOnline
    ? [port === undefined ? '端口未知' : `端口 ${port}`, Number.isFinite(uptime) && `运行 ${duration(uptime)}`, backend && (backend.managedByElectron ? 'Electron 托管' : '独立运行')].filter(Boolean).join(' · ')
    : offline ? '等待本地服务重新连接' : '等待健康检查';
  const sidecar = system?.sidecar;
  const sidecarStatus: Status = !sidecar ? { label: '未知', dot: 'unknown', note: '尚无健康探测数据' }
    : !sidecar.configured ? { label: '未配置', dot: 'ended', note: '请前往配置中心查看 Sidecar 地址' }
    : sidecar.ok ? { label: '在线', dot: 'live', note: sidecar.latencyMs === undefined ? '延迟未知' : `${sidecar.latencyMs} ms` }
    : sidecar.error || sidecar.statusCode ? { label: '离线', dot: 'err', note: sidecar.statusCode ? `HTTP ${sidecar.statusCode}` : '健康检查失败' }
    : { label: '未知', dot: 'unknown', note: '等待健康探测' };
  const agRequests = overview?.totals?.antigravity?.requests;
  return <section className="ov-panel" aria-labelledby="ov-service-heading">
    <header className="ov-panel-head">
      <h2 id="ov-service-heading">必要服务状态</h2>
      <nav aria-label="服务快捷入口"><Link href="/health">详细健康</Link><Link href="/quota">额度详情</Link></nav>
    </header>
    <ul className="ov-service-list">
      <Service name="Observatory 后端" label={backendOnline ? '在线' : offline || backend ? '离线' : '未知'}
        dot={backendOnline ? 'live' : offline || backend ? 'err' : 'unknown'} note={backendNote} />
      <Service name="Antigravity Sidecar" {...sidecarStatus} />
      {(['codex', 'claude', 'antigravity'] as const).map(harness => {
        const data = system?.harnesses[harness];
        const ag = harness === 'antigravity';
        const observedOnline = data?.running === true || (ag && !!data?.ok);
        const state = observedOnline ? 'live' : data?.running === false ? 'ended' : 'unknown';
        const quota = nativeQuota(overview?.quota ?? [], harness, now);
        const note = ag && Number.isFinite(agRequests) ? `${quota} · 近 5h 活动请求 ${int(agRequests)}` : quota;
        return <Service key={harness} name={names[harness]} label={observedOnline ? ag ? '在线' : '运行中' : state === 'ended' ? '未运行' : '未知'}
          dot={state} note={note} limited={ag && data?.quotaStatus === 'rate_limited'} />;
      })}
    </ul>
  </section>;
}

export function OverviewView() {
  const overview = useOverview('5h');
  const workbench = useWorkbench();
  const health = useHealth();
  const config = useConfigCenter();
  const now = useNow(15_000);
  const data = overview.isError ? undefined : overview.data;
  const wb = workbench.isError ? undefined : workbench.data;
  const { rows, total, counts } = liveRows(data);
  const loop = data?.system?.loop;
  return <Shell title="总览">
    <div className="ov-page">
      <Attention alerts={overviewAlerts(wb, loop)} known={!!wb} error={workbench.isError} />
      <section className="ov-metrics" aria-label="核心态势">
        <Metric name="运行中会话" label={data ? total : '未知'}
          note={data && harnesses.map(h => `${names[h]} ${counts[h]}`).join(' · ')} />
        <Metric name="哨兵状态" {...sentinelStatus(loop?.sentinel, now)} />
        <Metric name="任务阶段" {...taskStage(data, wb)} />
        <Metric name="任务循环状态" {...loopStatus(loop, wb)} />
      </section>
      <div className="ov-columns">
        <ActiveSessions rows={rows} ready={!!data} error={overview.isError} now={now} />
        <Services overview={data} health={health.data} port={config.isError ? undefined : config.data?.environment?.diagnostics?.port}
          offline={health.isError} now={now} />
      </div>
    </div>
  </Shell>;
}
