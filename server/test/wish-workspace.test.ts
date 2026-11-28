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
        store.run('global', 'local-projects', JSON.stringify({ old: { id: 'old', rootPaths: [home] }, [added.id]: added }));
        store.run('global', 'app-server-project-id-by-legacy-project-id-by-host', JSON.stringify({ [`local:${home}`]: { [added.id]: 'native-id' } }));
        db.exec('COMMIT');
      });
    });
    assert.deepEqual(result, { id: added.id, roots: [{ path: added.rootPaths[0] }], nativeId: 'native-id' });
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

test('wish: Desktop registry accepts only the verified app-server user agents and MSIX path', { skip: process.platform !== 'win32' }, async (t) => {
  const packageDirectory = tmpDir('wish-native-runtime-');
  const packageName = 'OpenAI.Codex_26.1117.4957.0_x64__2p2nqsd0c76g0';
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
    client.rt.config.codexCommand = [command];
    client.ready = Promise.resolve();
    client.facts = { codexHome: world.codexHome, userAgent };
    return client;
  };
  const rejected = (userAgent: string) => assert.rejects(clientFor(userAgent).listDesktopProjects(), NativeError);

  try {
    for (const [label, userAgent] of [
      ['Codex Desktop boundary', 'Codex Desktop/0.171.0-alpha.13'],
      ['Codex Desktop tail', 'Codex Desktop/0.171.0-alpha.13 (Windows 10.0.26300; x86_64)'],
      ['Observatory boundary', 'thaliris-observatory/0.171.0-alpha.13'],
      ['Observatory wish boundary', 'thaliris-observatory-wish/0.171.0-alpha.13'],
      ['Observatory wish tail', 'thaliris-observatory-wish/0.171.0-alpha.13 (Windows 10.0.26300; x86_64) unknown (thaliris-observatory-wish; 1.0.0)'],
    ]) {
      await t.test(`accepts ${label}`, async () => {
        assert.deepEqual(await clientFor(userAgent).listDesktopProjects(), []);
      });
    }

    for (const [label, userAgent] of [
      ['wrong version', 'Codex Desktop/0.171.0-alpha.12 (Windows 10.0.26300; x86_64)'],
      ['wrong spelling', 'codex Desktop/0.171.0-alpha.13 (Windows 10.0.26300; x86_64)'],
      ['spoofed client prefix', 'Evil Codex Desktop/0.171.0-alpha.13 (Windows 10.0.26300; x86_64)'],
      ['spoofed Observatory prefix', 'evil-thaliris-observatory-wish/0.171.0-alpha.13 (Windows 10.0.26300; x86_64)'],
      ['patch suffix', 'Codex Desktop/0.171.0-alpha.13.1 (Windows 10.0.26300; x86_64)'],
      ['alpha suffix', 'thaliris-observatory-wish/0.171.0-alpha.13-beta (Windows 10.0.26300; x86_64)'],
      ['missing token boundary', 'thaliris-observatory-wish/0.171.0-alpha.13x (Windows 10.0.26300; x86_64)'],
    ]) {
      await t.test(`rejects ${label}`, async () => rejected(userAgent));
    }

    await t.test('rejects a different installed MSIX version', async () => {
      const wrongPackageRoot = path.join(packageDirectory, 'OpenAI.Codex_26.1117.4957.1_x64__2p2nqsd0c76g0');
      const wrongCommand = path.join(wrongPackageRoot, 'app', 'resources', 'codex.exe');
      fs.mkdirSync(path.dirname(wrongCommand), { recursive: true });
      fs.writeFileSync(wrongCommand, '');
      fs.writeFileSync(path.join(wrongPackageRoot, 'app', 'ChatGPT.exe'), '');
      await assert.rejects(clientFor('thaliris-observatory-wish/0.171.0-alpha.13', wrongCommand).listDesktopProjects(), NativeError);
    });

    await t.test('rejects an executable outside the verified relative path', async () => {
      const wrongCommand = path.join(packageRoot, 'app', 'resources', 'codex-backup.exe');
      await assert.rejects(clientFor('thaliris-observatory-wish/0.171.0-alpha.13', wrongCommand).listDesktopProjects(), NativeError);
    });
  } finally {
    rmrf(world.root);
    rmrf(packageDirectory);
  }
});
