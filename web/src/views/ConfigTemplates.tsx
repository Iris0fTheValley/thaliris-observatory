import { useState } from 'react';
import { HarnessTag } from '../components/ui.tsx';
import { resetPrompt, syncWishRules } from '../lib/api.ts';
import { usePrefs } from '../lib/store.ts';
import type { ConfigPatches, PromptKey } from '../lib/api.ts';
import { Feedback, Field, matchesFields, Path, storePatch, useAction, verifyWrite } from './configControls.tsx';
import type { FormProps } from './configControls.tsx';

type Codex = ConfigPatches['harnessRoles']['codex'];
type RolePatch = NonNullable<Codex['roles']>[number];
type Effort = NonNullable<Codex['defaultReasoningEffort']>;
const efforts: Effort[] = ['', 'minimal', 'low', 'medium', 'high', 'xhigh', 'none'];
function EffortSelect({ value, label, change, disabled }: { value: string; label: string; change: (value: Effort) => void; disabled?: boolean }) {
  return <select aria-label={label} value={value} disabled={disabled} onChange={e => change(e.target.value as Effort)}>
    {!!value && !efforts.some(e => e === value) && <option disabled>{value}</option>}
    {efforts.map(key => <option key={key} value={key}>{key || '继承默认'}</option>)}</select>;
}

export function HarnessForm({ data, read }: FormProps<'harnessRoles'>) {
  const [defaults, setDefaults] = useState<Omit<Codex, 'roles'>>({});
  const [roles, setRoles] = useState<Record<string, RolePatch>>({});
  const action = useAction();
  const codex = data.codex;
  const current = { ...codex, ...defaults };
  function changeRole(id: string, change: Partial<Omit<RolePatch, 'id'>>) {
    action.clear();
    setRoles(prev => ({ ...prev, [id]: { ...prev[id], ...change, id } }));
  }
  function save() {
    const rows = Object.values(roles);
    const patch = { codex: { ...defaults, ...(rows.length ? { roles: rows } : {}) } };
    void action.run(() => storePatch('harnessRoles', patch, read, fresh => {
      const saved = fresh.harnessRoles.codex;
      return matchesFields(saved, defaults) && rows.every(row => {
        const found = saved.roles.find(item => item.id === row.id);
        return !!found && matchesFields(found, row);
      });
    }, () => { setDefaults({}); setRoles({}); }));
  }
  return <>
    <form onSubmit={e => { e.preventDefault(); save(); }}><fieldset disabled={action.busy || !codex.writable}>
      <div className="cc-subtitle"><HarnessTag h="codex" />{!codex.writable && <span className="chip">{codex.detected ? '只读' : '未配置'}</span>}</div>
      <p className="cc-note">{codex.note}</p>
      <div className="cc-fields">
        <Field label="默认模型"><input maxLength={256} value={current.defaultModel} placeholder="继承默认"
          onChange={e => { action.clear(); setDefaults({ ...defaults, defaultModel: e.target.value }); }} /></Field>
        <Field label="默认推理档位"><EffortSelect value={current.defaultReasoningEffort} label="默认推理档位"
          change={v => { action.clear(); setDefaults({ ...defaults, defaultReasoningEffort: v }); }} /></Field>
      </div>
      {codex.roles.length > 0 && <div className="cc-table-wrap"><table className="cc-table cc-roles">
        <thead><tr><th>角色 / 文件路径</th><th>模型</th><th>推理档位</th></tr></thead>
        <tbody>{codex.roles.map(role => {
          const value = { ...role, ...roles[role.id] };
          return <tr key={role.id}><th scope="row"><b>{role.name}</b>{!role.writable && <span className="chip">只读</span>}<Path value={role.filePath} /></th>
            <td><input aria-label={`${role.name} 模型`} disabled={!role.writable} value={value.model} maxLength={256} placeholder="继承默认"
              onChange={e => changeRole(role.id, { model: e.target.value })} /></td>
            <td><EffortSelect disabled={!role.writable} label={`${role.name} 推理档位`} value={value.reasoningEffort} change={v => changeRole(role.id, { reasoningEffort: v })} /></td></tr>;
        })}</tbody></table></div>}
      <div className="cc-actions"><button className="btn primary" disabled={!Object.keys(defaults).length && !Object.keys(roles).length}>保存 Codex 角色配置</button></div>
    </fieldset><Feedback receipt={action.receipt} /></form>
    {(['claude', 'antigravity'] as const).map(key => {
      const item = data[key];
      return <section className="cc-readonly" key={key}>
        <div className="cc-subtitle"><HarnessTag h={key} short /><span className="chip">{item.detected ? (item.writable ? '已配置' : '只读') : '未配置'}</span></div>
        <p className="cc-note">{item.note}</p><Path value={item.configPath} />
        {item.roles.length > 0 && <ul className="cc-inventory">{item.roles.map(role => <li key={role.filePath}><b>{role.name}</b>
          <span>{role.model} · {role.reasoningEffort || '继承默认'}</span><Path value={role.filePath} /></li>)}</ul>}
      </section>;
    })}
  </>;
}

