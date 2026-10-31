// Hand-rolled SVG charts: thin marks, 4px rounded data-ends, hairline grid, crosshair/tooltip hover.
import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { compact } from '../lib/format.ts';
import { TipRows, tip } from './ui.tsx';

export function useWidth<T extends HTMLElement>(): [React.RefObject<T | null>, number] {
  const ref = useRef<T>(null);
  const [w, setW] = useState(0);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    setW(el.clientWidth);
    const ro = new ResizeObserver(([e]) => setW(Math.floor(e.contentRect.width)));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return [ref, w];
}

export function niceTicks(max: number, count = 4): number[] {
  if (!(max > 0)) return [0, 1];
  const raw = max / count;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw) ?? raw;
  const top = Math.ceil(max / step) * step;
  const out: number[] = [];
  for (let v = 0; v <= top + step / 2; v += step) out.push(+v.toFixed(10));
  return out;
}

export interface Series {
  key: string;
  label: string;
  color: string;
}

/** Rounded-top rect path (4px data-end, square at the baseline). */
function topRounded(x: number, y: number, w: number, h: number, r: number) {
  r = Math.min(r, w / 2, h);
  return `M${x},${y + h}V${y + r}Q${x},${y} ${x + r},${y}H${x + w - r}Q${x + w},${y} ${x + w},${y + r}V${y + h}Z`;
}

// ------------------------------------------------------------------ stacked columns

export interface ColumnDatum {
  key: string;
  label: string; // axis label
  title?: string; // tooltip title
  values: Record<string, number | null>;
}

export function Columns({ data, series, height = 220, yFmt = compact, tipExtra, onSelect, emptyText = '此范围内没有数据', valueTag }: { data: ColumnDatum[]; series: Series[]; height?: number; yFmt?: (n: number) => string; tipExtra?: (d: ColumnDatum) => ReactNode; onSelect?: (d: ColumnDatum) => void; emptyText?: string; valueTag?: ReactNode }) {
  const [ref, width] = useWidth<HTMLDivElement>();
  const [hover, setHover] = useState<number | null>(null);
  const padL = 46, padR = 8, padT = 10, padB = 22;
  const iw = Math.max(0, width - padL - padR);
  const ih = height - padT - padB;
  const totals = data.map((d) => series.reduce((a, s) => a + (d.values[s.key] ?? 0), 0));
  const max = Math.max(0, ...totals);
  const ticks = niceTicks(max);
  const top = ticks[ticks.length - 1] || 1;
  const band = data.length ? iw / data.length : 0;
  const bw = Math.max(1, Math.min(24, band * 0.7));
  const y = (v: number) => padT + ih - (v / top) * ih;
  const labelEvery = Math.max(1, Math.ceil(46 / Math.max(1, band)));
  const allEmpty = data.length === 0 || max === 0;

  return (
    <div ref={ref} style={{ position: 'relative' }}>
      {width > 0 && (
        <svg className="chart" width={width} height={height} role="img" onMouseLeave={() => { setHover(null); tip.hide(); }}>
          <g className="grid">
            {ticks.map((t) => (
              <g key={t}>
                <line x1={padL} x2={width - padR} y1={y(t)} y2={y(t)} />
                <text x={padL - 6} y={y(t)} dy="0.32em" textAnchor="end">
                  {yFmt(t)}
                </text>
              </g>
            ))}
          </g>
          {hover !== null && <rect className="hoverband" x={padL + hover * band} y={padT} width={band} height={ih} />}
          {data.map((d, i) => {
            let acc = 0;
            const x = padL + i * band + (band - bw) / 2;
            const segs = series.map((s) => ({ s, v: d.values[s.key] ?? 0 })).filter((x) => x.v > 0);
            return (
              <g key={d.key}>
                {segs.map(({ s, v }, j) => {
                  const y0 = y(acc);
                  acc += v;
                  const y1 = y(acc);
                  const isTop = j === segs.length - 1;
                  const gap = j > 0 && y0 - y1 > 3 ? 1.5 : 0; // 2px surface gap between stacked fills
                  const h = Math.max(isTop ? 1 : 0, y0 - y1 - gap);
                  return isTop ? <path key={s.key} d={topRounded(x, y0 - gap - h, bw, h, 3)} fill={s.color} /> : <rect key={s.key} x={x} y={y0 - gap - h} width={bw} height={h} fill={s.color} />;
                })}
              </g>
            );
          })}
          <line className="baseline" x1={padL} x2={width - padR} y1={padT + ih + 0.5} y2={padT + ih + 0.5} />
          {data.map((d, i) =>
            i % labelEvery === 0 ? (
              <text key={d.key} x={padL + i * band + band / 2} y={height - 6} textAnchor="middle">
                {d.label}
              </text>
            ) : null,
          )}
          {/* hit targets: the whole band, larger than the mark */}
          {data.map((d, i) => (
            <rect
              key={d.key}
              x={padL + i * band}
              y={padT}
              width={band}
              height={ih}
              fill="transparent"
              style={{ cursor: onSelect ? 'pointer' : 'default' }}
              onClick={onSelect ? () => onSelect(d) : undefined}
              onMouseMove={(e) => {
                setHover(i);
                tip.show(
                  e,
                  <>
                    <TipRows
                      title={d.title ?? d.label}
                      rows={[
                        ...series
                          .slice()
                          .reverse()
                          .filter((s) => d.values[s.key] !== undefined)
                          .map((s) => ({ k: s.label, v: d.values[s.key] === null ? '未知' : yFmt(d.values[s.key] as number), color: s.color })),
                        ...(series.length > 1 ? [{ k: <b>合计</b>, v: <b>{yFmt(totals[i])}</b> }] : []),
                      ]}
                    />
                    {tipExtra?.(d)}
                    {valueTag && <div className="tiny muted" style={{ marginTop: 4 }}>{valueTag}</div>}
                  </>,
                );
              }}
            />
          ))}
        </svg>
      )}
      {allEmpty && width > 0 && (
        <div className="empty" style={{ position: 'absolute', inset: 0, display: 'grid', placeItems: 'center', pointerEvents: 'none' }}>
          {emptyText}
        </div>
      )}
    </div>
  );
}

