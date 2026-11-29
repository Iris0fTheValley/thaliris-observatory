import { useState } from 'react';
import { Shell } from '../components/Shell.tsx';
import { IconBrain, IconChevron, IconDatabase, IconDispatch, IconFlow, IconGear, IconMonitor, IconTerminal } from '../components/icons.tsx';
import { ErrorBox, Loading } from '../components/ui.tsx';
import { configKey, queryClient, useConfigCenter } from '../lib/api.ts';
import type { ConfigCenterData } from '../lib/api.ts';
import { prefs, usePrefs } from '../lib/store.ts';
import type { Theme } from '../lib/store.ts';
import { ConfigEnvironment } from './ConfigEnvironment.tsx';
import { LoopForm, ProviderForm, WakeForm } from './ConfigForms.tsx';
import { HarnessForm, PromptForm } from './ConfigTemplates.tsx';
import { Field, Path, Toggle } from './configControls.tsx';
import './ConfigCenter.css';

const groups = {
  provider: { title: '模型与服务商', icon: IconBrain },
  harnessRoles: { title: '各 Harness 角色默认模型', icon: IconDispatch },
  prompts: { title: '可配置提示词管理', icon: IconTerminal },
  loop: { title: '闭环与哨兵参数', icon: IconFlow },
  wakeRelay: { title: '唤醒与跨端接力', icon: IconMonitor },
  environment: { title: '本机透明清单与环境状态', icon: IconDatabase },
};
type Group = keyof typeof groups;
type Selection = Group | 'preferences';
const keys = Object.keys(groups) as Group[];
const modes = { hot: '热生效', restart: '需重启', external: '外部宿主配置' };
function Preferences() {
  const { theme, sidebarCollapsed } = usePrefs();
  return <section className="cc-panel">
    <header className="cc-head"><h2>界面偏好（仅存当前浏览器，不写入系统配置文件）</h2></header>
    <div className="cc-body cc-prefs">
      <Field label="界面主题"><select value={theme} onChange={e => prefs.set({ theme: e.target.value as Theme })}>
        <option value="system">跟随系统</option><option value="dark">深色</option><option value="light">浅色</option></select></Field>
      <Toggle label="收起工作台项目列表" value={sidebarCollapsed} change={v => prefs.set({ sidebarCollapsed: v })} />
    </div>
  </section>;
}

function SectionHead({ name, meta }: { name: Group; meta: ConfigCenterData[Group] }) {
  const [first, ...rest] = meta.paths;
  return <header className="cc-head"><div className="cc-title"><h2>{groups[name].title}</h2>
    <span className={`chip ${meta.applyMode === 'hot' ? 'good' : 'accent'}`}>{modes[meta.applyMode]}</span>
    {name === 'environment' && <span className="chip">只读</span>}</div>
    <div className="cc-paths"><b>本机落盘路径</b>{first && <Path value={first} />}
      {rest.length <= 2 ? rest.map(path => <Path key={path} value={path} />) :
        <details><summary>其余 {rest.length} 个路径</summary><ul className="cc-list">{rest.map(path => <li key={path}><Path value={path} /></li>)}</ul></details>}</div>
  </header>;
}

export default function ConfigCenter() {
  const config = useConfigCenter();
  const readVersion = queryClient.getQueryState(configKey)?.dataUpdateCount ?? 0;
  const [selected, setSelected] = useState<Selection>('provider');
  // Keep visited forms mounted so drafts and receipts survive group switches.
  const [visited, setVisited] = useState<Selection[]>(['provider']);
  function select(key: Selection) {
    setVisited(old => old.includes(key) ? old : [...old, key]);
    setSelected(key);
  }
  async function read() {
    // The mutation already waits for active observers to refetch. Reuse that
    // confirmed read so one save launches the Windows shortcut inspection once.
    const cached = queryClient.getQueryState<ConfigCenterData>(configKey);
    if (cached?.status === 'success' && cached.data && cached.dataUpdateCount > readVersion &&
        cached.fetchStatus === 'idle' && !cached.isInvalidated) return cached.data;
    const fresh = await config.refetch({ throwOnError: true });
    if (!fresh.data || fresh.isError) throw new Error('配置回读失败');
    return fresh.data;
  }
  const data = config.data;
  return <Shell title="配置中心"><div className="cc-layout">
    <nav className="cc-nav" aria-label="配置分组">
      {keys.map(key => {
        const { icon: Icon, title } = groups[key];
        return <button key={key} className={selected === key ? 'active' : ''} onClick={() => select(key)} aria-current={selected === key ? 'page' : undefined}>
          <Icon /><span>{title}</span>{selected === key && <IconChevron className="cc-chevron" />}</button>;
      })}
      <div className="cc-pref-link"><button className={selected === 'preferences' ? 'active' : ''} onClick={() => select('preferences')}
        aria-current={selected === 'preferences' ? 'page' : undefined}><IconGear /><span>界面偏好</span></button></div>
    </nav>
    <div className="cc-main">
      {selected === 'preferences' && <Preferences />}
      {selected !== 'preferences' && !data && (config.isError
        ? <div className="cc-panel cc-body"><ErrorBox error={config.error} /><button className="btn" onClick={() => void config.refetch()}>重新加载</button></div>
        : <Loading rows={5} />)}
      {data && keys.filter(k => visited.includes(k)).map(key => <section className="cc-panel" key={key} hidden={selected !== key}>
        <SectionHead name={key} meta={data[key]} />
        <div className="cc-body">
          {key === 'provider' && <ProviderForm data={data.provider} read={read} />}
          {key === 'harnessRoles' && <HarnessForm data={data.harnessRoles} read={read} />}
          {key === 'prompts' && <PromptForm data={data.prompts} read={read} />}
          {key === 'loop' && <LoopForm data={data.loop} read={read} />}
          {key === 'wakeRelay' && <WakeForm data={data.wakeRelay} read={read} active={selected === key} />}
          {key === 'environment' && <ConfigEnvironment config={data} />}
        </div>
      </section>)}
    </div>
  </div></Shell>;
}
