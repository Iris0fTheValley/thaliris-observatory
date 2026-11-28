import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { readDesktopProjects, observeDesktopProjects } from '../src/wish/desktop.ts';
import type { DesktopProject } from '../src/wish/desktop.ts';
import { NativeClient, NativeError } from '../src/wish/native.ts';
import type { NativeProject } from '../src/wish/native.ts';
import { WishBridge } from '../src/wish/bridge.ts';
import { RunManager } from '../src/runs/launcher.ts';
import { identifyWorkspace, registerWorkspace } from '../src/wish/workspace.ts';
import { buildWorld, rmrf, tmpDir } from './helpers.ts';

class DesktopFixtureNative extends NativeClient {
  desktopProjects: DesktopProject[] = [];
  nativeProjects: NativeProject[] = [];
  opens: string[] = [];
  afterOpen?: () => void;
  override async connect() {}
  override async listDesktopProjects() { return this.desktopProjects; }
  override async listProjects() { return this.nativeProjects; }
  override async openDesktopProject<T>(cwd: string, match: (projects: DesktopProject[]) => T | undefined) {
    this.opens.push(cwd);
    this.afterOpen?.();
    return match(this.desktopProjects);
  }
  override request(method: string): Promise<never> { throw new Error(`Unexpected native request ${method}`); }
}

test('wish: Desktop SQLite is read-only and does not read the legacy JSON snapshot', async () => {
  const home = tmpDir('wish-desktop-');
  const file = path.join(home, '.codex-global-state.sqlite');
  const db = new DatabaseSync(file);
  try {
    db.exec('CREATE TABLE settings (scope TEXT, key TEXT, value TEXT, PRIMARY KEY (scope, key)) WITHOUT ROWID');
    const store = db.prepare('INSERT OR REPLACE INTO settings VALUES (?, ?, ?)');
    const opaque = '{ "from newer App" : [true,  3] }';
    const snapshot = path.join(home, '.codex-global-state.json');
    fs.writeFileSync(snapshot, '{ "local-projects" : {"old-json-project":{}} }');
    const snapshotBytes = fs.readFileSync(snapshot);
    store.run('global', 'unrelated', opaque);
    store.run('global', 'local-projects', JSON.stringify({ old: { id: 'old', rootPaths: [home] } }));
    assert.deepEqual(readDesktopProjects(home).map((project) => project.id), ['old']);
    const before = fs.readFileSync(file);
    readDesktopProjects(home);
    assert.deepEqual(fs.readFileSync(file), before);

    const added = { id: 'app-uuid', rootPaths: [path.join(home, 'new')], futureField: opaque };
    const result = await observeDesktopProjects(home, (projects) => projects.find((project) => project.nativeId === 'native-id'), async () => {
      setImmediate(() => {
        db.exec('BEGIN');
        store.run('global', 'local-projects', JSON.stringify({ old: { id: 'old', rootPaths: [home] }, broken: { id: 'not-broken', rootPaths: [] },
          invalidMapping: { id: 'invalidMapping', rootPaths: [home] }, [added.id]: added }));
        store.run('global', 'project-order', '{ malformed');
        store.run('global', 'app-server-project-id-by-legacy-project-id-by-host',
          JSON.stringify({ [`local:${home}`]: { [added.id]: 'native-id', invalidMapping: 42 } }));
        db.exec('COMMIT');
      });
    });
    assert.deepEqual(result, { id: added.id, roots: [{ path: added.rootPaths[0] }], nativeId: 'native-id' });
    assert.deepEqual(readDesktopProjects(home).map(project => project.id), ['old', added.id]);
    assert.equal(db.prepare('SELECT value FROM settings WHERE key = ?').get('unrelated')?.value, opaque);
    assert.deepEqual(fs.readFileSync(snapshot), snapshotBytes);
  } finally {
    db.close();
    rmrf(home);
  }
});

test('wish: a native-only project is not Desktop registration and pending confirmation writes no binding', async () => {
  const world = buildWorld();
  const runs = new RunManager(world.rt);
  const controller = new DesktopFixtureNative(world.rt);
  const bridge = new WishBridge(world.rt, runs, { controller, auditor: new DesktopFixtureNative(world.rt, true) });
  try {
    const identity = identifyWorkspace(world.workspace);
    const before = fs.readFileSync(world.rt.configPath);
    const roots = [{ path: identity.cwd }];
    controller.nativeProjects = [{ id: 'native-only', roots }];
    await assert.rejects(bridge.call('wish_bind', { workspace: identity.cwd }), (error) =>
      error instanceof NativeError && error.uncertain && /not confirmed/.test(error.message));
    assert.deepEqual(controller.opens, [identity.cwd]);
    assert.equal(fs.existsSync(bridge.file), false);
    assert.deepEqual(fs.readFileSync(world.rt.configPath), before);
    assert.equal(fs.existsSync(path.join(identity.cwd, '.git')), false);

    controller.desktopProjects = [{ id: 'app-confirmed', nativeId: 'native-confirmed', roots }];
    controller.nativeProjects.push({ id: 'native-confirmed', roots });
    const registered = await registerWorkspace(world.rt, controller, identity);
    assert.deepEqual(registered.desktop, {
      project_id: 'native-confirmed', desktop_project_id: 'app-confirmed', workspace: identity.cwd, registration: 'existing',
    });
    assert.deepEqual(controller.opens, [identity.cwd]);
  } finally {
    bridge.close();
    rmrf(world.root);
  }
});

