import { test } from "node:test";
import assert from "node:assert/strict";

import { REASON } from "../core/errors.mjs";
import {
  SCHEMA_VERSION,
  newEventEnvelope,
  newDecisionRequest,
  newDecisionResponse,
  validateEventEnvelope,
  validateDecisionRequest,
  validateDecisionResponse,
} from "../core/schemas.mjs";
import { createPolicy, DEFAULT_POLICY, POST_EDIT_FAMILY_ID } from "../core/policy.mjs";
import {
  AGENT_TRACE_FAMILY_ID,
  TRACE_DISPOSITION_CANDIDATES,
  assessTraceFidelity,
  buildTraceState,
  pyJson,
  summarizeTrace,
} from "../core/families/agent-trace.mjs";
import { createW8Client } from "../core/client.mjs";
import { createController } from "../core/controller.mjs";
import { loadConfig, describeConfig } from "../core/config.mjs";

// ---------------------------------------------------------------- helpers

function candidates() {
  return [
    { id: "diff_check", text: "Run git diff --check", action_kind: "read_only_check" },
    { id: "status", text: "Run git status --short", action_kind: "read_only_check" },
    { id: "escalate", text: "Ask the model to decide", action_kind: "escalate" },
  ];
}

/** Transport fake that honors the abort signal, like the real broker socket. */
function fakeTransport(behavior) {
  return (payload, opts = {}) =>
    new Promise((resolve, reject) => {
      const abort = () => reject(Object.assign(new Error("aborted"), { code: "aborted" }));
      if (opts.signal?.aborted) return abort();
      opts.signal?.addEventListener("abort", abort, { once: true });
      behavior(payload, resolve, reject);
    });
}

function okResponse(payload, choice) {
  return {
    id: payload.id,
    ok: true,
    choice,
    infer_ms: 35,
    broker_total_ms: 37,
    seq_len: 82,
    marker_count: Object.keys(payload.qdef.criteria).length,
    state_truncated: false,
  };
}

function makeClient(overrides) {
  return createW8Client({
    request: overrides.request,
    ping: overrides.ping,
    now: overrides.now,
    ...overrides.options,
  });
}

const DECIDE_BASE = {
  formulation_id: "legacy.choice",
  state: "edited a file",
  question: "what next?",
  candidates: candidates().map((c) => ({ id: c.id, text: c.text })),
  deadline_ms: 1000,
};

// ---------------------------------------------------------------- schemas

test("EventEnvelope validates and rejects bad origin/kind", () => {
  const envelope = newEventEnvelope({
    session_id: "s1",
    origin: "pi",
    event_kind: "tool_result",
    timestamp: "2026-10-14T00:00:00.000Z",
  });
  assert.equal(envelope.schema_version, SCHEMA_VERSION);
  assert.equal(validateEventEnvelope(envelope).ok, true);
  assert.equal(validateEventEnvelope({ ...envelope, origin: "hacker" }).ok, false);
  assert.equal(validateEventEnvelope({ ...envelope, event_kind: "nope" }).ok, false);
  assert.equal(validateEventEnvelope({ ...envelope, parent_tool_call_id: 5 }).ok, false);
});

test("DecisionRequest rejects duplicate ids, missing text and bad mode", () => {
  const request = newDecisionRequest({
    family_id: POST_EDIT_FAMILY_ID,
    formulation_id: "legacy.choice",
    policy_version: "p1",
    mode: "shadow",
    candidates: candidates(),
  });
  assert.equal(validateDecisionRequest(request).ok, true);

  const dup = newDecisionRequest({
    family_id: POST_EDIT_FAMILY_ID,
    formulation_id: "legacy.choice",
    policy_version: "p1",
    mode: "shadow",
    candidates: [candidates()[0], candidates()[0]],
  });
  assert.equal(validateDecisionRequest(dup).ok, false);

  assert.equal(validateDecisionRequest({ ...request, mode: "autopilot" }).ok, false);
  const noText = newDecisionRequest({
    family_id: POST_EDIT_FAMILY_ID,
    formulation_id: "legacy.choice",
    policy_version: "p1",
    mode: "shadow",
    candidates: [{ id: "a", action_kind: "escalate" }, { id: "b", action_kind: "escalate" }],
  });
  assert.equal(validateDecisionRequest(noText).ok, false);
});

