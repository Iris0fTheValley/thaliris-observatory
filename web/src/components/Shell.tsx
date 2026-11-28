import { useState } from 'react';
import type { ReactNode } from 'react';
import { Link, useLocation } from 'wouter';
import { useNavCounts } from '../lib/api.ts';
import { prefs, useLive, usePrefs } from '../lib/store.ts';
import type { Theme } from '../lib/store.ts';
import {
  IconCoins, IconDatabase, IconDispatch, IconFlow, IconGauge, IconGear, IconMenu, IconMonitor,
  IconMoon, IconPlay, IconRadar, IconSearch, IconSessions, IconSun, IconTerminal, IconWrench, IconChevron, IconPanel,
} from './icons.tsx';
import { TooltipLayer } from './ui.tsx';
import { Palette, usePaletteHotkey } from './Palette.tsx';
import { IndexBanner } from './IndexBanner.tsx';
import { RestartButton, RestartNotice } from './RestartControl.tsx';
import { MemoryToast } from './MemoryToast.tsx';

const MAIN = [
  { href: '/', label: '总览', icon: IconRadar },
  { href: '/workbench', label: '工作台', icon: IconTerminal },
  { href: '/identities', label: '身份库', icon: IconDatabase },
  { href: '/config', label: '配置中心', icon: IconGear },
];
const ANALYSIS = [
  { href: '/usage', label: '消耗统计', icon: IconCoins },
  { href: '/quota', label: '套餐额度', icon: IconGauge },
  { href: '/flow', label: '数据流向', icon: IconFlow },
  { href: '/tools', label: '工具调用', icon: IconWrench },
  { href: '/health', label: '数据源与健康', icon: IconDatabase },
  { href: '/sessions', label: '全部会话', icon: IconSessions },
  { href: '/thaliris', label: 'Thaliris 调度', icon: IconDispatch },
  { href: '/runs', label: 'Headless 运行', icon: IconPlay },
];
const ALL = [...MAIN, ...ANALYSIS];
const nextTheme: Record<Theme, Theme> = { system: 'dark', dark: 'light', light: 'system' };

export function Connection() {
  const { connected } = useLive();
  const label = connected ? '实时已连接' : '重连中…';
  return <span className="wb-connection" title={label}><i className={`sdot ${connected ? 'live' : 'idle'}`} /><span>{label}</span></span>;
}

function Logo() {
  return <svg className="brand-mark" viewBox="0 0 32 32" aria-hidden="true">
    <rect width="32" height="32" rx="8" fill="var(--raised)" />
    <circle cx="16" cy="16" r="9" fill="none" stroke="var(--s1)" strokeWidth="2.2" />
    <path d="M16 16 L22.4 9.6" stroke="var(--s1)" strokeWidth="2" strokeLinecap="round" />
    <circle cx="16" cy="16" r="3" fill="var(--s2)" />
  </svg>;
}

interface ShellProps {
  title: ReactNode;
  crumbs?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
  flush?: boolean;
  sidebar?: (closeMobile: () => void) => ReactNode;
  attention?: ReactNode;
}

export function Shell({ title, crumbs, actions, children, flush, sidebar, attention }: ShellProps) {
  const [loc] = useLocation();
  const p = usePrefs();
  const [open, setOpen] = useState(false);
  const [analysis, setAnalysis] = useState(() => ANALYSIS.some(it => loc.startsWith(it.href)));
  const [pal, setPal] = useState(false);
  usePaletteHotkey(setPal);
  const live = useLive();
  const counts = useNavCounts();
  const prog = live.progress ?? counts.data?.indexing;
  const ThemeIcon = { system: IconMonitor, dark: IconMoon, light: IconSun }[p.theme];
  const themeLabel = { system: '跟随系统', dark: '深色', light: '浅色' }[p.theme];
  const collapsed = p.sidebarCollapsed && !open;
  const collapseLabel = collapsed ? '展开侧栏' : '收起侧栏';
  const close = () => setOpen(false);
  const links = (items: typeof MAIN) => items.map(({ href, icon: Icon, label }) => {
    const active = loc === href || (href !== '/' && loc.startsWith(href + '/'));
    return <Link key={href} href={href} className={active ? 'on' : ''} aria-current={active ? 'page' : undefined} title={label} aria-label={label} onClick={close}><Icon /><span>{label}</span></Link>;
  });
  const menu = <button className="btn ghost icon wb-menu" onClick={() => setOpen(true)} aria-label="展开侧栏"><IconMenu /></button>;
  return <div className={`shell wb-shell ${collapsed ? 'wb-rail' : ''} ${open ? 'nav-open' : ''} ${attention ? 'wb-home' : ''}`}>
    {attention && <header className="wb-attention-shell">{menu}{attention}<RestartButton mobile /></header>}
    <aside className="sidebar wb-sidebar">
      <div className="wb-brand">
        {!collapsed && <><Logo /><span className="brand-name">Thaliris Observatory</span></>}
        <button className="btn ghost icon wb-collapse" title={collapseLabel} aria-label={collapseLabel} onClick={() => {
          if (open) close(); else prefs.set({ sidebarCollapsed: !p.sidebarCollapsed });
        }}><IconPanel /></button>
      </div>
      <nav className="wb-nav wb-main-nav" aria-label="主导航">{links(MAIN)}</nav>
      <button className="wb-jump" title="快速跳转 (Ctrl/⌘+K)" aria-label="快速跳转" onClick={() => setPal(true)}><IconSearch /><span>跳转…</span><kbd>⌘K</kbd></button>
      <div className="wb-side-body">{!collapsed && sidebar?.(close)}</div>
      <div className="wb-secondary">
        <button className="wb-analysis-toggle" aria-expanded={analysis && !collapsed} aria-label="分析与系统" title="分析与系统" onClick={() => {
          if (collapsed) { prefs.set({ sidebarCollapsed: false }); setAnalysis(true); } else setAnalysis(!analysis);
        }}><IconDispatch /><span>分析与系统</span><IconChevron className={analysis ? 'wb-rot' : ''} /></button>
        {analysis && !collapsed && <nav className="wb-nav wb-analysis-nav" aria-label="分析与系统">{links(ANALYSIS)}</nav>}
      </div>
      <div className="wb-sidebar-foot">
        <Connection />
        <div className="wb-prefs">
          <button className="btn ghost sm" title={`界面主题：${themeLabel}`} aria-label={`界面主题：${themeLabel}`} onClick={() => prefs.set({ theme: nextTheme[p.theme] })}><ThemeIcon /><span>{themeLabel}</span></button>
          <RestartButton />
        </div>
      </div>
    </aside>
    {open && <div className="scrim" onClick={close} />}
    <main className="main">
      {!attention && <header className="topbar">{menu}<div className="crumbs">{crumbs}<h1>{title}</h1></div><span className="spacer" />{actions}<RestartButton mobile /></header>}
      {!attention && prog && prog.phase !== 'ready' && <IndexBanner p={prog} />}
      <div className={attention ? 'wb-content' : `content ${flush ? 'flush' : ''}`}>{children}</div>
    </main>
    <RestartNotice />
    <MemoryToast />
    <TooltipLayer />
    {pal && <Palette nav={ALL} onClose={() => setPal(false)} />}
  </div>;
}
