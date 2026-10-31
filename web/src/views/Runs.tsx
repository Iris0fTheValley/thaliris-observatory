import { useEffect, useMemo, useRef, useState } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { Link, useLocation } from 'wouter';
import type { Harness, RunInfo, RunStreamEvent } from '../lib/api.ts';
import { ApiError, queryClient, startRun, stopRun, useRun, useRunOptions, useRuns, useSessions, useSessionsWhere } from '../lib/api.ts';
import { ago, clock, compact, duration, fullTime, int, trunc } from '../lib/format.ts';
import { useNow } from '../lib/store.ts';
import { Shell } from '../components/Shell.tsx';
import { Card, Empty, ErrorBox, HarnessTag, Loading, NumVal, Prov, Sens, Seg, StatusDot } from '../components/ui.tsx';
import { IconAlert, IconPlay, IconStop } from '../components/icons.tsx';

const MODE_HELP: Record<string, string> = {
  default: 'CLI 默认权限模式（不传 --permission-mode），需要批准的操作会被拒绝',
  acceptEdits: '自动接受文件编辑',
  plan: '只规划，不执行修改',
  manual: '手动批准（headless 下相当于拒绝需要批准的操作）',
  dontAsk: '不询问，未预先允许的操作被拒绝',
  auto: '由分类器自动批准部分操作',
  bypassPermissions: '跳过所有权限检查 —— 危险',
  'read-only': '只读沙箱：不能写文件、不能联网',
  'workspace-write': '可写入工作目录',
  'danger-full-access': '无沙箱，完全访问 —— 危险',
};

const RUN_STATUS: Record<RunInfo['status'], string> = { starting: '启动中', running: '运行中', exited: '已退出', stopped: '已停止', failed: '失败' };
const runDot = (s: RunInfo['status']) => (s === 'running' || s === 'starting' ? 'live' : s === 'failed' ? 'unknown' : 'ended');

const rawType = (raw: unknown) => (raw && typeof raw === 'object' && 'type' in raw ? `[${String((raw as { type: unknown }).type)}]` : '');
const isAbs = (p: string) => /^([A-Za-z]:[\\/]|\/|\\\\)/.test(p.trim());
const MODEL_RE = /^[A-Za-z0-9._:\-[\]/]{1,100}$/;

