#!/usr/bin/env node
import net from 'node:net';
import { spawn } from 'node:child_process';
import { createConnection } from 'node:net';
import { lstat, unlink, chmod } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHmac, randomBytes } from 'node:crypto';

const MAX_LINE_BYTES = 1024 * 1024;
const MAX_QUEUED = 64;
const INFER_TIMEOUT_MS = 25_000;
const STARTUP_TIMEOUT_MS = 60_000;
const uid = typeof process.getuid === 'function' ? process.getuid() : 0;
const socketPath = process.env.V2_BROKER_SOCKET || path.join(process.env.XDG_RUNTIME_DIR || `/run/user/${uid}`, 'verdict2-broker.sock');
const sidecar = process.env.V2_SIDECAR || path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../verdict2-dist/bin/verdict2');
const cpuset = process.env.V2_CPUSET === undefined ? '0-11' : process.env.V2_CPUSET;
const idleSecondsRaw = process.env.V2_IDLE_SECONDS;
const idleSeconds = idleSecondsRaw === undefined || idleSecondsRaw === '' ? 0 : Number(idleSecondsRaw);
if (idleSeconds !== 0 && (!Number.isSafeInteger(idleSeconds) || idleSeconds < 1)) {
  throw new Error('V2_IDLE_SECONDS must be a positive integer when set');
}

let server;
let ownedSocket;
let child;
let childGeneration = 0;
let childReady = false;
let inflight = null;
let inflightTimer = null;
let idleTimer = null;
let pumping = false;
let shuttingDown = false;
const queue = [];
const clients = new Set();
let requestSequence = 0;
const CALL_SHAPE_WINDOW_MS = 30 * 60 * 1000;
const CALL_SHAPE_MAX_COHORTS = 1024;
const CALL_SHAPE_MAX_QUESTIONS_PER_COHORT = 64;
const configuredCallShapeKey = process.env.V2_TELEMETRY_HMAC_KEY;
const callShapeKey = configuredCallShapeKey
  ? createHmac('sha256', configuredCallShapeKey).update('verdict2-gate4-call-shape-v1').digest()
  : randomBytes(32); // never persisted or logged
const callShapeCohorts = new Map();
let callShapeRequests = 0;

function keyedFingerprint(value) {
  return createHmac('sha256', callShapeKey).update(value, 'utf8').digest('hex').slice(0, 24);
}

