import { useMemo, useState } from 'react';
import { Link, useLocation } from 'wouter';
import type { SessionRow, ThalirisHandoff, ThalirisTaskDetail, ThalirisTaskSummary } from '../lib/api.ts';
import { useSessionsWhere, useTask, useTasks } from '../lib/api.ts';
import { ago, baseName, compact, dateTime, duration, fullTime, normRole, ROLE_LABEL } from '../lib/format.ts';
import { roleColor, SLOTS, OTHER } from '../lib/colors.ts';
import { useLocal, useNow } from '../lib/store.ts';
import { Shell } from '../components/Shell.tsx';
import { Card, CopyText, Empty, ErrorBox, HarnessTag, Legend, Loading, Sens, Seg, Stat, TipRows, tip } from '../components/ui.tsx';
import { STALE_MS, isRunning, sessionHref, taskLastSeen } from '../components/domain.tsx';
import type { TaskActivity } from '../components/domain.tsx';
import { IconAlert, IconCheck, IconInfo, IconSearch, IconX } from '../components/icons.tsx';

// ------------------------------------------------------------------ list

export function TasksView() {
  const q = useTasks();
  const [, nav] = useLocation();
  // Keep the dispatch view focused on work happening now. Historical ledger
  // entries remain available through the explicit status switch.
  const [st, setSt] = useState('running');
  const [text, setText] = useState('');
  const now = useNow(60_000);
  // running / last activity come from the server (ThalirisTaskSummary.activity): no session list is fetched here
  const seen = (t: ThalirisTaskSummary) => taskLastSeen(t);
  const list = (q.data ?? [])
    .filter((t) => (st === 'all' || (st === 'running' ? isRunning(t) : t.status === st)) && (!text || [t.id, t.goal, t.milestone, t.workspace].some((v) => v?.toLowerCase().includes(text.toLowerCase()))))
    .sort((a, b) => (isRunning(b) ? 1 : 0) - (isRunning(a) ? 1 : 0) || (seen(b) ?? '').localeCompare(seen(a) ?? ''));
  const statuses = [...new Set((q.data ?? []).map((t) => t.status))];
  const tot = q.data ?? [];
  const runningTasks = tot.filter(isRunning).length;
  const staleActive = tot.filter((t) => t.status === 'ACTIVE' && !isRunning(t) && now - Date.parse(seen(t) ?? '1970') > STALE_MS).length;
  return (
    <Shell title="Thaliris 调度">
      {q.error && <ErrorBox error={q.error} />}
      {!q.data && !q.error && <Loading rows={8} />}
      {q.data && (
        <div className="stack">
          <Card flush>
            <div className="stat-strip">
              <Stat label="任务" value={tot.length} foot={statuses.map((s) => `${s} ${tot.filter((t) => t.status === s).length}`).join(' · ')} />
              <Stat
                label="正在运行"
                value={runningTasks}
                foot={`有运行中子会话的任务 · 账本 ACTIVE ${tot.filter((t) => t.status === 'ACTIVE').length}${staleActive ? `（其中 ${staleActive} 个超过 24h 无活动）` : ''}`}
              />
              <Stat label="交接 (handoff)" value={compact(tot.reduce((a, t) => a + t.counts.handoffs, 0))} foot="所有任务合计" />
              <Stat label="待处理观察" value={tot.reduce((a, t) => a + t.counts.openObservations, 0)} foot={`${tot.reduce((a, t) => a + t.counts.unresolvedJudgments, 0)} 个未解决判断`} />
            </div>
          </Card>
          <div className="toolbar" style={{ marginBottom: 0 }}>
            <div className="search">
              <IconSearch />
              <input className="input" placeholder="搜索目标 / 里程碑 / 工作区 / id" value={text} onChange={(e) => setText(e.target.value)} aria-label="搜索任务" />
            </div>
            <Seg value={st} onChange={setSt} options={[{ v: 'all', l: '全部' }, { v: 'running', l: '正在运行' }, ...statuses.map((s) => ({ v: s, l: s }))]} label="状态" />
            <span className="small muted hide-sm">按「正在运行 → 最近活动」排序</span>
          </div>
          <Card flush>
            <div className="tbl-wrap">
              <table className="tbl">
                <thead>
                  <tr>
                    <th>状态</th>
                    <th>目标</th>
                    <th className="hide-sm">工作区</th>
                    <th className="hide-sm">Harness</th>
                    <th title="关联子会话中正在运行 / 空闲的数量">运行中</th>
                    <th className="num">需求</th>
                    <th className="num">交接</th>
                    <th className="num" title="待处理观察 (open observations)">观察</th>
                    <th className="num" title="未解决判断 (unresolved judgments)">判断</th>
                    <th className="num" title="state.json 修改时间与关联会话最后活动中较新的一个（文件/会话时间，不是账本时间戳）">最后活动</th>
                  </tr>
                </thead>
                <tbody>
                  {list.map((t) => {
                    const a = t.activity;
                    const last = seen(t);
                    const stale = !isRunning(t) && now - Date.parse(last ?? '1970') > STALE_MS;
                    return (
                    <tr key={t.id} className={`clickable ${stale && t.status === 'ACTIVE' ? 'dim' : ''}`} onClick={() => nav(`/thaliris/${t.id}`)}>
                      <td>
                        <TaskStatus s={t.status} stale={stale} />
                      </td>
                      <td style={{ maxWidth: 420 }}>
                        <div className="ellipsis" style={{ fontWeight: 550 }}>
                          <Sens>{t.goal ?? '（无目标描述）'}</Sens>
                        </div>
                        <div className="tiny faint row" style={{ gap: 6, minWidth: 0 }}>
                          <span className="mono nowrap">
                            {t.id.slice(0, 8)} · rev {t.revision}
                          </span>
                          {t.milestone && (
                            <span className="ellipsis" title="里程碑">
                              · <Sens>{t.milestone}</Sens>
                            </span>
                          )}
                        </div>
                      </td>
                      <td className="hide-sm muted ellipsis" style={{ maxWidth: 160 }} title={t.workspace}>
                        <Sens>{baseName(t.workspace)}</Sens>
                      </td>
                      <td className="hide-sm">{t.harness ? <HarnessTag h={t.harness} short /> : <span className="faint">—</span>}</td>
                      <td>
                        <LiveCount a={a} />
                      </td>
                      <td className="num">{t.counts.requirements}</td>
                      <td className="num">{t.counts.handoffs}</td>
                      <td className="num" style={{ color: t.counts.openObservations ? 'var(--warn-ink)' : undefined }}>
                        {t.counts.openObservations || <span className="faint">0</span>}
                      </td>
                      <td className="num" style={{ color: t.counts.unresolvedJudgments ? 'var(--warn-ink)' : undefined }}>
                        {t.counts.unresolvedJudgments || <span className="faint">0</span>}
                      </td>
                      <td className="num small muted nowrap" title={last ? fullTime(last) : undefined}>
                        {ago(last, now)}
                      </td>
                    </tr>
                    );
                  })}
                </tbody>
              </table>
              {list.length === 0 && <Empty title="没有匹配的任务" />}
            </div>
          </Card>
        </div>
      )}
    </Shell>
  );
}

