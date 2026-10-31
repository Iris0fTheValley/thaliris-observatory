import { useMemo, useState } from 'react';
import { Link } from 'wouter';
import type { Harness } from '../lib/api.ts';
import { useSessions, useTools } from '../lib/api.ts';
import { ago, compact, fullTime, int, ms, sessionName } from '../lib/format.ts';
import { HARNESS_COLOR } from '../lib/colors.ts';
import { useNow } from '../lib/store.ts';
import { Shell } from '../components/Shell.tsx';
import { Card, Empty, ErrorBox, HarnessTag, Loading, Seg, Stat, TipRows, tip } from '../components/ui.tsx';
import { IconSearch } from '../components/icons.tsx';

export function ToolsView() {
  const [range, setRange] = useState('7d');
  const [h, setH] = useState<'all' | Harness>('all');
  const [text, setText] = useState('');
  const [errOnly, setErrOnly] = useState(false);
  const q = useTools(range, h === 'all' ? undefined : h);
  const sessions = useSessions();
  const now = useNow(15_000);
  const sesMap = useMemo(() => new Map((sessions.data ?? []).map((s) => [`${s.harness}:${s.id}`, s])), [sessions.data]);
  const stats = (q.data?.stats ?? []).filter((s) => !text || s.name.toLowerCase().includes(text.toLowerCase()));
  const top = stats.slice(0, 16);
  const max = Math.max(1, ...top.map((s) => s.calls));
  const totalCalls = stats.reduce((a, s) => a + s.calls, 0);
  const totalErr = stats.reduce((a, s) => a + s.errors, 0);
  const recent = (q.data?.recent ?? []).filter((r) => (!errOnly || r.isError) && (!text || r.name.toLowerCase().includes(text.toLowerCase())));
  const worst = [...stats].filter((s) => s.calls >= 10).sort((a, b) => b.errors / b.calls - a.errors / a.calls)[0];

  return (
    <Shell
      title="工具调用"
      actions={
        <div className="row">
          <Seg value={h} onChange={setH} options={[{ v: 'all', l: '全部' }, { v: 'claude', l: 'Claude' }, { v: 'codex', l: 'Codex' }]} label="harness" />
          <Seg value={range} onChange={setRange} options={[{ v: '24h', l: '24h' }, { v: '7d', l: '7 天' }, { v: '30d', l: '30 天' }]} label="范围" />
        </div>
      }
    >
      {q.error && <ErrorBox error={q.error} />}
      {!q.data && !q.error && <Loading rows={8} />}
      {q.data && (
        <div className="stack">
          <Card flush>
            <div className="stat-strip">
              <Stat label="调用次数" value={int(totalCalls)} foot={`${stats.length} 种工具`} />
              <Stat label="错误" value={<span style={{ color: totalErr ? 'var(--crit-ink)' : undefined }}>{int(totalErr)}</span>} foot={totalCalls ? `错误率 ${((totalErr / totalCalls) * 100).toFixed(2)}%` : '—'} />
              <Stat label="最常用" value={<span className="mono" style={{ fontSize: 17 }}>{stats[0]?.name ?? '—'}</span>} foot={stats[0] ? `${int(stats[0].calls)} 次` : ''} />
              <Stat label="错误率最高（≥10 次）" value={<span className="mono" style={{ fontSize: 17 }}>{worst?.name ?? '—'}</span>} foot={worst ? `${((worst.errors / worst.calls) * 100).toFixed(1)}% · ${worst.errors}/${worst.calls}` : ''} />
            </div>
          </Card>
          <div className="toolbar" style={{ marginBottom: 0 }}>
            <div className="search">
              <IconSearch />
              <input className="input" placeholder="筛选工具名" value={text} onChange={(e) => setText(e.target.value)} aria-label="筛选工具" />
            </div>
          </div>
          <div className="grid cols-2">
            <Card title="最常用工具" sub="条长 = 调用次数，红色段 = 错误">
              {top.length === 0 && <Empty title="没有工具调用" />}
              <div className="stack" style={{ gap: 7 }}>
                {top.map((s) => (
                  <div
                    key={`${s.harness}|${s.name}`}
                    className="row"
                    style={{ gap: 10 }}
                    onMouseMove={(e) => tip.show(e, <TipRows title={s.name} rows={[{ k: '调用', v: int(s.calls) }, { k: '错误', v: int(s.errors) }, { k: '错误率', v: `${((s.errors / s.calls) * 100).toFixed(1)}%` }, { k: '平均耗时', v: s.avgMs === undefined ? '未知' : ms(s.avgMs) }]} />)}
                    onMouseLeave={() => tip.hide()}
                  >
                    <span className="mono small ellipsis" style={{ width: 150, flex: 'none' }} title={s.name}>
                      {s.name}
                    </span>
                    <span style={{ flex: 1, display: 'flex', height: 12, gap: 2 }}>
                      <span style={{ width: `${((s.calls - s.errors) / max) * 100}%`, background: s.harness ? HARNESS_COLOR[s.harness] : 'var(--accent)', borderRadius: s.errors ? '3px 0 0 3px' : 3, minWidth: 2 }} />
                      {s.errors > 0 && <span style={{ width: `${(s.errors / max) * 100}%`, background: 'var(--crit)', borderRadius: '0 3px 3px 0', minWidth: 2 }} />}
                    </span>
                    <span className="num small" style={{ width: 54, textAlign: 'right' }}>
                      {compact(s.calls)}
                    </span>
                  </div>
                ))}
              </div>
            </Card>
            <Card title="全部工具" flush>
              <div className="tbl-wrap" style={{ maxHeight: 460 }}>
                <table className="tbl">
                  <thead>
                    <tr>
                      <th>工具</th>
                      <th>Harness</th>
                      <th className="num">调用</th>
                      <th className="num">错误</th>
                      <th className="num">错误率</th>
                      <th className="num" title="调用与结果之间的时间差">平均耗时</th>
                    </tr>
                  </thead>
                  <tbody>
                    {stats.map((s) => (
                      <tr key={`${s.harness}|${s.name}`}>
                        <td className="mono small">{s.name}</td>
                        <td>{s.harness && <HarnessTag h={s.harness} short />}</td>
                        <td className="num">{int(s.calls)}</td>
                        <td className="num" style={{ color: s.errors ? 'var(--crit-ink)' : undefined }}>
                          {s.errors}
                        </td>
                        <td className="num">{((s.errors / s.calls) * 100).toFixed(1)}%</td>
                        <td className="num">{s.avgMs === undefined ? <span className="val-unknown">未知</span> : ms(s.avgMs)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </Card>
          </div>
          <Card
            title="最近调用"
            sub={`最近 ${recent.length} 条`}
            actions={
              <label className="check">
                <input type="checkbox" checked={errOnly} onChange={(e) => setErrOnly(e.target.checked)} /> 只看错误
              </label>
            }
            flush
          >
            <div className="tbl-wrap" style={{ maxHeight: 520 }}>
              <table className="tbl">
                <thead>
                  <tr>
                    <th>时间</th>
                    <th>工具</th>
                    <th>目标</th>
                    <th className="hide-sm">会话</th>
                    <th className="num">耗时</th>
                  </tr>
                </thead>
                <tbody>
                  {recent.map((r, i) => {
                    const s = sesMap.get(`${r.harness}:${r.sessionId}`);
                    return (
                      <tr key={i} style={r.isError ? { background: 'var(--crit-wash)' } : undefined}>
                        <td className="small muted nowrap" title={fullTime(r.ts)}>
                          {ago(r.ts, now)}
                        </td>
                        <td className="nowrap">
                          <span className="mono small">{r.name}</span> {r.isError && <span className="chip crit" style={{ height: 17 }}>错误</span>}
                        </td>
                        <td className="mono small muted ellipsis sensitive" style={{ maxWidth: 420 }} title={r.target}>
                          {r.target ?? '—'}
                        </td>
                        <td className="hide-sm ellipsis" style={{ maxWidth: 220 }}>
                          <Link href={`/sessions/${r.harness}/${encodeURIComponent(r.sessionId)}`} className="row" style={{ gap: 6 }}>
                            <HarnessTag h={r.harness} short />
                            <span className="ellipsis sensitive">{s ? sessionName(s) : r.sessionId.slice(0, 8)}</span>
                          </Link>
                        </td>
                        <td className="num small">{r.durationMs === undefined ? <span className="faint">—</span> : ms(r.durationMs)}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
              {recent.length === 0 && <Empty title="没有符合条件的调用" />}
            </div>
          </Card>
        </div>
      )}
    </Shell>
  );
}
