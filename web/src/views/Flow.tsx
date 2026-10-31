import { useMemo, useState } from 'react';
import { Link, useLocation } from 'wouter';
import { sankey, sankeyJustify, sankeyLinkHorizontal } from 'd3-sankey';
import type { SankeyLink, SankeyNode } from 'd3-sankey';
import type { FlowGraph, Harness, SessionSummary } from '../lib/api.ts';
import { useFlow, useSessions } from '../lib/api.ts';
import { compact, int, normRole, ROLE_LABEL, sessionName } from '../lib/format.ts';
import { HARNESS_COLOR, roleColor } from '../lib/colors.ts';
import { Shell } from '../components/Shell.tsx';
import { Card, Empty, ErrorBox, Legend, Loading, Prov, Seg, TipRows, tip } from '../components/ui.tsx';
import { useWidth } from '../components/charts.tsx';
import { sessionHref } from '../components/domain.tsx';

type Mode = 'tokens' | 'tools';
interface N {
  id: string;
  label: string;
  col: number;
  color: string;
  kind: 'user' | 'session' | 'group' | 'model' | 'tool';
  sens?: boolean;
  href?: string;
  sub?: string;
}
interface L {
  source: string;
  target: string;
  value: number;
}

const MAX_ROOTS = 14;

function build(g: FlowGraph, sessions: SessionSummary[] | undefined, mode: Mode) {
  const sesByNode = new Map<string, SessionSummary>();
  for (const s of sessions ?? []) sesByNode.set(`session:${s.harness}:${s.id}`, s);
  const flowNode = new Map(g.nodes.map((n) => [n.id, n]));
  const parent = new Map<string, string>();
  for (const e of g.edges) if (e.kind === 'spawn') parent.set(e.to, e.from);
  const rootOf = (id: string) => {
    let cur = id;
    for (let i = 0; i < 20 && parent.has(cur); i++) cur = parent.get(cur)!;
    return cur;
  };
  // per session node: amount per sink (model or tool)
  const own = new Map<string, Map<string, number>>();
  const add = (sid: string, sink: string, v: number) => {
    if (!v) return;
    const m = own.get(sid) ?? new Map<string, number>();
    m.set(sink, (m.get(sink) ?? 0) + v);
    own.set(sid, m);
  };
  for (const e of g.edges) {
    if (mode === 'tokens') {
      if (e.kind === 'tokens_in') add(e.from, e.to, e.tokens ?? 0);
      if (e.kind === 'tokens_out') add(e.to, e.from, e.tokens ?? 0);
    } else if (e.kind === 'tool_io') add(e.from, e.to, e.count ?? 0);
  }
  const sessionIds = g.nodes.filter((n) => n.kind === 'session' || n.kind === 'subagent').map((n) => n.id);
  const sumOwn = (id: string) => [...(own.get(id)?.values() ?? [])].reduce((a, b) => a + b, 0);
  const rootTotals = new Map<string, number>();
  for (const id of sessionIds) {
    const r = rootOf(id);
    rootTotals.set(r, (rootTotals.get(r) ?? 0) + sumOwn(id));
  }
  const rootsSorted = [...rootTotals].filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1]);
  const keep = new Set(rootsSorted.slice(0, MAX_ROOTS).map(([r]) => r));
  const folded = rootsSorted.length - keep.size;
  const rootKey = (r: string) => (keep.has(r) ? `R:${r}` : 'R:__other');

  const nodes = new Map<string, N>();
  const links = new Map<string, L>();
  const link = (s: string, t: string, v: number) => {
    if (!(v > 0)) return;
    const k = `${s}>${t}`;
    const x = links.get(k) ?? { source: s, target: t, value: 0 };
    x.value += v;
    links.set(k, x);
  };
  nodes.set('U', { id: 'U', label: '用户', col: 0, color: 'var(--ink-3)', kind: 'user' });
  for (const id of sessionIds) {
    const total = sumOwn(id);
    if (!total) continue;
    const r = rootOf(id);
    const rk = rootKey(r);
    if (!nodes.has(rk)) {
      const rs = sesByNode.get(r);
      const fn = flowNode.get(r);
      const h = (fn?.harness ?? rs?.harness) as Harness | undefined;
      nodes.set(
        rk,
        rk === 'R:__other'
          ? { id: rk, label: `其他 ${folded} 个会话`, col: 1, color: 'var(--s-other)', kind: 'session' }
          : {
              id: rk,
              label: rs ? sessionName(rs) : (fn?.label ?? r),
              col: 1,
              color: h ? HARNESS_COLOR[h] : 'var(--s-other)',
              kind: 'session',
              sens: true,
              href: rs ? sessionHref(rs) : undefined,
              sub: fn?.kind === 'subagent' ? '子代理（父会话不在范围内）' : h === 'claude' ? 'Claude Code' : h === 'codex' ? 'Codex' : undefined,
            },
      );
    }
    link('U', rk, total);
    let src = rk;
    if (id !== r) {
      const s = sesByNode.get(id);
      const role = normRole(s?.agentRole ?? s?.thalirisRole) || '子代理';
      const gk = `G:${rk}|${role}`;
      const gn = nodes.get(gk);
      if (!gn) nodes.set(gk, { id: gk, label: ROLE_LABEL[role] ?? role, col: 2, color: roleColor(role), kind: 'group', sub: '1 个子代理' });
      else gn.sub = `${Number(gn.sub?.split(' ')[0] ?? 1) + 1} 个子代理`;
      link(rk, gk, total);
      src = gk;
    }
    for (const [sink, v] of own.get(id) ?? []) {
      const fn = flowNode.get(sink);
      const sk = `${mode === 'tokens' ? 'M' : 'T'}:${sink}`;
      if (!nodes.has(sk))
        nodes.set(sk, {
          id: sk,
          label: fn?.label ?? sink.replace(/^(model|tool):/, ''),
          col: 3,
          color: mode === 'tokens' ? (fn?.harness ? HARNESS_COLOR[fn.harness] : 'var(--s-other)') : 'var(--s3)',
          kind: mode === 'tokens' ? 'model' : 'tool',
        });
      link(src, sk, v);
    }
  }
  // Thaliris tasks → sessions (count of linked sessions)
  const tasks = g.nodes
    .filter((n) => n.kind === 'thaliris_task')
    .map((n) => ({ id: n.id.replace(/^task:/, ''), label: n.label, sessions: g.edges.filter((e) => e.kind === 'handoff' && e.from === n.id).length }))
    .sort((a, b) => b.sessions - a.sessions);
  const prompts = g.edges.filter((e) => e.kind === 'prompt').reduce((a, e) => a + (e.count ?? 0), 0);
  return { nodes: [...nodes.values()], links: [...links.values()], folded, tasks, prompts, roots: rootsSorted.length };
}

