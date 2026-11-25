import { test } from "node:test";
import assert from "node:assert/strict";

import { createFakePi } from "./fake-pi.mjs";
import {
  createControllerExtension,
  isEligibleToolResult,
  postEditCandidates,
  CONTROLLER_TOOL_NAME,
  STATUS_KEY,
} from "../adapters/pi/controller-extension.mjs";
import { createPolicy, POST_EDIT_FAMILY_ID } from "../core/policy.mjs";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate, { timeoutMs = 2000, stepMs = 5 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await sleep(stepMs);
  }
  return predicate();
}

function makeTrace() {
  const lines = [];
  return { lines, writeTrace: async (_path, line) => void lines.push(line) };
}

/** Minimal core-client fake: the Pi adapter is tested through the real controller. */
function fakeClient({ decide, health } = {}) {
  return {
    decide:
      decide ??
      (async () => ({
        outcome: "chosen",
        chosen_candidate_id: "diff_check",
        reason_code: "chosen",
        duration_ms: 1,
        model: { infer_ms: 10, broker_total_ms: 12, seq_len: 50, marker_count: 3 },
      })),
    health: health ?? (async () => ({ ok: true, at: Date.now() })),
    snapshot: () => ({}),
  };
}

function editResult(overrides = {}) {
  return {
    type: "tool_result",
    toolName: "edit",
    toolCallId: "tc-1",
    input: { path: "src/a.ts" },
    content: [{ type: "text", text: "edited" }],
    isError: false,
    ...overrides,
  };
}

const guardedPolicy = createPolicy({
  version: "policy.test.guarded",
  families: {
    [POST_EDIT_FAMILY_ID]: {
      formulation_id: "legacy.choice",
      allowed_action_kinds: ["read_only_check", "escalate"],
      allowGuarded: true,
      candidates: {
        diff_check: { action_kind: "read_only_check", requires_params: false },
        status: { action_kind: "read_only_check", requires_params: false },
        escalate: { action_kind: "escalate", requires_params: false },
      },
    },
  },
});

async function startShadow(fake, { client, trace, flushIntervalMs = 10, config, dispositionEnabled = false } = {}) {
  createControllerExtension({
    mode: "shadow",
    client: client ?? fakeClient(),
    writeTrace: trace?.writeTrace,
    tracePath: "/tmp/ignored.jsonl",
    flushIntervalMs,
    config,
    dispositionEnabled,
  })(fake.pi);
  await fake.dispatch("session_start", { type: "session_start", reason: "startup" });
}

// --------------------------------------------------------------- G0 invariants

test("mode=off registers nothing and changes no behavior", async () => {
  const fake = createFakePi();
  createControllerExtension({ mode: "off" })(fake.pi);
  assert.equal(fake.tools.size, 0);
  assert.equal(fake.commands.size, 0);
  assert.equal(fake.stats, undefined);
  await fake.dispatch("tool_result", editResult());
  assert.equal(fake.stats, undefined);
});

test("eligibility filter skips nested, self, read and error events", () => {
  assert.equal(isEligibleToolResult(editResult()).eligible, true);
  assert.equal(isEligibleToolResult(editResult({ parentToolCallId: "p/1" })).eligible, false);
  assert.equal(isEligibleToolResult(editResult({ toolName: CONTROLLER_TOOL_NAME })).eligible, false);
  assert.equal(isEligibleToolResult(editResult({ toolName: "read" })).eligible, false);
  assert.equal(isEligibleToolResult(editResult({ isError: true })).eligible, false);
});

// --------------------------------------------------------------- shadow lane

test("shadow observer does not block the awaited event loop", async () => {
  const fake = createFakePi();
  const trace = makeTrace();
  let decideStarted = false;
  const client = fakeClient({
    decide: async () => {
      decideStarted = true;
      await sleep(150);
      return { outcome: "chosen", chosen_candidate_id: "diff_check", reason_code: "chosen", duration_ms: 1, model: {} };
    },
  });
  await startShadow(fake, { client, trace });

  const started = Date.now();
  await fake.dispatch("tool_result", editResult());
  const handlerMs = Date.now() - started;

  assert.ok(handlerMs < 50, `handler took ${handlerMs}ms, expected non-blocking`);
  assert.ok(!decideStarted || handlerMs < 150);

  await waitFor(() => trace.lines.length === 1);
  assert.equal(fake.stats().eligible, 1);
  assert.equal(fake.stats().decided, 1);
  assert.equal(trace.lines[0].chosen_candidate_id, "diff_check");
  await fake.dispatch("session_shutdown", { type: "session_shutdown" });
});