export function RunsView() {
  const runs = useRuns();
  const now = useNow(5000);
  return (
    <Shell title="控制 / Runs">
      <div className="grid cols-2" style={{ alignItems: 'start' }}>
        <LaunchForm />
        <Card title="Runs" sub="由 Observatory 启动的 headless 运行" flush>
          {runs.error && <ErrorBox error={runs.error} />}
          {!runs.data && !runs.error && <Loading rows={4} />}
          {runs.data && runs.data.length === 0 && <Empty title="还没有 Run">在左侧启动一次。Run 的事件流与日志保存在 ~/.thaliris-observatory/runs/。</Empty>}
          {runs.data && runs.data.length > 0 && (
            <div className="tbl-wrap" style={{ maxHeight: 640 }}>
              <table className="tbl">
                <tbody>
                  {runs.data.map((r) => (
                    <tr key={r.id}>
                      <td style={{ width: 16 }}>
                        <StatusDot s={runDot(r.status)} pulse />
                      </td>
                      <td style={{ maxWidth: 300 }}>
                        <Link href={`/runs/${r.id}`} className="mono small">
                          {r.id}
                        </Link>
                        <div className="tiny muted ellipsis">
                          <Sens>{trunc(r.prompt, 100)}</Sens>
                        </div>
                      </td>
                      <td>
                        <HarnessTag h={r.harness} short />
                        <div className="tiny muted">{r.mode}</div>
                      </td>
                      <td className="small">
                        {RUN_STATUS[r.status]}
                        {r.exitCode !== undefined && <span className="muted"> ({r.exitCode})</span>}
                      </td>
                      <td className="num small">{r.usage ? compact(r.usage.total) : <span className="faint">—</span>}</td>
                      <td className="num small muted">{ago(r.startedAt, now)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Card>
      </div>
    </Shell>
  );
}

function LaunchForm() {
  const opts = useRunOptions();
  const sessions = useSessions();
  const [, nav] = useLocation();
  const [harness, setHarness] = useState<Harness>('claude');
  const [cwd, setCwd] = useState('');
  const [prompt, setPrompt] = useState('');
  const [model, setModel] = useState('');
  const [mode, setMode] = useState<string>('');
  const [touched, setTouched] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const ho = opts.data?.harnesses[harness];
  const fallbackModes = harness === 'claude' ? ['default', 'acceptEdits', 'plan', 'manual', 'dontAsk', 'auto'] : ['read-only', 'workspace-write'];
  const modes = ho?.modes ?? fallbackModes;
  const dangerous = ho?.dangerousModes ?? (harness === 'claude' ? ['bypassPermissions'] : ['danger-full-access']);
  const defMode = ho?.defaultMode ?? (harness === 'claude' ? 'default' : 'read-only');
  const effMode = mode && modes.includes(mode) ? mode : defMode;
  const isDanger = dangerous.includes(effMode);

  const projects = useMemo(() => [...new Set((sessions.data ?? []).filter((s) => !s.parentId).map((s) => s.project))].slice(0, 40), [sessions.data]);
  const models = useMemo(() => [...new Set((sessions.data ?? []).filter((s) => s.harness === harness).flatMap((s) => s.models ?? (s.model ? [s.model] : [])))].slice(0, 30), [sessions.data, harness]);

  const errors = {
    cwd: !cwd.trim() ? '必填：工作目录' : !isAbs(cwd) ? '必须是绝对路径' : '',
    prompt: !prompt.trim() ? '必填：提示词' : prompt.length > 200_000 ? '过长（最多 200000 字符）' : '',
    model: model && !MODEL_RE.test(model) ? '模型名只能包含字母、数字和 . _ : - [ ] /' : '',
  };
  const valid = !errors.cwd && !errors.prompt && !errors.model;

  const submit = async () => {
    setBusy(true);
    setErr(null);
    try {
      const r = await startRun({ harness, cwd: cwd.trim(), prompt, model: model || undefined, mode: effMode });
      queryClient.invalidateQueries({ queryKey: ['runs'] });
      nav(`/runs/${r.id}`);
    } catch (e) {
      setErr(e instanceof ApiError ? `${e.status}：${e.message}` : String(e));
      setConfirming(false);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card title="启动 headless 运行" sub={harness === 'claude' ? 'claude -p --output-format stream-json' : 'codex exec --json'}>
      <form
        className="stack"
        style={{ gap: 12 }}
        onSubmit={(e) => {
          e.preventDefault();
          setTouched(true);
          if (valid) setConfirming(true);
        }}
        noValidate
      >
        <div className="field">
          <label>Harness</label>
          <Seg value={harness} onChange={(h) => { setHarness(h); setMode(''); setConfirming(false); }} options={[{ v: 'claude', l: 'Claude Code' }, { v: 'codex', l: 'Codex' }]} label="harness" />
        </div>
        <div className="field">
          <label htmlFor="run-cwd">工作目录 (cwd)</label>
          <input id="run-cwd" className={`input mono ${touched && errors.cwd ? 'invalid' : ''}`} list="run-cwd-list" value={cwd} onChange={(e) => { setCwd(e.target.value); setConfirming(false); }} placeholder="I:\path\to\project" spellCheck={false} />
          <datalist id="run-cwd-list">
            {projects.map((p) => (
              <option key={p} value={p} />
            ))}
          </datalist>
          {touched && errors.cwd ? <span className="err">{errors.cwd}</span> : <span className="hint">绝对路径；服务器还会检查目录是否存在</span>}
        </div>
        <div className="field">
          <label htmlFor="run-prompt">提示词</label>
          <textarea id="run-prompt" className={`input ${touched && errors.prompt ? 'invalid' : ''}`} rows={6} value={prompt} onChange={(e) => { setPrompt(e.target.value); setConfirming(false); }} placeholder="要让 agent 做什么？" />
          {touched && errors.prompt && <span className="err">{errors.prompt}</span>}
        </div>
        <div className="grid cols-2" style={{ gap: 12 }}>
          <div className="field">
            <label htmlFor="run-model">模型（可选）</label>
            <input id="run-model" className={`input mono ${errors.model ? 'invalid' : ''}`} list="run-model-list" value={model} onChange={(e) => { setModel(e.target.value); setConfirming(false); }} placeholder="CLI 默认" spellCheck={false} />
            <datalist id="run-model-list">
              {models.map((m) => (
                <option key={m} value={m} />
              ))}
            </datalist>
            {errors.model && <span className="err">{errors.model}</span>}
          </div>
          <div className="field">
            <label htmlFor="run-mode">{harness === 'claude' ? '权限模式' : '沙箱'}</label>
            <select id="run-mode" className="input" value={effMode} onChange={(e) => { setMode(e.target.value); setConfirming(false); }}>
              {modes.map((m) => (
                <option key={m} value={m}>
                  {m}
                  {m === defMode ? '（默认，安全）' : ''}
                  {dangerous.includes(m) ? ' ⚠ 危险' : ''}
                </option>
              ))}
              {!opts.data?.allowDangerousRunModes &&
                dangerous.map((m) => (
                  <option key={m} value={m} disabled>
                    {m} — 已禁用（需 allowDangerousRunModes）
                  </option>
                ))}
            </select>
            <span className="hint">{MODE_HELP[effMode] ?? ''}</span>
          </div>
        </div>
        {opts.error && <div className="small" style={{ color: 'var(--warn-ink)' }}>无法读取服务器的模式列表（/api/runs/options），使用内置的安全列表。</div>}
        {isDanger && (
          <div className="callout crit">
            <h4>
              <IconAlert width={14} height={14} /> 危险模式：{effMode}
            </h4>
            <div className="small">{MODE_HELP[effMode]}。agent 可以不经确认地修改文件或执行命令。只在你完全信任提示词和目录时使用。</div>
          </div>
        )}
        {err && <div className="errbox small">{err}</div>}
        {!confirming ? (
          <div className="row">
            <button type="submit" className="btn primary">
              <IconPlay /> 检查并启动…
            </button>
            <span className="small muted">启动会消耗你的套餐额度。</span>
          </div>
        ) : (
          <div className={`callout ${isDanger ? 'crit' : 'warn'}`}>
            <h4>确认启动？</h4>
            <dl className="kv small">
              <dt>Harness</dt>
              <dd>
                <HarnessTag h={harness} />
              </dd>
              <dt>目录</dt>
              <dd className="mono sensitive">{cwd}</dd>
              <dt>模型</dt>
              <dd className="mono">{model || 'CLI 默认'}</dd>
              <dt>模式</dt>
              <dd className="mono">{effMode}</dd>
              <dt>提示词</dt>
              <dd className="sensitive">{trunc(prompt, 160)}</dd>
            </dl>
            <div className="row" style={{ marginTop: 10 }}>
              <button type="button" className={`btn ${isDanger ? 'danger' : 'primary'}`} onClick={submit} disabled={busy}>
                <IconPlay /> {busy ? '启动中…' : '确认启动（消耗额度）'}
              </button>
              <button type="button" className="btn ghost" onClick={() => setConfirming(false)} disabled={busy}>
                取消
              </button>
            </div>
          </div>
        )}
      </form>
    </Card>
  );
}

// ------------------------------------------------------------------ run detail + live stream

export function RunDetailView({ id }: { id: string }) {
  const r = useRun(id);
  const [events, setEvents] = useState<RunStreamEvent[]>([]);
  const [connected, setConnected] = useState(false);
  const [follow, setFollow] = useState(true);
  const [confirmStop, setConfirmStop] = useState(false);
  const [stopErr, setStopErr] = useState<string | null>(null);
  const [open, setOpen] = useState<Set<number>>(new Set());
  const now = useNow(1000);
  const info = r.data;
  const runSes = useSessionsWhere({ harness: info?.harness, q: info?.sessionId }, !!info?.sessionId);
  const indexed = info?.sessionId ? runSes.data?.some((x) => x.harness === info.harness && x.id === info.sessionId) : undefined;

  useEffect(() => {
    const es = new EventSource(`/api/runs/${encodeURIComponent(id)}/events`);
    es.onopen = () => setConnected(true);
    es.onerror = () => setConnected(false);
    es.onmessage = (m) => {
      let ev: RunStreamEvent;
      try {
        ev = JSON.parse(m.data);
      } catch {
        return;
      }
      if (ev.kind === 'status' && ev.run) queryClient.setQueryData(['runs', id], ev.run);
      if (ev.kind === 'status' && ev.seq === 0) return; // connection snapshot
      setEvents((xs) => (xs.length && xs[xs.length - 1].seq >= ev.seq && ev.kind !== 'status' ? xs : [...xs, ev]));
    };
    return () => es.close();
  }, [id]);

  const scrollRef = useRef<HTMLDivElement>(null);
  const v = useVirtualizer({ count: events.length, getScrollElement: () => scrollRef.current, estimateSize: () => 26, overscan: 10 });
  useEffect(() => {
    if (follow && events.length) v.scrollToIndex(events.length - 1, { align: 'end' });
  }, [events.length, follow, v]);

  const active = info && (info.status === 'running' || info.status === 'starting');
  const doStop = async () => {
    setStopErr(null);
    try {
      const x = await stopRun(id);
      queryClient.setQueryData(['runs', id], x);
      setConfirmStop(false);
    } catch (e) {
      setStopErr(String(e instanceof Error ? e.message : e));
    }
  };

  return (
    <Shell
      flush
      crumbs={
        <>
          <Link href="/runs">控制 / Runs</Link>
          <span>/</span>
        </>
      }
      title={<span className="mono">{id}</span>}
      actions={
        info && (
          <div className="row">
            <span className={`chip ${active ? 'good' : info.status === 'failed' ? 'crit' : ''}`}>
              <StatusDot s={runDot(info.status)} pulse /> {RUN_STATUS[info.status]}
            </span>
            {active &&
              (confirmStop ? (
                <>
                  <button className="btn danger sm" onClick={doStop}>
                    <IconStop /> 确认停止
                  </button>
                  <button className="btn ghost sm" onClick={() => setConfirmStop(false)}>
                    取消
                  </button>
                </>
              ) : (
                <button className="btn danger sm" onClick={() => setConfirmStop(true)}>
                  <IconStop /> 停止
                </button>
              ))}
          </div>
        )
      }
    >
      {r.error && (
        <div style={{ padding: 16 }}>
          <ErrorBox error={r.error} />
        </div>
      )}
      {!info && !r.error && <Loading rows={6} />}
      {info && (
        <>
          <div style={{ padding: '12px 16px', flex: 'none' }} className="stack">
            {stopErr && <div className="errbox small">停止失败：{stopErr}</div>}
            {info.error && <div className="errbox small">{info.error}</div>}
            <div className="card">
              <div className="stat-strip">
                <div className="stat">
                  <div className="label">Harness · 模式</div>
                  <div className="row" style={{ marginTop: 4 }}>
                    <HarnessTag h={info.harness} /> <span className="chip mono">{info.mode}</span>
                  </div>
                  <div className="foot mono">{info.model ?? 'CLI 默认模型'}</div>
                </div>
                <div className="stat">
                  <div className="label">时间</div>
                  <div className="value sm">{duration((info.endedAt ? Date.parse(info.endedAt) : now) - Date.parse(info.startedAt))}</div>
                  <div className="foot">{fullTime(info.startedAt)}{info.pid ? ` · pid ${info.pid}` : ''}{info.exitCode !== undefined ? ` · 退出码 ${info.exitCode}` : ''}</div>
                </div>
                <div className="stat">
                  <div className="label">token</div>
                  <div className="value sm">{info.usage ? <><span className="num">{compact(info.usage.total)}</span> <Prov p="native" note="来自流的最终 result" /></> : <span className="val-unknown">未知 <Prov p="unknown" note="运行结束后才有最终用量" /></span>}</div>
                  <div className="foot">{info.usage ? `输入 ${compact(info.usage.input)} · 输出 ${compact(info.usage.output)}` : ''}</div>
                </div>
                <div className="stat">
                  <div className="label">费用</div>
                  <div className="value sm">{info.costUsd ? <NumVal n={info.costUsd} fmt={(n) => `$${n.toFixed(4)}`} /> : <span className="val-unknown">未知</span>}</div>
                  <div className="foot">{int(Math.max(info.eventCount ?? 0, events.filter((e) => e.kind !== 'status').length))} 个事件</div>
                </div>
              </div>
            </div>
            <div className="row small muted wrap" style={{ gap: 12 }}>
              <span className="mono sensitive">{info.cwd}</span>
              {info.sessionId &&
                (indexed ? (
                  <Link href={`/sessions/${info.harness}/${encodeURIComponent(info.sessionId)}`} className="chip accent">
                    对应会话 →
                  </Link>
                ) : (
                  <span className="chip" style={{ borderStyle: 'dashed' }} title={`会话 ${info.sessionId} 还没有出现在索引中：harness 写出转录文件后会被发现（会话列表每 20 秒左右刷新）`}>
                    <span className="sdot idle" /> 会话索引中…
                  </span>
                ))}
            </div>
            <details>
              <summary className="small muted" style={{ cursor: 'pointer' }}>
                提示词
              </summary>
              <pre className="codeblock sensitive">{info.prompt}</pre>
            </details>
          </div>
          <div className="row" style={{ padding: '0 16px 8px', flex: 'none' }}>
            <span className={`sdot ${connected ? 'live pulse' : 'ended'}`} />
            <span className="small muted">{connected ? '事件流已连接' : '事件流未连接'}</span>
            <span className="grow" />
            <label className="check">
              <input type="checkbox" checked={follow} onChange={(e) => setFollow(e.target.checked)} /> 跟随最新
            </label>
          </div>
          <div ref={scrollRef} className="card stream" style={{ margin: '0 16px 16px', overflow: 'auto', flex: 1, minHeight: 160 }}>
            {events.length === 0 && <Empty title={active ? '等待事件…' : '没有事件记录'} />}
            <div style={{ height: v.getTotalSize(), position: 'relative' }}>
              {v.getVirtualItems().map((vi) => {
                const ev = events[vi.index];
                const isOpen = open.has(vi.index);
                const body = ev.kind === 'status' ? `→ ${ev.run ? RUN_STATUS[ev.run.status] : ''}${ev.run?.exitCode !== undefined ? ` (退出码 ${ev.run.exitCode})` : ''}` : ev.tool ? `${ev.tool.name}${ev.tool.output ? `\n${ev.tool.output}` : ev.tool.input ? ` ${JSON.stringify(ev.tool.input)}` : ''}` : (ev.text ?? rawType(ev.raw));
                return (
                  <div key={vi.key} data-index={vi.index} ref={v.measureElement} style={{ position: 'absolute', top: 0, left: 0, right: 0, transform: `translateY(${vi.start}px)` }}>
                    <div className={`stream-row ${ev.kind === 'error' || ev.tool?.isError ? 'err' : ''} ${ev.kind === 'stderr' ? 'stderr' : ''}`} onClick={() => setOpen((s) => { const n = new Set(s); if (n.has(vi.index)) n.delete(vi.index); else n.add(vi.index); return n; })} style={{ cursor: 'pointer' }}>
                      <span className="seq">{ev.seq}</span>
                      <span className="kind" title={fullTime(ev.ts)}>
                        {clock(ev.ts)} {ev.kind}
                      </span>
                      <span className="body sensitive">
                        {isOpen ? body : trunc(body.split('\n').slice(0, 3).join('\n'), 600)}
                        {ev.usage && <span className="muted"> · {compact(ev.usage.total)} token</span>}
                        {isOpen && ev.raw !== undefined && <pre className="codeblock">{JSON.stringify(ev.raw, null, 2)}</pre>}
                      </span>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        </>
      )}
    </Shell>
  );
}
