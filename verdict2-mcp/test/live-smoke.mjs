// Explicit opt-in integration smoke: node test/live-smoke.mjs
// Sends three artificial choices through three independent MCP stdio clients.
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';

const bridge = resolve(fileURLToPath(new URL('../bridge.mjs', import.meta.url)));
const connections = [];
try {
  for (let i = 0; i < 3; i++) {
    const client = new Client({ name: `verdict2-smoke-${i}`, version: '0.1.0' });
    const transport = new StdioClientTransport({ command: process.execPath, args: [bridge] });
    await client.connect(transport);
    connections.push({ client, transport });
  }
  const tools = await connections[0].client.listTools();
  if (!tools.tools.some((x) => x.name === 'verdict_decide')) throw new Error('MCP tool missing');
  const responses = await Promise.all(connections.map(({ client }, i) => client.callTool({
    name: 'verdict_decide',
    arguments: {
      state: `Artificial coding triage case ${i}: the unit test failed immediately after a dependency update. No source files were changed.`,
      question: 'Which first step is most appropriate?',
      options: [
        { id: 'inspect', text: 'Read the failing test output and dependency changelog' },
        { id: 'edit', text: 'Edit source files without looking at the failure' },
      ],
    },
  })));
  for (let i = 0; i < responses.length; i++) {
    const response = responses[i];
    if (response.isError) throw new Error(`client ${i}: ${JSON.stringify(response.content)}`);
    const data = JSON.parse(response.content[0].text);
    if (data.option_id !== 'inspect' && data.option_id !== 'edit') throw new Error(`invalid option: ${response.content[0].text}`);
    console.log(`client ${i}: ${data.option_id}, infer_ms=${data.infer_ms}, queue_ms=${data.broker_queue_ms}, total_ms=${data.broker_total_ms}`);
  }
} finally {
  await Promise.all(connections.map(async ({ client, transport }) => {
    await client.close();
    await transport.close();
  }));
}
