/**
 * Policy engine — deterministic, model-independent (G1).
 *
 * Invariant "policy > model": W8 ranks only inside the candidate set the policy
 * already allowed. `unknown` never becomes `allow`; a denied candidate can never
 * be selected. The policy is pure: same input -> same output.
 */

import { REASON } from "./errors.mjs";
import { getFormulation } from "./formulations.mjs";
import { AGENT_TRACE_FAMILY_ID, traceDispositionFamily } from "./families/agent-trace.mjs";

const CANDIDATE_ID_RE = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;

/**
 * @param {object} options
 * @param {string} options.version            policy version (logged, reproducible)
 * @param {object} options.families           familyId -> family rule
 */
export function createPolicy({ version, families }) {
  if (!version) throw new Error("policy version is required");
  if (!families || typeof families !== "object") throw new Error("families are required");

  function evaluate({ family_id, mode, candidates }) {
    if (!["shadow", "guarded"].includes(mode)) {
      return { decision: "abstain", reason: REASON.MODE_OFF, allowed: [], denied: [] };
    }
    const family = families[family_id];
    if (!family) {
      // Unknown family is a deny, never a fallback to allow.
      return { decision: "abstain", reason: REASON.POLICY_UNKNOWN, allowed: [], denied: [] };
    }
    if (mode === "guarded" && family.allowGuarded !== true) {
      return { decision: "abstain", reason: REASON.POLICY_DENIED, allowed: [], denied: [] };
    }
    const formulation = getFormulation(family.formulation_id);
    if (!formulation) {
      return { decision: "abstain", reason: REASON.UNSUPPORTED_FORMULATION, allowed: [], denied: [] };
    }
    if (!Array.isArray(candidates) || candidates.length < formulation.minOptions) {
      return { decision: "abstain", reason: REASON.NO_CANDIDATES, allowed: [], denied: [] };
    }
    if (candidates.length > formulation.maxOptions) {
      return { decision: "abstain", reason: REASON.NO_CANDIDATES, allowed: [], denied: [] };
    }

    const allowed = [];
    const denied = [];
    const seen = new Set();
    for (const candidate of candidates) {
      const reasons = [];
      if (typeof candidate?.id !== "string" || !CANDIDATE_ID_RE.test(candidate.id)) reasons.push("invalid_id");
      else if (seen.has(candidate.id)) reasons.push("duplicate_id");
      const rule = family.candidates?.[candidate?.id];
      if (!rule) reasons.push("unknown_candidate");
      else {
        if (!family.allowed_action_kinds.includes(candidate?.action_kind)) reasons.push("action_kind_not_allowed");
        if (rule.action_kind !== candidate?.action_kind) reasons.push("action_kind_mismatch");
        if (rule.requires_params === true && !candidate?.params_ref) reasons.push("params_ref_required");
        if (rule.requires_params === false && candidate?.params_ref) reasons.push("params_ref_not_allowed");
      }
      if (reasons.length === 0) {
        seen.add(candidate.id);
        allowed.push({
          id: candidate.id,
          text: candidate.text,
          action_kind: candidate.action_kind,
          params_ref: candidate.params_ref ?? null,
        });
      } else {
        denied.push({ id: candidate?.id ?? null, reasons });
      }
    }

    if (allowed.length < formulation.minOptions) {
      return { decision: "abstain", reason: REASON.NO_CANDIDATES, allowed, denied };
    }
    return { decision: "allow", reason: null, allowed, denied };
  }

  return Object.freeze({ version, families: Object.freeze({ ...families }), evaluate });
}

/**
 * Default policy for the only family verified in G0.
 * Action kinds are coarse capability classes; a guarded executor maps each to a
 * concrete, pre-approved tool call.
 */
export const POST_EDIT_FAMILY_ID = "post-edit-verification";

export const DEFAULT_POLICY = createPolicy({
  version: "policy.2026-10-14.2",
  families: {
    [POST_EDIT_FAMILY_ID]: {
      formulation_id: "legacy.choice",
      allowed_action_kinds: ["read_only_check", "targeted_test", "escalate"],
      allowGuarded: false, // flips only after a G3 report + explicit approval
      candidates: {
        diff_check: { action_kind: "read_only_check", requires_params: false },
        status: { action_kind: "read_only_check", requires_params: false },
        targeted_test: { action_kind: "targeted_test", requires_params: true },
        escalate: { action_kind: "escalate", requires_params: false },
      },
    },
    // G3-B2: validated on the router corpus (82.4% vs 45.2% prior; context-free 41.0%).
    [AGENT_TRACE_FAMILY_ID]: traceDispositionFamily(),
  },
});
