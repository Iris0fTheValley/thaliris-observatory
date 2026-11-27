import { useEffect, useState, useSyncExternalStore } from 'react';
import type { ReactNode } from 'react';
import type { Cost, Harness, Num, Provenance, SessionStatus } from '../lib/api.ts';
import { compact, usd } from '../lib/format.ts';
import { usePrefs } from '../lib/store.ts';
import { IconAlert } from './icons.tsx';

export function Card({ title, sub, actions, children, flush, className, style }: { title?: ReactNode; sub?: ReactNode; actions?: ReactNode; children?: ReactNode; flush?: boolean; className?: string; style?: React.CSSProperties }) {
  return (
    <section className={`card ${className ?? ''}`} style={style}>
      {(title || actions) && (
        <header className="card-head">
          {title && <h3>{title}</h3>}
          {sub && <span className="sub">{sub}</span>}
          <span className="grow" />
          {actions}
        </header>
      )}
      <div className={`card-body ${flush ? 'flush' : ''}`}>{children}</div>
    </section>
  );
}

const PROV_LABEL: Record<Provenance, string> = { native: '原生', estimate: '估算', unknown: '未知' };
const PROV_HELP: Record<Provenance, string> = {
  native: '原生：由 harness 自身记录/上报的数值',
  estimate: '估算：由 Observatory 推算（价格表、字节数/4 等），不是 harness 上报值',
  unknown: '未知：没有可靠来源，不显示为 0',
};

/** Provenance marker. Every number on screen is paired with one (or its column header carries it). */
export function Prov({ p, note }: { p: Provenance; note?: string }) {
  return (
    <span className={`prov prov-${p}`} title={note ? `${PROV_HELP[p]}\n${note}` : PROV_HELP[p]}>
      {PROV_LABEL[p]}
    </span>
  );
}

/** A provenance-aware value. Unknown renders as 未知, never 0. */
export function Val({ v, p, fmt = compact, note, hideTag, className }: { v: number | null | undefined; p: Provenance; fmt?: (n: number) => string; note?: string; hideTag?: boolean; className?: string }) {
  if (v === null || v === undefined || p === 'unknown')
    return (
      <span className={`val-unknown ${className ?? ''}`} title={note ?? PROV_HELP.unknown}>
        未知{!hideTag && <> <Prov p="unknown" note={note} /></>}
      </span>
    );
  return (
    <span className={`num ${className ?? ''}`} title={note}>
      {fmt(v)}
      {!hideTag && <> <Prov p={p} note={note} /></>}
    </span>
  );
}

export const NumVal = ({ n, fmt, hideTag }: { n: Num; fmt?: (n: number) => string; hideTag?: boolean }) => <Val v={n.value} p={n.provenance} note={n.note} fmt={fmt} hideTag={hideTag} />;

/** Cost: always labelled 估算 when it is an estimate. */
export const CostVal = ({ c, hideTag }: { c: Cost | undefined; hideTag?: boolean }) =>
  c ? <Val v={c.usd} p={c.provenance} fmt={usd} note={c.note} hideTag={hideTag} /> : <Val v={null} p="unknown" />;

/** Tokens from transcripts are harness-reported (native). */
export const Tok = ({ n, hideTag }: { n: number | null | undefined; hideTag?: boolean }) => <Val v={n} p={n === null || n === undefined ? 'unknown' : 'native'} hideTag={hideTag} />;

export function Stat({ label, value, foot, sm }: { label: ReactNode; value: ReactNode; foot?: ReactNode; sm?: boolean }) {
  return (
    <div className="stat">
      <div className="label">{label}</div>
      <div className={`value ${sm ? 'sm' : ''}`}>{value}</div>
      {foot && <div className="foot">{foot}</div>}
    </div>
  );
}

const STATUS_LABEL: Record<SessionStatus, string> = { live: '运行中', idle: '空闲', ended: '已结束', unknown: '未知' };
export function StatusDot({ s, pulse }: { s: SessionStatus; pulse?: boolean }) {
  return <span className={`sdot ${s} ${pulse && s === 'live' ? 'pulse' : ''}`} title={STATUS_LABEL[s]} aria-label={STATUS_LABEL[s]} />;
}
export function StatusChip({ s, source }: { s: SessionStatus; source?: string }) {
  const cls = s === 'live' ? 'good' : s === 'idle' ? 'warn' : '';
  return (
    <span className={`chip ${cls}`} title={source ? `判定来源：${source}` : undefined}>
      <StatusDot s={s} /> {STATUS_LABEL[s]}
    </span>
  );
}

export function HarnessTag({ h }: { h: Harness; short?: boolean }) {
  return (
    <span className={`htag ${h}`}>
      <i />
      {{ codex: 'Codex', claude: 'Claude', antigravity: 'Antigravity' }[h]}
    </span>
  );
}

