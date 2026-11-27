import { useRef, useState } from 'react';
import type { ReactNode } from 'react';
import type { ConfigCenterData, ConfigPatches } from '../lib/api.ts';
import { saveConfigSection } from '../lib/api.ts';
import { Sens } from '../components/ui.tsx';

export type ReadConfig = () => Promise<ConfigCenterData>;
export type Receipt = { text: string; failed?: boolean; backups?: string[] };
export type FormProps<K extends keyof ConfigCenterData> = { data: ConfigCenterData[K]; read: ReadConfig };

export function Path({ value }: { value: string }) {
  return <Sens className="cc-path">{value}</Sens>;
}

export function Field({ label, children, wide }: { label: string; children: ReactNode; wide?: boolean }) {
  return <label className={`cc-field${wide ? ' cc-wide' : ''}`}><span>{label}</span>{children}</label>;
}

export function NumberField({ label, value, min, max, change }: {
  label: string; value: number; min: number; max: number; change: (value: number) => void;
}) {
  return <Field label={label}><input type="number" min={min} max={max} step={1} required value={Number.isFinite(value) ? value : ''}
    onChange={e => change(e.currentTarget.valueAsNumber)} /></Field>;
}

export function Toggle({ label, value, change }: { label: string; value: boolean; change: (value: boolean) => void }) {
  return <label className="cc-toggle"><input type="checkbox" role="switch" checked={value} onChange={e => change(e.target.checked)} />
    <i aria-hidden="true" /><span>{label}</span></label>;
}

export function Feedback({ receipt }: { receipt: Receipt | null }) {
  if (!receipt) return null;
  return <div className={`cc-feedback ${receipt.failed ? 'cc-failed' : ''}`} role={receipt.failed ? 'alert' : 'status'}>
    {receipt.text}{receipt.backups && <> · 备份：{receipt.backups.length
      ? <ul>{receipt.backups.map(path => <li key={path}><Path value={path} /></li>)}</ul> : '无'}</>}
  </div>;
}

export function useAction() {
  const locked = useRef(false);
  const [busy, setBusy] = useState(false);
  const [receipt, setReceipt] = useState<Receipt | null>(null);
  async function run(action: () => Promise<Receipt>) {
    if (locked.current) return;
    locked.current = true;
    setBusy(true);
    setReceipt(null);
    try { setReceipt(await action()); }
    catch (error) {
      const message = error instanceof Error ? error.message : '';
      setReceipt({ failed: true, text: `操作失败，草稿已保留。${message ? ' ' + message : ''}` });
    } finally { locked.current = false; setBusy(false); }
  }
  return { busy, receipt, run, clear: () => setReceipt(null) };
}

export async function verifyWrite(result: { ok: boolean; backups: string[] }, read: ReadConfig,
  matches: (fresh: ConfigCenterData) => boolean, committed: () => void): Promise<Receipt> {
  if (!result.ok) return { text: '保存失败，草稿已保留。', failed: true, backups: result.backups };
  try {
    if (matches(await read())) {
      committed();
      return { text: '已校验落盘', backups: result.backups };
    }
  } catch { /* A successful write and a failed read must remain distinguishable. */ }
  return { text: '已提交，但回读未通过，草稿已保留。', failed: true, backups: result.backups };
}

export async function storePatch<K extends keyof ConfigPatches>(section: K, patch: ConfigPatches[K], read: ReadConfig,
  matches: (fresh: ConfigCenterData) => boolean, committed: () => void) {
  return verifyWrite(await saveConfigSection(section, patch), read, matches, committed);
}

/** Compare only submitted scalar fields, ordered string lists or plain nested settings. */
export function matchesFields(actual: object, patch: object): boolean {
  return Object.entries(patch).every(([key, value]) => {
    const saved: unknown = Reflect.get(actual, key);
    if (Array.isArray(value)) return Array.isArray(saved) && value.length === saved.length && value.every((item, i) => item === saved[i]);
    if (value && typeof value === 'object') return !!saved && typeof saved === 'object' && matchesFields(saved, value);
    return value === saved;
  });
}
