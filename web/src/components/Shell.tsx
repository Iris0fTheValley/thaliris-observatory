import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { Link, useLocation, useSearch } from 'wouter';
import { useNavCounts, useWorkbench } from '../lib/api.ts';
import { prefs, useLive, usePrefs } from '../lib/store.ts';
import type { Theme } from '../lib/store.ts';
import { connectionStatus, copy, issueSummary } from '../lib/statusModel.ts';
import { returnContext } from '../lib/returnContext.ts';
import {
  IconAlert, IconChevron, IconCoins, IconDatabase, IconDispatch, IconFlow, IconGauge, IconGear, IconMonitor,
  IconMoon, IconPlay, IconRadar, IconSearch, IconSessions, IconSun, IconTerminal, IconWrench,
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
  { label: '运行与调度', routes: [
    { href: '/sessions', label: '全部会话', icon: IconSessions },
    { href: '/thaliris', label: 'Thaliris 调度', icon: IconDispatch },
    { href: '/runs', label: 'Headless 运行', icon: IconPlay },
  ] },
  { label: '指标与流向', routes: [
    { href: '/usage', label: '消耗统计', icon: IconCoins },
    { href: '/quota', label: '套餐额度', icon: IconGauge },
    { href: '/flow', label: '数据流向', icon: IconFlow },
    { href: '/tools', label: '工具调用', icon: IconWrench },
  ] },
  { label: '系统健康', routes: [
    { href: '/health', label: '数据源与健康', icon: IconDatabase },
  ] },
];
const diagnostics = ANALYSIS.flatMap(group => group.routes);
const ALL = [...MAIN, ...diagnostics];
const nextTheme: Record<Theme, Theme> = { system: 'dark', dark: 'light', light: 'system' };
const matches = (location: string, href: string) => location === href || href !== '/' && location.startsWith(href + '/');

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
  workspace?: boolean;
}

export function Shell({ title, crumbs, actions, children, flush, workspace }: ShellProps) {
  const [loc] = useLocation();
  const search = useSearch();
  const back = returnContext(loc, search);
  const p = usePrefs();
  const [analysis, setAnalysis] = useState(false);
  const menu = useRef<HTMLDivElement>(null);
  const menuToggle = useRef<HTMLButtonElement>(null);
  const [pal, setPal] = useState(false);
  usePaletteHotkey(setPal);
  const live = useLive();
  const counts = useNavCounts();
  const wb = useWorkbench();
  const prog = live.progress ?? counts.data?.indexing;
  const ThemeIcon = { system: IconMonitor, dark: IconMoon, light: IconSun }[p.theme];
  const themeLabel = { system: '跟随系统', dark: '深色', light: '浅色' }[p.theme];
  const currentDiagnostic = diagnostics.find(item => matches(loc, item.href));
  const connection = connectionStatus[live.connection];
  const issues = issueSummary(wb.isError ? undefined : wb.data);
  const attentionUnavailable = wb.isError ? copy.workbenchError : wb.isPending ? copy.workbenchLoading : undefined;
  const statusDetail = issues || attentionUnavailable;
  const pillText = [connection.label, statusDetail].filter(Boolean).join(' · ');
  useEffect(() => {
    if (!analysis) return;
    const click = (event: PointerEvent) => {
      if (event.target instanceof Node && !menu.current?.contains(event.target)) setAnalysis(false);
    };
    const keyboard = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      setAnalysis(false);
      menuToggle.current?.focus();
    };
    window.addEventListener('pointerdown', click);
    window.addEventListener('keydown', keyboard);
    return () => { window.removeEventListener('pointerdown', click); window.removeEventListener('keydown', keyboard); };
  }, [analysis]);
  const links = (items: typeof MAIN) => items.map(({ href, icon: Icon, label }) => {
    const active = matches(loc, href);
    return <Link key={href} href={href} className={active ? 'on' : ''} aria-current={active ? 'page' : undefined}
      title={label} aria-label={label} onClick={() => setAnalysis(false)}><Icon /><span>{label}</span></Link>;
  });
  return <div className="app-shell">
    <header className="app-topbar">
      <Link href="/" className="app-brand" aria-label="Thaliris Observatory · 总览" title="Thaliris Observatory"><Logo /><span>Thaliris Observatory</span></Link>
      <nav className="app-primary" aria-label="主导航">{links(MAIN)}</nav>
      <div className="app-diagnostics" ref={menu}>
        <button type="button" ref={menuToggle} className={currentDiagnostic ? 'on' : ''} aria-controls="app-diagnostic-links" aria-expanded={analysis}
          aria-label={currentDiagnostic ? '诊断与分析 · ' + currentDiagnostic.label : '诊断与分析'}
          title={currentDiagnostic?.label ?? '诊断与分析'} onClick={() => setAnalysis(value => !value)}>
          <IconDispatch /><span>{currentDiagnostic?.label ?? '诊断与分析'}</span><IconChevron className={analysis ? 'wb-rot' : ''} />
        </button>
        {analysis && <nav className="app-diagnostic-links" id="app-diagnostic-links" aria-label="诊断与分析">
          {ANALYSIS.map(group => <section key={group.label} aria-label={group.label}><h2>{group.label}</h2>{links(group.routes)}</section>)}
        </nav>}
      </div>
      <div className="app-controls">
        <button className="app-jump" title="全局跳转… (Ctrl/⌘+K)" aria-label="全局跳转…" onClick={() => setPal(true)}>
          <IconSearch /><span>全局跳转…</span><kbd>⌘K</kbd>
        </button>
        <Link className={'app-status' + (issues ? ' has-issues' : '')} href={issues || attentionUnavailable || connection.dot === 'live' ? '/workbench' : '/health'}
          title={pillText} aria-label={pillText}>
          <i className={`sdot ${connection.dot}`} aria-hidden="true" />
          {issues && <IconAlert />}
          <span className="app-status-copy"><span>{connection.label}</span>
            {statusDetail && <span className="app-status-detail">{statusDetail}</span>}
          </span>
        </Link>
        <button className="btn ghost sm app-theme" title={`界面主题：${themeLabel}`} aria-label={`界面主题：${themeLabel}`}
          onClick={() => prefs.set({ theme: nextTheme[p.theme] })}><ThemeIcon /><span>{themeLabel}</span></button>
        <RestartButton />
      </div>
    </header>
    <main className="main">
      {!workspace && <header className="topbar route-header">
        {back && <Link className="app-context-return" href={back.href}>{back.label}</Link>}
        <div className="crumbs">{crumbs}<h1>{title}</h1></div><span className="spacer" />{actions}
      </header>}
      {!workspace && prog && prog.phase !== 'ready' && <IndexBanner p={prog} />}
      {workspace ? children : <div className={`content ${flush ? 'flush' : ''}`}>{children}</div>}
    </main>
    <RestartNotice />
    <MemoryToast />
    <TooltipLayer />
    {pal && <Palette nav={ALL} onClose={() => setPal(false)} />}
  </div>;
}
