import { useEffect } from 'react';
import { Route, Switch } from 'wouter';
import { connectEvents } from './lib/store.ts';
import { Shell } from './components/Shell.tsx';
import { RestartProvider } from './components/RestartControl.tsx';
import { Empty } from './components/ui.tsx';
import { OverviewView } from './views/Overview.tsx';
import { WorkbenchView } from './views/Workbench.tsx';
import ConfigCenter from './views/ConfigCenter.tsx';
import { IdentityLibrary } from './views/IdentityLibrary.tsx';
import { SessionsView } from './views/Sessions.tsx';
import { SessionDetailView } from './views/SessionDetail.tsx';
import { TasksView, TaskDetailView } from './views/Thaliris.tsx';
import { FlowView } from './views/Flow.tsx';
import { UsageView } from './views/Usage.tsx';
import { QuotaView } from './views/Quota.tsx';
import { ToolsView } from './views/Tools.tsx';
import { RunsView, RunDetailView } from './views/Runs.tsx';
import { HealthView } from './views/Health.tsx';
import type { Harness } from './lib/api.ts';

export function App() {
  useEffect(() => connectEvents(), []);
  return (
    <RestartProvider><Switch>
      <Route path="/" component={OverviewView} />
      <Route path="/workbench" component={WorkbenchView} />
      <Route path="/config" component={ConfigCenter} />
      <Route path="/identities" component={IdentityLibrary} />
      <Route path="/sessions" component={SessionsView} />
      <Route path="/sessions/:harness/:id">{(p) => <SessionDetailView key={`${p.harness}:${p.id}`} harness={p.harness as Harness} id={decodeURIComponent(p.id)} />}</Route>
      <Route path="/thaliris" component={TasksView} />
      <Route path="/thaliris/:id">{(p) => <TaskDetailView key={p.id} id={decodeURIComponent(p.id)} />}</Route>
      <Route path="/flow" component={FlowView} />
      <Route path="/usage" component={UsageView} />
      <Route path="/quota" component={QuotaView} />
      <Route path="/tools" component={ToolsView} />
      <Route path="/runs" component={RunsView} />
      <Route path="/runs/:id">{(p) => <RunDetailView key={p.id} id={decodeURIComponent(p.id)} />}</Route>
      <Route path="/health" component={HealthView} />
      <Route>
        <Shell title="未找到">
          <Empty title="没有这个页面" />
        </Shell>
      </Route>
    </Switch></RestartProvider>
  );
}