function observeCallShape(parsed, now = Date.now()) {
  if (typeof parsed.state !== 'string' || !parsed.state.length) {
    return { available: false, identity: 'missing_state' };
  }
  const stateFingerprint = keyedFingerprint(parsed.state);
  const explicitQid = typeof parsed.qid === 'string' && parsed.qid.length ? parsed.qid : null;
  const requestClass = typeof parsed.request_class === 'string' && parsed.request_class.length ? parsed.request_class : null;
  let qdefIdentity = null;
  if (!explicitQid && parsed.qdef && typeof parsed.qdef === 'object') qdefIdentity = JSON.stringify(parsed.qdef);
  let questionFingerprint = null;
  let questionFingerprintSource = 'missing_qid_and_qdef';
  if (explicitQid) {
    questionFingerprint = keyedFingerprint(`qid:${explicitQid}`);
    questionFingerprintSource = 'explicit_qid';
  } else if (qdefIdentity) {
    questionFingerprint = keyedFingerprint(`qdef:${qdefIdentity}`);
    questionFingerprintSource = 'qdef_fingerprint_proxy';
  }
  let cohort = callShapeCohorts.get(stateFingerprint);
  if (!cohort || now - cohort.lastSeenAt > CALL_SHAPE_WINDOW_MS) {
    cohort = { lastSeenAt: now, callTimes: [], callCountSaturated: false, questionFingerprints: new Map(), questionCountSaturated: false };
  }
  const cutoff = now - CALL_SHAPE_WINDOW_MS;
  cohort.callTimes = cohort.callTimes.filter((timestamp) => timestamp > cutoff);
  for (const [fingerprint, timestamp] of cohort.questionFingerprints) {
    if (timestamp <= cutoff) cohort.questionFingerprints.delete(fingerprint);
  }
  const previousAt = cohort.callTimes.length ? cohort.lastSeenAt : null;
  const knownQuestion = questionFingerprint && cohort.questionFingerprints.has(questionFingerprint);
  if (questionFingerprint && !knownQuestion) {
    if (cohort.questionFingerprints.size < CALL_SHAPE_MAX_QUESTIONS_PER_COHORT) cohort.questionFingerprints.set(questionFingerprint, now);
    else cohort.questionCountSaturated = true;
  } else if (questionFingerprint) {
    cohort.questionFingerprints.set(questionFingerprint, now);
  }
  cohort.callTimes.push(now);
  if (cohort.callTimes.length > 256) {
    cohort.callTimes.shift();
    cohort.callCountSaturated = true;
  }
  cohort.lastSeenAt = now;
  callShapeCohorts.delete(stateFingerprint);
  callShapeCohorts.set(stateFingerprint, cohort);
  while (callShapeCohorts.size > CALL_SHAPE_MAX_COHORTS) {
    callShapeCohorts.delete(callShapeCohorts.keys().next().value);
  }
  callShapeRequests += 1;
  if (callShapeRequests % 128 === 0) {
    for (const [fingerprint, entry] of callShapeCohorts) {
      if (now - entry.lastSeenAt > CALL_SHAPE_WINDOW_MS) callShapeCohorts.delete(fingerprint);
    }
  }
  return {
    available: true,
    identity_scope: 'exact_state_hmac_proxy_within_broker_process',
    state_fingerprint: stateFingerprint,
    question_fingerprint: questionFingerprint,
    question_fingerprint_source: questionFingerprintSource,
    qid_count_is_distinct_question_hash_proxy: !explicitQid,
    explicit_qid_observed: Boolean(explicitQid),
    request_class_observed: Boolean(requestClass),
    request_class_fingerprint: requestClass ? keyedFingerprint(`request_class:${requestClass}`) : null,
    calls_for_exact_state_30m: cohort.callTimes.length,
    call_count_saturated: cohort.callCountSaturated,
    distinct_questions_for_exact_state_30m: cohort.questionFingerprints.size,
    distinct_question_count_saturated: cohort.questionCountSaturated,
    inter_call_ms_for_exact_state: previousAt === null ? null : now - previousAt,
    same_state_different_question: Boolean(previousAt !== null && questionFingerprint && !knownQuestion),
    same_state_same_question: Boolean(previousAt !== null && questionFingerprint && knownQuestion),
    potential_exact_request_cache_hit: Boolean(previousAt !== null && questionFingerprint && knownQuestion),
    potential_shared_state_encoder_work: Boolean(previousAt !== null && questionFingerprint && !knownQuestion),
  };
}

function logEvent(event, fields = {}) {
  process.stderr.write(`${JSON.stringify({
    timestamp: new Date().toISOString(),
    component: 'verdict2-broker',
    event,
    ...fields,
  })}\n`);
}
function log(message, fields = {}) {
  logEvent('broker_status', { message, ...fields });
}
function jsonLine(value) { return `${JSON.stringify(value)}\n`; }
function clientReply(socket, value) {
  if (socket.destroyed || !socket.writable) return;
  socket.write(jsonLine(value));
}
function requestId(line) {
  try { const v = JSON.parse(line); return v && typeof v === 'object' && !Array.isArray(v) ? (v.id ?? v.index ?? null) : null; }
  catch { return null; }
}
function failJob(job, message) {
  const lower = String(message).toLowerCase();
  const errorCode = lower.includes('timeout')
    ? 'timeout'
    : lower.includes('queue full')
      ? 'queue_full'
      : lower.includes('invalid')
        ? 'invalid_request_or_response'
        : lower.includes('sidecar')
          ? 'sidecar_failure'
          : 'request_failed';
  const now = Date.now();
  logEvent('request_failed', {
    request_seq: job.requestSeq ?? null,
    request_bytes: job.requestBytes ?? null,
    error_code: errorCode,
    stage: job.startedAt ? 'inference' : 'queue',
    broker_queue_ms: job.startedAt ? job.startedAt - job.enqueuedAt : null,
    broker_total_ms: now - job.enqueuedAt,
  });
  clientReply(job.socket, { id: job.id, ok: false, error: message });
}

function clearIdleTimer() {
  if (idleTimer) clearTimeout(idleTimer);
  idleTimer = null;
}

function scheduleIdleUnload() {
  clearIdleTimer();
  if (!idleSeconds || shuttingDown || !child || !childReady || queue.length || inflight) return;
  const idleChild = child;
  idleTimer = setTimeout(() => {
    idleTimer = null;
    // A request can arrive while the timeout is queued. Recheck all broker state
    // immediately before signalling so only a genuinely idle child is unloaded.
    for (let i = queue.length - 1; i >= 0; --i) if (queue[i].socket.destroyed) queue.splice(i, 1);
    if (shuttingDown || child !== idleChild || !childReady || queue.length || inflight) return;
    childReady = false;
    log('unloading idle sidecar');
    idleChild.kill('SIGTERM');
  }, idleSeconds * 1000);
  idleTimer.unref();
}

