import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, rm } from 'node:fs/promises';
import { brokerRequest, decide } from '../bridge.mjs';

const params = {
  state: 'A failing build needs triage.',
  question: 'Which action should be attempted first?',
  options: [{ id: 'inspect', text: 'Inspect logs' }, { id: 'edit', text: 'Edit code' }],
};

test('maps a zero-based model choice to the original ordered option', async () => {
  const result = await decide(params, async (payload) => {
    assert.deepEqual(Object.keys(payload.qdef.criteria), ['inspect', 'edit']);
    assert.equal(payload.qdef.type, 'choice');
    return { id: payload.id, ok: true, choice: 1, infer_ms: 20 };
  });
  assert.equal(result.option_id, 'edit');
  assert.equal(result.choice, 1);
});

test('rejects duplicate option ids, mismatched replies and invalid indices', async () => {
  await assert.rejects(decide({ ...params, options: [params.options[0], params.options[0]] }), /unique/);
  await assert.rejects(decide(params, async () => ({ id: 'wrong', ok: true, choice: 0 })), /mismatched/);
  await assert.rejects(decide(params, async (request) => ({ id: request.id, ok: true, choice: 2 })), /invalid choice/);
});

test('communicates with an NDJSON Unix socket using one response line', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'verdict2-mcp-'));
  const socket = path.join(dir, 'broker.sock');
  const server = net.createServer((client) => {
    client.once('data', (data) => {
      const request = JSON.parse(data.toString().trim());
      const reply = JSON.stringify({ id: request.id, ok: true, choice: 0 });
      client.write(reply.slice(0, 8));
      client.end(`${reply.slice(8)}\n`);
    });
  });
  try {
    await new Promise((resolve) => server.listen(socket, resolve));
    const result = await brokerRequest({ id: 'one' }, { path: socket, startService: false });
    assert.equal(result.choice, 0);
  } finally {
    server.close();
    await rm(dir, { recursive: true, force: true });
  }
});
