import { get, restartSystem } from './api.ts';
import type { Health } from './api.ts';

const pollInterval = 600;
const recoveryLimit = 20_000;
const requestLimit = 1_500;

function requestSignal(parent: AbortSignal, timeout = requestLimit) {
  return AbortSignal.any([parent, AbortSignal.timeout(Math.ceil(timeout))]);
}

function pause(ms: number, signal: AbortSignal) {
  signal.throwIfAborted();
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', abort);
      resolve();
    }, ms);
    function abort() {
      clearTimeout(timer);
      reject(signal.reason);
    }
    signal.addEventListener('abort', abort, { once: true });
  });
}

function identified(health: Health) {
  return health?.name === 'thaliris-observatory' && Number.isFinite(Date.parse(health.startedAt));
}

export async function restartAndReconnect(signal: AbortSignal) {
  const before = await get<Health>('/api/health', requestSignal(signal));
  if (!identified(before)) throw new Error('Backend identity unavailable');
  const result = await restartSystem(requestSignal(signal));
  if (result?.restarting !== true) throw new Error('Restart not acknowledged');

  const deadline = performance.now() + recoveryLimit;
  let next = performance.now() + pollInterval;
  while (next < deadline) {
    await pause(Math.max(0, next - performance.now()), signal);
    const remaining = deadline - performance.now();
    if (remaining <= 0) break;
    try {
      const health = await get<Health>('/api/health', requestSignal(signal, Math.min(requestLimit, remaining)));
      // The old backend may still serve health while its shutdown is queued.
      if (performance.now() < deadline && identified(health) && (health.startedAt !== before.startedAt ||
          (health.pid !== undefined && before.pid !== undefined && health.pid !== before.pid))) return;
    } catch {
      signal.throwIfAborted();
      // The port can briefly be unreachable during shutdown and respawn.
    }
    next = Math.max(next + pollInterval, performance.now());
  }
  throw new Error('Restart recovery timed out');
}
