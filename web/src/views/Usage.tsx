import { useMemo, useState } from 'react';
import { Link } from 'wouter';
import type { Cost, Harness, UsagePoint } from '../lib/api.ts';
import { useUsage } from '../lib/api.ts';
import { baseName, compact, HARNESS_LABEL, int, sessionName, usd } from '../lib/format.ts';
import { HARNESS_COLOR, TOKEN_TYPES } from '../lib/colors.ts';
import { useLocal } from '../lib/store.ts';
import { Shell } from '../components/Shell.tsx';
import { Card, CellBar, CostVal, Empty, ErrorBox, HarnessTag, Legend, Loading, Prov, Seg, Stat, Tok } from '../components/ui.tsx';
import { Columns } from '../components/charts.tsx';
import type { ColumnDatum } from '../components/charts.tsx';
import { sessionHref } from '../components/domain.tsx';

type Metric = 'total' | 'nocache' | 'cost' | 'requests';
type Split = 'harness' | 'type';
const RANGE_DAYS: Record<string, number> = { '24h': 1, '7d': 7, '30d': 30, '90d': 90 };
const HARNESSES = ['claude', 'codex', 'antigravity'] as const;

const p2 = (n: number) => String(n).padStart(2, '0');
function bucketKeys(range: string, hourly: boolean): string[] {
  const out: string[] = [];
  const now = new Date();
  const days = RANGE_DAYS[range] ?? 7;
  if (hourly) {
    const d = new Date(now);
    d.setMinutes(0, 0, 0);
    for (let i = days * 24 - 1; i >= 0; i--) {
      const x = new Date(d.getTime() - i * 3600e3);
      out.push(`${x.getFullYear()}-${p2(x.getMonth() + 1)}-${p2(x.getDate())}T${p2(x.getHours())}:00`);
    }
  } else {
    for (let i = days - 1; i >= 0; i--) {
      const x = new Date(now.getTime() - i * 864e5);
      out.push(`${x.getFullYear()}-${p2(x.getMonth() + 1)}-${p2(x.getDate())}`);
    }
  }
  return out;
}
const keyLabel = (k: string, hourly: boolean) => (hourly ? k.slice(11, 16) : `${Number(k.slice(5, 7))}/${Number(k.slice(8, 10))}`);

function metricOf(p: UsagePoint | undefined, m: Metric): number | null {
  if (!p) return 0;
  switch (m) {
    case 'total':
      return p.usage.total;
    case 'nocache':
      return p.usage.total - p.usage.cacheRead;
    case 'cost':
      return p.cost.usd;
    case 'requests':
      return p.requests;
  }
}

export function UsageView() {
  const [range, setRange] = useLocal('usage.range', '7d');
  const [metric, setMetric] = useLocal<Metric>('usage.metric', 'total');
  const [split, setSplit] = useLocal<Split>('usage.split', 'harness');
  const hourly = range === '24h';
  const gb = hourly ? 'hour' : 'day';
  const cl = useUsage(range, gb, 'claude');
  const cx = useUsage(range, gb, 'codex');
  const ag = useUsage(range, gb, 'antigravity');
  const all = useUsage(range, gb);
  const byHarness = useUsage(range, 'harness');
  const keys = useMemo(() => bucketKeys(range, hourly), [range, hourly]);
  const fmt = metric === 'cost' ? usd : compact;
  const effSplit: Split = metric === 'total' || metric === 'nocache' ? split : 'harness';

  const data: ColumnDatum[] = useMemo(() => {
    const ci = new Map((cl.data ?? []).map((p) => [p.key, p]));
    const xi = new Map((cx.data ?? []).map((p) => [p.key, p]));
    const gi = new Map((ag.data ?? []).map((p) => [p.key, p]));
    const ai = new Map((all.data ?? []).map((p) => [p.key, p]));
    return keys.map((k) => ({
      key: k,
      label: keyLabel(k, hourly),
      title: hourly ? `${k.slice(0, 10)} ${k.slice(11)}` : k,
      values:
        effSplit === 'harness'
          ? { claude: metricOf(ci.get(k), metric), codex: metricOf(xi.get(k), metric), antigravity: metricOf(gi.get(k), metric) }
          : Object.fromEntries(TOKEN_TYPES.filter((t) => metric === 'total' || t.key !== 'cacheRead').map((t) => [t.key, ai.get(k)?.usage[t.key] ?? 0])),
    }));
  }, [cl.data, cx.data, ag.data, all.data, keys, hourly, metric, effSplit]);

  const series =
    effSplit === 'harness'
      ? HARNESSES.map((h) => ({ key: h, label: HARNESS_LABEL[h], color: HARNESS_COLOR[h] }))
      : TOKEN_TYPES.filter((t) => metric === 'total' || t.key !== 'cacheRead').map((t) => ({ key: t.key, label: t.label, color: t.color }));
  const err = cl.error ?? cx.error ?? ag.error ?? all.error;
  const loading = !cl.data || !cx.data || !ag.data || !all.data;
  const tot = (h: Harness) => byHarness.data?.find((p) => p.key === h);

  return (
    <Shell
      title="消耗"
      actions={<Seg value={range} onChange={setRange} options={[{ v: '24h', l: '24h' }, { v: '7d', l: '7 天' }, { v: '30d', l: '30 天' }, { v: '90d', l: '90 天' }]} label="范围" />}
    >
      {err && <ErrorBox error={err} />}
      <div className="stack">
        <Card flush>
          <div className="stat-strip">
            {HARNESSES.map((h) => {
              const p = tot(h);
              return (
                <Stat
                  key={h}
                  label={<HarnessTag h={h} />}
                  value={p ? <Tok n={p.usage.total} /> : <span className="muted">0</span>}
                  foot={p ? <>{int(p.requests)} 请求 · <CostVal c={p.cost} /></> : '此范围内没有请求'}
                />
              );
            })}
            <Stat label="费用合计" value={<CostVal c={sumCosts((byHarness.data ?? []).map((p) => p.cost))} />} foot="按价格表估算，非账单" />
            <Stat
              label="缓存读取占比"
              value={(() => {
                const ps = byHarness.data ?? [];
                const t = ps.reduce((a, p) => a + p.usage.total, 0);
                const c = ps.reduce((a, p) => a + p.usage.cacheRead, 0);
                return t ? `${((c / t) * 100).toFixed(1)}%` : '—';
              })()}
              foot="缓存读取 token / 全部 token"
            />
          </div>
        </Card>
        <Card
          title="随时间"
          sub={hourly ? '按小时（本地时间）' : '按天（本地时间）'}
          actions={
            <div className="row wrap">
              <Seg value={metric} onChange={setMetric} options={[{ v: 'total', l: '全部 token' }, { v: 'nocache', l: '不含缓存读取' }, { v: 'cost', l: '费用' }, { v: 'requests', l: '请求数' }]} label="度量" />
              <Seg value={effSplit} onChange={setSplit} options={[{ v: 'harness', l: '按 harness' }, { v: 'type', l: '按 token 类型' }]} label="拆分" />
            </div>
          }
        >
          <div className="row between wrap" style={{ marginBottom: 8 }}>
            <Legend items={series} />
            <span className="small muted">{metric === 'cost' ? <>费用 <Prov p="estimate" /></> : metric === 'requests' ? <>请求数 <Prov p="native" /></> : <>token <Prov p="native" /></>}</span>
          </div>
          {loading ? <Loading rows={5} /> : <Columns data={data} series={series} height={260} yFmt={fmt} valueTag={metric === 'cost' ? '费用为价格表估算；未定价模型为未知，不计为 0' : undefined} />}
        </Card>
        <Breakdown range={range} />
      </div>
    </Shell>
  );
}

