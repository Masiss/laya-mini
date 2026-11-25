/**
 * W8 client adapter (G1): the only place that talks to the broker.
 *
 * Hardening:
 *   - deadline + cancellation (external AbortSignal merged with a deadline)
 *   - bounded concurrency + bounded waiter queue (backpressure)
 *   - sliding-window rate limit (bounded production requests)
 *   - circuit breaker (closed / open / half-open)
 *   - cached health probe
 *   - strict request/response validation; never emits a confidence/score
 */

import { randomUUID } from "node:crypto";
import { REASON, classifyTransportError } from "./errors.mjs";
import { getFormulation } from "./formulations.mjs";

const DEFAULT_OPTIONS = {
  timeoutMs: 30_000,
  maxInFlight: 1,
  maxWaiters: 8,
  breakerThreshold: 3,
  breakerCooldownMs: 30_000,
  rateLimitMax: 120,
  rateLimitWindowMs: 60_000,
  healthTtlMs: 15_000,
};

const CHOICE_RE = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;

export function createW8Client(overrides = {}) {
  const options = { ...DEFAULT_OPTIONS, ...overrides };
  const { request, ping, now = () => Date.now(), socketPath } = options;
  if (typeof request !== "function") throw new Error("createW8Client requires a request transport");

  const state = {
    inFlight: 0,
    waiters: [],
    requestTimes: [],
    consecutiveFailures: 0,
    openedAt: null,
    halfOpenTrial: false,
    health: { ok: null, at: 0 },
  };

  function breakerOpen() {
    return state.openedAt !== null;
  }

  function breakerAllows() {
    if (!breakerOpen()) return true;
    if (now() - state.openedAt >= options.breakerCooldownMs) {
      if (!state.halfOpenTrial) {
        state.halfOpenTrial = true; // exactly one trial request
        return true;
      }
      return false;
    }
    return false;
  }

  function recordSuccess() {
    state.consecutiveFailures = 0;
    state.openedAt = null;
    state.halfOpenTrial = false;
  }

  function recordFailure() {
    if (state.halfOpenTrial) {
      state.openedAt = now();
      state.halfOpenTrial = false;
      return;
    }
    state.consecutiveFailures += 1;
    if (state.consecutiveFailures >= options.breakerThreshold) {
      state.openedAt = now();
    }
  }

  function rateLimited() {
    const cutoff = now() - options.rateLimitWindowMs;
    state.requestTimes = state.requestTimes.filter((t) => t > cutoff);
    return state.requestTimes.length >= options.rateLimitMax;
  }

  async function acquire(signal) {
    if (state.inFlight < options.maxInFlight) {
      state.inFlight += 1;
      return;
    }
    if (state.waiters.length >= options.maxWaiters) {
      throw Object.assign(new Error("controller queue full"), { code: "backpressure" });
    }
    await new Promise((resolve, reject) => {
      const waiter = { resolve };
      const onAbort = () => {
        const index = state.waiters.indexOf(waiter);
        if (index >= 0) state.waiters.splice(index, 1);
        reject(Object.assign(new Error("aborted"), { code: "aborted" }));
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      waiter.resolve = () => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
      };
      state.waiters.push(waiter);
    });
    state.inFlight += 1;
  }

  function release() {
    state.inFlight -= 1;
    const waiter = state.waiters.shift();
    if (waiter) waiter.resolve();
  }

  function abortable(payload, deadlineMs, externalSignal) {
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, deadlineMs);
    if (typeof timer.unref === "function") timer.unref();
    const onExternalAbort = () => controller.abort();
    externalSignal?.addEventListener("abort", onExternalAbort, { once: true });

    return request(payload, {
      signal: controller.signal,
      socketPath,
      timeoutMs: deadlineMs + 1_000,
    }).finally(() => {
      clearTimeout(timer);
      externalSignal?.removeEventListener("abort", onExternalAbort);
    }).catch((error) => {
      if (timedOut) throw Object.assign(new Error("deadline exceeded"), { code: "timeout" });
      if (externalSignal?.aborted) throw Object.assign(new Error("aborted"), { code: "aborted" });
      throw error;
    });
  }

  function buildPayload({ id, state: decisionState, question, candidates }) {
    const criteria = Object.create(null);
    for (const candidate of candidates) criteria[candidate.id] = candidate.text;
    return { id, state: decisionState, qdef: { type: "choice", instructions: question, criteria } };
  }

  function validateRaw(raw, id, candidates) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw Object.assign(new Error("non-object response"), { code: "invalid_response" });
    }
    if (raw.id !== id) {
      throw Object.assign(new Error("mismatched request id"), { code: "invalid_response" });
    }
    if (raw.ok !== true) {
      throw Object.assign(new Error(raw.error ?? "inference failed"), { code: "invalid_response" });
    }
    if (!Number.isInteger(raw.choice) || raw.choice < 0 || raw.choice >= candidates.length) {
      throw Object.assign(new Error("choice out of range"), { code: "invalid_response" });
    }
  }

  async function decide(request_) {
    const startedAt = now();
    const deadlineMs = Number.isInteger(request_.deadline_ms) ? request_.deadline_ms : options.timeoutMs;
    const formulation = getFormulation(request_.formulation_id);
    if (!formulation) {
      return abstain(REASON.UNSUPPORTED_FORMULATION, startedAt);
    }
    const candidates = request_.candidates ?? [];
    if (candidates.length < formulation.minOptions || candidates.length > formulation.maxOptions) {
      return abstain(REASON.NO_CANDIDATES, startedAt);
    }
    if (new Set(candidates.map((c) => c.id)).size !== candidates.length) {
      return abstain(REASON.NO_CANDIDATES, startedAt);
    }
    if (candidates.some((c) => !CHOICE_RE.test(c.id) || typeof c.text !== "string" || !c.text)) {
      return abstain(REASON.INVALID_RESPONSE, startedAt, { detail: "candidate shape" });
    }
    if (request_.signal?.aborted) return abstain(REASON.ABORTED, startedAt);
    if (!breakerAllows()) return abstain(REASON.CIRCUIT_OPEN, startedAt);
    if (rateLimited()) return abstain(REASON.RATE_LIMITED, startedAt);

    try {
      await acquire(request_.signal);
    } catch (error) {
      if (error.code === "aborted") return abstain(REASON.ABORTED, startedAt);
      return abstain(REASON.BACKPRESSURE, startedAt);
    }

    const id = request_.id ?? randomUUID();
    try {
      const raw = await abortable(
        buildPayload({
          id,
          state: request_.state,
          question: request_.question,
          candidates,
        }),
        deadlineMs,
        request_.signal,
      );
      validateRaw(raw, id, candidates);
      state.requestTimes.push(now());
      recordSuccess();
      return {
        outcome: "chosen",
        chosen_candidate_id: candidates[raw.choice].id,
        reason_code: REASON.CHOSEN,
        error: null,
        duration_ms: now() - startedAt,
        model: {
          model_version: request_.model_version ?? null,
          infer_ms: Number.isFinite(raw.infer_ms) ? raw.infer_ms : null,
          broker_total_ms: Number.isFinite(raw.broker_total_ms) ? raw.broker_total_ms : null,
          seq_len: Number.isInteger(raw.seq_len) ? raw.seq_len : null,
          marker_count: Number.isInteger(raw.marker_count) ? raw.marker_count : null,
          state_truncated: raw.state_truncated === true,
        },
      };
    } catch (error) {
      const code = classifyTransportError(error, { deadlineMs, startedAt, now });
      if (code === REASON.ABORTED) {
        // Caller cancellation is not a backend health signal.
        return abstain(REASON.ABORTED, startedAt);
      }
      recordFailure();
      return abstain(code, startedAt, { detail: error?.message });
    } finally {
      release();
    }

    function abstain(reason_code, started, extra = {}) {
      return {
        outcome: "abstain",
        chosen_candidate_id: null,
        reason_code,
        error: { code: reason_code, retryable: null, detail: extra.detail ?? null },
        duration_ms: now() - started,
        model: null,
      };
    }
  }

  async function health({ signal, ttlMs = options.healthTtlMs } = {}) {
    if (state.health.ok !== null && now() - state.health.at < ttlMs) return { ...state.health };
    if (typeof ping !== "function") return { ok: state.health.ok, at: state.health.at, probed: false };
    try {
      await ping({ signal, socketPath, timeoutMs: 5_000 });
      state.health = { ok: true, at: now(), probed: true };
    } catch {
      state.health = { ok: false, at: now(), probed: true };
    }
    return { ...state.health };
  }

  return Object.freeze({
    decide,
    health,
    /** Test/operator introspection only. */
    snapshot() {
      return {
        inFlight: state.inFlight,
        waiters: state.waiters.length,
        consecutiveFailures: state.consecutiveFailures,
        circuit_open: breakerOpen(),
        rate_window_count: state.requestTimes.length,
        health: { ...state.health },
      };
    },
  });
}
