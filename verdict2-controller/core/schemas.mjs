/**
 * Core schemas + validators for the System-1 controller (G1).
 *
 * All shapes are plain JSON-serializable objects with an explicit
 * `schema_version`. Validation never mutates input and never coerces a value
 * into a more permissive type.
 */

import { randomUUID } from "node:crypto";

export const SCHEMA_VERSION = 1;

export const ORIGINS = Object.freeze(["pi", "controller", "external", "test"]);
export const EVENT_KINDS = Object.freeze([
  "tool_result",
  "tool_call",
  "turn_end",
  "session_start",
  "session_shutdown",
  "manual",
]);

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const CANDIDATE_ID_RE = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;

export function nowIso(now = () => Date.now()) {
  return new Date(now()).toISOString();
}

export function newEventEnvelope(fields) {
  return {
    schema_version: SCHEMA_VERSION,
    event_id: fields.event_id ?? randomUUID(),
    session_id: fields.session_id,
    turn_id: fields.turn_id ?? null,
    parent_tool_call_id: fields.parent_tool_call_id ?? null,
    origin: fields.origin,
    timestamp: fields.timestamp ?? nowIso(),
    event_kind: fields.event_kind,
    context_ref: fields.context_ref ?? null,
  };
}

export function validateEventEnvelope(envelope) {
  const errors = [];
  if (envelope?.schema_version !== SCHEMA_VERSION) errors.push("schema_version");
  if (typeof envelope?.event_id !== "string" || !ID_RE.test(envelope.event_id)) errors.push("event_id");
  if (typeof envelope?.session_id !== "string" || !envelope.session_id) errors.push("session_id");
  if (envelope?.turn_id !== null && typeof envelope?.turn_id !== "string") errors.push("turn_id");
  if (envelope?.parent_tool_call_id !== null && typeof envelope?.parent_tool_call_id !== "string") {
    errors.push("parent_tool_call_id");
  }
  if (!ORIGINS.includes(envelope?.origin)) errors.push("origin");
  if (typeof envelope?.timestamp !== "string") errors.push("timestamp");
  if (!EVENT_KINDS.includes(envelope?.event_kind)) errors.push("event_kind");
  return { ok: errors.length === 0, errors };
}

export function newDecisionRequest(fields) {
  return {
    schema_version: SCHEMA_VERSION,
    decision_id: fields.decision_id ?? randomUUID(),
    family_id: fields.family_id,
    formulation_id: fields.formulation_id,
    policy_version: fields.policy_version,
    mode: fields.mode,
    deadline_ms: fields.deadline_ms ?? null,
    origin: fields.origin ?? "controller",
    event_id: fields.event_id ?? null,
    context: fields.context ?? {},
    candidates: (fields.candidates ?? []).map((candidate) => ({
      id: candidate.id,
      text: candidate.text,
      action_kind: candidate.action_kind,
      params_ref: candidate.params_ref ?? null,
    })),
  };
}

export function validateDecisionRequest(request) {
  const errors = [];
  if (request?.schema_version !== SCHEMA_VERSION) errors.push("schema_version");
  if (typeof request?.decision_id !== "string" || !ID_RE.test(request.decision_id)) errors.push("decision_id");
  if (typeof request?.family_id !== "string" || !request.family_id) errors.push("family_id");
  if (typeof request?.formulation_id !== "string" || !request.formulation_id) errors.push("formulation_id");
  if (typeof request?.policy_version !== "string" || !request.policy_version) errors.push("policy_version");
  if (!["off", "shadow", "guarded"].includes(request?.mode)) errors.push("mode");
  if (request?.deadline_ms !== null && !(Number.isInteger(request?.deadline_ms) && request.deadline_ms > 0)) {
    errors.push("deadline_ms");
  }
  if (!Array.isArray(request?.candidates)) {
    errors.push("candidates");
  } else {
    const seen = new Set();
    for (const [i, candidate] of request.candidates.entries()) {
      if (typeof candidate?.id !== "string" || !CANDIDATE_ID_RE.test(candidate.id)) {
        errors.push(`candidates[${i}].id`);
      } else if (seen.has(candidate.id)) {
        errors.push(`candidates[${i}].id duplicate`);
      } else {
        seen.add(candidate.id);
      }
      if (typeof candidate?.text !== "string" || !candidate.text) {
        errors.push(`candidates[${i}].text`);
      }
      if (typeof candidate?.action_kind !== "string" || !candidate.action_kind) {
        errors.push(`candidates[${i}].action_kind`);
      }
    }
  }
  return { ok: errors.length === 0, errors };
}

/**
 * DecisionResponse. Carries a chosen candidate id OR an abstain reason.
 * `model` holds timings only — never a score/confidence.
 */
export function newDecisionResponse(fields) {
  const response = {
    schema_version: SCHEMA_VERSION,
    decision_id: fields.decision_id,
    family_id: fields.family_id,
    formulation_id: fields.formulation_id,
    mode: fields.mode,
    outcome: fields.outcome,
    chosen_candidate_id: fields.chosen_candidate_id ?? null,
    reason_code: fields.reason_code,
    reason_detail: fields.reason_detail ?? null,
    model_version: fields.model_version ?? null,
    policy_version: fields.policy_version ?? null,
    duration_ms: fields.duration_ms ?? null,
    error: fields.error ?? null,
    model: fields.model ?? null,
  };
  return response;
}

export function validateDecisionResponse(response) {
  const errors = [];
  if (response?.schema_version !== SCHEMA_VERSION) errors.push("schema_version");
  if (typeof response?.decision_id !== "string") errors.push("decision_id");
  if (!["chosen", "abstain"].includes(response?.outcome)) errors.push("outcome");
  if (response?.outcome === "chosen" && typeof response?.chosen_candidate_id !== "string") {
    errors.push("chosen_candidate_id");
  }
  if (response?.outcome === "abstain" && response?.chosen_candidate_id !== null) {
    errors.push("chosen_candidate_id must be null on abstain");
  }
  if (typeof response?.reason_code !== "string") errors.push("reason_code");
  return { ok: errors.length === 0, errors };
}
