#!/usr/bin/env node
/**
 * G0 live W8 contract probe.
 *
 * Sends exactly two requests to the shared local broker:
 *   1. op=ping  (sidecar liveness, no inference)
 *   2. one typed-choice infer (warms/uses the production sidecar once)
 *
 * Read-only with respect to production state: it does not change the model,
 * broker config, or MCP contract. Evidence is written next to this script.
 */

import { writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

import { pingBroker, decideChoice, brokerSocketPath } from "../runtime/w8-transport.mjs";

const here = dirname(fileURLToPath(import.meta.url));

const options = {
  id: "g0-contract-probe",
  state:
    "A file was just edited and the edit tool reported success. No tests have been run yet.",
  question: "What is the next best bounded verification step?",
  options: [
    { id: "run_diff_check", text: "Run git diff --check for whitespace/conflict errors" },
    { id: "run_targeted_test", text: "Run the specific test file covering the edited module" },
    { id: "escalate", text: "Hand the decision back to the main model" },
  ],
  requestClass: "g0.contract.probe",
};

const evidence = { socket: brokerSocketPath(), started_at: new Date().toISOString() };

try {
  const pingStart = Date.now();
  evidence.ping = await pingBroker({ id: "g0-ping" });
  evidence.ping_wall_ms = Date.now() - pingStart;
} catch (error) {
  evidence.ping_error = { code: error.code ?? null, message: error.message };
}

try {
  const inferStart = Date.now();
  const decision = await decideChoice(options);
  evidence.infer = decision.raw;
  evidence.infer_wall_ms = Date.now() - inferStart;
  evidence.chosen_option_id = decision.option_id;
} catch (error) {
  evidence.infer_error = { code: error.code ?? null, message: error.message };
}

evidence.finished_at = new Date().toISOString();

const out = join(here, "g0-w8-probe.json");
await writeFile(out, `${JSON.stringify(evidence, null, 2)}\n`, "utf8");
console.log(JSON.stringify(evidence, null, 2));
console.log(`\nwrote ${out}`);