export function FlowView() {
  const [range, setRange] = useState('24h');
  const [mode, setMode] = useState<Mode>('tokens');
  const flow = useFlow(range);
  const sessions = useSessions();
  const model = useMemo(() => (flow.data ? build(flow.data, sessions.data, mode) : undefined), [flow.data, sessions.data, mode]);

  return (
    <Shell
      title="数据流向"
      actions={
        <div className="row">
          <Seg value={mode} onChange={setMode} options={[{ v: 'tokens', l: 'token 流' }, { v: 'tools', l: '工具调用' }]} label="度量" />
          <Seg value={range} onChange={setRange} options={[{ v: '1h', l: '1h' }, { v: '6h', l: '6h' }, { v: '24h', l: '24h' }, { v: '7d', l: '7 天' }]} label="范围" />
        </div>
      }
    >
      {flow.error && <ErrorBox error={flow.error} />}
      {!model && !flow.error && <Loading rows={10} />}
      {model && (
        <div className="stack">
          <Card
            title={mode === 'tokens' ? '用户 → 会话 → 子代理（按角色）→ 模型' : '用户 → 会话 → 子代理（按角色）→ 工具'}
            sub={
              mode === 'tokens' ? (
                <>
                  线宽 = token（输入 + 输出）<Prov p="native" />
                </>
              ) : (
                <>线宽 = 工具调用次数</>
              )
            }
          >
            <Legend
              items={[
                { key: 'claude', label: 'Claude Code 会话 / 模型', color: HARNESS_COLOR.claude },
                { key: 'codex', label: 'Codex 会话 / 模型', color: HARNESS_COLOR.codex },
                ...['investigator', 'implementer', 'focused-implementer', 'reviewer', 'reasoning-specialist'].map((r) => ({ key: r, label: ROLE_LABEL[r], color: roleColor(r) })),
                { key: 'other', label: '其他角色 / 折叠', color: 'var(--s-other)' },
              ]}
            />
            {model.links.length === 0 ? (
              <Empty title="这个范围内没有流量">换一个更长的时间范围试试。</Empty>
            ) : (
              <Sankey nodes={model.nodes} links={model.links} unit={mode === 'tokens' ? 'token' : '次'} />
            )}
            {model.folded > 0 && <div className="tiny faint">为保持可读，只单独显示用量最大的 {MAX_ROOTS} 个顶层会话，其余 {model.folded} 个合并为「其他」。</div>}
          </Card>
          <div className="grid cols-2">
            <Card title="Thaliris 任务 → 会话" sub="通过交接关联到的会话数" flush>
              {model.tasks.length === 0 ? (
                <Empty title="这个范围内没有关联到 Thaliris 任务的会话" />
              ) : (
                <table className="tbl">
                  <tbody>
                    {model.tasks.map((t) => (
                      <tr key={t.id}>
                        <td className="ellipsis" style={{ maxWidth: 380 }}>
                          <Link href={`/thaliris/${t.id}`}>
                            <span className="sensitive">{t.label}</span>
                          </Link>
                        </td>
                        <td className="num">{t.sessions} 个会话</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </Card>
            <Card title="主要流向" sub={mode === 'tokens' ? 'token' : '工具调用'} flush>
              <table className="tbl">
                <tbody>
                  {[...model.links]
                    .filter((l) => l.source !== 'U')
                    .sort((a, b) => b.value - a.value)
                    .slice(0, 12)
                    .map((l) => {
                      const s = model.nodes.find((n) => n.id === l.source)!;
                      const t = model.nodes.find((n) => n.id === l.target)!;
                      return (
                        <tr key={`${l.source}>${l.target}`}>
                          <td className="ellipsis" style={{ maxWidth: 220 }}>
                            <span className={s.sens ? 'sensitive' : ''}>{s.label}</span>
                          </td>
                          <td className="faint">→</td>
                          <td className="ellipsis mono small" style={{ maxWidth: 180 }}>
                            {t.label}
                          </td>
                          <td className="num">{compact(l.value)}</td>
                        </tr>
                      );
                    })}
                </tbody>
              </table>
            </Card>
          </div>
          <div className="small muted">
            范围内用户输入 {int(model.prompts)} 次 · {model.roots} 个顶层会话有用量。点击会话节点打开会话详情。
          </div>
        </div>
      )}
    </Shell>
  );
}

type SN = SankeyNode<N, L>;
type SL = SankeyLink<N, L>;

function Sankey({ nodes, links, unit }: { nodes: N[]; links: L[]; unit: string }) {
  const [ref, width] = useWidth<HTMLDivElement>();
  const [hover, setHover] = useState<string | null>(null);
  const [, nav] = useLocation();
  const perCol = [0, 1, 2, 3].map((c) => nodes.filter((n) => n.col === c).length);
  const height = Math.max(380, Math.max(...perCol) * 24 + 40);
  const narrow = width < 720;
  const layout = useMemo(() => {
    if (!width) return null;
    const padL = narrow ? 8 : 150;
    const padR = narrow ? 8 : 190;
    const gen = sankey<N, L>()
      .nodeId((d) => d.id)
      .nodeWidth(10)
      .nodePadding(narrow ? 8 : 12)
      .nodeAlign(sankeyJustify)
      .nodeSort((a, b) => (b.value ?? 0) - (a.value ?? 0))
      .extent([
        [padL, 10],
        [width - padR, height - 10],
      ]);
    try {
      return gen({ nodes: nodes.map((n) => ({ ...n })), links: links.map((l) => ({ ...l })) });
    } catch {
      return null;
    }
  }, [nodes, links, width, height, narrow]);

  // Label collision avoidance: per column, larger nodes claim their label slot first; the rest show on hover.
  const shown = useMemo(() => {
    const out = new Set<string>();
    if (!layout) return out;
    const byCol = new Map<number, SN[]>();
    for (const n of layout.nodes) {
      const k = Math.round(n.x0 ?? 0);
      byCol.set(k, [...(byCol.get(k) ?? []), n]);
    }
    for (const col of byCol.values()) {
      const placed: number[] = [];
      for (const n of [...col].sort((a, b) => (b.value ?? 0) - (a.value ?? 0))) {
        const c = ((n.y0 ?? 0) + (n.y1 ?? 0)) / 2;
        if (placed.every((p) => Math.abs(p - c) >= 13)) {
          placed.push(c);
          out.add(n.id);
        }
      }
    }
    return out;
  }, [layout]);
  const hiddenLabels = layout ? layout.nodes.length - shown.size : 0;
  const path = sankeyLinkHorizontal<N, L>();
  const related = (l: SL) => {
    if (!hover) return true;
    const s = (l.source as SN).id;
    const t = (l.target as SN).id;
    return s === hover || t === hover;
  };
  return (
    <div ref={ref} style={{ marginTop: 10 }}>
      {layout && (
        <svg className="chart" width={width} height={height} onMouseLeave={() => { setHover(null); tip.hide(); }}>
          <g>
            {layout.links.map((l, i) => {
              const s = l.source as SN;
              const t = l.target as SN;
              return (
                <path
                  key={i}
                  d={path(l) ?? undefined}
                  fill="none"
                  stroke={t.kind === 'group' ? t.color : s.color}
                  strokeOpacity={related(l) ? (hover ? 0.55 : 0.32) : 0.06}
                  strokeWidth={Math.max(1, l.width ?? 1)}
                  onMouseMove={(e) => tip.show(e, <TipRows title={`${s.label} → ${t.label}`} rows={[{ k: unit, v: compact(l.value) }]} />)}
                  onMouseLeave={() => tip.hide()}
                />
              );
            })}
          </g>
          <g>
            {layout.nodes.map((n) => {
              const h = Math.max(1, (n.y1 ?? 0) - (n.y0 ?? 0));
              const leftSide = (n.x0 ?? 0) < width / 2;
              const label = n.label.length > 26 ? `${n.label.slice(0, 25)}…` : n.label;
              return (
                <g
                  key={n.id}
                  onMouseEnter={() => setHover(n.id)}
                  onMouseMove={(e) => tip.show(e, <TipRows title={<span className={n.sens ? 'sensitive' : ''}>{n.label}</span>} rows={[{ k: unit, v: compact(n.value ?? 0) }, ...(n.sub ? [{ k: '说明', v: n.sub }] : [])]} />)}
                  onMouseLeave={() => { setHover(null); tip.hide(); }}
                  onClick={() => { if (n.href) { tip.hide(); nav(n.href); } }}
                  style={{ cursor: n.href ? 'pointer' : 'default' }}
                >
                  <rect x={n.x0} y={n.y0} width={(n.x1 ?? 0) - (n.x0 ?? 0)} height={h} rx={2} fill={n.color} />
                  {!narrow && (shown.has(n.id) || hover === n.id) && (
                    <text
                      x={leftSide ? (n.x0 ?? 0) - 6 : (n.x1 ?? 0) + 6}
                      y={((n.y0 ?? 0) + (n.y1 ?? 0)) / 2}
                      dy="0.32em"
                      textAnchor={leftSide ? 'end' : 'start'}
                      className={n.sens ? 'sensitive' : ''}
                      style={{ fill: 'var(--ink-2)', fontSize: 11, paintOrder: 'stroke', stroke: 'var(--panel)', strokeWidth: 3, strokeLinejoin: 'round', pointerEvents: 'none' }}
                    >
                      {label}
                      <tspan style={{ fill: 'var(--ink-4)' }}> {compact(n.value ?? 0)}</tspan>
                    </text>
                  )}
                </g>
              );
            })}
          </g>
        </svg>
      )}
      {narrow && <div className="tiny faint">窄屏下隐藏节点标签，悬停/点按节点查看。</div>}
      {!narrow && hiddenLabels > 0 && <div className="tiny faint">{hiddenLabels} 个小节点的标签为避免重叠而隐藏，悬停节点查看。</div>}
    </div>
  );
}