// ------------------------------------------------------------------ time lines

export interface LineSeries extends Series {
  points: { t: number; v: number }[];
  dashed?: boolean;
}

export function TimeLines({ series, height = 220, yMax, yFmt = (n) => String(n), xFmt, refLines = [], emptyText = '没有历史数据' }: { series: LineSeries[]; height?: number; yMax?: number; yFmt?: (n: number) => string; xFmt: (t: number) => string; refLines?: { v: number; label: string }[]; emptyText?: string }) {
  const [ref, width] = useWidth<HTMLDivElement>();
  const [hx, setHx] = useState<number | null>(null);
  const padL = 40, padR = 12, padT = 10, padB = 22;
  const iw = Math.max(0, width - padL - padR);
  const ih = height - padT - padB;
  const all = series.flatMap((s) => s.points);
  const t0 = Math.min(...all.map((p) => p.t));
  const t1 = Math.max(...all.map((p) => p.t));
  const vmax = yMax ?? Math.max(1, ...all.map((p) => p.v));
  const ticks = yMax ? [0, yMax / 4, yMax / 2, (yMax * 3) / 4, yMax] : niceTicks(vmax);
  const top = ticks[ticks.length - 1] || 1;
  const span = t1 - t0 || 1;
  const x = (t: number) => padL + ((t - t0) / span) * iw;
  const y = (v: number) => padT + ih - (Math.min(v, top) / top) * ih;
  const xticks = useMemo(() => {
    if (!all.length) return [];
    const n = Math.max(2, Math.min(7, Math.floor(iw / 90)));
    return Array.from({ length: n }, (_, i) => t0 + (span * i) / (n - 1));
  }, [t0, span, iw, all.length]);

  const onMove = useCallback(
    (e: React.MouseEvent<SVGRectElement>) => {
      const r = (e.currentTarget as SVGRectElement).getBoundingClientRect();
      const t = t0 + ((e.clientX - r.left) / r.width) * span;
      setHx(t);
      const rows = series.map((s) => {
        let best: { t: number; v: number } | undefined;
        for (const p of s.points) if (p.t <= t && (!best || p.t > best.t)) best = p;
        return { k: s.label, v: best ? yFmt(best.v) : '—', color: s.color };
      });
      tip.show(e, <TipRows title={xFmt(t)} rows={rows} />);
    },
    [series, t0, span, xFmt, yFmt],
  );

  if (!all.length)
    return (
      <div ref={ref} className="empty" style={{ height }}>
        {emptyText}
      </div>
    );
  return (
    <div ref={ref}>
      {width > 0 && (
        <svg className="chart" width={width} height={height} onMouseLeave={() => { setHx(null); tip.hide(); }}>
          <g className="grid">
            {ticks.map((t) => (
              <g key={t}>
                <line x1={padL} x2={width - padR} y1={y(t)} y2={y(t)} />
                <text x={padL - 6} y={y(t)} dy="0.32em" textAnchor="end">
                  {yFmt(t)}
                </text>
              </g>
            ))}
          </g>
          {refLines.map((r) => (
            <g key={r.label}>
              <line x1={padL} x2={width - padR} y1={y(r.v)} y2={y(r.v)} stroke="var(--crit)" strokeWidth={1} opacity={0.6} />
              <text x={width - padR} y={y(r.v) - 4} textAnchor="end">
                {r.label}
              </text>
            </g>
          ))}
          {series.map((s) => {
            if (!s.points.length) return null;
            // step-after: a quota reading holds until the next observation
            let d = '';
            s.points.forEach((p, i) => {
              d += i === 0 ? `M${x(p.t)},${y(p.v)}` : `H${x(p.t)}V${y(p.v)}`;
            });
            const last = s.points[s.points.length - 1];
            return (
              <g key={s.key}>
                <path d={d} fill="none" stroke={s.color} strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" strokeDasharray={s.dashed ? '5 4' : undefined} />
                <circle cx={x(last.t)} cy={y(last.v)} r={4} fill={s.color} stroke="var(--panel)" strokeWidth={2} />
              </g>
            );
          })}
          <line className="baseline" x1={padL} x2={width - padR} y1={padT + ih + 0.5} y2={padT + ih + 0.5} />
          {xticks.map((t, i) => (
            <text key={i} x={x(t)} y={height - 6} textAnchor={i === 0 ? 'start' : i === xticks.length - 1 ? 'end' : 'middle'}>
              {xFmt(t)}
            </text>
          ))}
          {hx !== null && <line className="crosshair" x1={x(hx)} x2={x(hx)} y1={padT} y2={padT + ih} />}
          <rect x={padL} y={padT} width={iw} height={ih} fill="transparent" onMouseMove={onMove} />
        </svg>
      )}
    </div>
  );
}