const templates: Record<PromptKey, string> = {
  wishRules: '许愿层共享规则 (wishRules)', dsSentinel: 'DS 哨兵评估模板 (dsSentinel)',
  coldSummary: '冷层 2 句总结模板 (coldSummary)', wakeReport: 'WAKE_WISH 汇报模板 (wakeReport)',
};
const promptKeys = Object.keys(templates) as PromptKey[];
export function PromptForm({ data, read }: FormProps<'prompts'>) {
  const { privacy } = usePrefs();
  const [drafts, setDrafts] = useState<Partial<Record<PromptKey, string>>>({});
  const action = useAction();
  function clear(key: PromptKey | 'all') {
    setDrafts(old => {
      if (key === 'all') return {};
      const next = { ...old }; delete next[key]; return next;
    });
  }
  function reset(key: PromptKey | 'all') {
    void action.run(async () => verifyWrite(await resetPrompt(key), read, fresh =>
      (key === 'all' ? promptKeys : [key]).every(k => !fresh.prompts[k].isCustomized && fresh.prompts[k].value === fresh.prompts[k].defaultValue),
    () => clear(key)));
  }
  function save(key: PromptKey) {
    const text = drafts[key];
    if (text === undefined) return;
    void action.run(() => storePatch('prompts', { [key]: text }, read,
      fresh => fresh.prompts[key].value === text, () => clear(key)));
  }
  function sync() {
    void action.run(async () => {
      const result = await syncWishRules();
      return { failed: !result.ok, text: result.ok ? '各客户端规则已同步' : '同步失败，请检查客户端规则文件。', backups: result.backups };
    });
  }
  return <fieldset disabled={action.busy}>
    <div className="cc-prompt-tools"><button className="btn" onClick={() => reset('all')}>全部恢复默认</button></div>
    <Feedback receipt={action.receipt} />
    {promptKeys.map(key => <section className="cc-template" key={key}>
      <div className="cc-subtitle"><label htmlFor={`cc-prompt-${key}`}>{templates[key]}</label>
        <span className={`chip ${data[key].isCustomized ? 'accent' : ''}`}>{data[key].isCustomized ? '已自定义' : '内置默认'}</span></div>
      <textarea id={`cc-prompt-${key}`} disabled={privacy} placeholder={privacy ? '内容已隐藏' : undefined}
        spellCheck={false} rows={6} value={privacy ? '' : drafts[key] ?? data[key].value}
        onChange={e => { action.clear(); setDrafts({ ...drafts, [key]: e.target.value }); }} />
      <div className="cc-tools"><button className="btn primary" disabled={drafts[key] === undefined || !drafts[key]?.trim()} onClick={() => save(key)}>保存提示词</button>
        <button className="btn" onClick={() => reset(key)}>恢复默认</button>
        {key === 'wishRules' && <button className="btn" onClick={sync} disabled={drafts.wishRules !== undefined && drafts.wishRules !== data.wishRules.value}
          title="同步已保存的许愿层共享规则">同步各客户端 (setup-wish --rules-only)</button>}</div>
    </section>)}
  </fieldset>;
}
