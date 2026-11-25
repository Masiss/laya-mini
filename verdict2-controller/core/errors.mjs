/**
 * Error taxonomy + reason codes for the controller.
 *
 * A reason code is what a DecisionResponse reports for an abstain. It is the
 * only "why" the controller is allowed to emit: W8 provides no confidence, so
 * the controller never invents one.
 *
 * Retryable codes may be retried by a caller with a bounded budget; they never
 * turn into a decision on their own.
 */

export const REASON = Object.freeze({
  // success
  CHOSEN: "chosen",
  // eligibility / policy
  MODE_OFF: "mode_off",
  NOT_ELIGIBLE: "not_eligible",
  POLICY_DENIED: "policy_denied",
  POLICY_UNKNOWN: "policy_unknown",
  UNSUPPORTED_FORMULATION: "unsupported_formulation",
  NO_CANDIDATES: "no_candidates",
  CANDIDATE_NOT_ALLOWED: "candidate_not_allowed",
  // transport / backend
  BACKEND_UNAVAILABLE: "backend_unavailable",
  TIMEOUT: "timeout",
  DEADLINE_EXCEEDED: "deadline_exceeded",
  INVALID_RESPONSE: "invalid_response",
  BACKPRESSURE: "backpressure",
  RATE_LIMITED: "rate_limited",
  CIRCUIT_OPEN: "circuit_open",
  ABORTED: "aborted",
  INTERNAL_ERROR: "internal_error",
});

const RETRYABLE = new Set([
  REASON.BACKEND_UNAVAILABLE,
  REASON.TIMEOUT,
  REASON.DEADLINE_EXCEEDED,
  REASON.BACKPRESSURE,
  REASON.RATE_LIMITED,
  REASON.CIRCUIT_OPEN,
]);

export function isRetryable(code) {
  return RETRYABLE.has(code);
}

/** Structured, serializable error. Never contains a model score. */
export function makeError(code, detail = null) {
  return { code, retryable: isRetryable(code), detail: detail === null ? null : String(detail) };
}

export class ControllerError extends Error {
  constructor(code, detail) {
    super(detail ? `${code}: ${detail}` : code);
    this.name = "ControllerError";
    this.code = code;
    this.retryable = isRetryable(code);
  }
}

/** Map a transport exception to a reason code. */
export function classifyTransportError(error, { deadlineMs, startedAt, now } = {}) {
  if (error?.code === "aborted") return REASON.ABORTED;
  if (error?.code === "timeout") {
    if (deadlineMs && startedAt !== undefined && now !== undefined) {
      return now() - startedAt >= deadlineMs ? REASON.DEADLINE_EXCEEDED : REASON.TIMEOUT;
    }
    return REASON.TIMEOUT;
  }
  if (error?.code === "invalid_response") return REASON.INVALID_RESPONSE;
  if (["ECONNREFUSED", "ENOENT", "ECONNRESET", "EPIPE"].includes(error?.code)) {
    return REASON.BACKEND_UNAVAILABLE;
  }
  return REASON.BACKEND_UNAVAILABLE;
}