// ------------------------------------------------------------------ stacked area over an index (context composition)

export function StackArea({ rows, series, height = 240, limit, limitLabel, selected, onSelect, xLabel, tipFor, yFmt = compact }: { rows: Record<string, number>[]; series: Series[]; height?: number; limit?: (i: number) => number | undefined; limitLabel?: string; selected?: number; onSelect?: (i: number) => void; xLabel: (i: number) => string; tipFor?: (i: number) => ReactNode; yFmt?: (n: number) => string }) {
  const [ref, width] = useWidth<HTMLDivElement>();
  const [hi, setHi] = useState<number | null>(null);
  const padL = 46, padR = 10, padT = 12, padB = 22;
  const iw = Math.max(0, width - padL - padR);
  const ih = height - padT - padB;
  const n = rows.length;
  const totals = rows.map((r) => series.reduce((a, s) => a + (r[s.key] ?? 0), 0));
  const limits = limit ? rows.map((_, i) => limit(i) ?? 0) : [];
  const ticks = niceTicks(Math.max(1, ...totals, ...limits));
  const top = ticks[ticks.length - 1];
  const x = (i: number) => padL + (n <= 1 ? iw / 2 : (i / (n - 1)) * iw);
  const y = (v: number) => padT + ih - (v / top) * ih;

  const paths = useMemo(() => {
    const out: { key: string; d: string; color: string }[] = [];
    if (!n || !width) return out;
    const base = new Array(n).fill(0);
    for (const s of series) {
      const lo = base.slice();
      for (let i = 0; i < n; i++) base[i] += rows[i][s.key] ?? 0;
      let d = '';
      for (let i = 0; i < n; i++) d += `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(base[i]).toFixed(1)}`;
      for (let i = n - 1; i >= 0; i--) d += `L${x(i).toFixed(1)},${y(lo[i]).toFixed(1)}`;
      out.push({ key: s.key, d: d + 'Z', color: s.color });
    }
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rows, series, width, top]);

  const limitPath = useMemo(() => {
    if (!limit || !n || !width) return '';
    let d = '';
    let pen = false;
    for (let i = 0; i < n; i++) {
      const v = limit(i);
      if (v === undefined) {
        pen = false;
        continue;
      }
      d += `${pen ? 'L' : 'M'}${x(i).toFixed(1)},${y(v).toFixed(1)}`;
      pen = true;
    }
    return d;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rows, width, top, limit]);

  const idxAt = (e: React.MouseEvent<SVGRectElement>) => {
    const r = (e.currentTarget as SVGRectElement).getBoundingClientRect();
    return Math.max(0, Math.min(n - 1, Math.round(((e.clientX - r.left) / r.width) * (n - 1))));
  };

  return (
    <div ref={ref}>
      {width > 0 && n > 0 && (
        <svg className="chart" width={width} height={height} onMouseLeave={() => { setHi(null); tip.hide(); }}>
          <g className="grid">
            {ticks.map((t) => (
              <g key={t}>
                <line x1={padL} x2={width - padR} y1={y(t)} y2={y(t)} />
                <text x={padL - 6} y={y(t)} dy="0.32em" textAnchor="end">
                  {yFmt(t)}
                </text>
              </g>
            ))}
          </g>
          {paths.map((p) => (
            <path key={p.key} d={p.d} fill={p.color} opacity={0.82} />
          ))}
          {limitPath && <path d={limitPath} fill="none" stroke="var(--ink)" strokeWidth={1.5} opacity={0.7} />}
          {limitPath && limitLabel && (
            <text x={width - padR} y={y(limits[n - 1] || 0) - 5} textAnchor="end" style={{ fill: 'var(--ink-2)' }}>
              {limitLabel}
            </text>
          )}
          <line className="baseline" x1={padL} x2={width - padR} y1={padT + ih + 0.5} y2={padT + ih + 0.5} />
          {[0, Math.floor((n - 1) / 2), n - 1].filter((v, i, a) => a.indexOf(v) === i).map((i, k, a) => (
            <text key={i} x={x(i)} y={height - 6} textAnchor={k === 0 ? 'start' : k === a.length - 1 ? 'end' : 'middle'}>
              {xLabel(i)}
            </text>
          ))}
          {selected !== undefined && selected < n && (
            <g>
              <line x1={x(selected)} x2={x(selected)} y1={padT} y2={padT + ih} stroke="var(--accent)" strokeWidth={2} />
              <circle cx={x(selected)} cy={y(totals[selected])} r={4.5} fill="var(--accent)" stroke="var(--panel)" strokeWidth={2} />
            </g>
          )}
          {hi !== null && <line className="crosshair" x1={x(hi)} x2={x(hi)} y1={padT} y2={padT + ih} />}
          <rect
            x={padL}
            y={padT}
            width={iw}
            height={ih}
            fill="transparent"
            style={{ cursor: onSelect ? 'pointer' : 'default' }}
            onMouseMove={(e) => {
              const i = idxAt(e);
              setHi(i);
              tip.show(
                e,
                tipFor ? tipFor(i) : <TipRows title={xLabel(i)} rows={series.slice().reverse().map((s) => ({ k: s.label, v: yFmt(rows[i][s.key] ?? 0), color: s.color }))} />,
              );
            }}
            onClick={(e) => onSelect?.(idxAt(e))}
          />
        </svg>
      )}
    </div>
  );
}

