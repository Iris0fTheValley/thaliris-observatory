import { createContext, useContext, useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { queryClient } from '../lib/api.ts';
import { restartAndReconnect } from '../lib/restart.ts';
import { IconRestart } from './icons.tsx';

type Phase = 'idle' | 'confirm' | 'restarting' | 'success' | 'error';

const RestartContext = createContext<{ phase: Phase; open: () => void; cancel: () => void; confirm: () => void } | null>(null);

export function RestartProvider({ children }: { children: ReactNode }) {
  const [phase, setPhase] = useState<Phase>('idle');
  const current = useRef<Phase>('idle');
  const timer = useRef<number | undefined>(undefined);
  const request = useRef<AbortController | null>(null);

  function transition(next: Phase) {
    window.clearTimeout(timer.current);
    current.current = next;
    setPhase(next);
  }

  useEffect(() => () => {
    window.clearTimeout(timer.current);
    request.current?.abort();
  }, []);

  function open() {
    if (current.current === 'restarting' || current.current === 'confirm') return;
    transition('confirm');
    timer.current = window.setTimeout(() => transition('idle'), 8_000);
  }

  function cancel() {
    if (current.current === 'confirm') transition('idle');
  }

  async function confirm() {
    if (current.current !== 'confirm') return;
    transition('restarting');
    const controller = new AbortController();
    request.current = controller;
    try {
      await restartAndReconnect(controller.signal);
      if (controller.signal.aborted) return;
      void queryClient.invalidateQueries();
      transition('success');
      timer.current = window.setTimeout(() => transition('idle'), 3_000);
    } catch {
      if (!controller.signal.aborted) transition('error');
    } finally {
      request.current = null;
    }
  }

  return <RestartContext.Provider value={{ phase, open, cancel, confirm }}>{children}</RestartContext.Provider>;
}

export function RestartButton({ mobile }: { mobile?: boolean }) {
  const restart = useContext(RestartContext);
  if (!restart) return null;
  const busy = restart.phase === 'restarting';
  const label = busy ? '正在重启…' : '重启服务';
  return <button type="button" className={`btn ghost sm wb-restart-button${mobile ? ' wb-restart-mobile' : ''}`}
    onClick={restart.open} disabled={busy} aria-label={label} aria-expanded={restart.phase === 'confirm'}
    aria-controls={restart.phase === 'confirm' ? 'restart-confirm' : undefined} title="重启 Observatory 本地后端服务">
    <IconRestart /><span>{label}</span>
  </button>;
}

export function RestartNotice() {
  const restart = useContext(RestartContext);
  if (!restart || restart.phase === 'idle') return null;
  if (restart.phase === 'confirm') return <div className="wb-restart-notice" id="restart-confirm" role="group"
    aria-labelledby="restart-question" onKeyDown={e => { if (e.key === 'Escape') restart.cancel(); }}>
    <strong id="restart-question">确认重启后端服务？</strong>
    <div className="wb-restart-actions">
      <button type="button" className="btn sm" aria-label="确认重启" onClick={restart.confirm}>确认重启</button>
      <button type="button" className="btn ghost sm" autoFocus aria-label="取消" onClick={restart.cancel}>取消</button>
    </div>
  </div>;
  if (restart.phase === 'error') return <div className="wb-restart-notice wb-restart-error" role="alert">重启失败，请检查本地服务状态</div>;
  return <div className={`wb-restart-notice ${restart.phase === 'success' ? 'wb-restart-success' : ''}`} role="status">
    {restart.phase === 'success' ? '服务已重启并重新连接' : '后端服务重启中，正在等待重新连接…'}
  </div>;
}
