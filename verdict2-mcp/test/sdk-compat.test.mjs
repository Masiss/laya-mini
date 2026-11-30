import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const bridge = fileURLToPath(new URL('../bridge.mjs', import.meta.url));

test('upgraded SDK preserves the stdio MCP tool contract and bounded validation', { timeout: 15_000 }, async () => {
  const scratchRoot = path.join(path.dirname(bridge), '.tmp');
  await mkdir(scratchRoot, { recursive: true });
  const dir = await mkdtemp(path.join(scratchRoot, 'verdict2-mcp-sdk-'));
  const socketPath = path.join(dir, 'broker.sock');
  const server = net.createServer((socket) => {
    let buffered = '';
    socket.on('data', (chunk) => {
      buffered += chunk.toString('utf8');
      let newline;
      while ((newline = buffered.indexOf('\n')) >= 0) {
        const line = buffered.slice(0, newline);
        buffered = buffered.slice(newline + 1);
        if (!line.trim()) continue;
        const request = JSON.parse(line);
        socket.write(`${JSON.stringify({
          id: request.id,
          ok: true,
          choice: 1,
          infer_ms: 7,
          latency_ms: 9,
        })}\n`);
      }
    });
  });

  const client = new Client({ name: 'verdict2-sdk-compat-test', version: '0.1.0' });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [bridge],
    env: { ...process.env, V2_BROKER_SOCKET: socketPath },
  });

  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(socketPath, resolve);
    });
    await client.connect(transport);

    const { tools } = await client.listTools();
    const tool = tools.find((candidate) => candidate.name === 'verdict_decide');
    assert.ok(tool, 'verdict_decide must remain registered');
    assert.deepEqual(tool.inputSchema.required, ['state', 'question', 'options']);

    const response = await client.callTool({
      name: 'verdict_decide',
      arguments: {
        state: 'A dependency upgrade needs compatibility verification.',
        question: 'Which check should run first?',
        options: [
          { id: 'inspect', text: 'Inspect the dependency diff' },
          { id: 'test', text: 'Run the regression suite' },
        ],
      },
    });
    assert.notEqual(response.isError, true);
    const result = JSON.parse(response.content[0].text);
    assert.equal(result.choice, 1);
    assert.equal(result.option_id, 'test');
    assert.equal(result.infer_ms, 7);

    const invalid = await client.callTool({
      name: 'verdict_decide',
      arguments: {
        state: 'Invalid input',
        question: 'Only one option is supplied.',
        options: [{ id: 'only', text: 'Not a genuine choice' }],
      },
    });
    assert.equal(invalid.isError, true, 'the two-to-eight option bound must remain enforced');
  } finally {
    await client.close().catch(() => {});
    await transport.close().catch(() => {});
    await new Promise((resolve) => server.close(resolve));
    await rm(dir, { recursive: true, force: true });
  }
});