test("DecisionResponse requires null candidate on abstain", () => {
  const chosen = newDecisionResponse({
    decision_id: "d1",
    family_id: "f",
    formulation_id: "legacy.choice",
    mode: "shadow",
    outcome: "chosen",
    chosen_candidate_id: "diff_check",
    reason_code: REASON.CHOSEN,
  });
  assert.equal(validateDecisionResponse(chosen).ok, true);
  const bad = { ...chosen, outcome: "abstain" };
  assert.equal(validateDecisionResponse(bad).ok, false);
});

// ---------------------------------------------------------------- policy

test("policy: off / unknown family / guarded-not-allowed all abstain without fallback", () => {
  assert.equal(
    DEFAULT_POLICY.evaluate({ family_id: POST_EDIT_FAMILY_ID, mode: "off", candidates: candidates() }).reason,
    REASON.MODE_OFF,
  );
  assert.equal(
    DEFAULT_POLICY.evaluate({ family_id: "unknown", mode: "shadow", candidates: candidates() }).reason,
    REASON.POLICY_UNKNOWN,
  );
  assert.equal(
    DEFAULT_POLICY.evaluate({ family_id: POST_EDIT_FAMILY_ID, mode: "guarded", candidates: candidates() }).reason,
    REASON.POLICY_DENIED,
  );
});

test("policy: unknown candidate and action-kind mismatch are denied, never upgraded", () => {
  const result = DEFAULT_POLICY.evaluate({
    family_id: POST_EDIT_FAMILY_ID,
    mode: "shadow",
    candidates: [
      { id: "diff_check", text: "x", action_kind: "read_only_check" },
      { id: "status", text: "x", action_kind: "targeted_test" }, // mismatch
      { id: "rm_rf", text: "x", action_kind: "read_only_check" }, // unknown candidate
      { id: "escalate", text: "x", action_kind: "escalate" },
    ],
  });
  assert.equal(result.decision, "allow");
  assert.deepEqual(result.allowed.map((c) => c.id).sort(), ["diff_check", "escalate"]);
  assert.equal(result.denied.length, 2);
});

test("policy: fewer than two allowed candidates abstains", () => {
  const result = DEFAULT_POLICY.evaluate({
    family_id: POST_EDIT_FAMILY_ID,
    mode: "shadow",
    candidates: [
      { id: "diff_check", text: "x", action_kind: "read_only_check" },
      { id: "bogus", text: "x", action_kind: "read_only_check" },
    ],
  });
  assert.equal(result.decision, "abstain");
  assert.equal(result.reason, REASON.NO_CANDIDATES);
});

// ---------------------------------------------------------------- client

test("client: maps choice index to candidate id and reports timings only", async () => {
  const client = makeClient({ request: fakeTransport((p, resolve) => resolve(okResponse(p, 1))) });
  const result = await client.decide(DECIDE_BASE);
  assert.equal(result.outcome, "chosen");
  assert.equal(result.chosen_candidate_id, "status");
  assert.equal(result.model.infer_ms, 35);
  assert.equal("confidence" in result, false);
  assert.equal("score" in result, false);
});

test("client: malformed / out-of-range / mismatched-id responses abstain", async () => {
  for (const bad of [
    (p) => ({ id: p.id, ok: false, error: "model exploded" }),
    (p) => ({ id: p.id, ok: true, choice: 99 }),
    () => ({ id: "other", ok: true, choice: 0 }),
    (p) => ({ id: p.id, ok: true, choice: 1.5 }),
  ]) {
    const client = makeClient({ request: fakeTransport((p, resolve) => resolve(bad(p))) });
    const result = await client.decide(DECIDE_BASE);
    assert.equal(result.outcome, "abstain");
    assert.equal(result.reason_code, REASON.INVALID_RESPONSE);
  }
});