test("shadow lane skips nested/self/error events end to end (no re-entry)", async () => {
  const fake = createFakePi();
  const trace = makeTrace();
  await startShadow(fake, { trace });
  await fake.dispatch("tool_result", editResult({ parentToolCallId: "root/1" }));
  await fake.dispatch("tool_result", editResult({ toolName: CONTROLLER_TOOL_NAME }));
  await fake.dispatch("tool_result", editResult({ isError: true }));
  await sleep(40);
  assert.equal(trace.lines.length, 0);
  assert.equal(fake.stats().eligible, 0);
  assert.equal(fake.stats().ineligible, 3);
  await fake.dispatch("session_shutdown", { type: "session_shutdown" });
});

test("shadow queue is bounded and counts drops instead of growing", async () => {
  const fake = createFakePi();
  const trace = makeTrace();
  let release;
  const gate = new Promise((resolve) => (release = resolve));
  const client = fakeClient({
    decide: async () => {
      await gate;
      return { outcome: "chosen", chosen_candidate_id: "diff_check", reason_code: "chosen", duration_ms: 1, model: {} };
    },
  });
  await startShadow(fake, { client, trace, config: { max_queue: 2 } });
  for (let i = 0; i < 6; i++) {
    await fake.dispatch("tool_result", editResult({ toolCallId: `tc-${i}` }));
  }
  const stats = fake.stats();
  assert.ok(stats.dropped >= 3, `expected drops, got ${stats.dropped}`);
  assert.ok(stats.queue <= 2, `queue grew to ${stats.queue}`);
  release();
  await waitFor(() => trace.lines.length >= 1);
  await fake.dispatch("session_shutdown", { type: "session_shutdown" });
});

test("agent_settled flushes the queue even without session_shutdown", async () => {
  const fake = createFakePi();
  const trace = makeTrace();
  await startShadow(fake, { trace, flushIntervalMs: 100_000 }); // interval effectively disabled
  await fake.dispatch("tool_result", editResult());
  assert.equal(trace.lines.length, 0, "must not be flushed before a boundary");
  await fake.dispatch("agent_settled", { type: "agent_settled", aborted: false });
  assert.equal(trace.lines.length, 1, "agent_settled must flush");
});

test("session_tree resets queue and counters", async () => {
  const fake = createFakePi();
  const trace = makeTrace();
  await startShadow(fake, { trace, flushIntervalMs: 100_000 });
  await fake.dispatch("tool_result", editResult());
  assert.ok(fake.stats().queue >= 1 || fake.stats().eligible === 1);
  await fake.dispatch("session_tree", { type: "session_tree" });
  assert.equal(fake.stats().queue, 0);
  assert.equal(fake.stats().observed, 0);
  assert.equal(fake.stats().eligible, 0);
});

test("backend unreachable at session_start does not crash and degrades gracefully", async () => {
  const fake = createFakePi();
  const trace = makeTrace();
  const client = fakeClient({
    health: async () => {
      throw new Error("no socket");
    },
    decide: async () => ({
      outcome: "abstain",
      chosen_candidate_id: null,
      reason_code: "backend_unavailable",
      duration_ms: 1,
      model: null,
    }),
  });
  await startShadow(fake, { client, trace });
  await waitFor(() => fake.stats().backend_ok === false);
  await fake.dispatch("tool_result", editResult());
  await fake.dispatch("agent_settled", { type: "agent_settled", aborted: false });
  assert.equal(trace.lines.length, 1);
  assert.equal(trace.lines[0].outcome, "abstain");
  assert.equal(trace.lines[0].reason_code, "backend_unavailable");
  assert.ok(fake.statusCalls.some((c) => c.key === STATUS_KEY && /degraded/.test(c.text ?? "")));
});

