// Command palette (Ctrl/⌘+K or "/"): jump to any view, session, Thaliris task or run; toggle theme / demo mode.
import { useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { useLocation } from 'wouter';
import { useRuns, useSessionSearch, useTasks } from '../lib/api.ts';
import { ago, baseName, sessionName, trunc } from '../lib/format.ts';
import { prefs } from '../lib/store.ts';
import type { Theme } from '../lib/store.ts';
import { HarnessTag, Sens, StatusDot } from './ui.tsx';
import { sessionHref } from './domain.tsx';
import { IconSearch } from './icons.tsx';

export interface NavItem {
  href: string;
  label: string;
}

interface Item {
  key: string;
  group: string;
  label: ReactNode;
  hay: string;
  meta?: ReactNode;
  rank: number;
  run: () => void;
}

const isTyping = (t: EventTarget | null) => t instanceof HTMLElement && (t.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(t.tagName));

export function usePaletteHotkey(setOpen: (f: (o: boolean) => boolean) => void) {
  useEffect(() => {
    const on = (e: KeyboardEvent) => {
      if ((e.key === 'k' || e.key === 'K') && (e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        setOpen((o) => !o);
      } else if (e.key === '/' && !e.ctrlKey && !e.metaKey && !e.altKey && !isTyping(e.target)) {
        e.preventDefault();
        setOpen(() => true);
      }
    };
    window.addEventListener('keydown', on);
    return () => window.removeEventListener('keydown', on);
  }, [setOpen]);
}

export function Palette({ nav: views, onClose }: { nav: NavItem[]; onClose: () => void }) {
  const [, navigate] = useLocation();
  const [q, setQ] = useState('');
  const [sel, setSel] = useState(0);
  // sessions are searched on the server (lean rows, ≤ 40); with an empty query the running/idle ones are shown
  const [dq, setDq] = useState('');
  useEffect(() => {
    // the server matches one substring: send the longest term, the client then requires every term
    const t = window.setTimeout(() => setDq(q.trim().split(/\s+/).sort((a, b) => b.length - a.length)[0] ?? ''), 200);
    return () => clearTimeout(t);
  }, [q]);
  const ss = useSessionSearch(dq);
  const tasks = useTasks();
  const runs = useRuns();
  const listRef = useRef<HTMLDivElement>(null);
  const go = (href: string) => () => {
    onClose();
    navigate(href);
  };

  const all = useMemo<Item[]>(() => {
    const now = Date.now();
    const out: Item[] = views.map((v, i) => ({ key: `v:${v.href}`, group: '视图', label: v.label, hay: `${v.label} ${v.href}`, rank: 1000 - i, run: go(v.href) }));
    const next: Record<Theme, Theme> = { system: 'dark', dark: 'light', light: 'system' };
    out.push(
      { key: 'a:theme', group: '操作', label: '切换主题（跟随系统 → 深色 → 浅色）', hay: 'theme 主题 深色 浅色 dark light', rank: 500, run: () => prefs.set({ theme: next[prefs.get().theme] }) },
      { key: 'a:privacy', group: '操作', label: '切换演示模式（隐藏用户内容）', hay: 'privacy demo 演示模式 隐藏', rank: 499, run: () => { prefs.set({ privacy: !prefs.get().privacy }); onClose(); } },
    );
    for (const t of tasks.data ?? [])
      out.push({
        key: `t:${t.id}`,
        group: 'Thaliris 任务',
        label: <Sens>{t.goal ?? t.id}</Sens>,
        hay: `${t.goal ?? ''} ${t.milestone ?? ''} ${t.id} ${t.status} ${t.workspace}`,
        meta: <span className="chip">{t.status}</span>,
        rank: (t.status === 'ACTIVE' ? 300 : 100) + (t.updatedAt ? Math.max(0, 50 - (now - Date.parse(t.updatedAt)) / 864e5) : 0),
        run: go(`/thaliris/${t.id}`),
      });
    for (const s of ss.data ?? [])
      out.push({
        key: `s:${s.harness}:${s.id}`,
        group: s.parentId ? '子代理会话' : '会话',
        label: (
          <span className="row" style={{ gap: 6, minWidth: 0 }}>
            <StatusDot s={s.status} />
            <Sens className="ellipsis">{sessionName(s)}</Sens>
          </span>
        ),
        hay: `${s.title ?? ''} ${s.id} ${s.project} ${s.model ?? ''} ${s.agentRole ?? ''} ${s.agentNickname ?? ''}`,
        meta: (
          <span className="row small muted" style={{ gap: 8 }}>
            <HarnessTag h={s.harness} short />
            <Sens>{baseName(s.project)}</Sens>
            <span className="nowrap">{ago(s.lastActivityAt, now)}</span>
          </span>
        ),
        rank: (s.status === 'live' ? 400 : s.status === 'idle' ? 350 : 0) + (s.parentId ? 0 : 20) + Math.max(0, 60 - (now - Date.parse(s.lastActivityAt)) / 864e5),
        run: go(sessionHref(s)),
      });
    for (const r of runs.data ?? [])
      out.push({ key: `r:${r.id}`, group: 'Runs', label: <span className="mono">{r.id}</span>, hay: `${r.id} ${r.prompt} ${r.cwd}`, meta: <Sens className="small muted">{trunc(r.prompt, 50)}</Sens>, rank: 200, run: go(`/runs/${r.id}`) });
    return out;
  }, [views, ss.data, tasks.data, runs.data]); // eslint-disable-line react-hooks/exhaustive-deps

  const results = useMemo(() => {
    const terms = q.trim().toLowerCase().split(/\s+/).filter(Boolean);
    const hits = terms.length ? all.filter((it) => terms.every((t) => it.hay.toLowerCase().includes(t))) : all.filter((it) => it.group === '视图' || it.group === '操作' || it.rank >= 300);
    return hits.sort((a, b) => b.rank - a.rank).slice(0, 50);
  }, [all, q]);

  useEffect(() => setSel(0), [q]);
  useEffect(() => {
    listRef.current?.querySelector(`[data-i="${sel}"]`)?.scrollIntoView({ block: 'nearest' });
  }, [sel]);

  const onKey = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape') onClose();
    else if (e.key === 'ArrowDown') {
      e.preventDefault();
      setSel((i) => Math.min(results.length - 1, i + 1));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setSel((i) => Math.max(0, i - 1));
    } else if (e.key === 'Enter') {
      e.preventDefault();
      results[sel]?.run();
    }
  };

  return (
    <div className="palette-scrim" onMouseDown={onClose}>
      <div className="palette" role="dialog" aria-modal="true" aria-label="快速跳转" onMouseDown={(e) => e.stopPropagation()}>
        <div className="palette-input">
          <IconSearch />
          <input autoFocus placeholder="搜索视图、会话、任务、Run（标题 / id / 项目 / 模型）" value={q} onChange={(e) => setQ(e.target.value)} onKeyDown={onKey} aria-label="搜索" />
          <kbd>Esc</kbd>
        </div>
        <div className="palette-list" ref={listRef} role="listbox">
          {results.length === 0 && <div className="empty small">没有匹配项</div>}
          {results.map((it, i) => (
            <div key={it.key} data-i={i} role="option" aria-selected={i === sel} className={`palette-item ${i === sel ? 'on' : ''}`} onMouseMove={() => setSel(i)} onClick={() => it.run()}>
              <span className="palette-kind">{it.group}</span>
              <span className="ellipsis grow">{it.label}</span>
              <span className="hide-sm">{it.meta}</span>
            </div>
          ))}
        </div>
        <div className="palette-foot tiny muted">↑↓ 选择 · Enter 打开 · Ctrl/⌘+K 或 / 随时打开</div>
      </div>
    </div>
  );
}