function spawnSidecar(forRequestSeq = null) {
  if (shuttingDown || child) return;
  const startupAt = Date.now();
  let proc;
  try {
    if (cpuset) proc = spawn('taskset', ['-c', cpuset, sidecar], { stdio: ['pipe', 'pipe', 'pipe'] });
    else proc = spawn(sidecar, [], { stdio: ['pipe', 'pipe', 'pipe'] });
  } catch (err) {
    log(`spawn failed: ${err.message}`);
    return;
  }
  child = proc;
  childReady = false;
  let everReady = false;
  const generation = ++childGeneration;
  logEvent('sidecar_starting', {
    generation,
    pid: proc.pid ?? null,
    request_seq: forRequestSeq,
    cpuset: cpuset || null,
  });
  const failWaiting = (message) => {
    while (queue.length) failJob(queue.shift(), message);
  };
  let startupTimer = setTimeout(() => {
    if (child !== proc || childReady) return;
    failWaiting('sidecar startup timeout');
    proc.kill('SIGKILL');
  }, STARTUP_TIMEOUT_MS);
  startupTimer.unref();
  let stderrBuffer = '';
  proc.stderr.setEncoding('utf8');
  proc.stderr.on('data', (chunk) => {
    if (child !== proc) return;
    stderrBuffer += chunk;
    let nl;
    while ((nl = stderrBuffer.indexOf('\n')) >= 0) {
      const line = stderrBuffer.slice(0, nl).trim();
      stderrBuffer = stderrBuffer.slice(nl + 1);
      if (!line) continue;
      if (line === 'ready') {
        clearTimeout(startupTimer);
        startupTimer = null;
        childReady = true;
        everReady = true;
        logEvent('sidecar_ready', {
          generation,
          pid: proc.pid ?? null,
          startup_ms: Date.now() - startupAt,
        });
        pump();
      } else {
        logEvent('sidecar_stderr', {
          generation,
          message: line.slice(0, 2048),
          truncated: line.length > 2048,
        });
      }
    }
    if (stderrBuffer.length > 8192 && !stderrBuffer.includes('\n')) {
      logEvent('sidecar_stderr_truncated', { generation, buffered_chars: stderrBuffer.length });
      stderrBuffer = '';
    }
  });
  proc.stderr.on('end', () => {
    if (stderrBuffer.trim()) {
      logEvent('sidecar_stderr', {
        generation,
        message: stderrBuffer.trim().slice(0, 2048),
        truncated: stderrBuffer.trim().length > 2048,
        partial_line: true,
      });
    }
    stderrBuffer = '';
  });
  let buffer = '';
  proc.stdout.setEncoding('utf8');
  proc.stdout.on('data', (chunk) => {
    if (child !== proc || generation !== childGeneration) return;
    buffer += chunk;
    let nl;
    while ((nl = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, nl);
      buffer = buffer.slice(nl + 1);
      if (line.length === 0) continue;
      const job = inflight;
      inflight = null;
      clearTimeout(inflightTimer);
      inflightTimer = null;
      if (!job) {
        log('discarding unexpected sidecar output');
        continue;
      }
      let reply;
      try { reply = JSON.parse(line); }
      catch { failJob(job, 'sidecar returned invalid JSON'); pump(); continue; }
      if (!reply || typeof reply !== 'object' || Array.isArray(reply)) {
        failJob(job, 'sidecar returned a non-object response');
        childReady = false;
        proc.kill('SIGKILL');
        continue;
      }
      if (JSON.stringify(reply.id ?? null) !== JSON.stringify(job.id)) {
        failJob(job, 'sidecar returned a mismatched request id');
        childReady = false;
        proc.kill('SIGKILL');
        continue;
      }
      const completedAt = Date.now();
      const brokerQueueMs = job.startedAt - job.enqueuedAt;
      const brokerTotalMs = completedAt - job.enqueuedAt;
      if (reply.ok === true) {
        logEvent('request_completed', {
          request_seq: job.requestSeq,
          ok: true,
          request_bytes: job.requestBytes,
          raw_seq_len: Number.isInteger(reply.raw_seq_len) ? reply.raw_seq_len : null,
          seq_len: Number.isInteger(reply.seq_len) ? reply.seq_len : null,
          marker_count: Number.isInteger(reply.marker_count) ? reply.marker_count : null,
          serialize_ms: Number.isFinite(reply.serialize_ms) ? reply.serialize_ms : null,
          infer_ms: Number.isFinite(reply.infer_ms) ? reply.infer_ms : null,
          sidecar_total_ms: Number.isFinite(reply.latency_ms) ? reply.latency_ms : null,
          broker_queue_ms: brokerQueueMs,
          broker_total_ms: brokerTotalMs,
          queue_depth: queue.length,
          client_connected: !job.socket.destroyed,
          call_shape: job.callShape,
        });
        if (!job.socket.destroyed) {
          job.socket.write(jsonLine({ ...reply, broker_queue_ms: brokerQueueMs, broker_total_ms: brokerTotalMs }));
        }
      } else {
        logEvent('request_failed', {
          request_seq: job.requestSeq,
          request_bytes: job.requestBytes,
          error_code: 'sidecar_rejected',
          stage: 'inference',
          broker_queue_ms: brokerQueueMs,
          broker_total_ms: brokerTotalMs,
          call_shape: job.callShape,
        });
        if (!job.socket.destroyed) job.socket.write(`${line}\n`);
      }
      pump();
    }
  });
  proc.stdout.on('end', () => {
    if (child === proc && buffer.trim() && inflight) {
      const job = inflight;
      inflight = null;
      failJob(job, 'sidecar exited without a complete response');
      pump();
    }
  });
  proc.on('error', (err) => {
    if (child !== proc) return;
    const wasReady = everReady;
    clearTimeout(startupTimer);
    clearTimeout(inflightTimer);
    inflightTimer = null;
    log(`sidecar process error: ${err.message}`);
    child = null;
    childReady = false;
    if (inflight) {
      const job = inflight;
      inflight = null;
      failJob(job, `sidecar could not start: ${err.message}`);
    }
    if (!wasReady) failWaiting(`sidecar could not start: ${err.message}`);
    pump();
  });
  proc.on('exit', (code, signal) => {
    if (child !== proc || generation !== childGeneration) return;
    const wasReady = everReady;
    clearTimeout(startupTimer);
    clearTimeout(inflightTimer);
    inflightTimer = null;
    child = null;
    childReady = false;
    clearIdleTimer();
    const status = signal || code || 'unknown';
    if (inflight) {
      const job = inflight;
      inflight = null;
      failJob(job, `sidecar exited (${status})`);
    }
    log(`sidecar exited (${status})`);
    if (!wasReady) failWaiting(`sidecar exited during startup (${status})`);
    pump();
  });
}