test('wish: confirms a new project using the Desktop UUID and its exact native mapping', async () => {
  const world = buildWorld();
  const controller = new DesktopFixtureNative(world.rt);
  try {
    const identity = identifyWorkspace(world.workspace);
    const before = fs.readFileSync(world.rt.configPath);
    const roots = [{ path: identity.cwd }];
    controller.afterOpen = () => {
      controller.desktopProjects = [{ id: 'new-app-uuid', nativeId: 'wrong-native', roots }];
      controller.nativeProjects = [{ id: 'wrong-native', roots: [{ path: world.appHome }] }, { id: 'unmapped-native', roots }];
    };
    await assert.rejects(registerWorkspace(world.rt, controller, identity), /identity could not be reconciled/);
    assert.deepEqual(fs.readFileSync(world.rt.configPath), before);
    assert.deepEqual(controller.opens, [identity.cwd]);

    const extra = identifyWorkspace(fs.mkdtempSync(path.join(world.root, 'confirmed-')));
    controller.afterOpen = () => {
      const roots = [{ path: extra.cwd }];
      controller.desktopProjects.push({ id: 'new-app-confirmed', nativeId: 'new-native-confirmed', roots });
      controller.nativeProjects.push({ id: 'new-native-confirmed', roots });
    };
    const confirmed = await registerWorkspace(world.rt, controller, extra);
    assert.deepEqual(confirmed.desktop, {
      project_id: 'new-native-confirmed', desktop_project_id: 'new-app-confirmed', workspace: extra.cwd, registration: 'registered',
    });
    assert.equal(confirmed.observatory.registration, 'registered');
    assert.deepEqual(fs.readFileSync(confirmed.observatory.backup!), before);
  } finally {
    rmrf(world.root);
  }
});

test('wish: Desktop registry accepts updated MSIX runtimes with corroborated home and executable', { skip: process.platform !== 'win32' }, async (t) => {
  const packageDirectory = tmpDir('wish-native-runtime-');
  const packageName = 'OpenAI.Codex_26.1128.9999.0_arm64__futurepublisher';
  const packageRoot = path.join(packageDirectory, packageName);
  const codexCommand = path.join(packageRoot, 'app', 'resources', 'codex.exe');
  const world = buildWorld({ codexCommand: [codexCommand] });
  const registry = new DatabaseSync(path.join(world.codexHome, '.codex-global-state.sqlite'));
  fs.mkdirSync(path.dirname(codexCommand), { recursive: true });
  fs.writeFileSync(codexCommand, '');
  fs.writeFileSync(path.join(packageRoot, 'app', 'ChatGPT.exe'), '');
  registry.exec('CREATE TABLE settings (scope TEXT, key TEXT, value TEXT)');
  const setting = registry.prepare('INSERT INTO settings (scope, key, value) VALUES (?, ?, ?)');
  setting.run('global', 'local-projects', '{}');
  setting.run('global', 'app-server-project-id-by-legacy-project-id-by-host', '{}');
  registry.close();

  const clientFor = (userAgent: string, command = codexCommand) => {
    const client = new NativeClient(world.rt);
    client.rt = { ...world.rt, config: { ...world.rt.config, codexCommand: [command] } };
    client.ready = Promise.resolve();
    client.facts = { executable: command, codexHome: world.codexHome, userAgent };
    return client;
  };

  try {
    for (const userAgent of [
      'Codex Desktop/0.171.0-alpha.13',
      'CodexDesktop/0.172.0 (Windows 10.0.26300; arm64)',
      'thaliris-observatory/1.0.0',
      'thaliris-observatory-wish/1.0.0-beta.4',
    ]) {
      await t.test(`accepts ${userAgent}`, async () => {
        const client = clientFor(userAgent);
        assert.deepEqual(await client.listDesktopProjects(), []);
        assert.equal(client.facts.desktopRuntimeWarning, undefined);
      });
    }

    await t.test('accepts a configured standalone executable and diagnoses an unrecognized user agent', async () => {
      const standalone = path.join(packageDirectory, 'standalone', 'codex.exe');
      fs.mkdirSync(path.dirname(standalone), { recursive: true });
      fs.writeFileSync(standalone, '');
      const client = clientFor('OtherRuntime/1.0.0', standalone);
      assert.deepEqual(await client.listDesktopProjects(), []);
      assert.match(String(client.facts.desktopRuntimeWarning), /unrecognized/);
    });

    await t.test('rejects absent corroboration, invalid executables and incomplete MSIX layout', async () => {
      const client = clientFor('CodexDesktop/1.0.0');
      delete client.facts.codexHome;
      await assert.rejects(client.listDesktopProjects(), /corroborated desktop CODEX_HOME/);
      client.facts.codexHome = world.appHome;
      await assert.rejects(client.listDesktopProjects(), NativeError);
      client.facts.codexHome = world.codexHome;
      client.facts.executable = path.join(packageDirectory, 'another', 'codex.exe');
      await assert.rejects(client.listDesktopProjects(), NativeError);
      for (const invalid of ['codex.exe', path.join(packageDirectory, 'codex.exe'), path.join(packageDirectory, 'codex-backup.exe')]) {
        await assert.rejects(clientFor('CodexDesktop/1.0.0', invalid).listDesktopProjects(), NativeError);
      }
      fs.unlinkSync(path.join(packageRoot, 'app', 'ChatGPT.exe'));
      await assert.rejects(clientFor('CodexDesktop/1.0.0').listDesktopProjects(), /missing its expected application files/);
    });
  } finally {
    rmrf(world.root);
    rmrf(packageDirectory);
  }
});
