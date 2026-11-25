/**
 * Controller configuration (G1).
 *
 * Modes and rules are part of the record: mode is logged with every decision and
 * `describe()` is the reproducible snapshot of active settings.
 */

import { DEFAULT_POLICY, POST_EDIT_FAMILY_ID } from "./policy.mjs";

export const MODES = Object.freeze(["off", "observe", "shadow", "guarded", "manual-advice"]);

export const DEFAULTS = Object.freeze({
  mode: "off",
  family_id: POST_EDIT_FAMILY_ID,
  formulation_id: "legacy.choice",
  deadline_ms: 5_000,
  max_queue: 64,
  service_id: "verdict2-controller",
  model_version: "w8-int8-legacy",
});

function parseMode(value) {
  return MODES.includes(value) ? value : "off";
}

function parsePositiveInt(value, fallback) {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

/** Build config from env-like input. Unrecognized mode is always "off". */
export function loadConfig(env = process.env, overrides = {}) {
  return Object.freeze({
    mode: parseMode(overrides.mode ?? env.VERDICT2_CONTROLLER_MODE),
    family_id: overrides.family_id ?? env.VERDICT2_CONTROLLER_FAMILY ?? DEFAULTS.family_id,
    formulation_id: overrides.formulation_id ?? DEFAULTS.formulation_id,
    deadline_ms: parsePositiveInt(
      overrides.deadline_ms ?? env.VERDICT2_CONTROLLER_DEADLINE_MS,
      DEFAULTS.deadline_ms,
    ),
    max_queue: parsePositiveInt(
      overrides.max_queue ?? env.VERDICT2_CONTROLLER_MAX_QUEUE,
      DEFAULTS.max_queue,
    ),
    service_id: DEFAULTS.service_id,
    model_version: DEFAULTS.model_version,
    policy: overrides.policy ?? DEFAULT_POLICY,
  });
}

/** Reproducible snapshot of active configuration and policy rules. */
export function describeConfig(config) {
  return {
    service_id: config.service_id,
    mode: config.mode,
    family_id: config.family_id,
    formulation_id: config.formulation_id,
    deadline_ms: config.deadline_ms,
    max_queue: config.max_queue,
    model_version: config.model_version,
    policy_version: config.policy.version,
    policy_families: Object.keys(config.policy.families),
  };
}