function sumCosts(cs: Cost[]): Cost {
  if (!cs.length) return { usd: null, provenance: 'unknown' };
  const known = cs.filter((c) => c.usd !== null);
  if (!known.length) return { usd: null, provenance: 'unknown' };
  return { usd: known.reduce((a, c) => a + (c.usd ?? 0), 0), provenance: 'estimate', note: cs.map((c) => c.note).filter(Boolean).join('；') || undefined };
}

function Breakdown({ range }: { range: string }) {
  const [by, setBy] = useState<'model' | 'project' | 'session'>('model');
  const q = useUsage(range, by);
  const rows = (q.data ?? []).slice(0, 60);
  const max = Math.max(1, ...rows.map((r) => r.usage.total));
  const sum = (q.data ?? []).reduce((a, r) => a + r.usage.total, 0);
  return (
    <Card
      title="分组明细"
      sub={by === 'session' ? '子代理计入其顶层会话' : undefined}
      actions={<Seg value={by} onChange={setBy} options={[{ v: 'model', l: '模型' }, { v: 'project', l: '项目' }, { v: 'session', l: '会话' }]} label="分组" />}
      flush
    >
      {q.error && <ErrorBox error={q.error} />}
      {!q.data && <Loading rows={6} />}
      {q.data && q.data.length === 0 && <Empty title="此范围内没有用量" />}
      {q.data && q.data.length > 0 && (
        <div className="tbl-wrap" style={{ maxHeight: 560 }}>
          <table className="tbl">
            <thead>
              <tr>
                <th>{by === 'model' ? '模型' : by === 'project' ? '项目' : '会话'}</th>
                <th style={{ width: '22%' }} className="hide-sm">占比</th>
                <th className="num">token <Prov p="native" /></th>
                <th className="num hide-sm">输入（未缓存）</th>
                <th className="num hide-sm">缓存读取</th>
                <th className="num hide-sm">输出</th>
                <th className="num">请求</th>
                <th className="num">费用 <Prov p="estimate" /></th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => {
                const s = by === 'session' ? r.session : undefined; // named by the server
                return (
                  <tr key={r.key}>
                    <td className="ellipsis" style={{ maxWidth: 360 }}>
                      {by === 'model' && <span className="mono">{r.key}</span>}
                      {by === 'project' && (
                        <span className="sensitive" title={r.key}>
                          {baseName(r.key)} <span className="faint small">{r.key}</span>
                        </span>
                      )}
                      {by === 'session' &&
                        (s ? (
                          <Link href={sessionHref(s)} className="row" style={{ gap: 6 }}>
                            <HarnessTag h={s.harness} short /> <span className="ellipsis sensitive">{sessionName(s)}</span>
                          </Link>
                        ) : (
                          <span className="mono small">{r.key}</span>
                        ))}
                    </td>
                    <td className="hide-sm">
                      <div className="row" style={{ gap: 6 }}>
                        <CellBar frac={r.usage.total / max} />
                        <span className="tiny muted num" style={{ width: 38, textAlign: 'right' }}>
                          {((r.usage.total / (sum || 1)) * 100).toFixed(1)}%
                        </span>
                      </div>
                    </td>
                    <td className="num">{compact(r.usage.total)}</td>
                    <td className="num hide-sm">{compact(r.usage.input)}</td>
                    <td className="num hide-sm">{compact(r.usage.cacheRead)}</td>
                    <td className="num hide-sm">{compact(r.usage.output)}</td>
                    <td className="num">{int(r.requests)}</td>
                    <td className="num">
                      <CostVal c={r.cost} hideTag />
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          {(q.data?.length ?? 0) > rows.length && <div className="empty small">只显示前 {rows.length} 项（共 {q.data!.length}）</div>}
        </div>
      )}
    </Card>
  );
}