export function Seg<T extends string>({ value, options, onChange, label }: { value: T; options: { v: T; l: ReactNode }[]; onChange: (v: T) => void; label?: string }) {
  return (
    <div className="seg" role="radiogroup" aria-label={label}>
      {options.map((o) => (
        <button key={o.v} role="radio" aria-checked={value === o.v} className={value === o.v ? 'on' : ''} onClick={() => onChange(o.v)}>
          {o.l}
        </button>
      ))}
    </div>
  );
}

export function Empty({ title, children }: { title: ReactNode; children?: ReactNode }) {
  return (
    <div className="empty">
      <b>{title}</b>
      {children}
    </div>
  );
}

export function Loading({ rows = 4, h = 18 }: { rows?: number; h?: number }) {
  return (
    <div style={{ padding: 14, display: 'flex', flexDirection: 'column', gap: 10 }} aria-busy="true" aria-label="加载中">
      {Array.from({ length: rows }, (_, i) => (
        <div key={i} className="skel" style={{ height: h, width: `${92 - ((i * 17) % 35)}%` }} />
      ))}
    </div>
  );
}

export function ErrorBox({ error }: { error: unknown }) {
  return (
    <div className="errbox row">
      <IconAlert width={16} height={16} /> 加载失败：<Sens>{error instanceof Error ? error.message : String(error)}</Sens>
    </div>
  );
}

/** Wrap content that comes from the user's transcripts/projects; hidden in 演示模式. */
export function Sens({ children, className, title }: { children: ReactNode; className?: string; title?: string }) {
  const { privacy } = usePrefs();
  return <span className={`sensitive ${className ?? ''}`} title={privacy ? undefined : title}>{privacy ? '内容已隐藏' : children}</span>;
}

export function CellBar({ frac, color }: { frac: number; color?: string }) {
  return (
    <div className="cellbar">
      <i style={{ width: `${Math.max(0, Math.min(1, frac)) * 100}%`, background: color }} />
    </div>
  );
}

export function Legend({ items, onToggle, off }: { items: { key: string; label: ReactNode; color: string; line?: boolean }[]; onToggle?: (k: string) => void; off?: Set<string> }) {
  return (
    <div className="legend">
      {items.map((i) => (
        <span key={i.key} className={`li ${onToggle ? 'toggle' : ''} ${off?.has(i.key) ? 'off' : ''}`} onClick={onToggle ? () => onToggle(i.key) : undefined} role={onToggle ? 'button' : undefined}>
          <i className={i.line ? 'ln' : 'sw'} style={{ background: i.color }} />
          {i.label}
        </span>
      ))}
    </div>
  );
}

// ------------------------------------------------------------------ tooltip (one global layer)

interface TipState {
  x: number;
  y: number;
  content: ReactNode;
}
let tipState: TipState | null = null;
const tipSubs = new Set<() => void>();
export const tip = {
  show(e: { clientX: number; clientY: number }, content: ReactNode) {
    tipState = { x: e.clientX, y: e.clientY, content };
    tipSubs.forEach((f) => f());
  },
  hide() {
    if (!tipState) return;
    tipState = null;
    tipSubs.forEach((f) => f());
  },
};
export function TooltipLayer() {
  const s = useSyncExternalStore(
    (f) => {
      tipSubs.add(f);
      return () => tipSubs.delete(f);
    },
    () => tipState,
  );
  const [size, setSize] = useState({ w: 0, h: 0 });
  const [el, setEl] = useState<HTMLDivElement | null>(null);
  useEffect(() => {
    if (el) setSize({ w: el.offsetWidth, h: el.offsetHeight });
  }, [el, s]);
  if (!s) return null;
  const pad = 14;
  let left = s.x + pad;
  let top = s.y + pad;
  if (left + size.w > window.innerWidth - 8) left = s.x - size.w - pad;
  if (top + size.h > window.innerHeight - 8) top = s.y - size.h - pad;
  return (
    <div className="tip" ref={setEl} style={{ left: Math.max(8, left), top: Math.max(8, top) }}>
      {s.content}
    </div>
  );
}

export function TipRows({ title, rows }: { title?: ReactNode; rows: { k: ReactNode; v: ReactNode; color?: string }[] }) {
  return (
    <>
      {title && <div className="tip-title">{title}</div>}
      {rows.map((r, i) => (
        <div className="tip-row" key={i}>
          <span className="k">
            {r.color && <i className="sw" style={{ background: r.color }} />}
            {r.k}
          </span>
          <span className="num">{r.v}</span>
        </div>
      ))}
    </>
  );
}

export function CopyText({ text, children }: { text: string; children?: ReactNode }) {
  const [ok, setOk] = useState(false);
  return (
    <button
      className="linkbtn"
      onClick={() => {
        navigator.clipboard?.writeText(text).then(() => {
          setOk(true);
          setTimeout(() => setOk(false), 1200);
        });
      }}
      title="复制"
    >
      {ok ? '已复制' : (children ?? '复制')}
    </button>
  );
}
