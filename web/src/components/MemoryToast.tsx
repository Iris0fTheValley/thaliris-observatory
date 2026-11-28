import { useEffect, useState } from 'react';
import type { MemoryUpdatedEvent } from '../lib/api.ts';
import { dismissMemoryNotice, useMemoryNotices } from '../lib/store.ts';

function MemoryViewer({ notice, close }: { notice: MemoryUpdatedEvent; close: () => void }) {
  const [result, setResult] = useState<{ content: string } | 'error'>();
  useEffect(() => {
    const controller = new AbortController();
    const query = new URLSearchParams({ workspace: notice.workspace, path: notice.relativePath });
    void (async () => {
      try {
        const response = await fetch('/api/memory/file?' + query, { signal: controller.signal });
        if (!response.ok) throw new Error();
        const body = await response.json();
        if (typeof body?.content !== 'string') throw new Error();
        if (!controller.signal.aborted) setResult({ content: body.content });
      } catch {
        if (!controller.signal.aborted) setResult('error');
      }
    })();
    return () => controller.abort();
  }, [notice]);

  return <section className="memory-viewer" aria-label={notice.title}>
    <header>
      <div><strong>{notice.title}</strong><small>{notice.relativePath}</small></div>
      <button className="btn ghost sm" type="button" onClick={close}>关闭</button>
    </header>
    {result === 'error' ? <p role="status">无法读取该记忆文件</p> :
      result ? <pre tabIndex={0}>{result.content}</pre> : <p role="status">读取中…</p>}
  </section>;
}

export function MemoryToast() {
  const [notice] = useMemoryNotices();
  const [viewing, setViewing] = useState<MemoryUpdatedEvent>();
  if (!notice && !viewing) return null;

  return <aside className="memory-popups">
    {viewing && <MemoryViewer key={viewing.id} notice={viewing} close={() => setViewing(undefined)} />}
    {notice && <div className="memory-toast">
      <span role="status">{(notice.action === 'created' ? '已创建 ' : '已更新 ') + notice.relativePath}</span>
      <button className="btn ghost sm" type="button" onClick={() => setViewing(notice)}>查看</button>
      <button className="btn ghost sm" type="button" aria-label="关闭通知" onClick={() => dismissMemoryNotice(notice.id)}>×</button>
    </div>}
  </aside>;
}
