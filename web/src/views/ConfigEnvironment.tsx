import type { ReactNode } from 'react';
import type { CollectorStatus, ConfigCenterData } from '../lib/api.ts';
import { Path } from './configControls.tsx';
import { Sens } from '../components/ui.tsx';

const fileLabels: Record<string, string> = { config: '系统配置', secrets: '服务商密钥', bindings: '会话绑定', prompts: '提示词模板', rules: '共享规则', clientRules: '客户端规则' };
const collectorLabels: Record<CollectorStatus['source'], string> = { claude: 'Claude', codex: 'Codex', antigravity: 'Antigravity', thaliris: 'Thaliris', processes: '系统进程', quota: '套餐额度', sidecar: 'Sidecar' };
const phases = { starting: '启动中', indexing: '正在索引', ready: '就绪' };
const time = (iso?: string) => iso ? new Date(iso).toLocaleString('zh-CN', { hour12: false }) : '未知';
const enabled = (value: boolean) => value ? '已启用' : '已关闭';

function Facts({ rows }: { rows: [string, ReactNode][] }) {
  return <dl className="cc-facts">{rows.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>;
}
function Exists({ value }: { value: boolean | null }) {
  return <span className={`chip ${value === true ? 'good' : ''}`}>{value === null ? '未知' : value ? '存在' : '不存在'}</span>;
}

export function ConfigEnvironment({ config }: { config: ConfigCenterData }) {
  const { environment, system } = config;
  const { diagnostics } = environment;
  const index = diagnostics.indexing;
  return <div className="cc-environment">
    <section><h3>前端运行模式</h3><div className="cc-tools">
      <span className="chip accent">{environment.frontendMode === 'vite-hmr' ? 'Vite HMR 热更新' : '静态构建产物'}</span>
      {environment.devOrigin && <Path value={environment.devOrigin} />}</div></section>
    <section><h3>Windows 快捷方式状态</h3><div className="cc-shortcuts">
      {(['startMenu', 'desktop'] as const).map(key => {
        const item = environment.shortcuts[key];
        return <div key={key} className="cc-inset"><div className="cc-subtitle"><b>{key === 'startMenu' ? '开始菜单' : '桌面'}</b><Exists value={item.exists} /></div>
          <Facts rows={[
            ['快捷方式', <Path value={item.path} />],
            ['目标', <>{item.target && <Path value={item.target} />} <Exists value={item.targetExists} /></>],
            ['图标', <>{item.icon && <Path value={item.icon} />} <Exists value={item.iconExists} /></>],
          ]} /></div>;
      })}</div></section>
    <section><h3>已登记工作区</h3>{environment.thalirisWorkspaces.length
      ? <ul className="cc-list">{environment.thalirisWorkspaces.map(path => <li key={path}><Path value={path} /></li>)}</ul>
      : <p className="cc-note">尚未登记工作区</p>}</section>
    <section><h3>受管文件与备份路径</h3>
      <ul className="cc-inventory">{environment.managedFiles.map(file => <li key={file.path}>
        <div className="cc-subtitle"><b>{fileLabels[file.key] ?? file.key}</b><Exists value={file.exists} /></div>
        <Path value={file.path} />
        {file.backups.length ? <details><summary>备份（{file.backups.length}）</summary>
          <ul className="cc-list">{file.backups.map(path => <li key={path}><Path value={path} /></li>)}</ul></details> : <small>备份：无</small>}
      </li>)}</ul></section>
    <section><h3>系统运行参数（需重启）</h3>
      {system.paths.map(path => <Path key={path} value={path} />)}
      <Facts rows={[
        ['监听端口', system.port], ['Claude 主目录', <Path value={system.claudeHome} />], ['Codex 主目录', <Path value={system.codexHome} />],
        ['Thaliris 主目录', <Path value={system.thalirisHome} />], ['自动发现工作区', enabled(system.thalirisAutoDiscover)],
        ['读取 Codex 压缩记录', enabled(system.codexIncludeZst)], ['Codex 文件大小上限', `${system.maxCodexFileMB} MB`],
        ['高风险运行模式', enabled(system.allowDangerousRunModes)],
      ]} /></section>
    <section><h3>诊断与采集器状态</h3><Facts rows={[
      ['Node.js', diagnostics.node], ['实际监听端口', diagnostics.port], ['数据目录', <Path value={diagnostics.home} />],
      ['Codex 可执行文件', <Path value={diagnostics.codexExecutable} />], ['索引阶段', phases[index.phase]],
      ['索引文件', `${index.filesDone} / ${index.filesTotal}`], ['索引字节', `${index.bytesDone} / ${index.bytesTotal}`],
      ['开始时间', time(index.startedAt)], ['就绪时间', time(index.readyAt)], ['索引耗时', index.durationMs === undefined ? '未知' : `${index.durationMs} ms`],
    ]} />
      <ul className="cc-inventory">{diagnostics.collectors.map(c => <li key={c.source}>
        <div className="cc-subtitle"><b>{collectorLabels[c.source]}</b><span className={`chip ${c.ok ? 'good' : 'warn'}`}>{c.ok ? '正常' : '异常'}</span></div>
        <small>已索引 {c.filesIndexed} 个文件 · {c.errors} 个错误{c.lastScan && ` · 最近扫描 ${time(c.lastScan)}`}</small>
        {(c.undecodableZst !== undefined || c.partialZst !== undefined) && <small>压缩记录 · 无法解码 {c.undecodableZst ?? '未知'} · 部分解码 {c.partialZst ?? '未知'}</small>}
        {c.lastError && <Sens>{c.lastError}</Sens>}{c.notes?.map(note => <Sens key={note}>{note}</Sens>)}
      </li>)}</ul>
    </section>
  </div>;
}
