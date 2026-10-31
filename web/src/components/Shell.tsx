import { useCallback, useState } from 'react';
import type { ReactNode } from 'react';
import { Link, useLocation } from 'wouter';
import { useOverview } from '../lib/api.ts';
import { prefs, useLive, usePrefs } from '../lib/store.ts';
import type { Theme } from '../lib/store.ts';
import {
  IconCoins, IconDatabase, IconDispatch, IconEye, IconEyeOff, IconFlow, IconGauge, IconMenu, IconMonitor, IconMoon, IconPlay, IconRadar, IconSessions, IconSun, IconWrench,
} from './icons.tsx';
import { TooltipLayer } from './ui.tsx';
import { Palette, usePaletteHotkey } from './Palette.tsx';
import { IndexBanner } from './IndexBanner.tsx';
import { IconSearch } from './icons.tsx';

let navFlat: { href: string; label: string }[] | undefined;
const NAV_FLAT = () => (navFlat ??= NAV.flatMap((g) => g.items.map((i) => ({ href: i.href, label: i.label }))));

const NAV: { group: string; items: { href: string; label: string; icon: (p: React.SVGProps<SVGSVGElement>) => ReactNode; badge?: 'live' | 'tasks' | 'runs' }[] }[] = [
  {
    group: '观察',
    items: [
      { href: '/', label: '总览', icon: IconRadar, badge: 'live' },
      { href: '/sessions', label: '会话', icon: IconSessions },
      { href: '/thaliris', label: 'Thaliris 调度', icon: IconDispatch, badge: 'tasks' },
      { href: '/flow', label: '数据流向', icon: IconFlow },
    ],
  },
  {
    group: '消耗',
    items: [
      { href: '/usage', label: '消耗', icon: IconCoins },
      { href: '/quota', label: '额度', icon: IconGauge },
      { href: '/tools', label: '工具调用', icon: IconWrench },
    ],
  },
  {
    group: '控制',
    items: [
      { href: '/runs', label: '控制 / Runs', icon: IconPlay, badge: 'runs' },
      { href: '/health', label: '数据源 / 健康', icon: IconDatabase },
    ],
  },
];

function Logo() {
  return (
    <svg className="brand-mark" viewBox="0 0 32 32" aria-hidden="true">
      <rect width="32" height="32" rx="8" fill="var(--raised)" />
      <circle cx="16" cy="16" r="9" fill="none" stroke="var(--s1)" strokeWidth="2.2" />
      <path d="M16 16 L22.4 9.6" stroke="var(--s1)" strokeWidth="2" strokeLinecap="round" />
      <circle cx="16" cy="16" r="3" fill="var(--s2)" />
    </svg>
  );
}

export function Shell({ title, crumbs, actions, children, flush }: { title: ReactNode; crumbs?: ReactNode; actions?: ReactNode; children: ReactNode; flush?: boolean }) {
  const [loc] = useLocation();
  const [open, setOpen] = useState(false);
  const [pal, setPalRaw] = useState(false);
  const setPal = useCallback((f: (o: boolean) => boolean) => setPalRaw(f), []);
  usePaletteHotkey(setPal);
  const p = usePrefs();
  const live = useLive();
  const ov = useOverview('24h');
  const liveCount = ov.data?.live.filter((s) => s.status === 'live').length;
  const activeTasks = ov.data?.thaliris.filter((t) => t.status === 'ACTIVE').length;
  const activeRuns = ov.data?.runs.filter((r) => r.status === 'running' || r.status === 'starting').length;
  const prog = live.progress ?? ov.data?.indexing;
  const isActive = (href: string) => (href === '/' ? loc === '/' : loc === href || loc.startsWith(`${href}/`));
  const nextTheme: Record<Theme, Theme> = { system: 'dark', dark: 'light', light: 'system' };
  const ThemeIcon = p.theme === 'dark' ? IconMoon : p.theme === 'light' ? IconSun : IconMonitor;
  const themeLabel = p.theme === 'dark' ? '深色' : p.theme === 'light' ? '浅色' : '跟随系统';

  return (
    <div className={`shell ${open ? 'nav-open' : ''}`}>
      <aside className="sidebar">
        <div className="brand">
          <Logo />
          <div className="brand-text">
            <div className="brand-name">Thaliris Observatory</div>
            <div className="brand-sub">本地多 harness 观测与控制</div>
          </div>
        </div>
        <button className="palette-btn" onClick={() => setPalRaw(true)} title="快速跳转 (Ctrl/⌘+K 或 /)">
          <IconSearch />
          <span className="label">跳转…</span>
          <kbd className="label">⌘K</kbd>
        </button>
        <nav className="nav" aria-label="主导航">
          {NAV.map((g) => (
            <div key={g.group}>
              <div className="nav-group">{g.group}</div>
              {g.items.map((it) => {
                const Icon = it.icon;
                const badge = it.badge === 'live' ? liveCount : it.badge === 'tasks' ? activeTasks : it.badge === 'runs' ? activeRuns : undefined;
                return (
                  <Link key={it.href} href={it.href} className={isActive(it.href) ? 'active' : ''} onClick={() => setOpen(false)} title={it.label}>
                    <Icon />
                    <span>{it.label}</span>
                    {!!badge && <em className={`nav-badge ${it.badge === 'live' ? 'live' : ''}`} style={{ fontStyle: 'normal' }}>{badge}</em>}
                  </Link>
                );
              })}
            </div>
          ))}
        </nav>
        <div className="sidebar-foot">
          <div className="row small" title={live.connected ? '实时事件流已连接 (/api/events)' : '实时事件流断开，正在重连'}>
            <span className={`sdot ${live.connected ? 'live pulse' : 'err'}`} />
            <span className="label muted">{live.connected ? '实时已连接' : '重连中…'}</span>
          </div>
          <div className="row">
            <button className="btn ghost sm" onClick={() => prefs.set({ theme: nextTheme[p.theme] })} title={`主题：${themeLabel}（点击切换）`}>
              <ThemeIcon />
              <span className="label">{themeLabel}</span>
            </button>
            <button className={`btn ghost sm ${p.privacy ? 'on' : ''}`} onClick={() => prefs.set({ privacy: !p.privacy })} title="演示模式：隐藏标题、提示词、路径与转录内容（用于截图/投屏）">
              {p.privacy ? <IconEyeOff /> : <IconEye />}
              <span className="label">{p.privacy ? '演示模式' : '显示内容'}</span>
            </button>
          </div>
        </div>
      </aside>
      {open && <div className="scrim" onClick={() => setOpen(false)} />}
      <main className="main">
        <header className="topbar">
          <button className="btn ghost icon menu-btn" onClick={() => setOpen(true)} aria-label="打开导航">
            <IconMenu />
          </button>
          <div className="crumbs">
            {crumbs}
            <h1>{title}</h1>
          </div>
          <span className="spacer" />
          {actions}
          <button className="btn ghost icon palette-top" onClick={() => setPalRaw(true)} aria-label="快速跳转">
            <IconSearch />
          </button>
        </header>
        {prog && prog.phase !== 'ready' && <IndexBanner p={prog} />}
        <div className={`content ${flush ? 'flush' : ''}`}>{children}</div>
      </main>
      <TooltipLayer />
      {pal && <Palette nav={NAV_FLAT()} onClose={() => setPalRaw(false)} />}
    </div>
  );
}