function pump() {
  if (pumping || shuttingDown) return;
  clearIdleTimer();
  pumping = true;
  try {
    while (queue.length && queue[0].socket.destroyed) queue.shift();
    if (!queue.length) return;
    if (!child) spawnSidecar(queue[0].requestSeq);
    if (!child || !childReady || inflight) return;
    const job = queue.shift();
    job.startedAt = Date.now();
    logEvent('request_started', {
      request_seq: job.requestSeq,
      broker_queue_ms: job.startedAt - job.enqueuedAt,
      queue_depth: queue.length,
      sidecar_ready: true,
    });
    inflight = job;
    inflightTimer = setTimeout(() => {
      if (inflight !== job) return;
      inflight = null;
      inflightTimer = null;
      failJob(job, 'sidecar inference timeout');
      childReady = false;
      child?.kill('SIGKILL');
    }, INFER_TIMEOUT_MS);
    inflightTimer.unref();
    const payload = `${job.line}\n`;
    child.stdin.write(payload, (err) => {
      if (err && inflight === job) {
        inflight = null;
        clearTimeout(inflightTimer);
        inflightTimer = null;
        failJob(job, 'could not write request to sidecar');
        childReady = false;
        child?.kill('SIGKILL');
      }
    });
  } finally {
    pumping = false;
    if (!queue.length && !inflight) scheduleIdleUnload();
  }
}

function enqueue(socket, line) {
  if (Buffer.byteLength(line, 'utf8') > MAX_LINE_BYTES) {
    logEvent('request_rejected', { error_code: 'request_too_large', request_bytes: Buffer.byteLength(line, 'utf8') });
    clientReply(socket, { id: requestId(line), ok: false, error: `request exceeds ${MAX_LINE_BYTES} bytes` });
    return;
  }
  let parsed;
  try {
    parsed = JSON.parse(line);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('request must be a JSON object');
  } catch (err) {
    logEvent('request_rejected', { error_code: 'invalid_json', request_bytes: Buffer.byteLength(line, 'utf8') });
    clientReply(socket, { id: null, ok: false, error: `invalid request: ${err.message}` });
    return;
  }
  if (queue.length >= MAX_QUEUED) {
    logEvent('request_rejected', { error_code: 'queue_full', request_bytes: Buffer.byteLength(line, 'utf8'), queue_depth: queue.length });
    clientReply(socket, { id: parsed.id ?? parsed.index ?? null, ok: false, error: 'broker queue full' });
    return;
  }
  clearIdleTimer();
  const job = {
    socket,
    line,
    id: parsed.id ?? parsed.index ?? null,
    requestSeq: ++requestSequence,
    enqueuedAt: Date.now(),
    requestBytes: Buffer.byteLength(line, 'utf8'),
    callShape: observeCallShape(parsed),
  };
  queue.push(job);
  logEvent('request_queued', {
    request_seq: job.requestSeq,
    request_bytes: job.requestBytes,
    queue_depth: queue.length,
    active_inflight: Boolean(inflight),
    call_shape: job.callShape,
  });
  pump();
}

