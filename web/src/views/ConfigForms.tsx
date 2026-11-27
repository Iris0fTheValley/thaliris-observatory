import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { fallbackHosts, probeProvider, probeSidecar } from '../lib/api.ts';
import type { CheckpointKind, ConfigPatches, WakeMode } from '../lib/api.ts';
import { usePrefs } from '../lib/store.ts';
import { Feedback, Field, matchesFields, NumberField, Path, storePatch, Toggle, useAction } from './configControls.tsx';
import type { FormProps } from './configControls.tsx';

const saveLabel = '保存本组配置';
const providerEfforts = { disabled: '关闭', low: '低', medium: '中', high: '高' };
const probeErrors: Record<string, string> = {
  keyless: '未配置可用密钥', invalid_endpoint: '接口地址无效', provider_http_error: '服务商返回错误',
  provider_unreachable: '无法连接服务商', sidecar_http_error: 'Sidecar 返回错误', sidecar_unreachable: '无法连接 Sidecar',
};

export function ProviderForm({ data, read }: FormProps<'provider'>) {
  const { privacy } = usePrefs();
  const [patch, setPatch] = useState<ConfigPatches['provider']>({});
  const action = useAction();
  const update = (delta: ConfigPatches['provider']) => { action.clear(); setPatch(old => ({ ...old, ...delta })); };
  const { apiKey, clearApiKey, ...settings } = patch;
  const current = { ...data, ...settings };
  const changed = Object.keys(settings).length > 0 || !!apiKey || !!clearApiKey;
  function submit(test: boolean) {
    const input = { ...settings, ...(apiKey ? { apiKey } : clearApiKey ? { clearApiKey: true } : {}) };
    void action.run(async () => {
      if (test) {
        const result = await probeProvider(input);
        const reason = result.error && probeErrors[result.error];
        return { failed: !result.ok, text: [
          result.ok ? '连通成功' : '连通失败，原配置保持不变', reason, result.model,
          result.status && `HTTP ${result.status}`, `${result.latencyMs} ms`,
        ].filter(Boolean).join(' · ') };
      }
      return storePatch('provider', input, read, fresh => {
        const key = fresh.provider.apiKey;
        return matchesFields(fresh.provider, settings) && (!apiKey || key.configured) && (!clearApiKey || key.source !== 'file');
      }, () => setPatch({}));
    });
  }
  return <form onSubmit={e => {
    e.preventDefault();
    submit(((e.nativeEvent as SubmitEvent).submitter as HTMLButtonElement | null)?.value === 'test');
  }}><fieldset disabled={action.busy}>
    <div className="cc-fields">
      <Field label="接口基址 (Base URL)" wide><input type="url" required disabled={privacy} value={privacy ? '' : current.ds_base_url}
        placeholder={privacy ? '内容已隐藏' : undefined} onChange={e => update({ ds_base_url: e.target.value })} /></Field>
      <Field label="模型名称"><input required maxLength={512} value={current.ds_model} onChange={e => update({ ds_model: e.target.value })} /></Field>
      <Field label="推理强度"><select value={current.ds_reasoning_effort} onChange={e => update({ ds_reasoning_effort: e.target.value as keyof typeof providerEfforts })}>
        {Object.entries(providerEfforts).map(([key, label]) => <option key={key} value={key}>{label}</option>)}</select></Field>
      <NumberField label="最大输出 Token" value={current.ds_max_tokens} min={1} max={8192} change={n => update({ ds_max_tokens: n })} />
      <NumberField label="请求超时 (ms)" value={current.ds_timeout_ms} min={1} max={30000} change={n => update({ ds_timeout_ms: n })} />
    </div>
    <div className="cc-secret">
      <Field label="API Key（仅写入 wish-secrets.json，绝不回显明文）">
        <input type="password" autoComplete="new-password" maxLength={4096} value={apiKey ?? ''} placeholder="留空保留现有密钥"
          onChange={e => update({ apiKey: e.target.value, clearApiKey: false })} />
      </Field>
      <div className="cc-tools"><span className={`chip ${data.apiKey.configured ? 'good' : ''}`}>
        {data.apiKey.source === 'env' ? '已配置（环境变量）' : data.apiKey.source === 'file' ? '已配置（文件）' : '未配置'}
      </span><button type="button" className="btn sm" disabled={data.apiKey.source === 'none'} aria-pressed={!!clearApiKey}
        onClick={() => update({ apiKey: '', clearApiKey: !clearApiKey })}>{clearApiKey ? '撤销清除' : '清除文件密钥'}</button>
      {clearApiKey && <small>保存后清除文件密钥</small>}</div>
    </div>
    <div className="cc-actions"><button type="submit" className="btn primary" disabled={!changed}>{saveLabel}</button>
      <button type="submit" value="test" className="btn">测试连通</button></div>
  </fieldset><Feedback receipt={action.receipt} /></form>;
}

