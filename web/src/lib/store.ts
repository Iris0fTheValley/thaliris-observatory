// Tiny external stores: UI prefs (theme, privacy) and the live connection state.
import { useEffect, useState, useSyncExternalStore } from 'react';
import type { IndexProgress, ServerEvent } from './api.ts';
import { queryClient } from './api.ts';

function createStore<T>(initial: T) {
  let state = initial;
  const subs = new Set<() => void>();
  return {
    get: () => state,
    set(next: Partial<T> | ((s: T) => T)) {
      state = typeof next === 'function' ? (next as (s: T) => T)(state) : { ...state, ...next };
      subs.forEach((f) => f());
    },
    subscribe(f: () => void) {
      subs.add(f);
      return () => subs.delete(f);
    },
  };
}

function load<T>(k: string, d: T): T {
  try {
    const v = localStorage.getItem(k);
    return v ? (JSON.parse(v) as T) : d;
  } catch {
    return d;
  }
}
function save(k: string, v: unknown) {
  try {
    localStorage.setItem(k, JSON.stringify(v));
  } catch {
    /* private mode */
  }
}

export type Theme = 'dark' | 'light' | 'system';
interface Prefs {
  theme: Theme;
  privacy: boolean;
}
export const prefs = createStore<Prefs>(load('obs.prefs', { theme: 'system', privacy: false }));
prefs.subscribe(() => {
  save('obs.prefs', prefs.get());
  applyTheme();
});

export function applyTheme() {
  const { theme, privacy } = prefs.get();
  const dark = theme === 'dark' || (theme === 'system' && !window.matchMedia('(prefers-color-scheme: light)').matches);
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  document.documentElement.classList.toggle('privacy', privacy);
}
window.matchMedia('(prefers-color-scheme: light)').addEventListener('change', applyTheme);

export const usePrefs = () => useSyncExternalStore(prefs.subscribe, prefs.get);

// ------------------------------------------------------------------ live (SSE)

interface Live {
  connected: boolean;
  lastEventAt?: number;
  progress?: IndexProgress;
  events: number;
}
export const live = createStore<Live>({ connected: false, events: 0 });
export const useLive = () => useSyncExternalStore(live.subscribe, live.get);

/** Invalidation is batched: busy sessions emit many events, a refetch at most every ~2.5 s is plenty. */
const pending = new Set<string>();
let flushTimer: number | undefined;
function invalidate(key: unknown[]) {
  pending.add(JSON.stringify(key));
  if (flushTimer) return;
  flushTimer = window.setTimeout(() => {
    flushTimer = undefined;
    const keys = [...pending].map((k) => JSON.parse(k) as unknown[]);
    pending.clear();
    for (const k of keys) queryClient.invalidateQueries({ queryKey: k });
  }, 2500);
}

export function connectEvents(): () => void {
  let es: EventSource | undefined;
  let retry: number | undefined;
  let closed = false;
  const open = () => {
    es = new EventSource('/api/events');
    es.onopen = () => live.set({ connected: true });
    es.onerror = () => {
      live.set({ connected: false });
      es?.close();
      if (!closed) retry = window.setTimeout(open, 3000);
    };
    es.onmessage = (m) => {
      let ev: ServerEvent;
      try {
        ev = JSON.parse(m.data);
      } catch {
        return;
      }
      live.set((s) => ({ ...s, connected: true, lastEventAt: Date.now(), events: s.events + 1, progress: ev.type === 'index_progress' ? ev.progress : s.progress }));
      switch (ev.type) {
        case 'session_updated':
          invalidate(['overview']);
          invalidate(['sessions']);
          invalidate(['session', ev.harness, ev.id]);
          break;
        case 'quota':
          invalidate(['quota']);
          invalidate(['overview']);
          break;
        case 'run':
          queryClient.setQueryData(['runs', ev.run.id], ev.run);
          invalidate(['runs']);
          invalidate(['overview']);
          break;
        case 'thaliris_task':
          invalidate(['thaliris']);
          invalidate(['overview']);
          break;
        case 'index_progress':
          // while indexing, totals grow: refresh the overview (batched) so first load visibly fills in
          if (ev.progress.phase !== 'ready') invalidate(['overview']);
          if (ev.progress.phase === 'ready') {
            invalidate(['overview']);
            invalidate(['sessions']);
            invalidate(['health']);
          }
          break;
      }
    };
  };
  open();
  return () => {
    closed = true;
    clearTimeout(retry);
    es?.close();
  };
}

/** Re-render on a coarse clock (relative times, countdowns). */
export function useNow(intervalMs = 1000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = window.setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(t);
  }, [intervalMs]);
  return now;
}

export function useLocal<T>(key: string, initial: T): [T, (v: T) => void] {
  const [v, setV] = useState<T>(() => load(`obs.${key}`, initial));
  return [
    v,
    (n: T) => {
      setV(n);
      save(`obs.${key}`, n);
    },
  ];
}
