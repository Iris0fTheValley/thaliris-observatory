import { Link } from 'wouter';
import { diagnosticPointer, diagnosticText, safeRunId } from '../lib/diagnostics.ts';
import type { DiagnosticInfo } from '../lib/diagnostics.ts';
import { dateTime } from '../lib/format.ts';
import { withReturnContext } from '../lib/returnContext.ts';
import { usePrefs } from '../lib/store.ts';
import { CopyText } from './Markdown.tsx';
import './Diagnostic.css';

function evidence(info: DiagnosticInfo) {
  const runs = new Set<string>();
  const pointers = new Set<string>();
  const run = safeRunId(info.runId);
  if (run) runs.add(run);
  const event = diagnosticPointer(info.eventId);
  if (event) pointers.add(event);
  for (const pointer of info.pointers ?? []) {
    if (typeof pointer !== 'string') continue;
    const route = /^\/(?:api\/)?runs\/([\w.-]+)(?:\/events)?$/.exec(pointer.trim());
    const id = safeRunId(route?.[1]);
    const text = diagnosticPointer(pointer);
    if (id) runs.add(id);
    if (text) pointers.add(text);
  }
  return { runs: [...runs], pointers: [...pointers] };
}

export function Diagnostic({ info, origin, summary, facts, alert }: {
  info: DiagnosticInfo;
  origin: 'workbench' | 'overview';
  summary?: string;
  facts?: string;
  alert?: boolean;
}) {
  const { privacy } = usePrefs();
  const reason = diagnosticText(info.reason);
  const detail = diagnosticText(info.detail);
  const code = diagnosticText(info.code);
  const projectedSummary = diagnosticText(info.summary);
  const time = info.ts && Number.isFinite(Date.parse(info.ts)) ? new Date(info.ts).toISOString() : undefined;
  const localizedSummary = projectedSummary && /\p{Script=Han}/u.test(projectedSummary) ? projectedSummary : undefined;
  const description = !privacy && localizedSummary || summary;
  const { runs, pointers } = privacy ? { runs: [], pointers: [] } : evidence(info);
  const lines = [
    code && '错误码 ' + code,
    ...new Set([projectedSummary, reason, detail].filter(value => value && value !== description && value !== code)),
  ].filter(Boolean);
  const log = [time && '时间 ' + time, ...lines,
    ...new Set([...runs.map(id => '/runs/' + encodeURIComponent(id)), ...pointers])].filter(Boolean).join('\n');
  return <div className="diagnostic" role={alert ? 'alert' : undefined}>
    {(description || facts) && <p className="diagnostic-summary">{[description, facts].filter(Boolean).join(' · ')}</p>}
    {!privacy && (log || description) && <details className="diagnostic-log">
      <summary>查看错误日志</summary>
      {log && <>
        <div className="diagnostic-controls"><CopyText text={log} label="复制日志" className="diagnostic-button" />
          {time && <time dateTime={time}>{dateTime(time)}</time>}</div>
        {lines.length > 0 && <pre>{lines.join('\n')}</pre>}
      </>}
      {!lines.length && !time && <p>后端未提供错误原因、代码或时间。</p>}
      {(runs.length > 0 || pointers.length > 0) && <ul className="diagnostic-evidence" aria-label="诊断证据">
        {runs.map((id, i) => <li key={'run:' + id}><Link href={withReturnContext('/runs/' + encodeURIComponent(id), origin)}>
          查看运行证据{runs.length > 1 ? ' ' + (i + 1) : ''}</Link></li>)}
        {pointers.map(pointer => <li key={'pointer:' + pointer}><CopyText className="md-file-ref" text={pointer} title={pointer} label={pointer} /></li>)}
      </ul>}
    </details>}
    {privacy && (log || info.runId || info.eventId || info.pointers?.length) ? <span className="diagnostic-private">日志内容已隐藏</span> : null}
  </div>;
}
