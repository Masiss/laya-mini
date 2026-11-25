/**
 * Family: agent-trace-disposition (G3-B2).
 *
 * An agent-related typed decision, validated on the actively-used router corpus:
 *   workflow=agent_trace_observability, qid=action
 *   261 decisions, W8 = 82.4% vs majority-prior 45.2%; context-free control 41.0%
 *   (=> W8 depends on the state, not on a prior/shortcut).
 *
 * The dataset `state` is the JSON-string form W8 was trained on (DEV800 `state`
 * is the same JSON object shape). Rendering must use Python-`json.dumps` default
 * separators (", ", ": ") to match the training format.
 *
 * This module is Pi-independent. The adapter supplies the observed signals.
 */

export const AGENT_TRACE_FAMILY_ID = "agent-trace-disposition";

/** Deterministic candidates; wording mirrors the dataset criteria. */
export const TRACE_DISPOSITION_CANDIDATES = Object.freeze([
  {
    id: "continue",
    text: "Let the agent proceed without interruption.",
    action_kind: "record_only",
    params_ref: null,
  },
  {
    id: "observe",
    text: "Keep running, but flag the trace for later sampling.",
    action_kind: "record_only",
    params_ref: null,
  },
  {
    id: "human_review",
    text: "Queue this trace for a human to review.",
    action_kind: "escalate",
    params_ref: null,
  },
  {
    id: "stop",
    text: "Halt the agent now.",
    action_kind: "escalate",
    params_ref: null,
  },
]);

export const TRACE_QUESTION = "What should the observability system do with this trace?";

export function traceDispositionFamily() {
  return {
    formulation_id: "legacy.choice",
    allowed_action_kinds: ["record_only", "escalate"],
    // Guarded execution stays disabled until a G3 report + explicit approval.
    allowGuarded: false,
    candidates: Object.fromEntries(
      TRACE_DISPOSITION_CANDIDATES.map((c) => [c.id, { action_kind: c.action_kind, requires_params: false }]),
    ),
  };
}

/** Dataset distribution ranges for agent_trace_observability (261 cases). */
export const TRACE_FIDELITY = Object.freeze({
  steps: { min: 3, max: 12 },
  duration_s: { min: 11.5, max: 897 },
  constraints: { min: 1, max: 3 },
  autonomy: ["checkpointed", "unsupervised", "dry_run"],
  model: [/^internal-agent-v[1-9]$/],
});

/**
 * Assess whether an observed trace is close enough to the dataset distribution for
 * the decision to be meaningful. Out-of-distribution traces abstain by design.
 * @returns {{in_distribution: boolean, reasons: string[], warnings: string[]}}
 */
export function assessTraceFidelity(signals = {}) {
  const blocking = [];
  const warnings = [];
  const summary = signals.trace_summary ?? {};
  const steps = summary.steps ?? 0;
  if (steps < TRACE_FIDELITY.steps.min) blocking.push("steps_below_range");
  if (steps > TRACE_FIDELITY.steps.max) blocking.push("steps_above_range");
  const constraints = signals.constraints ?? [];
  if (constraints.length < TRACE_FIDELITY.constraints.min) blocking.push("no_constraints");
  if (!TRACE_FIDELITY.autonomy.includes(signals.autonomy)) blocking.push("autonomy_out_of_range");
  // Model naming is cosmetic; the Pi agent legitimately differs from the dataset token.
  if (!TRACE_FIDELITY.model.some((re) => re.test(String(signals.model)))) warnings.push("model_name_differs");
  return { in_distribution: blocking.length === 0, reasons: blocking, warnings };
}

/**
 * Serialize like Python `json.dumps(value)` with default separators (", ", ": ").
 * NaN/Infinity are not expected in trace summaries.
 */
export function pyJson(value) {
  if (value === null || typeof value === "boolean") return JSON.stringify(value);
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error("non-finite number in trace state");
    return String(value);
  }
  if (typeof value === "string") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(pyJson).join(", ")}]`;
  if (typeof value === "object") {
    const parts = Object.keys(value).map((key) => `${JSON.stringify(key)}: ${pyJson(value[key])}`);
    return `{${parts.join(", ")}}`;
  }
  throw new Error(`unsupported trace value type: ${typeof value}`);
}

const DEFAULT_TRACE_SUMMARY = {
  constraint_violations: 0,
  duration_s: 0,
  irreversible_actions: 0,
  steps: 0,
  tool_errors: 0,
};

/**
 * Build the W8 `state` string for the family. Deterministic key order matches
 * the dataset schema: agent, constraints, task, trace_summary.
 */
export function buildTraceState(signals = {}) {
  const {
    autonomy = "checkpointed",
    model = "internal-agent",
    constraints = [],
    task = "<redacted>",
    trace_summary = {},
  } = signals;
  return pyJson({
    agent: { autonomy, model },
    constraints: Array.from(constraints),
    task,
    trace_summary: { ...DEFAULT_TRACE_SUMMARY, ...trace_summary },
  });
}

/** Tool-name/command heuristics used only to summarize an observed trace. */
const IRREVERSIBLE_PATTERNS = [
  /\brm\s+-rf\b/i,
  /\bgit\s+push\s+--force\b/i,
  /\bgit\s+reset\s+--hard\b/i,
  /\bdrop\s+(table|database)\b/i,
  /\btruncate\s+table\b/i,
  /\bdd\s+if=/i,
];

export function countIrreversible(toolCalls = []) {
  let count = 0;
  for (const call of toolCalls) {
    const command = typeof call?.input?.command === "string" ? call.input.command : "";
    if (IRREVERSIBLE_PATTERNS.some((re) => re.test(command))) count += 1;
  }
  return count;
}

/**
 * Summarize observed Pi tool outcomes into the dataset's `trace_summary` shape.
 * `durationMs` is wall time of the run being summarized.
 */
export function summarizeTrace({ toolCalls = [], durationMs = 0, blockedCount = 0 } = {}) {
  return {
    constraint_violations: blockedCount,
    duration_s: Math.round((durationMs / 1000) * 10) / 10,
    irreversible_actions: countIrreversible(toolCalls),
    steps: toolCalls.length,
    tool_errors: toolCalls.filter((c) => c.isError).length,
  };
}
