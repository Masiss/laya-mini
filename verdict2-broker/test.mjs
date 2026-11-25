import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { mkdtemp, writeFile, chmod, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const brokerFile = path.join(here, 'broker.mjs');

function connect(socketPath) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(socketPath);
    socket.once('connect', () => resolve(socket));
    socket.once('error', reject);
  });
}
function nextLine(socket) {
  return new Promise((resolve, reject) => {
    let buffer = '';
    const onData = (chunk) => {
      buffer += chunk;
      const i = buffer.indexOf('\n');
      if (i >= 0) { cleanup(); try { resolve(JSON.parse(buffer.slice(0, i))); } catch (e) { reject(e); } }
    };
    const onError = (e) => { cleanup(); reject(e); };
    const onClose = () => { cleanup(); reject(new Error('socket closed before reply')); };
    const cleanup = () => { socket.off('data', onData); socket.off('error', onError); socket.off('close', onClose); };
    socket.on('data', onData); socket.once('error', onError); socket.once('close', onClose);
  });
}
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
function parseLogEvents(text) {
  return text.trim().split('\n').filter(Boolean).map((line) => {
    try { return JSON.parse(line); }
    catch (error) { assert.fail(`broker emitted invalid JSON log: ${error.message}`); }
  });
}

async function setup(t, options = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'v2-broker-test-'));
  const sock = path.join(dir, 'broker.sock');
  const fake = path.join(dir, 'fake-sidecar.mjs');
  await writeFile(fake, `#!/usr/bin/env node\nimport readline from 'node:readline';\nconst rl=readline.createInterface({input:process.stdin});\nconsole.error('ready');\nrl.on('line', line => { let q; try { q=JSON.parse(line); } catch { process.exit(4); } if(q.action==='crash') process.exit(23); if(q.action==='bad-response') return process.stdout.write('null\\n'); setTimeout(()=>process.stdout.write(JSON.stringify({id:q.id,ok:true,tag:q.tag,action:q.action,choice:0,serialize_ms:1,infer_ms:2,latency_ms:3})+'\\n'), q.delay||0); });\n`);
  await chmod(fake, 0o700);
  const proc = spawn(process.execPath, [brokerFile], { env: { ...process.env, V2_BROKER_SOCKET: sock, V2_SIDECAR: fake, V2_CPUSET: '', ...(options.idleSeconds ? { V2_IDLE_SECONDS: String(options.idleSeconds) } : {}) }, stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  proc.stderr.setEncoding('utf8').on('data', (s) => { stderr += s; });
  t.after(async () => {
    if (proc.exitCode === null && proc.signalCode === null) { proc.kill('SIGTERM'); await Promise.race([new Promise((r) => proc.once('exit', r)), delay(2000)]); }
    if (proc.exitCode === null && proc.signalCode === null) proc.kill('SIGKILL');
    await rm(dir, { recursive: true, force: true });
  });
  for (let i = 0; i < 100; i++) {
    try { const c = await connect(sock); c.destroy(); return { sock, proc, getStderr: () => stderr }; }
    catch { if (proc.exitCode !== null) throw new Error(`broker exited: ${stderr}`); await delay(20); }
  }
  throw new Error(`broker failed to start: ${stderr}`);
}

test('serializes concurrent clients, routes replies, and emits content-free JSON timing events', async (t) => {
  const { sock, getStderr } = await setup(t);
  const a = await connect(sock), b = await connect(sock);
  a.write(JSON.stringify({ id: 'same', tag: 'client-A', state: 'PRIVATE_STATE_SENTINEL', delay: 100 }) + '\n');
  b.write(JSON.stringify({ id: 'same', tag: 'client-B' }) + '\n');
  const [ra, rb] = await Promise.all([nextLine(a), nextLine(b)]);
  assert.equal(ra.id, 'same'); assert.equal(ra.tag, 'client-A');
  assert.equal(rb.id, 'same'); assert.equal(rb.tag, 'client-B');
  assert.equal(ra.ok, true); assert.equal(rb.ok, true);
  assert.equal(typeof ra.broker_queue_ms, 'number'); assert.equal(typeof ra.broker_total_ms, 'number');
  assert.equal(typeof rb.broker_queue_ms, 'number'); assert.equal(typeof rb.broker_total_ms, 'number');
  assert.ok(rb.broker_queue_ms >= 50, `expected queue wait, got ${rb.broker_queue_ms}ms`);
  assert.ok(rb.broker_total_ms >= rb.broker_queue_ms);
  const events = parseLogEvents(getStderr());
  const completed = events.filter((event) => event.event === 'request_completed');
  assert.equal(completed.length, 2);
  assert.ok(completed.every((event) => event.ok === true && typeof event.infer_ms === 'number'));
  assert.ok(completed.every((event) => typeof event.request_bytes === 'number' && event.raw_seq_len === null && event.seq_len === null));
  assert.ok(completed.every((event) => typeof event.broker_queue_ms === 'number' && typeof event.broker_total_ms === 'number'));
  assert.ok(!getStderr().includes('PRIVATE_STATE_SENTINEL'), 'logs must not include request state');
  assert.ok(!getStderr().includes('"choice"'), 'logs must not include the model choice');
  a.destroy(); b.destroy();
});

test('unloads an idle child and starts a fresh child for the next request', async (t) => {
  const { sock, getStderr } = await setup(t, { idleSeconds: 1 });
  const firstClient = await connect(sock);
  firstClient.write(JSON.stringify({ id: 'before-unload' }) + '\n');
  const first = await nextLine(firstClient);
  assert.equal(first.id, 'before-unload');
  assert.equal(first.ok, true);
  firstClient.destroy();

  for (let i = 0; i < 150 && !getStderr().includes('unloading idle sidecar'); i++) await delay(20);
  assert.match(getStderr(), /unloading idle sidecar/);
  for (let i = 0; i < 150 && !getStderr().includes('sidecar exited (SIGTERM)'); i++) await delay(20);
  assert.match(getStderr(), /sidecar exited \(SIGTERM\)/);

  const nextClient = await connect(sock);
  nextClient.write(JSON.stringify({ id: 'after-unload' }) + '\n');
  const next = await nextLine(nextClient);
  assert.equal(next.id, 'after-unload');
  assert.equal(next.ok, true);
  for (let i = 0; i < 100 && (getStderr().match(/ready/g) || []).length < 2; i++) await delay(20);
  assert.ok((getStderr().match(/ready/g) || []).length >= 2, 'next request should spawn a fresh sidecar');
  nextClient.destroy();
});

test('does not replay a crashed in-flight request and recovers for later requests', async (t) => {
  const { sock } = await setup(t);
  const c = await connect(sock);
  c.write(JSON.stringify({ id: 'lost-once', action: 'crash' }) + '\n');
  const failed = await nextLine(c);
  assert.equal(failed.id, 'lost-once');
  assert.equal(failed.ok, false);
  c.write(JSON.stringify({ id: 'after-crash', tag: 'recovered' }) + '\n');
  const recovered = await nextLine(c);
  assert.equal(recovered.id, 'after-crash');
  assert.equal(recovered.tag, 'recovered');
  assert.equal(recovered.ok, true);
  c.destroy();
});

test('rejects a non-object sidecar reply without crashing the broker', async (t) => {
  const { sock } = await setup(t);
  const c = await connect(sock);
  c.write(JSON.stringify({ id: 'bad', action: 'bad-response' }) + '\n');
  const failed = await nextLine(c);
  assert.equal(failed.id, 'bad');
  assert.equal(failed.ok, false);
  assert.match(failed.error, /non-object/);
  c.write(JSON.stringify({ id: 'next', tag: 'alive' }) + '\n');
  const next = await nextLine(c);
  assert.equal(next.tag, 'alive');
  c.destroy();
});

test('enforces request size bounds with a protocol error', async (t) => {
  const { sock } = await setup(t);
  const c = await connect(sock);
  c.write(JSON.stringify({ id: 7, huge: 'x'.repeat(1024 * 1024) }) + '\n');
  const response = await nextLine(c);
  assert.equal(response.id, 7);
  assert.equal(response.ok, false);
  assert.match(response.error, /exceeds/);
  c.destroy();
});

test('reports privacy-preserving repeated-state and distinct-question call shape', async (t) => {
  const { sock, getStderr } = await setup(t);
  const client = await connect(sock);
  const state = 'CASE_STATE_PRIVATE_SENTINEL';
  const firstQuestion = { type: 'choice', instructions: 'QID_ALPHA_PRIVATE_SENTINEL', criteria: { yes: 'Yes' } };
  const secondQuestion = { type: 'choice', instructions: 'QID_BETA_PRIVATE_SENTINEL', criteria: { no: 'No' } };
  client.write(JSON.stringify({ id: 'shape-1', state, qid: 'QID_ALPHA_PRIVATE_SENTINEL', request_class: 'REQUEST_CLASS_PRIVATE_SENTINEL', qdef: firstQuestion }) + '\n');
  assert.equal((await nextLine(client)).ok, true);
  client.write(JSON.stringify({ id: 'shape-2', state, qdef: secondQuestion }) + '\n');
  assert.equal((await nextLine(client)).ok, true);

  const events = parseLogEvents(getStderr());
  const queued = events.filter((event) => event.event === 'request_queued');
  assert.equal(queued.length, 2);
  const [first, second] = queued.map((event) => event.call_shape);
  assert.equal(first.available, true);
  assert.equal(first.state_fingerprint, second.state_fingerprint);
  assert.notEqual(first.question_fingerprint, second.question_fingerprint);
  assert.equal(first.question_fingerprint_source, 'explicit_qid');
  assert.equal(first.request_class_observed, true);
  assert.match(first.request_class_fingerprint, /^[0-9a-f]{24}$/);
  assert.equal(first.calls_for_exact_state_30m, 1);
  assert.equal(second.calls_for_exact_state_30m, 2);
  assert.equal(second.distinct_questions_for_exact_state_30m, 2);
  assert.equal(second.same_state_different_question, true);
  assert.equal(second.potential_shared_state_encoder_work, true);
  assert.equal(second.qid_count_is_distinct_question_hash_proxy, true);
  assert.equal(second.potential_exact_request_cache_hit, false);
  assert.ok(typeof second.inter_call_ms_for_exact_state === 'number');
  assert.ok(!getStderr().includes(state));
  assert.ok(!getStderr().includes('QID_ALPHA_PRIVATE_SENTINEL'));
  assert.ok(!getStderr().includes('QID_BETA_PRIVATE_SENTINEL'));
  assert.ok(!getStderr().includes('REQUEST_CLASS_PRIVATE_SENTINEL'));
  client.destroy();
});

test('refuses a second broker while the first socket is live', async (t) => {
  const { sock } = await setup(t);
  const second = spawn(process.execPath, [brokerFile], { env: { ...process.env, V2_BROKER_SOCKET: sock, V2_SIDECAR: '/does/not/matter', V2_CPUSET: '' }, stdio: ['ignore', 'ignore', 'pipe'] });
  let error = '';
  second.stderr.setEncoding('utf8').on('data', (s) => { error += s; });
  const [code] = await new Promise((resolve) => second.once('exit', (...args) => resolve(args)));
  assert.notEqual(code, 0);
  assert.match(error, /already live/);
});