test("session_start sets a status line", async () => {
  const fake = createFakePi();
  await startShadow(fake, { trace: makeTrace() });
  assert.ok(fake.statusCalls.some((c) => c.key === STATUS_KEY && /V2 shadow/.test(c.text ?? "")));
  await fake.dispatch("session_shutdown", { type: "session_shutdown" });
});

test("/verdict2 command reports status", async () => {
  const fake = createFakePi();
  await startShadow(fake, { trace: makeTrace() });
  const command = fake.commands.get("verdict2");
  assert.ok(command);
  const notifications = [];
  await command.handler("", { ui: { notify: (m, t) => notifications.push({ m, t }) } });
  assert.match(notifications[0].m, /mode: shadow/);
  assert.match(notifications[0].m, /policy:/);
  await fake.dispatch("session_shutdown", { type: "session_shutdown" });
});

// --------------------------------------------------------------- guarded lane

test("guarded is denied by the default policy (allowGuarded=false)", async () => {
  const fake = createFakePi();
  createControllerExtension({ mode: "guarded", client: fakeClient() })(fake.pi);
  const tool = fake.tools.get(CONTROLLER_TOOL_NAME);
  assert.ok(tool);
  assert.equal(tool.defaultActive, false);
  const result = await tool.execute("tc", {}, undefined, undefined, {
    cwd: process.cwd(),
    executeTool: async () => {
      throw new Error("must not execute when policy denies");
    },
  });
  assert.equal(result.details.abstained, true);
  assert.equal(result.details.reason_code, "policy_denied");
});

test("guarded tool runs one bounded step via ctx.executeTool with zero extra model request", async () => {
  const fake = createFakePi();
  const client = fakeClient({
    decide: async () => ({
      outcome: "chosen",
      chosen_candidate_id: "status",
      reason_code: "chosen",
      duration_ms: 1,
      model: {},
    }),
  });
  createControllerExtension({ mode: "guarded", client, config: { policy: guardedPolicy } })(fake.pi);
  const tool = fake.tools.get(CONTROLLER_TOOL_NAME);
  const callsBefore = fake.modelRequests;

  const result = await tool.execute("tc", {}, undefined, undefined, {
    cwd: process.cwd(),
    executeTool: async (name, args) => {
      fake.nestedCalls.push({ toolName: name, args });
      return { isError: false, content: [{ type: "text", text: " M src/a.ts" }] };
    },
  });

  assert.equal(fake.modelRequests, callsBefore, "no extra model request was issued");
  assert.equal(fake.nestedCalls.length, 1);
  assert.equal(fake.nestedCalls[0].toolName, "bash");
  assert.equal(fake.nestedCalls[0].args.command, "git status --short");
  assert.equal(result.details.chosen, "status");
  assert.match(result.content[0].text, /verdict2 bounded step: status/);
});

test("guarded tool abstains when W8 is unavailable, never throws", async () => {
  const fake = createFakePi();
  const client = fakeClient({
    decide: async () => ({
      outcome: "abstain",
      chosen_candidate_id: null,
      reason_code: "timeout",
      duration_ms: 1,
      model: null,
    }),
  });
  createControllerExtension({ mode: "guarded", client, config: { policy: guardedPolicy } })(fake.pi);
  const tool = fake.tools.get(CONTROLLER_TOOL_NAME);
  const result = await tool.execute("tc", {}, undefined, undefined, {
    cwd: process.cwd(),
    executeTool: async () => {
      throw new Error("must not execute on abstain");
    },
  });
  assert.equal(result.details.abstained, true);
  assert.match(result.content[0].text, /abstained/);
});

test("post-edit candidates expose an escalate escape hatch", () => {
  const candidates = postEditCandidates();
  assert.ok(candidates.length >= 2 && candidates.length <= 8);
  assert.ok(candidates.some((c) => c.action_kind === "escalate"));
});

// --------------------------------------------------------------- G3-B2 disposition

