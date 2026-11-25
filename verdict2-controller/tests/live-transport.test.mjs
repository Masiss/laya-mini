import { test } from "node:test";
import assert from "node:assert/strict";

import { createW8Client } from "../core/client.mjs";
import { createController } from "../core/controller.mjs";
import { loadConfig } from "../core/config.mjs";
import { REASON } from "../core/errors.mjs";
import { requestBroker, pingBroker, brokerSocketPath } from "../runtime/w8-transport.mjs";

/**
 * Live integration test against the shared local W8 broker.
 *
 * Opt-in: `V2_LIVE=1 node --test tests/live-transport.test.mjs`
 * It performs one `ping` (if health is checked) and at most two real inferences.
 * It does not change model, broker config, or production state.
 */
const LIVE = process.env.V2_LIVE === "1";

const CANDIDATES = [
  { id: "diff_check", text: "Run git diff --check", action_kind: "read_only_check" },
  { id: "status", text: "Run git status --short", action_kind: "read_only_check" },
  { id: "escalate", text: "Ask the model to decide", action_kind: "escalate" },
];

function liveClient() {
  return createW8Client({
    request: requestBroker,
    ping: pingBroker,
    socketPath: brokerSocketPath(),
    timeoutMs: 30_000,
    deadline_ms: 20_000,
  });
}

test("live: broker contract round-trip through the hardened client", { skip: !LIVE }, async () => {
  const client = liveClient();

  const health = await client.health();
  assert.equal(health.ok, true, `broker not reachable at ${brokerSocketPath()}`);

  const started = Date.now();
  const result = await client.decide({
    formulation_id: "legacy.choice",
    state: "A file was edited and the edit tool reported success.",
    question: "Which bounded verification step should run next?",
    candidates: CANDIDATES.map((c) => ({ id: c.id, text: c.text })),
    deadline_ms: 20_000,
  });
  const wallMs = Date.now() - started;

  assert.equal(result.outcome, "chosen", `abstained: ${result.reason_code}`);
  assert.ok(CANDIDATES.some((c) => c.id === result.chosen_candidate_id));
  assert.equal("confidence" in result, false);
  assert.ok(Number.isFinite(result.model.infer_ms));
  assert.ok(result.model.infer_ms < 20_000, "within deadline");
  // Evidence line for the gate report.
  console.log(
    JSON.stringify({
      event: "live_transport_ok",
      chosen: result.chosen_candidate_id,
      wall_ms: wallMs,
      infer_ms: result.model.infer_ms,
      broker_total_ms: result.model.broker_total_ms,
      seq_len: result.model.seq_len,
      circuit_open: client.snapshot().circuit_open,
    }),
  );
});

test("live: controller end-to-end through policy + client", { skip: !LIVE }, async () => {
  const config = loadConfig({}, { mode: "shadow" });
  const controller = createController({ config, client: liveClient() });
  const response = await controller.decide({
    candidates: CANDIDATES,
    context: {
      state: "A file was edited and the edit tool reported success.",
      question: "Which bounded verification step should run next?",
    },
  });
  assert.equal(response.outcome, "chosen", `abstained: ${response.reason_code}`);
  assert.ok(CANDIDATES.some((c) => c.id === response.chosen_candidate_id));
  assert.equal(response.reason_code, REASON.CHOSEN);
  assert.equal(response.mode, "shadow");
});
