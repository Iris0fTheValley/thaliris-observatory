export const readonlyGitFlags = ['--no-pager', '-c', 'core.fsmonitor=false'];

export function readonlyGitEnvironment(): NodeJS.ProcessEnv {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^GIT_|^CODEX_(?:THREAD|SESSION)_ID$/i.test(name)));
  return { ...env, AGENT_BRIDGE_DEPTH: '1', GIT_OPTIONAL_LOCKS: '0' };
}
