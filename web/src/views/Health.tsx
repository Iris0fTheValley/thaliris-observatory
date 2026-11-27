import type { CollectorStatus } from '../lib/api.ts';
import { useHealth } from '../lib/api.ts';
import { ago, bytes, fullTime, int, ms } from '../lib/format.ts';
import { useLive, useNow } from '../lib/store.ts';
import { Shell } from '../components/Shell.tsx';
import { Card, ErrorBox, Loading, Sens, Stat } from '../components/ui.tsx';
import { IconAlert, IconCheck } from '../components/icons.tsx';

const SOURCE_LABEL: Record<CollectorStatus['source'], { name: string; desc: string }> = {
  claude: { name: 'Claude Code', desc: '~/.claude/projects 转录 + 会话注册表（只读）' },
  codex: { name: 'Codex', desc: '~/.codex/sessions rollout（含 .jsonl.zst）+ state SQLite（只读）' },
  antigravity: { name: 'Antigravity', desc: '转录、会话摘要和 presence（只读）' },
  thaliris: { name: 'Thaliris 账本', desc: '工作区 .context/ 与 ~/.thaliris 生命周期记录（只读）' },
  processes: { name: '进程快照', desc: '判断会话是否仍在运行' },
  quota: { name: '额度 / 价格表', desc: 'opt-in statusline 捕获文件与内置价格表' },
  sidecar: { name: 'Sidecar', desc: '本地 Antigravity sidecar 健康探测' },
};

export function HealthView() {
  const h = useHealth();
  const live = useLive();
  const now = useNow(5000);
  const d = h.data;
  const prog = live.progress ?? d?.indexing;
  return (
    <Shell title="数据源 / 健康">
      {h.error && <ErrorBox error={h.error} />}
      {!d && !h.error && <Loading rows={8} />}
      {d && prog && (
        <div className="stack">
          <Card flush>
            <div className="stat-strip">
              <Stat label="索引" value={prog.phase === 'ready' ? <span style={{ color: 'var(--good-ink)' }}>就绪</span> : prog.phase === 'indexing' ? '索引中' : '启动中'} foot={prog.durationMs !== undefined ? `冷启动耗时 ${ms(prog.durationMs)}` : `开始于 ${ago(prog.startedAt, now)}`} />
              <Stat label="文件" value={`${int(prog.filesDone)} / ${int(prog.filesTotal)}`} foot={`${bytes(prog.bytesDone)} / ${bytes(prog.bytesTotal)}`} />
              <Stat label="实时事件流" value={live.connected ? <span style={{ color: 'var(--good-ink)' }}>已连接</span> : <span style={{ color: 'var(--crit-ink)' }}>断开</span>} foot={live.lastEventAt ? `最近事件 ${ago(new Date(live.lastEventAt).toISOString(), now)} · 共 ${live.events}` : '尚未收到事件'} />
              <Stat label="服务" value={<span className="mono" style={{ fontSize: 15 }}>v{d.version}</span>} foot={`Node ${d.node} · 启动于 ${ago(d.startedAt, now)}`} />
            </div>
            {prog.phase !== 'ready' && (
              <div style={{ padding: '0 14px 14px' }}>
                <div className="meter">
                  <div className="fill" style={{ width: `${(prog.bytesDone / Math.max(1, prog.bytesTotal)) * 100}%` }} />
                </div>
              </div>
            )}
          </Card>
          <div className="grid cols-2">
            {d.collectors.map((c) => (
              <Card
                key={c.source}
                title={SOURCE_LABEL[c.source]?.name ?? c.source}
                sub={SOURCE_LABEL[c.source]?.desc}
                actions={
                  c.ok ? (
                    <span className="chip good">
                      <IconCheck width={11} height={11} /> 正常
                    </span>
                  ) : (
                    <span className="chip crit">
                      <IconAlert width={11} height={11} /> 异常
                    </span>
                  )
                }
              >
                <dl className="kv">
                  <dt>已索引文件</dt>
                  <dd className="num">{int(c.filesIndexed)}</dd>
                  <dt>错误</dt>
                  <dd className="num" style={{ color: c.errors ? 'var(--crit-ink)' : undefined }}>
                    {int(c.errors)}
                  </dd>
                  {c.undecodableZst !== undefined && (
                    <>
                      <dt>无法解码的 .zst</dt>
                      <dd className="num" style={{ color: c.undecodableZst ? 'var(--warn-ink)' : undefined }}>
                        {int(c.undecodableZst)}
                      </dd>
                    </>
                  )}
                  {c.partialZst !== undefined && (
                    <>
                      <dt>部分解码的 .zst</dt>
                      <dd className="num">{int(c.partialZst)}</dd>
                    </>
                  )}
                  <dt>最近扫描</dt>
                  <dd title={c.lastScan ? fullTime(c.lastScan) : undefined}>{c.lastScan ? ago(c.lastScan, now) : '—'}</dd>
                  {c.lastError && (
                    <>
                      <dt>最近错误</dt>
                      <dd className="mono small sensitive" style={{ color: 'var(--crit-ink)' }}>
                        {c.lastError}
                      </dd>
                    </>
                  )}
                </dl>
                {c.notes && c.notes.length > 0 && (
                  <ul className="small muted" style={{ margin: '10px 0 0', paddingLeft: 18 }}>
                    {c.notes.map((n, i) => (
                      <li key={i} className="sensitive" style={{ wordBreak: 'break-word' }}>
                        {n}
                      </li>
                    ))}
                  </ul>
                )}
              </Card>
            ))}
          </div>
          <Card title="本地数据">
            <dl className="kv">
              <dt>Observatory 数据目录</dt>
              <dd className="mono">
                <Sens>{d.home}</Sens>
              </dd>
              <dt>读取方式</dt>
              <dd>所有 harness 数据只读；Observatory 自己的缓存、配置和 Run 日志只写在数据目录里。</dd>
              <dt>网络</dt>
              <dd>只监听 127.0.0.1；修改类请求需要页面注入的 token。</dd>
            </dl>
          </Card>
        </div>
      )}
    </Shell>
  );
}
