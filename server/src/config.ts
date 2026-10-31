import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expandHome } from './util/misc.ts';

export interface Config {
  port: number;
  claudeHome: string;
  codexHome: string;
  thalirisHome: string;
  thalirisWorkspaces: string[];
  /** Also treat any ancestor of an indexed session cwd that holds a Thaliris task ledger as a workspace. */
  thalirisAutoDiscover: boolean;
  codexIncludeZst: boolean;
  maxCodexFileMB: number;
  /** Optional budget for the Claude 5h-block ESTIMATE; when absent the percentage is unknown. */
  claudeBlockBudget?: { tokens?: number; usd?: number };
  /** Command (argv prefix) used to launch headless runs. */
  claudeCommand: string[];
  codexCommand: string[];
  /** Dangerous modes (bypassPermissions / danger-full-access) are refused unless this is true. */
  allowDangerousRunModes: boolean;
}

export interface Runtime {
  home: string; // OBSERVATORY_HOME
  configPath: string;
  config: Config;
}

export function defaultConfig(): Config {
  return {
    port: 7842,
    claudeHome: '~/.claude',
    codexHome: '~/.codex',
    thalirisHome: '~/.thaliris',
    thalirisWorkspaces: ['I:/AI PROJECT/Thaliris'],
    thalirisAutoDiscover: true,
    codexIncludeZst: true,
    maxCodexFileMB: 200,
    claudeCommand: ['claude'],
    codexCommand: ['codex'],
    allowDangerousRunModes: false,
  };
}

function asArgv(v: unknown, fallback: string[]): string[] {
  if (typeof v === 'string' && v.trim()) return [v];
  if (Array.isArray(v) && v.length && v.every((x) => typeof x === 'string')) return v as string[];
  return fallback;
}

/** Load (and create with defaults if absent) the app's own config. Only writes inside OBSERVATORY_HOME. */
export function loadRuntime(overrides: Partial<Config> = {}, homeOverride?: string): Runtime {
  const home = path.resolve(expandHome(homeOverride ?? process.env.OBSERVATORY_HOME ?? path.join(os.homedir(), '.thaliris-observatory')));
  fs.mkdirSync(home, { recursive: true });
  const configPath = path.join(home, 'config.json');
  const def = defaultConfig();
  let file: Partial<Config> = {};
  if (fs.existsSync(configPath)) {
    try {
      file = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    } catch {
      file = {};
    }
  } else {
    const { claudeCommand: _a, codexCommand: _b, allowDangerousRunModes: _c, ...persisted } = def;
    fs.writeFileSync(configPath, JSON.stringify(persisted, null, 2) + '\n');
  }
  const merged: Config = { ...def, ...file, ...overrides } as Config;
  merged.claudeCommand = asArgv(overrides.claudeCommand ?? file.claudeCommand, def.claudeCommand);
  merged.codexCommand = asArgv(overrides.codexCommand ?? file.codexCommand, def.codexCommand);
  if (process.env.OBSERVATORY_PORT) merged.port = Number(process.env.OBSERVATORY_PORT);
  merged.claudeHome = path.resolve(expandHome(merged.claudeHome));
  merged.codexHome = path.resolve(expandHome(merged.codexHome));
  merged.thalirisHome = path.resolve(expandHome(merged.thalirisHome));
  merged.thalirisWorkspaces = (merged.thalirisWorkspaces ?? []).map((w) => path.resolve(expandHome(w)));
  return { home, configPath, config: merged };
}
