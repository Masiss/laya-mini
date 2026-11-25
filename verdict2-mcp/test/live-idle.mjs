// Opt-in real-model idle test; does not use DEV or TEST data.
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { brokerRequest } from '../bridge.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const dir = await mkdtemp(path.join(os.tmpdir(), 'verdict2-real-idle-'));
const socket = path.join(dir, 'broker.sock');
const broker = spawn(process.execPath, [path.join(root, 'verdict2-broker/broker.mjs')], {
  env: {
    ...process.env,
    V2_BROKER_SOCKET: socket,
    V2_SIDECAR: path.join(root, 'verdict2-dist-t5/bin/verdict2'),
    V2_CPUSET: '0-11',
    V2_INFERENCE_THREADS: '5',
    V2_IDLE_SECONDS: '2',
  },
  stdio: ['ignore', 'ignore', 'pipe'],
});
let log = '';
broker.stderr.setEncoding('utf8').on('data', (chunk) => { log += chunk; });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const request = (id) => brokerRequest({
  id,
  state: 'Artificial smoke test: one unit test fails after dependency upgrade; source code unchanged.',
  qdef: { type: 'choice', instructions: 'What should be done first?', criteria: { inspect: 'Read the failure output', edit: 'Edit source code first' } },
}, { path: socket, startService: false });
try {
  let ready = false;
  for (let i = 0; i < 50; i++) {
    try { await request('first'); ready = true; break; }
    catch (error) {
      if (!['ENOENT', 'ECONNREFUSED'].includes(error.code)) throw error;
      await sleep(100);
    }
  }
  if (!ready) throw new Error(`broker not ready: ${log}`);
  await sleep(2700);
  if (!log.includes('unloading idle sidecar')) throw new Error(`model did not unload: ${log}`);
  const response = await request('second');
  if (response.ok !== true || response.id !== 'second') throw new Error(`model did not restart: ${JSON.stringify(response)}`);
  const compileCount = log.split('model compile:').length - 1;
  if (compileCount !== 2) throw new Error(`expected model load twice, got ${compileCount}: ${log}`);
  console.log(`idle unload/reload OK; second choice=${response.choice}, queue_ms=${response.broker_queue_ms}`);
} finally {
  broker.kill('SIGTERM');
  await Promise.race([new Promise((resolve) => broker.once('exit', resolve)), sleep(3000)]);
  if (broker.exitCode === null && broker.signalCode === null) broker.kill('SIGKILL');
  await rm(dir, { recursive: true, force: true });
}
