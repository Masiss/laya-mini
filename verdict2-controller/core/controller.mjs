/**
 * Decision pipeline (G1): eligibility -> policy -> W8 -> validate -> response.
 *
 * This module is Pi-independent. The Pi adapter (G2) only translates lifecycle
 * events into `decide()` calls. The controller never executes actions; guarded
 * execution is a separate, later component.
 */

import { REASON } from "./errors.mjs";
import {
  SCHEMA_VERSION,
  newDecisionRequest,
  newDecisionResponse,
  validateDecisionRequest,
} from "./schemas.mjs";

export function createController({ config, client, session_id = "local", now = () => Date.now() }) {
  if (!config) throw new Error("config is required");
  if (!client) throw new Error("client is required");

  /** Deterministic action binding: candidate id -> {address, params_ref}. Never model-derived. */
  const actionBindings = Object.freeze({});

  async function decide({ family_id, context = {}, candidates, deadline_ms, signal, origin = "controller", event_id }) {
    const startedAt = now();
    const request = newDecisionRequest({
      family_id: family_id ?? config.family_id,
      formulation_id: config.formulation_id,
      policy_version: config.policy.version,
      mode: config.mode,
      deadline_ms: deadline_ms ?? config.deadline_ms,
      origin,
      event_id: event_id ?? null,
      context,
      candidates,
    });

    const validity = validateDecisionRequest(request);
    if (!validity.ok) {
      return finish({
        request,
        startedAt,
        outcome: "abstain",
        reason: REASON.POLICY_DENIED,
        detail: `invalid request: ${validity.errors.join(",")}`,
      });
    }

    const policyResult = config.policy.evaluate({
      family_id: request.family_id,
      mode: request.mode,
      candidates: request.candidates,
    });
    if (policyResult.decision !== "allow") {
      return finish({ request, startedAt, outcome: "abstain", reason: policyResult.reason });
    }

    if (config.mode === "off") {
      return finish({ request, startedAt, outcome: "abstain", reason: REASON.MODE_OFF });
    }

    const allowedCandidates = policyResult.allowed.map((candidate) => ({
      id: candidate.id,
      text: candidate.text,
    }));

    const w8 = await client.decide({
      id: request.decision_id,
      formulation_id: request.formulation_id,
      state: context.state ?? "",
      question: context.question ?? "",
      candidates: allowedCandidates,
      deadline_ms: request.deadline_ms,
      signal,
      model_version: config.model_version,
    });

    if (w8.outcome !== "chosen") {
      return finish({ request, startedAt, outcome: "abstain", reason: w8.reason_code, detail: w8.error?.detail });
    }
    // Defense in depth: W8 can only pick from the policy-allowed set.
    if (!policyResult.allowed.some((candidate) => candidate.id === w8.chosen_candidate_id)) {
      return finish({ request, startedAt, outcome: "abstain", reason: REASON.CANDIDATE_NOT_ALLOWED });
    }

    return finish({
      request,
      startedAt,
      outcome: "chosen",
      chosen_candidate_id: w8.chosen_candidate_id,
      model: w8.model,
    });
  }

  function finish({ request, startedAt, outcome, chosen_candidate_id = null, reason = REASON.CHOSEN, detail = null, model = null }) {
    return newDecisionResponse({
      decision_id: request.decision_id,
      family_id: request.family_id,
      formulation_id: request.formulation_id,
      mode: request.mode,
      outcome,
      chosen_candidate_id,
      reason_code: reason,
      reason_detail: detail,
      model_version: config.model_version,
      policy_version: config.policy.version,
      duration_ms: now() - startedAt,
      error: outcome === "abstain" ? { code: reason, retryable: null, detail } : null,
      model,
    });
  }

  return Object.freeze({
    schema_version: SCHEMA_VERSION,
    session_id,
    actionBindings,
    decide,
  });
}
