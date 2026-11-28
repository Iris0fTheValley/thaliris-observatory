import { DEFAULT_LOOPBACK_HOST, resolveObservatoryHome } from '../../../shared/defaults.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { wishTools } from './tools.ts';
import { readPrompt } from './prompts.ts';
import { mcpCallMetadata } from './dispatcher.ts';

// Stateless stdio adapters in both frontends connect to ONE Observatory owner.
const home = resolveObservatoryHome();
const server = new Server({ name: 'thaliris-wish', version: '1.0.0' }, { capabilities: { tools: {} }, instructions: readPrompt(home, 'wishRules') });
server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: wishTools }));
server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
  try {
    const connection = JSON.parse(fs.readFileSync(path.join(home, 'wish-connection.json'), 'utf8'));
    const url = new URL(connection.url);
    if (url.hostname !== DEFAULT_LOOPBACK_HOST || url.protocol !== 'http:') throw new Error('Invalid local Observatory endpoint');
    // No retry: transport ambiguity must never become duplicate work.
    const call_metadata = ['wish_bind', 'wish_send', 'wish_status'].includes(params.name) ?
      mcpCallMetadata(server.getClientVersion(), process.env) : undefined;
    const response = await fetch(new URL('/api/wish/call', url), { method: 'POST', redirect: 'error', headers: { 'Content-Type': 'application/json', 'X-Observatory-Token': connection.token }, body: JSON.stringify({ name: params.name, arguments: params.arguments ?? {}, call_metadata }), signal: AbortSignal.timeout(65_000) });
    const result = await response.json();
    return { content: [{ type: 'text', text: JSON.stringify(result) }], isError: !response.ok };
  } catch (e) {
    return { content: [{ type: 'text', text: `Observatory request failed; outcome UNKNOWN if work was submitted. Do not redispatch. Start/check Observatory, then inspect the original binding. ${e instanceof Error ? e.message : 'Transport error'}` }], isError: true };
  }
});
await server.connect(new StdioServerTransport());