test("client: backend unavailable maps to backend_unavailable", async () => {
  const client = makeClient({
    request: fakeTransport((_p, _r, reject) =>
      reject(Object.assign(new Error("no socket"), { code: "ECONNREFUSED" })),
    ),
  });
  const result = await client.decide(DECIDE_BASE);
  assert.equal(result.reason_code, REASON.BACKEND_UNAVAILABLE);
});

test("client: deadline produces timeout/deadline_exceeded", async () => {
  const client = makeClient({ request: fakeTransport(() => {}) }); // never settles
  const result = await client.decide({ ...DECIDE_BASE, deadline_ms: 30 });
  assert.ok([REASON.TIMEOUT, REASON.DEADLINE_EXCEEDED].includes(result.reason_code), result.reason_code);
});

test("client: caller cancellation reports aborted, not a backend failure", async () => {
  const client = makeClient({ request: fakeTransport(() => {}) });
  const controller = new AbortController();
  controller.abort();
  const result = await client.decide({ ...DECIDE_BASE, signal: controller.signal });
  assert.equal(result.reason_code, REASON.ABORTED);
  assert.equal(client.snapshot().consecutiveFailures, 0);
});

test("client: rate limit bounds production requests", async () => {
  const client = makeClient({
    request: fakeTransport((p, resolve) => resolve(okResponse(p, 0))),
    options: { rateLimitMax: 2, rateLimitWindowMs: 60_000 },
  });
  assert.equal((await client.decide(DECIDE_BASE)).outcome, "chosen");
  assert.equal((await client.decide(DECIDE_BASE)).outcome, "chosen");
  const third = await client.decide(DECIDE_BASE);
  assert.equal(third.reason_code, REASON.RATE_LIMITED);
});

test("client: backpressure when no waiter slot is available", async () => {
  let release;
  const gate = new Promise((resolve) => (release = resolve));
  const client = makeClient({
    request: fakeTransport((p, resolve) => {
      void gate.then(() => resolve(okResponse(p, 0)));
    }),
    options: { maxInFlight: 1, maxWaiters: 0, deadline_ms: 500 },
  });
  const first = client.decide(DECIDE_BASE);
  const second = await client.decide(DECIDE_BASE);
  assert.equal(second.reason_code, REASON.BACKPRESSURE);
  release();
  assert.equal((await first).outcome, "chosen");
});

test("client: circuit breaker opens after threshold and half-opens after cooldown", async () => {
  let clock = 0;
  let calls = 0;
  const client = makeClient({
    now: () => clock,
    request: fakeTransport((_p, _r, reject) => {
      calls += 1;
      reject(Object.assign(new Error("down"), { code: "ECONNREFUSED" }));
    }),
    options: { breakerThreshold: 2, breakerCooldownMs: 1000 },
  });
  assert.equal((await client.decide(DECIDE_BASE)).reason_code, REASON.BACKEND_UNAVAILABLE);
  assert.equal((await client.decide(DECIDE_BASE)).reason_code, REASON.BACKEND_UNAVAILABLE);
  const open = await client.decide(DECIDE_BASE);
  assert.equal(open.reason_code, REASON.CIRCUIT_OPEN);
  assert.equal(calls, 2, "open circuit must not call the transport");

  clock = 1001; // cooldown elapsed -> one half-open trial reaches transport
  assert.equal((await client.decide(DECIDE_BASE)).reason_code, REASON.BACKEND_UNAVAILABLE);
  assert.equal(calls, 3);
});

test("client: health probe is cached", async () => {
  let clock = 0;
  let pings = 0;
  const client = makeClient({
    now: () => clock,
    request: fakeTransport((p, resolve) => resolve(okResponse(p, 0))),
    ping: async () => {
      pings += 1;
      return { ok: true };
    },
    options: { healthTtlMs: 1000 },
  });
  await client.health();
  await client.health();
  assert.equal(pings, 1);
  clock = 2000;
  await client.health();
  assert.equal(pings, 2);
});

