import { useMemo, useState } from 'react';
import type { Harness, QuotaWindow } from '../lib/api.ts';
import { useQuota } from '../lib/api.ts';
import { compact, dateTime, fullTime, HARNESS_LABEL, usd } from '../lib/format.ts';
import { SLOTS } from '../lib/colors.ts';
import { useNow } from '../lib/store.ts';
import { Shell } from '../components/Shell.tsx';
import { Card, Empty, ErrorBox, HarnessTag, Legend, Loading, Prov, Seg } from '../components/ui.tsx';
import { QuotaMeter, windowTitle } from '../components/domain.tsx';
import { TimeLines } from '../components/charts.tsx';
import type { LineSeries } from '../components/charts.tsx';
import { IconInfo } from '../components/icons.tsx';

export function QuotaView() {
  const [range, setRange] = useState('7d');
  const q = useQuota(range);
  const now = useNow(1000);
  const d = q.data;
  const claudeNative = d?.windows.some((w) => w.harness === 'claude' && w.usedPercent.provenance === 'native');
  const est = d?.windows.find((w) => w.harness === 'claude' && w.source.includes('estimate'));

  const series: LineSeries[] = useMemo(() => {
    if (!d) return [];
    const groups = new Map<string, { harness: Harness; label: string; limitId?: string; pts: { t: number; v: number }[]; prov: Set<string> }>();
    for (const p of d.history) {
      const k = `${p.harness}|${p.label}|${p.limitId ?? ''}`;
      const g = groups.get(k) ?? { harness: p.harness, label: p.label, limitId: p.limitId, pts: [], prov: new Set() };
      g.pts.push({ t: Date.parse(p.ts), v: p.usedPercent });
      g.prov.add(p.provenance);
      groups.set(k, g);
    }
    return [...groups]
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([k, g], i) => ({
        key: k,
        label: `${HARNESS_LABEL[g.harness]} ${g.label}${g.limitId && g.limitId !== 'codex' ? ` · ${g.limitId}` : ''}${g.prov.has('estimate') ? '（估算）' : ''}`,
        color: SLOTS[i % 8],
        points: g.pts.sort((a, b) => a.t - b.t),
        dashed: g.prov.has('estimate'),
      }));
  }, [d]);

  const byHarness = (h: Harness) => (d?.windows ?? []).filter((w) => w.harness === h);

  return (
    <Shell title="额度" actions={<Seg value={range} onChange={setRange} options={[{ v: '24h', l: '24h' }, { v: '7d', l: '7 天' }, { v: '30d', l: '30 天' }]} label="历史范围" />}>
      {q.error && <ErrorBox error={q.error} />}
      {!d && !q.error && <Loading rows={8} />}
      {d && (
        <div className="stack">
          <Card title="Claude 周额度" sub="当前 7 天窗口（若未接入 statusline，百分比会保持未知）">
            {(() => {
              const w = d.windows.find((x) => x.harness === 'claude' && x.label === '7d');
              if (!w) return <Empty title="没有 Claude 7 天额度读数" />;
              return <QuotaMeter w={w} now={now} />;
            })()}
          </Card>
          <div className="grid cols-2">
            {(['codex', 'claude', 'antigravity'] as const).map((h) => (
              <Card key={h} title={<HarnessTag h={h} />} sub={h === 'codex' ? '来自 rollout 中的 rate_limits 快照' : h === 'claude' && claudeNative ? '来自 opt-in statusline 捕获' : '仅 5h 块估算'}>
                <div className="stack" style={{ gap: 18 }}>
                  {byHarness(h).length === 0 && <Empty title="没有观测到额度窗口" />}
                  {byHarness(h).map((w) => (
                    <div key={`${w.label}:${w.limitId ?? ''}:${w.source}`}>
                      <QuotaMeter w={w} now={now} />
                      <WindowFacts w={w} />
                    </div>
                  ))}
                </div>
              </Card>
            ))}
          </div>

          {!claudeNative && (
            <div className="callout warn">
              <h4>
                <IconInfo width={14} height={14} /> Claude 额度百分比未知
              </h4>
              <div className="small">
                Claude Code 只把订阅额度（5h / 7d 的 used_percentage 与 resets_at）交给 statusline 命令，转录文件里没有。所以这里显示的是 <b>5h 块估算</b>：
                {est ? (
                  <>
                    {' '}
                    当前块 {compact(est.tokens ?? 0)} token、{est.costUsd === null || est.costUsd === undefined ? '费用未知' : usd(est.costUsd)} <Prov p="estimate" />，但不知道套餐上限，所以百分比为 <b>未知</b>，而不是 0%。
                  </>
                ) : (
                  ' 当前没有估算数据。'
                )}
              </div>
              <ol className="small">
                <li>
                  按 <code>docs/opt-in.md</code> 手动在 <code>~/.claude/settings.json</code> 里加入 <code>statusLine</code>，命令指向本仓库的 <code>scripts/claude-statusline-capture.mjs</code>（Observatory 不会替你修改 Claude 配置）。
                </li>
                <li>已有 statusline 的话，把原命令放进环境变量 <code>OBSERVATORY_STATUSLINE_CHAIN</code>，捕获脚本会继续调用它。</li>
                <li>开一个 Claude Code 会话并发送一条消息；此页会出现「claude statusline capture」的原生窗口。</li>
                <li>
                  或者：在 <code>~/.thaliris-observatory/config.json</code> 设置 <code>claudeBlockBudget</code>（tokens 或 usd），得到一个 <b>估算</b>百分比。
                </li>
              </ol>
            </div>
          )}

          <Card title="额度历史" sub="阶梯线：一次读数保持到下一次观测 · 虚线为估算">
            <Legend items={series.map((s) => ({ key: s.key, label: s.label, color: s.color, line: true }))} />
            <div style={{ marginTop: 8 }}>
              <TimeLines series={series} yMax={100} yFmt={(n) => `${n}%`} xFmt={(t) => dateTime(new Date(t).toISOString())} refLines={[{ v: 100, label: '上限' }]} height={260} emptyText="这个范围内没有额度读数" />
            </div>
          </Card>
        </div>
      )}
    </Shell>
  );
}

function WindowFacts({ w }: { w: QuotaWindow }) {
  return (
    <dl className="kv" style={{ marginTop: 8 }}>
      <dt>窗口</dt>
      <dd>
        {windowTitle(w)}（{w.windowMinutes >= 1440 ? `${w.windowMinutes / 1440} 天` : `${w.windowMinutes / 60} 小时`}）
      </dd>
      <dt>重置于</dt>
      <dd>{w.resetsAt ? fullTime(w.resetsAt) : '未知'}</dd>
      <dt>观测于</dt>
      <dd>{w.observedAt ? fullTime(w.observedAt) : '未知'}</dd>
      <dt>来源</dt>
      <dd>
        {w.source} <Prov p={w.usedPercent.provenance} note={w.usedPercent.note} />
      </dd>
      {w.usedPercent.note && (
        <>
          <dt>说明</dt>
          <dd className="muted">{w.usedPercent.note}</dd>
        </>
      )}
    </dl>
  );
}