const checkpoints: Record<CheckpointKind, string> = { scope: '范围变更 (scope)', milestone: '里程碑与节奏 (milestone)', friction: '摩擦与卡顿 (friction)', outcome: '终态结果 (outcome)' };
const limits = {
  cadence_steps: [1, 10000], batch_ms: [1000, 30000], cross_module_files: [2, 10000], stalled_tools: [2, 10000],
  max_rework: [0, 1000], max_wakes: [1, 1000], max_packet_bytes: [4096, 65536],
} as const;

export function LoopForm({ data, read }: FormProps<'loop'>) {
  const [patch, setPatch] = useState<ConfigPatches['loop']>({});
  const action = useAction();
  const update = (delta: ConfigPatches['loop']) => { action.clear(); setPatch(old => ({ ...old, ...delta })); };
  const current = { ...data, ...patch };
  return <form onSubmit={e => { e.preventDefault(); void action.run(() => storePatch('loop', patch, read,
    fresh => matchesFields(fresh.loop, patch), () => setPatch({}))); }}><fieldset disabled={action.busy}>
    <Toggle label="启用自动闭环 (loop_enabled)" value={current.loop_enabled} change={v => update({ loop_enabled: v })} />
    <fieldset className="cc-checkpoints"><legend>检查节点</legend>
      {(Object.keys(checkpoints) as CheckpointKind[]).map(key => <label key={key}><input type="checkbox" checked={current.checkpoint_kinds.includes(key)}
        onChange={e => update({ checkpoint_kinds: e.target.checked ? [...current.checkpoint_kinds, key] : current.checkpoint_kinds.filter(k => k !== key) })} />
        {checkpoints[key]}</label>)}
    </fieldset>
    <Toggle label="内部独立只读复核通过时跳过冷审" value={current.skip_cold_audit_on_internal_review} change={v => update({ skip_cold_audit_on_internal_review: v })} />
    <div className="cc-fields cc-divided">{(Object.keys(limits) as (keyof typeof limits)[]).map(key => <NumberField key={key} label={key}
      value={current[key]} min={limits[key][0]} max={limits[key][1]} change={n => update({ [key]: n })} />)}</div>
    <div className="cc-actions"><button className="btn primary" disabled={!Object.keys(patch).length}>{saveLabel}</button></div>
  </fieldset><Feedback receipt={action.receipt} /></form>;
}

const wakeModes: Record<WakeMode, string> = { notify_only: '仅本地通知', relay: '跨端接力', last_dispatcher: '最近派单方', webhook: 'Webhook', command: '外部命令' };
type Host = (typeof fallbackHosts)[number];
const isFallbackHost = (host: string): host is Host => fallbackHosts.some(item => item === host);

