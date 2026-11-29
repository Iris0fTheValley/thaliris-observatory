import { useState } from 'react';
import type { ReactNode } from 'react';
import { Link, useLocation, useSearch } from 'wouter';
import { identityItems } from '../../../shared/api.ts';
import { Shell } from '../components/Shell.tsx';
import { Empty, ErrorBox, Loading, Seg, Sens } from '../components/ui.tsx';
import { amendIdentity, draftIdentity, useIdentities, useIdentityDetail, useIdentityModels } from '../lib/api.ts';
import type { IdentityDetail, IdentityDraftInput, IdentityDraftSelection, IdentityProvider, IdentityState } from '../lib/api.ts';
import { baseName } from '../lib/format.ts';
import { returnContext, withReturnContext } from '../lib/returnContext.ts';

const statusLabels: Record<IdentityState, string> = {
  ABSENT: '未建立', CURRENT: '当前', DRIFTED: '存在漂移', INVALID: '需核对',
};
const href = (workspace: string) => '/identities?workspace=' + encodeURIComponent(workspace);

function inline(text: string) {
  return text.split(/(\x60[^\x60]+\x60|\*\*[^*]+\*\*|\*[^*]+\*)/g).map((part, i) => {
    if (i % 2 === 0) return part;
    if (part.startsWith('\x60')) return <code key={i}>{part.slice(1, -1)}</code>;
    if (part.startsWith('**')) return <strong key={i}>{part.slice(2, -2)}</strong>;
    return <em key={i}>{part.slice(1, -1)}</em>;
  });
}