function TaskStatus({ s, stale }: { s: string; stale?: boolean }) {
  const cls = s === 'ACTIVE' ? (stale ? '' : 'accent') : s === 'DONE' ? '' : 'warn';
  return (
    <span className={`chip ${cls}`} title={s === 'ACTIVE' && stale ? '账本状态为 ACTIVE（任务未关闭），但超过 24 小时没有文件或会话活动' : '账本中的 Core status'}>
      {s}
      {s === 'ACTIVE' && stale && <span className="faint"> · 闲置</span>}
    </span>
  );
}

export function LiveCount({ a }: { a?: TaskActivity }) {
  if (!a || (!a.liveSessions && !a.idleSessions)) return <span className="faint small">—</span>;
  return (
    <span className="row small" style={{ gap: 6 }} title={`关联会话：${a.liveSessions} 运行中 · ${a.idleSessions} 空闲 · 共 ${a.linkedSessions}`}>
      {a.liveSessions > 0 && (
        <span className="row" style={{ gap: 4, color: 'var(--good-ink)' }}>
          <span className="sdot live pulse" /> {a.liveSessions}
        </span>
      )}
      {a.idleSessions > 0 && (
        <span className="row muted" style={{ gap: 4 }}>
          <span className="sdot idle" /> {a.idleSessions}
        </span>
      )}
    </span>
  );
}

// ------------------------------------------------------------------ detail

export function TaskDetailView({ id }: { id: string }) {
  const q = useTask(id);
  const t = q.data;
  return (
    <Shell
      crumbs={
        <>
          <Link href="/thaliris">Thaliris 调度</Link>
          <span>/</span>
        </>
      }
      title={t ? <Sens>{t.goal ?? t.id}</Sens> : id.slice(0, 8)}
      actions={t && <TaskStatus s={t.status} />}
    >
      {q.error && <ErrorBox error={q.error} />}
      {!t && !q.error && <Loading rows={10} />}
      {t && <TaskBody t={t} />}
    </Shell>
  );
}

function TaskBody({ t }: { t: ThalirisTaskDetail }) {
  // lean rows of the task's own sessions (bounded by the task), for the dispatch Gantt
  const linked = useSessionsWhere<SessionRow>({ thalirisTaskId: t.id, fields: 'lean' });
  const a = t.activity;
  return (
    <div className="stack">
      <div className="row wrap small muted" style={{ gap: 12 }}>
        <span className="mono">
          {t.id} <CopyText text={t.id} />
        </span>
        <span>rev {t.revision}</span>
        {t.milestone && (
          <span>
            里程碑：<Sens>{t.milestone}</Sens>
          </span>
        )}
        {t.executionMode && <span>模式：{t.executionMode}</span>}
        {t.harness && <HarnessTag h={t.harness} />}
        <span className="mono sensitive" title={t.workspace}>
          {t.workspace}
        </span>
        {t.controllerSessionId && t.harness && (
          <Link href={sessionHref({ harness: t.harness, id: t.controllerSessionId })} className="chip accent">
            Controller 会话 →
          </Link>
        )}
        <Link href={`/sessions?task=${encodeURIComponent(t.id)}`} className="chip">
          关联会话{a ? ` ${a.linkedSessions}` : ''}
        </Link>
        {a && (a.liveSessions > 0 || a.idleSessions > 0) && <LiveCount a={a} />}
      </div>
      <Facts t={t} />
      <Dispatch t={t} sessions={linked.data} />
      <div className="grid cols-2">
        <Matrix t={t} />
        <Observations t={t} />
      </div>
      <div className="grid cols-3">
        <ListCard title="进行中的工作" items={t.activeWork} empty="没有记录进行中的工作" />
        <ListCard title="待处理" items={t.pending} empty="没有待处理项" />
        <Records t={t} />
      </div>
    </div>
  );
}

