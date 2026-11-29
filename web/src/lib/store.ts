// Tiny external stores: UI prefs (theme, privacy) and the live connection state.
import { useEffect, useState, useSyncExternalStore } from 'react';
import type { IndexProgress, MemoryUpdatedEvent, ServerEvent } from './api.ts';
import { queryClient } from './api.ts';
import type { ConnectionPhase } from './statusModel.ts';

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
  sidebarCollapsed: boolean;
}
const defaultPrefs: Prefs = { theme: 'system', privacy: false, sidebarCollapsed: false };
const storedPrefs = load<Partial<Prefs> | null>('obs.prefs', {});
const initialPrefs = { ...defaultPrefs, ...storedPrefs, privacy: false };
if (storedPrefs?.privacy) save('obs.prefs', initialPrefs);
export const prefs = createStore<Prefs>(initialPrefs);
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
  connection: ConnectionPhase;
  lastEventAt?: number;
  progress?: IndexProgress;
  events: number;
}
export const live = createStore<Live>({ connected: false, connection: 'reconnecting', events: 0 });
export const useLive = () => useSyncExternalStore(live.subscribe, live.get);
const memoryNotices = createStore<{ items: MemoryUpdatedEvent[] }>({ items: [] });
export const useMemoryNotices = () => useSyncExternalStore(memoryNotices.subscribe, memoryNotices.get).items;
export const dismissMemoryNotice = (id: string) => memoryNotices.set(({ items }) => ({ items: items.filter(item => item.id !== id) }));

/** Invalidation is batched: busy sessions emit many events. Detail/overview keys refetch at most every ~2.5 s, list
 *  keys (session tree, task list, linked-session slices) at most every ~5 s. TanStack only refetches *active* (mounted)
 *  queries on invalidation, so only the visible list query is ever refetched — never a full session list. */
type Batch = { delay: number; keys: Map<string, unknown[]>; preds: Map<string, (k: readonly unknown[]) => boolean>; timer?: number };
const fast: Batch = { delay: 2500, keys: new Map(), preds: new Map() };
const slow: Batch = { delay: 5000, keys: new Map(), preds: new Map() };
/** Queries where only a status change matters right away (nav badges, task "running now"); token growth can wait. */
const lazy: Batch = { delay: 30_000, keys: new Map(), preds: new Map() };
const lastStatus = new Map<string, string | undefined>();
function schedule(b: Batch) {
  if (b.timer) return;
  b.timer = window.setTimeout(() => {
    b.timer = undefined;
    const keys = [...b.keys.values()];
    const preds = [...b.preds.values()];
    b.keys.clear();
    b.preds.clear();
    for (const k of keys) queryClient.invalidateQueries({ queryKey: k });
    if (preds.length) queryClient.invalidateQueries({ predicate: (q) => preds.some((p) => p(q.queryKey)) });
  }, b.delay);
}
function invalidate(key: unknown[], b: Batch = fast) {
  b.keys.set(JSON.stringify(key), key);
  schedule(b);
}
/** `id` dedupes predicates within one batch window. */
function invalidateWhere(id: string, pred: (k: readonly unknown[]) => boolean, b: Batch = slow) {
  b.preds.set(id, pred);
  schedule(b);
}

/** ['sessions','where',{...}] slices: refetch only if the event's session can be in the slice. */
function whereConcerns(k: readonly unknown[], ev: { id: string; harness: string; parentId?: string; thalirisTaskId?: string }) {
  if (k[0] !== 'sessions' || k[1] !== 'where') return false;
  const w = (k[2] ?? {}) as Record<string, string | undefined>;
  if (w.harness && w.harness !== ev.harness) return false;
  if (w.thalirisTaskId) return w.thalirisTaskId === ev.thalirisTaskId;
  if (w.id) return w.id === ev.id;
  if (w.parentId) return w.parentId === ev.parentId;
  if (w.q) return ev.id.includes(w.q);
  return true;
}

export function connectEvents(): () => void {
  let es: EventSource | undefined;
  let retry: number | undefined;
  let closed = false;
  const open = () => {
    es = new EventSource('/api/events');
    es.onopen = () => live.set({ connected: true, connection: 'connected' });
    es.onerror = () => {
      live.set({ connected: false, connection: !navigator.onLine || !live.get().connected ? 'disconnected' : 'reconnecting' });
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
      const prevPhase = live.get().progress?.phase;
      live.set((s) => ({ ...s, connected: true, connection: 'connected', lastEventAt: Date.now(), events: s.events + 1, progress: ev.type === 'index_progress' ? ev.progress : s.progress }));
      switch (ev.type) {
        case 'identity_updated':
          invalidate(['identities']);
          break;
        case 'memory_updated':
          memoryNotices.set(s => s.items.some(item => item.id === ev.id) ? s : { items: [...s.items, ev] });
          break;
        case 'session_updated': {
          invalidate(['workbench']);
          invalidate(['relayHistory']);
          const sk = `${ev.harness}:${ev.id}`;
          const statusChanged = lastStatus.get(sk) !== ev.status;
          lastStatus.set(sk, ev.status);
          invalidate(['overview']); // only refetched while the overview page is mounted
          invalidate(['session', ev.harness, ev.id]);
          // list views: the visible tree page / palette search (bounded) and only the slices this session belongs to
          invalidate(['sessions', 'tree'], slow);
          invalidate(['sessions', 'search'], slow);
          invalidateWhere(`w:${sk}`, (k) => whereConcerns(k, ev));
          invalidate(['counts'], statusChanged ? slow : lazy);
          if (ev.thalirisTaskId) {
            invalidate(['thaliris', 'list'], statusChanged ? slow : lazy);
            invalidate(['thaliris', 'task', ev.thalirisTaskId], slow);
          }
          break;
        }
        case 'quota':
          invalidate(['quota']);
          invalidate(['overview']);
          break;
        case 'run':
          invalidate(['workbench']);
          invalidate(['relayHistory']);
          queryClient.setQueryData(['runs', ev.run.id], ev.run);
          invalidate(['runs']);
          invalidate(['overview']);
          invalidate(['counts']);
          break;
        case 'thaliris_task':
          invalidate(['thaliris']);
          invalidate(['overview']);
          invalidate(['counts']);
          break;
        case 'index_progress':
          // while indexing, totals grow: refresh the overview (batched) so first load visibly fills in
          if (ev.progress.phase !== 'ready') invalidate(['overview']);
          // only on the transition to ready: every (re)connect starts with an index_progress snapshot, and a page
          // that loaded after indexing finished already has fresh data
          if (ev.progress.phase === 'ready' && prevPhase !== undefined && prevPhase !== 'ready') {
            invalidate(['overview']);
            invalidate(['counts']);
            invalidate(['sessions']);
            invalidate(['facets']);
            invalidate(['thaliris']);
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