function onClient(socket) {
  clients.add(socket);
  socket.setNoDelay(true);
  let buffer = Buffer.alloc(0);
  socket.on('data', (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    if (buffer.length > MAX_LINE_BYTES && buffer.indexOf(0x0a) < 0) {
      clientReply(socket, { id: null, ok: false, error: `request exceeds ${MAX_LINE_BYTES} bytes` });
      socket.destroy();
      return;
    }
    let nl;
    while ((nl = buffer.indexOf(0x0a)) >= 0) {
      const lineBuffer = buffer.subarray(0, nl);
      buffer = buffer.subarray(nl + 1);
      const line = lineBuffer.toString('utf8').replace(/\r$/, '');
      if (line.trim()) enqueue(socket, line);
      if (buffer.length > MAX_LINE_BYTES && buffer.indexOf(0x0a) < 0) {
        clientReply(socket, { id: null, ok: false, error: `request exceeds ${MAX_LINE_BYTES} bytes` });
        socket.destroy();
        return;
      }
    }
  });
  socket.on('close', () => {
    clients.delete(socket);
    // Drop requests that have not yet reached the sidecar. An in-flight request
    // is intentionally not retried even if its client disconnects.
    for (let i = queue.length - 1; i >= 0; --i) if (queue[i].socket === socket) queue.splice(i, 1);
    if (!queue.length && !inflight) scheduleIdleUnload();
  });
  socket.on('error', () => {});
}

async function removeStaleSocket() {
  let first;
  try { first = await lstat(socketPath); }
  catch (err) { if (err.code === 'ENOENT') return; throw err; }
  if (!first.isSocket()) throw new Error(`refusing to replace non-socket at ${socketPath}`);
  const result = await new Promise((resolve) => {
    const probe = createConnection({ path: socketPath });
    probe.once('connect', () => { probe.destroy(); resolve('live'); });
    probe.once('error', (err) => resolve(err.code === 'ECONNREFUSED' || err.code === 'ENOENT' ? 'stale' : `error:${err.code}`));
  });
  if (result === 'live') throw new Error(`broker socket is already live: ${socketPath}`);
  if (result !== 'stale') throw new Error(`cannot safely inspect existing socket (${result})`);
  let current;
  try { current = await lstat(socketPath); }
  catch (err) { if (err.code === 'ENOENT') return; throw err; }
  if (!current.isSocket() || current.dev !== first.dev || current.ino !== first.ino) {
    throw new Error('socket changed while checking for stale listener; refusing to unlink');
  }
  await unlink(socketPath);
}

async function bind() {
  await removeStaleSocket();
  server = net.createServer(onClient);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, () => { server.removeListener('error', reject); resolve(); });
  });
  await chmod(socketPath, 0o600);
  const st = await lstat(socketPath);
  ownedSocket = { dev: st.dev, ino: st.ino };
  log(`listening on ${socketPath}`);
}

async function cleanup(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  log(`shutting down${signal ? ` (${signal})` : ''}`);
  for (const socket of clients) socket.destroy();
  queue.splice(0);
  clearIdleTimer();
  if (child) child.kill('SIGTERM');
  if (server) await new Promise((resolve) => server.close(resolve));
  if (ownedSocket) {
    try {
      const st = await lstat(socketPath);
      if (st.isSocket() && st.dev === ownedSocket.dev && st.ino === ownedSocket.ino) await unlink(socketPath);
    } catch (err) { if (err.code !== 'ENOENT') log(`socket cleanup failed: ${err.message}`); }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.on('SIGINT', () => void cleanup('SIGINT').finally(() => process.exit(0)));
  process.on('SIGTERM', () => void cleanup('SIGTERM').finally(() => process.exit(0)));
  bind().catch((err) => { log(`startup failed: ${err.message}`); process.exitCode = 1; });
}

export { MAX_LINE_BYTES };