const CORE_STATUS_ZH: Record<string, string> = {
  ACTIVE: '进行中（未关闭）',
  DONE: '已完成',
  CLOSED: '已关闭',
  BLOCKED: '受阻',
  PAUSED: '已暂停',
  SUSPENDED: '已暂停',
  CANCELLED: '已取消',
  CANCELED: '已取消',
  ABANDONED: '已放弃',
  FAILED: '失败',
};

/** Unknown is always 未知, never 0 or "done"; the reason follows unless `short`. */
function UnknownFact({ why, short }: { why: string; short?: boolean }) {
  return (
    <span title={why}>
      <span className="val-unknown">未知</span>
      {!short && <span className="small muted" style={{ fontWeight: 400 }}>（{why}）</span>}
    </span>
  );
}

/** "a 2 · b 0 · c 1" → only the non-zero parts. */
const parts = (xs: [string, number | null | undefined][]) =>
  xs
    .filter(([, n]) => (n ?? 0) > 0)
    .map(([l, n]) => `${l} ${n}`)
    .join(' · ');

interface FactView {
  k: string;
  head: React.ReactNode;
  detail?: React.ReactNode;
  src: string;
  icon: React.ReactNode;
}

/** The four facts in Chinese, worded from the structured `factsDetail` (the English `facts` strings are only a fallback
 *  for an older server). They stay four separate facts: native completion ≠ tests ≠ product acceptance. */
