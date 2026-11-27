import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { readWishServer } from './setup-wish.mjs';
const [name, file, waitFlag] = process.argv.slice(2);
if (!name || !file) throw new Error('Usage: node scripts/wish-call.mjs wish_TOOL absolute-arguments.json');
const { config } = readWishServer(path.join(os.homedir(), '.claude.json'));
const client = new Client({ name: 'wish-local-client', version: '1.0.0' });
try {
  await client.connect(new StdioClientTransport({ command: config.command, args: config.args, env: { ...process.env, ...config.env }, stderr: 'pipe' }));
  const args = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  let lastStatus;
  while (true) {
    const result = await client.callTool({ name, arguments: { ...args, ...(waitFlag === '--wait' && name === 'wish_status' ? { wait_ms: 25000 } : {}) } }, undefined, { timeout: 70_000 });
    const text = result.content[0].text;
    const state = JSON.parse(text);
    if (result.isError) { console.log(text); process.exitCode = 1; break; }
    if (waitFlag !== '--wait' || name !== 'wish_status' || !['starting', 'running'].includes(state.status)) { console.log(text); break; }
    if (lastStatus !== state.status) console.log(JSON.stringify({ thread_id: state.thread_id, status: state.status }));
    lastStatus = state.status;
  }
} finally { await client.close(); }