// ------------------------------------------------------------------ horizontal stacked bar (single composition)

export function StackBar({ parts, total, height = 14 }: { parts: { key: string; label: string; v: number; color: string; note?: string }[]; total?: number; height?: number }) {
  const sum = total ?? parts.reduce((a, p) => a + p.v, 0);
  return (
    <div style={{ display: 'flex', gap: 2, height, borderRadius: 4, overflow: 'hidden', background: 'var(--grid)' }}>
      {parts
        .filter((p) => p.v > 0)
        .map((p) => (
          <div
            key={p.key}
            style={{ width: `${(p.v / (sum || 1)) * 100}%`, background: p.color, minWidth: 2 }}
            onMouseMove={(e) => tip.show(e, <TipRows title={p.label} rows={[{ k: 'token', v: compact(p.v) }, { k: '占比', v: `${((p.v / (sum || 1)) * 100).toFixed(1)}%` }]} />)}
            onMouseLeave={() => tip.hide()}
          />
        ))}
    </div>
  );
}

/** 24-point sparkline in a de-emphasis hue. */
export function Spark({ values, width = 90, height = 22, color = 'var(--accent)' }: { values: number[]; width?: number; height?: number; color?: string }) {
  if (values.length < 2) return null;
  const max = Math.max(...values) || 1;
  const d = values.map((v, i) => `${i ? 'L' : 'M'}${((i / (values.length - 1)) * (width - 4) + 2).toFixed(1)},${(height - 2 - (v / max) * (height - 4)).toFixed(1)}`).join('');
  return (
    <svg width={width} height={height} className="chart" aria-hidden="true">
      <path d={d} fill="none" stroke={color} strokeWidth={1.5} strokeLinejoin="round" strokeLinecap="round" />
    </svg>
  );
}