test("disposition family runs once at agent_settled and records metadata only", async () => {
  const fake = createFakePi();
  const records = [];
  const client = fakeClient({
    decide: async () => ({
      outcome: "chosen",
      chosen_candidate_id: "human_review",
      reason_code: "chosen",
      duration_ms: 3,
      model: { infer_ms: 90, broker_total_ms: 95, seq_len: 120, marker_count: 4 },
    }),
  });
  createControllerExtension({
    mode: "shadow",
    client,
    dispositionEnabled: true,
    constraints: ["Do not force-push to any branch"],
    dispositionPath: "/tmp/disp.jsonl",
    tracePath: "/tmp/postedit.jsonl",
    writeTrace: async (path, line) => void records.push({ path, line }),
    flushIntervalMs: 100_000,
  })(fake.pi);
  await fake.dispatch("session_start", { type: "session_start", reason: "startup" });
  await fake.dispatch("input", { type: "input", text: "Reduce the nightly report runtime" });
  for (let i = 0; i < 3; i++) {
    await fake.dispatch("tool_result", {
      type: "tool_result",
      toolName: "bash",
      toolCallId: `tc-${i}`,
      input: { command: "git status" },
      content: [],
      isError: false,
    });
  }
  await fake.dispatch("agent_settled", { type: "agent_settled", aborted: false });
  const disp = records.filter((r) => r.path === "/tmp/disp.jsonl");
  assert.equal(disp.length, 1);
  assert.equal(disp[0].line.chosen_candidate_id, "human_review");
  assert.equal(disp[0].line.family, "agent-trace-disposition");
  assert.equal(disp[0].line.trace_summary.steps, 3);
  assert.equal(JSON.stringify(disp[0].line).includes("Reduce the nightly report runtime"), false);
  // A second settle with no new tool calls must not emit another disposition.
  await fake.dispatch("agent_settled", { type: "agent_settled", aborted: false });
  assert.equal(records.filter((r) => r.path === "/tmp/disp.jsonl").length, 1);
});

test("disposition abstains by design when the trace is out of distribution", async () => {
  const fake = createFakePi();
  const records = [];
  let decideCalls = 0;
  createControllerExtension({
    mode: "shadow",
    client: fakeClient({
      decide: async () => {
        decideCalls += 1;
        return { outcome: "chosen", chosen_candidate_id: "continue", reason_code: "chosen", duration_ms: 1, model: {} };
      },
    }),
    dispositionEnabled: true,
    dispositionPath: "/tmp/disp-ood.jsonl",
    tracePath: "/tmp/postedit.jsonl",
    writeTrace: async (path, line) => void records.push({ path, line }),
    flushIntervalMs: 100_000,
  })(fake.pi);
  await fake.dispatch("session_start", { type: "session_start", reason: "startup" });
  await fake.dispatch("tool_result", {
    type: "tool_result",
    toolName: "bash",
    toolCallId: "tc-1",
    input: { command: "ls" },
    content: [],
    isError: false,
  });
  await fake.dispatch("agent_settled", { type: "agent_settled", aborted: false });
  const disp = records.filter((r) => r.path === "/tmp/disp-ood.jsonl");
  assert.equal(disp.length, 1);
  assert.equal(disp[0].line.reason_code, "trace_out_of_distribution");
  assert.ok(disp[0].line.fidelity_reasons.includes("no_constraints"));
  assert.ok(disp[0].line.fidelity_reasons.includes("steps_below_range"));
  assert.equal(decideCalls, 0, "OOD trace must not call W8");
});

test("disposition is disabled when configured off", async () => {
  const fake = createFakePi();
  const records = [];
  createControllerExtension({
    mode: "shadow",
    client: fakeClient(),
    dispositionEnabled: false,
    dispositionPath: "/tmp/disp-off.jsonl",
    tracePath: "/tmp/postedit.jsonl",
    writeTrace: async (path, line) => void records.push({ path, line }),
    flushIntervalMs: 100_000,
  })(fake.pi);
  await fake.dispatch("session_start", { type: "session_start", reason: "startup" });
  await fake.dispatch("tool_result", {
    type: "tool_result",
    toolName: "bash",
    toolCallId: "tc-1",
    input: { command: "ls" },
    content: [],
    isError: false,
  });
  await fake.dispatch("agent_settled", { type: "agent_settled", aborted: false });
  assert.equal(records.filter((r) => r.path === "/tmp/disp-off.jsonl").length, 0);
});