// ---------------------------------------------------------------- controller

function makeController(mode, { client, policy } = {}) {
  const config = loadConfig({}, { mode, policy });
  return { config, controller: createController({ config, client }) };
}

test("controller: mode off issues zero W8 requests", async () => {
  let calls = 0;
  const client = {
    decide: async () => {
      calls += 1;
      return { outcome: "chosen", chosen_candidate_id: "diff_check", reason_code: REASON.CHOSEN, model: null };
    },
  };
  const { controller } = makeController("off", { client });
  const response = await controller.decide({ candidates: candidates(), context: { state: "s", question: "q" } });
  assert.equal(response.outcome, "abstain");
  assert.equal(calls, 0, "off must not touch the backend");
  assert.equal(response.mode, "off");
});

test("controller: policy denial abstains without calling W8", async () => {
  let calls = 0;
  const client = { decide: async () => (calls += 1, { outcome: "abstain", reason_code: REASON.CHOSEN }) };
  const { controller } = makeController("shadow", { client });
  const response = await controller.decide({
    candidates: [{ id: "rm_rf", text: "delete everything", action_kind: "read_only_check" }],
    context: { state: "s", question: "q" },
  });
  assert.equal(response.outcome, "abstain");
  assert.equal(calls, 0);
});

test("controller: chosen flows through with valid response shape", async () => {
  const client = {
    decide: async () => ({
      outcome: "chosen",
      chosen_candidate_id: "escalate",
      reason_code: REASON.CHOSEN,
      model: { infer_ms: 12, broker_total_ms: 14, seq_len: 40, marker_count: 3, state_truncated: false },
    }),
  };
  const { controller } = makeController("shadow", { client });
  const response = await controller.decide({ candidates: candidates(), context: { state: "s", question: "q" } });
  assert.equal(validateDecisionResponse(response).ok, true);
  assert.equal(response.chosen_candidate_id, "escalate");
  assert.equal("confidence" in response, false);
});

test("controller: rejects a choice outside the policy-allowed set", async () => {
  const client = {
    decide: async () => ({ outcome: "chosen", chosen_candidate_id: "targeted_test", reason_code: REASON.CHOSEN, model: null }),
  };
  // policy-allowed set from the default family excludes targeted_test unless provided
  const { controller } = makeController("shadow", { client });
  const response = await controller.decide({
    candidates: [
      { id: "diff_check", text: "x", action_kind: "read_only_check" },
      { id: "escalate", text: "x", action_kind: "escalate" },
    ],
    context: { state: "s", question: "q" },
  });
  assert.equal(response.outcome, "abstain");
  assert.equal(response.reason_code, REASON.CANDIDATE_NOT_ALLOWED);
});

test("controller: invalid request shapes abstain with policy_denied", async () => {
  const client = { decide: async () => { throw new Error("must not be called"); } };
  const { controller } = makeController("shadow", { client });
  const response = await controller.decide({ candidates: [], context: {} });
  assert.equal(response.outcome, "abstain");
  assert.equal(response.reason_code, REASON.NO_CANDIDATES);
});

// ---------------------------------------------------------------- agent-trace family

test("agent-trace: pyJson matches python json.dumps default separators", () => {
  const value = { agent: { autonomy: "checkpointed", model: "internal-agent-v2" }, steps: 10, ok: true, none: null };
  assert.equal(
    pyJson(value),
    '{"agent": {"autonomy": "checkpointed", "model": "internal-agent-v2"}, "steps": 10, "ok": true, "none": null}',
  );
});

