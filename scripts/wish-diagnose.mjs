import { loadRuntime } from '../server/src/config.ts';
import { NativeClient } from '../server/src/wish/native.ts';
const rt = loadRuntime();
for (const audit of [false, true]) {
  const client = new NativeClient(rt, audit);
  try {
    await client.connect();
    const account = await client.request('account/read', { refreshToken: false });
    console.log(JSON.stringify({ ...client.facts, auth: { method: account.account?.type ?? 'unknown', loginRequired: account.requiresOpenaiAuth === true && !account.account } }));
  } finally { client.close(); }
}