function factViews(t: ThalirisTaskDetail): FactView[] {
  const d = t.factsDetail;
  const icon = <IconCheck width={12} height={12} />;
  if (!d) {
    const f = t.facts;
    const v = (x?: string) => (x ? x : <UnknownFact why="账本里没有这一项的记录" />);
    return [
      { k: '核心状态', head: v(f.coreStatus), src: 'Controller 账本中的任务状态', icon: <IconInfo width={12} height={12} /> },
      { k: '原生完成', head: v(f.nativeCompleted), src: 'harness 报告的派发结束情况（≠ 工作被接受）', icon },
      { k: '测试', head: v(f.tests), src: '账本中记录的测试结果', icon },
      { k: '产品验收', head: v(f.productAcceptance), src: 'Controller 对需求的判断（只有 Controller 能做出）', icon },
    ];
  }
  const cs = d.coreStatus;
  const core: FactView = {
    k: '核心状态',
    head:
      cs.state === 'reported' && cs.status ? (
        <span className="row wrap" style={{ gap: 6 }}>
          {CORE_STATUS_ZH[cs.status.toUpperCase()] ?? '账本状态'}
          <span className="chip mono" style={{ height: 18 }}>{cs.status}</span>
        </span>
      ) : (
        <UnknownFact why="state.json 里没有任务状态" />
      ),
    detail: cs.status === 'ACTIVE' ? '只表示任务未关闭，不代表此刻有工作在运行' : undefined,
    src: 'Controller 账本 state.json 中的任务状态',
    icon: <IconInfo width={12} height={12} />,
  };

  const n = d.nativeCompleted;
  const native: FactView = {
    k: '原生完成',
    head:
      n.state === 'unreported' ? (
        <UnknownFact why="账本里没有原生派发（lifecycle）记录" />
      ) : n.state === 'all_terminal' ? (
        <span className="chip good">
          <IconCheck width={11} height={11} /> 全部 {n.total} 个派发已原生结束
        </span>
      ) : (
        <span>
          {n.total} 个派发中 <b className="num">{n.terminal}</b> 个已原生结束
        </span>
      ),
    detail:
      n.state === 'unreported'
        ? undefined
        : [parts([['未结束', n.open], ['状态未知', n.statusUnknown]]), Object.entries(n.byStatus).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} ${v}`).join(' · ')].filter(Boolean).join('；'),
    src: 'harness 报告的派发结束情况（≠ 工作被接受）',
    icon,
  };

  const te = d.tests;
  const LAST: Record<string, React.ReactNode> = {
    passed: (
      <span className="chip good">
        <IconCheck width={11} height={11} /> 最近一次：通过
      </span>
    ),
    failed: (
      <span className="chip crit">
        <IconX width={11} height={11} /> 最近一次：失败
      </span>
    ),
    unknown: (
      <span>
        最近一次：<span className="val-unknown">结果未知</span>
        {te.lastStatus && (
          <>
            {' '}
            <span className="chip mono sensitive" style={{ height: 18 }} title="账本中记录的原始结果">
              {te.lastStatus}
            </span>
          </>
        )}
      </span>
    ),
  };
  const tests: FactView = {
    k: '测试',
    head: te.state === 'unreported' ? <UnknownFact why="账本里没有测试 / 验证结果记录" /> : LAST[te.state],
    detail: te.state === 'unreported' ? undefined : `共 ${te.results} 条验证结果${parts([['通过', te.passed], ['失败', te.failed], ['结果未知', te.unknown]]) ? `：${parts([['通过', te.passed], ['失败', te.failed], ['结果未知', te.unknown]])}` : ''}`,
    src: '账本中记录的验证结果（verification_results）',
    icon,
  };

  const pa = d.productAcceptance;
  const resolved = pa.satisfied + pa.noCurrentImpact;
  const acceptance: FactView = {
    k: '产品验收',
    head:
      pa.state === 'unreported' ? (
        <UnknownFact why="账本里没有需求记录" />
      ) : pa.state === 'unjudged' ? (
        <span>
          {pa.requirements} 项需求均未判断：<UnknownFact short why="Controller 还没有对任何需求做出判断" />
        </span>
      ) : pa.state === 'accepted' ? (
        <span className="chip good">
          <IconCheck width={11} height={11} /> 全部 {pa.requirements} 项需求已满足
        </span>
      ) : pa.state === 'partial' ? (
        <span className="chip warn">
          {resolved}/{pa.requirements} 项需求已满足
        </span>
      ) : (
        // none resolved: red only when a judgment asks for repair; "unknown" outcomes stay neutral
        <span className={`chip ${pa.repair > 0 ? 'crit' : ''}`}>
          {pa.repair > 0 && <IconX width={11} height={11} />} 0/{pa.requirements} 项需求已满足
        </span>
      ),
    detail:
      pa.state === 'unreported'
        ? undefined
        : parts([
            ['满足', pa.satisfied],
            ['无当前影响', pa.noCurrentImpact],
            ['需修复', pa.repair],
            ['判断为未知', pa.unknownOutcome],
            ...Object.entries(pa.other),
            ['未判断', pa.unjudged],
          ]),
    src: 'Controller 对每项需求的最新判断（只有 Controller 能做出）',
    icon,
  };
  return [core, native, tests, acceptance];
}

function Facts({ t }: { t: ThalirisTaskDetail }) {
  return (
    <Card title="四项独立事实" sub="不合并为单一的「完成」：原生完成 ≠ 测试通过 ≠ 产品验收">
      <div className="facts" style={{ margin: '-12px -14px' }}>
        {factViews(t).map((it) => (
          <div className="fact" key={it.k}>
            <div className="k">
              {it.icon}
              {it.k}
            </div>
            <div className="v">{it.head}</div>
            {it.detail && <div className="small muted" style={{ marginTop: 3 }}>{it.detail}</div>}
            <div className="src">{it.src}</div>
          </div>
        ))}
      </div>
    </Card>
  );
}

const ACTIVE_NS = new Set(['running', 'started', 'launched', 'pending_init']);
const BAD_NS = new Set(['errored', 'not_found', 'interrupted']);
function nsClass(ns?: string) {
  if (!ns) return '';
  if (ns === 'completed') return 'good';
  if (ACTIVE_NS.has(ns)) return 'accent';
  if (BAD_NS.has(ns)) return 'crit';
  return '';
}
/** `live`: the linked child session is running now. An ACTIVE-looking status without that (no end record, no live
 *  session) is shown neutral and dashed — the ledger never recorded the end, it is not evidence of work running now. */
function NativeStatus({ ns, live, ended, plain }: { ns?: string; live?: boolean; ended?: boolean; plain?: boolean }) {
  if (!ns) return <span className="chip" style={{ borderStyle: 'dashed', color: 'var(--ink-3)' }}>未知</span>;
  const activeLooking = ACTIVE_NS.has(ns);
  if (activeLooking && live === false)
    return (
      <span className="chip" style={{ borderStyle: 'dashed', color: 'var(--ink-3)' }} title={ended ? `账本状态 ${ns}，没有结束记录；对应子会话已不再活动` : `账本状态 ${ns}，没有结束记录，也没有运行中的子会话`}>
        {ns}
      </span>
    );
  return (
    <span className={`chip ${nsClass(ns)}`}>
      {ns === 'completed' ? <IconCheck width={11} height={11} /> : BAD_NS.has(ns) ? <IconX width={11} height={11} /> : activeLooking && !plain ? <span className="sdot live" style={{ width: 6, height: 6 }} /> : null}
      {ns}
    </span>
  );
}

function orderHandoffs(hs: ThalirisHandoff[], newestFirst = false): { h: ThalirisHandoff; depth: number }[] {
  const ids = new Set(hs.map((h) => h.id));
  const kids = new Map<string, ThalirisHandoff[]>();
  const roots: ThalirisHandoff[] = [];
  for (const h of hs) {
    if (h.parentHandoffId && ids.has(h.parentHandoffId)) kids.set(h.parentHandoffId, [...(kids.get(h.parentHandoffId) ?? []), h]);
    else roots.push(h);
  }
  const by = (a: ThalirisHandoff, b: ThalirisHandoff) => (a.startedAt ?? '9').localeCompare(b.startedAt ?? '9');
  const out: { h: ThalirisHandoff; depth: number }[] = [];
  const walk = (l: ThalirisHandoff[], d: number) => {
    for (const h of [...l].sort(by)) {
      out.push({ h, depth: d });
      walk(kids.get(h.id) ?? [], d + 1);
    }
  };
  if (newestFirst) {
    // newest root first (undated last); children stay chronological under their parent
    const dated = roots.filter((h) => h.startedAt).sort((a, b) => b.startedAt!.localeCompare(a.startedAt!));
    for (const h of [...dated, ...roots.filter((x) => !x.startedAt)]) {
      out.push({ h, depth: 0 });
      walk(kids.get(h.id) ?? [], 1);
    }
    return out;
  }
  walk(roots, 0);
  return out;
}

/** How a handoff's bar ends. Codex dispatch records carry no end time, so the end is usually inferred. */
type EndKind = 'native' | 'live' | 'session' | 'none';
interface HSpan {
  s0?: number;
  s1?: number;
  end: EndKind;
}
function spanOf(h: ThalirisHandoff, ses: SessionRow | undefined, now: number): HSpan {
  const s0 = h.startedAt ? Date.parse(h.startedAt) : undefined;
  if (s0 === undefined) return { end: 'none' };
  if (h.endedAt) return { s0, s1: Date.parse(h.endedAt), end: 'native' };
  if (ses?.status === 'live') return { s0, s1: now, end: 'live' };
  if (ses) return { s0, s1: Math.max(s0, Date.parse(ses.lastActivityAt)), end: 'session' };
  return { s0, end: 'none' };
}
const END_NOTE: Record<EndKind, string> = {
  native: '结束时间来自账本记录',
  live: '子会话仍在运行：条延伸到现在',
  session: '账本没有结束记录；结束时间 ≈ 子会话最后活动（估算）',
  none: '账本没有结束记录，也没有找到对应子会话：只标出开始时刻',
};

/** `sessions`: the task's linked sessions (server filter thalirisTaskId), not all sessions. */
function Dispatch({ t, sessions }: { t: ThalirisTaskDetail; sessions?: SessionRow[] }) {
  const now = useNow(5000);
  const [roleF, setRoleF] = useState<string>('all');
  const [newestFirst, setNewestFirst] = useLocal('dispatch.newest', true);
  const ordered = useMemo(() => orderHandoffs(t.handoffs, newestFirst), [t.handoffs, newestFirst]);
  const roles = useMemo(() => {
    const m = new Map<string, number>();
    for (const h of t.handoffs) m.set(normRole(h.role) || '(未知角色)', (m.get(normRole(h.role) || '(未知角色)') ?? 0) + 1);
    return [...m].sort((a, b) => b[1] - a[1]);
  }, [t.handoffs]);
  const statuses = useMemo(() => {
    const m = new Map<string, number>();
    for (const h of t.handoffs) m.set(h.nativeStatus ?? '未知', (m.get(h.nativeStatus ?? '未知') ?? 0) + 1);
    return [...m].sort((a, b) => b[1] - a[1]);
  }, [t.handoffs]);
  const sesByKey = useMemo(() => new Map((sessions ?? []).map((s) => [`${s.harness}:${s.id}`, s])), [sessions]);
  const sesOf = (h: ThalirisHandoff) => (h.sessionId && h.harness ? sesByKey.get(`${h.harness}:${h.sessionId}`) : undefined);
  const spans = useMemo(() => new Map(t.handoffs.map((h) => [h.id, spanOf(h, sesOf(h), now)])), [t.handoffs, sesByKey, now]); // eslint-disable-line react-hooks/exhaustive-deps
  const pts = [...spans.values()].flatMap((s) => [s.s0, s.s1].filter((x): x is number => x !== undefined));
  const t0 = pts.length ? Math.min(...pts) : 0;
  const t1 = pts.length ? Math.max(...pts) : 1;
  const span = Math.max(1, t1 - t0);
  const liveN = [...spans.values()].filter((s) => s.end === 'live').length;
  const inferredN = [...spans.values()].filter((s) => s.end === 'session').length;
  const noEndN = [...spans.values()].filter((s) => s.end === 'none' && s.s0 !== undefined).length;
  const rows = ordered.filter(({ h }) => roleF === 'all' || (normRole(h.role) || '(未知角色)') === roleF);
  const cands = new Set(t.handoffs.map((h) => h.candidate).filter(Boolean));
  const oneCand = cands.size === 1 ? [...cands][0] : undefined;
  const ROLE_ORDER = ['investigator', 'implementer', 'focused-implementer', 'reviewer', 'reasoning-specialist', 'verifier', 'curator'];
  const roleCol = (r: string) => (ROLE_ORDER.includes(r) ? SLOTS[ROLE_ORDER.indexOf(r)] : OTHER);
  const grid = '120px minmax(150px, 1.1fr) minmax(130px, 1fr) 104px minmax(180px, 3fr) 76px 64px';

  return (
    <Card
      title="调度"
      sub={
        <>
          Controller → {t.handoffs.length} 个交接 (handoff){oneCand && <> · 候选 <Sens className="mono">{oneCand}</Sens></>}
        </>
      }
      flush
      actions={
        <div className="row wrap">
          <Seg value={roleF} onChange={setRoleF} options={[{ v: 'all', l: '全部角色' }, ...roles.slice(0, 6).map(([r]) => ({ v: r, l: ROLE_LABEL[r] ?? r }))]} label="角色筛选" />
          <Seg value={newestFirst ? 'new' : 'old'} onChange={(v) => setNewestFirst(v === 'new')} options={[{ v: 'new', l: '最新在前' }, { v: 'old', l: '最早在前' }]} label="顺序" />
        </div>
      }
    >
      {t.handoffs.length === 0 ? (
        <Empty title="还没有交接">Controller 尚未派发任何角色子代理。</Empty>
      ) : (
        <>
          <div style={{ padding: '12px 14px', borderBottom: '1px solid var(--line)' }} className="grid cols-2">
            <div>
              <div className="small muted" style={{ marginBottom: 6 }}>
                角色分布
              </div>
              <div style={{ display: 'flex', gap: 2, height: 12, borderRadius: 3, overflow: 'hidden' }}>
                {roles.map(([r, n]) => (
                  <div
                    key={r}
                    style={{ flex: n, background: roleCol(r), minWidth: 3 }}
                    onMouseMove={(e) => tip.show(e, <TipRows title={ROLE_LABEL[r] ?? r} rows={[{ k: '交接数', v: n }]} />)}
                    onMouseLeave={() => tip.hide()}
                  />
                ))}
              </div>
              <div style={{ marginTop: 6 }}>
                <Legend items={roles.map(([r, n]) => ({ key: r, label: `${ROLE_LABEL[r] ?? r} ${n}`, color: roleCol(r) }))} />
              </div>
            </div>
            <div>
              <div className="small muted" style={{ marginBottom: 6 }}>
                原生状态 (native status) · 子会话运行中 <b style={{ color: liveN ? 'var(--good-ink)' : undefined }}>{liveN}</b>
              </div>
              <div className="row wrap" style={{ gap: 6 }}>
                {statuses.map(([s, n]) => (
                  <span key={s} className="row" style={{ gap: 4 }}>
                    <NativeStatus ns={s === '未知' ? undefined : s} plain />
                    <span className="small num">{n}</span>
                  </span>
                ))}
              </div>
              <div className="tiny faint" style={{ marginTop: 6 }}>
                原生状态只说明进程/派发是否结束，不代表工作被 Controller 接受。
                {inferredN + noEndN > 0 && ` ${inferredN + noEndN} 个交接在账本中没有结束时间：${inferredN ? `${inferredN} 个按子会话最后活动估算（浅色条）` : ''}${inferredN && noEndN ? '，' : ''}${noEndN ? `${noEndN} 个找不到子会话，只标开始时刻（◆）` : ''}。`}
              </div>
            </div>
          </div>
          <RoleTree handoffs={t.handoffs} sessions={sessions} />
          <div className="tbl-wrap" style={{ maxHeight: 560 }}>
            <div style={{ minWidth: 880 }}>
              <div className="vt-head" style={{ gridTemplateColumns: grid }}>
                <span>交接</span>
                <span>角色{oneCand ? '' : ' · 候选'}</span>
                <span>模型 · effort</span>
                <span>原生状态</span>
                <span className="row between">
                  <span>{t0 ? dateTime(new Date(t0).toISOString()) : '时间轴'}</span>
                  <span>{t0 ? (liveN ? '现在' : dateTime(new Date(t1).toISOString())) : ''}</span>
                </span>
                <span className="right">耗时</span>
                <span className="right" title="子会话 token（点击打开）">会话</span>
              </div>
              {/* Controller root */}
              <div className="gantt-row" style={{ gridTemplateColumns: grid }}>
                <span className="mono small" style={{ fontWeight: 600 }}>Controller</span>
                <span className="small muted">{t.harness ? <HarnessTag h={t.harness} short /> : '—'}</span>
                <span className="small muted">派发 {t.handoffs.length}</span>
                <span />
                <span className="gantt-track">{t0 > 0 && <span className="gantt-bar" style={{ left: 0, width: '100%', background: 'var(--grid)', top: 13, height: 4 }} />}</span>
                <span className="right small muted num">{t0 ? duration(span) : '—'}</span>
                <span className="right">
                  {t.controllerSessionId && t.harness ? (
                    <Link href={sessionHref({ harness: t.harness, id: t.controllerSessionId })} className="small">
                      打开
                    </Link>
                  ) : (
                    '—'
                  )}
                </span>
              </div>
              {rows.map(({ h, depth }) => {
                const r = normRole(h.role);
                const sp = spans.get(h.id)!;
                const ses = sesOf(h);
                const left = sp.s0 !== undefined ? ((sp.s0 - t0) / span) * 100 : 0;
                const width = sp.s0 !== undefined && sp.s1 !== undefined ? Math.max(0.4, ((sp.s1 - sp.s0) / span) * 100) : 0;
                const tipRows = () => (
                  <TipRows
                    title={`${h.id} · ${ROLE_LABEL[r] ?? r}`}
                    rows={[
                      { k: '开始', v: fullTime(h.startedAt) },
                      { k: '结束', v: sp.end === 'native' ? fullTime(h.endedAt) : sp.end === 'live' ? '仍在运行' : sp.end === 'session' ? `≈ ${fullTime(new Date(sp.s1!).toISOString())}（估算）` : '无结束记录' },
                      { k: '依据', v: END_NOTE[sp.end] },
                      { k: '需求', v: h.requirementRefs.join(', ') || '—' },
                      ...(h.candidate && !oneCand ? [{ k: '候选', v: <Sens>{h.candidate}</Sens> }] : []),
                      ...(ses ? [{ k: 'token', v: compact(ses.tokens) }] : []),
                    ]}
                  />
                );
                return (
                  <div key={h.id} className={`gantt-row ${sp.end === 'none' ? 'quiet' : ''}`} style={{ gridTemplateColumns: grid }}>
                    <span className="mono small row" style={{ paddingLeft: depth * 12 + 10, gap: 4, minWidth: 0 }} title={h.id}>
                      <span className="faint">└</span>
                      <span className="ellipsis">{h.id.replace(/^handoff-/, '')}</span>
                    </span>
                    <span className="row small" style={{ minWidth: 0 }}>
                      <i style={{ width: 8, height: 8, borderRadius: 2, background: roleColor(h.role), flex: 'none' }} />
                      <span className="nowrap">{ROLE_LABEL[r] ?? (r || '未知角色')}</span>
                      {h.candidate && !oneCand && (
                        <span className="chip" style={{ height: 17, maxWidth: 110, flexShrink: 1, overflow: 'hidden' }} title={`candidate: ${h.candidate}`}>
                          <Sens className="ellipsis">{h.candidate}</Sens>
                        </span>
                      )}
                    </span>
                    <span className="small mono muted ellipsis" title={`requested: ${h.requestedModel ?? '—'} → actual: ${h.model ?? '—'}${h.requirementRefs.length ? `\n需求：${h.requirementRefs.join(', ')}` : ''}`}>
                      {h.model ?? h.requestedModel ?? '—'}
                      {h.requestedModel && h.model && !h.model.includes(h.requestedModel) && <span className="faint"> (请求 {h.requestedModel})</span>}
                      {h.effort && <span> · {h.effort}</span>}
                    </span>
                    <span>
                      <NativeStatus ns={h.nativeStatus} live={sp.end === 'live'} ended={sp.end === 'native' || sp.end === 'session'} />
                    </span>
                    <span className="gantt-track" onMouseMove={(e) => sp.s0 !== undefined && tip.show(e, tipRows())} onMouseLeave={() => tip.hide()}>
                      {width > 0 ? (
                        <span
                          className={`gantt-bar ${sp.end === 'live' ? 'open' : ''} ${sp.end === 'session' ? 'est' : ''}`}
                          style={{ left: `${left}%`, width: `${width}%`, background: roleColor(h.role), outline: BAD_NS.has(h.nativeStatus ?? '') ? '1.5px solid var(--crit)' : undefined }}
                        />
                      ) : sp.s0 !== undefined ? (
                        <span className="gantt-tick" style={{ left: `${left}%`, background: roleColor(h.role) }} />
                      ) : (
                        <span className="tiny faint" style={{ lineHeight: '30px' }}>
                          无时间记录
                        </span>
                      )}
                    </span>
                    <span className="right small muted num" title={END_NOTE[sp.end]}>
                      {sp.s0 !== undefined && sp.s1 !== undefined ? `${sp.end === 'session' ? '≈' : ''}${duration(sp.s1 - sp.s0)}` : '—'}
                    </span>
                    <span className="right small">
                      {h.sessionId && h.harness ? (
                        <Link href={sessionHref({ harness: h.harness, id: h.sessionId })} title={ses ? `${compact(ses.tokens)} token` : '会话（可能尚未索引）'}>
                          {ses ? compact(ses.tokens) : '打开'}
                        </Link>
                      ) : (
                        <span className="faint" title="没有找到对应的 Claude/Codex 子会话">—</span>
                      )}
                    </span>
                  </div>
                );
              })}
            </div>
          </div>
        </>
      )}
    </Card>
  );
}

/** Compact visual hierarchy for the roles currently dispatched. The tree is
 * intentionally separate from the timeline so the running shape is scannable. */
function RoleTree({ handoffs, sessions }: { handoffs: ThalirisHandoff[]; sessions?: SessionRow[] }) {
  const live = new Set((sessions ?? []).filter((s) => s.status === 'live').map((s) => s.id));
  const rows = orderHandoffs(handoffs).filter(({ h }) => !h.sessionId || live.has(h.sessionId) || ['running', 'started', 'launched', 'pending_init'].includes(h.nativeStatus ?? ''));
  if (!rows.length) return null;
  return (
    <div style={{ padding: '10px 14px', borderBottom: '1px solid var(--line)' }}>
      <div className="small muted" style={{ marginBottom: 6 }}>运行中角色树</div>
      <div className="role-tree">
        {rows.map(({ h, depth }) => {
          const role = normRole(h.role) || '子代理';
          return <div key={h.id} className="role-tree-row" style={{ paddingLeft: depth * 20 }}><span className="role-tree-branch">{depth ? '└' : '●'}</span><i className="dot" style={{ background: roleColor(role) }} /><b>{ROLE_LABEL[role] ?? role}</b><span className="tiny muted">{h.model ?? h.requestedModel ?? '模型未知'}</span><NativeStatus ns={h.nativeStatus} plain /></div>;
        })}
      </div>
    </div>
  );
}

function outcomeClass(o: string | undefined) {
  if (!o) return 'out-unknown';
  if (o === 'satisfied') return 'out-satisfied';
  if (o === 'repair') return 'out-repair';
  if (o === 'unknown') return 'out-unknown';
  if (o === 'no-current-impact') return 'out-nci';
  return 'out-other';
}
const OUT_ICON: Record<string, React.ReactNode> = {
  satisfied: <IconCheck width={11} height={11} />,
  repair: <IconX width={11} height={11} />,
  unknown: <span>?</span>,
};

function Matrix({ t }: { t: ThalirisTaskDetail }) {
  const cands = useMemo(() => [...new Set(t.judgments.map((j) => j.candidate))], [t.judgments]);
  const refCount = useMemo(() => {
    const m = new Map<string, number>();
    for (const h of t.handoffs) for (const r of h.requirementRefs) m.set(r, (m.get(r) ?? 0) + 1);
    return m;
  }, [t.handoffs]);
  if (!t.requirements.length) return <Card title="需求 × 判断"><Empty title="没有需求记录" /></Card>;
  return (
    <Card title="需求 × 判断" sub={`${t.requirements.length} 个需求 · ${t.judgments.length} 个判断 · ${cands.length} 个候选`} flush>
      <div className="tbl-wrap" style={{ maxHeight: 420 }}>
        <table className="matrix" style={{ width: '100%' }}>
          <thead>
            <tr>
              <th className="rowh">需求</th>
              <th title="引用该需求的交接数">交接</th>
              <th>最新结论</th>
              {cands.map((c) => (
                <th key={c} className="mono" title={c}>
                  <Sens>{c.length > 12 ? `${c.slice(0, 11)}…` : c}</Sens>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {t.requirements.map((r) => (
              <tr key={r.id}>
                <td className="rowh" style={{ maxWidth: 260 }}>
                  <span className="mono small" style={{ fontWeight: 600 }}>{r.id}</span>{' '}
                  <span className="small muted ellipsis" style={{ display: 'inline-block', maxWidth: 200, verticalAlign: 'bottom' }} title={r.label}>
                    <Sens>{r.label}</Sens>
                  </span>
                </td>
                <td className="num small muted">{refCount.get(r.id) ?? 0}</td>
                <td>
                  <span className={`mcell ${outcomeClass(r.latestOutcome)}`}>
                    {r.latestOutcome ? OUT_ICON[r.latestOutcome] : null}
                    {r.latestOutcome ?? '未判断'}
                  </span>
                </td>
                {cands.map((c) => {
                  const js = t.judgments.filter((j) => j.requirement === r.id && j.candidate === c);
                  const last = js[js.length - 1];
                  return (
                    <td key={c}>
                      {last ? (
                        <span
                          className={`mcell ${outcomeClass(last.outcome)}`}
                          onMouseMove={(e) => tip.show(e, <div><div className="tip-title">{last.id} · {last.outcome}</div><div className="small sensitive" style={{ whiteSpace: 'pre-wrap' }}>{last.reasoning ?? '（无理由记录）'}</div>{js.length > 1 && <div className="tiny muted">共 {js.length} 个判断，显示最新</div>}</div>)}
                          onMouseLeave={() => tip.hide()}
                        >
                          {OUT_ICON[last.outcome] ?? null}
                          {last.outcome === 'no-current-impact' ? '无当前影响' : last.outcome}
                          {js.length > 1 && <sup>{js.length}</sup>}
                        </span>
                      ) : (
                        <span className="faint">·</span>
                      )}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Card>
  );
}

function Observations({ t }: { t: ThalirisTaskDetail }) {
  const [showAll, setShowAll] = useState(false);
  const open = t.observations.filter((o) => !o.incorporated);
  const list = showAll ? t.observations : open;
  return (
    <Card
      title="观察 (observations)"
      sub={`${open.length} 个待处理 / 共 ${t.observations.length}`}
      actions={
        <label className="check">
          <input type="checkbox" checked={showAll} onChange={(e) => setShowAll(e.target.checked)} /> 显示已吸收
        </label>
      }
      flush
    >
      <div style={{ maxHeight: 420, overflow: 'auto' }}>
        {list.length === 0 && <Empty title={showAll ? '没有观察' : '没有待处理的观察'} />}
        {list.map((o) => (
          <div key={o.id} style={{ padding: '9px 14px', borderBottom: '1px solid var(--line)' }}>
            <div className="row small" style={{ gap: 8 }}>
              <span className="mono" style={{ fontWeight: 600 }}>{o.id}</span>
              {o.incorporated ? <span className="chip good"><IconCheck width={11} height={11} /> 已吸收</span> : <span className="chip warn"><IconAlert width={11} height={11} /> 待处理</span>}
              {o.handoffId && <span className="chip mono">{o.handoffId}</span>}
            </div>
            <ClampText text={o.text} />
            {o.sources.length > 0 && (
              <div className="tiny mono muted sensitive" style={{ marginTop: 3 }}>
                {o.sources.join(' · ')}
              </div>
            )}
          </div>
        ))}
      </div>
    </Card>
  );
}

function ListCard({ title, items, empty }: { title: string; items: string[]; empty: string }) {
  return (
    <Card title={title} sub={String(items.length)} flush>
      <div style={{ maxHeight: 320, overflow: 'auto' }}>
        {items.length === 0 && <Empty title={empty} />}
        {items.map((x, i) => (
          <div key={i} className="small sensitive" style={{ padding: '8px 14px', borderBottom: '1px solid var(--line)', whiteSpace: 'pre-wrap', color: 'var(--ink-2)' }}>
            {x}
          </div>
        ))}
      </div>
    </Card>
  );
}

function Records({ t }: { t: ThalirisTaskDetail }) {
  const kinds = [...new Set(t.records.map((r) => r.kind))];
  const [k, setK] = useState('all');
  const list = t.records.filter((r) => k === 'all' || r.kind === k);
  return (
    <Card title="记录 (records)" sub={String(t.records.length)} flush actions={kinds.length > 1 && <select className="input" value={k} onChange={(e) => setK(e.target.value)} aria-label="记录类型"><option value="all">全部类型</option>{kinds.map((x) => <option key={x} value={x}>{x}</option>)}</select>}>
      <div style={{ maxHeight: 320, overflow: 'auto' }}>
        {list.length === 0 && <Empty title="没有记录" />}
        {list.map((r) => (
          <div key={r.id} style={{ padding: '8px 14px', borderBottom: '1px solid var(--line)' }}>
            <div className="row small" style={{ gap: 6 }}>
              <span className="mono" style={{ fontWeight: 600 }}>{r.id}</span>
              <span className="chip">{r.kind}</span>
            </div>
            <div className="small sensitive" style={{ marginTop: 3, whiteSpace: 'pre-wrap', color: 'var(--ink-2)' }}>
              {r.text}
            </div>
          </div>
        ))}
      </div>
    </Card>
  );
}

function ClampText({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  return (
    <div className={`small sensitive ${open ? '' : 'clamp6'}`} style={{ marginTop: 4, whiteSpace: 'pre-wrap', color: 'var(--ink-2)' }} onClick={() => setOpen(!open)} title={open ? '点击收起' : '点击展开'}>
      {text}
    </div>
  );
}
