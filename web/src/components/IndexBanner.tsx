// First start (or a cold cache): the index is still being built. Show progress everywhere, not a blank page.
import type { IndexProgress } from '../lib/api.ts';
import { bytes, duration } from '../lib/format.ts';
import { useNow } from '../lib/store.ts';

export function IndexBanner({ p }: { p: IndexProgress }) {
  const now = useNow(1000);
  const frac = p.bytesTotal > 0 ? p.bytesDone / p.bytesTotal : p.filesTotal > 0 ? p.filesDone / p.filesTotal : 0;
  const elapsed = now - Date.parse(p.startedAt);
  const eta = frac > 0.05 && Number.isFinite(elapsed) ? (elapsed / frac) * (1 - frac) : undefined;
  return (
    <div className="index-banner" role="status" aria-live="polite">
      <div className="row small" style={{ gap: 10, minWidth: 0 }}>
        <span className="sdot idle" />
        <b style={{ fontWeight: 600 }}>{p.phase === 'starting' ? '正在扫描数据源…' : '正在建立索引'}</b>
        {p.filesTotal > 0 && (
          <span className="muted num ellipsis">
            {p.filesDone}/{p.filesTotal} 文件 · {bytes(p.bytesDone)} / {bytes(p.bytesTotal)} · {(frac * 100).toFixed(0)}%{eta !== undefined ? ` · 约 ${duration(eta)}` : ''}
          </span>
        )}
        <span className="grow" />
        <span className="muted hide-sm">数字会随索引推进而增长，页面会自动刷新</span>
      </div>
      <div className="index-bar">
        <i style={{ width: `${Math.max(2, frac * 100)}%` }} />
      </div>
    </div>
  );
}
