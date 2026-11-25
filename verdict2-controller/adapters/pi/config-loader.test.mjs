import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const extension = path.join(path.dirname(fileURLToPath(import.meta.url)), 'verdict2-controller-extension.mjs');

test('controller config loader treats missing config as safe defaults', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'v2-config-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', `await import(${JSON.stringify(extension)})`], {
    encoding: 'utf8', env: { ...process.env, VERDICT2_CONTROLLER_CONFIG: path.join(dir, 'absent.json') },
  });
  assert.equal(result.status, 0, result.stderr);
});

test('controller config loader rejects malformed and non-object config', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'v2-config-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const contents of ['{broken', '[]', 'null']) {
    const configPath = path.join(dir, 'config.json');
    await writeFile(configPath, contents);
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', `await import(${JSON.stringify(extension)})`], {
      encoding: 'utf8', env: { ...process.env, VERDICT2_CONTROLLER_CONFIG: configPath },
    });
    assert.notEqual(result.status, 0, contents);
    assert.match(result.stderr, /Invalid Verdict2 controller config|must be a JSON object/);
  }
});

// This file is run directly with node --test; bridge failure is intentionally not
// converted into a model choice or an implicit live-service start.
test('IPC request fails closed when broker socket is unavailable and startup is disabled', async () => {
  const { brokerRequest } = await import('../../../verdict2-mcp/bridge.mjs');
  const dir = await mkdtemp(path.join(os.tmpdir(), 'v2-ipc-'));
  try {
    await assert.rejects(brokerRequest({ id: 'missing' }, { path: path.join(dir, 'missing.sock'), startService: false }), { code: 'ENOENT' });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

