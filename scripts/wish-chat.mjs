import { DEFAULT_LOOPBACK_HOST, resolveObservatoryHome } from '../shared/defaults.mjs';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const connectionUrl = /^http:\/\/([^:/?#]+):\d{1,5}\/?$/;
const usage = 'Usage: node scripts/wish-chat.mjs send|switch KIND|history|open [--workspace PATH] [--session NAME] [--event-id UUID]\nSend and switch read the message from stdin.';

async function main([action, ...args]) {
  if (action === '--help' || action === '-h') { console.log(usage); return; }
  if (!['send', 'switch', 'history', 'open'].includes(action)) throw new Error(usage);
  const switch_to = action === 'switch' ? args.shift() : undefined;
  if (action === 'switch' && (!switch_to || switch_to.startsWith('--'))) throw new Error(usage);
  const options = new Map();
  for (let i = 0; i < args.length; i += 2) {
    const option = args[i], value = args[i + 1];
    if (!['--workspace', '--session', '--event-id'].includes(option) || !value || options.has(option)) throw new Error(usage);
    options.set(option, value);
  }
  const send = action === 'send' || action === 'switch';
  if (!send && options.has('--event-id')) throw new Error(usage);
  const workspace = path.resolve(options.get('--workspace') ?? process.cwd());
  const session = options.get('--session') ?? 'main';
  const home = resolveObservatoryHome();
  const connection = JSON.parse(fs.readFileSync(path.join(home, 'wish-connection.json'), 'utf8'));
  if (typeof connection.url !== 'string' || connectionUrl.exec(connection.url)?.[1] !== DEFAULT_LOOPBACK_HOST ||
      typeof connection.token !== 'string' || !connection.token || /[\r\n]/.test(connection.token)) {
    throw new Error('The Observatory connection file must specify numeric loopback and a local token');
  }
  const route = send ? 'send' : action === 'open' ? 'open-desktop' : 'history';
  const url = new URL(`/api/wish/relay/${route}`, connection.url);
  const headers = { 'X-Observatory-Token': connection.token };
  let body;
  if (action === 'history') {
    url.searchParams.set('workspace', workspace);
    url.searchParams.set('session', session);
  } else if (send) {
    const text = fs.readFileSync(0, 'utf8').replace(/^\uFEFF/, '');
    if (!text.trim()) throw new Error('Provide a nonempty relay message on stdin');
    body = { workspace, session, text, switch_to, event_id: options.get('--event-id') ?? randomUUID() };
  } else body = { workspace, session };
  try {
    const response = await fetch(url, {
      method: body ? 'POST' : 'GET', redirect: 'error',
      headers: body ? { ...headers, 'Content-Type': 'application/json' } : headers,
      ...(body && { body: JSON.stringify(body) }),
    });
    console.log(JSON.stringify(await response.json(), null, 2));
    if (!response.ok) process.exitCode = 1;
  } catch (error) {
    if (send && body?.event_id) throw new Error(`Wish relay response unavailable for event ${body.event_id}. Inspect its history before retrying.`);
    throw error;
  }
}

main(process.argv.slice(2)).catch((error) => {
  console.error(error instanceof Error ? error.message : 'Wish chat failed');
  process.exitCode = 1;
});