export function WakeForm({ data, read, active }: FormProps<'wakeRelay'> & { active: boolean }) {
  const { privacy } = usePrefs();
  const [patch, setPatch] = useState<ConfigPatches['wakeRelay']>({});
  const action = useAction();
  const update = (delta: ConfigPatches['wakeRelay']) => { action.clear(); setPatch(old => ({ ...old, ...delta })); };
  const current = { ...data, ...patch };
  const selected = current.fallback_order.filter(isFallbackHost);
  const options = [...selected, ...fallbackHosts.filter(host => !selected.includes(host))];
  const probe = useQuery({ queryKey: ['config-sidecar-health', data.antigravity_url], queryFn: () => probeSidecar(), enabled: active, staleTime: 0, retry: false });
  const result = probe.data;
  function move(index: number, offset: number) {
    const list = [...selected];
    [list[index], list[index + offset]] = [list[index + offset], list[index]];
    update({ fallback_order: list });
  }
  return <form onSubmit={e => { e.preventDefault(); void action.run(() => storePatch('wakeRelay', patch, read,
    fresh => matchesFields(fresh.wakeRelay, patch), () => setPatch({}))); }}><fieldset disabled={action.busy}>
    <Field label="唤醒模式"><select value={current.wake.mode} onChange={e => update({ wake: { mode: e.target.value as WakeMode } })}>
      {Object.entries(wakeModes).map(([key, title]) => <option key={key} value={key}>{title}</option>)}</select></Field>
    <fieldset className="cc-hosts"><legend>备用接力顺序</legend>
      {options.map((host, index) => <div className="cc-host" key={host}>
        <label><input type="checkbox" checked={selected.includes(host)} onChange={e => update({ fallback_order: e.target.checked ? [...selected, host] : selected.filter(k => k !== host) })} />{host}</label>
        {selected.includes(host) && <span><button type="button" className="btn sm" aria-label={`上移 ${host}`} disabled={index === 0} onClick={() => move(index, -1)}>上移</button>
          <button type="button" className="btn sm" aria-label={`下移 ${host}`} disabled={index === selected.length - 1} onClick={() => move(index, 1)}>下移</button></span>}
      </div>)}</fieldset>
    <Field label="Antigravity Sidecar 地址"><input type="url" required disabled={privacy} value={privacy ? '' : current.antigravity_url}
      placeholder={privacy ? '内容已隐藏' : undefined} onChange={e => update({ antigravity_url: e.target.value })} /></Field>
    <div className="cc-tools" aria-live="polite"><span className={`chip ${probe.isFetching ? '' : result?.ok && !probe.isError ? 'good' : 'warn'}`}>
      {probe.isFetching ? '探活中…' : probe.isError || !result?.ok ? '探活失败' : '在线'}</span>
      {result && !probe.isFetching && !probe.isError && <small>{result.status && `HTTP ${result.status} · `}{result.latencyMs} ms{result.url && <> · <Path value={result.url} /></>}</small>}
      <button type="button" className="btn sm" disabled={probe.isFetching} onClick={() => void probe.refetch()}>探活 Sidecar</button>
      {data.antigravity_url !== current.antigravity_url && <small>探活使用已保存的地址</small>}</div>
    <div className="cc-fields cc-divided">
      <Field label="DSH 接收地址"><input type="url" disabled={privacy} value={privacy ? '' : current.dsh_url}
        placeholder={privacy ? '内容已隐藏' : undefined} onChange={e => update({ dsh_url: e.target.value })} /></Field>
      <Field label="Claude Code 路径"><input required maxLength={512} disabled={privacy} value={privacy ? '' : current.claude_executable}
        placeholder={privacy ? '内容已隐藏' : undefined} onChange={e => update({ claude_executable: e.target.value })} /></Field>
      <NumberField label="接力超时 (ms)" value={current.timeout_ms} min={1} max={600000} change={n => update({ timeout_ms: n })} />
      <Toggle label="桌面通知开关" value={current.desktop_notifications_enabled} change={v => update({ desktop_notifications_enabled: v })} />
    </div>
    <div className="cc-actions"><button className="btn primary" disabled={!Object.keys(patch).length}>{saveLabel}</button></div>
  </fieldset><Feedback receipt={action.receipt} /></form>;
}