function Markdown({ text }: { text: string }) {
  const blocks: ReactNode[] = [];
  const lines = text.split(/\r\n|\n|\r/);
  const heading = /^ {0,3}(#{1,6})[ \t]+(.+?)\s*$/;
  const fence = /^ {0,3}(\x60{3,}|~{3,})/;
  const bullet = /^\s*[-+*]\s+/;
  const numbered = /^\s*\d+[.)]\s+/;
  const quote = /^ {0,3}> ?/;
  const rule = /^ {0,3}(?:-{3,}|\*{3,}|_{3,})\s*$/;
  const special = [heading, fence, bullet, numbered, quote, rule];
  let index = 0;
  const take = (match: (line: string) => boolean) => {
    const group = [];
    while (index < lines.length && match(lines[index])) group.push(lines[index++]);
    return group;
  };
  while (index < lines.length) {
    const key = index;
    const line = lines[index];
    const h = heading.exec(line);
    const f = fence.exec(line);
    if (!line.trim()) index++;
    else if (h) {
      index++;
      const Tag = (['h2', 'h3', 'h4', 'h5', 'h6', 'h6'] as const)[h[1].length - 1];
      blocks.push(<Tag key={key}>{inline(h[2].replace(/[ \t]+#+$/, ''))}</Tag>);
    } else if (f) {
      index++;
      const marker = f[1];
      const close = new RegExp('^ {0,3}' + marker[0] + '{' + marker.length + ',}\\s*$');
      const content = take(row => !close.test(row));
      if (index < lines.length) index++;
      blocks.push(<pre key={key}><code>{content.join('\n')}</code></pre>);
    } else if (bullet.test(line) || numbered.test(line)) {
      const ordered = numbered.test(line);
      const Tag = ordered ? 'ol' : 'ul';
      const marker = ordered ? numbered : bullet;
      blocks.push(<Tag key={key}>{take(row => marker.test(row)).map((row, i) =>
        <li key={i}>{inline(row.replace(marker, ''))}</li>)}</Tag>);
    } else if (quote.test(line)) {
      blocks.push(<blockquote key={key}>{inline(take(row => quote.test(row)).map(row => row.replace(quote, '')).join('\n'))}</blockquote>);
    } else if (rule.test(line)) {
      index++;
      blocks.push(<hr key={key} />);
    } else {
      index++;
      const rest = take(row => !!row.trim() && !special.some(pattern => pattern.test(row)));
      blocks.push(<p key={key}>{inline([line, ...rest].join('\n'))}</p>);
    }
  }
  return <article className="identity-markdown sensitive">{blocks}</article>;
}

const initialAnswers = { coreGoal: '', boundaries: '', evolvingDirections: '' };
const prompts = {
  coreGoal: '1. 这个项目的核心目标与长期定位是什么？',
  boundaries: '2. 哪些边界、原则或红线绝对不能违背？',
  evolvingDirections: '3. 哪些方向或实现细节允许随阶段演进？',
};
const modes = [
  { v: 'session_doc', l: '导入会话文档（推荐）' },
  { v: 'questions', l: '3 问快速引导' },
] as const;

function IdentityEditor({ base, onSaved, onCancel }: { base: IdentityDetail; onSaved: (version: number) => void; onCancel: () => void }) {
  const options = useIdentityModels();
  const [mode, setMode] = useState<IdentityDraftInput['mode']>('session_doc');
  const [selection, setSelection] = useState<IdentityDraftSelection>({});
  const [filename, setFilename] = useState<string>();
  const [content, setContent] = useState('');
  const [answers, setAnswers] = useState(initialAnswers);
  const [text, setText] = useState(base.text ?? '');
  const [summary, setSummary] = useState('');
  const [rationale, setRationale] = useState('');
  const [humanInstruction, setHumanInstruction] = useState('');
  const [busy, setBusy] = useState<'draft' | 'amend' | null>(null);
  const [error, setError] = useState('');
  const [fallback, setFallback] = useState(false);
  const provider = options.data?.providers.find(item => item.id === (selection.provider ?? options.data?.defaultProvider));
  const model = provider?.models.find(item => item.id === (selection.model ?? provider.defaultModel));
  const effort = selection.effort ?? model?.defaultEffort ?? undefined;
  const items = identityItems(text);
  const unique = new Set(items.map(item => item.id)).size === items.length;

  async function addFile(file: File | undefined) {
    if (!file || busy) return;
    setError('');
    if (!/\.(md|txt|json)$/i.test(file.name)) return setError('请选择 .md、.txt 或 .json 文件。');
    if (options.data && file.size > options.data.maxBytes) return setError('文件超过设定的大小限制。');
    try {
      setContent(await file.text());
      setFilename(file.name);
    } catch { setError('无法读取所选文件。'); }
  }

  async function generate() {
    if (busy) return;
    setBusy('draft');
    setError('');
    setFallback(false);
    try {
      const execution = { workspace: base.workspace, provider: provider?.id, model: model?.id, effort };
      const draft = await draftIdentity(mode === 'session_doc'
        ? { ...execution, mode, filename, content }
        : { ...execution, mode, answers });
      setText(draft.text);
      setFallback(draft.source === 'questions');
    } catch (err) {
      setError(err instanceof Error ? err.message : '生成初稿失败。');
    } finally {
      setBusy(null);
    }
  }

  async function save() {
    if (busy) return;
    setBusy('amend');
    setError('');
    try {
      const detail = await amendIdentity({
        workspace: base.workspace, text, summary, rationale, humanInstruction,
        baseVersion: base.version ?? 0, baseSha256: base.on_disk_sha256,
      });
      onSaved(detail.amendedVersion);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Core 写入失败。');
    } finally {
      setBusy(null);
    }
  }

  const inputReady = mode === 'session_doc' ? !!provider && !!content.trim() : Object.values(answers).every(value => value.trim());
  return <section className="identity-editor" aria-label="项目身份编辑">
    <fieldset disabled={!!busy}>
      <Seg value={mode} options={[...modes]} onChange={setMode} label="初稿来源" />
      {mode === 'session_doc' ? <div className="identity-import" onDragOver={event => event.preventDefault()}
        onDrop={event => { event.preventDefault(); void addFile(event.dataTransfer.files[0]); }}>
        <label className="field">
          <span>会话文档</span>
          <input type="file" accept=".md,.txt,.json" onChange={event => {
            void addFile(event.currentTarget.files?.[0]);
            event.currentTarget.value = '';
          }} />
        </label>
        {filename && <small className="muted"><Sens>{filename}</Sens></small>}
        <textarea aria-label="会话文档内容" rows={6} value={content} onChange={event => setContent(event.target.value)}
          placeholder="拖入或上传导出的 AI 思考会话文档（.md / .txt / .json），或直接粘贴内容" />
      </div> : Object.entries(prompts).map(([name, prompt]) => {
        const field = name as keyof typeof prompts;
        return <label className="field" key={name}>
          <span>{prompt}</span>
          <textarea rows={2} value={answers[field]} onChange={event => setAnswers({ ...answers, [field]: event.target.value })} />
        </label>;
      })}
      <div className="identity-models">
        <label className="field"><span>执行后端</span>
          <select value={provider?.id ?? ''} disabled={!options.data?.providers.length} onChange={event =>
            setSelection({ provider: event.target.value as IdentityProvider })}>
            {!provider && <option value="" disabled>{options.isPending ? '正在读取…' : options.data?.providers.length ? '请选择' : '无可用后端'}</option>}
            {options.data?.providers.map(item => <option key={item.id} value={item.id}>{item.label}</option>)}
          </select>
        </label>
        <label className="field"><span>模型</span>
          <select value={model?.id ?? ''} disabled={!provider?.models.length} onChange={event =>
            setSelection({ provider: provider?.id, model: event.target.value })}>
            {!model && <option value="">后端默认</option>}
            {provider?.models.map(item => <option key={item.id} value={item.id}>{item.id}</option>)}
          </select>
        </label>
        <label className="field"><span>思考强度</span>
          <select value={effort ?? ''} disabled={!model?.efforts.length} onChange={event =>
            setSelection({ provider: provider?.id, model: model?.id, effort: event.target.value })}>
            {!effort && <option value="">后端默认</option>}
            {model?.efforts.map(value => <option key={value} value={value}>{value}</option>)}
          </select>
        </label>
      </div>
      {options.error && <ErrorBox error={options.error} />}
      <div className="identity-actions">
        <button type="button" className="btn sm" disabled={!inputReady} onClick={() => void generate()}>
          {busy === 'draft' ? '正在理解会话并生成初稿…' : '生成身份初稿'}
        </button>
        {fallback && <span className="muted" role="status">已按三问答案整理初稿，请核对后确认。</span>}
      </div>
      <label className="field"><span>项目身份正文（可自由修改锚点，格式如 ## P-1. 标题）</span>
        <textarea className="identity-source" rows={14} value={text} onChange={event => setText(event.target.value)} />
      </label>
      <div className="identity-anchors" aria-live="polite">
        <span>已识别锚点：</span>{items.length ? items.map((item, index) => <code key={index} title={item.title}>{item.id}</code>) : <span className="muted">无</span>}
        {!unique && <span className="identity-error">锚点 ID 必须唯一</span>}
      </div>
      <label className="field"><span>修订摘要</span>
        <input value={summary} maxLength={300} onChange={event => setSummary(event.target.value)} />
      </label>
      <label className="field"><span>修订原因 / 人工确认说明</span>
        <textarea rows={2} value={rationale} onChange={event => setRationale(event.target.value)} />
      </label>
      <label className="field"><span>人工确认指令</span>
        <textarea rows={2} value={humanInstruction} onChange={event => setHumanInstruction(event.target.value)} />
      </label>
      {error && <div className="identity-error" role="alert">{error}</div>}
      <div className="identity-actions">
        <button type="button" className="btn" onClick={onCancel}>取消</button>
        <button type="button" className="btn primary" onClick={() => void save()}
          disabled={!items.length || !unique || !summary.trim() || !rationale.trim() || !humanInstruction.trim()}>
          {busy === 'amend' ? '正在调用 Core 写入…' : '确认并通过 Core 正式落盘'}
        </button>
      </div>
    </fieldset>
  </section>;
}

function SavedIdentity({ version }: { version: number }) {
  return <div className="identity-success" role="status">
    已正式落盘至 .project-identity/versions/v{String(version).padStart(4, '0')}.md，并自动接入派单上下文注入。
  </div>;
}

function WorkspaceIdentity({ workspace }: { workspace: string }) {
  const query = useIdentityDetail(workspace);
  const [base, setBase] = useState<IdentityDetail>();
  const [savedVersion, setSavedVersion] = useState<number>();
  const detail = query.data;
  return <section className="card identity-detail">
    <header className="identity-detail-head">
      <div className="identity-binding">
        {detail ? <>当前绑定仓库：<Sens>{detail.workspace}</Sens></> : <>待验证路径：<Sens>{workspace}</Sens></>}
      </div>
      {detail && <div className="identity-actions">
        <h2><Sens>{detail.name}</Sens></h2>
        <span className={'chip ' + (detail.state === 'CURRENT' ? 'good' : detail.state === 'ABSENT' ? '' : 'warn')}>
          {statusLabels[detail.state]}{detail.version == null ? '' : ' · v' + detail.version}
        </span>
        {!base && <button className="btn primary" type="button" onClick={() => { setBase(detail); setSavedVersion(undefined); }}>
          {detail.state === 'ABSENT' ? '建立项目身份' : '修订项目身份'}
        </button>}
      </div>}
      {!!detail?.items.length && <div className="identity-anchors" aria-label="当前身份锚点">
        {detail.items.map(item => <code key={item.id} title={item.title}>{item.id}</code>)}
      </div>}
    </header>
    {query.isPending && <div className="card-body"><Loading /></div>}
    {query.error && <div className="card-body"><ErrorBox error={query.error} /></div>}
    {savedVersion !== undefined && <SavedIdentity version={savedVersion} />}
    {base ? <IdentityEditor base={base} onCancel={() => setBase(undefined)} onSaved={version => { setSavedVersion(version); setBase(undefined); }} />
      : detail?.text ? <Markdown text={detail.text} />
      : detail && <Empty title={detail.state === 'ABSENT' ? '当前仓库尚未建立项目身份' : '当前仓库没有可显示的身份正文'} />}
  </section>;
}

export function IdentityLibrary() {
  const catalog = useIdentities();
  const [, navigate] = useLocation();
  const search = useSearch();
  const workspace = new URLSearchParams(search).get('workspace') ?? '';
  const back = returnContext('/identities', search);
  const projectHref = (path: string) => back ? withReturnContext(href(path), back.origin) : href(path);
  const [manual, setManual] = useState('');
  const [added, setAdded] = useState<string[]>([]);
  const projects = new Map([
    ...(catalog.data?.projects ?? []),
    ...(catalog.data?.unavailable ?? []),
  ].map(project => [project.workspace, project]));
  const paths = [...new Set([...projects.keys(), ...added, ...(workspace ? [workspace] : [])])];
  return <Shell title={workspace ? <Sens title={workspace}>{baseName(workspace)}</Sens> : '身份库'}
    crumbs={workspace && <><Link href="/identities">身份库</Link><span>/</span></>}>
    <div className="identity-grid">
      <aside className="card identity-directory">
        <div className="card-head"><h3>项目</h3></div>
        <form className="identity-path-form" onSubmit={event => {
          event.preventDefault();
          const target = manual.trim();
          if (!target) return;
          setAdded(previous => [...new Set([...previous, target])]);
          navigate(projectHref(target));
          setManual('');
        }}>
          <input aria-label="项目绝对路径" placeholder="项目绝对路径" value={manual} onChange={event => setManual(event.target.value)} />
          <button className="btn sm" disabled={!manual.trim()}>添加项目路径</button>
        </form>
        {catalog.isPending && <div className="card-body"><Loading rows={2} /></div>}
        {catalog.error && <div className="card-body"><ErrorBox error={catalog.error} /></div>}
        <nav className="identity-projects" aria-label="身份库项目">
          {paths.map(value => {
            const entry = projects.get(value);
            return <Link key={value} href={projectHref(value)} aria-current={workspace === value ? 'page' : undefined}>
              <span><Sens>{entry?.name ?? baseName(value)}</Sens></span>
              <small>{entry && ('state' in entry ? statusLabels[entry.state] : '状态暂不可用')}</small>
              <code><Sens title={value}>{value}</Sens></code>
            </Link>;
          })}
        </nav>
      </aside>
      {workspace ? <WorkspaceIdentity key={workspace} workspace={workspace} />
        : <section className="card identity-empty"><Empty title="选择一个项目或添加项目路径" /></section>}
    </div>
  </Shell>;
}