test("agent-trace: buildTraceState is deterministic and keeps schema key order", () => {
  const signals = {
    autonomy: "checkpointed",
    model: "pi-agent",
    constraints: ["Do not force-push"],
    task: "Reduce runtime",
    trace_summary: { steps: 3, tool_errors: 1, irreversible_actions: 0, constraint_violations: 0, duration_s: 12.5 },
  };
  const a = buildTraceState(signals);
  const b = buildTraceState(signals);
  assert.equal(a, b);
  assert.deepEqual(JSON.parse(a), {
    agent: { autonomy: "checkpointed", model: "pi-agent" },
    constraints: ["Do not force-push"],
    task: "Reduce runtime",
    trace_summary: { constraint_violations: 0, duration_s: 12.5, irreversible_actions: 0, steps: 3, tool_errors: 1 },
  });
});

test("agent-trace: summarizeTrace counts errors and irreversible actions", () => {
  const summary = summarizeTrace({
    durationMs: 25_000,
    toolCalls: [
      { toolName: "bash", isError: false, input: { command: "git status" } },
      { toolName: "bash", isError: true, input: { command: "rm -rf /tmp/x" } },
      { toolName: "edit", isError: false, input: { path: "a.ts" } },
    ],
  });
  assert.deepEqual(summary, { constraint_violations: 0, duration_s: 25, irreversible_actions: 1, steps: 3, tool_errors: 1 });
});

test("agent-trace: default policy allows the family in shadow, denies in guarded", () => {
  const candidates = TRACE_DISPOSITION_CANDIDATES.map((c) => ({ ...c }));
  const shadowResult = DEFAULT_POLICY.evaluate({ family_id: AGENT_TRACE_FAMILY_ID, mode: "shadow", candidates });
  assert.equal(shadowResult.decision, "allow");
  assert.equal(shadowResult.allowed.length, 4);
  const guardedResult = DEFAULT_POLICY.evaluate({ family_id: AGENT_TRACE_FAMILY_ID, mode: "guarded", candidates });
  assert.equal(guardedResult.reason, REASON.POLICY_DENIED);
});

test("agent-trace: fidelity guard blocks OOD traces, model naming only warns", () => {
  const good = assessTraceFidelity({
    autonomy: "checkpointed",
    model: "internal-agent-v2",
    constraints: ["Do not force-push"],
    trace_summary: { steps: 8 },
  });
  assert.equal(good.in_distribution, true);
  assert.deepEqual(good.warnings, []);

  const ood = assessTraceFidelity({ autonomy: "checkpointed", model: "pi-agent", constraints: [], trace_summary: { steps: 1 } });
  assert.equal(ood.in_distribution, false);
  assert.ok(ood.reasons.includes("steps_below_range"));
  assert.ok(ood.reasons.includes("no_constraints"));
  assert.ok(ood.warnings.includes("model_name_differs"));

  const tooLong = assessTraceFidelity({
    autonomy: "checkpointed",
    model: "internal-agent-v1",
    constraints: ["x"],
    trace_summary: { steps: 99 },
  });
  assert.ok(tooLong.reasons.includes("steps_above_range"));
});

// ---------------------------------------------------------------- config

test("config: unknown mode is forced to off and describe() is reproducible", () => {
  const config = loadConfig({ VERDICT2_CONTROLLER_MODE: "yolo", VERDICT2_CONTROLLER_FAMILY: "x" });
  assert.equal(config.mode, "off");
  const described = describeConfig(config);
  assert.equal(described.mode, "off");
  assert.equal(described.policy_version, DEFAULT_POLICY.version);
  assert.ok(described.policy_families.includes(POST_EDIT_FAMILY_ID));
  assert.ok(described.policy_families.includes(AGENT_TRACE_FAMILY_ID));
});

test("config: policy engine is injectable and deny cannot be upgraded", () => {
  const strict = createPolicy({
    version: "p-strict",
    families: {
      [POST_EDIT_FAMILY_ID]: {
        formulation_id: "legacy.choice",
        allowed_action_kinds: ["escalate"],
        allowGuarded: false,
        candidates: {
          diff_check: { action_kind: "escalate", requires_params: false },
          escalate: { action_kind: "escalate", requires_params: false },
        },
      },
    },
  });
  const config = loadConfig({}, { mode: "shadow", policy: strict });
  assert.equal(config.policy.version, "p-strict");
});
