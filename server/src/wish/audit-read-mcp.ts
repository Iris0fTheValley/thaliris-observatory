import fs from 'node:fs';
import path from 'node:path';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { inspectionTool, inspectWorkspace } from './inspect.ts';

const { name, description, inputSchema } = inspectionTool;
const workspace = process.env.AUDIT_INSPECTION_ROOT;
if (!workspace || !path.isAbsolute(workspace) || process.env.AGENT_BRIDGE_DEPTH !== '1') {
  throw new Error('Read-only inspection launch context is missing');
}
const launch = JSON.parse(process.env.AUDIT_INSPECTION_FACTS ?? 'null');
const receipt = process.env.AUDIT_INSPECTION_RECEIPT;
const bootstrap = receipt ? JSON.parse(fs.readFileSync(receipt, 'utf8')) : { receipts: [] };

const server = new Server({ name: 'readonly-inspect', version: '1.0.0' }, { capabilities: { tools: {} } });
server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [{ name, description, inputSchema,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } }],
}));
server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
  try {
    if (params.name !== name) throw new Error('Unknown inspection tool');
    const args = params.arguments;
    const operation = args?.operation;
    let result: unknown;
    if (operation === 'native_facts' || operation === 'bootstrap_receipt') {
      if (Object.keys(args ?? {}).length !== 1) throw new Error('Unsupported inspection arguments');
      result = operation === 'bootstrap_receipt' ? bootstrap : {
        ...launch, inspection_scope: workspace, foreign_marker: 'AGENT_BRIDGE_DEPTH=1',
        operations: inputSchema.properties.operation.enum,
      };
    } else {
      try { result = await inspectWorkspace(workspace, args, process.env.AUDIT_INSPECTION_CLAUDE_HOME); }
      catch (error) {
        // Subprocess failures can include command lines and stderr.
        if (operation === 'task_status' || operation === 'task_get') throw new Error('Cannot inspect the requested task record');
        throw error;
      }
    }
    return { content: [{ type: 'text', text: JSON.stringify(result) }] };
  } catch (error) {
    const message = error instanceof Error && !('code' in error) ? error.message : 'Read inspection failed';
    return { content: [{ type: 'text', text: message }], isError: true };
  }
});
await server.connect(new StdioServerTransport());
